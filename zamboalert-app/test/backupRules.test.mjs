import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKUP_BUTTON_TEXT,
  actionFailedNotice,
  backupButtonState,
  backupPins,
  backupRouteTarget,
  callerDistanceText,
  callerOfflineText,
  cardButtonLabel,
  cardButtons,
  cardTitle,
  chooseCard,
  clampPeople,
  comingText,
  goingNotice,
  joinBlock,
  newCallNotification,
  newestFirst,
  ownCallNotice,
  ownStateText,
  reasonLabel,
  responderText,
  sentAsBackupNotification,
  sosButtonState,
  staleText,
} from '../src/rescuer/services/backupRules.ts';
import { NOW, going, iso, makeCall } from './support/backup.mjs';

const FREE = { assigned: false, ownOpen: false, goingId: null };
// 0.01 degree of latitude is about 1.1 km.
const ME = { lat: 6.9, lng: 122.07 };

test('how many are coming counts those who arrived too', () => {
  assert.equal(comingText(makeCall('a')), '0 of 2 coming');
  assert.equal(comingText(makeCall('a', { responders: [going(2), going(3, { state: 'arrived' })] })), '2 of 2 coming');
});

test('people: 1 to 10', () => {
  assert.deepEqual([0, 1, 5, 10, 11].map(clampPeople), [1, 1, 5, 10, 10]);
});

test('distance to the caller, or why there is none', () => {
  assert.equal(callerDistanceText(ME, makeCall('a')), '1.1 km away');
  assert.equal(callerDistanceText({ lat: 6.905, lng: 122.07 }, makeCall('a')), '556 m away');
  assert.equal(callerDistanceText(null, makeCall('a')), 'Distance unknown');
  assert.equal(callerDistanceText(ME, makeCall('a', { caller: { lat: null, lng: null } })), 'Location unknown');
});

test('an offline caller: the age of their position', () => {
  const offline = makeCall('a', { caller: { online: false, locatedAt: iso(NOW - 12 * 60_000) } });
  assert.equal(callerOfflineText(offline, NOW), 'Juan is offline · position from 12 min ago');
  assert.equal(callerOfflineText(makeCall('a'), NOW), null);
  assert.equal(callerOfflineText(makeCall('a', { caller: { online: false, lat: null, lng: null } }), NOW), null);
});

test('a responder as the caller sees them', () => {
  const at = { lat: 6.91, lng: 122.07 };
  assert.equal(responderText(at, going(2, { lat: 6.905, lng: 122.07 })), '556 m away');
  assert.equal(responderText(at, going(2, { state: 'arrived' })), 'Arrived');
  assert.equal(responderText(at, going(2, { online: false, lat: null, lng: null })), 'Coming · no signal from them');
  assert.equal(responderText(null, going(2)), 'Coming');
});

// ── Own call ─────────────────────────────────────────────────────────────────

test('the own call: SENT only once the server has it', () => {
  const own = { reason: 'people', note: '', peopleNeeded: 1, hasPosition: true, call: null, problem: null };
  assert.equal(ownStateText(own), 'NOT SENT YET - sending now');
  assert.equal(ownStateText({ ...own, problem: 'offline' }), 'NOT SENT YET - no signal, trying again');
  assert.equal(ownStateText({ ...own, problem: 'server' }), 'NOT SENT YET - server problem, trying again');
  const sent = { ...own, call: makeCall('a', { mine: true }) };
  assert.equal(ownStateText(sent), 'SENT');
  const label = (value) => BACKUP_BUTTON_TEXT[backupButtonState({ own: value, closePending: false })];
  assert.deepEqual([null, own, sent].map(label), ['BACKUP', 'BACKUP NOT SENT', 'BACKUP ON']);
});

test('the age of the list shows only without a connection', () => {
  assert.equal(staleText(true, NOW, NOW), null);
  assert.equal(staleText(false, NOW - 3 * 60_000, NOW), 'No connection · last update 3 min ago');
  assert.equal(staleText(false, null, NOW), 'No connection');
});

// ── Which card ───────────────────────────────────────────────────────────────

const OLD = makeCall('old', { createdAt: iso(NOW - 600_000) });
const MID = makeCall('mid', { createdAt: iso(NOW - 300_000) });
const NEW = makeCall('new', { createdAt: iso(NOW) });
const pick = (calls, hidden = [], selected = null) => {
  const card = chooseCard(calls, hidden, selected);
  return card && [card.call.id, card.others.map((c) => c.id)];
};

