/**
 * /v1/payroll-notes — what dispatch wants payroll to know about a leg.
 *
 *   GET    /v1/payroll-notes?loadId=<uuid>       — one load's notes
 *   GET    /v1/payroll-notes?from=&to=           — notes on legs whose
 *                                                  start falls in a range
 *   POST   /v1/payroll-notes                     — { eventId, text }
 *   DELETE /v1/payroll-notes/:id
 *
 * NOT mounted under /v1/payroll: that whole router demands the payroll
 * module and payroll.access, which dispatchers do not have. Writing a
 * note is a dispatch action on a load, so it is gated on loads.edit;
 * reading is gated on loads.view, which both sides already hold.
 *
 * The range read exists because the payroll week is a set of legs, not
 * a set of loads, and sending a week's event ids in a query string is
 * how the calendar's stop read broke once already (a URL past ~640 ids
 * silently truncates). The server resolves the legs itself.
 */

import { Hono } from "hono";
import {
  type LegPayrollNote,
  type ListLegPayrollNotesResponse,
  type CreateLegPayrollNoteRequest,
  type CreateLegPayrollNoteResponse,
  type ApiErrorResponse,
} from "@fleetcal/types";

import { supabase } from "../lib/supabase.js";
import { fetchAllRows } from "../lib/fetchAllRows.js";
import type { AuthVariables } from "../middleware/clerk.js";
import { requireCapability } from "../middleware/require.js";

const payrollNotes = new Hono<{ Variables: AuthVariables }>();

interface NoteRow {
  id:          string;
  event_id:    string;
  load_id:     string | null;
  text:        string;
  author_id:   string | null;
  author_name: string | null;
  created_at:  string;
}

const COLS = "id,event_id,load_id,text,author_id,author_name,created_at";

function rowToNote(r: NoteRow): LegPayrollNote {
  return {
    id:         r.id,
    eventId:    r.event_id,
    loadId:     r.load_id,
    text:       r.text,
    authorId:   r.author_id,
    authorName: r.author_name,
    createdAt:  r.created_at,
  };
}

/** Longest range the week read will serve. A payroll week is 7 days;
 *  this leaves room for a month view without letting a caller ask for
 *  every note the org has ever written in one request. */
const MAX_RANGE_DAYS = 62;

// ── GET ────────────────────────────────────────────────────────────────

payrollNotes.get("/", requireCapability("loads.view"), async (c) => {
  const orgId  = c.get("orgId");
  const url    = new URL(c.req.url);
  const loadId = url.searchParams.get("loadId");
  const from   = url.searchParams.get("from");
  const to     = url.searchParams.get("to");

  if (loadId) {
    const { data, error } = await supabase
      .from("leg_payroll_notes")
      .select(COLS)
      .eq("org_id", orgId)
      .eq("load_id", loadId)
      .order("created_at", { ascending: true });
    if (error) {
      console.error("[GET /v1/payroll-notes?loadId] failed:", error);
      return c.json({ error: "fetch_failed", detail: error.message } satisfies ApiErrorResponse, 500);
    }
    const res: ListLegPayrollNotesResponse = {
      notes: ((data ?? []) as NoteRow[]).map(rowToNote),
    };
    return c.json(res);
  }

  if (!from || !to) {
    return c.json({
      error:  "validation_failed",
      errors: ["pass loadId, or both from and to (YYYY-MM-DD)"],
    } satisfies ApiErrorResponse, 400);
  }
  const spanMs = new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime();
  if (!Number.isFinite(spanMs) || spanMs < 0) {
    return c.json({
      error:  "validation_failed",
      errors: ["from and to must be YYYY-MM-DD with from <= to"],
    } satisfies ApiErrorResponse, 400);
  }
  if (spanMs > MAX_RANGE_DAYS * 86_400_000) {
    return c.json({
      error:  "validation_failed",
      errors: [`range cannot exceed ${MAX_RANGE_DAYS} days`],
    } satisfies ApiErrorResponse, 400);
  }

  // Two steps rather than an embedded join: resolve the week's legs,
  // then read their notes. events.start is a naive local string
  // (YYYY-MM-DDTHH:mm), so the range is a plain string comparison on
  // the date prefix, the same way every other calendar read filters
  // it — and `to` is inclusive of its whole day, hence T23:59 rather
  // than midnight.
  let ids: string[];
  try {
    const legs = await fetchAllRows<{ id: string }>(
      "GET /v1/payroll-notes legs",
      () => supabase
        .from("events")
        .select("id")
        .eq("org_id", orgId)
        .is("deleted_at", null)
        .gte("start", `${from}T00:00`)
        .lte("start", `${to}T23:59`),
    );
    ids = legs.map((r) => r.id);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error("[GET /v1/payroll-notes?from] leg fetch failed:", detail);
    return c.json({ error: "fetch_failed", detail } satisfies ApiErrorResponse, 500);
  }
  if (ids.length === 0) {
    return c.json({ notes: [] } satisfies ListLegPayrollNotesResponse);
  }

  // Chunked: `.in()` goes into the PostgREST query string, so a week
  // with hundreds of legs would blow the URL limit in one call.
  const CHUNK = 200;
  const notes: LegPayrollNote[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await supabase
      .from("leg_payroll_notes")
      .select(COLS)
      .eq("org_id", orgId)
      .in("event_id", ids.slice(i, i + CHUNK))
      .order("created_at", { ascending: true });
    if (error) {
      console.error("[GET /v1/payroll-notes?from] note fetch failed:", error);
      return c.json({ error: "fetch_failed", detail: error.message } satisfies ApiErrorResponse, 500);
    }
    for (const row of (data ?? []) as NoteRow[]) notes.push(rowToNote(row));
  }
  return c.json({ notes } satisfies ListLegPayrollNotesResponse);
});

