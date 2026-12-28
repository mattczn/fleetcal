/**
 * Release speed — how long loads sit between delivery and release for
 * billing, and what is still waiting.
 *
 * Delivery = the final leg's `end` (naive text in the org's dispatch
 * zone). Release = loads.verified_at, a UTC instant that only closeout's
 * `verify` action writes and `reopen` clears, so a load that was reopened
 * and released again counts from its latest release. Imported loads
 * never had a verified_at and don't appear in the release numbers.
 *
 * A problem load is one that was ever flagged for a paperwork issue
 * (load_paperwork_flags, kept by a trigger on loads). Everything else is
 * a normal load.
 */

import {
  HIGH_VALUE_RELEASE_USD,
  RELEASE_GOAL_HOURS,
  type ReleaseKindStat,
  type ReleasePeriodStat,
  type ReleaseStatsResponse,
  type ReleaseTrend,
  type UnreleasedLoad,
} from "@fleetcal/types";

import { fetchAllRows } from "./fetchAllRows.js";
import { localDateString, startOfLocalDayOffset, zonedWallTimeToInstant } from "./hos.js";
import { getHosConfig } from "./hosService.js";
import { supabase } from "./supabase.js";

const HOUR_MS = 3_600_000;
const WINDOW_HOURS = [24, 48, 72, 168];
const DAYS = 7;
const WEEKS = 4;
const MONTHS = 12;
/** Keeps `.in()` filters well under PostgREST's URL length limit. */
const ID_CHUNK = 100;

const COLS =
  "id,load_id,end,relay_role,leg_index,driver_name," +
  "load:loads!inner(id,internal_load_id,load_num,broker,load_price,total_billable," +
  "billing_status,is_tonu,verified_at,verified_by,flagged_reason,flagged_note,flagged_at,flagged_by,deleted_at)";

export interface PaperworkFlagRow {
  load_id:    string;
  flagged_at: string;
  flagged_by: string | null;
}

export interface ReleaseEventRow {
  id:          string;
  load_id:     string;
  end:         string | null;
  relay_role:  string | null;
  leg_index:   number | null;
  driver_name: string | null;
  load: {
    id:               string;
    internal_load_id: number | null;
    load_num:         string | null;
    broker:           string | null;
    load_price:       number | null;
    total_billable:   number | null;
    billing_status:   string | null;
    is_tonu:          boolean | null;
    verified_at:      string | null;
    verified_by:      string | null;
    flagged_reason:   string | null;
    flagged_note:     string | null;
    flagged_at:       string | null;
    flagged_by:       string | null;
  };
}

interface LoadFact {
  load:        ReleaseEventRow["load"];
  drivers:     string[];
  deliveredMs: number | null;
  releasedMs:  number | null;
  /** First time the load was flagged; null = normal load. */
  flaggedMs:   number | null;
  billable:    number;
}

