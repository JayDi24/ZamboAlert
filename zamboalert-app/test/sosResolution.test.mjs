import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SOS_RESOLVED_TTL_MS,
  SOS_STATUS_TTL_MS,
  addResolved,
  applySosAnswer,
  buildVictimStatusPayload,
  clearSosStatus,
  findSosStatus,
  isSosResolved,
  parseResolved,
  parseStatusMarks,
  pruneMarks,
  setSosStatus,
  situationLabel,
} from '../src/rescuer/services/sosResolution.ts';

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

const serverSos = {
  id: 'sos-1',
  serverSosId: 'sos-1',
  matchName: 'Jacob Caleb',
  matchType: 'flood',
  createdAt: iso(NOW - HOUR),
};
const podSos = { id: 'LIVE-POD1-Jacob', serverSosId: null, matchName: 'Jacob', matchType: 'flood' };
const bleSos = { id: 'BLE-ab', serverSosId: null, matchName: 'Jaco', matchType: null };
const otherSos = { id: 'sos-2', serverSosId: 'sos-2', matchName: 'Ana', matchType: 'flood', createdAt: iso(NOW - HOUR) };

test('hide rule: a closed SOS hides by id', () => {
  const resolved = addResolved([], serverSos, NOW);
  assert.equal(isSosResolved(serverSos, resolved, NOW + 1000), true);
  assert.equal(isSosResolved(otherSos, resolved, NOW + 1000), false);
});

test('hide rule: the same citizen arriving by pod or Bluetooth hides too', () => {
  const resolved = addResolved([], serverSos, NOW);
  assert.equal(isSosResolved(podSos, resolved, NOW + 1000), true);
  assert.equal(isSosResolved(bleSos, resolved, NOW + 1000), true);
  // Closed from a pod entry: the server entry for the same citizen hides as well.
  const fromPod = addResolved([], podSos, NOW);
  assert.equal(isSosResolved(serverSos, fromPod, NOW + 1000), true);
});

test('hide rule: a nameless pod SOS still hides by its entry id', () => {
  const nameless = { id: 'LIVE-POD2', serverSosId: null, matchName: '', matchType: null };
  const resolved = addResolved([], nameless, NOW);
  assert.equal(isSosResolved(nameless, resolved, NOW + 1000), true);
  assert.equal(isSosResolved({ ...nameless, id: 'LIVE-POD3' }, resolved, NOW + 1000), false);
});

test('hide rule: entries expire after 6 h', () => {
  const resolved = addResolved([], serverSos, NOW);
  assert.equal(isSosResolved(serverSos, resolved, NOW + SOS_RESOLVED_TTL_MS - 1), true);
  assert.equal(isSosResolved(serverSos, resolved, NOW + SOS_RESOLVED_TTL_MS), false);
  assert.deepEqual(pruneMarks(resolved, NOW + SOS_RESOLVED_TTL_MS, SOS_RESOLVED_TTL_MS), []);
});

test('hide rule: a server SOS sent after the mark is a new SOS and shows', () => {
  const resolved = addResolved([], serverSos, NOW);
  const again = { ...serverSos, id: 'sos-9', serverSosId: 'sos-9', createdAt: iso(NOW + 5 * 60_000) };
  assert.equal(isSosResolved(again, resolved, NOW + 10 * 60_000), false);
  // Same id but created before the mark: still hidden.
  assert.equal(isSosResolved({ ...serverSos, createdAt: iso(NOW - 1) }, resolved, NOW + 1000), true);
  // Same id with the server clock ahead of the phone: still hidden.
  assert.equal(isSosResolved({ ...serverSos, createdAt: iso(NOW + 60_000) }, resolved, NOW + 1000), true);
});

test('hide rule: another server SOS with the same name is another citizen and shows', () => {
  const resolved = addResolved([], serverSos, NOW);
  const namesake = { ...serverSos, id: 'sos-3', serverSosId: 'sos-3', createdAt: iso(NOW - 2 * HOUR) };
  assert.equal(isSosResolved(namesake, resolved, NOW + 1000), false);
  const marks = setSosStatus([], serverSos, 'trapped', NOW);
  assert.equal(findSosStatus(namesake, marks, NOW + 1000), null);
});

test('status override: found by id or by the same citizen, newest wins', () => {
  let marks = setSosStatus([], serverSos, 'injured', NOW);
  assert.equal(findSosStatus(serverSos, marks, NOW + 1000), 'injured');
  assert.equal(findSosStatus(podSos, marks, NOW + 1000), 'injured');
  assert.equal(findSosStatus(otherSos, marks, NOW + 1000), null);
  marks = setSosStatus(marks, serverSos, 'trapped', NOW + 2000);
  assert.equal(marks.length, 1, 'replaces the earlier status for the same SOS');
  assert.equal(findSosStatus(serverSos, marks, NOW + 3000), 'trapped');
  // A pod entry set later wins over the server entry's status.
  marks = setSosStatus(marks, podSos, 'lost or unable to move', NOW + 4000);
  assert.equal(findSosStatus(serverSos, marks, NOW + 5000), 'lost or unable to move');
});

