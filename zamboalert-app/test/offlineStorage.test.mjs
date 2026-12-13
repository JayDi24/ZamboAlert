import test from 'node:test';
import assert from 'node:assert/strict';

import { CHUNK_CHARS, MAX_CHUNKS, joinChunks, splitChunks, toAsciiJson } from '../src/services/storeChunks.ts';
import { parseSavedSos, SAVED_SOS_MAX_AGE_MS } from '../src/services/savedSos.ts';
import { sha256, utf8 } from '../src/services/sha256.ts';
import {
  addToOutbox,
  afterSend,
  newLogClientId,
  OUTBOX_MAX,
  parseOutbox,
  removeFromOutbox,
  storeKeyFor,
} from '../src/rescuer/services/logOutbox.ts';
import { parseSavedAssignmentState } from '../src/rescuer/services/assignmentQueue.ts';

// ── storeChunks ─────────────────────────────────────────────────────────────

test('stored JSON is pure ASCII and round-trips non-ASCII text', () => {
  const value = { name: 'Peña Ñino', emoji: 'SOS 🚨', n: 3 };
  const text = toAsciiJson(value);
  assert.match(text, /^[\x00-\x7e]*$/);
  assert.deepEqual(JSON.parse(text), value);
});

test('large values split into pieces that join back', () => {
  const value = Array.from({ length: 300 }, (_, i) => ({ id: `log_${i}`, message: 'Casualties recorded for Flood: 2' }));
  const chunks = splitChunks(toAsciiJson(value));
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= CHUNK_CHARS));
  assert.deepEqual(joinChunks(chunks), value);
});

test('a missing or damaged piece reads as nothing', () => {
  const chunks = splitChunks(toAsciiJson({ a: 'x'.repeat(4000) }));
  assert.equal(joinChunks([chunks[0], null, chunks[2]]), null);
  assert.equal(joinChunks([chunks[0]]), null);
  assert.equal(joinChunks([]), null);
});

test('values too large for the phone store are refused', () => {
  assert.equal(splitChunks('x'.repeat(CHUNK_CHARS * MAX_CHUNKS + 1)), null);
  assert.equal(splitChunks('x'.repeat(CHUNK_CHARS * MAX_CHUNKS)).length, MAX_CHUNKS);
});

// ── savedSos ────────────────────────────────────────────────────────────────

const NOW = 1_800_000_000_000;
const sos = (over = {}) => ({
  v: 1, userId: 'u1', type: 'flood', clientId: 'phone-abc', startedAt: NOW - 60_000,
  sosId: 'sos-1', ownerKey: 'key-1', ...over,
});

test('an SOS saved by this user within a day is resumed with its server id', () => {
  assert.deepEqual(parseSavedSos(sos(), 'u1', NOW), { ...sos(), beaconSession: null });
});

test('a resumed SOS keeps its beacon session byte; a bad one is dropped', () => {
  assert.equal(parseSavedSos(sos({ beaconSession: 0xa1 }), 'u1', NOW).beaconSession, 0xa1);
  assert.equal(parseSavedSos(sos({ beaconSession: 12 }), 'u1', NOW).beaconSession, null);
});

test('an SOS saved before reaching the server resumes without an id', () => {
  const parsed = parseSavedSos(sos({ sosId: null, ownerKey: null }), 'u1', NOW);
  assert.equal(parsed.sosId, null);
  assert.equal(parsed.ownerKey, null);
  // An id without its key cannot be used.
  assert.equal(parseSavedSos(sos({ ownerKey: null }), 'u1', NOW).sosId, null);
});

test('another account, an old SOS, or a damaged record is not resumed', () => {
  assert.equal(parseSavedSos(sos(), 'u2', NOW), null);
  assert.equal(parseSavedSos(sos(), null, NOW), null);
  assert.equal(parseSavedSos(sos({ startedAt: NOW - SAVED_SOS_MAX_AGE_MS - 1 }), 'u1', NOW), null);
  assert.equal(parseSavedSos(sos({ type: 'fire' }), 'u1', NOW), null);
  assert.equal(parseSavedSos(sos({ clientId: '' }), 'u1', NOW), null);
  assert.equal(parseSavedSos(sos({ v: 2 }), 'u1', NOW), null);
  assert.equal(parseSavedSos('junk', 'u1', NOW), null);
});

