import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CLOSE_RANGE_COLORS,
  CLOSE_RANGE_RADIUS_M,
  CLOSE_RANGE_UNKNOWN_RADIUS_M,
  CLOSE_RING_MIN_PX,
  closeRingRadiusExpression,
  closeRangeBand,
  closeRangeColor,
  closeRangeGuide,
  closeRangeRadiusM,
  closeRangeTrendLabel,
  isCloseRangeTarget,
} from '../src/rescuer/services/closeRange.ts';

test('a live SOS heard directly with no GPS fix gets the close-range guide', () => {
  assert.equal(isCloseRangeTarget({ isLive: true, signalSource: 'direct', hasGpsFix: false }), true);
});

test('the guide stops once the citizen (or a pod) has a GPS fix', () => {
  assert.equal(isCloseRangeTarget({ isLive: true, signalSource: 'direct', hasGpsFix: true }), false);
});

test('pod-only and not-live entries never get the close-range guide', () => {
  assert.equal(isCloseRangeTarget({ isLive: true, signalSource: 'pod', hasGpsFix: false }), false);
  assert.equal(isCloseRangeTarget({ isLive: true, hasGpsFix: false }), false);
  assert.equal(isCloseRangeTarget({ isLive: false, signalSource: 'direct', hasGpsFix: false }), false);
  assert.equal(isCloseRangeTarget(null), false);
  assert.equal(isCloseRangeTarget(undefined), false);
});

test('ring radius follows the signal bands: stronger is smaller', () => {
  assert.equal(closeRangeGuide(-50, null).radiusM, CLOSE_RANGE_RADIUS_M.very_close);
  assert.equal(closeRangeGuide(-60, null).radiusM, CLOSE_RANGE_RADIUS_M.very_close);
  assert.equal(closeRangeGuide(-61, null).radiusM, CLOSE_RANGE_RADIUS_M.nearby);
  assert.equal(closeRangeGuide(-78, null).radiusM, CLOSE_RANGE_RADIUS_M.nearby);
  assert.equal(closeRangeGuide(-79, null).radiusM, CLOSE_RANGE_RADIUS_M.far);
  assert.ok(CLOSE_RANGE_RADIUS_M.very_close < CLOSE_RANGE_RADIUS_M.nearby);
  assert.ok(CLOSE_RANGE_RADIUS_M.nearby < CLOSE_RANGE_RADIUS_M.far);
});

test('no strength reading: widest ring, no band, no pulse', () => {
  for (const rssi of [null, undefined, NaN, 0, 5]) {
    const g = closeRangeGuide(rssi, null);
    assert.equal(g.band, null);
    assert.equal(g.radiusM, CLOSE_RANGE_UNKNOWN_RADIUS_M);
    assert.equal(g.pulseMs, null);
  }
  assert.equal(closeRangeBand(null), null);
  assert.equal(closeRangeRadiusM(null), CLOSE_RANGE_UNKNOWN_RADIUS_M);
});

test('trend colours: warmer green, colder amber, steady or unknown blue', () => {
  assert.equal(closeRangeColor('closer'), CLOSE_RANGE_COLORS.closer);
  assert.equal(closeRangeColor('farther'), CLOSE_RANGE_COLORS.farther);
  assert.equal(closeRangeColor('steady'), CLOSE_RANGE_COLORS.steady);
  assert.equal(closeRangeColor(null), CLOSE_RANGE_COLORS.steady);
  assert.equal(closeRangeColor(undefined), CLOSE_RANGE_COLORS.steady);
});

test('trend words for the card', () => {
  assert.equal(closeRangeTrendLabel('closer'), 'getting warmer');
  assert.equal(closeRangeTrendLabel('farther'), 'getting colder');
  assert.equal(closeRangeTrendLabel('steady'), 'steady');
  assert.equal(closeRangeTrendLabel(null), 'reading signal');
});

test('card line names the band approximately and the trend', () => {
  assert.equal(closeRangeGuide(-70, 'closer').line, 'Close range · nearby (~15 m) · getting warmer');
  assert.equal(closeRangeGuide(-55, 'farther').line, 'Close range · very close (~5 m) · getting colder');
  assert.equal(closeRangeGuide(-90, 'steady').line, 'Close range · weak / far (~40 m) · steady');
  assert.equal(closeRangeGuide(null, null).line, 'Close range · signal not read yet · reading signal');
});

test('ring radius expression: true to the ground, never under the minimum', () => {
  const expr = closeRingRadiusExpression(20);
  assert.deepEqual(expr.slice(0, 3), ['interpolate', ['exponential', 2], ['zoom']]);
  const stops = expr.slice(3);
  assert.equal(stops.length, 50);
  assert.equal(stops[0], 0);
  assert.deepEqual(stops[1], ['max', ['*', ['get', 'r0'], 1], 20]);
  assert.equal(stops[48], 24);
  assert.deepEqual(stops[49], ['max', ['*', ['get', 'r0'], 2 ** 24], 20]);
  assert.deepEqual(closeRingRadiusExpression()[4], ['max', ['*', ['get', 'r0'], 1], CLOSE_RING_MIN_PX]);
});

test('ring pulses faster when the signal is stronger, not at all when weak', () => {
  const close = closeRangeGuide(-55, null).pulseMs;
  const near = closeRangeGuide(-75, null).pulseMs;
  assert.ok(close !== null && near !== null && close < near);
  assert.equal(closeRangeGuide(-90, null).pulseMs, null);
});