test('status override: expires, ignores a newer server SOS, and clears', () => {
  const marks = setSosStatus([], serverSos, 'injured', NOW);
  assert.equal(findSosStatus(serverSos, marks, NOW + SOS_STATUS_TTL_MS), null);
  const again = { ...serverSos, id: 'sos-9', serverSosId: 'sos-9', createdAt: iso(NOW + 1000) };
  assert.equal(findSosStatus(again, marks, NOW + 2000), null);
  assert.deepEqual(clearSosStatus(marks, podSos), []);
});

test('stored lists: damaged entries and safe statuses are skipped', () => {
  const good = { entryId: 'sos-1', sosId: 'sos-1', matchName: 'Jacob', matchType: 'flood', at: NOW };
  assert.deepEqual(parseResolved([good, null, { entryId: '', at: NOW }, { entryId: 'x', at: 'later' }]), [good]);
  assert.deepEqual(parseResolved('nope'), []);
  assert.deepEqual(
    parseStatusMarks([{ ...good, status: 'trapped' }, { ...good, status: 'safe' }, { ...good }]),
    [{ ...good, status: 'trapped' }],
  );
});

test('an unchecked SOS reads SOS · NOT CHECKED', () => {
  assert.equal(situationLabel('SOS'), 'SOS · NOT CHECKED');
  assert.equal(situationLabel('trapped'), 'TRAPPED');
  assert.equal(situationLabel(null), '');
});

const RESCUER = { lat: 6.92, lng: 122.08 };

test('payload: a server SOS sends sos_id and the pin position', () => {
  const victim = {
    ...serverSos, label: 'Jacob Caleb (FLOOD)', isLive: true, disasterType: 'flood',
    lat: 6.9, lng: 122.0, hasGpsFix: true,
  };
  const payload = buildVictimStatusPayload(victim, 'safe', RESCUER);
  assert.equal(payload.log_type, 'victim_update');
  assert.equal(payload.victim_label, 'Jacob Caleb');
  assert.equal(payload.victim_status, 'safe');
  assert.equal(payload.disaster_type, 'flood');
  assert.equal(payload.sos_id, 'sos-1');
  assert.equal(payload.sos_match_name, undefined);
  assert.equal(payload.latitude, 6.9);
  assert.equal(payload.longitude, 122.0);
  assert.match(payload.message, /Jacob Caleb · Status: SAFE · Disaster Area: FLOOD/);
});

test('payload: a pod or Bluetooth SOS sends its name and type, at the rescuer GPS', () => {
  const victim = {
    ...podSos, label: 'Jacob (FLOOD)', isLive: true, disasterType: 'flood',
    lat: 6.95, lng: 122.05, hasGpsFix: false,
  };
  const payload = buildVictimStatusPayload(victim, 'injured', RESCUER, { notes: ' leg wound ' });
  assert.equal(payload.sos_id, undefined);
  assert.equal(payload.sos_match_name, 'Jacob');
  assert.equal(payload.sos_match_type, 'flood');
  assert.equal(payload.latitude, RESCUER.lat);
  assert.equal(payload.longitude, RESCUER.lng);
  assert.equal(payload.notes, 'leg wound');
  // No rescuer GPS either: no position at all.
  const none = buildVictimStatusPayload({ ...victim, matchType: null }, 'trapped', null);
  assert.equal(none.latitude, undefined);
  assert.equal(none.sos_match_type, undefined);
});

test('payload: a victim logged on this phone carries no SOS fields', () => {
  const payload = buildVictimStatusPayload(
    { id: 'V-001', label: 'JUAN', lat: 6.9, lng: 122, disasterType: '' },
    'safe',
    RESCUER,
  );
  assert.equal(payload.victim_label, 'JUAN');
  assert.equal(payload.sos_id, undefined);
  assert.equal(payload.sos_match_name, undefined);
  assert.equal(payload.disaster_type, undefined);
  assert.equal(payload.latitude, 6.9);
});

test('server answer: a confirmed close pins the mark to the closed SOS id', () => {
  const marks = addResolved([], podSos, NOW);
  const next = applySosAnswer(marks, { entryId: podSos.id, at: NOW }, ['sos-1']);
  assert.equal(next.length, 1);
  assert.equal(next[0].sosId, 'sos-1');
  // A namesake server SOS is no longer hidden by name.
  const namesake = { id: 'sos-9', serverSosId: 'sos-9', matchName: 'Jacobo', matchType: 'flood', createdAt: iso(NOW - HOUR) };
  assert.equal(isSosResolved(namesake, marks, NOW + 1000), true);
  assert.equal(isSosResolved(namesake, next, NOW + 1000), false);
  assert.equal(isSosResolved(serverSos, next, NOW + 1000), true);
});

test('server answer: nothing closed removes the mark, so the SOS shows again', () => {
  const marks = addResolved(addResolved([], otherSos, NOW - 1000), podSos, NOW);
  const next = applySosAnswer(marks, { entryId: podSos.id, at: NOW }, []);
  assert.equal(next.length, 1);
  assert.equal(next[0].entryId, otherSos.id);
  assert.equal(isSosResolved(podSos, next, NOW + 1000), false);
});

test('server answer: none (older server) or an unknown mark changes nothing', () => {
  const marks = addResolved([], podSos, NOW);
  assert.deepEqual(applySosAnswer(marks, { entryId: podSos.id, at: NOW }, null), marks);
  assert.deepEqual(applySosAnswer(marks, { entryId: podSos.id, at: NOW - 5 }, []), marks);
});