// ── POST ───────────────────────────────────────────────────────────────

payrollNotes.post("/", requireCapability("loads.edit"), async (c) => {
  const orgId  = c.get("orgId");
  const userId = c.get("userId");
  const body   = await c.req.json<CreateLegPayrollNoteRequest>();

  const errors: string[] = [];
  if (!body || typeof body !== "object") errors.push("body must be an object");
  if (!body?.eventId) errors.push("eventId required");
  if (!body?.text?.trim()) errors.push("text required");
  if (body?.text && body.text.length > 2000) errors.push("text cannot exceed 2000 characters");
  if (errors.length) {
    return c.json({ error: "validation_failed", errors } satisfies ApiErrorResponse, 400);
  }

  // The leg must be this org's and still alive. Reading load_id from
  // the event rather than trusting the client keeps the denormalised
  // column honest — a note can't be filed against one load while
  // claiming to belong to another.
  const { data: legRaw, error: legErr } = await supabase
    .from("events")
    .select("id,load_id")
    .eq("id", body.eventId)
    .eq("org_id", orgId)
    .is("deleted_at", null)
    .maybeSingle();
  if (legErr) {
    console.error("[POST /v1/payroll-notes] leg lookup failed:", legErr);
    return c.json({ error: "fetch_failed", detail: legErr.message } satisfies ApiErrorResponse, 500);
  }
  const leg = legRaw as { id: string; load_id: string | null } | null;
  if (!leg) {
    return c.json({
      error:  "not_found",
      detail: "That leg no longer exists. Reload the load and try again.",
    } satisfies ApiErrorResponse, 404);
  }

  const insert = {
    org_id:      orgId,
    event_id:    leg.id,
    load_id:     leg.load_id,
    text:        body.text.trim(),
    author_id:   userId ?? null,
    author_name: body.authorName?.trim() || null,
  };

  const { data, error } = await supabase
    .from("leg_payroll_notes")
    .insert(insert as never)
    .select(COLS)
    .single();
  if (error || !data) {
    console.error("[POST /v1/payroll-notes] failed:", error);
    return c.json({ error: "create_failed", detail: error?.message } satisfies ApiErrorResponse, 500);
  }
  const res: CreateLegPayrollNoteResponse = { note: rowToNote(data as NoteRow) };
  return c.json(res, 201);
});

// ── DELETE ─────────────────────────────────────────────────────────────

payrollNotes.delete("/:id", requireCapability("loads.edit"), async (c) => {
  const orgId = c.get("orgId");
  const { error } = await supabase
    .from("leg_payroll_notes")
    .delete()
    .eq("id", c.req.param("id"))
    .eq("org_id", orgId);
  if (error) {
    console.error("[DELETE /v1/payroll-notes/:id] failed:", error);
    return c.json({ error: "delete_failed", detail: error.message } satisfies ApiErrorResponse, 500);
  }
  return c.body(null, 204);
});

export default payrollNotes;
