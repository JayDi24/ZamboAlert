import test from 'node:test';
import assert from 'node:assert/strict';

import { POD_VICTIM_TTL_MS, liveVictims, mergePodVictims } from '../src/rescuer/services/podVictims.ts';

const NOW = Date.parse('2026-12-11T10:00:00Z');
const at = (msAgo) => new Date(NOW - msAgo).toISOString();
const packet = (name, extra = {}) => ({
  bleVictims: 2, nearestVictimId: name, nearestRssi: -60, disasterType: 'flood', receivedAt: at(0), ...extra,
});
const names = (list) => list.map((v) => v.name).sort();

test('two phones named in turn both stay on the list', () => {
  let list = mergePodVictims([], packet('Ana', { disasterType: 'flood', nearestRssi: -55 }), NOW);
  list = mergePodVictims(list, packet('Ben', { disasterType: 'earthquake' }), NOW);
  assert.deepEqual(names(list), ['Ana', 'Ben']);
  assert.equal(list.find((v) => v.name === 'Ana').rssi, -55);
  assert.equal(list.find((v) => v.name === 'Ben').disasterType, 'earthquake');
});

test('a repeated name is refreshed, not added twice', () => {
  let list = mergePodVictims([], packet('Ana'), NOW);
  list = mergePodVictims(list, packet('Ana', { nearestRssi: -40 }), NOW);
  assert.equal(list.length, 1);
  assert.equal(list[0].rssi, -40);
});

test('never more names than the pod hears; the newest are kept', () => {
  let list = mergePodVictims([], packet('Ana', { receivedAt: at(2000) }), NOW);
  list = mergePodVictims(list, packet('Ben', { receivedAt: at(1000) }), NOW);
  list = mergePodVictims(list, packet('Cy', { bleVictims: 2 }), NOW);
  assert.deepEqual(names(list), ['Ben', 'Cy']);
});

test('hearing nobody empties the list', () => {
  const list = mergePodVictims([], packet('Ana'), NOW);
  assert.deepEqual(mergePodVictims(list, packet('', { bleVictims: 0 }), NOW), []);
});

test('an unnamed packet keeps the names already known', () => {
  const list = mergePodVictims([], packet('Ana'), NOW);
  assert.deepEqual(names(mergePodVictims(list, packet(''), NOW)), ['Ana']);
});

test('names not repeated within the TTL drop out', () => {
  const old = [{ name: 'Ana', disasterType: null, rssi: -60, lastSeenAt: at(POD_VICTIM_TTL_MS + 1) }];
  assert.deepEqual(names(mergePodVictims(old, packet('Ben'), NOW)), ['Ben']);
  assert.deepEqual(liveVictims(old, NOW), []);
});

test('liveVictims ignores bad input', () => {
  assert.deepEqual(liveVictims(undefined, NOW), []);
  assert.deepEqual(liveVictims([null, { name: 1 }], NOW), []);
});

test('a named packet with a position stores it on that name', () => {
  const list = mergePodVictims([], packet('Ana', { victimLat: 6.91, victimLng: 122.07, victimAccuracy: 8 }), NOW);
  assert.equal(list[0].lat, 6.91);
  assert.equal(list[0].lng, 122.07);
  assert.equal(list[0].accuracy, 8);
  assert.equal(list[0].locatedAt, at(0));
});

test('a later packet without a position keeps the last known one', () => {
  let list = mergePodVictims([], packet('Ana', { victimLat: 6.91, victimLng: 122.07, victimAccuracy: 8, receivedAt: at(5000) }), NOW);
  list = mergePodVictims(list, packet('Ana', { nearestRssi: -50 }), NOW);
  assert.equal(list[0].rssi, -50);
  assert.equal(list[0].lastSeenAt, at(0));
  assert.equal(list[0].lat, 6.91);
  assert.equal(list[0].accuracy, 8);
  assert.equal(list[0].locatedAt, at(5000));
});

test('a newer position replaces the old one', () => {
  let list = mergePodVictims([], packet('Ana', { victimLat: 6.91, victimLng: 122.07, receivedAt: at(5000) }), NOW);
  list = mergePodVictims(list, packet('Ana', { victimLat: -6.5, victimLng: -122.5, victimAccuracy: null }), NOW);
  assert.equal(list[0].lat, -6.5);
  assert.equal(list[0].lng, -122.5);
  assert.equal(list[0].accuracy, null);
  assert.equal(list[0].locatedAt, at(0));
});

test('a position is not carried past the TTL', () => {
  const old = [{ name: 'Ana', disasterType: 'flood', rssi: -60, lastSeenAt: at(POD_VICTIM_TTL_MS + 1),
    lat: 6.91, lng: 122.07, accuracy: 8, locatedAt: at(POD_VICTIM_TTL_MS + 1) }];
  const list = mergePodVictims(old, packet('Ana'), NOW);
  assert.equal(list.length, 1);
  assert.equal(list[0].lat, null);
  assert.equal(list[0].locatedAt, null);
});

test('positions stay with their own name while the pod takes turns', () => {
  let list = mergePodVictims([], packet('Ana', { victimLat: 6.91, victimLng: 122.07 }), NOW);
  list = mergePodVictims(list, packet('Ben', { victimLat: 7.01, victimLng: 122.2 }), NOW);
  list = mergePodVictims(list, packet('Ana'), NOW);
  assert.equal(list.find((v) => v.name === 'Ana').lat, 6.91);
  assert.equal(list.find((v) => v.name === 'Ben').lat, 7.01);
});
