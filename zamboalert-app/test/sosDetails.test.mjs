import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DETAILS_OFFLINE_TEXT,
  canSendDraft,
  detailsCardMode,
  detailsStatusText,
  detailsSummary,
  isDraftEmpty,
  keepChipsFor,
  toggleChip,
} from '../src/services/sosDetails.ts';
import {
  EMPTY_DETAILS_STATE,
  SOS_DETAILS_MAX_AGE_MS,
  createSosDetailsQueue,
  sosDetailsKey,
} from '../src/services/sosDetailsQueue.ts';

// ─── Card logic ─────────────────────────────────────────────────────────────

test('a chip toggles on and off, keeping the order it was picked in', () => {
  let s = toggleChip([], 'rooftop_high_ground');
  s = toggleChip(s, 'medicine');
  assert.deepEqual(s, ['rooftop_high_ground', 'medicine']);
  assert.deepEqual(toggleChip(s, 'rooftop_high_ground'), ['medicine']);
});

test('changing disaster type keeps chips both show and drops the rest', () => {
  const picked = ['rooftop_high_ground', 'medicine', 'water_rising_fast', 'cant_move'];
  assert.deepEqual(keepChipsFor(picked, 'earthquake'), ['medicine', 'cant_move']);
  assert.deepEqual(keepChipsFor(picked, 'FLOOD'), picked);
  assert.deepEqual(keepChipsFor(['medicine', 'medicine', 'nope'], null), ['medicine']);
});

test('the summary lists chips in card order, then the description in quotes', () => {
  assert.equal(
    detailsSummary(['rooftop_high_ground', 'bleeding_injured'], ' Two kids with me ', 'flood'),
    'Bleeding / injured, Rooftop / high ground · "Two kids with me"',
  );
  assert.equal(detailsSummary([], 'Leg stuck', 'flood'), '"Leg stuck"');
  assert.equal(detailsSummary(['medicine'], '', 'landslide'), 'Medicine');
  assert.equal(detailsSummary([], '  ', 'flood'), 'No details');
  // A chip the disaster does not show is not listed.
  assert.equal(detailsSummary(['rooftop_high_ground'], '', 'earthquake'), 'No details');
});

test('an empty form can only be sent when it clears details sent before', () => {
  const empty = { chipIds: [], description: '  ' };
  assert.equal(isDraftEmpty(empty), true);
  assert.equal(canSendDraft(empty, 'none'), false);
  assert.equal(canSendDraft(empty, 'sent'), true);
  assert.equal(canSendDraft(empty, 'pending'), true);
  assert.equal(canSendDraft({ chipIds: ['rooftop_high_ground'], description: '' }, 'none'), true);
  assert.equal(canSendDraft({ chipIds: [], description: 'help' }, 'none'), true);
});

test('card mode: form first, summary once sent, Add details after Skip, hidden when closed', () => {
  const base = { status: 'none', closed: false, editing: false, skipped: false };
  assert.equal(detailsCardMode(base), 'form');
  assert.equal(detailsCardMode({ ...base, skipped: true }), 'collapsed');
  assert.equal(detailsCardMode({ ...base, skipped: true, editing: true }), 'form');
  assert.equal(detailsCardMode({ ...base, status: 'pending' }), 'summary');
  assert.equal(detailsCardMode({ ...base, status: 'sent', skipped: true }), 'summary');
  assert.equal(detailsCardMode({ ...base, status: 'sent', editing: true }), 'form');
  assert.equal(detailsCardMode({ ...base, status: 'sent', editing: true, closed: true }), 'hidden');
});

test('send-state lines are plain and never an error', () => {
  assert.equal(detailsStatusText('sent'), 'Sent to rescuers');
  assert.equal(detailsStatusText('pending'), 'Not sent yet: will send when you are online');
  assert.equal(detailsStatusText('none'), '');
  assert.match(DETAILS_OFFLINE_TEXT, /Bluetooth/);
  for (const text of [detailsStatusText('sent'), detailsStatusText('pending'), DETAILS_OFFLINE_TEXT]) {
    assert.doesNotMatch(text, /error|fail|priority|critical|level/i);
  }
});

// ─── Queue ──────────────────────────────────────────────────────────────────

const NOW = Date.parse('2026-12-16T00:00:00Z');
const KEY = sosDetailsKey('phone-abc', NOW);

