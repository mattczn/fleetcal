'use client';

/**
 * Where each truck fuels and what it paid. Sits on Equipment → Fuel and
 * follows that tab's period.
 *
 * Diesel prices move a lot inside a month, so a station isn't judged on its
 * average price: each fill is compared with what the rest of the fleet paid
 * within three days of it.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { FuelReport, FuelTransaction } from '@fleetcal/types';
import { loadGoogleMaps, MAP_ID } from '@/lib/googleMaps';
import { FUEL_STATION_COORDS, parseFuelStation, type FuelStation } from '@/lib/fuelStations';

const DAY_MS = 86_400_000;
const COMPARE_DAYS = 3;
/** Within this many $/gal of the fleet counts as "about the same". */
const SAME_BAND = 0.1;
const TOWN_CACHE_KEY = 'fuelTownCoords';

const COLORS = { cheaper: '#15803d', same: '#475569', dearer: '#b91c1c' };

interface Fill {
  id: string;
  station: FuelStation;
  truckKey: string;
  truckLabel: string;
  date: string;
  gallons: number;
  paid: number;
  retail: number | null;
  /** $/gal against other fills within COMPARE_DAYS; null with nothing to compare. */
  vsFleet: number | null;
}

interface Summary {
  count: number;
  gallons: number;
  paid: number;
  retail: number | null;
  vsFleet: number | null;
}

type LatLng = { lat: number; lng: number };

function summarize(fills: Fill[]): Summary {
  let gallons = 0, cost = 0, retailGal = 0, retailCost = 0, vsGal = 0, vsCost = 0;
  for (const f of fills) {
    gallons += f.gallons;
    cost += f.gallons * f.paid;
    if (f.retail != null) { retailGal += f.gallons; retailCost += f.gallons * f.retail; }
    if (f.vsFleet != null) { vsGal += f.gallons; vsCost += f.gallons * f.vsFleet; }
  }
  return {
    count: fills.length,
    gallons,
    paid: gallons > 0 ? cost / gallons : 0,
    retail: retailGal > 0 ? retailCost / retailGal : null,
    vsFleet: vsGal > 0 ? vsCost / vsGal : null,
  };
}

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const cur = m.get(k);
    if (cur) cur.push(it); else m.set(k, [it]);
  }
  return m;
}

const money = (n: number) => `$${n.toFixed(2)}`;
const cents = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(Math.round(n * 100))}¢`;
const tone = (vs: number | null) =>
  vs == null || Math.abs(vs) < SAME_BAND ? COLORS.same : vs < 0 ? COLORS.cheaper : COLORS.dearer;
const shortDate = (d: string) => {
  const [, m, day] = d.split('-').map(Number);
  return `${m}/${day}`;
};

function buildFills(
  transactions: FuelTransaction[],
  reports: FuelReport[],
  assetLabelById: Map<number, string>,
): Fill[] {
  const reportAsset = new Map(reports.map(r => [r.id, r.assetId]));
  const fills: Fill[] = [];
  for (const t of transactions) {
    // DEF-only and in-store purchases have no diesel price to compare.
    if (!t.dieselGallons || !t.dieselDiscountPrice || !t.location) continue;
    const assetId = t.assetId ?? (t.fuelReportId ? reportAsset.get(t.fuelReportId) : undefined);
    const card = t.paymentLast4 ? `card ${t.paymentLast4}` : 'unknown card';
    fills.push({
      id: t.id,
      station: parseFuelStation(t.location),
      truckKey: assetId != null ? `a${assetId}` : `c${t.paymentLast4 ?? ''}`,
      truckLabel: assetId != null ? assetLabelById.get(assetId) ?? `Asset #${assetId}` : `No truck · ${card}`,
      date: t.transactionDate,
      gallons: Number(t.dieselGallons),
      paid: Number(t.dieselDiscountPrice),
      retail: t.dieselRetailPrice != null ? Number(t.dieselRetailPrice) : null,
      vsFleet: null,
    });
  }
  const days = fills.map(f => Date.parse(f.date) / DAY_MS);
  fills.forEach((f, i) => {
    let gal = 0, cost = 0;
    fills.forEach((o, j) => {
      if (i === j || Math.abs(days[i] - days[j]) > COMPARE_DAYS) return;
      gal += o.gallons;
      cost += o.gallons * o.paid;
    });
    if (gal > 0) f.vsFleet = f.paid - cost / gal;
  });
  return fills;
}

