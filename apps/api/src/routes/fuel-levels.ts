/**
 * GET /v1/fuel-levels — last known tank level for every truck with an ELD.
 * Filled by jobs/fleetLocationSweep.ts every five minutes.
 */

import { Hono } from "hono";
import type { ApiErrorResponse, ListTruckFuelLevelsResponse } from "@fleetcal/types";
import { supabase } from "../lib/supabase.js";
import type { AuthVariables } from "../middleware/clerk.js";
import { requireCapability, requireModule } from "../middleware/require.js";

const fuelLevels = new Hono<{ Variables: AuthVariables }>();
fuelLevels.use("*", requireModule("fuel"), requireCapability("fuel.access"));

interface LevelRow { asset_id: number; fuel_pct: number; place: string | null; read_at: string }

fuelLevels.get("/", async (c) => {
  const orgId = c.get("orgId");
  const [assets, levels] = await Promise.all([
    supabase.from("assets").select("id, name, hidden")
      .eq("org_id", orgId).is("active_to", null).not("motive_vehicle_id", "is", null),
    // Not in the generated types yet.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from("truck_fuel_levels").select("asset_id, fuel_pct, place, read_at").eq("org_id", orgId),
  ]);
  const error = assets.error ?? levels.error;
  if (error) return c.json({ error: "fetch_failed", detail: error.message } satisfies ApiErrorResponse, 500);

  const byAsset = new Map<number, LevelRow>(((levels.data ?? []) as LevelRow[]).map((l) => [l.asset_id, l]));
  const trucks = ((assets.data ?? []) as unknown as { id: number; name: string; hidden: boolean | null }[])
    .filter((a) => !a.hidden)
    .map((a) => {
      const l = byAsset.get(a.id);
      return {
        assetId: a.id, name: a.name,
        fuelPct: l ? Number(l.fuel_pct) : null, place: l?.place ?? null, readAt: l?.read_at ?? null,
      };
    });
  return c.json({ trucks } satisfies ListTruckFuelLevelsResponse);
});

export default fuelLevels;
