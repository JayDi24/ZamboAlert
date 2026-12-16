import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  WALK_GRAPH_MAX_TRIES,
  createOfflineRouter,
  decodeBase64Sliced,
  getWalkGraphSync,
  offlineRoute,
  preloadWalkGraph,
} from '../src/rescuer/services/offlineRouter.ts';
import { WALK_GRAPH_BASE64, WALK_GRAPH_BYTE_LENGTH } from '../src/rescuer/services/walkGraphData.ts';
import { decodeWalkGraph, encodeWalkGraph } from '../src/rescuer/services/walkGraph.ts';
import {
  LAST_LEG_MIN_M,
  WALKING_SPEED_MPS,
  buildRouteLine,
  distanceM,
} from '../src/rescuer/services/navigation.ts';

// Synthetic streets near Zamboanga City, in metres north/east of an origin.
const LAT0 = 6.9;
const LNG0 = 122.0;
const M_PER_DEG = (Math.PI * 6_371_008.8) / 180;
const round6 = (x) => Math.round(x * 1e6) / 1e6;
const at = (northM, eastM) => [
  round6(LAT0 + northM / M_PER_DEG),
  round6(LNG0 + eastM / (M_PER_DEG * Math.cos((LAT0 * Math.PI) / 180))),
];
const ll = ([lat, lng]) => ({ lat, lng });
const near = (actual, expected, tolerance, label = '') =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label} ${actual} not within ${tolerance} of ${expected}`);

// An L of two streets: west-east along north = 0, then north along east = 200.
const L_STREETS = {
  nodes: [at(0, 0), at(0, 200), at(200, 200)],
  edges: [
    { from: 0, to: 1 },
    { from: 1, to: 2 },
  ],
};
const lGraph = () => decodeWalkGraph(encodeWalkGraph(L_STREETS));

const RESCUER = ll(at(-20, 50)); // 20 m south of the first street
const TARGET = ll(at(180, 220)); // 20 m east of the second street

test('offline route: snapped start and end on the streets, walking ETA', async () => {
  const router = createOfflineRouter(async () => lGraph(), () => {});
  assert.equal(router.route(RESCUER, TARGET), null, 'no route before preload');
  await router.preload();
  assert.ok(router.getGraph());
  const route = router.route(RESCUER, TARGET);
  assert.ok(route);
  near(distanceM(ll(route.coords[0]), ll(at(0, 50))), 0, 0.5, 'start snapped');
  near(distanceM(ll(route.coords[route.coords.length - 1]), ll(at(180, 200))), 0, 0.5, 'end snapped');
  near(route.distanceM, 150 + 180, 1, 'along the L');
  near(route.durationS, route.distanceM / WALKING_SPEED_MPS, 1e-9, 'walking pace');
  assert.ok(!('cost' in route), 'shaped like ParsedRoute');
});

test('offline route + buildRouteLine: dot -> route -> pin', async () => {
  const router = createOfflineRouter(async () => lGraph(), () => {});
  await router.preload();
  const route = router.route(RESCUER, TARGET);
  const line = buildRouteLine(RESCUER, route.coords, TARGET);
  // Starts exactly at the rescuer's dot.
  assert.deepEqual(line[0], [RESCUER.lat, RESCUER.lng]);
  // Then the closest spot on the route (the snapped start, 20 m north).
  near(distanceM(ll(line[1]), ll(at(0, 50))), 0, 0.5, 'joins the route');
  // Through the corner.
  assert.ok(line.some((p) => distanceM(ll(p), ll(at(0, 200))) < 0.5), 'passes the corner');
  // The route's end, then the last leg to the pin (20 m > LAST_LEG_MIN_M).
  near(distanceM(ll(line[line.length - 2]), ll(at(180, 200))), 0, 0.5, 'road end');
  assert.ok(distanceM(ll(at(180, 200)), TARGET) > LAST_LEG_MIN_M);
  assert.deepEqual(line[line.length - 1], [TARGET.lat, TARGET.lng]);
});

test('offline route: halfway along, the line drops the part already walked', async () => {
  const router = createOfflineRouter(async () => lGraph(), () => {});
  await router.preload();
  const route = router.route(RESCUER, TARGET);
  const walking = ll(at(5, 200)); // just past the corner, heading north
  const line = buildRouteLine(walking, route.coords, TARGET);
  assert.deepEqual(line[0], [walking.lat, walking.lng]);
  assert.ok(!line.some((p) => distanceM(ll(p), ll(at(0, 50))) < 1), 'start of the route is gone');
  assert.deepEqual(line[line.length - 1], [TARGET.lat, TARGET.lng]);
});

test('offline route: null when a point is farther than 200 m from every street', async () => {
  const router = createOfflineRouter(async () => lGraph(), () => {});
  await router.preload();
  assert.equal(router.route(RESCUER, ll(at(600, 600))), null);
  assert.equal(router.route({ lat: Number.NaN, lng: 1 }, TARGET), null);
  assert.equal(router.route(null, TARGET), null);
});

test('offline route: an engine error gives null, never a throw', async () => {
  const broken = { route: () => { throw new Error('boom'); } };
  const router = createOfflineRouter(async () => broken, () => {});
  await router.preload();
  assert.equal(router.route(RESCUER, TARGET), null);
  const weird = { route: () => ({ coords: [[1, 2]], distanceM: 5, durationS: 1, cost: 5 }) };
  const router2 = createOfflineRouter(async () => weird, () => {});
  await router2.preload();
  assert.equal(router2.route(RESCUER, TARGET), null, 'fewer than 2 points');
});

test('preload: loads once, shares the load in progress', async () => {
  let loads = 0;
  const router = createOfflineRouter(async () => {
    loads += 1;
    await new Promise((r) => setTimeout(r, 5));
    return lGraph();
  }, () => {});
  const [a, b] = [router.preload(), router.preload()];
  assert.equal(a, b);
  await a;
  await router.preload();
  assert.equal(loads, 1);
  assert.ok(router.getGraph());
});

test('preload: never rejects, logs the first failure only, gives up after 2 tries', async () => {
  let loads = 0;
  const logs = [];
  const router = createOfflineRouter(async () => {
    loads += 1;
    throw new Error('bad file');
  }, (m) => logs.push(m));
  for (let i = 0; i < 5; i++) await router.preload();
  assert.equal(WALK_GRAPH_MAX_TRIES, 2);
  assert.equal(loads, 2);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /bad file/);
  assert.equal(router.getGraph(), null);
  assert.equal(router.route(RESCUER, TARGET), null);
});

test('preload: a failure then a success loads the graph; a throwing logger is harmless', async () => {
  let loads = 0;
  const router = createOfflineRouter(async () => {
    loads += 1;
    if (loads === 1) throw new Error('first');
    return lGraph();
  }, () => {
    throw new Error('logger');
  });
  await router.preload();
  assert.equal(router.getGraph(), null);
  await router.preload();
  assert.ok(router.getGraph());
});

test('sliced base64 decode gives the same bytes for any slice size', async () => {
  // 334 groups; few slices (each pause is a timer tick, ~15 ms on Windows).
  const buf = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 13 + 1) & 255));
  const b64 = buf.toString('base64');
  for (const slice of [50, 77, 333, 1e6]) {
    assert.deepEqual(Buffer.from(await decodeBase64Sliced(b64, slice)), buf, `slice ${slice}`);
  }
});

test('bundled graph: walkGraphData.ts is an exact copy of assets/walk-graph.bin (run npm run pack:walk-graph)', async () => {
  const bin = readFileSync(new URL('../assets/walk-graph.bin', import.meta.url));
  assert.equal(WALK_GRAPH_BYTE_LENGTH, bin.length);
  const bytes = await decodeBase64Sliced(WALK_GRAPH_BASE64);
  assert.equal(bytes.length, bin.length);
  assert.ok(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).equals(bin));
});

test('bundled graph: preloadWalkGraph loads it and routes in central Zamboanga City', async () => {
  await preloadWalkGraph();
  assert.ok(getWalkGraphSync());
  const route = offlineRoute({ lat: 6.9214, lng: 122.079 }, { lat: 6.924, lng: 122.083 });
  assert.ok(route);
  assert.ok(route.coords.length >= 2);
  assert.ok(route.distanceM > 400 && route.distanceM < 1500, `distance ${route.distanceM}`);
  near(route.durationS, route.distanceM / WALKING_SPEED_MPS, 1e-9);
});
