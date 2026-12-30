/**
 * Check which truck each recent fuel purchase went into.
 *
 * For orgs with fuel_settings.truckCheck on. Purchases with no truck get
 * one only when location and tank both point to a single truck. A purchase
 * already on a truck is never moved, only flagged for a person. Anything a
 * person set (truck_check = 'manual') is left alone.
 */

import { parseFuelStation, FUEL_STATION_COORDS } from "@fleetcal/types";
import { supabase as supabaseTyped } from "../lib/supabase.js";
import { fetchAllRows } from "../lib/fetchAllRows.js";
import { checkPurchases, tankDaysNeeded, type Drive, type Purchase, type TankPoint } from "../lib/fuelTruckMatcher.js";

// The new columns aren't in the generated types yet.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const supabase = supabaseTyped as any;

const DAY = 86_400_000;
/** Mudflap can post a purchase up to ten days late. */
const LOOKBACK_DAYS = 10;
/** Gauge readings and drives keep arriving after the receipt does. */
const RECHECK_DAYS = 3;
const MOTIVE_WORKERS = 4;

interface PurchaseRow {
  id: string; transaction_date: string; location: string | null; diesel_gallons: number | null;
  payment_last4: string | null; asset_id: number | null; truck_check: string | null; suggested_asset_id: number | null;
}
interface DriveRow {
  asset_id: number; start_time: string; end_time: string;
  origin_lat: number | null; origin_lon: number | null; destination_lat: number; destination_lon: number;
}
interface MotiveHistory {
  vehicle_locations?: { vehicle_location: { located_at: string; fuel_primary_remaining_percentage?: number | null } }[];
}

export interface FuelTruckCheckResult { orgId: string; checked: number; assigned: number; flagged: number }

const isoDay = (t: number) => new Date(t).toISOString().slice(0, 10);

async function tankHistory(apiKey: string, motiveId: string, day: string): Promise<TankPoint[]> {
  const url = `https://api.keeptruckin.com/v2/vehicle_locations/${motiveId}?start_date=${day}&end_date=${day}`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { "X-Api-Key": apiKey, Accept: "application/json" } });
    if (res.ok) {
      const body = await res.json() as MotiveHistory;
      return (body.vehicle_locations ?? []).flatMap(({ vehicle_location: v }) =>
        typeof v.fuel_primary_remaining_percentage === "number"
          ? [{ t: Date.parse(v.located_at), pct: v.fuel_primary_remaining_percentage }] : []);
    }
    if ((res.status !== 429 && res.status < 500) || attempt >= 3) throw new Error(`Motive history responded ${res.status}`);
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
  }
}