/** The phone's storage: survives a new queue, like an app restart. */
function phone() {
  let value = null;
  return {
    get value() { return value === null ? null : JSON.parse(value); },
    load: async () => (value === null ? null : JSON.parse(value)),
    save: async (next) => { value = JSON.stringify(next); },
    clear: async () => { value = null; },
  };
}

function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function queue(store, c = clock()) {
  return createSosDetailsQueue({ load: store.load, save: store.save, clear: store.clear, now: c.now });
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

const DRAFT = { chipIds: ['rooftop_high_ground', 'medicine'], description: 'Two kids\nwith me', needs: 0b11000 };

test('a new SOS starts with no details', async () => {
  const q = queue(phone());
  await q.begin(KEY, false);
  assert.deepEqual(q.state(), EMPTY_DETAILS_STATE);
  assert.equal(q.payload(), null);
  assert.equal(q.flushDue(), false);
});

test('details wait until a request carrying them is accepted', async () => {
  const q = queue(phone());
  await q.begin(KEY, false);
  q.edit(DRAFT);
  assert.equal(q.state().status, 'pending');
  assert.equal(q.state().description, 'Two kids with me');
  const payload = q.payload();
  assert.deepEqual(payload, { version: 1, needs: 0b11000, description: 'Two kids with me' });
  assert.equal(q.flushDue(), true);

  q.noteSend(payload.version, true);
  assert.equal(q.state().status, 'sent');
  assert.equal(q.flushDue(), false);
  // Later heartbeats still carry them.
  assert.deepEqual(q.payload(), payload);
});

test('a failed send leaves them waiting and says the phone is offline', async () => {
  const q = queue(phone());
  await q.begin(KEY, false);
  q.edit(DRAFT);
  q.noteSend(1, false);
  assert.equal(q.state().status, 'pending');
  assert.equal(q.state().offline, true);
  q.noteSend(1, true);
  assert.deepEqual([q.state().status, q.state().offline], ['sent', false]);
});

test('any failed SOS request marks waiting details offline, even one without them', async () => {
  const q = queue(phone());
  await q.begin(KEY, false);
  q.noteSend(null, false);
  q.edit(DRAFT);
  assert.equal(q.state().offline, true);
});

test('retries every 30 s when no other request carried them', async () => {
  const c = clock();
  const q = queue(phone(), c);
  await q.begin(KEY, false);
  q.edit(DRAFT);
  q.noteSend(1, false);
  assert.equal(q.flushDue(), false);
  c.advance(20_000);
  assert.equal(q.flushDue(), false);
  c.advance(10_000);
  assert.equal(q.flushDue(), true);
  // A heartbeat carried them meanwhile (and failed): wait another 30 s.
  q.noteSend(1, false);
  assert.equal(q.flushDue(), false);
});

test('a newer edit replaces an older one; accepting the old version does not count', async () => {
  const q = queue(phone());
  await q.begin(KEY, false);
  q.edit(DRAFT);
  const old = q.payload();
  q.edit({ chipIds: ['medicine'], description: 'only medicine', needs: 0b1000 });
  q.noteSend(old.version, true);
  assert.equal(q.state().status, 'pending');
  assert.equal(q.flushDue(), true, 'the newer edit is due at once');
  const next = q.payload();
  assert.deepEqual(next, { version: 2, needs: 0b1000, description: 'only medicine' });
  q.noteSend(next.version, true);
  assert.equal(q.state().status, 'sent');
});

test('details written offline are still there after the app restarts', async () => {
  const store = phone();
  const first = queue(store);
  await first.begin(KEY, false);
  first.edit(DRAFT);
  first.noteSend(1, false);
  await settle();

  const second = queue(store);
  await second.begin(KEY, true);
  assert.equal(second.state().status, 'pending');
  assert.deepEqual(second.state().chipIds, ['rooftop_high_ground', 'medicine']);
  assert.equal(second.flushDue(), true);
  assert.equal(second.payload().version, 1);
});

test('sent details stay sent after a restart', async () => {
  const store = phone();
  const first = queue(store);
  await first.begin(KEY, false);
  first.edit(DRAFT);
  first.noteSend(1, true);
  await settle();

  const second = queue(store);
  await second.begin(KEY, true);
  assert.equal(second.state().status, 'sent');
  assert.equal(second.flushDue(), false);
});

test('a resumed SOS does not pick up details kept for another SOS', async () => {
  const store = phone();
  const first = queue(store);
  await first.begin(KEY, false);
  first.edit(DRAFT);
  await settle();

  const second = queue(store);
  await second.begin(sosDetailsKey('phone-abc', NOW + 1), true);
  assert.equal(second.state().status, 'none');
  await settle();
  assert.equal(store.value, null);
});

test('a new SOS clears what an earlier one kept', async () => {
  const store = phone();
  const q = queue(store);
  await q.begin(KEY, false);
  q.edit(DRAFT);
  await settle();
  await q.begin(sosDetailsKey('phone-abc', NOW + 5000), false);
  await settle();
  assert.equal(store.value, null);
  assert.equal(q.state().status, 'none');
});

test('ending the SOS drops waiting details', async () => {
  const store = phone();
  const q = queue(store);
  await q.begin(KEY, false);
  q.edit(DRAFT);
  q.end();
  await settle();
  assert.equal(store.value, null);
  assert.equal(q.payload(), null);
  assert.equal(q.flushDue(), false);
  // Nothing to edit any more.
  q.edit(DRAFT);
  assert.equal(q.state().status, 'none');
});

test('a closed SOS (409) drops the details quietly and takes no new ones', async () => {
  const store = phone();
  const q = queue(store);
  await q.begin(KEY, false);
  q.edit(DRAFT);
  q.drop();
  await settle();
  assert.equal(store.value, null);
  assert.deepEqual([q.state().status, q.state().closed], ['none', true]);
  q.edit(DRAFT);
  assert.equal(q.payload(), null);
  assert.equal(q.pending(), false);
  // A new SOS opens again.
  await q.begin(sosDetailsKey('phone-abc', NOW + 1), false);
  assert.equal(q.state().closed, false);
});

test('unsent details are dropped after 24 h', async () => {
  const c = clock();
  const store = phone();
  const q = queue(store, c);
  await q.begin(KEY, false);
  q.edit(DRAFT);
  c.advance(SOS_DETAILS_MAX_AGE_MS);
  assert.equal(q.flushDue(), false);
  assert.equal(q.payload(), null);
  await settle();
  assert.equal(store.value, null);
});

test('details older than a day are not restored after a restart', async () => {
  const store = phone();
  const first = queue(store);
  await first.begin(KEY, false);
  first.edit(DRAFT);
  await settle();
  const c = clock(NOW + SOS_DETAILS_MAX_AGE_MS + 1);
  const second = queue(store, c);
  await second.begin(KEY, true);
  assert.equal(second.state().status, 'none');
});

test('an edit made while restoring wins over what was kept', async () => {
  const store = phone();
  const first = queue(store);
  await first.begin(KEY, false);
  first.edit(DRAFT);
  await settle();

  const second = queue(store);
  const restoring = second.begin(KEY, true);
  second.edit({ chipIds: ['other'], description: 'new', needs: 0x80 });
  await restoring;
  assert.equal(second.state().description, 'new');
});

test('broken stored values are cleaned, not trusted', async () => {
  const store = phone();
  await store.save({
    v: 1, sosKey: KEY, chipIds: ['rooftop_high_ground', 5, ''], description: 'a\u0000b', needs: 999,
    version: 2, editedAt: NOW, sent: 'yes',
  });
  const q = queue(store);
  await q.begin(KEY, true);
  assert.deepEqual(q.state().chipIds, ['rooftop_high_ground']);
  assert.equal(q.state().description, 'a b');
  assert.equal(q.state().needs, 0);
  assert.equal(q.state().status, 'pending');
});

test('listeners hear every change', async () => {
  const q = queue(phone());
  const seen = [];
  const off = q.subscribe((s) => seen.push(s.status));
  await q.begin(KEY, false);
  q.edit(DRAFT);
  q.noteSend(1, true);
  off();
  q.end();
  assert.deepEqual(seen, ['none', 'pending', 'sent']);
});

test('a request that did not carry the newest version leaves it due', async () => {
  const q = queue(phone());
  await q.begin(KEY, false);
  q.edit(DRAFT);
  // Its body was built before the edit.
  q.noteSend(null, true);
  assert.equal(q.flushDue(), true);
  q.noteSend(1, false);
  assert.equal(q.flushDue(), false);
});
