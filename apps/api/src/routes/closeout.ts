/**
 * /v1/closeout — POD verification + release workflow.
 *
 * The closeout queue is the dispatcher's daily list of loads waiting on
 * paperwork verification before they can be invoiced. Date-driven, not
 * status-driven — drivers don't always mark loads delivered, but a load
 * whose end date has arrived still needs to be worked. (Accounting-side
 * invoicing tools live separately under /payroll-style modules.)
 *
 *   GET    /v1/closeout/queue?tab=pending|flagged|verified|invoiced
 *   GET    /v1/closeout/release-stats — how fast loads get released
 *   PATCH  /v1/closeout/loads/:id  — verify, flag, set invoice_doc_ids, …
 */

import { Hono } from "hono";
import {
  PAPERWORK_FLAG_LABELS,
  type ApiErrorResponse,
  type Load,
  type PaperworkFlagReason,
} from "@fleetcal/types";
import { joinEventLoadToApp } from "@fleetcal/types";

import { supabase } from "../lib/supabase.js";
import { fetchStopsByEvent } from "../lib/stops.js";
import { appendLoadAudit } from "../lib/auditLog.js";
import { getReleaseStats } from "../lib/releaseStats.js";
import type { AuthVariables } from "../middleware/clerk.js";
import { requireCapability, requireModule } from "../middleware/require.js";

const closeout = new Hono<{ Variables: AuthVariables }>();

// Every closeout endpoint requires closeout.access. Mutations
// (release / flag actions on PATCH /loads/:id) check the more
// specific cap inline based on `action`. Maintenance role is locked
// out entirely.
// Module gate runs first — if an org's plan doesn't include Closeout,
// the response is "module_disabled" rather than the misleading
// "missing_capability". Then the per-role check.
closeout.use("*", requireModule("closeout"), requireCapability("closeout.access"));

const EVENT_COLS =
  "id,asset_id,driver_id,driver_name,title,start,end,status,priority," +
  "notes,driver_pay,loaded_miles,relay_role,event_kind,non_revenue_type,trailer_id," +
  "trailer_type,deleted_at,load_id,created_at,updated_at," +
  "confirmed_at,confirmed_by,confirm_reminder_sent_at";

const LOAD_COLS =
  "id,internal_load_id,load_num,broker,load_price,total_billable,commodity,weight," +
  "dispatcher,notes,internal_notes," +
  "accessorials,rate_con_pdf,ref_nums," +
  "billing_status,flagged_reason,flagged_note,flagged_at,flagged_by,follow_ups,is_tonu," +
  "verified_at,verified_by,invoice_doc_ids,document_counts," +
  "audit_log,created_by_name,customer_id,deleted_at,created_at,updated_at";

// Grace window before missing-POD fires. Driver / office gets a full
// day to upload paperwork after delivery before we surface it as an
// impediment. Anything less generates noise during the normal flow.
const POD_GRACE_MS = 24 * 60 * 60 * 1000;

// ─── Auto-flag derivation ───────────────────────────────────────────────
//
// A load belongs in the Flagged bucket when it has any "impediment" —
// something blocking it from being closed out and released for billing.
// The reasons live on different pieces of data:
//
//   • Manual flag      → load.billing_status === 'on_hold'
//   • Pending accessorial → any accessorial with status not in
//                            {approved, denied}
//   • Missing POD       → no load_documents row with kind='pod' for the
//                          load, AND the load is past its delivery end
//
// The closeout queue computes this server-side so the Flagged tab
// count is correct without the client having to re-derive.

interface AccessorialRow {
  id?: string;
  status?: 'requested' | 'approved' | 'denied' | string;
  category?: string;
  amount?: number;
}

function hasPendingAccessorial(load: { accessorials?: unknown }): boolean {
  const arr = load.accessorials;
  if (!Array.isArray(arr)) return false;
  return (arr as AccessorialRow[]).some(a => a.status !== 'approved' && a.status !== 'denied');
}

function isPodMissing(loadId: string | undefined | null, podCountByLoad: Map<string, number>): boolean {
  if (!loadId) return false;
  return (podCountByLoad.get(loadId) ?? 0) === 0;
}

/** Has the delivery end passed by at least the grace window? Returns
 *  false if `deliveryEnd` is null/invalid — can't expect POD without
 *  a delivery date. */
function podDueByNow(deliveryEnd: string | null | undefined, nowMs: number): boolean {
  if (!deliveryEnd) return false;
  const t = new Date(deliveryEnd).getTime();
  if (isNaN(t)) return false;
  return t <= nowMs - POD_GRACE_MS;
}

/** True if a load has ANY closeout impediment. Used to split the
 *  pending vs flagged buckets without storing the state on the row.
 *
 *  `deliveryEnd` should be the DELIVERY-leg's end for relays (not
 *  the pickup leg's), and the load's own end for single-event loads.
 *  Caller builds this lookup once across all candidate rows. */
function loadIsFlagged(
  load:           { billing_status?: string; accessorials?: unknown; is_tonu?: boolean },
  loadId:         string | undefined | null,
  podCountByLoad: Map<string, number>,
  deliveryEnd:    string | null | undefined,
  nowMs:          number,
  /** Priority lives on the EVENT row, not the load — relays can have
   *  a priority pickup leg without the delivery leg being flagged.
   *  Caller passes the relevant event's value here. */
  eventPriority?: boolean,
): boolean {
  // Manual flag — operator hit the Flag button.
  if (load.billing_status === 'on_hold') return true;
  // Operator marked the load with the priority star.
  if (eventPriority) return true;
  // Any accessorial still in requested/unknown status — money waiting
  // on approval.
  if (hasPendingAccessorial(load))       return true;
  // POD check skipped entirely for TONU — no delivery happened, no
  // paperwork expected.
  if (load.is_tonu) return false;
  // POD missing 24h+ past delivery.
  if (podDueByNow(deliveryEnd, nowMs) && isPodMissing(loadId, podCountByLoad)) return true;
  return false;
}

