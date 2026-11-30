'use client';

/**
 * Yard planning view — what is sitting where, loaded or empty, and how
 * much of that we actually know.
 *
 * Answers the three questions behind the asset map: how many loads
 * need moving, which ones, and which trailers are free to take the
 * next job. Grouped by yard because that is how the decision is made —
 * standing in one place, looking at what is in it.
 *
 * WHY THIS PAGE DOES NOT PRINT "6 AVAILABLE".
 *
 * A trailer looks empty when no load binds it, but 57% of staged
 * handoffs name no trailer at all, so some "empty" trailers are full.
 * Both halves are known per yard, so the honest line is "6 unaccounted,
 * at least 2 of them loaded, at most 4 free" — and the gap closes
 * itself as reporting improves. Printing the bare count would send a
 * truck to collect a loaded trailer.
 *
 * Confidence is shown on every custody claim rather than hidden,
 * because it is low: backtested over 15 days of prod GPS, an
 * unverified binding agrees 84% of the time early in a load's life and
 * ~58% by the end, and GPS can check only ~17% of observations at all.
 * See docs/asset-map-model.md.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Container, Truck, AlertTriangle, Clock, MapPin, RefreshCw } from 'lucide-react';
import { railway, type AssetMapResponse, type AssetMapTrailerRow, type AssetMapUnrecordedRow } from '@/lib/railway';
import { useCalendarStore } from '@/store/useCalendarStore';

/** Hours between two naive local "YYYY-MM-DDTHH:mm" strings. */
function hoursBetween(from: string | null, to: string): number | null {
  if (!from) return null;
  const a = Date.parse(from + 'Z'), b = Date.parse(to + 'Z');
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return (b - a) / 3_600_000;
}

function dwell(h: number | null): string {
  if (h == null) return '—';
  if (h < 1) return `${Math.max(0, Math.round(h * 60))}m`;
  if (h < 48) return `${Math.round(h)}h`;
  return `${Math.round(h / 24)}d`;
}

const CONFIDENCE_COPY: Record<AssetMapTrailerRow['confidence'], { label: string; tone: string; why: string }> = {
  confirmed: { label: 'confirmed', tone: '#0f9d58', why: 'A person set this. Outranks every derivation.' },
  verified:  { label: 'verified',  tone: '#0f9d58', why: 'The load says this truck and a recent GPS fix puts the trailer with it.' },
  expected:  { label: 'expected',  tone: '#1a73e8', why: 'The load says this truck. Nothing has checked it — about 84% accurate early in a load.' },
  stale:     { label: 'stale',     tone: '#f59e0b', why: 'The load says this truck but the binding is old. Backtests nearer 58% — trailers get swapped and nobody retypes it.' },
  contested: { label: 'contested', tone: '#d93025', why: 'The load says this truck and GPS puts the trailer more than 2km away. One of them is wrong.' },
  inferred:  { label: 'inferred',  tone: '#1a73e8', why: 'No load names it, but it is parked alone with exactly one truck and nothing else nearby.' },
  unknown:   { label: 'unknown',   tone: 'var(--gc-text-3)', why: 'No load binds it and no GPS reading is decisive.' },
};

function ConfidenceChip({ c }: { c: AssetMapTrailerRow['confidence'] }) {
  const m = CONFIDENCE_COPY[c];
  return (
    <span
      title={m.why}
      style={{
        fontSize: 10, fontWeight: 700, letterSpacing: 0.3, textTransform: 'uppercase',
        color: m.tone, border: `1px solid ${m.tone}`, borderRadius: 4,
        padding: '1px 5px', whiteSpace: 'nowrap', opacity: c === 'unknown' ? 0.6 : 1,
      }}
    >
      {m.label}
    </span>
  );
}

interface Group {
  place: string;
  overdue: AssetMapTrailerRow[];
  staged: AssetMapTrailerRow[];
  rolling: AssetMapTrailerRow[];
  empty: AssetMapTrailerRow[];
  unrecorded: AssetMapUnrecordedRow[];
}

