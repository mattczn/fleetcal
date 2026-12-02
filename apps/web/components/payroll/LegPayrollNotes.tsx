'use client';

/**
 * Payroll notes — what dispatch wants payroll to know about one leg.
 *
 * Two surfaces, one source of truth:
 *   • PayrollNotesBlock  — in the load modal, where dispatchers write.
 *   • PayrollNoteList    — in the payroll week, where payroll reads.
 *
 * Posting writes straight to the API rather than riding the load
 * modal's save. A dispatcher jotting "Luis sat 4 hours at the
 * consignee" is recording something for someone else; losing it
 * because they then pressed Cancel on an unrelated field would be the
 * worst kind of silent failure. It also means two people can add notes
 * to the same load without one overwriting the other, which the
 * load-level internal_notes thread (a whole-array rewrite) cannot do.
 *
 * Words only, by decision (Matt, 2026-12-02). Driver money lives in
 * accessorials and payroll adjustments; a note that carried an amount
 * would be a third place to put it and a way to pay it twice.
 */

import { useCallback, useEffect, useState } from 'react';
import { MessageSquareText, Plus, X, Loader2 } from 'lucide-react';
import { legLabel } from '@fleetcal/types';
import type { LegPayrollNote } from '@fleetcal/types';
import { railway } from '@/lib/railway';

/** Same green as the accessorial affordance it sits beside. */
export const PAYROLL_NOTE_COLOR = '#0f766e';

export function fmtNoteTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

// ── Reading a range (the payroll week) ──────────────────────────────────

/**
 * Every note on a leg starting between `from` and `to` (YYYY-MM-DD).
 *
 * Returns a map keyed by event id, which is what a payroll row is — one
 * row per leg — so the badge is a lookup rather than a scan.
 */
export function useLegPayrollNotes(from: string | null, to: string | null) {
  const [byEvent, setByEvent] = useState<Map<string, LegPayrollNote[]>>(new Map());

  // setState lives in the promise callback, never in the effect body:
  // a synchronous setState inside an effect is a cascading render, and
  // react-hooks/set-state-in-effect rejects it. `live` also drops an
  // older week's response that lands after a newer one — switching
  // weeks quickly would otherwise paint the wrong week's badges.
  useEffect(() => {
    if (!from || !to) return;
    let live = true;
    railway.listLegPayrollNotes({ from, to })
      .then(({ notes }) => {
        if (!live) return;
        const next = new Map<string, LegPayrollNote[]>();
        for (const n of notes) {
          const list = next.get(n.eventId);
          if (list) list.push(n);
          else next.set(n.eventId, [n]);
        }
        setByEvent(next);
      })
      .catch((err: unknown) => {
        if (!live) return;
        console.error('useLegPayrollNotes:', err);
        setByEvent(new Map());
      });
    return () => { live = false; };
  }, [from, to]);

  return { byEvent };
}

// ── Presentational list ─────────────────────────────────────────────────

