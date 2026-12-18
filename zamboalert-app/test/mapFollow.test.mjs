import test from 'node:test';
import assert from 'node:assert/strict';

import {
  APPROACH_M,
  APPROACH_MIN_ZOOM,
  APPROACH_RESET_M,
  FOLLOW_MIN_INTERVAL_MS,
  approachZoom,
  followDecision,
  nextConeAngle,
  shortestAngleDelta,
} from '../src/rescuer/services/mapFollow.ts';

const A = { lat: 6.9214, lng: 122.079 };
// ~11 m north of A (1e-4 deg latitude).
const A_11M = { lat: 6.9215, lng: 122.079 };
// ~1 m north of A.
const A_1M = { lat: 6.92141, lng: 122.079 };

test('followDecision: first move goes at once', () => {
  assert.deepEqual(followDecision({ now: 1000, pos: A, lastMove: null }), { kind: 'move' });
});

test('followDecision: no valid position never moves the camera', () => {
  for (const pos of [null, undefined, { lat: NaN, lng: 1 }, { lat: 91, lng: 0 }, { lat: 0, lng: 200 }]) {
    assert.deepEqual(followDecision({ now: 1000, pos, lastMove: null }), { kind: 'skip' });
  }
});

test('followDecision: under 3 m since the last move does nothing (standing still)', () => {
  const lastMove = { at: 0, pos: A };
  assert.deepEqual(followDecision({ now: 5000, pos: A, lastMove }), { kind: 'skip' });
  assert.deepEqual(followDecision({ now: 5000, pos: A_1M, lastMove }), { kind: 'skip' });
});

test('followDecision: moved 3 m or more but within 1 s waits for the rest of the second', () => {
  const lastMove = { at: 10_000, pos: A };
  assert.deepEqual(followDecision({ now: 10_400, pos: A_11M, lastMove }), { kind: 'wait', ms: 600 });
  assert.deepEqual(followDecision({ now: 10_000 + FOLLOW_MIN_INTERVAL_MS, pos: A_11M, lastMove }), {
    kind: 'move',
  });
});

test('followDecision: held until the route fit is done', () => {
  assert.deepEqual(followDecision({ now: 1000, pos: A, lastMove: null, notBefore: 1900 }), { kind: 'wait', ms: 900 });
  assert.deepEqual(followDecision({ now: 1900, pos: A, lastMove: null, notBefore: 1900 }), { kind: 'move' });
});

test('followDecision: a clock that went back does not block moves', () => {
  assert.deepEqual(followDecision({ now: 500, pos: A_11M, lastMove: { at: 10_000, pos: A } }), { kind: 'move' });
});

test('approachZoom: far away keeps the zoom', () => {
  assert.deepEqual(approachZoom(400, 14, false), { zoom: null, applied: false });
  assert.deepEqual(approachZoom(APPROACH_M + 10, 14, false), { zoom: null, applied: false });
});

test('approachZoom: under 150 m zooms in to 17 once', () => {
  assert.deepEqual(approachZoom(120, 14, false), { zoom: APPROACH_MIN_ZOOM, applied: true });
  // Later moves in the same approach keep whatever zoom the user chose.
  assert.deepEqual(approachZoom(80, 14, true), { zoom: null, applied: true });
});

test('approachZoom: already at 17 or closer in keeps the zoom', () => {
  assert.deepEqual(approachZoom(120, 18, false), { zoom: null, applied: true });
  assert.deepEqual(approachZoom(120, 17, false), { zoom: null, applied: true });
});

test('approachZoom: unknown zoom still zooms to 17', () => {
  assert.deepEqual(approachZoom(100, null, false), { zoom: APPROACH_MIN_ZOOM, applied: true });
});

test('approachZoom: between 150 m and 250 m keeps the used-up approach', () => {
  assert.deepEqual(approachZoom(200, 14, true), { zoom: null, applied: true });
  assert.deepEqual(approachZoom(APPROACH_RESET_M + 1, 14, true), { zoom: null, applied: false });
});

test('approachZoom: invalid distance changes nothing', () => {
  assert.deepEqual(approachZoom(null, 14, true), { zoom: null, applied: true });
  assert.deepEqual(approachZoom(NaN, 14, false), { zoom: null, applied: false });
});

test('shortestAngleDelta goes the short way round', () => {
  assert.equal(shortestAngleDelta(350, 10), 20);
  assert.equal(shortestAngleDelta(10, 350), -20);
  assert.equal(shortestAngleDelta(0, 180), 180);
  assert.equal(shortestAngleDelta(720 + 359, 1), 2);
  assert.equal(shortestAngleDelta(90, 90), 0);
});

test('nextConeAngle: null heading shows the plain dot', () => {
  assert.equal(nextConeAngle(45, null), null);
  assert.equal(nextConeAngle(45, NaN), null);
});

test('nextConeAngle: first heading is used as is, normalised', () => {
  assert.equal(nextConeAngle(null, 90), 90);
  assert.equal(nextConeAngle(null, -90), 270);
  assert.equal(nextConeAngle(null, 370), 10);
});

test('nextConeAngle: ignores changes under 5 degrees', () => {
  assert.equal(nextConeAngle(90, 93), 90);
  assert.equal(nextConeAngle(358, 1), 358);
  assert.equal(nextConeAngle(90, 96), 96);
});

test('nextConeAngle: crosses 359 -> 0 forward, not back round', () => {
  assert.equal(nextConeAngle(350, 10), 370);
  assert.equal(nextConeAngle(370, 340), 340);
  assert.equal(nextConeAngle(10, 340), -20);
});

test('facing-up map: turns on the first heading, then on 8 degrees or more, at most every 0.5 s', async () => {
  const { facingTurnDecision } = await import('../src/rescuer/services/mapFollow.ts');
  assert.equal(facingTurnDecision({ now: 0, heading: null, lastBearing: null, lastAt: 0 }), false);
  assert.equal(facingTurnDecision({ now: 0, heading: 90, lastBearing: null, lastAt: 0 }), true);
  assert.equal(facingTurnDecision({ now: 10_000, heading: 95, lastBearing: 90, lastAt: 0 }), false, 'under 8 degrees');
  assert.equal(facingTurnDecision({ now: 300, heading: 120, lastBearing: 90, lastAt: 0 }), false, 'too soon');
  assert.equal(facingTurnDecision({ now: 600, heading: 120, lastBearing: 90, lastAt: 0 }), true);
  assert.equal(facingTurnDecision({ now: 600, heading: 2, lastBearing: 355, lastAt: 0 }), false, '7 degrees across north');
  assert.equal(facingTurnDecision({ now: 600, heading: 5, lastBearing: 355, lastAt: 0 }), true, '10 degrees across north');
});

test('cone on the screen: the heading minus the map bearing', async () => {
  const { coneScreenAngle } = await import('../src/rescuer/services/mapFollow.ts');
  assert.equal(coneScreenAngle(null, 0), null);
  assert.equal(coneScreenAngle(90, 0), 90);
  assert.equal(coneScreenAngle(90, 90), 0, 'facing up: the cone points up');
  assert.equal(coneScreenAngle(10, 350), 20);
  assert.equal(coneScreenAngle(350, 10), 340);
  assert.equal(coneScreenAngle(45, NaN), 45);
});
