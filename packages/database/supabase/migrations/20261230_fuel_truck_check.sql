-- 20261230_fuel_truck_check.sql
--
-- Result of checking each fuel purchase's truck against GPS and tank level
-- (apps/api/src/jobs/fuelTruckCheck.ts).
--
-- truck_check: confirmed | unchecked | conflict | found | suggested, or
-- 'manual' once a person has decided, which the check never touches.
--
-- The check is off until fuel_settings.truckCheck is true for the org:
--   UPDATE org_settings
--      SET fuel_settings = COALESCE(fuel_settings, '{}'::jsonb) || '{"truckCheck": true}'
--    WHERE org_id = '...';

ALTER TABLE fuel_transactions
  ADD COLUMN IF NOT EXISTS truck_check        text,
  ADD COLUMN IF NOT EXISTS suggested_asset_id bigint REFERENCES assets(id) ON DELETE SET NULL;

-- Trucks already set by hand stay as they are.
UPDATE fuel_transactions SET truck_check = 'manual' WHERE asset_link_source = 'manual';
