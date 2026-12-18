import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bearingDeg,
  buildRouteLine,
  CLOSE_DIRECT_M,
  CLOSE_ROAD_M,
  compassLabel,
  compassNeedsCalibration,
  distanceM,
  gpsAccuracyChip,
  smoothHeading,
  distanceToPolylineM,
  formatDistance,
  formatEta,
  hasArrived,
  isDirectRange,
  isNavigableVictim,
  isTargetFixStale,
  offRouteThresholdM,
  osrmRouteUrl,
  parseOsrmRoute,
  pickHeading,
  remainingRoadM,
  remainingRouteM,
  scaledRouteEtaS,
  shouldReroute,
  straightEtaS,
  walkRouteUrl,
  withWalkingEta,
} from '../src/rescuer/services/navigation.ts';

// Zamboanga City hall area.
const A = { lat: 6.9214, lng: 122.079 };
// About 111 m north of A (0.001 deg latitude).
const NORTH = { lat: 6.9224, lng: 122.079 };
// About 110 m east of A.
const EAST = { lat: 6.9214, lng: 122.08 };

const near = (actual, expected, tolerance, label) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${label ?? ''} ${actual} not within ${tolerance} of ${expected}`);

test('distance between two points in metres', () => {
  near(distanceM(A, NORTH), 111.2, 0.5, 'north');
  near(distanceM(A, EAST), 110.4, 0.5, 'east');
  assert.equal(distanceM(A, A), 0);
  // Zamboanga to Manila is roughly 860 km.
  near(distanceM(A, { lat: 14.5995, lng: 120.9842 }), 860_000, 10_000, 'long');
});

test('bearing from one point to another, clockwise from north', () => {
  near(bearingDeg(A, NORTH), 0, 0.01, 'N');
  near(bearingDeg(A, EAST), 90, 0.01, 'E');
  near(bearingDeg(NORTH, A), 180, 0.01, 'S');
  near(bearingDeg(EAST, A), 270, 0.01, 'W');
  near(bearingDeg(A, { lat: 6.9224, lng: 122.08 }), 45, 0.5, 'NE');
});

test('compass labels for bearings', () => {
  assert.equal(compassLabel(0), 'N');
  assert.equal(compassLabel(359), 'N');
  assert.equal(compassLabel(22), 'N');
  assert.equal(compassLabel(23), 'NE');
  assert.equal(compassLabel(90), 'E');
  assert.equal(compassLabel(135), 'SE');
  assert.equal(compassLabel(180), 'S');
  assert.equal(compassLabel(225), 'SW');
  assert.equal(compassLabel(270), 'W');
  assert.equal(compassLabel(315), 'NW');
  assert.equal(compassLabel(-45), 'NW');
  assert.equal(compassLabel(Number.NaN), '');
});

test('distance text: metres below a kilometre, else kilometres with one decimal', () => {
  assert.equal(formatDistance(85.4), '85 m');
  assert.equal(formatDistance(0), '0 m');
  assert.equal(formatDistance(999.4), '999 m');
  assert.equal(formatDistance(999.6), '1.0 km');
  assert.equal(formatDistance(1234), '1.2 km');
  assert.equal(formatDistance(12_345), '12.3 km');
  assert.equal(formatDistance(Number.NaN), '—');
});

test('ETA text', () => {
  assert.equal(formatEta(0), '<1 min');
  assert.equal(formatEta(59), '<1 min');
  assert.equal(formatEta(60), '1 min');
  assert.equal(formatEta(240), '4 min');
  assert.equal(formatEta(3900), '1 h 5 min');
  assert.equal(formatEta(7200), '2 h');
  assert.equal(formatEta(Number.NaN), '—');
});

test('straight-line ETA walks at 1.4 m/s', () => {
  assert.equal(straightEtaS(140), 100);
  assert.equal(straightEtaS(0), 0);
  assert.equal(straightEtaS(-5), 0);
  assert.equal(formatEta(straightEtaS(336)), '4 min');
});

test('distance from a point to a route line', () => {
  // Route runs north from A.
  const route = [[A.lat, A.lng], [NORTH.lat, NORTH.lng]];
  // 50 m east of the middle of the route.
  const beside = { lat: 6.9219, lng: 122.079 + 50 / 110_400 * 1 };
  near(distanceToPolylineM(beside, route), 50, 1, 'beside');
  // On the line.
  near(distanceToPolylineM({ lat: 6.9219, lng: 122.079 }, route), 0, 0.01, 'on');
  // Past the end: distance to the end point.
  near(distanceToPolylineM({ lat: 6.9234, lng: 122.079 }, route), 111.2, 0.5, 'past end');
  // Single point and empty lines.
  near(distanceToPolylineM(A, [[NORTH.lat, NORTH.lng]]), 111.2, 0.5, 'single');
  assert.equal(distanceToPolylineM(A, []), Number.POSITIVE_INFINITY);
});

test('remaining road distance follows the route to its end', () => {
  // L-shaped route: A -> NORTH -> NORTH + east.
  const corner = { lat: NORTH.lat, lng: 122.08 };
  const route = [[A.lat, A.lng], [NORTH.lat, NORTH.lng], [corner.lat, corner.lng]];
  near(remainingRouteM(A, route), distanceM(A, NORTH) + distanceM(NORTH, corner), 1, 'from start');
  near(remainingRouteM({ lat: 6.9219, lng: 122.079 }, route), distanceM(A, NORTH) / 2 + distanceM(NORTH, corner), 1, 'half way');
  assert.equal(remainingRouteM(A, []), null);
});

test('remaining road distance adds the walk from the road end to the target', () => {
  const route = [[A.lat, A.lng], [NORTH.lat, NORTH.lng]];
  // Target sits 50 m east of where the road ends.
  const target = { lat: NORTH.lat, lng: NORTH.lng + 50 / 110_400 };
  near(remainingRoadM(A, route, target), distanceM(A, NORTH) + 50, 1, 'road + walk');
  assert.equal(remainingRoadM(A, [], target), null);
});

test('road ETA scales the route duration by the distance left', () => {
  assert.equal(scaledRouteEtaS(500, 1000, 240), 120);
  assert.equal(scaledRouteEtaS(0, 1000, 240), 0);
  // No usable route figures: fall back to walking pace.
  assert.equal(scaledRouteEtaS(140, 0, 240), 100);
});

const OSRM_OK = {
  code: 'Ok',
  routes: [
    {
      distance: 512.3,
      duration: 64.1,
      geometry: { type: 'LineString', coordinates: [[122.079, 6.9214], [122.0795, 6.9219], [122.08, 6.9224]] },
    },
  ],
};

test('reads an OSRM route as [lat, lng] points with distance and duration', () => {
  const route = parseOsrmRoute(OSRM_OK);
  assert.deepEqual(route, {
    coords: [[6.9214, 122.079], [6.9219, 122.0795], [6.9224, 122.08]],
    distanceM: 512.3,
    durationS: 64.1,
  });
});

test('a bad OSRM answer gives null', () => {
  const bad = [
    null,
    'Ok',
    {},
    { code: 'NoRoute', routes: [] },
    { code: 'Ok', routes: [] },
    { code: 'Ok', routes: [{ distance: 'x', duration: 1, geometry: OSRM_OK.routes[0].geometry }] },
    { code: 'Ok', routes: [{ distance: 1, duration: -1, geometry: OSRM_OK.routes[0].geometry }] },
    { code: 'Ok', routes: [{ distance: 1, duration: 1 }] },
    { code: 'Ok', routes: [{ distance: 1, duration: 1, geometry: { coordinates: [[122, 6.9]] } }] },
    { code: 'Ok', routes: [{ distance: 1, duration: 1, geometry: { coordinates: [[122, 6.9], [122, 'x']] } }] },
    { code: 'Ok', routes: [{ distance: 1, duration: 1, geometry: { coordinates: [[122, 6.9], [500, 6.9]] } }] },
  ];
  for (const data of bad) assert.equal(parseOsrmRoute(data), null, JSON.stringify(data));
});

test('OSRM URL puts longitude first', () => {
  assert.equal(
    osrmRouteUrl(A, NORTH),
    'https://router.project-osrm.org/route/v1/driving/122.079000,6.921400;122.079000,6.922400?overview=full&geometries=geojson',
  );
});

test('walking route URL: foot profile at routing.openstreetmap.de, longitude first', () => {
  assert.equal(
    walkRouteUrl(A, NORTH),
    'https://routing.openstreetmap.de/routed-foot/route/v1/foot/122.079000,6.921400;122.079000,6.922400?overview=full&geometries=geojson',
  );
});

test('driving fallback: the car duration becomes a walking time for the distance', () => {
  const driving = { coords: [[A.lat, A.lng], [NORTH.lat, NORTH.lng]], distanceM: 705, durationS: 107 };
  const walked = withWalkingEta(driving);
  near(walked.durationS, 705 / 1.4, 0.01, 'walking ETA');
  assert.equal(walked.distanceM, 705);
  assert.deepEqual(walked.coords, driving.coords);
  // The input is not changed.
  assert.equal(driving.durationS, 107);
  assert.equal(withWalkingEta({ ...driving, distanceM: 0 }).durationS, 0);
});

test('heading: the compass wins at any speed, like the Google Maps beam', () => {
  assert.equal(pickHeading({ fix: { ...A, heading: 123, speed: 1.2 }, compass: 10, previous: 50 }), 10);
  assert.equal(pickHeading({ fix: { ...A, heading: 123, speed: 15 }, compass: 370 }), 10);
  assert.equal(pickHeading({ fix: { ...A, heading: 123, speed: 0.5 }, compass: 200 }), 200);
  assert.equal(pickHeading({ fix: { ...A, heading: -1, speed: 2 }, compass: 200 }), 200);
  assert.equal(pickHeading({ fix: { ...A, heading: null, speed: null }, compass: 200, lastFix: NORTH }), 200);
});

test('heading: no compass: GPS heading when moving fast enough', () => {
  assert.equal(pickHeading({ fix: { ...A, heading: 123, speed: 1.2 }, previous: 50 }), 123);
  assert.equal(pickHeading({ fix: { ...A, heading: 370, speed: 0.7 }, compass: null }), 10);
  assert.equal(pickHeading({ fix: { ...A, heading: 123, speed: 0.5 }, compass: -1, previous: 50 }), 50);
});

test('compass smoothing: part of the way, the short way round', () => {
  assert.equal(smoothHeading(null, 370), 10);
  assert.equal(smoothHeading(0, 100, 0.5), 50);
  near(smoothHeading(350, 10, 0.5), 0, 1e-9, '350 -> 10 passes 0');
  near(smoothHeading(10, 350, 0.5), 0, 1e-9, '10 -> 350 passes 0');
  near(smoothHeading(90, 270, 0.25), 135, 1e-9, 'half turn: one way, consistently');
  let h = 0;
  for (let i = 0; i < 40; i++) h = smoothHeading(h, 180 + (i % 2 ? 3 : -3));
  near(h, 180, 3, 'a shaking hand settles on the middle');
});

test('compass calibration and the GPS chip', () => {
  assert.deepEqual([0, 1, 2, 3, null, undefined].map(compassNeedsCalibration), [true, true, false, false, false, false]);
  assert.deepEqual(gpsAccuracyChip(null, false), { text: 'Waiting for GPS', tone: 'none' });
  assert.deepEqual(gpsAccuracyChip(null, true), { text: 'GPS on', tone: 'good' });
  assert.deepEqual(gpsAccuracyChip(7.6, true), { text: 'GPS ±8 m', tone: 'good' });
  assert.deepEqual(gpsAccuracyChip(30, true), { text: 'GPS ±30 m', tone: 'good' });
  assert.deepEqual(gpsAccuracyChip(45.2, true), { text: 'Weak GPS ±45 m', tone: 'weak' });
  assert.deepEqual(gpsAccuracyChip(0.3, true), { text: 'GPS ±1 m', tone: 'good' });
});

test('heading: bearing between the last two fixes when moved 3 m or more', () => {
  const moved = { lat: A.lat, lng: A.lng + 5 / 110_400 }; // ~5 m east
  near(pickHeading({ fix: { ...moved, speed: 0.2 }, lastFix: A, compass: -1 }), 90, 0.5, 'east');
  const barely = { lat: A.lat + 2 / 111_200, lng: A.lng }; // ~2 m north
  assert.equal(pickHeading({ fix: { ...barely, speed: 0.2 }, lastFix: A, previous: 77 }), 77);
});

test('heading: keeps the previous one, or null when never known', () => {
  assert.equal(pickHeading({ fix: { ...A }, previous: 45 }), 45);
  assert.equal(pickHeading({ fix: { ...A } }), null);
  assert.equal(pickHeading({ fix: { ...A }, previous: null, lastFix: null, compass: null }), null);
});

const NOW = 1_800_000_000_000;
const ROUTE = { coords: [[A.lat, A.lng], [NORTH.lat, NORTH.lng]], fetchedAt: NOW - 10_000, target: NORTH };

test('reroute: first request right away, none without a position', () => {
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: null, position: A, route: null }), true);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: null, position: null, route: null }), false);
});

test('reroute: never more often than every 15 s', () => {
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 14_000, position: A, route: null }), false);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 15_000, position: A, route: null }), true);
  const old = { ...ROUTE, fetchedAt: NOW - 120_000 };
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 5_000, position: EAST, route: old }), false);
});

test('reroute: on route and fresh means no new request', () => {
  assert.equal(
    shouldReroute({ now: NOW, lastAttemptAt: NOW - 20_000, position: { lat: 6.9219, lng: 122.079 }, route: ROUTE, target: NORTH }),
    false,
  );
});

test('reroute: off route by more than 25 m', () => {
  const off = { lat: 6.9219, lng: 122.079 + 30 / 110_400 };
  const on = { lat: 6.9219, lng: 122.079 + 20 / 110_400 };
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 20_000, position: off, route: ROUTE }), true);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 20_000, position: on, route: ROUTE }), false);
});

test('reroute: off route means farther than the GPS accuracy when it is larger than 25 m', () => {
  const at35 = { lat: 6.9219, lng: 122.079 + 35 / 110_400 };
  const base = { now: NOW, lastAttemptAt: NOW - 20_000, position: at35, route: ROUTE, target: NORTH };
  assert.equal(shouldReroute({ ...base, accuracy: 50 }), false);
  assert.equal(shouldReroute({ ...base, accuracy: 30 }), true);
  assert.equal(shouldReroute({ ...base, accuracy: 10 }), true);
  assert.equal(shouldReroute({ ...base, accuracy: null }), true);
  assert.equal(offRouteThresholdM(undefined), 25);
  assert.equal(offRouteThresholdM(Number.NaN), 25);
  assert.equal(offRouteThresholdM(12), 25);
  assert.equal(offRouteThresholdM(48), 48);
});

test('reroute: off route, again after 8 s; other reasons still wait 15 s', () => {
  const off = { lat: 6.9219, lng: 122.079 + 60 / 110_400 };
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 7_000, position: off, route: ROUTE }), false);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 8_000, position: off, route: ROUTE }), true);
  // On route but old, or no route at all: 15 s.
  const old = { ...ROUTE, fetchedAt: NOW - 120_000 };
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 10_000, position: A, route: old }), false);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 10_000, position: A, route: null }), false);
  const moved = { lat: NORTH.lat + 50 / 111_200, lng: NORTH.lng };
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 10_000, position: A, route: ROUTE, target: moved }), false);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 15_000, position: A, route: ROUTE, target: moved }), true);
});

test('reroute: route older than 60 s', () => {
  const old = { ...ROUTE, fetchedAt: NOW - 61_000 };
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 61_000, position: A, route: old }), true);
});

test('reroute: the target moved more than 40 m since the route was drawn', () => {
  const moved = { lat: NORTH.lat + 50 / 111_200, lng: NORTH.lng };
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 20_000, position: A, route: ROUTE, target: moved }), true);
  const nudged = { lat: NORTH.lat + 10 / 111_200, lng: NORTH.lng };
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 20_000, position: A, route: ROUTE, target: nudged }), false);
});

test('navigable pins: real coordinates; a live SOS only with a GPS fix', () => {
  assert.equal(isNavigableVictim({ lat: 6.9, lng: 122, isLive: true, hasGpsFix: true }), true);
  // Heard over Bluetooth: pinned at the rescuer's own position.
  assert.equal(isNavigableVictim({ lat: 6.9, lng: 122, isLive: true, hasGpsFix: false }), false);
  // Logged victim with coordinates.
  assert.equal(isNavigableVictim({ lat: 6.9, lng: 122 }), true);
  assert.equal(isNavigableVictim({ lat: null, lng: null, isLive: true, hasGpsFix: true }), false);
  assert.equal(isNavigableVictim(null), false);
});

test('arrival within 20 m, or within the GPS accuracy when it is larger', () => {
  assert.equal(hasArrived(19.9, 5), true);
  assert.equal(hasArrived(20, null), true);
  assert.equal(hasArrived(21, 10), false);
  assert.equal(hasArrived(30, 35), true);
  assert.equal(hasArrived(Number.NaN, 5), false);
});

// ── Live route line ──────────────────────────────────────────────────────
// Route A -> NORTH (111 m) -> NE corner (110 m east of NORTH).
const NE = { lat: 6.9224, lng: 122.08 };
const PATH = [[A.lat, A.lng], [NORTH.lat, NORTH.lng], [NE.lat, NE.lng]];
const pt = (p) => ({ lat: p[0], lng: p[1] });
const samePoint = (actual, expected, toleranceM, label) =>
  assert.ok(distanceM(pt(actual), expected) <= toleranceM, `${label ?? ''} ${actual} not within ${toleranceM} m of ${JSON.stringify(expected)}`);

test('route line: starts at the rescuer at the route start and ends at the target', () => {
  const line = buildRouteLine(A, PATH, NE);
  samePoint(line[0], A, 0, 'start');
  assert.equal(line.length, 3);
  samePoint(line[1], NORTH, 0.01, 'corner');
  samePoint(line[2], NE, 0.01, 'end');
});

test('route line: points already passed are dropped mid-route', () => {
  // Half way up the first leg.
  const mid = { lat: (A.lat + NORTH.lat) / 2, lng: A.lng };
  const line = buildRouteLine(mid, PATH, NE);
  samePoint(line[0], mid, 0, 'start at the dot');
  assert.equal(line.length, 3);
  samePoint(line[1], NORTH, 0.01, 'next corner');
  // On the second leg: only the rest of it is left.
  const second = { lat: NORTH.lat, lng: NORTH.lng + 40 / 110_400 };
  const rest = buildRouteLine(second, PATH, NE);
  assert.equal(rest.length, 2);
  samePoint(rest[0], second, 0, 'start');
  samePoint(rest[1], NE, 0.01, 'end');
});

test('route line: off the route it goes to the closest route spot first', () => {
  // 20 m west of the first leg's middle.
  const offRoute = { lat: (A.lat + NORTH.lat) / 2, lng: A.lng - 20 / 110_400 };
  const line = buildRouteLine(offRoute, PATH, NE);
  samePoint(line[0], offRoute, 0, 'start');
  samePoint(line[1], { lat: (A.lat + NORTH.lat) / 2, lng: A.lng }, 0.5, 'joins the road');
  samePoint(line[2], NORTH, 0.01, 'corner');
  samePoint(line[line.length - 1], NE, 0.01, 'end');
  assert.equal(line.length, 4);
});

test('route line: a last leg from the road end to a pin off the road', () => {
  // Pin 30 m north of the road end.
  const pin = { lat: NE.lat + 30 / 111_200, lng: NE.lng };
  const line = buildRouteLine(A, PATH, pin);
  assert.equal(line.length, 4);
  samePoint(line[2], NE, 0.01, 'road end');
  samePoint(line[3], pin, 0.01, 'pin');
  // Within 2 m of the road end: no extra leg.
  const close = { lat: NE.lat + 1 / 111_200, lng: NE.lng };
  const short = buildRouteLine(A, PATH, close);
  assert.equal(short.length, 3);
  samePoint(short[2], NE, 0.01, 'road end');
});

test('route line: past the road end it is the straight line to the pin', () => {
  const pin = { lat: NE.lat + 30 / 111_200, lng: NE.lng + 30 / 110_400 };
  const beyond = { lat: NE.lat, lng: NE.lng + 10 / 110_400 };
  const line = buildRouteLine(beyond, PATH, pin);
  assert.equal(line.length, 2);
  samePoint(line[0], beyond, 0, 'start');
  samePoint(line[1], pin, 0, 'pin');
});

test('route line: no route or a one-point route', () => {
  assert.deepEqual(buildRouteLine(A, [], NORTH), [[A.lat, A.lng], [NORTH.lat, NORTH.lng]]);
  assert.deepEqual(buildRouteLine(A, null, NORTH), [[A.lat, A.lng], [NORTH.lat, NORTH.lng]]);
  assert.deepEqual(buildRouteLine(A, [[EAST.lat, EAST.lng]], NORTH), [
    [A.lat, A.lng],
    [EAST.lat, EAST.lng],
    [NORTH.lat, NORTH.lng],
  ]);
  // Standing on the target: still a line (two points), never empty.
  assert.equal(buildRouteLine(A, [], A).length, 2);
});

test('direct line under 60 m; back to the road route only above 90 m', () => {
  assert.equal(CLOSE_DIRECT_M, 60);
  assert.equal(CLOSE_ROAD_M, 90);
  assert.equal(isDirectRange(100, false), false);
  assert.equal(isDirectRange(60, false), false);
  assert.equal(isDirectRange(59.9, false), true);
  assert.equal(isDirectRange(0, false), true);
  // Once direct, it stays direct up to 90 m.
  assert.equal(isDirectRange(75, true), true);
  assert.equal(isDirectRange(90, true), true);
  assert.equal(isDirectRange(90.1, true), false);
  // Walking out and back: road at 75 m stays road.
  assert.equal(isDirectRange(75, false), false);
  // Unknown distance keeps the current mode.
  assert.equal(isDirectRange(null, true), true);
  assert.equal(isDirectRange(Number.NaN, false), false);
});

test('target position stale after 60 s, unknown is not stale', () => {
  assert.equal(isTargetFixStale(NOW - 60_000, NOW), false);
  assert.equal(isTargetFixStale(NOW - 61_000, NOW), true);
  assert.equal(isTargetFixStale(null, NOW), false);
  assert.equal(isTargetFixStale(undefined, NOW), false);
});