function isOpen(load: ReleaseEventRow["load"]): boolean {
  return load.billing_status === "pending" || load.billing_status === "on_hold";
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Naive "YYYY-MM-DDTHH:mm" in the org's zone → epoch ms. */
function localTextToMs(text: string | null, timeZone: string): number | null {
  const m = text?.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return null;
  return zonedWallTimeToInstant(+m[1], +m[2], +m[3], +m[4], +m[5], timeZone).getTime();
}

/** One fact per load. The delivery leg sets the delivery time; without
 *  one, the latest leg does. */
function toLoadFacts(rows: ReleaseEventRow[], firstFlagMs: Map<string, number>, timeZone: string): LoadFact[] {
  const legsByLoad = new Map<string, Map<string, ReleaseEventRow>>();
  for (const r of rows) {
    const legs = legsByLoad.get(r.load_id) ?? new Map<string, ReleaseEventRow>();
    legs.set(r.id, r);
    legsByLoad.set(r.load_id, legs);
  }
  return Array.from(legsByLoad.values(), legMap => {
    const legs = [...legMap.values()].sort((a, b) => (a.leg_index ?? 0) - (b.leg_index ?? 0));
    const last = legs.find(l => l.relay_role === "delivery")
      ?? legs.reduce((a, b) => ((b.end ?? "") > (a.end ?? "") ? b : a));
    const load = legs[0].load;
    return {
      load,
      drivers:     [...new Set(legs.map(l => l.driver_name).filter((n): n is string => !!n))],
      deliveredMs: localTextToMs(last.end, timeZone),
      // Flagging a released load puts it back on hold but leaves
      // verified_at behind, so the status decides.
      releasedMs:  load.verified_at && !isOpen(load) ? Date.parse(load.verified_at) : null,
      flaggedMs:   firstFlagMs.get(load.id) ?? null,
      billable:    Number(load.total_billable ?? load.load_price ?? 0) || 0,
    };
  });
}

/** Hours from delivery to release. Loads released ahead of their
 *  scheduled delivery count as 0 rather than pulling averages down. */
function releaseHours(f: LoadFact): number | null {
  if (f.releasedMs == null || f.deliveredMs == null) return null;
  return Math.max(0, (f.releasedMs - f.deliveredMs) / HOUR_MS);
}

type HoursFn = (f: LoadFact) => number | null;

function hoursOf(facts: LoadFact[], measure: HoursFn = releaseHours): number[] {
  return facts.map(measure).filter((h): h is number => h != null);
}

/** Hours from first flag to release — how long the problem took to fix. */
function resolveHours(f: LoadFact): number | null {
  if (f.releasedMs == null || f.flaggedMs == null) return null;
  return Math.max(0, (f.releasedMs - f.flaggedMs) / HOUR_MS);
}

function flagHours(f: LoadFact): number | null {
  if (f.flaggedMs == null || f.deliveredMs == null) return null;
  return Math.max(0, (f.flaggedMs - f.deliveredMs) / HOUR_MS);
}

function kindStat(facts: LoadFact[]): ReleaseKindStat {
  const hours = hoursOf(facts);
  return {
    released:               facts.length,
    deliveryToFlagHours:    median(hoursOf(facts, flagHours)),
    flagToReleaseHours:     median(hoursOf(facts, resolveHours)),
    deliveryToReleaseHours: median(hours),
    withinGoal:             within(hours),
  };
}

function within(hours: number[]): number {
  return hours.filter(h => h <= RELEASE_GOAL_HOURS).length;
}

/** First local day of each period, oldest first. */
export function periodStarts(now: Date, timeZone: string): { days: string[]; weeks: string[]; months: string[] } {
  const today = localDateString(now, timeZone);
  const [y, m, d] = today.split("-").map(Number);
  // Calendar arithmetic only, so UTC is safe here.
  const iso = (yy: number, mm: number, dd: number) => new Date(Date.UTC(yy, mm, dd)).toISOString().slice(0, 10);
  // Sat → Fri, the pay week every other report uses (web lib/periodRange).
  const sinceSaturday = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 1) % 7;
  const back = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, k) => f(n - 1 - k));
  return {
    days:   back(DAYS,   i => iso(y, m - 1, d - i)),
    weeks:  back(WEEKS,  i => iso(y, m - 1, d - sinceSaturday - 7 * i)),
    months: back(MONTHS, i => iso(y, m - 1 - i, 1)),
  };
}

