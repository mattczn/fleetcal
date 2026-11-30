/**
 * Replays the asset-map derivation over real history and scores it
 * against GPS. Run: npx tsx apps/api/scripts/asset-map-backtest.ts
 *
 * The question it answers: does binding-at-load-level with
 * supersession and POD closure actually beat the naive "last load that
 * named the trailer also named a tractor", which measured wrong for 13
 * of 14 linked trailers on 2026-11-25?
 */
import { readFileSync } from "node:fs";
import {
  bindTrailersToLoads, activeBinding, custodyFor, cargoFor, reconcile,
  type AssetMapLeg, type AssetMapLoad, type CargoState,
} from "@fleetcal/types";

const env = readFileSync("apps/web/.env.local", "utf8");
const pick = (k: string) => env.split("\n").find(l => l.startsWith(k + "="))!.slice(k.length + 1).trim();
const URL_ = pick("NEXT_PUBLIC_SUPABASE_URL");
const KEY = pick("SUPABASE_SERVICE_ROLE_KEY");
const ORG = "org_3Ck09w6LuEjiX4WgxJEPyiyjuXN";
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };

async function all<T>(table: string, select: string, extra = ""): Promise<T[]> {
  const out: T[] = [];
  for (let off = 0; ; off += 1000) {
    const r = await fetch(`${URL_}/rest/v1/${table}?select=${select}&org_id=eq.${ORG}${extra}&offset=${off}&limit=1000`, { headers: H });
    const b = (await r.json()) as T[];
    out.push(...b);
    if (b.length < 1000) break;
  }
  return out;
}

const MT_OFFSET_H = 7; // America/Denver, close enough for naive comparison
const toLocal = (iso: string | null): string | null => {
  if (!iso) return null;
  const d = new Date(new Date(iso).getTime() - MT_OFFSET_H * 3600_000);
  return d.toISOString().slice(0, 16);
};
const metres = (a: [number, number], b: [number, number]) => {
  const R = 6371000, rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};

