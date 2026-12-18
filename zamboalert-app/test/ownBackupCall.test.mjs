import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CANCELLED_KEEP_MS,
  UNSENT_MAX_AGE_MS,
  createOwnBackupCall,
  newBackupCallId,
  parseSavedOwnBackup,
} from '../src/rescuer/services/ownBackupCall.ts';
import { NOT_FOUND, NOW, OFFLINE, makeCall, ok, scriptedApi, settle, storage } from './support/backup.mjs';

const DRAFT = { reason: 'equipment', peopleNeeded: 2, note: ' Need rope\nand boat ', sosId: 'sos-1' };
const mine = (id, extra = {}) => makeCall(id, { mine: true, ...extra });

/** A phone whose storage survives `start()` being called again (an app restart). */
function phone({ online = true } = {}) {
  const p = {
    store: storage(),
    api: scriptedApi(),
    fix: { lat: 6.9, lng: 122.0, at: NOW - 4_000 },
    time: NOW,
    events: [],
    unauthorized: 0,
    nextId: 1,
    start: async () => {
      p.own?.stop();
      p.api = scriptedApi();
      p.own = createOwnBackupCall({
        load: p.store.load,
        save: p.store.save,
        api: online ? p.api : null,
        getFix: () => p.fix,
        onChange: () => {},
        onEvent: (event) => p.events.push(event.kind),
        onAnswered: () => {},
        onUnauthorized: () => { p.unauthorized += 1; },
        now: () => p.time,
        newId: () => `call-${p.nextId++}`,
      });
      await p.own.ready;
      return p.own;
    },
    flush: async () => {
      void p.own.flush();
      await settle();
    },
    /** What the rescuer sees. */
    shows: () => {
      const { own } = p.own.view();
      return own ? (own.call ? 'sent' : `unsent ${own.problem ?? 'sending'}`) : 'none';
    },
  };
  return p;
}

async function phoneWithCall(options) {
  const p = phone(options);
  await p.start();
  await p.own.create(DRAFT);
  await settle();
  return p;
}

test('ids fit the server rule and differ', () => {
  assert.match(newBackupCallId(NOW, () => 0), /^[A-Za-z0-9-]{8,64}$/);
  assert.match(newBackupCallId(NOW, () => 0.999999), /^[A-Za-z0-9-]{8,64}$/);
  assert.notEqual(newBackupCallId(), newBackupCallId());
});

test('a call is on the phone before it is sent, and SENT only after the server said so', async () => {
  const p = await phoneWithCall();
  assert.deepEqual(p.store.saves.map((raw) => JSON.parse(raw).own.maybeSent), [false, true]);
  assert.equal(p.store.last().own.id, 'call-1');
  assert.equal(p.shows(), 'unsent sending');
  assert.deepEqual(p.api.last().args[0], {
    id: 'call-1', reason: 'equipment', peopleNeeded: 2, note: 'Need rope and boat', sosId: 'sos-1',
    lat: 6.9, lng: 122.0, ageMs: 4_000,
  });
  await p.api.last().answer(ok(mine('call-1')));
  assert.equal(p.shows(), 'sent');
  assert.deepEqual(p.events, ['sent']);
  assert.ok(p.store.last().own.call);
});

test('no GPS: sent without a position, then with one', async () => {
  const p = phone();
  p.fix = null;
  await p.start();
  await p.own.create({ ...DRAFT, note: '', sosId: null });
  await settle();
  assert.deepEqual(p.api.last().args[0], { id: 'call-1', reason: 'equipment', peopleNeeded: 2 });
  assert.equal(p.own.view().own.hasPosition, false);
  await p.api.last().answer(OFFLINE);
  p.fix = { lat: 6.95, lng: 122.05, at: NOW + 10_000 };
  p.time = NOW + 15_000;
  await p.flush();
  const body = p.api.last().args[0];
  assert.deepEqual([body.lat, body.lng, body.ageMs], [6.95, 122.05, 5_000]);
});

test('offline: the same id again, with the age of the fix at that moment', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  assert.equal(p.shows(), 'unsent offline');
  p.time = NOW + 15_000;
  await p.flush();
  assert.equal(p.api.sent.length, 2);
  assert.equal(p.api.last().args[0].id, 'call-1');
  assert.equal(p.api.last().args[0].ageMs, 19_000);
  assert.equal(p.shows(), 'unsent offline');
  await p.api.last().answer(ok(mine('call-1')));
  assert.equal(p.shows(), 'sent');
});