export function PayrollNoteList({
  notes, legLabelFor, onDelete, deleting,
}: {
  notes:        LegPayrollNote[];
  /** Label for the leg a note sits on, or null when the load has one leg. */
  legLabelFor?: (eventId: string) => string | null;
  onDelete?:    (noteId: string) => void;
  deleting?:    string | null;
}) {
  if (notes.length === 0) {
    return (
      <div style={{ fontSize: 12, color: 'var(--gc-text-3)' }}>
        No payroll notes on this load.
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {notes.map(n => {
        const leg = legLabelFor?.(n.eventId) ?? null;
        return (
          <div key={n.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              {leg && (
                <div style={{
                  display: 'inline-block', fontSize: 10, fontWeight: 700,
                  textTransform: 'uppercase', letterSpacing: '0.04em',
                  color: PAYROLL_NOTE_COLOR, background: `${PAYROLL_NOTE_COLOR}14`,
                  padding: '1px 6px', borderRadius: 4, marginBottom: 3,
                }}>
                  {leg}
                </div>
              )}
              <div style={{
                fontSize: 13, lineHeight: 1.45, color: 'var(--gc-text-1)',
                whiteSpace: 'pre-wrap', wordBreak: 'break-word',
              }}>
                {n.text}
              </div>
              <div style={{ fontSize: 11, color: 'var(--gc-text-3)', marginTop: 2 }}>
                {n.authorName || 'Unknown'} · {fmtNoteTime(n.createdAt)}
              </div>
            </div>
            {onDelete && (
              <button
                type="button"
                onClick={() => onDelete(n.id)}
                disabled={deleting === n.id}
                title="Delete note"
                style={{
                  background: 'none', border: 'none', padding: 2,
                  cursor: deleting === n.id ? 'default' : 'pointer',
                  color: 'var(--gc-text-3)', flexShrink: 0,
                }}
                onMouseEnter={e => { e.currentTarget.style.color = '#dc2626'; }}
                onMouseLeave={e => { e.currentTarget.style.color = 'var(--gc-text-3)'; }}
              >
                {deleting === n.id ? <Loader2 size={13} className="animate-spin" /> : <X size={13} />}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── Writing (the load modal) ────────────────────────────────────────────

export interface NoteLegOption {
  /** events.id — the anchor. Never the leg index: legs are re-tiled on
   *  every relay edit and an index points at whatever lands in the slot. */
  eventId:  string;
  legIndex: number;
  driver?:  string | null;
}

export function PayrollNotesBlock({
  loadId, legs, viewedEventId, authorName, canEdit, open, onOpenChange, onCountChange,
}: {
  /** Null while the load is unsaved — notes need a leg that exists. */
  loadId:        string | null;
  legs:          NoteLegOption[];
  viewedEventId: string | null;
  authorName:    string | null;
  canEdit:       boolean;
  /** Composer visibility, owned by the parent so the "+ Payroll Note"
   *  button in the section header can open it. */
  open:          boolean;
  onOpenChange:  (open: boolean) => void;
  onCountChange?: (n: number) => void;
}) {
  const [notes,    setNotesRaw] = useState<LegPayrollNote[]>([]);
  const [draft,    setDraft]    = useState('');
  const [legId,    setLegId]    = useState<string>('');
  const [posting,  setPosting]  = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error,    setError]    = useState<string | null>(null);

  /** Single write path, so the header badge can never drift from the
   *  list. Reporting the count from an effect instead would be a
   *  parent setState during the child's commit — what
   *  react-hooks/set-state-in-effect exists to stop. */
  const setNotes = useCallback((next: LegPayrollNote[]) => {
    setNotesRaw(next);
    onCountChange?.(next.length);
  }, [onCountChange]);

  const legCount = legs.length;
  const labelFor = useCallback((eventId: string): string | null => {
    if (legCount <= 1) return null;
    const leg = legs.find(l => l.eventId === eventId);
    if (!leg) return 'Leg removed';
    const base = legLabel(leg.legIndex, legCount) || `Leg ${leg.legIndex + 1}`;
    return leg.driver ? `${base} · ${leg.driver}` : base;
  }, [legs, legCount]);

  // The load's notes. The caller keys this component on the load, so
  // there is no stale-load reset to do: a different load is a different
  // mount, starting empty.
  useEffect(() => {
    if (!loadId) return;
    let live = true;
    railway.listLegPayrollNotes({ loadId })
      .then(({ notes: rows }) => { if (live) setNotes(rows); })
      .catch((err: unknown) => {
        console.error('PayrollNotesBlock load:', err);
        if (live) setNotes([]);
      });
    return () => { live = false; };
  }, [loadId, setNotes]);

  // Which leg the composer files against. DERIVED, not stored in an
  // effect: the default is "the leg you are looking at", and an effect
  // that wrote it would be a synchronous setState on open. `legId`
  // holds only an explicit choice, and is ignored once it names a leg
  // that no longer exists (a relay re-tile can remove one).
  const activeLegId =
    (legId && legs.some(l => l.eventId === legId)) ? legId
    : (viewedEventId && legs.some(l => l.eventId === viewedEventId)) ? viewedEventId
    : legs[0]?.eventId ?? '';

  const post = async () => {
    const text = draft.trim();
    if (!text || !activeLegId || posting) return;
    setPosting(true);
    setError(null);
    try {
      const { note } = await railway.createLegPayrollNote({ eventId: activeLegId, text, authorName });
      setNotes([...notes, note]);
      setDraft('');
      onOpenChange(false);
    } catch (err) {
      console.error('PayrollNotesBlock post:', err);
      setError(err instanceof Error ? err.message : 'Could not save the note.');
    } finally {
      setPosting(false);
    }
  };

  const remove = async (noteId: string) => {
    setDeleting(noteId);
    try {
      await railway.deleteLegPayrollNote(noteId);
      setNotes(notes.filter(n => n.id !== noteId));
    } catch (err) {
      console.error('PayrollNotesBlock delete:', err);
      setError(err instanceof Error ? err.message : 'Could not delete the note.');
    } finally {
      setDeleting(null);
    }
  };

  if (notes.length === 0 && !open) return null;

  return (
    <div style={{
      marginTop: 12, padding: '10px 12px', borderRadius: 6,
      background: `${PAYROLL_NOTE_COLOR}0a`,
      border: `1px solid ${PAYROLL_NOTE_COLOR}33`,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
        <MessageSquareText size={13} style={{ color: PAYROLL_NOTE_COLOR, flexShrink: 0 }} />
        <div style={{
          fontSize: 10, fontWeight: 700, textTransform: 'uppercase',
          letterSpacing: '0.05em', color: PAYROLL_NOTE_COLOR,
        }}>
          Payroll Notes
        </div>
        <div style={{ fontSize: 10, color: 'var(--gc-text-3)' }}>
          · shown on this leg&rsquo;s payroll row
        </div>
      </div>

      <PayrollNoteList
        notes={notes}
        legLabelFor={labelFor}
        onDelete={canEdit ? remove : undefined}
        deleting={deleting}
      />

      {!loadId && open && (
        <div style={{ fontSize: 11, color: '#b45309', marginTop: 8 }}>
          Save the load first — a note has to attach to a leg that exists.
        </div>
      )}

      {open && loadId && (
        <div style={{
          marginTop: notes.length > 0 ? 10 : 0,
          borderTop: notes.length > 0 ? `1px solid ${PAYROLL_NOTE_COLOR}26` : 'none',
          paddingTop: notes.length > 0 ? 10 : 0,
        }}>
          {legCount > 1 && (
            <select
              value={activeLegId}
              onChange={e => setLegId(e.target.value)}
              style={{
                fontSize: 12, padding: '3px 6px', borderRadius: 4, marginBottom: 6,
                border: '1px solid var(--gc-border)', background: 'var(--gc-bg)',
                color: 'var(--gc-text-1)', maxWidth: '100%',
              }}
            >
              {legs.map(l => {
                const base = legLabel(l.legIndex, legCount) || `Leg ${l.legIndex + 1}`;
                return (
                  <option key={l.eventId} value={l.eventId}>
                    {l.driver ? `${base} · ${l.driver}` : base}
                  </option>
                );
              })}
            </select>
          )}
          <textarea
            value={draft}
            onChange={e => setDraft(e.target.value)}
            placeholder="What should payroll know about this leg? e.g. agreed $150 extra for the reload, or ran 3 hours late at the shipper."
            rows={2}
            autoFocus
            maxLength={2000}
            style={{
              width: '100%', fontSize: 13, lineHeight: 1.4, color: 'var(--gc-text-1)',
              background: 'transparent', border: 'none', outline: 'none',
              resize: 'vertical', fontFamily: 'inherit',
            }}
          />
          {error && (
            <div style={{ fontSize: 11, color: '#dc2626', marginBottom: 4 }}>{error}</div>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 4 }}>
            <button
              type="button"
              onClick={() => { setDraft(''); setError(null); onOpenChange(false); }}
              style={{
                fontSize: 11, fontWeight: 600, padding: '3px 8px', borderRadius: 4,
                border: 'none', background: 'transparent',
                color: PAYROLL_NOTE_COLOR, cursor: 'pointer',
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!draft.trim() || posting || !activeLegId}
              onClick={() => { void post(); }}
              style={{
                fontSize: 11, fontWeight: 700, padding: '3px 10px', borderRadius: 4,
                border: 'none', color: '#fff',
                background: draft.trim() && !posting ? PAYROLL_NOTE_COLOR : `${PAYROLL_NOTE_COLOR}59`,
                cursor: draft.trim() && !posting ? 'pointer' : 'default',
                display: 'inline-flex', alignItems: 'center', gap: 4,
              }}
            >
              {posting && <Loader2 size={11} className="animate-spin" />}
              Post
            </button>
          </div>
        </div>
      )}

      {!open && canEdit && loadId && (
        <button
          type="button"
          onClick={() => onOpenChange(true)}
          style={{
            marginTop: 8, fontSize: 11, fontWeight: 600, padding: '3px 0',
            border: 'none', background: 'transparent', color: PAYROLL_NOTE_COLOR,
            cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 4,
          }}
        >
          <Plus size={11} /> Add payroll note
        </button>
      )}
    </div>
  );
}
