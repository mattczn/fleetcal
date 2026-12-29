/**
 * AssetEtaBar — the "ETA to…" address input and its result, shown in the
 * bottom card of AssetDetailModal's map.
 *
 * Presentational plus address autocomplete (same /api/places pattern as
 * the other address inputs). The modal owns the routed result because it
 * also paints the route on its map.
 */
'use client';

import { useEffect, useRef, useState } from 'react';
import { Loader2, MapPin, Navigation, X } from 'lucide-react';

export interface EtaDestination {
  lat: number;
  lng: number;
  address: string;
  timezone?: string;
}

export type EtaState =
  | { status: 'loading';  address: string }
  | { status: 'no-route'; address: string }
  | { status: 'error';    address: string }
  | {
      status:     'ready';
      address:    string;
      dest:       EtaDestination;
      /** Truck position the route starts from, and when it was reported. */
      from:       { lat: number; lng: number; locatedAt: string };
      /** When the route was requested. Arrival counts from this moment. */
      computedAt: number;
      meters:     number;
      seconds:    number;
      route:      google.maps.DirectionsResult;
    };

type Suggestion = { place_id: string; description: string };
type Lookup = 'idle' | 'empty' | 'failed';

/** Pings older than this get called out in amber. */
const STALE_PING_MIN = 60;