async function checkOrg(orgId: string, apiKey: string, now: number): Promise<FuelTruckCheckResult> {
  const result = { orgId, checked: 0, assigned: 0, flagged: 0 };
  const since = isoDay(now - LOOKBACK_DAYS * DAY);
  const recheckSince = isoDay(now - RECHECK_DAYS * DAY);

  const rows = await fetchAllRows<PurchaseRow>("fuel purchases", () => supabase
    .from("fuel_transactions")
    .select("id, transaction_date, location, diesel_gallons, payment_last4, asset_id, truck_check, suggested_asset_id")
    .eq("org_id", orgId).is("deleted_at", null).gt("diesel_gallons", 0).gte("transaction_date", since));
  const pending = rows.filter((r) => r.truck_check == null
    || (r.truck_check !== "manual" && r.truck_check !== "confirmed" && r.transaction_date >= recheckSince));
  if (pending.length === 0) return result;

  const [driveRows, assets] = await Promise.all([
    fetchAllRows<DriveRow>("drives", () => supabase
      .from("movements")
      .select("id, asset_id, start_time, end_time, origin_lat, origin_lon, destination_lat, destination_lon")
      .eq("org_id", orgId).is("deleted_at", null)
      .not("end_time", "is", null).not("destination_lat", "is", null).not("destination_lon", "is", null)
      // Far enough back to tell a parked truck from one that lost GPS.
      .gte("start_time", isoDay(now - (LOOKBACK_DAYS + 30) * DAY))),
    supabase.from("assets").select("id, motive_vehicle_id").eq("org_id", orgId).not("motive_vehicle_id", "is", null),
  ]);
  if (assets.error) throw new Error(`trucks: ${assets.error.message}`);
  const motiveIds = new Map<number, string>(
    (assets.data as { id: number; motive_vehicle_id: string }[]).map((a) => [a.id, a.motive_vehicle_id]));

  const drives: Drive[] = driveRows.map((d) => {
    const to = [Number(d.destination_lat), Number(d.destination_lon)] as const;
    return {
      assetId: d.asset_id, start: Date.parse(d.start_time), end: Date.parse(d.end_time), to,
      from: d.origin_lat != null && d.origin_lon != null ? [Number(d.origin_lat), Number(d.origin_lon)] as const : to,
    };
  });
  const purchases: Purchase[] = rows.map((r) => {
    const station = parseFuelStation(r.location ?? "").key;
    return {
      id: r.id, station, at: FUEL_STATION_COORDS[station] ?? null, date: r.transaction_date,
      gallons: Number(r.diesel_gallons), card: r.payment_last4, assetId: r.asset_id,
    };
  });

  // Neighbouring days too: their purchases may explain the same fill.
  const near = new Set(pending.flatMap((r) => [-1, 0, 1].map((n) => isoDay(Date.parse(r.transaction_date) + n * DAY))));
  const batch = purchases.filter((p) => near.has(p.date));

  const tanks = new Map<number, TankPoint[]>();
  const queue = tankDaysNeeded(batch, drives, now).filter((n) => motiveIds.has(n.assetId));
  await Promise.all(Array.from({ length: MOTIVE_WORKERS }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const points = await tankHistory(apiKey, motiveIds.get(next.assetId)!, next.day);
      tanks.set(next.assetId, [...(tanks.get(next.assetId) ?? []), ...points]);
    }
  }));
  for (const points of tanks.values()) points.sort((a, b) => a.t - b.t);

  const byId = new Map(pending.map((r) => [r.id, r]));
  for (const d of checkPurchases(batch, drives, tanks, now)) {
    const row = byId.get(d.id);
    if (!row) continue;
    result.checked++;
    if (d.check === "conflict" || d.check === "suggested") result.flagged++;
    if (row.truck_check === d.check && row.suggested_asset_id === d.suggestedAssetId) continue;

    const found = d.check === "found";
    let q = supabase.from("fuel_transactions")
      .update(found
        ? { truck_check: "found", suggested_asset_id: null, asset_id: d.suggestedAssetId, asset_link_source: "gps_tank" }
        : { truck_check: d.check, suggested_asset_id: d.suggestedAssetId })
      .eq("id", d.id).eq("org_id", orgId)
      // Someone may have set the truck while this was running.
      .or("truck_check.is.null,truck_check.neq.manual");
    q = row.asset_id == null ? q.is("asset_id", null) : q.eq("asset_id", row.asset_id);
    const { data, error } = await q.select("id");
    if (error) throw new Error(`save truck check: ${error.message}`);
    if (found && data?.length) result.assigned++;
  }
  return result;
}

export async function runFuelTruckCheck(): Promise<FuelTruckCheckResult[]> {
  const { data, error } = await supabase
    .from("org_settings").select("org_id, motive_api_key")
    .eq("fuel_settings->>truckCheck", "true").not("motive_api_key", "is", null);
  if (error) throw new Error(`org settings: ${error.message}`);
  const out: FuelTruckCheckResult[] = [];
  for (const org of (data ?? []) as { org_id: string; motive_api_key: string }[]) {
    out.push(await checkOrg(org.org_id, org.motive_api_key, Date.now()));
  }
  return out;
}