test('one card: the newest, the others behind "+N more"', () => {
  assert.equal(pick([]), null);
  assert.deepEqual(pick([OLD, NEW, MID]), ['new', ['mid', 'old']]);
});

test('"Not now" takes a call out, until it is picked on the map', () => {
  assert.deepEqual(pick([OLD, NEW, MID], ['new']), ['mid', ['old']]);
  assert.deepEqual(pick([OLD, NEW, MID], ['new'], 'new'), ['new', ['mid', 'old']]);
  assert.equal(pick([NEW], ['new']), null);
});

test('the call this rescuer is going to comes before newer ones', () => {
  const coming = { ...OLD, myState: 'coming' };
  assert.deepEqual(pick([coming, NEW, MID]), ['old', ['new', 'mid']]);
  assert.deepEqual(pick([coming, NEW], ['old']), ['old', ['new']]);
  assert.deepEqual(pick([coming, NEW], [], 'new'), ['new', ['old']]);
  assert.deepEqual(pick([coming, NEW], [], 'closed-meanwhile'), ['old', ['new']]);
});

// ── Buttons ──────────────────────────────────────────────────────────────────

test('a call to answer', () => {
  assert.deepEqual(cardButtons(NEW, FREE), ['join', 'notNow']);
  assert.equal(cardTitle(NEW), 'BACKUP NEEDED');
  assert.equal(cardButtonLabel('join', NEW), "I'M COMING");
});

test('no "I\'m coming" for who cannot go, with the reason', () => {
  const full = makeCall('a', { peopleNeeded: 1, responders: [going(9)] });
  const cases = [
    [NEW, { ...FREE, assigned: true }, 'You are assigned to a citizen. The barangay can reassign you.'],
    [NEW, { ...FREE, ownOpen: true }, 'You have an open backup call. Close it before going to another one.'],
    [NEW, { ...FREE, goingId: 'old' }, 'You are already going to another backup call.'],
    [full, FREE, 'Enough rescuers are already coming.'],
  ];
  for (const [call, situation, reason] of cases) {
    assert.equal(joinBlock(call, situation), reason);
    assert.deepEqual(cardButtons(call, situation), ['notNow']);
  }
  assert.equal(joinBlock(NEW, FREE), null);
});

test('going, then arrived', () => {
  const coming = makeCall('a', { myState: 'coming', responders: [going(2)], peopleNeeded: 1 });
  assert.equal(cardTitle(coming), 'YOU ARE GOING TO BACK UP JUAN');
  assert.deepEqual(cardButtons(coming, { ...FREE, goingId: 'a' }), ['route', 'arrived', 'leave']);
  assert.equal(cardButtonLabel('leave', coming), "Can't go");
  const arrived = { ...coming, myState: 'arrived' };
  assert.equal(cardTitle(arrived), 'YOU ARE BACKING UP JUAN');
  assert.deepEqual(cardButtons(arrived, { ...FREE, goingId: 'a' }), ['route', 'leave']);
  assert.equal(cardButtonLabel('leave', arrived), 'Leave');
});

test('no route button without a position', () => {
  const coming = makeCall('a', { myState: 'coming', caller: { lat: null, lng: null } });
  assert.deepEqual(cardButtons(coming, { ...FREE, goingId: 'a' }), ['arrived', 'leave']);
});

// ── Map ──────────────────────────────────────────────────────────────────────

test('pins for every call with a position', () => {
  const pins = backupPins([NEW, makeCall('b', { caller: { lat: null, lng: null } })], 'new');
  assert.deepEqual(pins, [{
    id: 'new', lat: 6.91, lng: 122.07, name: 'Juan Cruz', selected: true,
    label: 'Backup call from Juan Cruz, Equipment, 0 of 2 coming', sos: false,
  }]);
  const [sosPin] = backupPins([makeCall('s', { kind: 'sos', reason: 'sos', peopleNeeded: 0, responders: [going(2)] })], null);
  assert.deepEqual([sosPin.sos, sosPin.label], [true, 'Rescuer SOS from Juan Cruz, 1 coming']);
});

// ── Rescuer SOS ──────────────────────────────────────────────────────────────

const SOS = makeCall('sos-1', { kind: 'sos', reason: 'sos', peopleNeeded: 0, createdAt: iso(NOW - 3_600_000) });

