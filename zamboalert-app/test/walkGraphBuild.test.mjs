import test from 'node:test';
import assert from 'node:assert/strict';

import { buildGraph, simplify } from '../scripts/walk-graph-osm.mjs';
import { decodeWalkGraph, encodeWalkGraph, haversineM, ROAD_CLASS } from '../src/rescuer/services/walkGraph.ts';

const LAT0 = 6.9;
const LNG0 = 122.0;
const M_PER_DEG = (Math.PI * 6_371_008.8) / 180;
const at = (northM, eastM) => [LAT0 + northM / M_PER_DEG, LNG0 + eastM / (M_PER_DEG * Math.cos((LAT0 * Math.PI) / 180))];
const BBOX = [6.89, 121.99, 6.95, 122.05];
const OPTS = { bbox: BBOX, simplifyM: 2, minComponentNodes: 1, minComponentM: 0, dropRemoteM: 0 };

/** Overpass-style elements from { id: [northM, eastM] } and [id, tags, refs] ways. */
function elements(points, ways) {
  const out = [];
  for (const [id, tags, nodes] of ways) out.push({ type: 'way', id, tags, nodes });
  for (const [id, [n, e]] of Object.entries(points)) {
    const [lat, lon] = at(n, e);
    out.push({ type: 'node', id: Number(id), lat, lon });
  }
  return out;
}

const residential = { highway: 'residential' };

test('ways are cut at shared nodes; inner vertices stay as geometry', () => {
  // A plus sign: way 10 runs west-east through node 3, way 11 south-north.
  const points = { 1: [0, -200], 2: [3, -100], 3: [0, 0], 4: [0, 200], 5: [-200, 0], 6: [200, 0] };
  const { input, stats } = buildGraph(
    elements(points, [
      [10, residential, [1, 2, 3, 4]],
      [11, { highway: 'footway' }, [5, 3, 6]],
    ]),
    OPTS,
  );
  assert.equal(input.nodes.length, 5);
  assert.equal(input.edges.length, 4);
  assert.equal(stats.walkableWays, 2);
  // The west piece keeps node 2 (3 m off the straight line) as an inner point.
  const west = input.edges.find((edge) => edge.points.length === 1);
  assert.ok(west);
  const expected = haversineM(...at(0, -200), ...at(3, -100)) + haversineM(...at(3, -100), ...at(0, 0));
  assert.ok(Math.abs(west.lengthM - expected) < 1e-6);
  assert.deepEqual(
    input.edges.map((edge) => edge.roadClass).sort((a, b) => a - b),
    [ROAD_CLASS.footway, ROAD_CLASS.footway, ROAD_CLASS.residential, ROAD_CLASS.residential],
  );
});

test('two ways of one class meeting end to end become one edge; a class change keeps the node', () => {
  const points = { 1: [0, 0], 2: [0, 100], 3: [50, 150], 4: [100, 150] };
  const same = buildGraph(
    elements(points, [
      [20, residential, [1, 2]],
      [21, residential, [2, 3, 4]],
    ]),
    OPTS,
  );
  assert.equal(same.input.nodes.length, 2);
  assert.equal(same.input.edges.length, 1);
  assert.equal(same.stats.merged, 1);
  assert.equal(same.input.edges[0].points.length, 2, 'nodes 2 and 3 kept as the bend');
  const different = buildGraph(
    elements(points, [
      [20, residential, [1, 2]],
      [21, { highway: 'steps' }, [2, 3, 4]],
    ]),
    OPTS,
  );
  assert.equal(different.input.nodes.length, 3);
  assert.equal(different.input.edges.length, 2);
});

test('excluded and forbidden ways are dropped; overlapping tiles do not duplicate anything', () => {
  const points = { 1: [0, 0], 2: [0, 100], 3: [100, 100], 4: [100, 0] };
  const ways = [
    [30, residential, [1, 2]],
    [31, { highway: 'motorway' }, [2, 3]],
    [32, { highway: 'footway', foot: 'no' }, [3, 4]],
    [33, { highway: 'service', access: 'private' }, [4, 1]],
    [34, { highway: 'service', access: 'private', foot: 'yes' }, [2, 4]],
    [35, { building: 'yes' }, [1, 3]],
  ];
  const once = buildGraph(elements(points, ways), OPTS);
  const twice = buildGraph([...elements(points, ways), ...elements(points, ways)], OPTS);
  assert.deepEqual(twice.input, once.input);
  assert.equal(once.stats.walkableWays, 2);
  assert.equal(once.input.edges.length, 2);
  assert.equal(once.stats.excludedByTag.get('motorway'), 1);
});

test('small unconnected pieces are dropped and counted', () => {
  // A 5-node street network (junctions via side spurs) and a lone 2-node street.
  const points = { 1: [0, 0], 2: [0, 100], 3: [0, 200], 4: [50, 100], 5: [50, 200], 8: [2000, 0], 9: [2000, 100] };
  const ways = [
    [40, residential, [1, 2, 3]],
    [41, { highway: 'footway' }, [2, 4]],
    [42, { highway: 'footway' }, [3, 5]],
    [43, residential, [8, 9]],
  ];
  const kept = buildGraph(elements(points, ways), { ...OPTS, minComponentNodes: 3 });
  assert.equal(kept.stats.componentsKept, 1);
  assert.equal(kept.stats.droppedComps, 1);
  assert.equal(kept.stats.droppedNodes, 2);
  assert.equal(kept.input.nodes.length, 5);
  const byLength = buildGraph(elements(points, ways), { ...OPTS, minComponentNodes: 3, minComponentM: 50 });
  assert.equal(byLength.stats.componentsKept, 2, 'a 100 m piece passes a 50 m length floor');
});

test('a closed way (loop street) and a lollipop route through the builder and the router', () => {
  const points = { 1: [0, 0], 2: [0, 100], 3: [100, 100], 4: [100, 0], 5: [-100, 0] };
  const { input } = buildGraph(
    elements(points, [
      [50, residential, [1, 2, 3, 4, 1]],
      [51, residential, [5, 1]],
    ]),
    OPTS,
  );
  const graph = decodeWalkGraph(encodeWalkGraph(input));
  const [sLat, sLng] = at(-100, 5);
  const [tLat, tLng] = at(105, 50);
  const route = graph.route({ lat: sLat, lng: sLng }, { lat: tLat, lng: tLng });
  assert.ok(route);
  // 100 m to the loop, then 150 m round either side.
  assert.ok(Math.abs(route.distanceM - 250) < 1, `route ${route.distanceM}`);
});

test('Douglas-Peucker drops points within the tolerance and keeps real bends', () => {
  // Wiggles under 1 m along a straight run, then a 40 m bend.
  const pts = [at(0, 0), at(0.5, 50), at(-0.4, 100), at(0, 150), at(40, 200)];
  const lat = pts.map((p) => p[0]);
  const lng = pts.map((p) => p[1]);
  assert.deepEqual(simplify([0, 1, 2, 3, 4], lat, lng, 2), [0, 3, 4]);
  assert.deepEqual(simplify([0, 1, 2, 3, 4], lat, lng, 0), [0, 1, 2, 3, 4]);
  assert.deepEqual(simplify([0, 4], lat, lng, 2), [0, 4]);
});
