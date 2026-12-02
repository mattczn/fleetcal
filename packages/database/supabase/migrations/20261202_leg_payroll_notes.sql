-- Payroll notes: what a dispatcher wants payroll to know about one leg.
--
-- Matt, 2026-12-02: "if we agreed to pay a driver extra for a specific
-- leg, or if a driver was late". The dispatcher knows it at the time;
-- payroll finds out a week later when nobody remembers. This is the
-- channel between them.
--
-- WHY A TABLE AND NOT A jsonb COLUMN. loads.internal_notes is a jsonb
-- array the client rewrites whole ("fetch, append, send"), which is
-- fine for one dispatcher editing one load. These notes are written by
-- dispatch and read by payroll — two people on the same leg — and a
-- full-array rewrite silently drops whichever note lost the race. Rows
-- insert without reading, so they cannot clobber each other. It also
-- means posting a note does not depend on the load modal being saved:
-- a note jotted and then "cancel" pressed is still a note.
--
-- WHY event_id AND NOT leg_index. Legs are re-tiled by PUT
-- /v1/loads/:id/legs on every relay edit; leg_index is a position in
-- that tiling, not an identity, and a note anchored to "leg 1" would
-- follow whichever leg later landed in that slot. events.id survives
-- the reconcile for every leg that survives it. For legs that do NOT
-- survive, that route re-points these notes at a surviving leg before
-- the soft-delete, exactly as it already does for load_documents — a
-- note about a load must not vanish because the relay was restructured.
--
-- load_id is denormalised so the load modal and the payroll drawer can
-- read every note on a load in one query without joining through
-- events, and so a note survives in a readable state if its event row
-- is ever hard-deleted.
--
-- NO AMOUNT COLUMN, BY DECISION. Driver money already lives in two
-- places (accessorials with pay_driver_name, and payroll_adjustments).
-- Matt chose words-only on 2026-12-02 so a note cannot become a third
-- one and get paid twice. A note saying "owed $150" is a reason;
-- payroll enters the $150 as an adjustment themselves.
--
-- NO ACKNOWLEDGEMENT COLUMN, BY DECISION. Matt chose "badge shows
-- whenever any note exists" the same day, over marking notes handled.
-- The count on the payroll row is therefore the note count, not an
-- unread count. If badges on old weeks start being ignored, an
-- acked_at/acked_by pair here is the change that fixes it.

CREATE TABLE IF NOT EXISTS leg_payroll_notes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      text        NOT NULL,
  -- The leg the note is about. CASCADE is a backstop: legs are
  -- soft-deleted (events.deleted_at), so in practice notes are
  -- re-pointed, never cascaded.
  event_id    uuid        NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  load_id     uuid                 REFERENCES loads(id)  ON DELETE CASCADE,
  -- Quoted: `text` is also a type name, so an unquoted btrim(text)
  -- is ambiguous to read even where Postgres resolves it.
  "text"      text        NOT NULL CHECK (length(btrim("text")) > 0),
  author_id   text,                 -- Clerk user id, stamped server-side
  author_name text,                 -- display name at the time of writing
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- The modal reads by load; payroll reads by the legs in a week.
CREATE INDEX IF NOT EXISTS idx_leg_payroll_notes_event
  ON leg_payroll_notes (org_id, event_id);
CREATE INDEX IF NOT EXISTS idx_leg_payroll_notes_load
  ON leg_payroll_notes (org_id, load_id);

ALTER TABLE public.leg_payroll_notes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "leg_payroll_notes_org_read" ON public.leg_payroll_notes;
CREATE POLICY "leg_payroll_notes_org_read" ON public.leg_payroll_notes
  FOR SELECT TO authenticated USING ((auth.jwt() ->> 'org_id') = org_id);
