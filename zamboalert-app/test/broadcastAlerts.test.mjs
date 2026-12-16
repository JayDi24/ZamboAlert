import test from 'node:test';
import assert from 'node:assert/strict';

import { CATCH_UP_MS, createBroadcastAlerts } from '../src/services/broadcastAlerts.ts';
import { NOTIFIED_BROADCASTS_MAX } from '../src/services/notificationRules.ts';

const NOW = Date.parse('2026-12-16T08:00:00Z');
/** An inbox row sent `ageMs` ago, with the server's UTC time format. */
const row = (id, ageMs = 60_000) => ({
  id,
  message: `m${id}`,
  priority: 'emergency',
  hazard: 'flood',
  created_at: new Date(NOW - ageMs).toISOString().slice(0, 19).replace('T', ' '),
});

/** A phone whose storage survives `open()` being called again (an app restart). */
function phone() {
  const p = {
    saved: null,
    popups: [],
    posted: [],
    front: true,
    accepted: false,
    heldBack: new Set(),
    permission: true,
    open() {
      const alerts = createBroadcastAlerts({
        load: async () => (p.saved === null ? null : JSON.parse(p.saved)),
        save: async (keys) => { p.saved = JSON.stringify(keys); },
        popup: (b) => p.popups.push(b.id),
        post: async (n) => {
          if (p.permission) p.posted.push(n.data.id);
          return p.permission;
        },
        inFront: () => p.front,
        pushAccepted: async () => p.accepted,
        pushHeldBack: (key) => p.heldBack.has(key),
        now: () => NOW,
      });
      return { ...alerts, check: (...items) => alerts.handle(items, alerts.startCheck()) };
    },
  };
  return p;
}

test('a new broadcast is shown once, as a popup and a notification, oldest first', async () => {
  const p = phone();
  const a = p.open();
  await a.check();
  await a.check(row(2), row(1));
  await a.check(row(2), row(1));
  assert.deepEqual(p.popups, [1, 2]);
  assert.deepEqual(p.posted, [1, 2]);
});

test('the first check shows only the last 30 minutes', async () => {
  const p = phone();
  const a = p.open();
  await a.check(row(1, CATCH_UP_MS + 1000), row(2, CATCH_UP_MS - 1000));
  await a.check(row(1, CATCH_UP_MS + 1000), row(2, CATCH_UP_MS - 1000));
  assert.deepEqual(p.popups, [2]);
  assert.deepEqual(p.posted, [2]);
});

test('a restart never repeats a notification', async () => {
  const p = phone();
  await p.open().check(row(1));
  await p.open().check(row(1));
  assert.deepEqual(p.posted, [1]);
  assert.deepEqual(p.popups, [1, 1]);
});

test('a reused id after a server reset is shown again', async () => {
  const p = phone();
  const a = p.open();
  await a.check(row(1, 600_000));
  await a.check(row(1, 1000));
  assert.deepEqual(p.posted, [1, 1]);
});

test('in the background without a push token: notification now, popup on return', async () => {
  const p = phone();
  const a = p.open();
  await a.check();
  p.front = false;
  await a.check(row(1));
  assert.deepEqual([p.posted, p.popups], [[1], []]);
  p.front = true;
  a.cameToFront();
  await a.check(row(1));
  assert.deepEqual([p.posted, p.popups], [[1], [1]]);
});

test('in the background with a push token the push shows it, the popup comes on return', async () => {
  const p = phone();
  const a = p.open();
  p.accepted = true;
  await a.check();
  p.front = false;
  await a.check(row(1));
  assert.deepEqual([p.posted, p.popups, p.saved], [[], [], null]);
  p.front = true;
  a.cameToFront();
  await a.check(row(1));
  await a.check(row(1));
  assert.deepEqual([p.posted, p.popups], [[], [1]]);
});

test('a check started away and answered in front still leaves the bar to the push', async () => {
  const p = phone();
  const a = p.open();
  p.accepted = true;
  await a.check();
  p.front = false;
  const check = a.startCheck();
  p.front = true;
  a.cameToFront();
  await a.handle([row(1)], check);
  assert.deepEqual([p.posted, p.popups], [[], [1]]);
});

test('opening the app from a push: popup only', async () => {
  const p = phone();
  p.accepted = true;
  await p.open().check(row(1));
  assert.deepEqual([p.posted, p.popups], [[], [1]]);
});

test('in front with a push token both are shown by the app', async () => {
  const p = phone();
  const a = p.open();
  p.accepted = true;
  await a.check();
  await a.check(row(1));
  assert.deepEqual([p.posted, p.popups], [[1], [1]]);
});

test('a held-back push is shown even on the first check, and after leaving the screen', async () => {
  const p = phone();
  const a = p.open();
  p.accepted = true;
  p.heldBack.add('broadcast:1').add('broadcast:2');
  await a.check(row(1));
  p.front = false;
  await a.check(row(1), row(2));
  assert.deepEqual([p.posted, p.popups], [[1, 2], [1]]);
});

test('with notifications off the popup is enough; unseen ones stay unmarked', async () => {
  const p = phone();
  const a = p.open();
  p.permission = false;
  await a.check(row(1));
  p.front = false;
  await a.check(row(1), row(2));
  p.permission = true;
  await a.check(row(1), row(2));
  assert.deepEqual([p.posted, p.popups], [[2], [1]]);
});

test('nothing is shown after sign-out', async () => {
  const p = phone();
  const a = p.open();
  a.stop();
  await a.check(row(1));
  assert.deepEqual([p.posted, p.popups, p.saved], [[], [], null]);
});

test('the remembered list stays short and keeps the newest', async () => {
  const p = phone();
  const items = Array.from({ length: NOTIFIED_BROADCASTS_MAX + 5 }, (_, i) => row(i + 1));
  await p.open().check(...items);
  const keys = JSON.parse(p.saved);
  assert.equal(keys.length, NOTIFIED_BROADCASTS_MAX);
  assert.ok(keys.at(-1).startsWith(`${items.length}@`));
});
