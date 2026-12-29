-- 20261229_truck_fuel_levels.sql
--
-- Latest tank reading per truck, from the Motive engine feed. One row per
-- truck, overwritten by the fleet-location sweep in apps/api.
--
-- Kept in our own table because Motive's live feed goes blank when a truck
-- is parked with the engine off; this holds the last real reading.

CREATE TABLE IF NOT EXISTS truck_fuel_levels (
  asset_id    bigint      PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
  org_id      text        NOT NULL,
  fuel_pct    numeric     NOT NULL,
  place       text,
  read_at     timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS truck_fuel_levels_org_idx ON truck_fuel_levels (org_id);

-- Read and written only by the API (service role), so no policies.
ALTER TABLE public.truck_fuel_levels ENABLE ROW LEVEL SECURITY;
