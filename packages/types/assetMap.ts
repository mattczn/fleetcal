/**
 * Asset map — trailer bindings, custody, cargo and confidence.
 *
 * Pure. No I/O, no clock reads, no timezone maths: every time in and
 * out is a naive local "YYYY-MM-DDTHH:mm" string compared
 * lexicographically, the same convention `events.start` / `events.end`
 * already use across this codebase. Callers convert UTC timestamps
 * (PODs, GPS fixes) into that shape before calling in. That keeps the
 * rules testable against prod history with a script, which is how
 * every threshold in docs/asset-map-model.md was derived.
 *
 * The model, in one line: a reported trailer binds to the LOAD and
 * rides it across every leg until the freight comes off; custody and
 * cargo are then read off that binding, and GPS only ever confirms or
 * disputes what the binding already said.
 *
 * See docs/asset-map-model.md for the measurements behind each rule.
 */

export interface AssetMapLeg {
  id: string;
  loadId: string | null;
  legIndex: number;
  /** Driver- or dispatch-reported trailer on THIS leg. Usually null. */
  trailerId: number | null;
  /** The truck. Placeholders must be filtered out by the caller. */
  assetId: number | null;
  start: string;
  end: string;
  /** Soft-deleted legs are excluded by the caller, not here. */
  status?: string | null;
}

export interface AssetMapLoad {
  id: string;
  loadNum?: string | null;
  broker?: string | null;
  billingStatus?: string | null;
  /** POD upload time as a naive local string, or null when none. */
  podAt?: string | null;
}

/** Billing states that mean the freight came off and was billed. */
const BILLED = new Set(["verified", "invoiced", "paid"]);

/** Leg statuses that mean the leg never ran. */
const DEAD_LEG = new Set(["cancelled", "tonu"]);

export type BindingClose = "pod" | "billed" | "superseded" | null;

export interface TrailerBinding {
  trailerId: number;
  loadId: string;
  loadNum?: string | null;
  broker?: string | null;
  /** First leg start — when the freight went on. */
  start: string;
  /** Last leg end, as scheduled. NOT when the binding closes. */
  scheduledEnd: string;
  /** When the freight actually came off, if we know. */
  closedAt: string | null;
  closedBy: BindingClose;
  legs: AssetMapLeg[];
  /** True when every leg of the load is a single leg — Matt's local
   *  quick-turn case, where supersession often fails to fire. Phase 1
   *  marks these rather than trusting them. See model doc §9. */
  singleLeg: boolean;
}

/**
 * Bind reported trailers to loads.
 *
 * One report anywhere on a load covers the whole load: 43 relay loads
 * name a trailer on some legs and leave others blank, and zero name
 * DIFFERENT trailers on different legs, so the trailer belongs to the
 * load rather than the leg.
 *
 * A binding closes at the EARLIEST of POD, billing movement, or the
 * same trailer being bound to a later load. That last clause is not
 * decoration: 48 of 526 consecutive load-pairs on a trailer (9%)
 * overlap on schedule alone, and a trailer cannot hold two loads, so
 * without supersession the model emits impossible states on nearly one
 * handoff in ten.
 */
