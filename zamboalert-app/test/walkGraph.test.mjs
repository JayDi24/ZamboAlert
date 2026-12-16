import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeWalkGraph,
  encodeWalkGraph,
  haversineM,
  ROAD_CLASS,
  ROAD_CLASS_COST,
  SNAP_MAX_M,
  WALK_GRAPH_HEADER_BYTES,
  WALK_SPEED_MPS,
  walkableRoadClass,
  WalkGraphError,
} from '../src/rescuer/services/walkGraph.ts';

// Synthetic graphs sit near Zamboanga City; positions are given in metres
// north/east of this origin and rounded to the file's 1e-6 degree grid.
const LAT0 = 6.9;
const LNG0 = 122.0;
const M_PER_DEG = (Math.PI * 6_371_008.8) / 180;
const round6 = (x) => Math.round(x * 1e6) / 1e6;
const at = (northM, eastM) => [
  round6(LAT0 + northM / M_PER_DEG),
  round6(LNG0 + eastM / (M_PER_DEG * Math.cos((LAT0 * Math.PI) / 180))),
];
const ll = ([lat, lng]) => ({ lat, lng });
const chord = (input, a, b) => haversineM(input.nodes[a][0], input.nodes[a][1], input.nodes[b][0], input.nodes[b][1]);