export default function YardPlanningView() {
  const [data, setData] = useState<AssetMapResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyLoad, setBusyLoad] = useState<string | null>(null);
  const tz = useCalendarStore(s => s.calendarTimezone);
  const trailers = useCalendarStore(s => s.trailers);

  const [reloadKey, setReloadKey] = useState(0);

  /** Fetch inline rather than through a callback so every setState is
   *  provably after an await, and so a timezone change or a refresh
   *  cancels the in-flight request instead of racing it. */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await railway.getAssetMap(tz);
        if (cancelled) return;
        setData(res);
        setError(null);
      } catch (err) {
        if (!cancelled) setError((err as Error).message || 'Could not load the asset map');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [tz, reloadKey]);

  const refresh = useCallback(() => {
    setLoading(true);
    setReloadKey(k => k + 1);
  }, []);

  /** Record a trailer against staged freight by writing the canonical
   *  field — events.trailer_id, the same one drivers fill — rather
   *  than inventing a second place to keep the fact. The binding then
   *  forms exactly as it would have from a driver report. */
  const recordTrailer = useCallback(async (row: AssetMapUnrecordedRow, trailerId: number) => {
    setBusyLoad(row.loadId);
    try {
      await railway.updateEvent(row.legId, { trailerId });
      setReloadKey(k => k + 1);
    } catch (err) {
      setError((err as Error).message || 'Could not record the trailer');
    }
    setBusyLoad(null);
  }, []);

  const groups = useMemo<Group[]>(() => {
    if (!data) return [];
    const by = new Map<string, Group>();
    const get = (place: string) => {
      let g = by.get(place);
      if (!g) { g = { place, overdue: [], staged: [], rolling: [], empty: [], unrecorded: [] }; by.set(place, g); }
      return g;
    };
    for (const t of data.trailers) {
      // Staged freight belongs at the yard the LOAD says, which is
      // known from the relay stop even when GPS is silent. Everything
      // else is placed by its last fix.
      const place = t.cargo === 'loaded_staged'
        ? (t.stagedAt ?? t.yard ?? t.address ?? 'Unknown location')
        : (t.yard ?? t.address ?? 'No GPS');
      const g = get(place);
      if (t.cargo === 'loaded_overdue') g.overdue.push(t);
      else if (t.cargo === 'loaded_staged') g.staged.push(t);
      else if (t.cargo === 'loaded_rolling') g.rolling.push(t);
      else g.empty.push(t);
    }
    for (const u of data.unrecorded) get(u.stagedAt ?? 'Unknown location').unrecorded.push(u);
    return [...by.values()].sort((a, b) => {
      const w = (g: Group) => g.overdue.length * 100 + g.unrecorded.length * 10 + g.staged.length;
      return (w(b) - w(a)) || a.place.localeCompare(b.place);
    });
  }, [data]);

  if (loading && !data) {
    return <div style={{ padding: 32, color: 'var(--gc-text-3)', fontSize: 13 }}>Deriving asset map…</div>;
  }

  return (
    <div style={{ padding: '20px 24px 48px', maxWidth: 1100 }}>
      <div className="flex items-center justify-between" style={{ marginBottom: 4 }}>
        <h1 style={{ fontSize: 19, fontWeight: 700, color: 'var(--gc-text-1)' }}>Yard planning</h1>
        <button
          onClick={refresh}
          className="flex items-center gap-1.5 rounded"
          style={{ fontSize: 12, padding: '5px 9px', border: '1px solid var(--gc-border-light)', background: 'var(--gc-surface)', color: 'var(--gc-text-2)' }}
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Refresh
        </button>
      </div>
      <p style={{ fontSize: 12, color: 'var(--gc-text-3)', marginBottom: 18 }}>
        What is sitting where, loaded or empty. Counts of free trailers are stated as a
        range on purpose — freight with no recorded trailer is sitting in some of the ones
        that look empty.
      </p>

      {error && (
        <div style={{ marginBottom: 14, padding: '8px 10px', borderRadius: 6, background: '#fef2f2', color: '#991b1b', fontSize: 12 }}>
          {error}
        </div>
      )}

      {groups.length === 0 && (
        <div style={{ color: 'var(--gc-text-3)', fontSize: 13 }}>Nothing staged and no trailers located.</div>
      )}

      {groups.map(g => {
        const loadedUnknown = g.unrecorded.length;
        const apparentlyEmpty = g.empty.length;
        const atMostFree = Math.max(0, apparentlyEmpty - loadedUnknown);
        return (
          <section key={g.place} style={{ marginBottom: 26, border: '1px solid var(--gc-border-light)', borderRadius: 10, overflow: 'hidden' }}>
            <header
              className="flex items-center gap-2"
              style={{ padding: '9px 12px', background: 'var(--gc-bg)', borderBottom: '1px solid var(--gc-border-light)' }}
            >
              <MapPin size={13} style={{ color: 'var(--gc-text-3)' }} />
              <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--gc-text-1)' }}>{g.place}</span>
              <span style={{ fontSize: 11, color: 'var(--gc-text-3)' }}>
                {g.overdue.length + g.staged.length + loadedUnknown} loaded · {apparentlyEmpty} unaccounted
              </span>
            </header>

            <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 14 }}>
              {g.overdue.length > 0 && (
                <Block
                  title="Loaded — overdue"
                  hint="Past the scheduled delivery with no POD and no billing movement. The freight has not been confirmed off."
                  tone="#d93025"
                >
                  {g.overdue.map(t => <TrailerLine key={t.trailerId} t={t} now={data!.now} />)}
                </Block>
              )}

              {g.staged.length > 0 && (
                <Block title="Loaded — waiting for the next leg" tone="#f59e0b">
                  {g.staged.map(t => <TrailerLine key={t.trailerId} t={t} now={data!.now} />)}
                </Block>
              )}

              {g.unrecorded.length > 0 && (
                <Block
                  title="Loaded — trailer not recorded"
                  hint="Freight is parked here, but no leg names a trailer. Recording one writes the same field a driver would."
                  tone="#d93025"
                >
                  {g.unrecorded.map(u => (
                    <UnrecordedLine
                      key={u.loadId}
                      u={u}
                      now={data!.now}
                      busy={busyLoad === u.loadId}
                      trailers={trailers.map(t => ({ id: t.id, label: t.trailerNumber || t.name }))}
                      onRecord={id => void recordTrailer(u, id)}
                    />
                  ))}
                </Block>
              )}

              {g.rolling.length > 0 && (
                <Block title="Loaded — rolling" tone="#1a73e8">
                  {g.rolling.map(t => <TrailerLine key={t.trailerId} t={t} now={data!.now} />)}
                </Block>
              )}

              {apparentlyEmpty > 0 && (
                <Block
                  title={
                    loadedUnknown > 0
                      ? `${apparentlyEmpty} unaccounted — at least ${loadedUnknown} loaded, at most ${atMostFree} free`
                      : `${apparentlyEmpty} empty`
                  }
                  hint={
                    loadedUnknown > 0
                      ? `${loadedUnknown} load${loadedUnknown === 1 ? '' : 's'} ${loadedUnknown === 1 ? 'is' : 'are'} parked here with no trailer recorded, so ${loadedUnknown === 1 ? 'one' : 'that many'} of these is holding freight.`
                      : undefined
                  }
                  tone="var(--gc-text-3)"
                >
                  <div className="flex flex-wrap gap-1.5">
                    {g.empty.map(t => (
                      <span
                        key={t.trailerId}
                        title={t.fixAgeHours != null ? `last fix ${dwell(t.fixAgeHours)} ago` : 'no GPS'}
                        style={{
                          fontSize: 11, fontWeight: 600, padding: '2px 7px', borderRadius: 5,
                          border: '1px solid var(--gc-border-light)', color: 'var(--gc-text-2)',
                          opacity: t.fixAgeHours == null || t.fixAgeHours > 48 ? 0.5 : 1,
                        }}
                      >
                        {t.trailerNumber || t.name}
                      </span>
                    ))}
                  </div>
                </Block>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Block({ title, hint, tone, children }: { title: string; hint?: string; tone: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="flex items-baseline gap-2" style={{ marginBottom: 5 }}>
        <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: 0.4, textTransform: 'uppercase', color: tone }}>{title}</span>
        {hint && <span style={{ fontSize: 11, color: 'var(--gc-text-3)' }}>{hint}</span>}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>{children}</div>
    </div>
  );
}

function TrailerLine({ t, now }: { t: AssetMapTrailerRow; now: string }) {
  const sat = hoursBetween(t.stagedSince, now);
  return (
    <div className="flex items-center gap-2 flex-wrap" style={{ fontSize: 12, color: 'var(--gc-text-1)' }}>
      <Container size={12} style={{ color: 'var(--gc-text-3)', flexShrink: 0 }} />
      <span style={{ fontWeight: 700, minWidth: 64 }}>{t.trailerNumber || t.name}</span>
      {t.loadNum && <span style={{ color: 'var(--gc-text-2)' }}>load {t.loadNum}</span>}
      {t.broker && <span style={{ color: 'var(--gc-text-3)' }}>{t.broker}</span>}
      {sat != null && (
        <span className="flex items-center gap-1" style={{ color: 'var(--gc-text-3)' }}>
          <Clock size={10} /> {dwell(sat)}
        </span>
      )}
      {t.truckName && (
        <span className="flex items-center gap-1" style={{ color: 'var(--gc-text-2)' }}>
          <Truck size={11} /> {t.truckName}
        </span>
      )}
      <ConfidenceChip c={t.confidence} />
      {t.confidence === 'contested' && t.metresToExpected != null && (
        <span style={{ fontSize: 11, color: '#d93025' }}>
          GPS puts it {(t.metresToExpected / 1000).toFixed(0)}km away
        </span>
      )}
    </div>
  );
}

function UnrecordedLine({
  u, now, busy, trailers, onRecord,
}: {
  u: AssetMapUnrecordedRow;
  now: string;
  busy: boolean;
  trailers: Array<{ id: number; label: string }>;
  onRecord: (id: number) => void;
}) {
  const sat = hoursBetween(u.stagedSince, now);
  return (
    <div className="flex items-center gap-2 flex-wrap" style={{ fontSize: 12, color: 'var(--gc-text-1)' }}>
      <AlertTriangle size={12} style={{ color: '#d93025', flexShrink: 0 }} />
      <span style={{ fontWeight: 700 }}>load {u.loadNum ?? '—'}</span>
      <span style={{ color: 'var(--gc-text-2)' }}>{u.title ?? u.broker ?? ''}</span>
      <span className="flex items-center gap-1" style={{ color: sat != null && sat > 24 ? '#d93025' : 'var(--gc-text-3)' }}>
        <Clock size={10} /> {dwell(sat)}
      </span>
      <span style={{ color: 'var(--gc-text-3)' }}>
        {u.droppedBy ?? '?'} → {u.collectedBy ?? '?'}
      </span>
      {u.overdue && (
        <span style={{ fontSize: 10, fontWeight: 700, color: '#d93025', textTransform: 'uppercase' }}>overdue</span>
      )}
      <select
        disabled={busy}
        defaultValue=""
        onChange={e => { const v = Number(e.target.value); if (v) onRecord(v); }}
        style={{
          fontSize: 11, padding: '2px 5px', borderRadius: 5,
          border: '1px solid var(--gc-border-light)', background: 'var(--gc-surface)', color: 'var(--gc-text-2)',
        }}
      >
        <option value="">{busy ? 'Recording…' : 'Record trailer…'}</option>
        {trailers.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
      </select>
    </div>
  );
}
