import test from 'node:test';
import assert from 'node:assert/strict';

import { podStoppedHearing, recordPodHearing } from '../src/rescuer/services/podHearing.ts';

const T0 = Date.parse('2026-12-14T00:00:00Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();

/** One pod packet at second `s`; `names` = the SOS phones it hears. */
function pod(s, names, nodeId = 'A1B2C3D4') {
  return {
    nodeId,
    gatewayId: 'BLE-POD-LOCAL',
    bleVictims: names.length,
    nearestVictimId: names[0] ?? '',
    disasterType: names.length ? 'flood' : null,
    receivedAt: at(s),
    victims: names.map((name) => ({ name, disasterType: 'flood', rssi: -60, lastSeenAt: at(s) })),
  };
}

const SOS = { name: 'Juan Dela Cruz', disasterType: 'flood' };

function heard(steps) {
  let log = [];
  for (const [s, pods] of steps) log = recordPodHearing(log, pods, T0 + s * 1000);
  return log;
}

test('the pod that heard the citizen no longer hears them: the SOS was turned off', () => {
  const log = heard([[0, [pod(0, ['Juan'])]], [40, [pod(40, [])]]]);
  assert.equal(podStoppedHearing(SOS, log, [pod(40, [])], T0 + 40_000), true);
});

test('the pod still hears the citizen: still on', () => {
  const log = heard([[0, [pod(0, ['Juan'])]], [40, [pod(40, ['Juan'])]]]);
  assert.equal(podStoppedHearing(SOS, log, [pod(40, ['Juan'])], T0 + 40_000), false);
});

test('a short gap is not enough (the pod names phones in turn)', () => {
  const log = heard([[0, [pod(0, ['Juan'])]], [10, [pod(10, ['Maria'])]]]);
  assert.equal(podStoppedHearing(SOS, log, [pod(10, ['Maria'])], T0 + 10_000), false);
});

test('the pod itself went quiet: unknown, so the SOS stays', () => {
  const log = heard([[0, [pod(0, ['Juan'])]]]);
  assert.equal(podStoppedHearing(SOS, log, [pod(0, [])], T0 + 5 * 60_000), false);
  assert.equal(podStoppedHearing(SOS, log, [], T0 + 60_000), false);
});

test('a pod that never heard the citizen proves nothing', () => {
  const log = heard([[0, [pod(0, ['Juan'], 'AAAA0001')]], [40, [pod(40, [], 'AAAA0001'), pod(40, [], 'BBBB0002')]]]);
  const pods = [pod(40, ['Juan'], 'AAAA0001'), pod(40, [], 'BBBB0002')];
  assert.equal(podStoppedHearing(SOS, recordPodHearing(log, pods, T0 + 40_000), pods, T0 + 40_000), false);
});

test('another citizen with a different SOS type is not mixed up', () => {
  const log = heard([[0, [pod(0, ['Juan'])]], [40, [pod(40, [])]]]);
  assert.equal(podStoppedHearing({ name: 'Juan', disasterType: 'earthquake' }, log, [pod(40, [])], T0 + 40_000), false);
});

test('an old pod naming only the nearest phone still counts', () => {
  const old = (s, name) => ({ ...pod(s, name ? [name] : []), victims: undefined });
  const log = heard([[0, [old(0, 'Juan')]], [40, [old(40, null)]]]);
  assert.equal(podStoppedHearing(SOS, log, [old(40, null)], T0 + 40_000), true);
});

test('heard again after a stop: on again', () => {
  const log = heard([[0, [pod(0, ['Juan'])]], [40, [pod(40, [])]], [80, [pod(80, ['Juan'])]]]);
  assert.equal(podStoppedHearing(SOS, log, [pod(80, ['Juan'])], T0 + 80_000), false);
});
