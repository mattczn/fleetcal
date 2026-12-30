/**
 * Which truck did this fuel go into?
 *
 * Layers, strongest last:
 *   card      a card tied to one truck names that truck
 *   location  which trucks were stopped at that station that day
 *   tank      whose tank rose by about the gallons bought
 *
 * What the driver typed at the pump and driver fuel reports are not
 * enforced, so they are never evidence here.
 *
 * Pure functions only: jobs/fuelTruckCheck.ts feeds them live data.
 */

/** Pump, parking and map error. */
const STATION_RADIUS_MI = 0.25;
/** Gallons in one percent of the tank, across the fleet's 95–140 gal tanks. */
const GAL_PER_PCT_MIN = 0.8;
const GAL_PER_PCT_MAX = 1.8;
/** A full gauge stops rising, so the rise understates the gallons. */
const FULL_PCT = 94;
/** Smaller moves are fuel sloshing, not a fill. */
const MIN_RISE_PCT = 8;
/** Smaller purchases don't move the gauge enough to see. */
const MIN_TANK_GALLONS = 20;
const READINGS = 15;
const MIN_READINGS = 5;
/** The next drive starting farther than this from the last one's end means
 *  the truck moved without GPS, so its absence proves nothing. */
const LOST_MI = 2;
const MIN = 60_000;
const HOUR = 60 * MIN;
/** Trucks creep between pump and parking, which splits one visit in two. */
const SAME_VISIT_MS = 3 * HOUR;

type LatLng = readonly [number, number];

export interface Drive { assetId: number; start: number; end: number; from: LatLng; to: LatLng }
export interface TankPoint { t: number; pct: number }

export interface Purchase {
  id: string;
  station: string;
  /** Null when the station isn't one we have coordinates for. */
  at: LatLng | null;
  /** Receipt date, YYYY-MM-DD. */
  date: string;
  gallons: number;
  card: string | null;
  assetId: number | null;
}

export type TruckCheck =
  /** Location and tank agree with the truck it is on. */
  | "confirmed"
  /** Nothing conclusive either way. */
  | "unchecked"
  /** On one truck, but location and tank both point to another. */
  | "conflict"
  /** No truck yet; location and tank both point to one. */
  | "found"
  /** No truck yet; one likely truck, but not proven. */
  | "suggested";

export interface TruckDecision { id: string; check: TruckCheck; suggestedAssetId: number | null }

interface Stop { assetId: number; arrive: number; leave: number; at: LatLng; lost: boolean }
type TankVerdict = "fits" | "no" | "unknown";
interface Evidence { assetId: number; arrive: number; tank: TankVerdict }

function milesBetween(a: LatLng, b: LatLng): number {
  return Math.hypot((a[0] - b[0]) * 69, (a[1] - b[1]) * 69 * Math.cos((a[0] * Math.PI) / 180));
}

const median = (points: TankPoint[]): number =>
  points.map((p) => p.pct).sort((a, b) => a - b)[points.length >> 1]!;

/** Receipt dates are UTC for card imports and local for emailed ones. */
function purchaseWindow(date: string): [number, number] {
  const day = Date.parse(`${date}T00:00:00Z`);
  return [day, day + 31 * HOUR];
}

function stopsOf(drives: Drive[], now: number): Stop[] {
  const byTruck = new Map<number, Drive[]>();
  for (const d of drives) byTruck.set(d.assetId, [...(byTruck.get(d.assetId) ?? []), d]);
  return [...byTruck.values()].flatMap((list) => {
    list.sort((a, b) => a.start - b.start);
    return list.map((d, i) => {
      const next = list[i + 1];
      return {
        assetId: d.assetId, arrive: d.end, at: d.to,
        leave: Math.max(d.end, next?.start ?? now),
        lost: next ? milesBetween(d.to, next.from) > LOST_MI : false,
      };
    });
  });
}

/** Stops at this purchase's station while it could have happened. */
function stopsAt(p: Purchase, stops: Stop[]): Stop[] {
  const at = p.at;
  if (!at || p.gallons < MIN_TANK_GALLONS) return [];
  const [from, to] = purchaseWindow(p.date);
  return stops.filter((s) => s.arrive <= to && s.leave >= from && milesBetween(at, s.at) <= STATION_RADIUS_MI);
}

/** The truck-days of tank history checkPurchases will look at. */
export function tankDaysNeeded(purchases: Purchase[], drives: Drive[], now: number): { assetId: number; day: string }[] {
  const stops = stopsOf(drives, now);
  const need = new Map<string, { assetId: number; day: string }>();
  for (const s of purchases.flatMap((p) => stopsAt(p, stops))) {
    for (const t of [s.arrive - 24 * HOUR, s.arrive, s.leave, s.leave + 24 * HOUR]) {
      if (t > now) continue;
      const day = new Date(t).toISOString().slice(0, 10);
      need.set(`${s.assetId} ${day}`, { assetId: s.assetId, day });
    }
  }
  return [...need.values()];
}

