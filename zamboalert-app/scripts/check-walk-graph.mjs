// Real-data sanity check for assets/walk-graph.bin: routes point pairs in
// central Zamboanga City with the offline engine and compares each distance
// with the public OSRM foot router (routing.openstreetmap.de, needs internet).
//
//   node scripts/check-walk-graph.mjs [--graph FILE] [--offline]
//
// Both routers get the same start/end: our snapped points on the street.
// Differences of a few percent are normal (our cost model avoids steps, tracks
// and main roads a little; OSRM minimises its own time model; OSM data versions
// differ). Above 10% it also routes each engine along the other's path, to
// tell a cost-model choice from a missing street. Node built-ins only.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { decodeWalkGraph, haversineM } from '../src/rescuer/services/walkGraph.ts';

const USER_AGENT = 'zamboalert-graph-builder';

// [lat, lng]; approximate landmarks, snapped to the nearest street first.
const PLACES = {
  cityHall: [6.9067, 122.0759],
  fortPilar: [6.9013, 122.0812],
  wmsu: [6.9128, 122.0629],
  tetuan: [6.9235, 122.082],
  canelar: [6.915, 122.072],
  staMaria: [6.93, 122.07],
  guiwan: [6.92, 122.095],
  tumaga: [6.94, 122.08],
  center: [6.9214, 122.079],
};

const PAIRS = [
  ['cityHall', 'fortPilar'],
  ['cityHall', 'wmsu'],
  ['fortPilar', 'tetuan'],
  ['canelar', 'staMaria'],
  ['wmsu', 'guiwan'],
  ['cityHall', 'tumaga'],
  ['center', 'wmsu'],
];

const args = process.argv.slice(2);
const graphFile = args.includes('--graph')
  ? args[args.indexOf('--graph') + 1]
  : fileURLToPath(new URL('../assets/walk-graph.bin', import.meta.url));
const offline = args.includes('--offline');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** OSRM foot route through `points` ({lat, lng}[]); null when it gives none. */
async function osrmFoot(points, withGeometry = false) {
  const path = points.map((p) => `${p.lng},${p.lat}`).join(';');
  const url = `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${path}?overview=${withGeometry ? 'full&geometries=geojson' : 'false'}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
      if (response.status === 429 || response.status >= 500) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (body.code !== 'Ok' || !body.routes?.length) return null;
      return body.routes[0];
    } catch (error) {
      if (attempt === 3) {
        console.error(`  OSRM failed: ${error.message}`);
        return null;
      }
      await sleep(5000 * (attempt + 1));
    }
  }
  return null;
}

/** At most `max` points of a polyline, ends included. */
function sample(points, max) {
  if (points.length <= max) return points;
  const out = [];
  for (let i = 0; i < max; i++) out.push(points[Math.round((i * (points.length - 1)) / (max - 1))]);
  return out;
}

/**
 * For a large difference: is our path walkable in OSRM's data (OSRM routed
 * through our vertices), and is OSRM's path in our graph (our engine routed
 * leg by leg through OSRM's vertices)? Similar lengths mean both routers have
 * both paths and only their cost models picked differently.
 */
async function explain(route, a, b) {
  const ours = sample(route.coords.map(([lat, lng]) => ({ lat, lng })), 25);
  const viaOurs = await osrmFoot(ours);
  await sleep(1500);
  const theirs = await osrmFoot([a, b], true);
  let oursViaTheirs = null;
  if (theirs) {
    const pts = sample(theirs.geometry.coordinates.map(([lng, lat]) => ({ lat, lng })), 25);
    oursViaTheirs = 0;
    for (let i = 1; i < pts.length && oursViaTheirs !== null; i++) {
      const leg = graph.route(pts[i - 1], pts[i]);
      oursViaTheirs = leg ? oursViaTheirs + leg.distanceM : null;
    }
  }
  const km = (m) => (m === null || m === undefined ? 'none' : `${(m / 1000).toFixed(2)} km`);
  console.log(`    OSRM along our path: ${km(viaOurs?.distance)}; our engine along the OSRM path: ${km(oursViaTheirs)}`);
}

const bytes = readFileSync(graphFile);
let started = performance.now();
const graph = decodeWalkGraph(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
const decodeMs = performance.now() - started;
console.log(
  `${graphFile}: ${bytes.length} bytes, ${graph.nodeCount} nodes, ${graph.edgeCount} edges, ${graph.componentCount} components; decode ${decodeMs.toFixed(0)} ms`,
);
console.log('');
console.log('pair                     straight   ours     OSRM foot  diff     route ms (first / median of 5)  snap m');

const rows = [];
for (const [fromName, toName] of PAIRS) {
  const [fLat, fLng] = PLACES[fromName];
  const [tLat, tLng] = PLACES[toName];
  const a = graph.snap({ lat: fLat, lng: fLng });
  const b = graph.snap({ lat: tLat, lng: tLng });
  const label = `${fromName} -> ${toName}`.padEnd(24);
  if (!a || !b) {
    console.log(`${label} no street within 200 m`);
    continue;
  }
  const times = [];
  let route = null;
  for (let i = 0; i < 5; i++) {
    started = performance.now();
    route = graph.route(a, b);
    times.push(performance.now() - started);
  }
  const median = times.slice().sort((x, y) => x - y)[2];
  const theirs = offline ? null : ((await osrmFoot([a, b]))?.distance ?? null);
  const straight = haversineM(a.lat, a.lng, b.lat, b.lng);
  const ours = route ? route.distanceM : null;
  const diff = ours !== null && theirs ? ((ours - theirs) / theirs) * 100 : null;
  rows.push({ fromName, toName, straight, ours, theirs, diff, first: times[0], median });
  console.log(
    `${label} ${(straight / 1000).toFixed(2).padStart(6)} km ${ours === null ? '  none ' : `${(ours / 1000).toFixed(2).padStart(5)} km`} ` +
      `${theirs ? `${(theirs / 1000).toFixed(2).padStart(6)} km` : '     -   '}  ${diff === null ? '   -   ' : `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}%`.padStart(7)}  ` +
      `${times[0].toFixed(1).padStart(7)} / ${median.toFixed(1).padStart(6)}                  ${a.distanceM.toFixed(0)}, ${b.distanceM.toFixed(0)}`,
  );
  if (!offline) await sleep(1500);
  if (diff !== null && Math.abs(diff) > 10) {
    await explain(route, a, b);
    await sleep(1500);
  }
}
const worst = rows.filter((r) => r.diff !== null).reduce((m, r) => Math.max(m, Math.abs(r.diff)), 0);
console.log('');
console.log(`Largest difference: ${worst.toFixed(1)}%`);