(async () => {
  const legs = await all<any>("events", "id,load_id,leg_index,trailer_id,asset_id,start,end,status", "&deleted_at=is.null&event_kind=eq.revenue&start=gte.2026-09-01");
  const loadRows = await all<any>("loads", "id,load_num,broker,billing_status");
  const docs = await all<any>("load_documents", "load_id,kind,uploaded_at", "&kind=eq.pod");
  const tSamples = await all<any>("trailer_location_samples", "trailer_id,lat,lon,located_at", "&located_at=gte.2026-11-15");
  const vSamples = await all<any>("vehicle_location_samples", "asset_id,lat,lon,located_at", "&located_at=gte.2026-11-15");
  const assets = await all<any>("assets", "id,name,hidden,active_to");

  const realTruck = new Set(assets.filter(a => !/unassigned|swap/i.test(a.name)).map(a => a.id));
  const podBy = new Map<string, string>();
  for (const d of docs) {
    const t = toLocal(d.uploaded_at)!;
    const cur = podBy.get(d.load_id);
    if (!cur || t < cur) podBy.set(d.load_id, t);
  }
  const loads = new Map<string, AssetMapLoad>(loadRows.map(l => [l.id, {
    id: l.id, loadNum: l.load_num, broker: l.broker,
    billingStatus: l.billing_status, podAt: podBy.get(l.id) ?? null,
  }]));

  const mapped: AssetMapLeg[] = legs
    .filter(l => l.asset_id == null || realTruck.has(l.asset_id))
    .map(l => ({ id: l.id, loadId: l.load_id, legIndex: l.leg_index ?? 0, trailerId: l.trailer_id, assetId: l.asset_id, start: l.start, end: l.end, status: l.status }));

  const bindings = bindTrailersToLoads(mapped, loads);
  const byTrailer = new Map<number, typeof bindings>();
  for (const b of bindings) {
    const a = byTrailer.get(b.trailerId) ?? []; a.push(b); byTrailer.set(b.trailerId, a);
  }
  console.log(`bindings: ${bindings.length}   trailers: ${byTrailer.size}`);
  console.log(`  closed by POD ${bindings.filter(b => b.closedBy === "pod").length}` +
    `  billed ${bindings.filter(b => b.closedBy === "billed").length}` +
    `  superseded ${bindings.filter(b => b.closedBy === "superseded").length}` +
    `  still open ${bindings.filter(b => b.closedBy === null).length}`);
  console.log(`  single-leg (local quick-turn) ${bindings.filter(b => b.singleLeg).length}`);

  // index GPS
  const tByT = new Map<number, Array<[number, number, number]>>();
  for (const s of tSamples) {
    const a = tByT.get(s.trailer_id) ?? []; a.push([new Date(s.located_at).getTime(), s.lat, s.lon]); tByT.set(s.trailer_id, a);
  }
  const vByA = new Map<number, Array<[number, number, number]>>();
  for (const s of vSamples) {
    const a = vByA.get(s.asset_id) ?? []; a.push([new Date(s.located_at).getTime(), s.lat, s.lon]); vByA.set(s.asset_id, a);
  }
  for (const a of tByT.values()) a.sort((x, y) => x[0] - y[0]);
  for (const a of vByA.values()) a.sort((x, y) => x[0] - y[0]);
  const near = (arr: Array<[number, number, number]> | undefined, t: number, maxMs: number) => {
    if (!arr?.length) return null;
    let best: [number, number, number] | null = null, bd = Infinity;
    for (const s of arr) { const d = Math.abs(s[0] - t); if (d < bd) { bd = d; best = s; } }
    return bd <= maxMs && best ? best : null;
  };

  // Walk hourly over the GPS window and score custody against GPS.
  const cargo: Record<CargoState, number> = { empty: 0, loaded_rolling: 0, loaded_staged: 0, loaded_overdue: 0, unknown: 0 };
  let agree = 0, disagree = 0, unverifiable = 0;
  const dists: number[] = [];
  const split: Record<string, { a: number; d: number }> = {
    relay: { a: 0, d: 0 }, single: { a: 0, d: 0 },
  };
  const worst: Array<[number, string, string]> = [];
  // Where in the binding's life does disagreement happen? If it
  // clusters near the scheduled end, the binding is being held open
  // too long and the fix is to close it sooner, not to distrust the
  // report. If it is flat, the report itself was wrong.
  const phase: { agree: number[]; contested: number[] } = { agree: [], contested: [] };
  const t0 = new Date("2026-11-15T00:00:00Z").getTime();
  const t1 = new Date("2026-11-30T00:00:00Z").getTime();
  for (let t = t0; t < t1; t += 3600_000) {
    const nowLocal = new Date(t - MT_OFFSET_H * 3600_000).toISOString().slice(0, 16);
    for (const [trailerId, bs] of byTrailer) {
      const b = activeBinding(bs, nowLocal);
      const cu = b ? custodyFor(b, nowLocal) : null;
      cargo[cargoFor(b, nowLocal, cu ?? undefined)]++;
      if (!b || !cu || cu.truckId == null) continue;
      // Pair the two fixes with EACH OTHER, not with the hour mark.
      // A 2h tolerance on each side allows a 4h spread, over which a
      // truck legitimately covers 300 km — that manufactures
      // disagreement out of nothing.
      const ts = near(tByT.get(trailerId), t, 2 * 3600_000);
      if (!ts) { unverifiable++; continue; }
      const vs = near(vByA.get(cu.truckId), ts[0], 30 * 60_000);
      if (!vs) { unverifiable++; continue; }
      const d = metres([ts[1], ts[2]], [vs[1], vs[2]]);
      dists.push(d);
      const span = new Date(b.scheduledEnd + "Z").getTime() - new Date(b.start + "Z").getTime();
      const pos = span > 0 ? (new Date(nowLocal + "Z").getTime() - new Date(b.start + "Z").getTime()) / span : 0;
      const k = b.singleLeg ? "single" : "relay";
      if (d <= 150) { agree++; split[k].a++; phase.agree.push(pos); }
      else if (d > 2000) { disagree++; split[k].d++; phase.contested.push(pos); worst.push([d, k, `${b.loadNum ?? b.loadId.slice(0,8)} trailer ${trailerId}`]); }
    }
  }
  console.log(`\ncargo state over 15 days, hourly, all bound trailers:`);
  for (const k of Object.keys(cargo) as CargoState[]) console.log(`   ${k.padEnd(16)}${cargo[k]}`);
  const checked = agree + disagree;
  console.log(`\ncustody vs GPS (both fixes within 2h of the hour):`);
  console.log(`   verified  (<=150m)   ${agree}`);
  console.log(`   contested (>2km)     ${disagree}`);
  console.log(`   ambiguous 150m-2km   ${dists.length - checked}`);
  console.log(`   unverifiable (no fix) ${unverifiable}`);
  if (checked) console.log(`   => of decidable observations, ${(100 * agree / checked).toFixed(0)}% agree`);
  dists.sort((a, b) => a - b);
  if (dists.length) {
    const q = (p: number) => dists[Math.min(dists.length - 1, Math.floor(dists.length * p))];
    console.log(`   distance p25 ${q(.25).toFixed(0)}m  median ${q(.5).toFixed(0)}m  p75 ${q(.75).toFixed(0)}m`);
  }
  console.log(`\nagreement split by binding kind:`);
  for (const k of ["relay", "single"]) {
    const { a, d } = split[k];
    const n = a + d;
    console.log(`   ${k.padEnd(8)} ${a} agree / ${d} contested` + (n ? `   => ${(100 * a / n).toFixed(0)}% agree  (n=${n})` : ""));
  }
  const bucket = (xs: number[]) => {
    const b = [0, 0, 0, 0, 0];
    for (const x of xs) b[Math.max(0, Math.min(4, Math.floor(x * 5)))]++;
    return b;
  };
  console.log(`\nwhen in the binding's life (0 = pickup, 1 = scheduled delivery):`);
  console.log(`   quintile          0-20  20-40  40-60  60-80  80-100`);
  console.log(`   agree           ${bucket(phase.agree).map(n => String(n).padStart(6)).join("")}`);
  console.log(`   contested       ${bucket(phase.contested).map(n => String(n).padStart(6)).join("")}`);
  const over = phase.contested.filter(x => x > 1).length;
  console.log(`   contested observations PAST the scheduled delivery: ${over} / ${phase.contested.length}`);
  const overA = phase.agree.filter(x => x > 1).length;
  console.log(`   agreeing  observations PAST the scheduled delivery: ${overA} / ${phase.agree.length}`);
  const seen = new Set<string>();
  console.log(`\n   worst contested (distinct loads):`);
  for (const [d, k, label] of worst.sort((x, y) => y[0] - x[0])) {
    if (seen.has(label)) continue; seen.add(label);
    console.log(`      ${(d/1000).toFixed(0).padStart(5)} km  ${k.padEnd(7)} ${label}`);
    if (seen.size >= 8) break;
  }
})();
