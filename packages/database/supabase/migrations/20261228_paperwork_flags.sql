-- Paperwork flags: a lasting record of which loads were problem loads.
--
-- Matt, 2026-12-28: every delivered load gets released or flagged each
-- day, and normal loads are judged separately from problem loads.
--
-- WHY A TABLE. loads.flagged_* describes only the CURRENT flag: releasing
-- or clearing it nulls the reason, the person and the time. Once a problem
-- load was resolved, nothing said it had ever been one. Here each flag is
-- a row that stays.
--
-- WHY A TRIGGER. A load leaves on_hold through several writers (closeout
-- verify / clear_flag / reopen, the follow-up modal, invoicing). The
-- trigger sees them all and commits with the load update itself. App code
-- only reads this table.
--
-- MUST LAND BEFORE THE API: GET /v1/closeout/release-stats reads it.

CREATE TABLE IF NOT EXISTS public.load_paperwork_flags (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       text        NOT NULL,
  load_id      uuid        NOT NULL REFERENCES public.loads(id) ON DELETE CASCADE,
  reason       text        NOT NULL,
  note         text,
  flagged_at   timestamptz NOT NULL DEFAULT now(),
  flagged_by   text,                 -- display name, as on loads.flagged_by
  resolved_at  timestamptz,          -- null = still a problem
  -- billing_status the load moved to: 'verified' = released,
  -- 'pending' = flag cleared, back in the normal queue.
  resolved_to  text,
  resolved_by  text                  -- known only for releases
);

-- At most one open flag per load.
CREATE UNIQUE INDEX IF NOT EXISTS uq_load_paperwork_flags_open
  ON public.load_paperwork_flags (load_id) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_load_paperwork_flags_org
  ON public.load_paperwork_flags (org_id, flagged_at);

ALTER TABLE public.load_paperwork_flags ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "load_paperwork_flags_org_read" ON public.load_paperwork_flags;
CREATE POLICY "load_paperwork_flags_org_read" ON public.load_paperwork_flags
  FOR SELECT TO authenticated USING ((auth.jwt() ->> 'org_id') = org_id);

CREATE OR REPLACE FUNCTION public.trg_loads_record_paperwork_flag()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.billing_status = 'on_hold' THEN
    -- Flagging an already-flagged load edits the open row and keeps the
    -- original flagged_at, so the clock can't be restarted.
    INSERT INTO load_paperwork_flags (org_id, load_id, reason, note, flagged_at, flagged_by)
    VALUES (NEW.org_id, NEW.id, COALESCE(NEW.flagged_reason, 'other'), NEW.flagged_note,
            COALESCE(NEW.flagged_at, now()), NEW.flagged_by)
    ON CONFLICT (load_id) WHERE resolved_at IS NULL
    DO UPDATE SET reason = EXCLUDED.reason, note = EXCLUDED.note;
  ELSIF OLD.billing_status = 'on_hold' THEN
    UPDATE load_paperwork_flags
       SET resolved_at = now(),
           resolved_to = NEW.billing_status,
           resolved_by = CASE WHEN NEW.billing_status = 'verified' THEN NEW.verified_by END
     WHERE load_id = NEW.id AND resolved_at IS NULL;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS loads_record_paperwork_flag ON public.loads;
CREATE TRIGGER loads_record_paperwork_flag
  AFTER UPDATE ON public.loads
  FOR EACH ROW
  WHEN (OLD.billing_status IS DISTINCT FROM NEW.billing_status
     OR OLD.flagged_reason IS DISTINCT FROM NEW.flagged_reason
     OR OLD.flagged_note   IS DISTINCT FROM NEW.flagged_note)
  EXECUTE FUNCTION public.trg_loads_record_paperwork_flag();

-- 'bad_pod' is a new reason. Drop any CHECK that lists the old ones; the
-- API validates the value.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.loads'::regclass AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%flagged_reason%'
  LOOP
    EXECUTE format('ALTER TABLE public.loads DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

-- Loads flagged right now. Earlier flags were erased on release.
INSERT INTO public.load_paperwork_flags (org_id, load_id, reason, note, flagged_at, flagged_by)
SELECT org_id, id, COALESCE(flagged_reason, 'other'), flagged_note, COALESCE(flagged_at, now()), flagged_by
  FROM public.loads
 WHERE billing_status = 'on_hold'
ON CONFLICT DO NOTHING;
