/**
 * GET /v1/asset-map — one answer per trailer: which load it holds,
 * whether it is loaded, which truck has it, and how sure we are.
 *
 * All derivation happens here rather than in the browser, so the web
 * map, the yard view and anything mobile later cannot drift apart on
 * the rules. The rules themselves are pure functions in
 * @fleetcal/types/assetMap, which is what lets
 * apps/api/scripts/asset-map-backtest.ts replay them over real history.
 *
 * Measured behaviour, backtested over 15 days of prod GPS:
 *   - an unverified binding agrees with GPS 84% of the time in the
 *     first fifth of a load's life and ~58% by the end, hence `stale`
 *   - GPS can verify only ~17% of observations at all; the rest are
 *     `expected` with nothing to check them against
 * Both numbers are why confidence ships on every row instead of the
 * endpoint pretending to know. See docs/asset-map-model.md.
 */

import { Hono } from "hono";
import {
  bindTrailersToLoads, activeBinding, custodyFor, cargoFor, reconcile,
  bindingAgeFraction, airMilesBetween,
  type AssetMapLeg, type AssetMapLoad, type TrailerBinding,
  type CargoState, type Confidence,
} from "@fleetcal/types";
import { supabase } from "../lib/supabase.js";
import type { AuthVariables } from "../middleware/clerk.js";

const assetMap = new Hono<{ Variables: AuthVariables }>();

/** Rows that look like trucks but are not vehicles. They must never
 *  hold a trailer — they showed up "carrying" freight in the first
 *  live run of this derivation. */
const PLACEHOLDER = /unassigned|swap/i;

/** Metres. Inside this of a saved location, proximity proves location
 *  but never custody: nine trailers sit at SLC Yard with two or three
 *  trucks inside 60 m of them. */
const YARD_RADIUS_M = 400;

const metres = (a: [number, number], b: [number, number]) =>
  airMilesBetween({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] }) * 1609.344;

/** Naive local "YYYY-MM-DDTHH:mm", the shape events store. */
function toLocal(iso: string | null | undefined, tz: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d).reduce<Record<string, string>>((m, x) => (m[x.type] = x.value, m), {});
  return `${p.year}-${p.month}-${p.day}T${p.hour === "24" ? "00" : p.hour}:${p.minute}`;
}

async function pageAll<T>(
  table: string, select: string, orgId: string,
  apply: (q: ReturnType<typeof supabase.from>) => unknown,
): Promise<T[]> {
  const out: T[] = [];
  for (let off = 0; ; off += 1000) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q: any = (supabase as any).from(table).select(select).eq("org_id", orgId);
    q = apply(q) ?? q;
    const { data, error } = await q.range(off, off + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    const batch = (data ?? []) as T[];
    out.push(...batch);
    if (batch.length < 1000) break;
  }
  return out;
}

export interface AssetMapTrailerRow {
  trailerId: number;
  name: string;
  trailerNumber: string | null;
  cargo: CargoState;
  confidence: Confidence;
  truckId: number | null;
  truckName: string | null;
  loadId: string | null;
  loadNum: string | null;
  broker: string | null;
  /** Where the binding says the freight is staged (the relay stop). */
  stagedAt: string | null;
  stagedSince: string | null;
  /** Live GPS. */
  lat: number | null;
  lon: number | null;
  address: string | null;
  fixAgeHours: number | null;
  /** Saved location the trailer is sitting in, if any. */
  yard: string | null;
  metresToExpected: number | null;
  /** Everything this trailer has carried recently, is carrying, and is
   *  booked to carry — the trailer-side equivalent of tapping a truck
   *  in FleetCal Go. */
  loads: AssetMapLoadRef[];
}

/** One load in a trailer's or truck's timeline. `phase` is relative to
 *  now, so the panel can show previous / current / upcoming the way
 *  FleetCal Go's asset map does. */
export interface AssetMapLoadRef {
  loadId: string;
  loadNum: string | null;
  broker: string | null;
  title: string | null;
  start: string;
  end: string;
  phase: "previous" | "current" | "upcoming";
  truckId: number | null;
  truckName: string | null;
  /** Server-cached road geometry for drawing the route, when warmed. */
  routePolyline: string | null;
}