export function bindTrailersToLoads(
  legs: AssetMapLeg[],
  loads: Map<string, AssetMapLoad>,
): TrailerBinding[] {
  const byLoad = new Map<string, AssetMapLeg[]>();
  for (const l of legs) {
    if (!l.loadId) continue;
    if (DEAD_LEG.has(l.status ?? "")) continue;
    const arr = byLoad.get(l.loadId) ?? [];
    arr.push(l);
    byLoad.set(l.loadId, arr);
  }

  const out: TrailerBinding[] = [];
  for (const [loadId, ls] of byLoad) {
    const named = ls.map(l => l.trailerId).filter((t): t is number => t != null);
    if (named.length === 0) continue;
    // Zero loads in prod name two trailers; if one ever does, the
    // earliest leg's answer wins rather than throwing the load away.
    ls.sort((a, b) => (a.legIndex - b.legIndex) || a.start.localeCompare(b.start));
    const trailerId = ls.find(l => l.trailerId != null)!.trailerId!;
    const load = loads.get(loadId);
    const podAt = load?.podAt ?? null;
    const billed = BILLED.has((load?.billingStatus ?? "").toLowerCase());
    const scheduledEnd = ls.reduce((m, l) => (l.end > m ? l.end : m), ls[0].end);

    // POD wins over billing when both exist — it is the earlier and
    // more direct evidence. PODs land BEFORE the scheduled leg end 32%
    // of the time, so this is not merely a tidy-up.
    const closedAt = podAt ?? (billed ? scheduledEnd : null);
    out.push({
      trailerId,
      loadId,
      loadNum: load?.loadNum ?? null,
      broker: load?.broker ?? null,
      start: ls[0].start,
      scheduledEnd,
      closedAt,
      closedBy: podAt ? "pod" : billed ? "billed" : null,
      legs: ls,
      singleLeg: ls.length === 1,
    });
  }

  // Supersession, per trailer, in time order.
  const byTrailer = new Map<number, TrailerBinding[]>();
  for (const b of out) {
    const arr = byTrailer.get(b.trailerId) ?? [];
    arr.push(b);
    byTrailer.set(b.trailerId, arr);
  }
  for (const arr of byTrailer.values()) {
    arr.sort((a, b) => a.start.localeCompare(b.start));
    for (let i = 0; i < arr.length - 1; i++) {
      const cur = arr[i], next = arr[i + 1];
      const openEnd = cur.closedAt ?? cur.scheduledEnd;
      if (next.start < openEnd) {
        cur.closedAt = next.start;
        cur.closedBy = cur.closedBy ?? "superseded";
      }
    }
  }
  return out;
}

/** The binding covering `now` for this trailer, if any. */
export function activeBinding(bindings: TrailerBinding[], now: string): TrailerBinding | null {
  let best: TrailerBinding | null = null;
  for (const b of bindings) {
    if (b.start > now) continue;
    if (b.closedAt != null && b.closedAt <= now) continue;
    if (!best || b.start > best.start) best = b;
  }
  return best;
}

export type CargoState =
  | "empty"
  | "loaded_rolling"
  | "loaded_staged"
  | "loaded_overdue"
  | "unknown";

export interface Custody {
  /** Truck the binding expects to have it, null when staged. */
  truckId: number | null;
  /** The leg that produced the answer. */
  legId: string | null;
  /** Now sits between two legs — freight parked, no truck. */
  staged: boolean;
  /** Hours since the leg that dropped it ended. */
  stagedSinceLegEnd: string | null;
}

/**
 * Which truck the binding expects, and whether the trailer is parked
 * between legs. Expectation only — GPS reconciles it separately.
 */
export function custodyFor(b: TrailerBinding, now: string): Custody {
  const legs = [...b.legs].sort((x, y) => (x.legIndex - y.legIndex) || x.start.localeCompare(y.start));
  const live = legs.filter(l => l.start <= now && now <= l.end);
  if (live.length > 0) {
    // Relay overlap: the soonest-ending leg is the one holding it,
    // matching how the driver chip and the safety resolver pick.
    const l = live.reduce((m, x) => (x.end < m.end ? x : m), live[0]);
    return { truckId: l.assetId, legId: l.id, staged: false, stagedSinceLegEnd: null };
  }
  const done = legs.filter(l => l.end < now);
  const todo = legs.filter(l => l.start > now);
  if (done.length > 0 && todo.length > 0) {
    const last = done[done.length - 1];
    return { truckId: null, legId: last.id, staged: true, stagedSinceLegEnd: last.end };
  }
  if (done.length > 0) {
    const last = done[done.length - 1];
    return { truckId: last.assetId, legId: last.id, staged: false, stagedSinceLegEnd: null };
  }
  return { truckId: null, legId: null, staged: false, stagedSinceLegEnd: null };
}

/**
 * Loaded or empty.
 *
 * Never clears on a schedule. A missed delivery leaves the freight in
 * the trailer, and the whole point of this view is not offering up a
 * trailer that is full — so `loaded_overdue` is a state, not an edge
 * case. RXO 24752186 sat six days past its first delivery with three
 * reissued rate-cons and no POD.
 */
