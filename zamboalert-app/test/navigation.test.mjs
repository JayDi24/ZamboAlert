import test from 'node:test';
import assert from 'node:assert/strict';

import {
  bearingDeg,
  compassLabel,
  distanceM,
  distanceToPolylineM,
  formatDistance,
  formatEta,
  hasArrived,
  isNavigableVictim,
  osrmRouteUrl,
  parseOsrmRoute,
  pickHeading,
  remainingRoadM,
  remainingRouteM,
  scaledRouteEtaS,
  shouldReroute,
  straightEtaS,
  STATUS_REACH_M,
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

test('heading: GPS heading when moving fast enough', () => {
  assert.equal(pickHeading({ fix: { ...A, heading: 123, speed: 1.2 }, compass: 10, previous: 50 }), 123);
  assert.equal(pickHeading({ fix: { ...A, heading: 370, speed: 0.7 } }), 10);
});

test('heading: compass when the GPS speed is too low or its heading invalid', () => {
  assert.equal(pickHeading({ fix: { ...A, heading: 123, speed: 0.5 }, compass: 200 }), 200);
  assert.equal(pickHeading({ fix: { ...A, heading: -1, speed: 2 }, compass: 200 }), 200);
  assert.equal(pickHeading({ fix: { ...A, heading: null, speed: null }, compass: 200, lastFix: NORTH }), 200);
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

test('reroute: off route by more than 40 m', () => {
  const off = { lat: 6.9219, lng: 122.079 + 45 / 110_400 };
  const on = { lat: 6.9219, lng: 122.079 + 35 / 110_400 };
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 20_000, position: off, route: ROUTE }), true);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 20_000, position: on, route: ROUTE }), false);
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

test('reach for the status tap: 30 m, or the GPS accuracy when it is larger', () => {
  assert.equal(hasArrived(29, 5, STATUS_REACH_M), true);
  assert.equal(hasArrived(31, 10, STATUS_REACH_M), false);
  assert.equal(hasArrived(40, 45, STATUS_REACH_M), true);
});
