'use client';

/**
 * Tank levels from the trucks' ELDs, lowest first, so the team can plan
 * stops before a truck is short. Always live: it ignores the tab's period.
 */

import { useEffect, useState } from 'react';
import type { TruckFuelLevel } from '@fleetcal/types';
import { railway } from '@/lib/railway';

const FUEL_NOW_PCT = 20;
const PLAN_PCT = 35;
/** Miles are counted down to this level, not to empty. */
const RESERVE_PCT = 10;
/**
 * Set on the cautious side. Over ten days of readings trucks averaged about
 * 7, but load, hills and idling swing any one stretch by 20% or more, and a
 * per-truck figure did no better.
 */
const MILES_PER_PCT = 6;
/** Older than this, the truck may have fueled or driven since. */
const OLD_READING_MS = 24 * 3_600_000;
const REFRESH_MS = 5 * 60_000;

type Reading = TruckFuelLevel & { fuelPct: number; readAt: string };
const hasReading = (t: TruckFuelLevel): t is Reading => t.fuelPct != null && t.readAt != null;

function ago(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

function statusOf(pct: number, old: boolean): { label: string; color: string } {
  if (old) return { label: 'Old reading', color: '#64748b' };
  if (pct <= FUEL_NOW_PCT) return { label: 'Fuel now', color: '#b91c1c' };
  if (pct <= PLAN_PCT) return { label: 'Plan a stop', color: '#b45309' };
  return { label: 'OK', color: '#15803d' };
}

export default function TruckFuelLevels() {
  const [data, setData] = useState<{ trucks: TruckFuelLevel[]; at: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = () => railway.listTruckFuelLevels()
      .then(r => { if (!cancelled) { setData({ trucks: r.trucks, at: Date.now() }); setFailed(false); } })
      .catch(err => { console.error('[fuel levels] load failed:', err); if (!cancelled) setFailed(true); });
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);

  if (!data && !failed) return null;

  const rows = (data?.trucks ?? []).filter(hasReading).map(t => {
    const age = (data?.at ?? 0) - Date.parse(t.readAt);
    const old = age > OLD_READING_MS;
    return { ...t, age, old, status: statusOf(t.fuelPct, old) };
  }).sort((a, b) => Number(a.old) - Number(b.old) || a.fuelPct - b.fuelPct);
  const low = rows.filter(r => !r.old && r.fuelPct <= PLAN_PCT);
  const none = (data?.trucks ?? []).filter(t => !hasReading(t));
  const shown = showAll ? rows : low;

  return (
    <div className="rounded-lg overflow-hidden" style={{ background: 'var(--gc-surface)', border: '1px solid var(--gc-border-light)' }}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3">
        <div className="text-[11px] font-bold uppercase tracking-wider" style={{ color: 'var(--gc-text-3)' }}>
          Tank levels now
        </div>
        {rows.length > low.length && (
          <button type="button" onClick={() => setShowAll(v => !v)} className="text-[12px] font-semibold" style={{ color: 'var(--gc-blue)', cursor: 'pointer' }}>
            {showAll ? 'Show low trucks only' : `Show all ${rows.length} trucks`}
          </button>
        )}
      </div>
      {failed && (
        <div className="px-4 pb-3 text-[12.5px]" style={{ color: '#b91c1c' }}>
          {data ? 'Couldn’t refresh tank levels. Showing the last ones loaded.' : 'Couldn’t load tank levels.'}
        </div>
      )}
      {data && shown.length === 0 && (
        <div className="px-4 pb-3 text-[12.5px]" style={{ color: 'var(--gc-text-2)' }}>
          {rows.length ? `No trucks at ${PLAN_PCT}% or below.` : 'No tank readings yet.'}
        </div>
      )}
      {shown.map(r => {
        const miles = Math.max(0, Math.round((r.fuelPct - RESERVE_PCT) * MILES_PER_PCT / 10) * 10);
        return (
          <div key={r.assetId} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2" style={{ borderTop: '1px solid var(--gc-border-light)' }}>
            <span className="text-[13px] font-semibold truncate" style={{ width: 120, color: 'var(--gc-text-1)' }}>{r.name}</span>
            <span className="text-[12px] font-semibold" style={{ width: 84, color: r.status.color }}>{r.status.label}</span>
            <span className="flex items-center gap-2" style={{ width: 150 }}>
              <span className="flex-1 rounded-full overflow-hidden" style={{ height: 6, background: 'var(--gc-border-light)' }}>
                <span className="block h-full" style={{ width: `${Math.min(100, r.fuelPct)}%`, background: r.status.color }} />
              </span>
              <span className="text-[13px] font-semibold tabular-nums text-right" style={{ width: 36, color: 'var(--gc-text-1)' }}>{Math.round(r.fuelPct)}%</span>
            </span>
            <span className="text-[12px] tabular-nums" style={{ width: 130, color: 'var(--gc-text-2)' }}>
              {r.fuelPct <= RESERVE_PCT ? `Under ${RESERVE_PCT}%` : `About ${miles} mi to ${RESERVE_PCT}%`}
            </span>
            <span className="flex-1 min-w-[140px] truncate text-[12px]" style={{ color: 'var(--gc-text-2)' }}>{r.place ?? ''}</span>
            <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--gc-text-3)' }}>{ago(r.age)}</span>
          </div>
        );
      })}
      {none.length > 0 && (
        <div className="px-4 py-2 text-[11.5px]" style={{ color: 'var(--gc-text-3)', borderTop: '1px solid var(--gc-border-light)' }}>
          No tank reading: {none.map(t => t.name).join(', ')}
        </div>
      )}
    </div>
  );
}