test('an older fix never replaces a newer one, and the age is never negative', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  p.fix = { lat: 1, lng: 1, at: NOW - 60_000 };
  p.time = NOW - 10_000;
  await p.flush();
  const body = p.api.last().args[0];
  assert.deepEqual([body.lat, body.ageMs], [6.9, 0]);
});

test('a server error keeps the call and says so', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer({ status: 'error', message: 'x' });
  assert.equal(p.shows(), 'unsent server');
  assert.equal(p.store.last().own.maybeSent, true);
});

test('the app was closed during the send: the next start sends the same call', async () => {
  const p = await phoneWithCall();
  await p.start();
  assert.equal(p.shows(), 'unsent sending');
  await p.flush();
  assert.deepEqual(p.api.kinds(), ['open call-1']);
});

test('a call made in an offline session is sent by a real one', async () => {
  const offline = phone({ online: false });
  await offline.start();
  await offline.own.create(DRAFT);
  await offline.flush();
  assert.equal(offline.api.sent.length, 0);
  assert.equal(offline.shows(), 'unsent offline');
  assert.equal(offline.store.last().own.maybeSent, false);
  const online = phone();
  online.store = offline.store;
  await online.start();
  await online.flush();
  assert.deepEqual(online.api.kinds(), ['open call-1']);
});

test('only one own call at a time', async () => {
  const p = await phoneWithCall();
  assert.equal(await p.own.create(DRAFT), false);
  assert.equal(p.store.last().own.id, 'call-1');
});

test('unsent for 12 h: dropped, and closed in case it arrived', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  p.time = NOW + UNSENT_MAX_AGE_MS + 1;
  await p.flush();
  assert.deepEqual(p.events, ['expired']);
  assert.equal(p.shows(), 'none');
  assert.deepEqual(p.api.kinds(), ['open call-1', 'close call-1']);
});

// ── Cancel ───────────────────────────────────────────────────────────────────

test('cancel before any try: gone, nothing is sent', async () => {
  const p = phone({ online: false });
  await p.start();
  await p.own.create(DRAFT);
  p.own.cancel();
  await settle();
  assert.deepEqual(p.store.last(), { v: 1, own: null, cancelled: [] });
  assert.equal(p.own.view().closePending, false);
});

test('cancel after a try without an answer: closed, and tried until the server answers', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  p.own.cancel();
  await settle();
  assert.equal(p.shows(), 'none');
  assert.equal(p.own.view().closePending, true);
  assert.equal(p.api.last().kind, 'close');
  await p.api.last().answer(OFFLINE);
  // After a restart too.
  await p.start();
  assert.equal(p.own.view().closePending, true);
  await p.flush();
  assert.deepEqual(p.api.kinds(), ['close call-1']);
  await p.api.last().answer(ok(mine('call-1', { status: 'closed' })));
  assert.equal(p.own.view().closePending, false);
  await p.flush();
  assert.equal(p.api.sent.length, 1);
});

test('cancel while the call is being sent: the close goes after the answer, whatever it is', async () => {
  for (const answer of [ok(mine('call-1')), OFFLINE, { status: 'error', message: '' }]) {
    const p = await phoneWithCall();
    p.own.cancel();
    await settle();
    assert.deepEqual(p.api.kinds(), ['open call-1']);
    assert.equal(p.shows(), 'none');
    await p.api.last().answer(answer);
    assert.deepEqual(p.api.kinds(), ['open call-1', 'close call-1']);
    assert.equal(p.shows(), 'none');
    assert.deepEqual(p.events, []);
  }
});

test('the close got 404: that id is never sent again, and a delayed arrival is closed', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  p.own.cancel();
  await settle();
  await p.api.last().answer(NOT_FOUND);
  await p.flush();
  await p.start();
  await p.flush();
  assert.deepEqual(p.api.kinds(), []);
  // The first request was only slow: the server lists the call now.
  p.own.applyList([mine('call-1')]);
  await settle();
  assert.equal(p.shows(), 'none');
  assert.deepEqual(p.api.kinds(), ['close call-1']);
});

test('a list from before the close does not bring the call back', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(ok(mine('call-1')));
  p.own.cancel();
  p.own.applyList([mine('call-1')]);
  await settle();
  assert.equal(p.shows(), 'none');
  assert.deepEqual(p.api.kinds(), ['open call-1', 'close call-1']);
});

test('a new call right after a cancel: the old one is closed first', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  p.own.cancel();
  await p.own.create({ ...DRAFT, reason: 'medical' });
  await settle();
  assert.deepEqual(p.api.kinds(), ['open call-1', 'close call-1']);
  await p.api.last().answer(NOT_FOUND);
  assert.deepEqual(p.api.kinds(), ['open call-1', 'close call-1', 'open call-2']);
});