function fmtDrive(seconds: number): string {
  const total = Math.round(seconds / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h === 0 ? `${m}m` : m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function fmtAge(min: number): string {
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h}h ago` : `${Math.floor(h / 24)} days ago`;
}

function fmtClock(ms: number, tz: string | undefined, withDay: boolean): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    ...(withDay ? { weekday: 'short', month: 'short', day: 'numeric' } : {}),
  }).format(ms);
}

function dayKey(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(ms);
}

interface Props {
  eta:         EtaState | null;
  /** False when the truck has no known position to route from. */
  hasLocation: boolean;
  timezone:    string;
  /** Resolves the picked address, then routes to it. */
  onPick:      (address: string, resolve: () => Promise<EtaDestination | null>) => void;
  onClear:     () => void;
}

export default function AssetEtaBar({ eta, hasLocation, timezone, onPick, onClear }: Props) {
  const [text, setText]               = useState('');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [lookup, setLookup]           = useState<Lookup>('idle');
  const [open, setOpen]               = useState(false);
  const [active, setActive]           = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Drops responses for text the user has since changed.
  const seq   = useRef(0);
  // One Places session per address, so Google bills the lookup once.
  const token = useRef<string | null>(null);
  const getToken = () => (token.current ??= crypto.randomUUID());

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const search = (input: string) => {
    if (timer.current) clearTimeout(timer.current);
    const mine = ++seq.current;
    setLookup('idle');
    if (input.trim().length < 4) { setSuggestions([]); setOpen(false); return; }
    timer.current = setTimeout(async () => {
      let found: Suggestion[] = [];
      let state: Lookup = 'idle';
      try {
        const res = await fetch(`/api/places?input=${encodeURIComponent(input)}&sessiontoken=${getToken()}`);
        if (!res.ok) throw new Error(`places ${res.status}`);
        found = ((await res.json()) as { suggestions?: Suggestion[] }).suggestions ?? [];
        if (found.length === 0) state = 'empty';
      } catch { state = 'failed'; }
      if (mine !== seq.current) return;
      setSuggestions(found);
      setLookup(state);
      setActive(0);
      setOpen(true);
    }, 300);
  };

  const pick = (s: Suggestion) => {
    if (timer.current) clearTimeout(timer.current);
    seq.current++;
    setText(s.description);
    setSuggestions([]);
    setOpen(false);
    const sessionToken = getToken();
    token.current = null; // the details call ends this Places session
    onPick(s.description, async () => {
      const res = await fetch(`/api/places?place_id=${encodeURIComponent(s.place_id)}&sessiontoken=${sessionToken}`);
      if (!res.ok) return null;
      const { result } = (await res.json()) as {
        result: { lat: number; lng: number; timezone?: string; address?: string } | null;
      };
      return result && {
        lat: result.lat, lng: result.lng, timezone: result.timezone,
        address: result.address ?? s.description,
      };
    });
  };

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    seq.current++;
    token.current = null;
    setText(''); setSuggestions([]); setLookup('idle'); setOpen(false);
    onClear();
  };

  // The modal can drop the ETA itself (Esc, or picking a movement). Empty
  // the input with it so it doesn't name an address that isn't on the map.
  const hasEta = eta !== null;
  const [hadEta, setHadEta] = useState(hasEta);
  if (hadEta !== hasEta) {
    setHadEta(hasEta);
    if (!hasEta) setText('');
  }

  if (!hasLocation) {
    return (
      <div className="flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--gc-text-3)' }}>
        <Navigation size={11} /> ETA unavailable: this truck has no reported location.
      </div>
    );
  }

  return (
    <div>
      <div className="relative">
        <div className="flex items-center gap-2 rounded-lg px-2.5 py-1.5"
          style={{ background: 'var(--gc-surface)', border: '1px solid var(--gc-border)' }}>
          {eta?.status === 'loading'
            ? <Loader2 size={13} className="animate-spin shrink-0" style={{ color: 'var(--gc-text-3)' }} />
            : <Navigation size={13} className="shrink-0" style={{ color: 'var(--gc-text-3)' }} />}
          <input
            type="text"
            value={text}
            placeholder="ETA to…"
            aria-label="ETA to address"
            autoComplete="off"
            className="flex-1 min-w-0 bg-transparent outline-none text-[12px]"
            style={{ color: 'var(--gc-text-1)' }}
            onChange={e => { setText(e.target.value); search(e.target.value); }}
            onFocus={() => { if (suggestions.length > 0) setOpen(true); }}
            onBlur={() => setOpen(false)}
            onKeyDown={e => {
              if (e.key === 'Escape' && open) {
                e.stopPropagation(); // close the list, not the modal
                setOpen(false);
              } else if (open && suggestions.length > 0) {
                if (e.key === 'ArrowDown')    { e.preventDefault(); setActive(i => Math.min(i + 1, suggestions.length - 1)); }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => Math.max(i - 1, 0)); }
                else if (e.key === 'Enter')   { e.preventDefault(); pick(suggestions[active]); }
              }
            }}
          />
          {(text || eta) && (
            <button type="button" onClick={clear} className="flex items-center gap-1 text-[11px] font-medium shrink-0"
              style={{ color: 'var(--gc-text-3)' }} title="Clear ETA">
              <X size={12} /> Clear
            </button>
          )}
        </div>

        {/* Opens upward: the card sits at the bottom of the map. */}
        {open && (
          <div className="absolute left-0 right-0 rounded-lg overflow-hidden"
            style={{ bottom: '100%', marginBottom: 4, zIndex: 50, background: 'var(--gc-surface)', border: '1px solid var(--gc-border)', boxShadow: 'var(--shadow-2)' }}>
            {suggestions.map((s, i) => (
              <button
                key={s.place_id}
                type="button"
                // preventDefault keeps focus, so blur can't close the list first.
                onMouseDown={e => { e.preventDefault(); pick(s); }}
                onMouseEnter={() => setActive(i)}
                className="flex items-center gap-1.5 w-full text-left px-2.5 py-2 text-[12px]"
                style={{ color: 'var(--gc-text-1)', background: i === active ? 'var(--gc-hover)' : 'transparent' }}
              >
                <MapPin size={11} className="shrink-0" style={{ color: 'var(--gc-text-3)' }} />
                <span className="truncate">{s.description}</span>
              </button>
            ))}
            {lookup !== 'idle' && (
              <div className="px-2.5 py-2 text-[12px]" style={{ color: 'var(--gc-text-3)' }}>
                {lookup === 'empty' ? 'No matching addresses' : 'Address search isn’t working right now. Try again.'}
              </div>
            )}
          </div>
        )}
      </div>

      {eta && <EtaResult eta={eta} timezone={timezone} />}
    </div>
  );
}

function EtaResult({ eta, timezone }: { eta: EtaState; timezone: string }) {
  if (eta.status === 'loading') {
    return <div className="text-[11px] mt-2" style={{ color: 'var(--gc-text-3)' }}>Finding the route…</div>;
  }
  if (eta.status === 'no-route') {
    return <div className="text-[11px] mt-2" style={{ color: '#d93025' }}>No driving route found to this address.</div>;
  }
  if (eta.status === 'error') {
    return <div className="text-[11px] mt-2" style={{ color: '#d93025' }}>Couldn’t get the route. Clear it and try again.</div>;
  }

  const arrival  = eta.computedAt + eta.seconds * 1000;
  const otherDay = dayKey(arrival, timezone) !== dayKey(eta.computedAt, timezone);
  const here     = fmtClock(arrival, timezone, otherDay);
  // Appointments are in the receiver's local time, so show that too when
  // the clock there reads differently.
  const there    = eta.dest.timezone ? fmtClock(arrival, eta.dest.timezone, otherDay) : here;
  const ageMin   = Math.max(0, Math.round((eta.computedAt - new Date(eta.from.locatedAt).getTime()) / 60_000));
  const stale    = ageMin > STALE_PING_MIN;
  const pingTime = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(eta.from.locatedAt));

  return (
    <div className="mt-2">
      <div className="flex items-baseline gap-x-3 gap-y-0.5 flex-wrap">
        <span className="text-[14px] font-semibold" style={{ color: 'var(--gc-text-1)' }}>Arrives {here}</span>
        {there !== here && (
          <span className="text-[12px]" style={{ color: 'var(--gc-text-2)' }}>{there} at destination</span>
        )}
        <span className="text-[12px]" style={{ color: 'var(--gc-text-2)' }}>
          {(eta.meters / 1609.344).toFixed(eta.meters < 160_934 ? 1 : 0)} mi · {fmtDrive(eta.seconds)} drive
        </span>
      </div>
      <div className="text-[11px] mt-1" style={{ color: stale ? '#b45309' : 'var(--gc-text-3)' }}>
        If it leaves now ({fmtClock(eta.computedAt, timezone, false)}) from its {pingTime} location, reported {fmtAge(ageMin)}
        {stale && '. The truck may have moved since.'}
      </div>
      <div className="text-[11px]" style={{ color: 'var(--gc-text-3)' }}>
        Car drive time in current traffic. A loaded truck takes longer; breaks aren’t included.
      </div>
    </div>
  );
}