/** Tank before arriving against tank after leaving. The gauge settles only
 *  after a few miles, so the first ten minutes on the road are skipped. */
function tankCheck(points: TankPoint[], stop: Stop, amounts: number[]): TankVerdict {
  const before = points.filter((p) => p.t <= stop.arrive && p.t >= stop.arrive - 24 * HOUR).slice(-READINGS);
  const after = points.filter((p) => p.t >= stop.leave + 10 * MIN && p.t <= stop.leave + 24 * HOUR).slice(0, READINGS);
  if (before.length < MIN_READINGS || after.length < MIN_READINGS) return "unknown";
  const from = median(before);
  const to = median(after);
  if (to - from < MIN_RISE_PCT) return "no";
  const fits = amounts.some((gal) =>
    gal / (to - from) >= GAL_PER_PCT_MIN
    && gal / ((to >= FULL_PCT ? 100 : to) - from) <= GAL_PER_PCT_MAX);
  return fits ? "fits" : "no";
}

function decide(p: Purchase, seen: Evidence[], tracked: boolean): TruckDecision {
  const fits = seen.filter((e) => e.tank === "fits");
  const unknown = seen.filter((e) => e.tank === "unknown");
  if (p.assetId != null) {
    if (fits.some((e) => e.assetId === p.assetId)) return { id: p.id, check: "confirmed", suggestedAssetId: null };
    const sure = tracked && !unknown.some((e) => e.assetId === p.assetId);
    return fits.length === 1 && sure
      ? { id: p.id, check: "conflict", suggestedAssetId: fits[0]!.assetId }
      : { id: p.id, check: "unchecked", suggestedAssetId: null };
  }
  if (fits.length === 1) {
    return { id: p.id, check: unknown.length ? "suggested" : "found", suggestedAssetId: fits[0]!.assetId };
  }
  return fits.length === 0 && unknown.length === 1
    ? { id: p.id, check: "suggested", suggestedAssetId: unknown[0]!.assetId }
    : { id: p.id, check: "unchecked", suggestedAssetId: null };
}

/**
 * Check a batch together: a fill explained by one purchase must not also
 * count as evidence for another. Pass every purchase in the period, not
 * only the ones that need an answer.
 */
export function checkPurchases(
  purchases: Purchase[], drives: Drive[], tanks: Map<number, TankPoint[]>, now: number,
): TruckDecision[] {
  const stops = stopsOf(drives, now);
  const lookup = (p: Purchase, claimed: Evidence[]): TruckDecision & { seen: Evidence[] } => {
    // Two swipes at one stop fill the tank together.
    const sameStop = purchases
      .filter((o) => o.card === p.card && o.station === p.station && o.date === p.date && o.assetId === p.assetId)
      .reduce((sum, o) => sum + o.gallons, 0);
    const best = new Map<number, Evidence>();
    const rank = { fits: 2, unknown: 1, no: 0 };
    for (const s of stopsAt(p, stops)) {
      if (claimed.some((c) => c.assetId === s.assetId && Math.abs(c.arrive - s.arrive) < SAME_VISIT_MS)) continue;
      const tank = tankCheck(tanks.get(s.assetId) ?? [], s, [p.gallons, sameStop]);
      const old = best.get(s.assetId);
      if (!old || rank[tank] > rank[old.tank]) best.set(s.assetId, { assetId: s.assetId, arrive: s.arrive, tank });
    }
    const [from, to] = purchaseWindow(p.date);
    const own = stops.filter((s) => s.assetId === p.assetId && s.arrive <= to && s.leave >= from);
    const seen = [...best.values()];
    return { ...decide(p, seen, own.length > 0 && !own.some((s) => s.lost)), seen };
  };

  const first = purchases.map((p) => ({ p, r: lookup(p, []) }));
  const claimed = first.flatMap(({ p, r }) =>
    r.check === "confirmed" ? r.seen.filter((e) => e.assetId === p.assetId && e.tank === "fits") : []);
  const second = first.map(({ p, r }) => (r.check === "confirmed" ? r : lookup(p, claimed)));

  // Two purchases can't both be the same fill, so neither is proven.
  return second.map((r) => {
    const arrive = r.seen.find((e) => e.assetId === r.suggestedAssetId)?.arrive ?? 0;
    const shared = second.some((o) => o.id !== r.id && o.suggestedAssetId === r.suggestedAssetId
      && o.seen.some((e) => e.assetId === r.suggestedAssetId && Math.abs(e.arrive - arrive) < SAME_VISIT_MS));
    const check: TruckCheck = r.check === "found" && shared ? "suggested" : r.check;
    return { id: r.id, check, suggestedAssetId: r.suggestedAssetId };
  });
}