test('the old call arrived late and blocks the new one: closed, then the new one is sent', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  p.own.cancel();
  await p.own.create(DRAFT);
  await settle();
  await p.api.last().answer(NOT_FOUND);
  await p.api.last().answer({
    status: 'conflict', code: 'already_open', message: 'You already have an open backup call.', call: mine('call-1'),
  });
  // Its close was tried in this round already: the next round does both.
  assert.equal(p.shows(), 'unsent server');
  assert.deepEqual(p.events, []);
  await p.flush();
  assert.equal(p.api.last().kind, 'close');
  await p.api.last().answer(ok(mine('call-1', { status: 'closed' })));
  assert.equal(p.api.last().args[0].id, 'call-2');
  await p.api.last().answer(ok(mine('call-2')));
  assert.equal(p.shows(), 'sent');
});

test('cancelled ids are forgotten after a day', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(ok(mine('call-1')));
  p.own.cancel();
  await settle();
  await p.api.last().answer(ok(mine('call-1', { status: 'closed' })));
  p.time = NOW + CANCELLED_KEEP_MS + 1;
  await p.flush();
  assert.deepEqual(p.store.last().cancelled, []);
});

// ── Answers ──────────────────────────────────────────────────────────────────

test('already_open: the call on the server becomes the own one', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer({
    status: 'conflict', code: 'already_open', message: 'm', call: mine('call-old', { reason: 'medical' }),
  });
  assert.deepEqual(p.events, ['adopted']);
  assert.equal(p.own.view().own.call.id, 'call-old');
  assert.equal(p.own.view().own.reason, 'medical');
  await p.flush();
  assert.equal(p.api.sent.length, 1);
  // Cancelling it closes that one.
  p.own.cancel();
  await settle();
  assert.equal(p.api.kinds().at(-1), 'close call-old');
});

test('id_taken: the same call under a new id', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer({ status: 'conflict', code: 'id_taken', message: 'm', call: null });
  assert.deepEqual(p.api.kinds(), ['open call-1', 'open call-2']);
  await p.api.last().answer(ok(mine('call-2')));
  assert.equal(p.shows(), 'sent');
});

test('a server that always says id_taken is not asked for ever', async () => {
  const p = await phoneWithCall();
  for (let i = 0; i < 20 && p.api.sent.length === i + 1; i++) {
    await p.api.last().answer({ status: 'conflict', code: 'id_taken', message: 'm', call: null });
  }
  assert.ok(p.api.sent.length <= 6);
});

test('400: dropped with the message', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer({ status: 'invalid', message: 'Invalid backup reason.' });
  assert.deepEqual(p.events, ['refused']);
  assert.equal(p.shows(), 'none');
  assert.deepEqual(p.store.last(), { v: 1, own: null, cancelled: [] });
});

test('401: kept, reported once, and not sent again with this login', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer({ status: 'unauthorized', message: '' });
  await p.flush();
  assert.equal(p.unauthorized, 1);
  assert.equal(p.api.sent.length, 1);
  assert.equal(p.store.last().own.id, 'call-1');
  assert.equal(p.store.last().own.maybeSent, false);
});

test('the server already closed it when the send was repeated', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  await p.flush();
  await p.api.last().answer(ok(mine('call-1', { status: 'closed' })));
  assert.deepEqual(p.events, ['closed']);
  assert.equal(p.shows(), 'none');
});

// ── The list ─────────────────────────────────────────────────────────────────

test('a lost answer: the list shows that the call arrived', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  p.own.applyList([mine('call-1')]);
  assert.equal(p.shows(), 'sent');
  assert.deepEqual(p.events, ['sent']);
  await p.flush();
  assert.equal(p.api.sent.length, 1);
});

test('the list confirms the call before the answer to the send does: told once', async () => {
  const p = await phoneWithCall();
  p.own.applyList([mine('call-1')]);
  await p.api.last().answer(ok(mine('call-1')));
  assert.deepEqual(p.events, ['sent']);
});

test('sign-in on another phone: an own open call is taken over', async () => {
  const p = phone();
  await p.start();
  p.own.applyList([makeCall('other'), mine('call-9')]);
  assert.equal(p.own.view().own.call.id, 'call-9');
  assert.deepEqual(p.events, []);
  assert.equal(p.store.last().own.id, 'call-9');
});