function readTownCache(): Record<string, LatLng> {
  if (typeof window === 'undefined') return {};
  try { return JSON.parse(window.localStorage.getItem(TOWN_CACHE_KEY) || '{}'); } catch { return {}; }
}

/** Popup built from DOM nodes: station and truck names come from receipts. */
function popupContent(station: FuelStation, fills: Fill[], approximate: boolean): HTMLElement {
  const root = document.createElement('div');
  root.style.cssText = 'font-size:12px;line-height:1.5;min-width:210px;max-width:270px;padding:2px 4px;color:#1f2937';
  const line = (text: string, css = '') => {
    const el = document.createElement('div');
    el.textContent = text;
    el.style.cssText = css;
    root.appendChild(el);
  };
  const s = summarize(fills);
  const latest = fills.reduce((a, b) => (b.date > a.date ? b : a));
  line(station.name, 'font-weight:700;font-size:13px');
  if (station.town) line(station.town, 'color:#6b7280');
  if (approximate) line('Town centre shown, exact spot not known', 'color:#b45309');
  line(`Paid ${money(s.paid)}/gal${s.retail != null ? ` · pump ${money(s.retail)}` : ''}`, 'font-weight:600;margin-top:6px');
  line(`Latest ${money(latest.paid)} on ${shortDate(latest.date)}`);
  if (s.vsFleet != null) line(`${cents(s.vsFleet)}/gal vs fleet, same days`, `color:${tone(s.vsFleet)};font-weight:600`);
  line(`${s.count} fill-up${s.count === 1 ? '' : 's'} · ${Math.round(s.gallons).toLocaleString('en-US')} gal`, 'color:#6b7280');
  const trucks = [...groupBy(fills, f => f.truckLabel)].sort((a, b) => b[1].length - a[1].length);
  const list = document.createElement('div');
  list.style.cssText = 'margin-top:6px;padding-top:6px;border-top:1px solid #e5e7eb;max-height:130px;overflow:auto';
  for (const [label, tf] of trucks) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;justify-content:space-between;gap:12px';
    const left = document.createElement('span');
    left.textContent = label;
    const right = document.createElement('span');
    right.textContent = `${tf.length} × ${money(summarize(tf).paid)}`;
    row.append(left, right);
    list.appendChild(row);
  }
  root.appendChild(list);
  return root;
}