const near = (actual, expected, tolerance, label = '') =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label} ${actual} not within ${tolerance} of ${expected}`);

/** Seeded random numbers (mulberry32), so every run builds the same graphs. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RANDOM_CLASSES = [
  ROAD_CLASS.residential,
  ROAD_CLASS.residential,
  ROAD_CLASS.footway,
  ROAD_CLASS.steps,
  ROAD_CLASS.track,
  ROAD_CLASS.primary,
  ROAD_CLASS.secondary,
  ROAD_CLASS.service,
];

/**
 * rows x cols grid, `spacing` metres apart. Each edge is a straight street
 * whose length is its chord x (1 + random * stretch), with a random class;
 * `drop` removes that share of edges.
 */
function gridGraph(rows, cols, spacing, rand, { drop = 0, stretch = 1, classes = RANDOM_CLASSES } = {}) {
  const nodes = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) nodes.push(at(r * spacing, c * spacing));
  const edges = [];
  const input = { nodes, edges };
  const link = (a, b) => {
    if (rand() < drop) return;
    edges.push({
      from: a,
      to: b,
      lengthM: Math.fround(chord(input, a, b) * (1 + rand() * stretch)),
      roadClass: classes[Math.floor(rand() * classes.length)],
    });
  };
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const id = r * cols + c;
      if (c + 1 < cols) link(id, id + 1);
      if (r + 1 < rows) link(id, id + cols);
    }
  }
  return input;
}

const edgeCost = (edge) => Math.fround(edge.lengthM) * ROAD_CLASS_COST[edge.roadClass ?? 0];

/** Plain O(N^2) Dijkstra from `source` over the input graph: cost to every node. */
function dijkstra(input, source) {
  const n = input.nodes.length;
  const adj = Array.from({ length: n }, () => []);
  for (const edge of input.edges) {
    adj[edge.from].push([edge.to, edgeCost(edge)]);
    adj[edge.to].push([edge.from, edgeCost(edge)]);
  }
  const dist = new Array(n).fill(Infinity);
  const done = new Array(n).fill(false);
  dist[source] = 0;
  for (;;) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!done[i] && dist[i] < Infinity && (u < 0 || dist[i] < dist[u])) u = i;
    if (u < 0) break;
    done[u] = true;
    for (const [v, w] of adj[u]) if (dist[u] + w < dist[v]) dist[v] = dist[u] + w;
  }
  return dist;
}

test('walkableRoadClass keeps walkable highways and drops excluded or forbidden ways', () => {
  assert.equal(walkableRoadClass({ highway: 'residential' }), ROAD_CLASS.residential);
  assert.equal(walkableRoadClass({ highway: 'steps' }), ROAD_CLASS.steps);
  assert.equal(walkableRoadClass({ highway: 'primary_link' }), ROAD_CLASS.primary);
  assert.equal(walkableRoadClass({ highway: 'track' }), ROAD_CLASS.track);
  for (const highway of ['motorway', 'motorway_link', 'construction', 'proposed', 'raceway', 'bus_guideway', 'constructor']) {
    assert.equal(walkableRoadClass({ highway }), null, highway);
  }
  assert.equal(walkableRoadClass({}), null);
  assert.equal(walkableRoadClass(null), null);
  assert.equal(walkableRoadClass({ highway: 'footway', foot: 'no' }), null);
  assert.equal(walkableRoadClass({ highway: 'service', access: 'private' }), null);
  assert.equal(walkableRoadClass({ highway: 'service', access: 'no' }), null);
  assert.equal(walkableRoadClass({ highway: 'service', access: 'private', foot: 'yes' }), ROAD_CLASS.service);
  assert.equal(walkableRoadClass({ highway: 'service', access: 'destination' }), ROAD_CLASS.service);
});

test('A* matches a plain Dijkstra on random grid graphs with random weights and classes', () => {
  for (let seed = 1; seed <= 6; seed++) {
    const rand = rng(seed);
    const rows = 12 + seed;
    const cols = 14;
    const input = gridGraph(rows, cols, 80, rand, { drop: 0.15 });
    const graph = decodeWalkGraph(encodeWalkGraph(input));
    // A node whose edges were all dropped would snap onto a neighbouring street.
    const degree = new Array(input.nodes.length).fill(0);
    for (const edge of input.edges) {
      degree[edge.from]++;
      degree[edge.to]++;
    }
    for (let q = 0; q < 12; q++) {
      const s = Math.floor(rand() * input.nodes.length);
      const t = Math.floor(rand() * input.nodes.length);
      if (!degree[s] || !degree[t]) continue;
      const expected = dijkstra(input, s)[t];
      const route = graph.route(ll(input.nodes[s]), ll(input.nodes[t]));
      if (!Number.isFinite(expected)) {
        assert.equal(route, null, `seed ${seed} ${s}->${t} should be unreachable`);
        continue;
      }
      assert.ok(route, `seed ${seed} ${s}->${t} should have a route`);
      near(route.cost, expected, 1e-6 * Math.max(1, expected), `seed ${seed} ${s}->${t} cost`);
      assert.deepEqual(route.coords[0], input.nodes[s]);
      assert.deepEqual(route.coords[route.coords.length - 1], input.nodes[t]);
      near(route.durationS, route.distanceM / WALK_SPEED_MPS, 1e-9);
      assert.ok(route.distanceM <= route.cost + 1e-6, 'cost multipliers are never below 1');
    }
  }
});

test('mid-edge snapping on a random grid: start and end inside long edges, cost equals the best split', () => {
  const rand = rng(99);
  const rows = 9;
  const cols = 9;
  const spacing = 300;
  const input = gridGraph(rows, cols, spacing, rand, { drop: 0.1, stretch: 0.5 });
  const graph = decodeWalkGraph(encodeWalkGraph(input));
  // A point at fraction f along edge (offset 30 m to the side) and the
  // reference cost to each end of that edge.
  const pointOn = (edge, f) => {
    const [aLat, aLng] = input.nodes[edge.from];
    const [bLat, bLng] = input.nodes[edge.to];
    const lat = aLat + (bLat - aLat) * f;
    const lng = aLng + (bLng - aLng) * f;
    const eastWest = aLat === bLat;
    const side = 30 / M_PER_DEG;
    return eastWest ? { lat: lat + side, lng } : { lat, lng: lng + side / Math.cos((LAT0 * Math.PI) / 180) };
  };
  for (let q = 0; q < 40; q++) {
    const ea = input.edges[Math.floor(rand() * input.edges.length)];
    const eb = input.edges[Math.floor(rand() * input.edges.length)];
    const fa = 0.2 + 0.6 * rand();
    const fb = 0.2 + 0.6 * rand();
    const ma = ROAD_CLASS_COST[ea.roadClass];
    const mb = ROAD_CLASS_COST[eb.roadClass];
    const la = Math.fround(ea.lengthM);
    const lb = Math.fround(eb.lengthM);
    const fromA = [
      [ea.from, fa * la * ma],
      [ea.to, (1 - fa) * la * ma],
    ];
    const intoB = [
      [eb.from, fb * lb * mb],
      [eb.to, (1 - fb) * lb * mb],
    ];
    let expected = ea === eb ? Math.abs(fa - fb) * la * ma : Infinity;
    for (const [u, cu] of fromA) {
      const dist = dijkstra(input, u);
      for (const [v, cv] of intoB) expected = Math.min(expected, cu + dist[v] + cv);
    }
    const route = graph.route(pointOn(ea, fa), pointOn(eb, fb));
    if (!Number.isFinite(expected)) {
      assert.equal(route, null);
      continue;
    }
    assert.ok(route, `query ${q} should route`);
    near(route.cost, expected, 0.01 + 1e-6 * expected, `query ${q} cost`);
    // The route starts and ends on the streets, not at the asked points.
    const start = pointOn(ea, fa);
    near(haversineM(start.lat, start.lng, route.coords[0][0], route.coords[0][1]), 30, 0.05, 'start link');
  }
});

// One 1000 m east-west street with inner points every 250 m.
function straightStreet() {
  return {
    nodes: [at(0, 0), at(0, 1000)],
    edges: [{ from: 0, to: 1, roadClass: ROAD_CLASS.residential, points: [at(0, 250), at(0, 500), at(0, 750)] }],
  };
}

test('both points on the same edge: the route runs between the snapped points, through inner points', () => {
  const graph = decodeWalkGraph(encodeWalkGraph(straightStreet()));
  const forward = graph.route(ll(at(20, 300)), ll(at(-30, 700)));
  assert.ok(forward);
  near(forward.distanceM, 400, 0.5, 'distance');
  assert.equal(forward.coords.length, 3);
  near(haversineM(...forward.coords[0], ...at(0, 300)), 0, 0.2, 'starts at snapped point');
  assert.deepEqual(forward.coords[1], at(0, 500));
  near(haversineM(...forward.coords[2], ...at(0, 700)), 0, 0.2, 'ends at snapped point');

  const back = graph.route(ll(at(-30, 700)), ll(at(20, 300)));
  near(back.distanceM, 400, 0.5);
  assert.deepEqual(back.coords[1], at(0, 500));
  near(haversineM(...back.coords[2], ...at(0, 300)), 0, 0.2);

  const sameSegment = graph.route(ll(at(5, 510)), ll(at(5, 560)));
  near(sameSegment.distanceM, 50, 0.2);
  assert.equal(sameSegment.coords.length, 2);

  const samePoint = graph.route(ll(at(5, 510)), ll(at(-5, 510)));
  near(samePoint.distanceM, 0, 1e-6);
  assert.equal(samePoint.coords.length, 2, 'still a drawable line');
});

test('start and end on adjacent edges: the route turns at the shared node', () => {
  const graph = decodeWalkGraph(
    encodeWalkGraph({
      nodes: [at(0, 0), at(0, 500), at(500, 500)],
      edges: [
        { from: 0, to: 1, roadClass: ROAD_CLASS.residential },
        { from: 2, to: 1, roadClass: ROAD_CLASS.residential },
      ],
    }),
  );
  const route = graph.route(ll(at(-15, 200)), ll(at(300, 520)));
  assert.ok(route);
  near(route.distanceM, 600, 0.6);
  assert.equal(route.coords.length, 3);
  assert.deepEqual(route.coords[1], at(0, 500));
  near(haversineM(...route.coords[0], ...at(0, 200)), 0, 0.2);
  near(haversineM(...route.coords[2], ...at(300, 500)), 0, 0.2);
});

test('two points on one long curved edge take the shortcut around when it is shorter', () => {
  // U-shaped street 0 -> 1 (2100 m) and a 100 m street joining its ends.
  const graph = decodeWalkGraph(
    encodeWalkGraph({
      nodes: [at(0, 0), at(0, 100)],
      edges: [
        { from: 0, to: 1, roadClass: ROAD_CLASS.residential, points: [at(1000, 0), at(1000, 100)] },
        { from: 0, to: 1, roadClass: ROAD_CLASS.residential },
      ],
    }),
  );
  const route = graph.route(ll(at(100, -10)), ll(at(100, 110)));
  assert.ok(route);
  near(route.distanceM, 300, 0.5);
  assert.deepEqual(route.coords.slice(1, 3), [at(0, 0), at(0, 100)]);
  // Near the top of the U, staying on the edge is shorter.
  const top = graph.route(ll(at(1010, 20)), ll(at(1010, 80)));
  near(top.distanceM, 60, 0.3);
});

test('points on unconnected pieces get no route', () => {
  const graph = decodeWalkGraph(
    encodeWalkGraph({
      nodes: [at(0, 0), at(0, 300), at(1000, 0), at(1000, 300)],
      edges: [
        { from: 0, to: 1 },
        { from: 2, to: 3 },
      ],
    }),
  );
  assert.equal(graph.componentCount, 2);
  assert.equal(graph.route(ll(at(10, 100)), ll(at(1010, 100))), null);
  assert.ok(graph.route(ll(at(10, 100)), ll(at(10, 200))));
});

test('a point nearest an unconnected path still routes to the other piece when one of its streets is within 200 m', () => {
  // Main street 0-1; a separate path 2-3 runs 60 m north of it (an OSM gap).
  const graph = decodeWalkGraph(
    encodeWalkGraph({
      nodes: [at(0, 0), at(0, 500), at(60, 200), at(60, 300)],
      edges: [
        { from: 0, to: 1, roadClass: ROAD_CLASS.residential },
        { from: 2, to: 3, roadClass: ROAD_CLASS.path },
      ],
    }),
  );
  const toPath = graph.route(ll(at(0, 0)), ll(at(70, 250)));
  assert.ok(toPath, 'target re-snapped onto the main street');
  near(toPath.distanceM, 250, 0.5);
  near(haversineM(...toPath.coords[toPath.coords.length - 1], ...at(0, 250)), 0, 0.2);
  const fromPath = graph.route(ll(at(70, 250)), ll(at(0, 500)));
  assert.ok(fromPath, 'start re-snapped when the target piece has no street near the target');
  near(fromPath.distanceM, 250, 0.5);
  // Both on the path piece: routed on it.
  near(graph.route(ll(at(65, 210)), ll(at(65, 290))).distanceM, 80, 0.3);
});

test('a point farther than 200 m from every street gets no route', () => {
  const graph = decodeWalkGraph(encodeWalkGraph(straightStreet()));
  assert.equal(SNAP_MAX_M, 200);
  assert.equal(graph.route(ll(at(300, 500)), ll(at(0, 100))), null, 'start too far');
  assert.equal(graph.route(ll(at(0, 100)), ll(at(-260, 500))), null, 'target too far');
  assert.equal(graph.route(ll(at(0, 1300)), ll(at(0, 100))), null, 'past the street end');
  assert.ok(graph.route(ll(at(150, 500)), ll(at(0, 100))), '150 m is close enough');
  assert.equal(graph.snap(ll(at(250, 500))), null);
  near(graph.snap(ll(at(150, 500))).distanceM, 150, 0.3);
  assert.equal(graph.route({ lat: Number.NaN, lng: 122 }, ll(at(0, 100))), null);
  assert.equal(graph.route(ll(at(0, 0)), ll([20, 130])), null, 'far outside the graph');
});

// A -> B straight (class `direct`, 100 m) or A -> C -> B (footway, via C).
function twoWays(directClass, cNorth) {
  return {
    nodes: [at(0, 0), at(0, 100), at(cNorth, 50)],
    edges: [
      { from: 0, to: 1, roadClass: directClass },
      { from: 0, to: 2, roadClass: ROAD_CLASS.footway },
      { from: 2, to: 1, roadClass: ROAD_CLASS.footway },
    ],
  };
}

test('steps, track and main-road penalties change the chosen path', () => {
  const via = (cNorth) => 2 * Math.hypot(cNorth, 50);
  const pick = (directClass, cNorth) => decodeWalkGraph(encodeWalkGraph(twoWays(directClass, cNorth))).route(ll(at(0, 0)), ll(at(0, 100)));

  near(pick(ROAD_CLASS.footway, 30).distanceM, 100, 0.2, 'plain: straight');
  near(pick(ROAD_CLASS.steps, 30).distanceM, via(30), 0.3, 'steps x2: around');
  near(pick(ROAD_CLASS.track, 30).distanceM, via(30), 0.3, 'track x1.3 (130) vs 116.6: around');
  near(pick(ROAD_CLASS.track, 45).distanceM, 100, 0.2, 'track x1.3 (130) vs 134.5: track');
  near(pick(ROAD_CLASS.primary, 30).distanceM, via(30), 0.3, 'primary x1.2 (120) vs 116.6: around');
  near(pick(ROAD_CLASS.trunk, 40).distanceM, 100, 0.2, 'trunk x1.2 (120) vs 128.1: trunk');
  const steps = pick(ROAD_CLASS.steps, 30);
  near(steps.cost, via(30), 0.3, 'footway cost = length');
  near(pick(ROAD_CLASS.steps, 80).distanceM, via(80), 0.3, 'steps x2 (200) vs 188.7: around');
  const stepsKept = pick(ROAD_CLASS.steps, 95); // around is 214.7
  near(stepsKept.distanceM, 100, 0.2, 'steps kept when the way around is longer than 2x');
  near(stepsKept.cost, 200, 0.2, 'steps cost = 2 x length');
});

test('encode/decode round trip keeps every value and re-encodes to the same bytes', () => {
  const rand = rng(7);
  const input = gridGraph(10, 11, 60, rand, { drop: 0.2 });
  // Give some edges curved shapes.
  for (const edge of input.edges) {
    if (rand() < 0.4) {
      const [aLat, aLng] = input.nodes[edge.from];
      const [bLat, bLng] = input.nodes[edge.to];
      edge.points = [
        [round6(aLat + (bLat - aLat) / 3 + 0.00005), round6(aLng + (bLng - aLng) / 3 + 0.00005)],
        [round6(aLat + (2 * (bLat - aLat)) / 3 - 0.00004), round6(aLng + (2 * (bLng - aLng)) / 3)],
      ];
    }
  }
  const bytes = encodeWalkGraph(input);
  assert.equal(bytes.length % 4, 0);
  const graph = decodeWalkGraph(bytes);
  assert.equal(graph.nodeCount, input.nodes.length);
  assert.equal(graph.edgeCount, input.edges.length);
  input.nodes.forEach(([lat, lng], i) => {
    assert.equal(graph.nodeLatE6[i], Math.round(lat * 1e6));
    assert.equal(graph.nodeLngE6[i], Math.round(lng * 1e6));
  });
  let p = 0;
  input.edges.forEach((edge, i) => {
    assert.equal(graph.edgeFrom[i], edge.from);
    assert.equal(graph.edgeTo[i], edge.to);
    assert.equal(graph.edgeLengthM[i], Math.fround(edge.lengthM));
    assert.equal(graph.edgeClass[i], edge.roadClass);
    assert.equal(graph.geomStart[i], p);
    for (const [lat, lng] of edge.points ?? []) {
      assert.equal(graph.geomLatE6[p], Math.round(lat * 1e6));
      assert.equal(graph.geomLngE6[p], Math.round(lng * 1e6));
      p++;
    }
  });
  assert.equal(graph.geomCount, p);

  // Rebuild the input from the decoded arrays: identical bytes.
  const again = {
    nodes: Array.from(graph.nodeLatE6, (lat, i) => [lat / 1e6, graph.nodeLngE6[i] / 1e6]),
    edges: Array.from(graph.edgeFrom, (from, i) => {
      const points = [];
      for (let k = graph.geomStart[i]; k < graph.geomStart[i + 1]; k++) points.push([graph.geomLatE6[k] / 1e6, graph.geomLngE6[k] / 1e6]);
      return { from, to: graph.edgeTo[i], lengthM: graph.edgeLengthM[i], roadClass: graph.edgeClass[i], points };
    }),
  };
  assert.deepEqual(encodeWalkGraph(again), bytes);

  // ArrayBuffer input and a Uint8Array at an odd offset decode the same.
  const fromBuffer = decodeWalkGraph(bytes.slice().buffer);
  assert.equal(fromBuffer.edgeCount, graph.edgeCount);
  const shifted = new Uint8Array(bytes.length + 1);
  shifted.set(bytes, 1);
  const odd = decodeWalkGraph(shifted.subarray(1));
  assert.deepEqual(Array.from(odd.geomLatE6), Array.from(graph.geomLatE6));
  const q = [ll(input.nodes[0]), ll(input.nodes[input.nodes.length - 1])];
  assert.deepEqual(odd.route(...q), graph.route(...q));
});

test('an empty graph decodes and never routes', () => {
  const graph = decodeWalkGraph(encodeWalkGraph({ nodes: [], edges: [] }));
  assert.equal(graph.nodeCount, 0);
  assert.equal(graph.route(ll(at(0, 0)), ll(at(0, 10))), null);
});

// FNV-1a over payload words, as the format defines, to forge "valid" files.
function resign(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let h = 0x811c9dc5;
  for (let off = WALK_GRAPH_HEADER_BYTES; off < bytes.length; off += 4) h = Math.imul(h ^ dv.getUint32(off, true), 0x01000193);
  dv.setUint32(36, h >>> 0, true);
  return bytes;
}

test('corrupt, truncated or foreign files throw a clear WalkGraphError', () => {
  const good = encodeWalkGraph(straightStreet());
  const mutate = (fn) => {
    const copy = good.slice();
    fn(copy, new DataView(copy.buffer));
    return copy;
  };
  const fails = (bytes, pattern) =>
    assert.throws(
      () => decodeWalkGraph(bytes),
      (error) => error instanceof WalkGraphError && pattern.test(error.message) && /^walk graph: /.test(error.message),
    );
  fails(mutate((b) => (b[0] = 0x50)), /bad magic/);
  fails(new TextEncoder().encode('{"type":"FeatureCollection","features":[]}'), /bad magic/);
  fails(new Uint8Array(10), /bad magic/);
  fails(good.subarray(0, 10), /shorter than/);
  fails(new Uint8Array(0), /shorter than/);
  fails(mutate((b, dv) => dv.setUint16(4, 2, true)), /unsupported version 2/);
  fails(good.subarray(0, good.length - 4), /truncated/);
  fails(good.subarray(0, 60), /truncated/);
  const padded = new Uint8Array(good.length + 4);
  padded.set(good);
  fails(padded, /truncated or padded/);
  fails(mutate((b, dv) => dv.setUint32(8, dv.getUint32(8, true) + 1, true)), /do not match/);
  fails(mutate((b) => (b[b.length - 8] ^= 0x10)), /checksum/);
  fails(mutate((b, dv) => dv.setUint32(40, 1, true)), /flags/);
  // Correct checksum but bad content: still refused, never read out of range.
  const n = 2;
  const edgeFromOffset = WALK_GRAPH_HEADER_BYTES + 8 * n;
  fails(resign(mutate((b, dv) => dv.setUint32(edgeFromOffset, 99, true))), /missing nodes/);
  fails(resign(mutate((b, dv) => dv.setInt32(WALK_GRAPH_HEADER_BYTES, 89_000_000, true))), /outside the bounding box/);
  fails(resign(mutate((b) => (b[b.length - 4] = 200))), /road class/);
  assert.throws(() => decodeWalkGraph('not bytes'), WalkGraphError);
  assert.throws(() => encodeWalkGraph({ nodes: [at(0, 0)], edges: [{ from: 0, to: 3 }] }), /missing nodes/);
  assert.throws(() => encodeWalkGraph({ nodes: [[95, 0]], edges: [] }), /latitude/);
});

test('same input gives the same bytes and the same routes, in any query order', () => {
  const make = () => gridGraph(15, 15, 70, rng(3), { drop: 0.1 });
  const a = encodeWalkGraph(make());
  const b = encodeWalkGraph(make());
  assert.deepEqual(a, b);
  const graph = decodeWalkGraph(a);
  const input = make();
  const pairs = [
    [ll(at(35, 20)), ll(at(900, 700))],
    [ll(at(500, 10)), ll(at(10, 950))],
    [ll(at(200, 300)), ll(at(210, 320))],
  ];
  const first = pairs.map(([s, t]) => graph.route(s, t));
  const reversed = pairs
    .slice()
    .reverse()
    .map(([s, t]) => graph.route(s, t))
    .reverse();
  assert.deepEqual(reversed, first);
  const other = decodeWalkGraph(encodeWalkGraph(input));
  assert.deepEqual(
    pairs.map(([s, t]) => other.route(s, t)),
    first,
  );
});

test('timing: a 4-5 km route on a ~200k-node grid finishes well under 1.5 s', (t) => {
  const rand = rng(2024);
  const size = 450; // 202,500 nodes, 12 m apart: a 5.4 km square
  const input = gridGraph(size, size, 12, rand, {
    stretch: 0.1,
    classes: [ROAD_CLASS.residential, ROAD_CLASS.residential, ROAD_CLASS.residential, ROAD_CLASS.primary, ROAD_CLASS.footway],
  });
  let started = performance.now();
  const bytes = encodeWalkGraph(input);
  const encodeMs = performance.now() - started;
  started = performance.now();
  const graph = decodeWalkGraph(bytes);
  const decodeMs = performance.now() - started;
  assert.equal(graph.nodeCount, size * size);

  const from = ll(at(100 * 12 + 3, 100 * 12 + 40));
  const to = ll(at(300 * 12 - 2, 280 * 12 + 5));
  const times = [];
  let route = null;
  for (let i = 0; i < 5; i++) {
    started = performance.now();
    route = graph.route(from, to);
    times.push(performance.now() - started);
  }
  assert.ok(route);
  assert.ok(route.distanceM > 4000 && route.distanceM < 5500, `route is ${route.distanceM} m`);
  const sorted = times.slice().sort((x, y) => x - y);
  const median = sorted[2];
  t.diagnostic(
    `grid ${graph.nodeCount} nodes / ${graph.edgeCount} edges, ${bytes.length} bytes; encode ${encodeMs.toFixed(0)} ms, decode ${decodeMs.toFixed(0)} ms; ` +
      `route ${(route.distanceM / 1000).toFixed(2)} km: first ${times[0].toFixed(1)} ms, median ${median.toFixed(1)} ms`,
  );
  assert.ok(times[0] < 1500, `first route took ${times[0]} ms`);
  assert.ok(median < 1500, `route took ${median} ms`);
});