export function cargoFor(b: TrailerBinding | null, now: string, custody?: Custody): CargoState {
  if (!b) return "empty";
  if (b.start > now) return "empty";
  if (b.closedAt != null && b.closedAt <= now) return "empty";
  // Past the last scheduled leg with nothing saying it came off.
  if (now > b.scheduledEnd) return "loaded_overdue";
  if (custody?.staged) return "loaded_staged";
  return "loaded_rolling";
}

export type Confidence =
  | "confirmed"
  | "verified"
  | "expected"
  | "stale"
  | "contested"
  | "inferred"
  | "unknown";

export interface Observation {
  /** Metres from the trailer's fix to the expected truck's fix. */
  metresToExpected: number | null;
  /** Fix age in hours; null when there is no fix at all. */
  fixAgeHours: number | null;
  /** Nearest truck by GPS, for the no-binding case. */
  nearestTruckId: number | null;
  nearestMetres: number | null;
  secondNearestMetres: number | null;
  /** Trailer sits inside a known yard, where proximity proves nothing. */
  inYard: boolean;
}

/**
 * A binding decays. Backtested over 15 days of prod GPS: an unverified
 * binding agrees with GPS 84% of the time in the first fifth of the
 * load's life and about 58% by the end, because trailers get swapped
 * mid-route and nobody retypes the dispatch record. So "the load says
 * CT-2030" is a much stronger claim on day one than on day four, and
 * presenting both as plain `expected` would overstate the old one.
 *
 * Past this fraction of the scheduled span, an unverified binding is
 * reported as `stale` rather than `expected`.
 */
export const STALE_AFTER_FRACTION = 0.6;

export const FRESH_FIX_HOURS = 2;
export const TOGETHER_METRES = 150;
export const CONTESTED_METRES = 2000;
export const MARGIN_RATIO = 5;

/**
 * Reconcile expectation against observation.
 *
 * GPS never creates a pairing on its own except in the one case it
 * genuinely can: no binding at all, a fresh fix, one truck close and
 * the next far away — the Denver case. Inside a yard proximity is
 * discarded entirely; nine trailers sit at SLC Yard with two or three
 * trucks inside 60 m.
 */
export function reconcile(
  manualTruckId: number | null,
  expectedTruckId: number | null,
  obs: Observation,
  /** How far through its scheduled span the binding is: 0 at pickup,
   *  1 at scheduled delivery, >1 once overdue. Omit when there is no
   *  binding. */
  bindingAge?: number,
): { truckId: number | null; confidence: Confidence } {
  if (manualTruckId != null) return { truckId: manualTruckId, confidence: "confirmed" };

  const fresh = obs.fixAgeHours != null && obs.fixAgeHours <= FRESH_FIX_HOURS;

  if (expectedTruckId != null) {
    if (fresh && obs.metresToExpected != null) {
      if (obs.metresToExpected <= TOGETHER_METRES) {
        return { truckId: expectedTruckId, confidence: "verified" };
      }
      if (obs.metresToExpected > CONTESTED_METRES) {
        return { truckId: expectedTruckId, confidence: "contested" };
      }
    }
    return {
      truckId: expectedTruckId,
      confidence: bindingAge != null && bindingAge > STALE_AFTER_FRACTION ? "stale" : "expected",
    };
  }

  if (
    fresh && !obs.inYard &&
    obs.nearestTruckId != null && obs.nearestMetres != null &&
    obs.nearestMetres <= TOGETHER_METRES &&
    (obs.secondNearestMetres == null ||
      obs.secondNearestMetres >= obs.nearestMetres * MARGIN_RATIO)
  ) {
    return { truckId: obs.nearestTruckId, confidence: "inferred" };
  }

  return { truckId: null, confidence: "unknown" };
}

/** How far through its scheduled span a binding is: 0 at pickup, 1 at
 *  scheduled delivery, >1 once overdue. Feeds `reconcile` so an old
 *  unverified binding reads `stale` rather than `expected`. */
export function bindingAgeFraction(b: TrailerBinding, now: string): number {
  const t = Date.parse(now + "Z");
  const a = Date.parse(b.start + "Z");
  const z = Date.parse(b.scheduledEnd + "Z");
  if (!Number.isFinite(t) || !Number.isFinite(a) || !Number.isFinite(z) || z <= a) return 0;
  return (t - a) / (z - a);
}