export default function FuelStationMap({ transactions, reports, assetLabelById }: {
  transactions: FuelTransaction[];
  reports: FuelReport[];
  assetLabelById: Map<number, string>;
}) {
  const container = useRef<HTMLDivElement>(null);
  const infoRef = useRef<google.maps.InfoWindow | null>(null);
  const markersRef = useRef(new Map<string, { marker: google.maps.marker.AdvancedMarkerElement; open: () => void }>());
  const [map, setMap] = useState<google.maps.Map | null>(null);
  const [mapError, setMapError] = useState(false);
  const [pickedTruck, setPickedTruck] = useState<string | null>(null);
  const [towns, setTowns] = useState<Record<string, LatLng>>(readTownCache);
  const triedTowns = useRef(new Set<string>());

  const fills = useMemo(
    () => buildFills(transactions, reports, assetLabelById),
    [transactions, reports, assetLabelById],
  );
  const trucks = useMemo(
    () => [...groupBy(fills, f => f.truckKey)]
      .map(([key, tf]) => ({
        key, label: tf[0].truckLabel, stations: new Set(tf.map(f => f.station.key)).size, ...summarize(tf),
      }))
      .sort((a, b) => b.gallons - a.gallons),
    [fills],
  );
  // A truck picked in one period may have no fills in the next.
  const truck = trucks.find(t => t.key === pickedTruck) ?? null;
  const truckKey = truck?.key ?? null;

  const stations = useMemo(
    () => [...groupBy(truckKey ? fills.filter(f => f.truckKey === truckKey) : fills, f => f.station.key)]
      .map(([key, sf]) => ({
        key, fills: sf, ...summarize(sf),
        station: sf.find(f => f.station.town)?.station ?? sf[0].station,
      }))
      .sort((a, b) => b.fills.length - a.fills.length),
    [fills, truckKey],
  );

  const placed = useMemo(() => {
    const usedTowns = new Map<string, number>();
    return stations.flatMap(s => {
      const known = FUEL_STATION_COORDS[s.key];
      if (known) return [{ ...s, pos: { lat: known[0], lng: known[1] }, approximate: false }];
      const town = s.station.town;
      const at = town ? towns[town] : undefined;
      if (!town || !at) return [];
      // Several unlisted stations in one town: fan them out so all are clickable.
      const n = usedTowns.get(town) ?? 0;
      usedTowns.set(town, n + 1);
      return [{ ...s, pos: { lat: at.lat + n * 0.012, lng: at.lng + n * 0.012 }, approximate: true }];
    });
  }, [stations, towns]);
  const unplaced = stations.length - placed.length;

  // Town centres for stations we have no coordinates for.
  useEffect(() => {
    const need = [...new Set(fills
      .filter(f => !FUEL_STATION_COORDS[f.station.key] && f.station.town)
      .map(f => f.station.town as string))]
      .filter(t => !towns[t] && !triedTowns.current.has(t));
    if (!need.length) return;
    need.forEach(t => triedTowns.current.add(t));
    void (async () => {
      const found: Record<string, LatLng> = {};
      for (const address of need) {
        try {
          const res = await fetch('/api/geocode', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ address }),
          });
          const { result } = await res.json() as { result?: LatLng | null };
          if (result) found[address] = { lat: result.lat, lng: result.lng };
        } catch { /* listed as not on the map */ }
      }
      if (!Object.keys(found).length) return;
      setTowns(prev => {
        const next = { ...prev, ...found };
        try { window.localStorage.setItem(TOWN_CACHE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
        return next;
      });
    })();
  }, [fills, towns]);

  const hasFills = fills.length > 0;
  useEffect(() => {
    if (!hasFills) return;
    let cancelled = false;
    loadGoogleMaps().then(google => {
      if (cancelled || !container.current) return;
      infoRef.current = new google.maps.InfoWindow();
      setMap(new google.maps.Map(container.current, {
        center: { lat: 39.5, lng: -111 }, zoom: 6, mapId: MAP_ID,
        clickableIcons: false, streetViewControl: false, mapTypeControl: false, gestureHandling: 'cooperative',
      }));
    }).catch(() => { if (!cancelled) setMapError(true); });
    return () => { cancelled = true; setMap(null); };
  }, [hasFills]);

  useEffect(() => {
    if (!map) return;
    const markers = markersRef.current;
    const bounds = new google.maps.LatLngBounds();
    for (const s of placed) {
      const el = document.createElement('div');
      el.textContent = money(s.paid);
      el.style.cssText = `padding:3px 7px;border-radius:999px;background:${tone(s.vsFleet)};color:#fff;font-size:11.5px;font-weight:700;border:2px ${s.approximate ? 'dashed' : 'solid'} #fff;box-shadow:0 1px 4px rgba(0,0,0,.4);cursor:pointer;`;
      const marker = new google.maps.marker.AdvancedMarkerElement({
        map, position: s.pos, content: el, title: s.station.name, zIndex: s.fills.length,
      });
      const open = () => {
        infoRef.current?.setContent(popupContent(s.station, s.fills, s.approximate));
        infoRef.current?.open({ anchor: marker, map });
      };
      marker.addListener('click', open);
      markers.set(s.key, { marker, open });
      bounds.extend(s.pos);
    }
    if (placed.length === 1) { map.setCenter(placed[0].pos); map.setZoom(11); }
    else if (placed.length > 1) map.fitBounds(bounds, 48);
    return () => {
      infoRef.current?.close();
      markers.forEach(({ marker }) => { marker.map = null; });
      markers.clear();
    };
  }, [map, placed]);

  if (!hasFills) return null;

  const showStation = (key: string) => {
    const hit = placed.find(p => p.key === key);
    if (!hit || !map) return;
    map.panTo(hit.pos);
    if ((map.getZoom() ?? 0) < 11) map.setZoom(11);
    markersRef.current.get(key)?.open();
  };

  const rows = truck
    ? stations.map(s => ({
        key: s.key, label: s.station.name, sub: `${s.station.town ?? ''}${s.station.town ? ' · ' : ''}${s.fills.length} fill${s.fills.length === 1 ? '' : 's'}`,
        paid: s.paid, vsFleet: s.vsFleet, onClick: () => showStation(s.key),
      }))
    : trucks.map(t => ({
        key: t.key, label: t.label, sub: `${t.count} fill${t.count === 1 ? '' : 's'} · ${t.stations} station${t.stations === 1 ? '' : 's'}`,
        paid: t.paid, vsFleet: t.vsFleet, onClick: () => setPickedTruck(t.key),
      }));

  return (
    <div className="rounded-lg overflow-hidden" style={{ background: 'var(--gc-surface)', border: '1px solid var(--gc-border-light)' }}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-3">
        <div className="text-[11px] font-bold uppercase tracking-wider" style={{ color: 'var(--gc-text-3)' }}>
          Fuel stations
        </div>
        <div className="flex flex-wrap items-center gap-3 text-[11.5px]" style={{ color: 'var(--gc-text-2)' }}>
          <span>Diesel paid per gallon, vs the fleet on the same days:</span>
          {([['cheaper', '10¢+ cheaper'], ['same', 'About the same'], ['dearer', '10¢+ more']] as const).map(([k, label]) => (
            <span key={k} className="inline-flex items-center gap-1.5">
              <span style={{ width: 9, height: 9, borderRadius: 9, background: COLORS[k] }} />{label}
            </span>
          ))}
        </div>
      </div>
      <div className="flex flex-col lg:flex-row" style={{ borderTop: '1px solid var(--gc-border-light)' }}>
        <div className="relative w-full lg:w-auto lg:flex-1 min-w-0" style={{ height: 460 }}>
          <div ref={container} style={{ width: '100%', height: '100%' }} />
          {mapError && (
            <div className="absolute inset-0 flex items-center justify-center text-[12.5px]" style={{ color: 'var(--gc-text-3)', background: 'var(--gc-bg)' }}>
              The map couldn&apos;t load. The list still works.
            </div>
          )}
        </div>
        <div className="w-full lg:w-[330px] shrink-0 flex flex-col lg:h-[460px] max-h-[460px]" style={{ borderLeft: '1px solid var(--gc-border-light)' }}>
          <div className="flex items-center justify-between gap-2 px-3 py-2 text-[12px]" style={{ borderBottom: '1px solid var(--gc-border-light)', color: 'var(--gc-text-2)' }}>
            <strong className="truncate" style={{ color: 'var(--gc-text-1)' }}>{truck ? truck.label : 'All trucks'}</strong>
            {truck
              ? <button type="button" onClick={() => setPickedTruck(null)} className="font-semibold shrink-0" style={{ color: 'var(--gc-blue)', cursor: 'pointer' }}>Show all trucks</button>
              : <span className="shrink-0">Pick a truck to see its stations</span>}
          </div>
          <div className="flex-1 overflow-y-auto">
            {rows.map(r => (
              <button key={r.key} type="button" onClick={r.onClick}
                className="w-full flex items-center justify-between gap-3 px-3 py-2 text-left"
                style={{ borderBottom: '1px solid var(--gc-border-light)', cursor: 'pointer' }}>
                <span className="min-w-0">
                  <span className="block truncate text-[12.5px] font-medium" style={{ color: 'var(--gc-text-1)' }}>{r.label}</span>
                  <span className="block truncate text-[11px]" style={{ color: 'var(--gc-text-3)' }}>{r.sub}</span>
                </span>
                <span className="shrink-0 text-right tabular-nums">
                  <span className="block text-[12.5px] font-semibold" style={{ color: 'var(--gc-text-1)' }}>{money(r.paid)}</span>
                  <span className="block text-[11px] font-semibold" style={{ color: tone(r.vsFleet) }}>{r.vsFleet != null ? cents(r.vsFleet) : '—'}</span>
                </span>
              </button>
            ))}
          </div>
          {unplaced > 0 && (
            <div className="px-3 py-2 text-[11px]" style={{ color: 'var(--gc-text-3)', borderTop: '1px solid var(--gc-border-light)' }}>
              {unplaced} station{unplaced === 1 ? '' : 's'} not on the map (location unknown)
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
