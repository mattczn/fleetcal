/** Replays the /v1/asset-map derivation against prod and prints today's
 *  rows. Verifies the assembly end-to-end without a deployed API. */
import { readFileSync } from "node:fs";
import {
  bindTrailersToLoads, activeBinding, custodyFor, cargoFor, reconcile,
  bindingAgeFraction, airMilesBetween,
  type AssetMapLeg, type AssetMapLoad, type TrailerBinding,
} from "@fleetcal/types";

const env = readFileSync("apps/web/.env.local", "utf8");
const pick = (k: string) => env.split("\n").find(l => l.startsWith(k + "="))!.slice(k.length + 1).trim();
const U = pick("NEXT_PUBLIC_SUPABASE_URL"), K = pick("SUPABASE_SERVICE_ROLE_KEY");
const ORG = "org_3Ck09w6LuEjiX4WgxJEPyiyjuXN";
const H = { apikey: K, Authorization: `Bearer ${K}` };
const all = async <T,>(t: string, sel: string, extra = ""): Promise<T[]> => {
  const out: T[] = [];
  for (let o = 0; ; o += 1000) {
    const r = await fetch(`${U}/rest/v1/${t}?select=${sel}&org_id=eq.${ORG}${extra}&offset=${o}&limit=1000`, { headers: H });
    const b = await r.json() as T[]; out.push(...b); if (b.length < 1000) break;
  }
  return out;
};
const MT = 7;
const toLocal = (iso: string | null) => iso ? new Date(new Date(iso).getTime() - MT * 36e5).toISOString().slice(0, 16) : null;
const m = (a: [number, number], b: [number, number]) => airMilesBetween({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] }) * 1609.344;