test('closed by an official: it leaves the list', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(ok(mine('call-1')));
  p.own.applyList([makeCall('other')]);
  assert.deepEqual(p.events, ['sent', 'closed']);
  assert.equal(p.shows(), 'none');
  // Never sent again.
  await p.flush();
  assert.equal(p.api.sent.length, 1);
});

test('an unsent call is not dropped by a list without it', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(OFFLINE);
  p.own.applyList([]);
  assert.equal(p.shows(), 'unsent offline');
});

test('responders who only move are not written to the phone', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(ok(mine('call-1')));
  const responder = { rescuerId: 5, name: 'Ana', state: 'coming', sentByOfficial: false, online: true, lat: 1, lng: 1 };
  p.own.applyList([mine('call-1', { responders: [responder] })]);
  const writes = p.store.saves.length;
  p.own.applyList([mine('call-1', { responders: [{ ...responder, lat: 2 }] })]);
  assert.equal(p.store.saves.length, writes);
  assert.equal(p.own.view().own.call.responders[0].lat, 2);
});

// ── Sign-out ─────────────────────────────────────────────────────────────────

test('signed out during a send: nothing is reported or sent, the call stays on the phone', async () => {
  const p = await phoneWithCall();
  p.own.stop();
  const writes = p.store.saves.length;
  await p.api.last().answer(ok(mine('call-1')));
  await p.flush();
  assert.deepEqual(p.events, []);
  assert.equal(p.store.saves.length, writes);
  assert.equal(p.store.last().own.id, 'call-1');
});

test('damaged storage is skipped; an unknown send counts as sent', () => {
  assert.deepEqual(parseSavedOwnBackup('x'), { v: 1, own: null, cancelled: [] });
  assert.deepEqual(parseSavedOwnBackup({ own: { id: 'a' }, cancelled: [null, { id: 1 }, { id: 'b', at: 5 }] }), {
    v: 1, own: null, cancelled: [{ id: 'b', at: 5, settled: false }],
  });
  const saved = parseSavedOwnBackup({ own: { id: 'a', reason: 'people', peopleNeeded: 1, createdAt: 5, lat: 1 } });
  assert.equal(saved.own.maybeSent, true);
  assert.equal(saved.own.lat, null);
});

// ── Rescuer SOS ──────────────────────────────────────────────────────────────

const mineSos = (id, extra = {}) => mine(id, { kind: 'sos', reason: 'sos', peopleNeeded: 0, ...extra });

test('rescuer SOS: sent with kind sos, no reason to pick, and shown as an SOS', async () => {
  const p = phone();
  await p.start();
  assert.equal(await p.own.createSos('sos-9'), true);
  await settle();
  assert.deepEqual(p.api.last().args[0], {
    id: 'call-1', kind: 'sos', reason: 'sos', peopleNeeded: 0, sosId: 'sos-9', lat: 6.9, lng: 122.0, ageMs: 4_000,
  });
  assert.equal(p.own.view().own.kind, 'sos');
  await p.api.last().answer(ok(mineSos('call-1')));
  assert.equal(p.shows(), 'sent');
  assert.equal(await p.own.createSos(null), false, 'a second SOS is not made');
  assert.equal(await p.own.create(DRAFT), false, 'nor a backup call while the SOS is on');
});

test('rescuer SOS replaces the own backup call, and goes out before its close', async () => {
  const p = await phoneWithCall();
  await p.api.last().answer(ok(mine('call-1')));
  await p.own.createSos(null);
  await settle();
  assert.deepEqual(p.api.kinds(), ['open call-1', 'open call-2'], 'the SOS is sent first');
  await p.api.last().answer(ok(mineSos('call-2')));
  assert.deepEqual(p.api.kinds(), ['open call-1', 'open call-2', 'close call-1'], 'then the backup call is closed');
  await p.api.last().answer(ok(mine('call-1', { status: 'closed' })));
  assert.equal(p.own.view().own.kind, 'sos');
  assert.equal(p.own.view().closePending, false);
});

test('rescuer SOS survives a restart and keeps its kind', async () => {
  const p = phone();
  await p.start();
  await p.own.createSos(null);
  await settle();
  await p.api.last().answer(OFFLINE);
  await p.start();
  assert.equal(p.own.view().own.kind, 'sos');
  await p.flush();
  assert.equal(p.api.last().args[0].kind, 'sos');
});

test('a saved call from before rescuer SOS is a backup call', () => {
  const saved = parseSavedOwnBackup({
    own: { id: 'call-1', reason: 'people', peopleNeeded: 1, note: '', sosId: null, createdAt: NOW, maybeSent: true, call: null },
    cancelled: [],
  });
  assert.equal(saved.own.kind, 'backup');
});
