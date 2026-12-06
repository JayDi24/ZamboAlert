import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SIGNAL_HISTORY_MAX,
  SIGNAL_HISTORY_MS,
  addRssiSample,
  pulseIntervalMs,
  rssiTrend,
  signalBand,
  smoothRssi,
} from '../src/rescuer/services/signalTrend.ts';

const NOW = 1_800_000_000_000;

/** Readings every 100 ms (a fast scan) from `from` ms ago up to now. */
function walk(rssiAt, fromMsAgo = 6_000, stepMs = 100) {
  let samples = [];
  for (let ago = fromMsAgo; ago >= 0; ago -= stepMs) {
    samples = addRssiSample(samples, rssiAt(ago), NOW - ago);
  }
  return samples;
}

test('the shown strength is the average of the last two seconds', () => {
  // Noise alternates -60 / -70 around -65.
  let i = 0;
  const samples = walk(() => (i++ % 2 === 0 ? -60 : -70));
  assert.equal(smoothRssi(samples, NOW), -65);
});

test('with no recent reading the newest one is shown; none at all gives null', () => {
  const samples = addRssiSample([], -72, NOW - 5_000);
  assert.equal(smoothRssi(samples, NOW), -72);
  assert.equal(smoothRssi([], NOW), null);
});

test('walking toward the citizen reads as closer', () => {
  // Signal rises 2 dB per second: -80 six seconds ago, -68 now.
  const samples = walk((ago) => -68 - (ago / 1000) * 2);
  assert.equal(rssiTrend(samples, NOW), 'closer');
});

test('walking away reads as farther', () => {
  const samples = walk((ago) => -80 + (ago / 1000) * 2);
  assert.equal(rssiTrend(samples, NOW), 'farther');
});

test('standing still with noisy readings reads as steady, not closer or farther', () => {
  let i = 0;
  const noise = [-64, -71, -66, -69, -62, -73, -67, -68];
  const samples = walk(() => noise[i++ % noise.length]);
  assert.equal(rssiTrend(samples, NOW), 'steady');
});

test('no trend until both windows have enough readings', () => {
  // Only the last second heard: nothing to compare with.
  assert.equal(rssiTrend(walk(() => -65, 1_000), NOW), null);
  // A slow scan: one reading every 5 s.
  assert.equal(rssiTrend(walk(() => -65, 6_000, 5_000), NOW), null);
  assert.equal(rssiTrend([], NOW), null);
});

test('old and invalid readings are dropped and the history is capped', () => {
  let samples = addRssiSample([], -60, NOW - SIGNAL_HISTORY_MS - 1);
  samples = addRssiSample(samples, -65, NOW);
  assert.deepEqual(samples, [{ t: NOW, rssi: -65 }]);
  for (const bad of [Number.NaN, 0, 5, -127, -200]) {
    assert.equal(addRssiSample([], bad, NOW).length, 0);
  }
  assert.ok(walk(() => -65, 7_000, 10).length <= SIGNAL_HISTORY_MAX);
});

test('strength bands match the radar labels', () => {
  assert.equal(signalBand(-55), 'very_close');
  assert.equal(signalBand(-60), 'very_close');
  assert.equal(signalBand(-61), 'nearby');
  assert.equal(signalBand(-78), 'nearby');
  assert.equal(signalBand(-79), 'far');
});

test('vibration pulses faster as the signal gets stronger, none when far', () => {
  assert.equal(pulseIntervalMs(-55), 600);
  assert.equal(pulseIntervalMs(-65), 1_200);
  assert.equal(pulseIntervalMs(-75), 2_400);
  assert.equal(pulseIntervalMs(-85), null);
  assert.equal(pulseIntervalMs(null), null);
  assert.ok(pulseIntervalMs(-55) < pulseIntervalMs(-65));
});
