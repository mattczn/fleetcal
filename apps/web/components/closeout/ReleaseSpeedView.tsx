'use client';

/**
 * /closeout/release-speed — how fast delivered loads get released for
 * billing against the 24-hour goal, and which ones are still waiting.
 *
 * All numbers come from GET /v1/closeout/release-stats
 * (apps/api/src/lib/releaseStats.ts).
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useAuth } from '@clerk/nextjs';
import { ArrowLeft, ChevronDown, Gauge, Loader2 } from 'lucide-react';
import {
  HIGH_VALUE_RELEASE_USD, RELEASE_AGE_BANDS, RELEASE_GOAL_HOURS, PAPERWORK_FLAG_LABELS,
  type ReleaseAgeBand, type ReleasePeriodStat, type ReleaseStatsResponse, type UnreleasedLoad,
} from '@fleetcal/types';
import AppShell from '@/components/nav/AppShell';
import InfoDot from '@/components/ui/InfoDot';
import { railway } from '@/lib/railway';

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const HIGH_VALUE_LABEL = `Over ${money.format(HIGH_VALUE_RELEASE_USD)}`;

function duration(hours: number | null): string {
  if (hours == null) return '—';
  if (hours < 1) return '<1h';
  return hours < 72 ? `${Math.round(hours)}h` : `${(hours / 24).toFixed(1)} days`;
}

/** Hours only, so periods compare at a glance. */
function hoursText(hours: number | null): string {
  return hours == null ? '—' : `${Math.round(hours)}h`;
}

function share(part: number, whole: number): string {
  return whole === 0 ? '—' : `${Math.round((part / whole) * 100)}%`;
}

function bandOf(hours: number): ReleaseAgeBand {
  if (hours <= 24) return '0-24h';
  if (hours <= 48) return '24-48h';
  if (hours <= 72) return '48-72h';
  return hours <= 168 ? '3-7d' : '7d+';
}

type Grain = 'days' | 'weeks' | 'months';
const GRAINS: { value: Grain; label: string }[] = [
  { value: 'days',   label: 'Day' },
  { value: 'weeks',  label: 'Week' },
  { value: 'months', label: 'Month' },
];
const CURRENT_LABEL: Record<Grain, string> = { days: 'Today', weeks: 'This week', months: 'This month' };