// ── sha256 ──────────────────────────────────────────────────────────────────

test('sha256 matches the standard test vectors', () => {
  assert.equal(sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('utf8 encodes non-ASCII text like the standard encoder', () => {
  for (const text of ['Peña', 'ñ€𝄞', 'plain']) {
    const expected = Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join('');
    assert.equal(utf8(text), expected);
  }
});

// ── rescuer log outbox ──────────────────────────────────────────────────────

const entry = (id, over = {}) => ({
  clientId: id,
  recordedAt: '2026-12-06T10:00:00.000Z',
  payload: { log_type: 'casualty_count', casualty_count: 1, disaster_type: 'Flood' },
  ...over,
});

test('the outbox keeps logs in order, without duplicates, up to its limit', () => {
  let list = addToOutbox([], entry('a'));
  list = addToOutbox(list, entry('b'));
  list = addToOutbox(list, entry('a'));
  assert.deepEqual(list.map((e) => e.clientId), ['b', 'a']);
  let big = [];
  for (let i = 0; i < OUTBOX_MAX + 5; i++) big = addToOutbox(big, entry(`l${i}`));
  assert.equal(big.length, OUTBOX_MAX);
  assert.equal(big[0].clientId, 'l5');
  assert.deepEqual(removeFromOutbox(list, ['a']).map((e) => e.clientId), ['b']);
});

test('sent or refused logs leave the outbox; offline or signed-out logs wait', () => {
  assert.deepEqual(afterSend('ok'), { remove: true, stop: false });
  assert.deepEqual(afterSend('rejected'), { remove: true, stop: false });
  assert.deepEqual(afterSend('network'), { remove: false, stop: true });
  assert.deepEqual(afterSend('unauthorized'), { remove: false, stop: true });
});

test('a damaged stored outbox keeps only valid logs', () => {
  const parsed = parseOutbox([entry('a'), null, { clientId: 'x' }, entry('b', { payload: { log_type: 'other' } })]);
  assert.deepEqual(parsed.map((e) => e.clientId), ['a']);
  assert.deepEqual(parseOutbox('junk'), []);
});

test('log ids are accepted by the server format and storage keys are safe', () => {
  const id = newLogClientId(NOW, () => 0.5);
  assert.match(id, /^[A-Za-z0-9_-]{8,64}$/);
  assert.notEqual(newLogClientId(), newLogClientId());
  assert.equal(storeKeyFor('zamboalert_rescuer_outbox', 'a@b c/1'), 'zamboalert_rescuer_outbox_a_b_c_1');
});

// ── saved assignment ────────────────────────────────────────────────────────

const assignment = (over = {}) => ({
  targetType: 'alert', targetId: 'sos-1', targetName: 'Ana', status: 'assigned',
  assignedAt: null, acceptedAt: null, arrivedAt: null, target: null, ...over,
});

test('a saved assignment and its queued tap come back after a restart', () => {
  const saved = parseSavedAssignmentState({
    assignment: assignment(),
    queued: { action: 'arrived', key: 'alert:sos-1' },
  });
  assert.equal(saved.assignment.targetId, 'sos-1');
  assert.deepEqual(saved.queued, { action: 'arrived', key: 'alert:sos-1' });
});

test('a queued tap for another assignment is dropped; damaged state is ignored', () => {
  const saved = parseSavedAssignmentState({
    assignment: assignment(),
    queued: { action: 'accept', key: 'alert:sos-2' },
  });
  assert.equal(saved.queued, null);
  assert.equal(parseSavedAssignmentState({ assignment: assignment({ status: 'done' }) }), null);
  assert.equal(parseSavedAssignmentState({ assignment: assignment({ targetId: '' }) }), null);
  assert.equal(parseSavedAssignmentState(null), null);
});