/** Build a loadId → deliveryEnd map from candidate rows. The
 *  closeout queue returns each leg of a relay as a separate row,
 *  so we resolve to the delivery leg explicitly. Non-relay loads
 *  just map to their own end. */
function buildDeliveryEndMap(rows: Array<{ end?: string | null; load?: { id?: string | null } | null; relay_role?: string | null }>): Map<string, string> {
  const m = new Map<string, string>();
  // First pass — any end as a fallback (for orphan pickup legs whose
  // delivery counterpart isn't in our candidate set).
  for (const r of rows) {
    const id = r.load?.id;
    if (!id) continue;
    if (!m.has(id) && r.end) m.set(id, r.end);
  }
  // Second pass — delivery leg overrides.
  for (const r of rows) {
    if (r.relay_role !== 'delivery') continue;
    const id = r.load?.id;
    if (!id || !r.end) continue;
    m.set(id, r.end);
  }
  return m;
}

/** Collapse event rows down to one row per load — the pickup leg
 *  wins when more than one leg is present. Standalone events without a
 *  load are kept as-is (defensive; shouldn't happen for revenue
 *  events but the API contract doesn't strictly forbid it).
 *
 *  The closeout queue returns events because each relay leg can have
 *  its own driver/asset, but the dispatcher UI is per-load (POD
 *  verification, flag, release all act on the load). Doing this
 *  dedup server-side means pagination math reflects loads, not
 *  legs — a page of 50 always shows 50 loads, never 20 because the
 *  rest of the events were sibling legs of the same loads. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function dedupEventsByLoad<T extends { load?: { id?: string | null } | null; relay_role?: string | null }>(rows: T[]): T[] {
  const pickupByLoadId = new Map<string, T>();
  const otherByLoadId  = new Map<string, T>();
  const standalone:     T[] = [];
  for (const r of rows) {
    const id = r.load?.id;
    if (!id) { standalone.push(r); continue; }
    if (r.relay_role === 'pickup' && !pickupByLoadId.has(id)) {
      pickupByLoadId.set(id, r);
    } else if (!otherByLoadId.has(id)) {
      otherByLoadId.set(id, r);
    }
  }
  // Walk the input ORDER to preserve sort. Skip a row if a pickup
  // leg for the same load has already been emitted (or will be — we
  // emit the first row per load we encounter, but prefer pickup if
  // we see one later).
  const seen = new Set<string>();
  const out:  T[] = [];
  for (const r of rows) {
    const id = r.load?.id;
    if (!id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    // Prefer the pickup leg if it exists in this set; otherwise
    // take whatever leg we have (delivery, or single-leg non-relay).
    out.push(pickupByLoadId.get(id) ?? otherByLoadId.get(id) ?? r);
  }
  return [...out, ...standalone];
}

type Tab = "pending" | "recent" | "flagged" | "problem" | "verified" | "invoiced" | "paid" | "all" | "released_all";

closeout.get("/queue", async (c) => {
  const orgId = c.get("orgId");
  const tab = ((c.req.query("tab") ?? "pending") as Tab);
  // Cap matches the in-memory candidate buffers below (CANDIDATE_CAP /
  // NARROW_CAP) so a single request can cover the whole bucket — the
  // /closeout client now fetches the full set and paginates locally
  // so its filter chips (Customer / Driver / Delivered) operate across
  // every load, not just the page on screen.
  const limit  = Math.min(Math.max(Number(c.req.query("limit") ?? "50"), 1), 5000);
  const offset = Math.max(Number(c.req.query("offset") ?? "0"), 0);
  // Search query — empty / <2 chars disables search. When active, we
  // also lift the date filter on the pending tab so the search reaches
  // upcoming loads, not just the overdue working set.
  const qRaw = (c.req.query("q") ?? "").trim();
  const searching = qRaw.length >= 2;

  // Fetch revenue events whose load matches the requested billing-status
  // filter. We pull events (not loads) so each leg is a row — the client
  // can dedup by load_id when needed.
  //
  // Two clocks live in this handler:
  //   • nowNaive — "YYYY-MM-DDTHH:mm" in the org's dispatch zone. Used
  //     for ALL comparisons against events.start / events.end, which
  //     are stored as naive text in the dispatch zone. Without this,
  //     comparing a UTC ISO produces wrong results once local time
  //     and UTC straddle midnight (future-local loads slip past the
  //     `end <= now` filter every evening). The client passes this
  //     via ?now=… ; we fall back to a server-side UTC slice if
  //     the param is missing so older clients still mostly work.
  //   • nowMs — Date.now(). Used only for the 24h grace-window math
  //     where we compare two millisecond counts, never against an
  //     events.start/end string.
  const nowParam = c.req.query("now");
  const nowNaive = nowParam && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(nowParam)
    ? nowParam.slice(0, 16)
    : new Date().toISOString().slice(0, 16); // best-effort fallback
  const nowIso = nowNaive;

  // Helper: build a fresh events query with the org/kind/deleted/status
  // + tab-based billing_status filters applied. Returns the builder so
  // callers can chain `.or()` / `.in()` / `.order()` / `.range()` on top.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const buildBaseQuery = (withCount: boolean): any => {
    const cols = `${EVENT_COLS}, load:loads!inner(${LOAD_COLS})`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q: any = supabase
      .from("events")
      .select(cols, withCount ? { count: "exact" } : undefined)
      .eq("org_id", orgId)
      .eq("event_kind", "revenue")
      .is("deleted_at", null)
      .neq("status", "cancelled");
    // All / Recently Delivered / Flagged are derived: we fetch every
    // candidate that COULD belong to any of them, compute impediments
    // below, then split. Candidates = loads with billing_status in
    // {pending, on_hold}. The non-search path also applies the
    // `delivered-by-now` filter (end <= now) to every candidate
    // bucket — Paperwork only deals with loads that have actually
    // been delivered. `recent` adds a 24h lower bound applied in JS
    // against the relay-aware deliveryEnd map.
    //
    // `pending` is preserved as a server-side alias for
    // "delivered loads NOT in the Flagged bucket" — kept so any
    // older client that still asks for it gets the historical
    // behaviour. The Paperwork UI no longer surfaces it.
    // `problem` is the narrow one: loads someone flagged by hand.
    if (tab === "pending" || tab === "flagged" || tab === "problem" || tab === "all" || tab === "recent") {
      if (!searching) q = q.lte("end", nowIso);
      q = q.in("load.billing_status", tab === "problem" ? ["on_hold"] : ["pending", "on_hold"]);
    } else if (tab === "verified") q = q.eq("load.billing_status", "verified");
    else if   (tab === "invoiced") q = q.eq("load.billing_status", "invoiced");
    else if   (tab === "paid")     q = q.eq("load.billing_status", "paid");
    // released_all = "released from closeout review", regardless of
    // billing pipeline stage. Mirrors the data set the accounting page
    // shows across its Released / Queued / Invoiced / Paid buckets,
    // surfaced in closeout as a single read-only history view for
    // dispatchers who don't have accounting.access.
    else if   (tab === "released_all") q = q.in("load.billing_status", ["verified", "invoiced", "paid"]);
    return q;
  };

  // ── Non-search path ──────────────────────────────────────────────
  // For pending/flagged: pull a wide candidate set and filter in JS
  // (we need to evaluate impediments against accessorials + POD
  // presence, which doesn't compose cleanly with PostgREST filters).
  // For other tabs: DB-paginated as before.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let rawRows: any[] = [];
  let totalCount = 0;
  // Total $ across the FULL filtered set (not just the page on screen),
  // deduped by loadId so a relay load counts once. Used by the bucket
  // tiles in /closeout to surface "Pending $X / Flagged $Y" the same
  // way /accounting does. We compute this in the wide-candidate and
  // search paths where we already have every matching row in hand;
  // the DB-paginated path (verified/invoiced/paid) leaves it at 0
  // since computing it there would require a separate aggregate.
  let totalLoadValue = 0;
  // Reduce a set of event rows to (uniqueLoadCount, sumLoadValue) by
  // deduping on loadId. Relays surface as two events sharing one
  // load_id; without dedup the count is inflated and the $ would be
  // double-counted (we sum the load row's load_price, which is the
  // same across legs).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const aggregateByLoad = (rows: any[]): { count: number; value: number } => {
    const byLoadId = new Map<string, number>();
    let standaloneEvents = 0; // events without a load (defensive — shouldn't happen for revenue events but we count them)
    for (const r of rows) {
      const lid = r.load?.id as string | undefined;
      // Total billable (linehaul + billable accessorials). The
      // loads_compute_total_billable trigger keeps this in sync; fall
      // back to load_price for legacy rows predating the backfill.
      const price = Number(r.load?.total_billable ?? r.load?.load_price ?? 0) || 0;
      if (!lid) { standaloneEvents++; continue; }
      if (!byLoadId.has(lid)) byLoadId.set(lid, price);
    }
    let value = 0;
    for (const v of byLoadId.values()) value += v;
    return { count: byLoadId.size + standaloneEvents, value };
  };
  // Reuse-flag — when the wide-candidate path runs, we've already
  // built loadIds + we'll need POD counts; track them here so the
  // returned docCounts payload further down doesn't re-fetch.
  const wideCandidatePath = !searching && (tab === "pending" || tab === "flagged" || tab === "problem" || tab === "all" || tab === "recent");

  // Relay partner driver/asset info, keyed by load_id. The dedup step
  // below collapses all of a relay's legs into a single surviving row
  // (pickup leg wins), which means every OTHER leg's driver + truck
  // disappears from the response. The closeout table wants all of the
  // drivers on the row, so we walk the un-deduped data here and
  // stash the partners' info before dedup runs.
  const partnerByLoadId = new Map<string, { driverName?: string; assetId?: number }>();
  const collectPartners = (rows: Array<{ id: string; load?: { id?: string | null } | null; driver_name?: string | null; asset_id?: number | null; relay_role?: string | null }>) => {
    const byLoadId = new Map<string, typeof rows>();
    for (const r of rows) {
      const lid = r.load?.id;
      if (!lid) continue;
      if (!byLoadId.has(lid)) byLoadId.set(lid, []);
      byLoadId.get(lid)!.push(r);
    }
    for (const [lid, legs] of byLoadId.entries()) {
      if (legs.length < 2) continue;
      // Dedup prefers the pickup leg, so the survivor's partners are
      // every OTHER leg. With N legs the sidecar keeps its scalar wire
      // shape by joining the other legs' drivers in leg order — the
      // closeout cell renders the string as-is.
      const survivor = legs.find(l => l.relay_role === "pickup") ?? legs[0];
      const partners = legs.filter(l => l.id !== survivor.id);
      if (partners.length === 0) continue;
      const names = partners.map(p => p.driver_name).filter(Boolean) as string[];
      partnerByLoadId.set(lid, {
        driverName: names.length ? names.join(" · ") : undefined,
        // assetId keeps the FIRST partner's truck (used for the truck
        // chip); additional trucks surface via the joined driver string.
        assetId: partners.find(p => p.asset_id != null)?.asset_id ?? undefined,
      });
    }
  };

  if (!searching && !wideCandidatePath) {
    // released_all (and the legacy verified/invoiced/paid filters)
    // were DB-paginated at the event level — fine when each load is
    // one event, broken when a relay's pickup+delivery legs split
    // the page in half. Switch to fetch-cap + in-memory dedup so the
    // page is always over LOADS, not events. 5000 covers any
    // reasonable carrier's released history; we log if we hit the
    // cap so the operator catches it before users see drifted counts.
    const NARROW_CAP = 5000;
    const { data, error } = await buildBaseQuery(false)
      .order("priority", { ascending: false })
      .order("end",      { ascending: true })
      .range(0, NARROW_CAP - 1);
    if (error) {
      console.error("[GET /v1/closeout/queue] failed:", error);
      return c.json({ error: "fetch_failed", detail: error.message } satisfies ApiErrorResponse, 500);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const all = (data ?? []) as any[];
    if (all.length >= NARROW_CAP) {
      console.warn(`[GET /v1/closeout/queue] narrow-cap hit (${NARROW_CAP}) for org=${orgId} tab=${tab} — totals may undercount`);
    }
    collectPartners(all);
    const deduped = dedupEventsByLoad(all);
    totalCount = deduped.length;
    rawRows    = deduped.slice(offset, offset + limit);
  } else if (wideCandidatePath) {
    // Fetch up to 2000 candidate events that COULD belong to
    // pending/flagged/all (billing_status IN ['pending', 'on_hold']).
    // We filter to one bucket below and dedupe to a load count.
    // 2000 events ≈ 1000-2000 unique loads (relays inflate). A busy
    // org with more than that backlog should already be investigating
    // — the cap exists so a single query can't OOM the API. Log a
    // warning so the operator sees it before users do.
    const CANDIDATE_CAP = 2000;
    const { data, error } = await buildBaseQuery(false)
      .order("priority", { ascending: false })
      .order("end",      { ascending: true })
      .range(0, CANDIDATE_CAP - 1);
    if (error) {
      console.error("[GET /v1/closeout/queue] failed:", error);
      return c.json({ error: "fetch_failed", detail: error.message } satisfies ApiErrorResponse, 500);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const candidates = (data ?? []) as any[];
    if (candidates.length >= CANDIDATE_CAP) {
      console.warn(`[GET /v1/closeout/queue] candidate cap hit (${CANDIDATE_CAP}) for org=${orgId} tab=${tab} — bucket totals may undercount`);
    }

    // Pull POD presence for these candidates — needed for the
    // missing-POD impediment check.
    const candidateLoadIds = Array.from(new Set(
      candidates.map(r => r.load?.id as string | undefined).filter((id): id is string => !!id),
    ));
    const podCount = new Map<string, number>();
    if (candidateLoadIds.length > 0) {
      const { data: pods } = await supabase
        .from("load_documents")
        .select("load_id")
        .eq("org_id", orgId)
        .eq("kind", "pod")
        .in("load_id", candidateLoadIds);
      for (const p of (pods ?? []) as Array<{ load_id: string | null }>) {
        if (p.load_id) podCount.set(p.load_id, (podCount.get(p.load_id) ?? 0) + 1);
      }
    }

    // Build delivery-end-per-load now that we have the full candidate
    // set — needed for relay loads where the pickup leg's end isn't
    // the right reference for the POD-due check.
    const deliveryEndByLoadId = buildDeliveryEndMap(candidates);
    const nowMs = Date.now();

    // Apply the impediment / time filter per tab:
    //   • all      — every candidate in the pending/on_hold set
    //   • pending  — NOT flagged (legacy alias — UI no longer surfaces)
    //   • flagged  — IS flagged (manual flag, priority, pending acc,
    //                missing POD 24h+)
    //   • recent   — delivered within the last 24h, regardless of flag.
    //                Time window applied against the RELAY-AWARE
    //                deliveryEnd so a relay with pickup yesterday and
    //                delivery 2h ago shows up here.
    const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
    const filtered = candidates.filter(r => {
      const loadRow = r.load as { billing_status?: string; accessorials?: unknown; is_tonu?: boolean; id?: string };
      const loadId = loadRow?.id;
      const deliveryEnd = (loadId && deliveryEndByLoadId.get(loadId)) ?? r.end;

      // RELAY GATE — the SQL filter `event.end <= now` only checks
      // the row's own leg; for a relay where the pickup leg has
      // already ended but the delivery leg is still in the future,
      // the pickup-leg row leaks through. Drop those here so
      // Paperwork strictly shows DELIVERED loads, mirroring the
      // bucket-tile copy.
      if (deliveryEnd && deliveryEnd > nowNaive) return false;

      if (tab === "all" || tab === "problem") return true;
      if (tab === "recent") {
        if (!deliveryEnd) return false;
        const t = new Date(deliveryEnd).getTime();
        if (isNaN(t)) return false;
        return t > nowMs - RECENT_WINDOW_MS && t <= nowMs;
      }
      const flagged = loadIsFlagged(loadRow, loadId, podCount, deliveryEnd, nowMs, !!r.priority);
      return tab === "flagged" ? flagged : !flagged;
    });

    collectPartners(filtered);
    // Server-side dedup by load — one row per load (pickup leg wins).
    // Previously the client did this; doing it here means the page
    // slice contains 50 unique loads, not 50 events (which deduped
    // to 25 on relay-heavy pages).
    const dedupedFiltered = dedupEventsByLoad(filtered);
    // Count UNIQUE loads. aggregateByLoad still computes the dollar
    // total properly even if we feed it the deduped set (it dedups
    // again internally, but on a smaller input).
    const agg = aggregateByLoad(filtered);
    totalCount = agg.count;
    totalLoadValue = agg.value;
    rawRows = dedupedFiltered.slice(offset, offset + limit);
  } else {
    // ── Search path: two parallel queries, merged + paginated in JS.
    // Mirrors the pattern used by /v1/loads/search since PostgREST's
    // .or() can't reliably span a foreign relation in one call.
    //
    // Query A — events whose event-level fields match.
    // Query B — events whose load-level fields match (via a load_ids
    //           lookup first, then in() on the events query).
    // Each query independently applies the tab filter so an event
    // only shows up if it belongs to the requested tab.
    const escaped = qRaw.replace(/[%,()]/g, "\\$&");
    const pattern = `%${escaped}%`;
    const parsedNum = /^\d+$/.test(qRaw) ? Number(qRaw) : NaN;
    const numericId = Number.isFinite(parsedNum) && parsedNum <= 2147483647 ? parsedNum : null;

    const eventOr = `title.ilike.${pattern},driver_name.ilike.${pattern},notes.ilike.${pattern}`;
    const loadOr  = numericId !== null
      ? `internal_load_id.eq.${numericId},load_num.ilike.${pattern},broker.ilike.${pattern},notes.ilike.${pattern}`
      : `load_num.ilike.${pattern},broker.ilike.${pattern},notes.ilike.${pattern}`;

    // 1) Resolve matching load_ids first so query B can use .in().
    const { data: loadIdRows, error: loadIdErr } = await supabase
      .from("loads")
      .select("id")
      .eq("org_id", orgId)
      .is("deleted_at", null)
      .or(loadOr)
      .limit(500);
    if (loadIdErr) {
      console.error("[GET /v1/closeout/queue] load-side search failed:", loadIdErr);
      return c.json({ error: "search_failed", detail: loadIdErr.message } satisfies ApiErrorResponse, 500);
    }
    const matchedLoadIds = ((loadIdRows ?? []) as Array<{ id: string }>).map(r => r.id);

    // 2) Run event-side + load-side event queries in parallel.
    const eventSideP = buildBaseQuery(false).or(eventOr).limit(500);
    const loadSideP = matchedLoadIds.length > 0
      ? buildBaseQuery(false).in("load_id", matchedLoadIds).limit(500)
      : Promise.resolve({ data: [], error: null as unknown as null });

    const [evRes, loadRes] = await Promise.all([eventSideP, loadSideP]);
    if (evRes.error) {
      console.error("[GET /v1/closeout/queue] event-side search failed:", evRes.error);
      return c.json({ error: "search_failed", detail: evRes.error.message } satisfies ApiErrorResponse, 500);
    }
    if (loadRes.error) {
      console.error("[GET /v1/closeout/queue] load-side event fetch failed:", loadRes.error);
      return c.json({ error: "search_failed", detail: loadRes.error.message } satisfies ApiErrorResponse, 500);
    }

    // 3) Union by event id, sort by priority desc then end asc, paginate.
    const seen = new Set<string>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const merged: any[] = [];
    for (const r of [...(evRes.data ?? []), ...(loadRes.data ?? [])]) {
      const row = r as { id: string };
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      merged.push(r);
    }
    merged.sort((a, b) => {
      const ap = (a.priority ? 1 : 0), bp = (b.priority ? 1 : 0);
      if (ap !== bp) return bp - ap; // priority desc
      const ae = String(a.end ?? ''), be = String(b.end ?? '');
      return ae < be ? -1 : ae > be ? 1 : 0; // end asc
    });
    // Search-path impediment filter for pending/flagged tabs. Same
    // logic as the non-search wide-candidate path — we just feed it
    // the already-merged result set instead of a fresh fetch.
    let finalRows = merged;
    if (tab === "pending" || tab === "flagged" || tab === "all" || tab === "recent") {
      const candidateLoadIds = Array.from(new Set(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        merged.map((r: any) => r.load?.id as string | undefined).filter((id): id is string => !!id),
      ));
      const podCount = new Map<string, number>();
      if (candidateLoadIds.length > 0) {
        const { data: pods } = await supabase
          .from("load_documents")
          .select("load_id")
          .eq("org_id", orgId)
          .eq("kind", "pod")
          .in("load_id", candidateLoadIds);
        for (const p of (pods ?? []) as Array<{ load_id: string | null }>) {
          if (p.load_id) podCount.set(p.load_id, (podCount.get(p.load_id) ?? 0) + 1);
        }
      }
      const deliveryEndByLoadId = buildDeliveryEndMap(merged);
      const nowMs = Date.now();
      const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
      finalRows = merged.filter(r => {
        const loadRow = r.load as { billing_status?: string; accessorials?: unknown; is_tonu?: boolean; id?: string };
        const loadId = loadRow?.id;
        const deliveryEnd = (loadId && deliveryEndByLoadId.get(loadId)) ?? r.end;
        // Search path lifts the date filter so we can find upcoming
        // loads by load #. The bucket filters still constrain to
        // delivered loads — non-search behaviour.
        if (!searching && deliveryEnd && deliveryEnd > nowNaive) return false;
        if (tab === "all") return true;
        if (tab === "recent") {
          if (!deliveryEnd) return false;
          const t = new Date(deliveryEnd).getTime();
          if (isNaN(t)) return false;
          return t > nowMs - RECENT_WINDOW_MS && t <= nowMs;
        }
        const flagged = loadIsFlagged(loadRow, loadId, podCount, deliveryEnd, nowMs, !!r.priority);
        return tab === "flagged" ? flagged : !flagged;
      });
    }
    collectPartners(finalRows);
    // Server-side dedup so the page contains one row per load
    // (pickup leg wins). Without this, a relay-heavy search result
    // shows 25 rows on a 50-row page.
    const dedupedFinal = dedupEventsByLoad(finalRows);
    const agg = aggregateByLoad(finalRows);
    totalCount = agg.count;
    totalLoadValue = agg.value;
    rawRows = dedupedFinal.slice(offset, offset + limit);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loads: Load[] = rawRows.map((row: any) => joinEventLoadToApp(row, row.load));

  // Attach stops so the EventModal renders fully when opened from the
  // closeout table. Without this the loads in the calendar store have
  // empty stops arrays and the modal looks blank.
  const eventIds = loads.map(l => l.id);
  const stopsByEvent = await fetchStopsByEvent(eventIds);
  for (const l of loads) {
    l.stops = stopsByEvent.get(l.id) ?? [];
  }

  // Hydrate Load.assetName via a single bulk asset lookup — the
  // event rows above carry asset_id but joinEventLoadToApp doesn't
  // resolve it to a display string. driver.ts/events.ts do this
  // join inline; mirror the pattern here so the Paperwork table's
  // Truck column renders something other than "—". The same lookup
  // covers BOTH the surviving leg's asset and any relay partner's
  // asset (recorded in partnerByLoadId above) so the response can
  // include the partner driver+truck names for relay loads.
  const assetIdSet = new Set<number>();
  for (const r of rawRows as Array<{ asset_id?: number | null }>) {
    if (typeof r.asset_id === "number") assetIdSet.add(r.asset_id);
  }
  for (const p of partnerByLoadId.values()) {
    if (typeof p.assetId === "number") assetIdSet.add(p.assetId);
  }
  const nameById = new Map<number, string>();
  if (assetIdSet.size > 0) {
    const { data: assetRows } = await supabase
      .from("assets")
      .select("id,name,unit")
      .eq("org_id", orgId)
      .in("id", Array.from(assetIdSet));
    for (const a of (assetRows ?? []) as Array<{ id: number; name: string | null; unit: string | null }>) {
      const label = `${a.name ?? ""}${a.unit ? ` #${a.unit}` : ""}`.trim();
      if (label) nameById.set(a.id, label);
    }
    for (let i = 0; i < loads.length; i++) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const assetId = (rawRows[i] as any).asset_id as number | null | undefined;
      if (typeof assetId === "number") {
        const label = nameById.get(assetId);
        if (label) loads[i].assetName = label;
      }
    }
  }

  // Build the relayPartners sidecar map for the response. Keyed by
  // loadId so the client driver column can show "Pickup driver / +
  // Delivery driver" for relay loads without a second fetch.
  const relayPartners: Record<string, { driverName?: string; assetName?: string }> = {};
  for (const l of loads) {
    if (!l.loadId) continue;
    const p = partnerByLoadId.get(l.loadId);
    if (!p) continue;
    const assetName = typeof p.assetId === "number" ? nameById.get(p.assetId) : undefined;
    if (p.driverName || assetName) {
      relayPartners[l.loadId] = {
        driverName: p.driverName,
        assetName,
      };
    }
  }

  // Roll up doc-kind counts per load so the queue table can render
  // RC/POD/BOL/Lumper/Scale chips in one render pass without N
  // per-load fetches.
  const loadIds = Array.from(new Set(loads.map(l => l.loadId).filter((id): id is string => !!id)));
  const docCounts: Record<string, Record<string, number>> = {};
  if (loadIds.length > 0) {
    const { data: docs } = await supabase
      .from("load_documents")
      .select("load_id, kind")
      .eq("org_id", orgId)
      .in("load_id", loadIds);
    for (const d of (docs ?? []) as Array<{ load_id: string | null; kind: string }>) {
      if (!d.load_id) continue;
      const lc = (docCounts[d.load_id] ??= {});
      lc[d.kind] = (lc[d.kind] ?? 0) + 1;
    }
  }

  return c.json({
    loads,
    docCounts,
    relayPartners,
    total: totalCount,
    totalLoadValue,
    limit,
    offset,
  });
});

closeout.get("/release-stats", async (c) => {
  try {
    return c.json(await getReleaseStats(c.get("orgId")));
  } catch (err) {
    console.error("[GET /v1/closeout/release-stats] failed:", err);
    return c.json({ error: "fetch_failed", detail: (err as Error).message } satisfies ApiErrorResponse, 500);
  }
});

interface UpdateBillingBody {
  /** Which action to take. */
  action:
    | "verify"
    | "flag"
    | "clear_flag"
    | "set_invoice_docs"
    | "mark_invoiced"
    | "mark_paid"
    | "reopen"
    | "set_priority"
    | "clear_priority"
    | "append_note"
    | "add_follow_up";
  /** Display name to record on verified_by / flagged_by / note author. */
  actorName?: string;
  /** Required for action='flag'. */
  flagReason?: PaperworkFlagReason;
  flagNote?: string;
  /** Required for action='set_invoice_docs'. */
  invoiceDocIds?: string[];
  /** Required for action='append_note'. The text body of the new note. */
  noteText?: string;
  /** Required for action='add_follow_up'. The free-form note text. */
  followUpNote?: string;
  /** Optional category tag for the follow-up timeline (pod / rate_con /
   *  rate_dispute / accessorial / other). */
  followUpCategory?: 'pod' | 'rate_con' | 'rate_dispute' | 'accessorial' | 'other';
  /** Optional resolution applied atomically with the follow-up entry. */
  followUpResolution?: {
    type:           'accessorial_status' | 'flag_cleared' | 'mark_tonu';
    /** Required when type='accessorial_status'. */
    accessorialId?: string;
    /** Required when type='accessorial_status'. */
    newStatus?:     'approved' | 'denied';
    /** Required when type='mark_tonu'. true = mark TONU, false = un-mark. */
    isTonu?:        boolean;
  };
}

