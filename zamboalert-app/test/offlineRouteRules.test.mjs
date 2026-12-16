import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OFFLINE_REROUTE_MIN_INTERVAL_MS,
  rerouteReason,
  shouldRecomputeOfflineRoute,
  shouldReroute,
} from '../src/rescuer/services/navigation.ts';

const A = { lat: 6.9214, lng: 122.079 };
const NORTH = { lat: 6.9234, lng: 122.079 };
const NOW = 1_800_000_000_000;
const ROUTE = { coords: [[A.lat, A.lng], [NORTH.lat, NORTH.lng]], fetchedAt: NOW - 10_000, target: NORTH };
const OFF = { lat: 6.9219, lng: 122.079 + 60 / 110_400 }; // ~60 m east of the route
const MOVED = { lat: NORTH.lat + 50 / 111_200, lng: NORTH.lng }; // target ~50 m north

test('rerouteReason: each reason, and null while the route fits', () => {
  assert.equal(rerouteReason({ now: NOW, position: A, route: null }), 'no-route');
  assert.equal(rerouteReason({ now: NOW, position: A, route: { ...ROUTE, coords: [[A.lat, A.lng]] } }), 'no-route');
  assert.equal(rerouteReason({ now: NOW, position: OFF, route: ROUTE }), 'off-route');
  assert.equal(rerouteReason({ now: NOW, position: OFF, route: ROUTE, accuracy: 80 }), null);
  assert.equal(rerouteReason({ now: NOW, position: A, route: { ...ROUTE, fetchedAt: NOW - 61_000 } }), 'too-old');
  assert.equal(rerouteReason({ now: NOW, position: A, route: ROUTE, target: MOVED }), 'target-moved');
  assert.equal(rerouteReason({ now: NOW, position: A, route: ROUTE, target: NORTH }), null);
});

test('rerouteReason: nothing without a valid position', () => {
  assert.equal(rerouteReason({ now: NOW, position: null, route: null }), null);
  assert.equal(rerouteReason({ now: NOW, position: { lat: Number.NaN, lng: 1 }, route: null }), null);
});

test('shouldReroute keeps its 8 s / 15 s request spacing on top of rerouteReason', () => {
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 7_999, position: OFF, route: ROUTE }), false);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 8_000, position: OFF, route: ROUTE }), true);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 14_999, position: A, route: null }), false);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: NOW - 15_000, position: A, route: null }), true);
  assert.equal(shouldReroute({ now: NOW, lastAttemptAt: null, position: A, route: ROUTE, target: NORTH }), false);
});

test('offline recompute: any reroute reason, at most once per 3 s, no 15 s spacing', () => {
  assert.equal(OFFLINE_REROUTE_MIN_INTERVAL_MS, 3_000);
  // No route yet: right away.
  assert.equal(shouldRecomputeOfflineRoute({ now: NOW, lastAttemptAt: null, position: A, route: null }), true);
  // 3 s after the last local try (the online rule would still wait 15 s).
  assert.equal(shouldRecomputeOfflineRoute({ now: NOW, lastAttemptAt: NOW - 2_999, position: A, route: null }), false);
  assert.equal(shouldRecomputeOfflineRoute({ now: NOW, lastAttemptAt: NOW - 3_000, position: A, route: null }), true);
  // Off route, target moved, too old.
  assert.equal(shouldRecomputeOfflineRoute({ now: NOW, lastAttemptAt: NOW - 3_000, position: OFF, route: ROUTE }), true);
  assert.equal(
    shouldRecomputeOfflineRoute({ now: NOW, lastAttemptAt: NOW - 3_000, position: A, route: ROUTE, target: MOVED }),
    true,
  );
  assert.equal(
    shouldRecomputeOfflineRoute({ now: NOW, lastAttemptAt: NOW - 3_000, position: A, route: { ...ROUTE, fetchedAt: NOW - 61_000 } }),
    true,
  );
});

test('offline recompute: never while the route fits, never without a position', () => {
  assert.equal(
    shouldRecomputeOfflineRoute({ now: NOW, lastAttemptAt: NOW - 60_000, position: A, route: ROUTE, target: NORTH }),
    false,
  );
  assert.equal(shouldRecomputeOfflineRoute({ now: NOW, lastAttemptAt: null, position: null, route: null }), false);
});