export function computeReleaseStats(
  rows:        ReleaseEventRow[],
  /** loadId → first POD upload, for unreleased loads and those released in the last 30 days. */
  firstPodMs:  Map<string, number>,
  flags:       PaperworkFlagRow[],
  now:         Date,
  timeZone:    string,
): ReleaseStatsResponse {
  const nowMs = now.getTime();
  const firstFlagMs = new Map<string, number>();
  for (const f of flags) {
    const t = Date.parse(f.flagged_at);
    firstFlagMs.set(f.load_id, Math.min(t, firstFlagMs.get(f.load_id) ?? t));
  }
  const facts = toLoadFacts(rows, firstFlagMs, timeZone);
  const released = facts.filter(f => f.releasedMs != null);
  const releasedSince = (hours: number) => released.filter(f => f.releasedMs! > nowMs - hours * HOUR_MS);

  const localDay = (ms: number) => localDateString(new Date(ms), timeZone);
  const releaseDays  = released.map(f => ({ f, day: localDay(f.releasedMs!) }));

  const bucket = (starts: string[], keep: (f: LoadFact) => boolean, measure: HoursFn): ReleasePeriodStat[] => starts.map((start, i) => {
    const inPeriod = (r: { f: LoadFact; day: string }) =>
      r.day >= start && (i === starts.length - 1 || r.day < starts[i + 1]) && keep(r.f);
    const mine  = releaseDays.filter(inPeriod).map(r => r.f);
    const hours = hoursOf(mine, measure);
    return {
      start,
      released:    mine.length,
      avgHours:    mean(hours),
      medianHours: median(hours),
      withinGoal:  within(hours),
    };
  });

  const unreleased: UnreleasedLoad[] = facts
    .filter(f => isOpen(f.load) && f.deliveredMs != null && f.deliveredMs <= nowMs)
    .map(f => ({
      loadId:         f.load.id,
      internalLoadId: f.load.internal_load_id,
      loadNum:        f.load.load_num,
      broker:         f.load.broker,
      drivers:        f.drivers,
      deliveredAt:    new Date(f.deliveredMs!).toISOString(),
      hoursOpen:      (nowMs - f.deliveredMs!) / HOUR_MS,
      billable:       f.billable,
      highValue:      f.billable > HIGH_VALUE_RELEASE_USD,
      missingPod:     !f.load.is_tonu && !firstPodMs.has(f.load.id),
      flag:           f.load.billing_status === "on_hold"
        ? {
            reason:    f.load.flagged_reason ?? "other",
            note:      f.load.flagged_note,
            flaggedAt: f.load.flagged_at,
            flaggedBy: f.load.flagged_by,
          }
        : null,
    }))
    .sort((a, b) => Number(b.highValue) - Number(a.highValue) || b.hoursOpen - a.hoursOpen);

  const last30 = releasedSince(30 * 24);
  const toPod: number[] = [];
  const podToRelease: number[] = [];
  for (const f of last30) {
    const pod = firstPodMs.get(f.load.id);
    if (pod == null || f.deliveredMs == null) continue;
    toPod.push(Math.max(0, (pod - f.deliveredMs) / HOUR_MS));
    // Clock starts once the load is delivered AND the POD is in.
    podToRelease.push(Math.max(0, (f.releasedMs! - Math.max(pod, f.deliveredMs)) / HOUR_MS));
  }
  const byName = new Map<string, LoadFact[]>();
  for (const f of last30) {
    const name = f.load.verified_by?.trim() || "Unknown";
    byName.set(name, [...(byName.get(name) ?? []), f]);
  }
  const flaggedByName = new Map<string, number>();
  for (const f of flags) {
    if (Date.parse(f.flagged_at) <= nowMs - 30 * 24 * HOUR_MS) continue;
    const name = f.flagged_by?.trim() || "Unknown";
    flaggedByName.set(name, (flaggedByName.get(name) ?? 0) + 1);
  }

  // Reviewed = released or flagged. Only loads whose 24 hours are up count.
  const goalMs = RELEASE_GOAL_HOURS * HOUR_MS;
  const reviewDue = facts.filter(f => f.deliveredMs != null
    && f.deliveredMs + goalMs <= nowMs
    && f.deliveredMs + goalMs > nowMs - 30 * 24 * HOUR_MS);
  const reviewedInTime = reviewDue.filter(f =>
    Math.min(f.flaggedMs ?? Infinity, f.releasedMs ?? Infinity) <= f.deliveredMs! + goalMs);

  const starts = periodStarts(now, timeZone);
  const trend = (keep: (f: LoadFact) => boolean, measure: HoursFn): ReleaseTrend => ({
    days:   bucket(starts.days,   keep, measure),
    weeks:  bucket(starts.weeks,  keep, measure),
    months: bucket(starts.months, keep, measure),
  });
  const isProblem = (f: LoadFact) => f.flaggedMs != null;
  const isNormal  = (f: LoadFact) => f.flaggedMs == null;
  return {
    generatedAt: now.toISOString(),
    windows: WINDOW_HOURS.map(hours => {
      const mine = releasedSince(hours);
      return {
        hours,
        released:  mine.length,
        delivered: facts.filter(f => f.deliveredMs != null
          && f.deliveredMs <= nowMs && f.deliveredMs > nowMs - hours * HOUR_MS).length,
        highValue: mine.filter(f => f.billable > HIGH_VALUE_RELEASE_USD).length,
        avgHours:  mean(hoursOf(mine)),
      };
    }),
    trend: {
      all:     trend(() => true, releaseHours),
      normal:  trend(isNormal,   releaseHours),
      problem: trend(isProblem,  resolveHours),
    },
    unreleased,
    last30: {
      released:                 last30.length,
      medianDeliveryToPodHours: median(toPod),
      medianPodToReleaseHours:  median(podToRelease),
      releasedWithoutPod:       last30.filter(f => !f.load.is_tonu && !firstPodMs.has(f.load.id)).length,
      normal:  kindStat(last30.filter(isNormal)),
      problem: kindStat(last30.filter(isProblem)),
      reviewDue:      reviewDue.length,
      reviewedInTime: reviewedInTime.length,
      byPerson: [...new Set([...byName.keys(), ...flaggedByName.keys()])].map(name => {
        const mine  = byName.get(name) ?? [];
        const hours = hoursOf(mine);
        return {
          name,
          released:   mine.length,
          flagged:    flaggedByName.get(name) ?? 0,
          avgHours:   mean(hours),
          withinGoal: within(hours),
        };
      }).sort((a, b) => b.released - a.released || b.flagged - a.flagged),
    },
  };
}