test('rescuer SOS: listed first, never full, its own titles and texts', () => {
  assert.deepEqual(newestFirst([NEW, SOS]).map((c) => c.id), ['sos-1', 'new']);
  const crowded = { ...SOS, responders: [going(2), going(3), going(4)] };
  assert.equal(joinBlock(crowded, { assigned: false, ownOpen: false, goingId: null }), null);
  assert.deepEqual(cardButtons(crowded, { assigned: false, ownOpen: false, goingId: null }), ['join', 'notNow']);
  assert.equal(comingText(SOS), 'Nobody coming yet');
  assert.equal(comingText(crowded), '3 coming');
  assert.equal(cardTitle(SOS), 'RESCUER SOS · JUAN NEEDS HELP');
  assert.equal(cardTitle({ ...SOS, myState: 'coming' }), 'YOU ARE GOING TO HELP JUAN');
  assert.equal(cardTitle({ ...SOS, myState: 'arrived' }), 'YOU ARE HELPING JUAN');
  assert.equal(reasonLabel('sos'), 'Rescuer SOS');
  const n = newCallNotification(SOS);
  assert.deepEqual([n.title, n.body, n.channel], ['Rescuer SOS', 'A rescuer is trapped or hurt and needs help now.', 'backup']);
});

test('rescuer SOS: the two map buttons each show their own call', () => {
  const view = (kind, call) => ({ own: { kind, reason: kind, note: '', peopleNeeded: 0, hasPosition: true, call, problem: null }, closePending: false });
  assert.deepEqual([backupButtonState(view('sos', SOS)), sosButtonState(view('sos', SOS))], ['off', 'on']);
  assert.deepEqual([backupButtonState(view('sos', null)), sosButtonState(view('sos', null))], ['off', 'unsent']);
  assert.deepEqual([backupButtonState(view('backup', NEW)), sosButtonState(view('backup', NEW))], ['on', 'off']);
  assert.deepEqual([backupButtonState({ own: null, closePending: false }), sosButtonState({ own: null, closePending: false })], ['off', 'off']);
});

test('rescuer SOS: own notices say SOS, not backup', () => {
  assert.equal(ownCallNotice({ kind: 'sent', about: 'sos' }).title, 'SOS sent');
  assert.equal(ownCallNotice({ kind: 'closed', about: 'sos' }).title, 'Your SOS was closed');
  assert.equal(ownCallNotice({ kind: 'refused', message: 'm', about: 'sos' }).description, 'm');
  assert.equal(ownCallNotice({ kind: 'sent', about: 'backup' }).title, 'Backup call sent');
});

test('the route goes to where the caller is now, with the age of that position', () => {
  assert.equal(backupRouteTarget(null), null);
  assert.equal(backupRouteTarget(makeCall('a', { caller: { lat: null, lng: null } })), null);
  assert.deepEqual(backupRouteTarget(makeCall('a')), { lat: 6.91, lng: 122.07, name: 'Juan Cruz', fixAt: NOW - 5_000 });
});

// ── Notices ──────────────────────────────────────────────────────────────────

test('phone notifications: one id per call, the tap carries the call', () => {
  const n = newCallNotification(NEW);
  assert.deepEqual(n, {
    id: 'backup-new', title: 'Backup needed', body: 'A rescuer needs help: Equipment.',
    channel: 'backup', data: { type: 'backup', callId: 'new' },
  });
  assert.equal(sentAsBackupNotification('new').id, 'backup-new');
  assert.equal(sentAsBackupNotification('new').title, 'You were sent as backup');
});

test('notices', () => {
  assert.equal(goingNotice({ kind: 'sentByOfficial', name: 'Juan Cruz' }).title, 'You were sent as backup');
  assert.equal(goingNotice({ kind: 'removed', name: 'Juan Cruz', assigned: true }).description, 'The barangay gave you an assignment.');
  assert.equal(goingNotice({ kind: 'removed', name: 'Juan Cruz', assigned: false }).description, undefined);
  assert.equal(ownCallNotice({ kind: 'refused', message: 'Invalid backup reason.' }).description, 'Invalid backup reason.');
  assert.deepEqual(actionFailedNotice('join', 'Enough rescuers are already coming.'), {
    tone: 'error', title: 'Could not answer the backup call', description: 'Enough rescuers are already coming.',
  });
});
