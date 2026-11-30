'use client';

/**
 * Asset map — every truck and trailer on one map, click one to see
 * what it has carried, is carrying and is booked to carry, and draw
 * the route.
 *
 * Deliberately the same shape as FleetCal Go's map: pins, tap an
 * asset, loads grouped relative to now, pick one and its route draws.
 * The difference is that trailers are first-class here — the question
 * "what is in that box and who has it" is the one the web side is for.
 *
 * Pins carry the derivation's answer, not raw GPS: a trailer is
 * coloured by whether it holds freight and outlined by how sure we are
 * who has it. Both come from /v1/asset-map so this view and the yard
 * planning view cannot disagree. See docs/asset-map-model.md.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Truck, Container, X } from 'lucide-react';
import { loadGoogleMaps, MAP_ID } from '@/lib/googleMaps';
import { decodePolyline } from './polyline';
import {
  railway,
  type AssetMapResponse, type AssetMapTrailerRow, type AssetMapLoadRef,
} from '@/lib/railway';
import { useCalendarStore } from '@/store/useCalendarStore';

const CARGO_FILL: Record<AssetMapTrailerRow['cargo'], string> = {
  loaded_overdue: '#d93025',
  loaded_staged:  '#f59e0b',
  loaded_rolling: '#1a73e8',
  empty:          '#ffffff',
  unknown:        '#ffffff',
};

const CARGO_LABEL: Record<AssetMapTrailerRow['cargo'], string> = {
  loaded_overdue: 'Loaded — overdue',
  loaded_staged:  'Loaded — waiting for the next leg',
  loaded_rolling: 'Loaded — rolling',
  empty:          'Empty',
  unknown:        'Unknown',
};

const CONFIDENCE_TONE: Record<AssetMapTrailerRow['confidence'], string> = {
  confirmed: '#0f9d58', verified: '#0f9d58', expected: '#1a73e8',
  stale: '#f59e0b', contested: '#d93025', inferred: '#1a73e8',
  unknown: '#9aa0a6',
};

type Selection =
  | { kind: 'truck'; id: number }
  | { kind: 'trailer'; id: number }
  | null;

export default function AssetMapView() {
  const tz = useCalendarStore(s => s.calendarTimezone);
  const [data, setData] = useState<AssetMapResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mapError, setMapError] = useState<string | null>(null);
  const [sel, setSel] = useState<Selection>(null);
  const [focusedLoad, setFocusedLoad] = useState<string | null>(null);
  const [showTrucks, setShowTrucks] = useState(true);
  const [showTrailers, setShowTrailers] = useState(true);

  const container = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<google.maps.Map | null>(null);
  const markers = useRef<google.maps.marker.AdvancedMarkerElement[]>([]);
  const routeLines = useRef<google.maps.Polyline[]>([]);
  const [mapReady, setMapReady] = useState(false);

  // Data. Inlined in the effect so no setState runs synchronously and
  // a timezone change cancels the request in flight.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await railway.getAssetMap(tz);
        if (!cancelled) { setData(res); setError(null); }
      } catch (err) {
        if (!cancelled) setError((err as Error).message || 'Could not load the asset map');
      }
    })();
    return () => { cancelled = true; };
  }, [tz]);

  // Map, once.
  useEffect(() => {
    let cancelled = false;
    void loadGoogleMaps()
      .then(google => {
        if (cancelled || !container.current || mapRef.current) return;
        mapRef.current = new google.maps.Map(container.current, {
          mapId: MAP_ID,
          center: { lat: 40.73, lng: -111.96 },   // SLC yard
          zoom: 7,
          disableDefaultUI: true,
          zoomControl: true,
          // Keeps yard markers legible at close zoom.
          clickableIcons: false,
        });
        setMapReady(true);
      })
      .catch(err => { if (!cancelled) setMapError((err as Error).message); });
    return () => { cancelled = true; };
  }, []);

  const trailerById = useMemo(
    () => new Map((data?.trailers ?? []).map(t => [t.trailerId, t])),
    [data],
  );
  const truckById = useMemo(
    () => new Map((data?.trucks ?? []).map(t => [t.assetId, t])),
    [data],
  );

  // Pins.
  useEffect(() => {
    if (!mapReady || !data) return;
    let cancelled = false;
    void loadGoogleMaps().then(google => {
      const map = mapRef.current;
      if (cancelled || !map) return;
      for (const m of markers.current) m.map = null;
      markers.current = [];
      const bounds = new google.maps.LatLngBounds();
      let any = false;

      const pin = (html: string, lat: number, lng: number, title: string, onClick: () => void) => {
        const el = document.createElement('div');
        el.innerHTML = html;
        el.style.cursor = 'pointer';
        const m = new google.maps.marker.AdvancedMarkerElement({
          map, position: { lat, lng }, content: el, title,
        });
        m.addListener('click', onClick);
        markers.current.push(m);
        bounds.extend({ lat, lng });
        any = true;
      };

      if (showTrucks) {
        for (const t of data.trucks) {
          if (t.lat == null || t.lon == null) continue;
          const c = t.color || '#5f6368';
          pin(
            `<div style="display:flex;align-items:center;gap:4px;background:${c};color:#fff;
               border:2px solid #fff;border-radius:14px;padding:2px 7px;font:700 11px/1 system-ui;
               box-shadow:0 1px 4px rgba(0,0,0,.4);white-space:nowrap">${t.name}</div>`,
            t.lat, t.lon, `${t.name}${t.trailerLabel ? ` · trailer ${t.trailerLabel}` : ''}`,
            () => { setSel({ kind: 'truck', id: t.assetId }); setFocusedLoad(null); },
          );
        }
      }
      if (showTrailers) {
        for (const t of data.trailers) {
          if (t.lat == null || t.lon == null) continue;
          const fill = CARGO_FILL[t.cargo];
          const edge = CONFIDENCE_TONE[t.confidence];
          const label = t.trailerNumber || t.name;
          const dim = t.fixAgeHours == null || t.fixAgeHours > 48 ? 0.45 : 1;
          pin(
            `<div style="opacity:${dim};display:flex;align-items:center;gap:3px;background:${fill};
               color:${fill === '#ffffff' ? '#202124' : '#fff'};border:2px solid ${edge};border-radius:4px;
               padding:2px 6px;font:700 10px/1 system-ui;box-shadow:0 1px 4px rgba(0,0,0,.35);
               white-space:nowrap">${label}</div>`,
            t.lat, t.lon, `${label} — ${CARGO_LABEL[t.cargo]} · ${t.confidence}`,
            () => { setSel({ kind: 'trailer', id: t.trailerId }); setFocusedLoad(null); },
          );
        }
      }
      if (any && !sel) map.fitBounds(bounds, 48);
    });
    return () => { cancelled = true; };
    // `sel` is deliberately out of the deps: re-pinning on every
    // selection would refit the map and yank it away from whatever the
    // dispatcher just clicked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, data, showTrucks, showTrailers]);

  // Focused route.
  useEffect(() => {
    if (!mapReady) return;
    let cancelled = false;
    void loadGoogleMaps().then(google => {
      const map = mapRef.current;
      if (cancelled || !map) return;
      for (const l of routeLines.current) l.setMap(null);
      routeLines.current = [];
      if (!focusedLoad || !data) return;
      const refs = [...data.trailers.flatMap(t => t.loads), ...data.trucks.flatMap(t => t.loads)];
      const ref = refs.find(r => r.loadId === focusedLoad);
      if (!ref?.routePolyline) return;
      const path = decodePolyline(ref.routePolyline);
      if (path.length < 2) return;
      routeLines.current.push(
        new google.maps.Polyline({ map, path, strokeColor: '#ffffff', strokeOpacity: 0.9, strokeWeight: 7, zIndex: 2 }),
        new google.maps.Polyline({ map, path, strokeColor: '#1a73e8', strokeOpacity: 0.95, strokeWeight: 4, zIndex: 3 }),
      );
      const b = new google.maps.LatLngBounds();
      for (const p of path) b.extend(p);
      map.fitBounds(b, 64);
    });
    return () => { cancelled = true; };
  }, [focusedLoad, mapReady, data]);

  const selected = useMemo(() => {
    if (!sel || !data) return null;
    if (sel.kind === 'truck') {
      const t = truckById.get(sel.id);
      return t ? { kind: 'truck' as const, truck: t } : null;
    }
    const t = trailerById.get(sel.id);
    return t ? { kind: 'trailer' as const, trailer: t } : null;
  }, [sel, data, truckById, trailerById]);

  const close = useCallback(() => { setSel(null); setFocusedLoad(null); }, []);

  return (
    <div style={{ display: 'flex', height: 'calc(100vh - 56px)', minHeight: 420 }}>
      <div style={{ position: 'relative', flex: 1, minWidth: 0 }}>
        <div ref={container} style={{ position: 'absolute', inset: 0 }} />
        <div
          className="flex items-center gap-1"
          style={{ position: 'absolute', top: 10, left: 10, zIndex: 5, background: 'var(--gc-surface)', borderRadius: 8, padding: 4, boxShadow: 'var(--shadow-2)' }}
        >
          <Toggle on={showTrucks} onClick={() => setShowTrucks(v => !v)} icon={<Truck size={12} />} label={`Trucks ${data?.trucks.filter(t => t.lat != null).length ?? 0}`} />
          <Toggle on={showTrailers} onClick={() => setShowTrailers(v => !v)} icon={<Container size={12} />} label={`Trailers ${data?.trailers.filter(t => t.lat != null).length ?? 0}`} />
        </div>
        {(error || mapError) && (
          <div style={{ position: 'absolute', top: 10, right: 10, zIndex: 5, background: '#fef2f2', color: '#991b1b', fontSize: 12, padding: '6px 9px', borderRadius: 6, maxWidth: 320 }}>
            {mapError ? `Map: ${mapError}` : error}
          </div>
        )}
      </div>

      {selected && (
        <aside style={{ width: 360, flexShrink: 0, borderLeft: '1px solid var(--gc-border-light)', background: 'var(--gc-surface)', overflowY: 'auto' }}>
          <div className="flex items-start justify-between" style={{ padding: '12px 14px', borderBottom: '1px solid var(--gc-border-light)' }}>
            <div>
              <div className="flex items-center gap-1.5">
                {selected.kind === 'truck' ? <Truck size={14} /> : <Container size={14} />}
                <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--gc-text-1)' }}>
                  {selected.kind === 'truck' ? selected.truck.name : (selected.trailer.trailerNumber || selected.trailer.name)}
                </span>
              </div>
              {selected.kind === 'trailer' ? (
                <TrailerSummary t={selected.trailer} now={data!.now} />
              ) : (
                <div style={{ fontSize: 11, color: 'var(--gc-text-3)', marginTop: 3 }}>
                  {selected.truck.trailerLabel
                    ? <>trailer {selected.truck.trailerLabel} · <span style={{ color: CONFIDENCE_TONE[selected.truck.trailerConfidence ?? 'unknown'] }}>{selected.truck.trailerConfidence}</span></>
                    : 'no trailer identified'}
                  {selected.truck.address ? <> · {selected.truck.address}</> : null}
                </div>
              )}
            </div>
            <button onClick={close} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--gc-text-3)' }}>
              <X size={15} />
            </button>
          </div>

          <LoadTimeline
            loads={selected.kind === 'truck' ? selected.truck.loads : selected.trailer.loads}
            focused={focusedLoad}
            onFocus={id => setFocusedLoad(cur => (cur === id ? null : id))}
          />
        </aside>
      )}
    </div>
  );
}

function Toggle({ on, onClick, icon, label }: { on: boolean; onClick: () => void; icon: React.ReactNode; label: string }) {
  return (
    <button
      onClick={onClick}
      className="flex items-center gap-1 rounded"
      style={{
        fontSize: 11, fontWeight: 600, padding: '4px 8px', border: 'none', cursor: 'pointer',
        background: on ? 'var(--gc-blue)' : 'transparent',
        color: on ? '#fff' : 'var(--gc-text-3)',
      }}
    >
      {icon}{label}
    </button>
  );
}

function TrailerSummary({ t, now }: { t: AssetMapTrailerRow; now: string }) {
  const sat = t.stagedSince ? (Date.parse(now + 'Z') - Date.parse(t.stagedSince + 'Z')) / 3_600_000 : null;
  return (
    <div style={{ fontSize: 11, color: 'var(--gc-text-3)', marginTop: 3, lineHeight: 1.55 }}>
      <div style={{ color: CARGO_FILL[t.cargo] === '#ffffff' ? 'var(--gc-text-2)' : CARGO_FILL[t.cargo], fontWeight: 700 }}>
        {CARGO_LABEL[t.cargo]}
        {sat != null && sat > 0 ? ` · ${sat < 48 ? `${Math.round(sat)}h` : `${Math.round(sat / 24)}d`}` : ''}
      </div>
      {t.truckName && (
        <div>
          with {t.truckName} · <span style={{ color: CONFIDENCE_TONE[t.confidence] }}>{t.confidence}</span>
          {t.confidence === 'contested' && t.metresToExpected != null && (
            <> — GPS says {(t.metresToExpected / 1000).toFixed(0)}km away</>
          )}
        </div>
      )}
      <div>{t.yard ?? t.address ?? 'no fix'}{t.fixAgeHours != null ? ` · ${Math.round(t.fixAgeHours)}h ago` : ''}</div>
    </div>
  );
}

function LoadTimeline({
  loads, focused, onFocus,
}: { loads: AssetMapLoadRef[]; focused: string | null; onFocus: (id: string) => void }) {
  const groups: Array<[string, AssetMapLoadRef['phase']]> = [
    ['Current', 'current'], ['Upcoming', 'upcoming'], ['Previous', 'previous'],
  ];
  if (loads.length === 0) {
    return <div style={{ padding: 14, fontSize: 12, color: 'var(--gc-text-3)' }}>No loads in the window.</div>;
  }
  return (
    <div style={{ padding: '8px 0' }}>
      {groups.map(([label, phase]) => {
        const rows = loads.filter(l => l.phase === phase);
        if (rows.length === 0) return null;
        return (
          <div key={phase} style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 10, fontWeight: 800, letterSpacing: 0.5, textTransform: 'uppercase', color: 'var(--gc-text-3)', padding: '4px 14px' }}>
              {label}
            </div>
            {rows.map(l => (
              <button
                key={l.loadId}
                onClick={() => onFocus(l.loadId)}
                className="w-full text-left"
                style={{
                  display: 'block', padding: '7px 14px', border: 'none', cursor: 'pointer',
                  background: focused === l.loadId ? 'var(--gc-bg)' : 'transparent',
                  borderLeft: `3px solid ${focused === l.loadId ? 'var(--gc-blue)' : 'transparent'}`,
                }}
                title={l.routePolyline ? 'Show this route' : 'No cached route for this load yet'}
              >
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--gc-text-1)' }}>
                  {l.title ?? l.broker ?? 'load'}
                </div>
                <div style={{ fontSize: 11, color: 'var(--gc-text-3)' }}>
                  {l.loadNum ? `#${l.loadNum} · ` : ''}{l.start.slice(5, 16).replace('T', ' ')}
                  {l.truckName ? ` · ${l.truckName}` : ''}
                  {!l.routePolyline ? ' · no route' : ''}
                </div>
              </button>
            ))}
          </div>
        );
      })}
    </div>
  );
}