export async function getReleaseStats(orgId: string, now = new Date()): Promise<ReleaseStatsResponse> {
  const { timeZone } = await getHosConfig(orgId);
  const starts = periodStarts(now, timeZone);
  const since = [starts.days[0], starts.weeks[0], starts.months[0]].sort()[0];
  const [y, m, d] = since.split("-").map(Number);
  const sinceInstant = zonedWallTimeToInstant(y, m, d, 0, 0, timeZone).toISOString();
  // Reviewed-in-time looks back 30 days plus the 24h goal. A day of slack
  // on each side keeps zone offsets from cutting anything off.
  const reviewFrom = localDateString(startOfLocalDayOffset(now, timeZone, -32), timeZone);
  const endBefore = localDateString(startOfLocalDayOffset(now, timeZone, 1), timeZone);

  const base = () => supabase
    .from("events")
    .select(COLS)
    .eq("org_id", orgId)
    .eq("event_kind", "revenue")
    .is("deleted_at", null)
    .neq("status", "cancelled")
    .is("load.deleted_at", null);

  // Released loads and open loads each arrive with every leg. The third
  // adds recent deliveries that are neither (invoiced without a release),
  // so the delivered counts are complete.
  const [releasedRows, openRows, deliveredRows, flags] = await Promise.all([
    fetchAllRows<ReleaseEventRow>("release-stats released", () => base().gte("load.verified_at", sinceInstant)),
    fetchAllRows<ReleaseEventRow>("release-stats open", () => base().in("load.billing_status", ["pending", "on_hold"])),
    fetchAllRows<ReleaseEventRow>("release-stats delivered", () => base().gte("end", reviewFrom).lt("end", endBefore)),
    // Not in the generated Database types yet.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fetchAllRows<PaperworkFlagRow>("release-stats flags", () => (supabase as any)
      .from("load_paperwork_flags")
      .select("id,load_id,flagged_at,flagged_by")
      .eq("org_id", orgId)),
  ]);

  const cutoff30 = now.getTime() - 30 * 24 * HOUR_MS;
  const podLoadIds = [...new Set([
    ...openRows.map(r => r.load_id),
    ...releasedRows.filter(r => Date.parse(r.load.verified_at!) > cutoff30).map(r => r.load_id),
  ])];
  const chunks: string[][] = [];
  for (let i = 0; i < podLoadIds.length; i += ID_CHUNK) chunks.push(podLoadIds.slice(i, i + ID_CHUNK));
  const pods = (await Promise.all(chunks.map(ids =>
    fetchAllRows<{ load_id: string; uploaded_at: string }>("release-stats pods", () => supabase
      .from("load_documents")
      .select("id,load_id,uploaded_at")
      .eq("org_id", orgId)
      .eq("kind", "pod")
      .in("load_id", ids)),
  ))).flat();
  const firstPodMs = new Map<string, number>();
  for (const p of pods) {
    const t = Date.parse(p.uploaded_at);
    const prev = firstPodMs.get(p.load_id);
    if (prev == null || t < prev) firstPodMs.set(p.load_id, t);
  }

  return computeReleaseStats([...releasedRows, ...openRows, ...deliveredRows], firstPodMs, flags, now, timeZone);
}