interface FollowUpRow {
  id:        string;
  at:        string;
  by:        string | null;
  note:      string;
  category?: string;
  resolution?: {
    type:           string;
    accessorialId?: string;
    newStatus?:     string;
  };
}

interface InternalNoteRow {
  id:     string;
  text:   string;
  author: string | null;
  at:     string;
}

closeout.patch("/loads/:id", async (c) => {
  const orgId = c.get("orgId");
  const loadId = c.req.param("id");
  const body = await c.req.json<UpdateBillingBody>();

  // append_note — fetch current notes, append a new structured entry,
  // write the updated array back. Done server-side so multi-tab usage
  // can't accidentally clobber prior notes the way a client-side
  // read-modify-write would.
  if (body.action === "append_note") {
    if (!body.noteText || !body.noteText.trim()) {
      return c.json({ error: "validation_failed", errors: ["noteText required"] } satisfies ApiErrorResponse, 400);
    }
    const { data: existing, error: fetchErr } = await supabase
      .from("loads")
      .select("internal_notes")
      .eq("id", loadId)
      .eq("org_id", orgId)
      .single();
    if (fetchErr) {
      console.error("[PATCH /v1/closeout/loads/:id append_note] fetch failed:", fetchErr);
      return c.json({ error: "update_failed", detail: fetchErr.message } satisfies ApiErrorResponse, 500);
    }
    const prior: InternalNoteRow[] = Array.isArray(existing?.internal_notes)
      ? (existing!.internal_notes as unknown as InternalNoteRow[])
      : [];
    const newNote: InternalNoteRow = {
      // crypto.randomUUID is available in modern node/edge runtimes Hono ships on
      id:     globalThis.crypto.randomUUID(),
      text:   body.noteText.trim(),
      author: body.actorName ?? null,
      at:     new Date().toISOString(),
    };
    const next = [...prior, newNote];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await supabase
      .from("loads")
      .update({ internal_notes: next } as any)
      .eq("id", loadId)
      .eq("org_id", orgId);
    if (error) {
      console.error("[PATCH /v1/closeout/loads/:id append_note] write failed:", error);
      return c.json({ error: "update_failed", detail: error.message } satisfies ApiErrorResponse, 500);
    }
    return c.json({ ok: true, note: newNote });
  }

  // add_follow_up — append a single LoadFollowUp entry to
  // loads.follow_ups, optionally applying a resolution (flip an
  // accessorial's status, or clear the manual flag) in the same
  // server-side read-modify-write so multi-tab edits can't lose
  // data.
  if (body.action === "add_follow_up") {
    if (!body.followUpNote || !body.followUpNote.trim()) {
      return c.json({ error: "validation_failed", errors: ["followUpNote required"] } satisfies ApiErrorResponse, 400);
    }
    const { data: existing, error: fetchErr } = await supabase
      .from("loads")
      .select("follow_ups,accessorials,billing_status,flagged_reason,flagged_note,flagged_at,flagged_by,is_tonu")
      .eq("id", loadId)
      .eq("org_id", orgId)
      .single();
    if (fetchErr) {
      console.error("[PATCH /v1/closeout/loads/:id add_follow_up] fetch failed:", fetchErr);
      return c.json({ error: "update_failed", detail: fetchErr.message } satisfies ApiErrorResponse, 500);
    }

    const priorFollowUps: FollowUpRow[] = Array.isArray(existing?.follow_ups)
      ? (existing!.follow_ups as unknown as FollowUpRow[])
      : [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const accessorialsArr: any[] = Array.isArray(existing?.accessorials) ? (existing!.accessorials as any[]) : [];

    const newEntry: FollowUpRow = {
      id:       globalThis.crypto.randomUUID(),
      at:       new Date().toISOString(),
      by:       body.actorName ?? null,
      note:     body.followUpNote.trim(),
      category: body.followUpCategory,
    };

    // Apply the optional resolution. We mutate `accessorialsArr`
    // and/or the flag fields in-place, then write everything back
    // in a single update.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const writeBack: Record<string, unknown> = {
      follow_ups: [...priorFollowUps, newEntry],
    };

    if (body.followUpResolution) {
      const r = body.followUpResolution;
      if (r.type === "accessorial_status") {
        if (!r.accessorialId || !r.newStatus) {
          return c.json(
            { error: "validation_failed", errors: ["resolution accessorialId + newStatus required"] } satisfies ApiErrorResponse,
            400,
          );
        }
        const target = accessorialsArr.find(a => a?.id === r.accessorialId);
        if (!target) {
          return c.json({ error: "not_found", detail: "accessorial not found on this load" } satisfies ApiErrorResponse, 404);
        }
        target.status = r.newStatus;
        newEntry.resolution = {
          type:           "accessorial_status",
          accessorialId:  r.accessorialId,
          newStatus:      r.newStatus,
        };
        writeBack.accessorials = accessorialsArr;
        writeBack.follow_ups   = [...priorFollowUps, newEntry];
      } else if (r.type === "flag_cleared") {
        // Clear the manual flag — the auto-flag still applies if
        // an impediment remains, so the load may stay in the
        // Flagged bucket. The user's explicit flag is what we're
        // unsetting here.
        writeBack.flagged_reason = null;
        writeBack.flagged_note   = null;
        writeBack.flagged_at     = null;
        writeBack.flagged_by     = null;
        if (existing?.billing_status === "on_hold") {
          // Drop billing_status back to 'pending' so the auto-flag
          // logic re-evaluates from scratch.
          writeBack.billing_status = "pending";
        }
        newEntry.resolution = { type: "flag_cleared" };
        writeBack.follow_ups = [...priorFollowUps, newEntry];
      } else if (r.type === "mark_tonu") {
        // TONU toggle — exempts the load from the missing-POD check.
        // The user can also un-mark (isTonu=false) if it was set in
        // error. Logged with a resolution chip in the timeline.
        if (typeof r.isTonu !== "boolean") {
          return c.json(
            { error: "validation_failed", errors: ["resolution isTonu (boolean) required"] } satisfies ApiErrorResponse,
            400,
          );
        }
        writeBack.is_tonu = r.isTonu;
        newEntry.resolution = { type: "mark_tonu" };
        writeBack.follow_ups = [...priorFollowUps, newEntry];
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: updErr } = await supabase
      .from("loads")
      .update(writeBack as any)
      .eq("id", loadId)
      .eq("org_id", orgId);
    if (updErr) {
      console.error("[PATCH /v1/closeout/loads/:id add_follow_up] write failed:", updErr);
      return c.json({ error: "update_failed", detail: updErr.message } satisfies ApiErrorResponse, 500);
    }
    return c.json({ ok: true, followUp: newEntry });
  }

  // Priority lives on the events table, not loads — handle separately
  // so it covers relay legs (both pickup and delivery events get the
  // same flag) and doesn't fight the loads-table whitelist below.
  if (body.action === "set_priority" || body.action === "clear_priority") {
    const next = body.action === "set_priority";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await supabase
      .from("events")
      .update({ priority: next } as any)
      .eq("load_id", loadId)
      .eq("org_id", orgId);
    if (error) {
      console.error("[PATCH /v1/closeout/loads/:id priority] failed:", error);
      return c.json({ error: "update_failed", detail: error.message } satisfies ApiErrorResponse, 500);
    }
    return c.json({ ok: true });
  }

  const update: Record<string, unknown> = {};
  const now = new Date().toISOString();

  switch (body.action) {
    case "verify":
      update.billing_status = "verified";
      update.verified_at    = now;
      update.verified_by    = body.actorName ?? null;
      // Verifying clears any pending flag — dispatcher decided to
      // release anyway.
      update.flagged_at     = null;
      update.flagged_by     = null;
      update.flagged_reason = null;
      update.flagged_note   = null;
      break;
    case "flag":
      if (!body.flagReason || !Object.hasOwn(PAPERWORK_FLAG_LABELS, body.flagReason)) {
        return c.json({ error: "validation_failed", errors: ["flagReason missing or unknown"] } satisfies ApiErrorResponse, 400);
      }
      update.billing_status = "on_hold";
      update.flagged_at     = now;
      update.flagged_by     = body.actorName ?? null;
      update.flagged_reason = body.flagReason;
      update.flagged_note   = body.flagNote ?? null;
      break;
    case "clear_flag":
      update.billing_status = "pending";
      update.flagged_at     = null;
      update.flagged_by     = null;
      update.flagged_reason = null;
      update.flagged_note   = null;
      break;
    case "set_invoice_docs":
      update.invoice_doc_ids = body.invoiceDocIds ?? [];
      break;
    case "mark_invoiced":
      update.billing_status = "invoiced";
      break;
    case "mark_paid":
      update.billing_status = "paid";
      break;
    case "reopen":
      update.billing_status = "pending";
      update.verified_at    = null;
      update.verified_by    = null;
      break;
    default:
      return c.json({ error: "validation_failed", errors: [`unknown action '${(body as { action?: string }).action}'`] } satisfies ApiErrorResponse, 400);
  }

  // Snapshot the prior billing_status BEFORE the write so we can
  // append a load-level audit entry for any closeout-driven
  // transition (verify, flag, clear_flag, mark_invoiced, mark_paid,
  // reopen — all funnel through this PATCH and set billing_status
  // in the switch above). Closeout writes only fire when the action
  // actually changes the value, but we still gate on `update`
  // containing a new billing_status before reading to avoid an
  // extra round-trip on no-op paths like set_invoice_docs.
  let priorBillingStatus: string | null = null;
  if ("billing_status" in update) {
    const { data: prior } = await supabase
      .from("loads")
      .select("billing_status")
      .eq("id", loadId)
      .eq("org_id", orgId)
      .maybeSingle();
    priorBillingStatus = (prior as { billing_status: string | null } | null)?.billing_status ?? null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await supabase.from("loads").update(update as any).eq("id", loadId).eq("org_id", orgId);
  if (error) {
    console.error("[PATCH /v1/closeout/loads/:id] failed:", error);
    return c.json({ error: "update_failed", detail: error.message } satisfies ApiErrorResponse, 500);
  }

  // Audit the billing-status transition. Loads-table audit (vs the
  // per-event one) since billing_status is a load-level field.
  // actorName preferred over the JWT name lookup because the
  // closeout UI passes the dispatcher's typed-in identity in the
  // body, matching verified_by / flagged_by semantics.
  if (
    "billing_status" in update &&
    update.billing_status !== priorBillingStatus
  ) {
    await appendLoadAudit(loadId, orgId, {
      changedAt:         new Date().toISOString(),
      changedByName:     body.actorName ?? "Closeout",
      prevBillingStatus: (priorBillingStatus ?? undefined) as never,
      newBillingStatus:  update.billing_status as never,
    });
  }

  // When transitioning AWAY from invoiced/paid back to an earlier
  // stage (verified, pending, on_hold), auto-void any non-void invoice
  // for the load. Otherwise the invoice row outlives the load's
  // state — the next "Generate & Send" finds the existing sent/paid
  // row and bails with "Already invoiced (status: sent). Refresh to
  // update the bucket.", leaving the dispatcher stuck.
  //
  // Voiding (rather than deleting) preserves the audit trail and the
  // void_reason explains why. The void endpoint itself sets
  // billing_status='verified' as a side effect; we DON'T call it here
  // because we've already written the target billing_status above,
  // and re-setting it would clobber the actor's chosen state
  // (e.g. reopen → pending should stay pending, not flip to verified).
  if (
    "billing_status" in update &&
    (priorBillingStatus === "invoiced" || priorBillingStatus === "paid") &&
    update.billing_status !== "invoiced" &&
    update.billing_status !== "paid"
  ) {
    const { data: voidedRows, error: voidErr } = await supabase
      .from("invoices")
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .update({
        status:      "void",
        void_reason: `Load reverted to ${update.billing_status as string} after invoicing`,
      } as any)
      .eq("org_id", orgId)
      .eq("load_id", loadId)
      .neq("status", "void")
      .select("id,invoice_number,status");
    if (voidErr) {
      // Best-effort: log + continue. The load update already succeeded;
      // the dispatcher can void manually if needed.
      console.warn("[closeout reopen → void invoice] failed:", voidErr.message);
    } else if (voidedRows && voidedRows.length > 0) {
      console.log(
        `[closeout] auto-voided ${voidedRows.length} invoice(s) for load ${loadId} (transition ${priorBillingStatus} → ${update.billing_status as string})`,
      );
    }
  }

  return c.json({ ok: true });
});

export default closeout;