export interface AssetMapTruckRow {
  assetId: number;
  name: string;
  color: string | null;
  lat: number | null;
  lon: number | null;
  locatedAt: string | null;
  address: string | null;
  /** Trailer this truck is believed to have, with how sure. */
  trailerId: number | null;
  trailerLabel: string | null;
  trailerConfidence: Confidence | null;
  loads: AssetMapLoadRef[];
}

export interface AssetMapUnrecordedRow {
  loadId: string;
  /** The leg that dropped the freight. Recording a trailer PATCHes
   *  this event's trailer_id — the same field drivers fill, so the
   *  correction lands in the canonical place and the binding forms
   *  exactly as it would have from a driver report. */
  legId: string;
  loadNum: string | null;
  broker: string | null;
  title: string | null;
  stagedAt: string | null;
  stagedSince: string | null;
  droppedBy: string | null;
  collectedBy: string | null;
  overdue: boolean;
}

assetMap.get("/", async (c) => {
  const orgId = c.get("orgId");
  const tz = c.req.query("tz") || "America/Denver";
  const now = toLocal(new Date().toISOString(), tz)!;
  // 60 days back covers any binding that could still be open; forward
  // far enough to see the next collection on a staged load.
  const from = toLocal(new Date(Date.now() - 60 * 864e5).toISOString(), tz)!;
  const to = toLocal(new Date(Date.now() + 30 * 864e5).toISOString(), tz)!;

  type LegRow = { id: string; load_id: string | null; leg_index: number | null; trailer_id: number | null; asset_id: number | null; start: string; end: string; status: string | null; title: string | null; route_polyline: string | null };
  type TrailerRow = { id: number; name: string; trailer_number: string | null; motive_vehicle_id: string | null; manual_asset_id: number | null; active_to: string | null };
  type AssetRow = { id: number; name: string; color: string | null; hidden: boolean | null; active_to: string | null };

  let legs: LegRow[], trailers: TrailerRow[], assets: AssetRow[], yards: Array<{ name: string; lat: number | null; lng: number | null }>;
  try {
    [legs, trailers, assets, yards] = await Promise.all([
      pageAll<LegRow>("events", "id,load_id,leg_index,trailer_id,asset_id,start,end,status,title,route_polyline", orgId,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (q: any) => q.is("deleted_at", null).eq("event_kind", "revenue").gte("start", from).lte("start", to)),
      pageAll<TrailerRow>("trailers", "id,name,trailer_number,motive_vehicle_id,manual_asset_id,active_to", orgId, (q) => q),
      pageAll<AssetRow>("assets", "id,name,color,hidden,active_to", orgId, (q) => q),
      pageAll<{ name: string; lat: number | null; lng: number | null }>("saved_locations", "name,lat,lng", orgId, (q) => q),
    ]);
  } catch (err) {
    console.error("[GET /v1/asset-map] load failed:", err);
    return c.json({ error: "asset_map_failed", detail: (err as Error).message }, 500);
  }

  const activeTrailers = trailers.filter(t => !t.active_to);
  const assetName = new Map(assets.map(a => [a.id, a.name]));
  const realTruck = new Set(assets.filter(a => !PLACEHOLDER.test(a.name)).map(a => a.id));

  const loadIds = Array.from(new Set(legs.map(l => l.load_id).filter((x): x is string => !!x)));
  type LoadRow = { id: string; load_num: string | null; broker: string | null; billing_status: string | null };
  const loadRows: LoadRow[] = [];
  const podAt = new Map<string, string>();
  for (let i = 0; i < loadIds.length; i += 200) {
    const chunk = loadIds.slice(i, i + 200);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [{ data: ld }, { data: dz }] = await Promise.all([
      (supabase as any).from("loads").select("id,load_num,broker,billing_status").eq("org_id", orgId).in("id", chunk),
      (supabase as any).from("load_documents").select("load_id,uploaded_at").eq("org_id", orgId).eq("kind", "pod").in("load_id", chunk),
    ]);
    loadRows.push(...((ld ?? []) as LoadRow[]));
    for (const d of (dz ?? []) as Array<{ load_id: string; uploaded_at: string }>) {
      const t = toLocal(d.uploaded_at, tz);
      if (!t) continue;
      const cur = podAt.get(d.load_id);
      if (!cur || t < cur) podAt.set(d.load_id, t);
    }
  }
  const loads = new Map<string, AssetMapLoad>(loadRows.map(l => [l.id, {
    id: l.id, loadNum: l.load_num, broker: l.broker,
    billingStatus: l.billing_status, podAt: podAt.get(l.id) ?? null,
  }]));

  const mapped: AssetMapLeg[] = legs
    .filter(l => l.asset_id == null || realTruck.has(l.asset_id))
    .map(l => ({
      id: l.id, loadId: l.load_id, legIndex: l.leg_index ?? 0,
      trailerId: l.trailer_id, assetId: l.asset_id,
      start: l.start, end: l.end, status: l.status,
    }));

  const bindings = bindTrailersToLoads(mapped, loads);
  const byTrailer = new Map<number, TrailerBinding[]>();
  for (const b of bindings) {
    const a = byTrailer.get(b.trailerId) ?? []; a.push(b); byTrailer.set(b.trailerId, a);
  }

  // Live positions, reusing the sample tables the hourly sweeps fill.
  // The samples are authoritative enough here and cost no Motive call.
  type Sample = { trailer_id?: number; asset_id?: number; lat: number; lon: number; address: string | null; located_at: string };
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [{ data: ts }, { data: vs }] = await Promise.all([
    (supabase as any).from("trailer_location_samples").select("trailer_id,lat,lon,address,located_at").eq("org_id", orgId).gte("located_at", since).order("located_at", { ascending: false }).limit(5000),
    (supabase as any).from("vehicle_location_samples").select("asset_id,lat,lon,address,located_at").eq("org_id", orgId).gte("located_at", since).order("located_at", { ascending: false }).limit(5000),
  ]);
  const lastT = new Map<number, Sample>();
  for (const s of (ts ?? []) as Sample[]) if (!lastT.has(s.trailer_id!)) lastT.set(s.trailer_id!, s);
  const lastV = new Map<number, Sample>();
  for (const s of (vs ?? []) as Sample[]) if (!lastV.has(s.asset_id!)) lastV.set(s.asset_id!, s);

  const yardPts = yards.filter(y => y.lat != null && y.lng != null)
    .map(y => ({ name: y.name, p: [y.lat as number, y.lng as number] as [number, number] }));
  const yardOf = (p: [number, number]): string | null => {
    let best: { n: string; d: number } | null = null;
    for (const y of yardPts) {
      const d = metres(p, y.p);
      if (d <= YARD_RADIUS_M && (!best || d < best.d)) best = { n: y.name, d };
    }
    return best?.n ?? null;
  };

  const legById = new Map(legs.map(l => [l.id, l]));
  const relayStopName = new Map<string, string>();
  {
    const stagedLegIds: string[] = [];
    for (const bs of byTrailer.values()) {
      const b = activeBinding(bs, now);
      if (!b) continue;
      const cu = custodyFor(b, now);
      if (cu.staged && cu.legId) stagedLegIds.push(cu.legId);
    }
    // Also every currently-staged load, trailer or not — the queue.
    for (const l of legs) if (l.load_id) stagedLegIds.push(l.id);
    const uniq = Array.from(new Set(stagedLegIds));
    for (let i = 0; i < uniq.length; i += 200) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data } = await (supabase as any).from("stops")
        .select("event_id,sequence,type,facility_name,city,state")
        .eq("org_id", orgId).in("event_id", uniq.slice(i, i + 200))
        .eq("type", "relay").order("sequence", { ascending: true });
      for (const s of (data ?? []) as Array<{ event_id: string; facility_name: string | null; city: string | null; state: string | null }>) {
        relayStopName.set(s.event_id, s.facility_name || [s.city, s.state].filter(Boolean).join(", ") || "relay point");
      }
    }
  }

  /** Collapse a set of legs into per-load timeline entries. A relay
   *  load has several legs; the panel wants one row per LOAD with the
   *  truck that is (or was) on it at the relevant moment. */
  const toLoadRefs = (ls: LegRow[], limit = 6): AssetMapLoadRef[] => {
    const byLoad = new Map<string, LegRow[]>();
    for (const l of ls) {
      if (!l.load_id) continue;
      const a = byLoad.get(l.load_id) ?? []; a.push(l); byLoad.set(l.load_id, a);
    }
    const refs: AssetMapLoadRef[] = [];
    for (const [lid, group] of byLoad) {
      group.sort((a, b) => ((a.leg_index ?? 0) - (b.leg_index ?? 0)) || a.start.localeCompare(b.start));
      const start = group[0].start;
      const end = group.reduce((m, g) => (g.end > m ? g.end : m), group[0].end);
      const live = group.find(g => g.start <= now && now <= g.end);
      const phase: AssetMapLoadRef["phase"] =
        live || (start <= now && now <= end) ? "current" : end < now ? "previous" : "upcoming";
      const leg = live ?? (phase === "previous" ? group[group.length - 1] : group[0]);
      const load = loads.get(lid);
      refs.push({
        loadId: lid,
        loadNum: load?.loadNum ?? null,
        broker: load?.broker ?? null,
        title: leg.title ?? null,
        start, end, phase,
        truckId: leg.asset_id,
        truckName: leg.asset_id != null ? assetName.get(leg.asset_id) ?? null : null,
        routePolyline: leg.route_polyline ?? null,
      });
    }
    // current first, then the nearest upcoming, then the most recent past
    const rank = { current: 0, upcoming: 1, previous: 2 } as const;
    refs.sort((a, b) =>
      (rank[a.phase] - rank[b.phase]) ||
      (a.phase === "previous" ? b.end.localeCompare(a.end) : a.start.localeCompare(b.start)));
    return refs.slice(0, limit);
  };

  const legsByTrailer = new Map<number, LegRow[]>();
  for (const l of legs) {
    if (l.trailer_id == null) continue;
    const a = legsByTrailer.get(l.trailer_id) ?? []; a.push(l); legsByTrailer.set(l.trailer_id, a);
  }
  const legsByAsset = new Map<number, LegRow[]>();
  for (const l of legs) {
    if (l.asset_id == null) continue;
    const a = legsByAsset.get(l.asset_id) ?? []; a.push(l); legsByAsset.set(l.asset_id, a);
  }

  const rows: AssetMapTrailerRow[] = activeTrailers.map(t => {
    const bs = byTrailer.get(t.id) ?? [];
    const b = activeBinding(bs, now);
    const cu = b ? custodyFor(b, now) : null;
    const cargo = cargoFor(b, now, cu ?? undefined);
    const fix = lastT.get(t.id);
    const p: [number, number] | null = fix ? [fix.lat, fix.lon] : null;
    const fixAgeHours = fix ? (Date.now() - Date.parse(fix.located_at)) / 3600_000 : null;
    const yard = p ? yardOf(p) : null;

    let metresToExpected: number | null = null;
    if (p && cu?.truckId != null) {
      const v = lastV.get(cu.truckId);
      if (v) metresToExpected = metres(p, [v.lat, v.lon]);
    }
    let nearestTruckId: number | null = null, nearestMetres: number | null = null, secondNearestMetres: number | null = null;
    if (p) {
      const ds: Array<[number, number]> = [];
      for (const [aid, v] of lastV) {
        if (!realTruck.has(aid)) continue;
        ds.push([metres(p, [v.lat, v.lon]), aid]);
      }
      ds.sort((x, y) => x[0] - y[0]);
      if (ds[0]) { nearestMetres = ds[0][0]; nearestTruckId = ds[0][1]; }
      if (ds[1]) secondNearestMetres = ds[1][0];
    }

    const { truckId, confidence } = reconcile(
      t.manual_asset_id ?? null,
      cu?.truckId ?? null,
      { metresToExpected, fixAgeHours, nearestTruckId, nearestMetres, secondNearestMetres, inYard: yard != null },
      b ? bindingAgeFraction(b, now) : undefined,
    );

    return {
      trailerId: t.id,
      name: t.name,
      trailerNumber: t.trailer_number,
      cargo,
      confidence,
      truckId,
      truckName: truckId != null ? assetName.get(truckId) ?? null : null,
      loadId: b?.loadId ?? null,
      loadNum: b?.loadNum ?? null,
      broker: b?.broker ?? null,
      stagedAt: cu?.staged && cu.legId ? relayStopName.get(cu.legId) ?? null : null,
      stagedSince: cu?.stagedSinceLegEnd ?? null,
      lat: p?.[0] ?? null,
      lon: p?.[1] ?? null,
      address: fix?.address ?? null,
      fixAgeHours,
      yard,
      metresToExpected,
      loads: toLoadRefs(legsByTrailer.get(t.id) ?? []),
    };
  });

  // Trucks, so the map can be built from one response. Each carries
  // the trailer the derivation gave it, read back off the trailer rows
  // so the two sides of the map can never disagree about a pairing.
  const trailerOfTruck = new Map<number, AssetMapTrailerRow>();
  for (const r of rows) {
    if (r.truckId == null) continue;
    const cur = trailerOfTruck.get(r.truckId);
    // A truck should hold one trailer; if the derivation offers two,
    // the better-evidenced claim wins rather than an arbitrary one.
    const rankOf = (c: Confidence) =>
      ["confirmed", "verified", "expected", "inferred", "stale", "contested", "unknown"].indexOf(c);
    if (!cur || rankOf(r.confidence) < rankOf(cur.confidence)) trailerOfTruck.set(r.truckId, r);
  }
  const trucks: AssetMapTruckRow[] = assets
    .filter(a => !a.active_to && !a.hidden && !PLACEHOLDER.test(a.name))
    .map(a => {
      const v = lastV.get(a.id);
      const tr = trailerOfTruck.get(a.id) ?? null;
      return {
        assetId: a.id,
        name: a.name,
        color: a.color ?? null,
        lat: v?.lat ?? null,
        lon: v?.lon ?? null,
        locatedAt: v?.located_at ?? null,
        address: v?.address ?? null,
        trailerId: tr?.trailerId ?? null,
        trailerLabel: tr ? (tr.trailerNumber || tr.name) : null,
        trailerConfidence: tr?.confidence ?? null,
        loads: toLoadRefs(legsByAsset.get(a.id) ?? []),
      };
    });

  // Freight staged with no trailer bound — the enforcement queue.
  const byLoad = new Map<string, LegRow[]>();
  for (const l of legs) {
    if (!l.load_id) continue;
    const a = byLoad.get(l.load_id) ?? []; a.push(l); byLoad.set(l.load_id, a);
  }
  const bound = new Set(rows.filter(r => r.loadId).map(r => r.loadId as string));
  const unrecorded: AssetMapUnrecordedRow[] = [];
  for (const [loadId, ls] of byLoad) {
    if (bound.has(loadId)) continue;
    if (ls.length < 2) continue;
    ls.sort((a, b) => ((a.leg_index ?? 0) - (b.leg_index ?? 0)) || a.start.localeCompare(b.start));
    if (ls.some(l => l.status === "cancelled" || l.status === "tonu")) continue;
    const done = ls.filter(l => l.end < now);
    const todo = ls.filter(l => l.start > now);
    const live = ls.some(l => l.start <= now && now <= l.end);
    if (live || done.length === 0 || todo.length === 0) continue;
    const last = done[done.length - 1];
    const load = loads.get(loadId);
    if (load?.podAt) continue;
    unrecorded.push({
      loadId,
      legId: last.id,
      loadNum: load?.loadNum ?? null,
      broker: load?.broker ?? null,
      title: last.title ?? null,
      stagedAt: relayStopName.get(last.id) ?? null,
      stagedSince: last.end,
      droppedBy: last.asset_id != null ? assetName.get(last.asset_id) ?? null : null,
      collectedBy: todo[0].asset_id != null ? assetName.get(todo[0].asset_id) ?? null : null,
      overdue: now > ls[ls.length - 1].end,
    });
  }
  unrecorded.sort((a, b) => (a.stagedSince ?? "").localeCompare(b.stagedSince ?? ""));

  return c.json({ now, tz, trailers: rows, trucks, unrecorded });
});

export default assetMap;