function periodLabel(start: string, grain: Grain): string {
  const text = new Date(`${start}T00:00:00Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC', month: 'short',
    ...(grain === 'months' ? {} : { day: 'numeric' }),
    ...(grain === 'days' ? { weekday: 'short' } : {}),
  });
  return grain === 'weeks' ? `Week of ${text}` : text;
}

type Kind = 'all' | 'normal' | 'problem';
const KINDS: { value: Kind; label: string }[] = [
  { value: 'all',     label: 'All loads' },
  { value: 'normal',  label: 'Normal' },
  { value: 'problem', label: 'Problem' },
];

function flagLabel(reason: string): string {
  return (PAPERWORK_FLAG_LABELS as Record<string, string>)[reason] ?? reason;
}

type ListFilter = 'all' | 'normal' | 'problem' | 'high' | 'missing' | 'ready';
const FILTERS: { value: ListFilter; label: string; match: (l: UnreleasedLoad) => boolean }[] = [
  { value: 'all',     label: 'All waiting',             match: () => true },
  { value: 'normal',  label: 'Normal, not reviewed yet', match: l => !l.flag },
  { value: 'problem', label: 'Problem, flagged',         match: l => !!l.flag },
  { value: 'high',    label: HIGH_VALUE_LABEL,          match: l => l.highValue },
  { value: 'missing', label: 'Missing POD',             match: l => l.missingPod },
  { value: 'ready',   label: 'POD in, not released',    match: l => !l.missingPod && !l.flag },
];

const cardStyle: React.CSSProperties = {
  background: 'var(--gc-surface)', border: '1px solid var(--gc-border-light)', borderRadius: 14,
};
const thClass = 'text-[11px] font-semibold uppercase tracking-wider px-3 py-2 whitespace-nowrap';
const tdClass = 'px-3 py-2 text-[13px] whitespace-nowrap';
const rowStyle: React.CSSProperties = { borderTop: '1px solid var(--gc-border-light)' };

function Section({ title, info, right, children }: {
  title: string; info?: React.ReactNode; right?: React.ReactNode; children: React.ReactNode;
}) {
  return (
    <section style={cardStyle} className="overflow-hidden">
      <div className="flex items-center gap-2 px-4 py-3 flex-wrap">
        <h2 className="text-[14px] font-extrabold" style={{ color: 'var(--gc-text-1)' }}>{title}</h2>
        {info && <InfoDot content={info} size={12} />}
        <div className="ml-auto flex gap-1.5 flex-wrap">{right}</div>
      </div>
      {children}
    </section>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button onClick={onClick} aria-pressed={active}
      className="text-xs font-semibold px-3 py-1 rounded-full"
      style={{
        background: active ? 'var(--gc-blue)' : 'var(--gc-surface)',
        color:      active ? '#fff' : 'var(--gc-text-2)',
        border:     `1px solid ${active ? 'var(--gc-blue)' : 'var(--gc-border)'}`,
      }}>
      {children}
    </button>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div style={cardStyle} className="px-4 py-3">
      <div className="text-[12px] font-semibold" style={{ color: 'var(--gc-text-3)' }}>{label}</div>
      <div className="text-[26px] font-extrabold leading-tight" style={{ color: 'var(--gc-text-1)' }}>{value}</div>
      <div className="text-[12px]" style={{ color: 'var(--gc-text-3)' }}>{note}</div>
    </div>
  );
}

const MET_GOAL = '#188038';
const OVER_GOAL = '#e37400';

/** Average time to release per period. The 24h goal runs from delivery,
 *  so it doesn't apply to problem loads, timed from when they're flagged. */
function TrendChart({ stats, grain, problem }: { stats: ReleasePeriodStat[]; grain: Grain; problem: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const HEIGHT = 220;
  // Headroom above the tallest bar for its label.
  const max = Math.max(RELEASE_GOAL_HOURS * 2, ...stats.map(s => s.avgHours ?? 0)) * 1.15;
  const goalTop = HEIGHT - (RELEASE_GOAL_HOURS / max) * HEIGHT;
  const shown = hover == null ? null : stats[hover];
  return (
    <div className="px-5 pb-5">
      <div className="relative" style={{ paddingRight: problem ? 0 : 72 }}>
        <div className="flex items-end" style={{ height: HEIGHT, borderBottom: '1px solid var(--gc-border)' }}>
          {stats.map((s, i) => {
            const color = problem ? 'var(--gc-blue)' : (s.avgHours ?? 0) <= RELEASE_GOAL_HOURS ? MET_GOAL : OVER_GOAL;
            return (
              <div key={s.start} className="flex-1 h-full flex flex-col items-center justify-end rounded-t-lg"
                onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}
                style={{ background: hover === i ? 'var(--gc-hover)' : 'transparent' }}>
                <span className="text-[13px] font-extrabold tabular-nums" style={{ color: s.avgHours == null ? 'var(--gc-text-3)' : 'var(--gc-text-1)' }}>
                  {hoursText(s.avgHours)}
                </span>
                {s.avgHours != null && (
                  <div style={{ width: 24, height: Math.max(2, (s.avgHours / max) * HEIGHT), background: color, borderRadius: '4px 4px 0 0' }} />
                )}
              </div>
            );
          })}
        </div>
        {!problem && (
          <div className="absolute left-0 right-0 pointer-events-none" style={{ top: goalTop, borderTop: '1.5px dashed var(--gc-text-3)' }}>
            <span className="absolute right-0 -top-5 text-[12px] font-bold" style={{ color: 'var(--gc-text-2)' }}>
              Goal {RELEASE_GOAL_HOURS}h
            </span>
          </div>
        )}
        <div className="flex mt-1.5">
          {stats.map((s, i) => (
            <div key={s.start} className="flex-1 text-center text-[11.5px]" style={{ color: 'var(--gc-text-3)', fontWeight: i === stats.length - 1 ? 700 : 400 }}>
              {i === stats.length - 1 ? CURRENT_LABEL[grain] : periodLabel(s.start, grain)}
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-3 text-[12px]" style={{ color: 'var(--gc-text-3)', minHeight: 18 }}>
        {shown ? (
          <span style={{ color: 'var(--gc-text-2)' }}>
            <strong>{hover === stats.length - 1 ? CURRENT_LABEL[grain] : periodLabel(shown.start, grain)}</strong>: {shown.released} released
            {!problem && shown.released > 0 && <>, {share(shown.withinGoal, shown.released)} within {RELEASE_GOAL_HOURS}h</>}
            {shown.medianHours != null && <>, median {hoursText(shown.medianHours)}</>}
          </span>
        ) : problem ? 'Timed from when the load was flagged.' : (
          <>
            {[[MET_GOAL, 'Met goal'], [OVER_GOAL, 'Over goal']].map(([c, label]) => (
              <span key={label} className="inline-flex items-center gap-1.5">
                <span style={{ width: 9, height: 9, borderRadius: 2, background: c }} /> {label}
              </span>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

function AgingTable({ loads }: { loads: UnreleasedLoad[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full tabular-nums" style={{ color: 'var(--gc-text-1)' }}>
        <thead>
          <tr style={{ color: 'var(--gc-text-3)' }}>
            <th className={`${thClass} text-left`}>Since delivery</th>
            {RELEASE_AGE_BANDS.map(b => <th key={b} className={`${thClass} text-right`}>{b}</th>)}
            <th className={`${thClass} text-right`}>Total</th>
            <th className={`${thClass} text-right`}>Unbilled</th>
          </tr>
        </thead>
        <tbody>
          {FILTERS.map(f => {
            const mine = loads.filter(f.match);
            return (
              <tr key={f.value} style={rowStyle}>
                <td className={`${tdClass} font-semibold`}>{f.label}</td>
                {RELEASE_AGE_BANDS.map((b, i) => {
                  const n = mine.filter(l => bandOf(l.hoursOpen) === b).length;
                  // Past the goal is amber, past 3 days red — the same
                  // steps as the Age chips on the Paperwork table.
                  const color = n === 0 ? 'var(--gc-text-3)' : i === 0 ? 'inherit' : i <= 2 ? '#b06000' : '#c5221f';
                  return <td key={b} className={`${tdClass} text-right`} style={{ color, fontWeight: n > 0 ? 700 : 400 }}>{n}</td>;
                })}
                <td className={`${tdClass} text-right font-extrabold`}>{mine.length}</td>
                <td className={`${tdClass} text-right`}>{money.format(mine.reduce((s, l) => s + l.billable, 0))}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function LoadList({ loads }: { loads: UnreleasedLoad[] }) {
  if (loads.length === 0) {
    return <div className="px-4 py-6 text-[13px]" style={{ color: 'var(--gc-text-3)', ...rowStyle }}>Nothing waiting here.</div>;
  }
  return (
    <div className="overflow-auto" style={{ maxHeight: 420 }}>
      <table className="w-full tabular-nums" style={{ color: 'var(--gc-text-1)' }}>
        <thead>
          <tr style={{ color: 'var(--gc-text-3)' }}>
            {['Load', 'Customer', 'Driver', 'Waiting', 'Paperwork'].map(h => <th key={h} className={`${thClass} text-left`}>{h}</th>)}
            <th className={`${thClass} text-right`}>Billable</th>
          </tr>
        </thead>
        <tbody>
          {loads.map(l => (
            <tr key={l.loadId} style={rowStyle}>
              <td className={tdClass}>
                {l.internalLoadId != null
                  ? <Link href={`/loads/${l.internalLoadId}`} className="font-semibold underline" style={{ color: 'var(--gc-blue)' }}>#{l.internalLoadId}</Link>
                  : (l.loadNum ?? '—')}
              </td>
              <td className={tdClass}>{l.broker ?? '—'}</td>
              <td className={tdClass}>{l.drivers.join(' · ') || '—'}</td>
              <td className={tdClass} style={{ color: l.hoursOpen > 72 ? '#c5221f' : l.hoursOpen > RELEASE_GOAL_HOURS ? '#b06000' : undefined, fontWeight: 600 }}>
                {duration(l.hoursOpen)}
              </td>
              <td className={tdClass} title={l.flag?.note ?? undefined}>{l.flag ? <strong style={{ color: '#7627bb' }}>Flagged: {flagLabel(l.flag.reason)}</strong> : l.missingPod ? <strong style={{ color: '#c5221f' }}>Missing POD</strong> : 'Ready to check'}</td>
              <td className={`${tdClass} text-right`} style={{ fontWeight: l.highValue ? 800 : 400 }}>{money.format(l.billable)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function ReleaseSpeedView() {
  const { isLoaded, isSignedIn } = useAuth();
  const [stats, setStats] = useState<ReleaseStatsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [grain, setGrain] = useState<Grain>('weeks');
  const [kind, setKind] = useState<Kind>('all');
  const [showDetails, setShowDetails] = useState(false);
  const [filter, setFilter] = useState<ListFilter>('all');

  const load = useCallback(async () => {
    try {
      setStats(await railway.getReleaseStats());
      setError(null);
    } catch (err) {
      setError((err as Error).message ?? 'Failed to load release stats');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [isLoaded, isSignedIn, load]);

  const listed = useMemo(() => {
    const match = FILTERS.find(f => f.value === filter)!.match;
    return (stats?.unreleased ?? []).filter(match);
  }, [stats, filter]);

  const periods = stats?.trend[kind][grain] ?? [];
  const latest = periods.at(-1);

  return (
    <AppShell title="Release speed" icon={Gauge}>
      <div className="px-6 py-5 flex flex-col gap-4 w-full max-w-[1100px] mx-auto">
        <div className="flex items-center gap-3 text-[12.5px] flex-wrap" style={{ color: 'var(--gc-text-3)' }}>
          <Link href="/closeout" className="inline-flex items-center gap-1 font-semibold" style={{ color: 'var(--gc-blue)' }}>
            <ArrowLeft size={13} /> Paperwork
          </Link>
          <span>Goal: every load released, or flagged if there&rsquo;s a paperwork issue, within {RELEASE_GOAL_HOURS} hours of delivery.</span>
          <button onClick={() => { setLoading(true); void load(); }} disabled={loading}
            className="ml-auto text-xs font-medium px-3 py-1.5 rounded-lg inline-flex items-center gap-1.5"
            style={{ border: '1px solid var(--gc-border)', color: 'var(--gc-text-2)', background: 'var(--gc-surface)' }}>
            {loading && <Loader2 size={12} className="animate-spin" />} Refresh
          </button>
        </div>

        {error && (
          <div className="rounded-xl p-4 text-sm" style={{ background: '#fee2e2', color: '#991b1b', border: '1px solid #fecaca' }}>{error}</div>
        )}

        {stats && latest && (
          <>
            <Section title="Average time to release"
              info="Delivery to release, grouped by the date a load was released. Clearing a backlog raises that period's average. Problem loads are timed from when they were flagged. Weeks run Saturday to Friday."
              right={<>
                {KINDS.map(k => (
                  <Chip key={k.value} active={kind === k.value} onClick={() => setKind(k.value)}>{k.label}</Chip>
                ))}
                <span aria-hidden style={{ width: 1, background: 'var(--gc-border)', margin: '2px 4px' }} />
                {GRAINS.map(g => (
                  <Chip key={g.value} active={grain === g.value} onClick={() => setGrain(g.value)}>{g.label}</Chip>
                ))}
              </>}>
              <div className="px-5 pb-4 flex items-baseline gap-2.5 flex-wrap">
                {latest.avgHours != null && (
                  <span className="text-[44px] font-extrabold leading-none" style={{ color: 'var(--gc-text-1)' }}>{hoursText(latest.avgHours)}</span>
                )}
                <span className="text-[14px]" style={{ color: 'var(--gc-text-2)' }}>
                  {latest.avgHours == null
                    ? `No ${kind === 'all' ? '' : `${kind} `}loads released ${CURRENT_LABEL[grain].toLowerCase()} yet`
                    : `average ${CURRENT_LABEL[grain].toLowerCase()}`}
                  {latest.avgHours != null && kind !== 'problem' && (
                    latest.avgHours <= RELEASE_GOAL_HOURS
                      ? <strong style={{ color: '#137333' }}> · on goal</strong>
                      : <strong style={{ color: '#b06000' }}> · {hoursText(latest.avgHours - RELEASE_GOAL_HOURS)} over goal</strong>
                  )}
                </span>
              </div>
              <TrendChart key={`${kind}-${grain}`} stats={periods} grain={grain} problem={kind === 'problem'} />
            </Section>

            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              {stats.windows.map(w => (
                <Stat key={w.hours}
                  label={`Released, past ${w.hours === 168 ? '7 days' : `${w.hours} hours`}`}
                  value={String(w.released)}
                  note={`${w.highValue} ${HIGH_VALUE_LABEL.toLowerCase()}`} />
              ))}
            </div>

            <Section title="Reviewed by, last 30 days">
              <table className="w-full tabular-nums" style={{ color: 'var(--gc-text-1)' }}>
                <thead>
                  <tr style={{ color: 'var(--gc-text-3)' }}>
                    <th className={`${thClass} text-left`}>Person</th>
                    {['Released', 'Flagged', 'Average to release', `Within ${RELEASE_GOAL_HOURS}h`].map(h => <th key={h} className={`${thClass} text-right`}>{h}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {stats.last30.byPerson.map(p => (
                    <tr key={p.name} style={rowStyle}>
                      <td className={`${tdClass} font-semibold`}>{p.name}</td>
                      <td className={`${tdClass} text-right`}>{p.released}</td>
                      <td className={`${tdClass} text-right`}>{p.flagged}</td>
                      <td className={`${tdClass} text-right`}>{hoursText(p.avgHours)}</td>
                      <td className={`${tdClass} text-right`}>{share(p.withinGoal, p.released)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>

            <button onClick={() => setShowDetails(v => !v)} aria-expanded={showDetails}
              className="flex items-center gap-2 px-4 py-3 text-left" style={cardStyle}>
              <ChevronDown size={16} style={{ color: 'var(--gc-text-3)', transform: showDetails ? 'none' : 'rotate(-90deg)' }} />
              <span className="text-[14px] font-extrabold" style={{ color: 'var(--gc-text-1)' }}>Loads waiting and paperwork details</span>
              <span className="ml-auto text-[12.5px]" style={{ color: 'var(--gc-text-3)' }}>
                {stats.unreleased.length} waiting · {stats.unreleased.filter(l => l.missingPod).length} missing POD
              </span>
            </button>

            {showDetails && (
              <>
                <Section title="Release these next"
                  info={`${HIGH_VALUE_LABEL} first, then longest waiting.`}
                  right={FILTERS.map(f => (
                    <Chip key={f.value} active={filter === f.value} onClick={() => setFilter(f.value)}>
                      {f.label} ({stats.unreleased.filter(f.match).length})
                    </Chip>
                  ))}>
                  <LoadList loads={listed} />
                </Section>

                <Section title="Waiting to be released"
                  info="Delivered loads not yet released for billing, by time since the scheduled final delivery. TONU loads never count as missing a POD.">
                  <AgingTable loads={stats.unreleased} />
                </Section>

                <Section title="Normal vs problem loads, last 30 days"
                  info={<>A problem load is one that was flagged for a paperwork issue. It stays one after it&rsquo;s fixed. Times are medians over loads released in the last 30 days. Flags are recorded from Dec 28, 2026 on.</>}>
                  <div className="overflow-x-auto">
                    <table className="w-full tabular-nums" style={{ color: 'var(--gc-text-1)' }}>
                      <thead>
                        <tr style={{ color: 'var(--gc-text-3)' }}>
                          <th className={`${thClass} text-left`}>Type</th>
                          {['Waiting now', 'Released', 'Delivery to flagged', 'Flagged to released', 'Delivery to released', `Within ${RELEASE_GOAL_HOURS}h`].map(h => (
                            <th key={h} className={`${thClass} text-right`}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {(['normal', 'problem'] as const).map(k => {
                          const s = stats.last30[k];
                          return (
                            <tr key={k} style={rowStyle}>
                              <td className={`${tdClass} font-semibold`}>{k === 'normal' ? 'Normal' : 'Problem'}</td>
                              <td className={`${tdClass} text-right`}>{stats.unreleased.filter(l => (k === 'problem') === !!l.flag).length}</td>
                              <td className={`${tdClass} text-right`}>{s.released}</td>
                              <td className={`${tdClass} text-right`}>{duration(s.deliveryToFlagHours)}</td>
                              <td className={`${tdClass} text-right`}>{duration(s.flagToReleaseHours)}</td>
                              <td className={`${tdClass} text-right font-bold`}>{duration(s.deliveryToReleaseHours)}</td>
                              <td className={`${tdClass} text-right`}>{share(s.withinGoal, s.released)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </Section>

                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                  <Stat label={`Reviewed within ${RELEASE_GOAL_HOURS}h`} value={share(stats.last30.reviewedInTime, stats.last30.reviewDue)}
                    note={`${stats.last30.reviewedInTime} of ${stats.last30.reviewDue} loads released or flagged in time, last 30 days`} />
                  <Stat label="Delivery to POD uploaded" value={duration(stats.last30.medianDeliveryToPodHours)}
                    note="Median, loads released in the last 30 days" />
                  <Stat label="POD uploaded to released" value={duration(stats.last30.medianPodToReleaseHours)}
                    note="Median, loads released in the last 30 days" />
                  <Stat label="Released with no POD on file" value={String(stats.last30.releasedWithoutPod)}
                    note={`Of ${stats.last30.released} released in the last 30 days, TONU excluded`} />
                </div>
              </>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