(async () => {
  const now = toLocal(new Date().toISOString())!;
  const legs = await all<any>("events", "id,load_id,leg_index,trailer_id,asset_id,start,end,status,title", "&deleted_at=is.null&event_kind=eq.revenue&start=gte.2026-10-01");
  const loadRows = await all<any>("loads", "id,load_num,broker,billing_status");
  const pods = await all<any>("load_documents", "load_id,uploaded_at", "&kind=eq.pod");
  const trailers = await all<any>("trailers", "id,name,trailer_number,manual_asset_id,active_to");
  const assets = await all<any>("assets", "id,name,hidden,active_to");
  const yards = await all<any>("saved_locations", "name,lat,lng");
  const tS = await all<any>("trailer_location_samples", "trailer_id,lat,lon,address,located_at", "&located_at=gte." + new Date(Date.now() - 7 * 864e5).toISOString());
  const vS = await all<any>("vehicle_location_samples", "asset_id,lat,lon,located_at", "&located_at=gte." + new Date(Date.now() - 7 * 864e5).toISOString());
  const stops = await all<any>("stops", "event_id,sequence,type,facility_name,city,state", "&type=eq.relay");

  const real = new Set(assets.filter(a => !/unassigned|swap/i.test(a.name)).map(a => a.id));
  const aName = new Map(assets.map(a => [a.id, a.name]));
  const podAt = new Map<string, string>();
  for (const d of pods) { const t = toLocal(d.uploaded_at)!; const c = podAt.get(d.load_id); if (!c || t < c) podAt.set(d.load_id, t); }
  const loads = new Map<string, AssetMapLoad>(loadRows.map(l => [l.id, { id: l.id, loadNum: l.load_num, broker: l.broker, billingStatus: l.billing_status, podAt: podAt.get(l.id) ?? null }]));
  const mapped: AssetMapLeg[] = legs.filter(l => l.asset_id == null || real.has(l.asset_id))
    .map(l => ({ id: l.id, loadId: l.load_id, legIndex: l.leg_index ?? 0, trailerId: l.trailer_id, assetId: l.asset_id, start: l.start, end: l.end, status: l.status }));
  const bindings = bindTrailersToLoads(mapped, loads);
  const byT = new Map<number, TrailerBinding[]>();
  for (const b of bindings) { const a = byT.get(b.trailerId) ?? []; a.push(b); byT.set(b.trailerId, a); }
  const lastT = new Map<number, any>(); for (const s of tS.sort((a, b) => b.located_at.localeCompare(a.located_at))) if (!lastT.has(s.trailer_id)) lastT.set(s.trailer_id, s);
  const lastV = new Map<number, any>(); for (const s of vS.sort((a, b) => b.located_at.localeCompare(a.located_at))) if (!lastV.has(s.asset_id)) lastV.set(s.asset_id, s);
  const yp = yards.filter(y => y.lat != null).map(y => ({ n: y.name, p: [y.lat, y.lng] as [number, number] }));
  const yardOf = (p: [number, number]) => { let b: any = null; for (const y of yp) { const d = m(p, y.p); if (d <= 400 && (!b || d < b.d)) b = { n: y.n, d }; } return b?.n ?? null; };
  const relayName = new Map<string, string>();
  for (const s of stops.sort((a, b) => a.sequence - b.sequence)) relayName.set(s.event_id, s.facility_name || [s.city, s.state].filter(Boolean).join(", "));

  console.log(`═══ ASSET MAP  ${now} MT ═══\n`);
  const rows = trailers.filter(t => !t.active_to).map(t => {
    const b = activeBinding(byT.get(t.id) ?? [], now);
    const cu = b ? custodyFor(b, now) : null;
    const cargo = cargoFor(b, now, cu ?? undefined);
    const fix = lastT.get(t.id);
    const p: [number, number] | null = fix ? [fix.lat, fix.lon] : null;
    const age = fix ? (Date.now() - Date.parse(fix.located_at)) / 36e5 : null;
    const yard = p ? yardOf(p) : null;
    let mte: number | null = null;
    if (p && cu?.truckId != null) { const v = lastV.get(cu.truckId); if (v) mte = m(p, [v.lat, v.lon]); }
    let nid: number | null = null, n1: number | null = null, n2: number | null = null;
    if (p) { const ds: [number, number][] = []; for (const [aid, v] of lastV) if (real.has(aid)) ds.push([m(p, [v.lat, v.lon]), aid]); ds.sort((x, y) => x[0] - y[0]); if (ds[0]) { n1 = ds[0][0]; nid = ds[0][1]; } if (ds[1]) n2 = ds[1][0]; }
    const r = reconcile(t.manual_asset_id ?? null, cu?.truckId ?? null, { metresToExpected: mte, fixAgeHours: age, nearestTruckId: nid, nearestMetres: n1, secondNearestMetres: n2, inYard: yard != null }, b ? bindingAgeFraction(b, now) : undefined);
    return { t, b, cu, cargo, r, yard, age, addr: fix?.address ?? null };
  });
  const byCargo = (k: string) => rows.filter(r => r.cargo === k);
  for (const k of ["loaded_overdue", "loaded_staged", "loaded_rolling"]) {
    const rs = byCargo(k);
    if (!rs.length) continue;
    console.log(`▸ ${k.toUpperCase()}  (${rs.length})`);
    for (const r of rs) {
      const where = r.cu?.staged ? (relayName.get(r.cu.legId!) ?? "?") : (r.yard ?? r.addr ?? "?");
      console.log(`   ${(r.t.trailer_number ?? r.t.name).padEnd(10)} load ${String(r.b?.loadNum ?? "?").padEnd(11)} ${String(r.b?.broker ?? "").slice(0, 16).padEnd(17)} ${r.r.confidence.padEnd(10)} truck ${String(r.r.truckId != null ? aName.get(r.r.truckId) : "—").padEnd(11)} @ ${where}`);
    }
    console.log();
  }
  const empty = byCargo("empty");
  console.log(`▸ EMPTY  (${empty.length})`);
  const g = new Map<string, string[]>();
  for (const r of empty) { const k = r.yard ?? r.addr ?? "no fix"; (g.get(k) ?? g.set(k, []).get(k)!).push(r.t.trailer_number ?? r.t.name); }
  for (const [k, v] of [...g].sort((a, b) => b[1].length - a[1].length)) console.log(`   ${k.slice(0, 30).padEnd(31)} ${String(v.length).padStart(2)}  ${v.join(", ").slice(0, 60)}`);
  // Unrecorded-freight queue: staged loads with no bound trailer.
  const byLoad = new Map<string, any[]>();
  for (const l of legs) { if (!l.load_id) continue; const a = byLoad.get(l.load_id) ?? []; a.push(l); byLoad.set(l.load_id, a); }
  const bound = new Set(rows.filter(r => r.b).map(r => r.b!.loadId));
  const q: any[] = [];
  for (const [lid, ls] of byLoad) {
    if (bound.has(lid)) continue;
    if (ls.length < 2) continue;
    ls.sort((a, b) => ((a.leg_index ?? 0) - (b.leg_index ?? 0)) || a.start.localeCompare(b.start));
    if (ls.some(l => l.status === "cancelled" || l.status === "tonu")) continue;
    const done = ls.filter(l => l.end < now), todo = ls.filter(l => l.start > now);
    if (ls.some(l => l.start <= now && now <= l.end) || !done.length || !todo.length) continue;
    if (loads.get(lid)?.podAt) continue;
    const last = done[done.length - 1];
    q.push({ lid, last, next: todo[0], load: loads.get(lid), overdue: now > ls[ls.length - 1].end });
  }
  q.sort((a, b) => a.last.end.localeCompare(b.last.end));
  console.log(`\n▸ FREIGHT STAGED, TRAILER UNRECORDED  (${q.length})`);
  for (const x of q) {
    const h = (Date.parse(now + "Z") - Date.parse(x.last.end + "Z")) / 36e5;
    console.log(`   ${h.toFixed(0).padStart(4)}h  load ${String(x.load?.loadNum ?? "?").padEnd(11)} ${String(x.last.title ?? "").slice(0, 32).padEnd(33)} @ ${(relayName.get(x.last.id) ?? "?").slice(0, 22).padEnd(23)} ${x.overdue ? "OVERDUE" : ""}`);
    console.log(`          dropped ${String(aName.get(x.last.asset_id) ?? "?").padEnd(11)} ${x.last.end.slice(5)}   next ${String(aName.get(x.next.asset_id) ?? "?").padEnd(11)} ${x.next.start.slice(5)}`);
  }
  const conf = rows.reduce<Record<string, number>>((mm, r) => (mm[r.r.confidence] = (mm[r.r.confidence] ?? 0) + 1, mm), {});
  console.log(`\nconfidence: ${JSON.stringify(conf)}`);
})();
