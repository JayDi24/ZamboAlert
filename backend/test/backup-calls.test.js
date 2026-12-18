// Backup calls: a rescuer asks other rescuers to come; who may join, be sent or
// close; what dispatching, deleting and un-approving do to a call; and the races.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const sqlite3 = require('sqlite3');
const { startApp } = require('./_helpers');

let h, push, official, officialAuth, citizen;
let A, B, C, D, U;   // approved rescuers A to D, unapproved rescuer U

/** A database from before backup calls, with a rescuer already in it. */
async function createLegacyDb(dbPath) {
  const db = new sqlite3.Database(dbPath);
  const run = sql => new Promise((resolve, reject) => db.run(sql, err => (err ? reject(err) : resolve())));
  await run(`
    CREATE TABLE rescuers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL,
      phone_number TEXT,
      id_type TEXT NOT NULL,
      id_number TEXT NOT NULL,
      is_verified INTEGER DEFAULT 0,
      status TEXT DEFAULT 'available',
      assigned_target_type TEXT,
      assigned_target_id TEXT,
      assigned_target_name TEXT,
      role TEXT DEFAULT 'Rescuer',
      assigned_zone TEXT DEFAULT 'Unassigned',
      latitude REAL,
      longitude REAL,
      response_status TEXT DEFAULT 'available',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
  await run("INSERT INTO rescuers (email, first_name, last_name, id_type, id_number, is_verified) VALUES ('old@example.com','Old','Row','ID','OLD-1',1)");
  await new Promise(resolve => db.close(resolve));
}

const bearer = token => ({ Authorization: `Bearer ${token}` });
const tok = r => `ExponentPushToken[rescuer-${r.rescuerId}]`;

before(async () => {
  h = await startApp({ beforeRequire: createLegacyDb });
  push = require('../src/push');
  official = await h.approvedOfficialToken('bk.official@example.com');
  officialAuth = bearer(official);
  A = await h.createRescuer('bk.a@example.com', official, { firstName: 'Alma', lastName: 'Santos', idNumber: 'K-A' });
  B = await h.createRescuer('bk.b@example.com', official, { firstName: 'Ben', lastName: 'Cruz', idNumber: 'K-B' });
  C = await h.createRescuer('bk.c@example.com', official, { firstName: 'Cora', lastName: 'Diaz', idNumber: 'K-C' });
  D = await h.createRescuer('bk.d@example.com', official, { firstName: 'Dino', lastName: 'Reyes', idNumber: 'K-D' });
  U = await h.createRescuer('bk.u@example.com', official, { idNumber: 'K-U', approve: false });
  citizen = await h.citizenSession('bk.citizen@example.com');
  for (const r of [A, B, C, D]) {
    assert.equal((await h.api('PUT', '/api/push-token', { token: tok(r) }, bearer(r.token))).status, 200);
  }
});
after(async () => { await h.close(); });

/** Pushes recorded since the last call (waits for the background work). */
async function pushes() {
  await push.pushIdle();
  return h.app.sentPush.splice(0);
}
// Every test starts with no calls, nobody assigned and nobody located.
beforeEach(async () => {
  await h.dbRun('DELETE FROM backup_calls');
  await h.dbRun('DELETE FROM backup_responders');
  await h.dbRun(`UPDATE rescuers SET status='available', assigned_target_type=NULL, assigned_target_id=NULL, assigned_target_name=NULL,
    assignment_status=NULL, latitude=NULL, longitude=NULL, location_accuracy=NULL, location_recorded_at=NULL, location_updated_at=NULL`);
  await pushes();
});

let n = 0;
const newId = () => `call-${String(++n).padStart(6, '0')}`;
const post = (r, body) => h.api('POST', '/api/backup-calls', body, bearer(r.token));
const act = (who, id, action, body = {}) =>
  h.api('POST', `/api/backup-calls/${id}/${action}`, body, who === 'official' ? officialAuth : bearer(who.token));
const send = (id, r) => act('official', id, 'send', { rescuerId: r.rescuerId });
const list = async who => {
  const r = await h.api('GET', '/api/backup-calls', undefined, who === 'official' ? officialAuth : bearer(who.token));
  assert.equal(r.status, 200, r.text);
  return r.body.calls;
};
const rescuerRow = r => h.dbGet('SELECT * FROM rescuers WHERE id=?', [r.rescuerId]);
const callRow = id => h.dbGet('SELECT * FROM backup_calls WHERE id=?', [id]);
const locate = (r, body) => h.api('POST', '/api/rescuers/me/location', body, bearer(r.token));
const dispatch = (r, targetType, targetId) =>
  h.api('POST', '/api/rescuers/dispatch', { rescuerId: r.rescuerId, targetType, targetId }, officialAuth);
const ids = call => call.responders.map(x => x.rescuerId);

/** Opens a call and returns its id. */
async function open(r, body = {}) {
  const res = await post(r, { id: newId(), reason: 'people', peopleNeeded: 2, ...body });
  assert.equal(res.status, 201, res.text);
  return res.body.call.id;
}
function refused(res, code) {
  assert.equal(res.status, 409, res.text);
  assert.equal(res.body.code, code);
  assert.equal(typeof res.body.message, 'string');
}
async function ok(promise) {
  const res = await promise;
  assert.equal(res.status, 200, res.text);
  return res.body.call;
}
/** How many open calls a rescuer is going to, straight from the tables. */
const openCallsOf = r => h.dbGet(
  `SELECT COUNT(*) AS n FROM backup_responders b JOIN backup_calls c ON c.id=b.call_id WHERE b.rescuer_id=? AND c.status='open'`,
  [r.rescuerId]).then(x => x.n);

let s = 0;
async function openSos() {
  s += 1;
  const c = await h.citizenSession(`bk.sos${s}@example.com`);
  const r = await h.api('POST', '/api/sos', { clientId: `bk-phone-${s}`, disasterType: 'flood', lat: 6.91, lng: 122.07 }, bearer(c.token));
  assert.equal(r.status, 201, r.text);
  return { ...r.body, token: c.token };
}
const sosRow = id => h.dbGet('SELECT * FROM citizen_sos WHERE id=?', [id]);

// ── Migration ─────────────────────────────────────────────────────────────────
test('an old database gets the backup tables and indexes and keeps its rescuers', async () => {
  const cols = table => new Promise((resolve, reject) =>
    h.app.db.all(`PRAGMA table_info(${table})`, [], (err, rows) => (err ? reject(err) : resolve(rows.map(r => r.name)))));
  assert.deepEqual(await cols('backup_calls'), ['id', 'rescuer_id', 'reason', 'people_needed', 'note', 'sos_id', 'lat', 'lng',
    'located_at', 'status', 'created_at', 'closed_at', 'closed_by', 'kind']);
  assert.deepEqual(await cols('backup_responders'), ['call_id', 'rescuer_id', 'state', 'sent_by', 'joined_at', 'arrived_at']);
  for (const name of ['idx_backup_calls_open', 'idx_backup_responders_rescuer']) {
    assert.ok(await h.dbGet("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?", [name]), name);
  }
  assert.ok(await h.dbGet("SELECT 1 FROM rescuers WHERE email='old@example.com'"));
});

// ── Open ──────────────────────────────────────────────────────────────────────
test('opening a call: the whole object, for the caller, another rescuer and an official', async () => {
  const id = newId();
  const sentAt = Date.now();
  const r = await post(A, { id, reason: 'equipment', peopleNeeded: 2, note: '  Need rope\n and\tboat ', sosId: ' SOS-1 ',
    lat: 6.9, lng: 122.07, ageMs: 60000 });
  assert.equal(r.status, 201, r.text);
  const { createdAt, caller: { locatedAt, ...caller }, ...call } = r.body.call;
  assert.deepEqual(call, { id, kind: 'backup', reason: 'equipment', peopleNeeded: 2, note: 'Need rope and boat', sosId: 'SOS-1',
    status: 'open', closedAt: null, responders: [], mine: true, myState: null });
  assert.deepEqual(caller, { rescuerId: A.rescuerId, name: 'Alma Santos', lat: 6.9, lng: 122.07, accuracy: null, online: false });
  assert.ok(Math.abs(Date.parse(createdAt) - sentAt) < 5000);
  assert.ok(Math.abs(Date.parse(locatedAt) - (sentAt - 60000)) < 5000);

  assert.deepEqual(await list(A), [r.body.call]);
  assert.deepEqual(await list(B), [{ ...r.body.call, mine: false }]);
  assert.deepEqual(await list('official'), [{ ...r.body.call, mine: false }]);
  assert.equal((await rescuerRow(A)).status, 'available');
});

test('optional fields may be absent, null or empty', async () => {
  for (const extra of [{}, { note: null, sosId: null, lat: null, lng: null, ageMs: null }, { note: ' \n ', sosId: ' ', ageMs: 5 }, { note: 7 }]) {
    const id = await open(A, extra);
    const [call] = await list(A);
    assert.equal(call.note, null);
    assert.equal(call.sosId, null);
    assert.deepEqual([call.caller.lat, call.caller.lng, call.caller.accuracy, call.caller.locatedAt], [null, null, null, null]);
    await ok(act(A, id, 'close'));
  }
  await open(A, { note: 'x'.repeat(200), ageMs: 86400000 });
  assert.equal((await list(A))[0].note.length, 140);
});

test('a malformed call is refused and not stored', async () => {
  const good = { id: 'good-id-1', reason: 'people', peopleNeeded: 1 };
  const bad = [
    { id: undefined }, { id: 'short' }, { id: 'x'.repeat(65) }, { id: 'has space' }, { id: 'good-id-1\n' }, { id: 12345678 },
    { reason: undefined }, { reason: 'More people' }, { reason: 'constructor' }, { reason: ['people'] },
    { peopleNeeded: undefined }, { peopleNeeded: 0 }, { peopleNeeded: 11 }, { peopleNeeded: 1.5 }, { peopleNeeded: '2' },
    { sosId: 5 }, { sosId: 'x'.repeat(65) },
    { lat: 6.9 }, { lng: 122 }, { lat: 91, lng: 122 }, { lat: 6.9, lng: '122' },
    { lat: 6.9, lng: 122, ageMs: -1 }, { lat: 6.9, lng: 122, ageMs: 86400001 }, { ageMs: '5' },
  ];
  for (const b of bad) assert.equal((await post(A, { ...good, ...b })).status, 400, JSON.stringify(b));
  assert.equal((await h.api('POST', '/api/backup-calls', undefined, bearer(A.token))).status, 400);
  assert.deepEqual(await list(A), []);
  assert.deepEqual(await pushes(), []);
});

test('the same id again answers the stored call as it is now, and notifies once', async () => {
  const body = { id: newId(), reason: 'medical', peopleNeeded: 1 };
  assert.equal((await post(A, body)).status, 201);
  await ok(act(B, body.id, 'join'));
  const again = await ok(post(A, { ...body, peopleNeeded: 5 }));
  assert.equal(again.peopleNeeded, 1);
  assert.deepEqual(ids(again), [B.rescuerId]);
  await ok(act(A, body.id, 'close'));
  const closed = await ok(post(A, body));
  assert.equal(closed.status, 'closed');
  assert.deepEqual(await list(A), []);
  refused(await post(C, body), 'id_taken');
  assert.equal((await pushes()).length, 3, 'one push each for B, C and D');
});

test('a second open call is refused with the first one; after closing it is allowed', async () => {
  const id = await open(A);
  const second = await post(A, { id: newId(), reason: 'people', peopleNeeded: 1 });
  refused(second, 'already_open');
  assert.equal(second.body.call.id, id);
  assert.equal(second.body.call.mine, true);
  await ok(act(A, id, 'close'));
  await open(A);
});

test('opening a call leaves the call the rescuer was going to', async () => {
  const id = await open(A);
  await ok(act(B, id, 'join'));
  await open(B);
  assert.deepEqual(ids((await list('official')).find(c => c.id === id)), []);
});

test('calls are listed newest first', async () => {
  const a = await open(A);
  const b = await open(B);
  assert.deepEqual((await list(C)).map(c => c.id), [b, a]);
  await h.dbRun('UPDATE backup_calls SET created_at=? WHERE id=?', [new Date(Date.now() - 60000).toISOString(), b]);
  assert.deepEqual((await list(C)).map(c => c.id), [a, b]);
});

// ── Position and online ───────────────────────────────────────────────────────
test('the caller is shown at the newer of the call fix and their live location', async () => {
  // The live fix is newer than the one sent with the call.
  await locate(A, { lat: 6.95, lng: 122.01, accuracy: 8, ageMs: 10000 });
  const id = await open(A, { lat: 6.9, lng: 122.07, ageMs: 60000 });
  let { caller } = (await list(B))[0];
  assert.deepEqual([caller.lat, caller.lng, caller.accuracy, caller.online], [6.95, 122.01, 8, true]);
  assert.equal(caller.locatedAt, (await rescuerRow(A)).location_recorded_at);
  // It stays after the caller goes offline.
  await h.dbRun('UPDATE rescuers SET location_updated_at=? WHERE id=?', [new Date(Date.now() - 61000).toISOString(), A.rescuerId]);
  caller = (await list(B))[0].caller;
  assert.deepEqual([caller.lat, caller.accuracy, caller.online], [6.95, 8, false]);
  // The call fix is newer: its own accuracy (none), not the live one's.
  await h.dbRun('UPDATE backup_calls SET located_at=? WHERE id=?', [new Date().toISOString(), id]);
  caller = (await list(B))[0].caller;
  assert.deepEqual([caller.lat, caller.lng, caller.accuracy], [6.9, 122.07, null]);
  // No call fix: the live one.
  await h.dbRun('UPDATE backup_calls SET lat=NULL, lng=NULL, located_at=NULL WHERE id=?', [id]);
  assert.equal((await list(B))[0].caller.lat, 6.95);
});

test('a responder has a position only while online', async () => {
  const id = await open(A);
  await locate(B, { lat: 6.92, lng: 122.05 });
  const r = (await ok(act(B, id, 'join'))).responders[0];
  assert.deepEqual([r.name, r.online, r.lat, r.lng], ['Ben Cruz', true, 6.92, 122.05]);
  await h.dbRun('UPDATE rescuers SET location_updated_at=? WHERE id=?', [new Date(Date.now() - 61000).toISOString(), B.rescuerId]);
  const off = (await list(A))[0].responders[0];
  assert.deepEqual([off.online, off.lat, off.lng], [false, null, null]);
});

// ── Join, arrived, leave ──────────────────────────────────────────────────────
test('join, arrived and leave are idempotent and never touch the rescuers row', async () => {
  const id = await open(A, { peopleNeeded: 1 });
  const rowsBefore = [await rescuerRow(A), await rescuerRow(B)];
  const joined = await ok(act(B, id, 'join'));
  assert.equal(joined.myState, 'coming');
  assert.equal(joined.mine, false);
  const { joinedAt, ...r } = joined.responders[0];
  assert.ok(Date.parse(joinedAt));
  assert.deepEqual(r, { rescuerId: B.rescuerId, name: 'Ben Cruz', state: 'coming', sentByOfficial: false, online: false,
    lat: null, lng: null, arrivedAt: null });
  // Again, although the call is full now.
  assert.deepEqual(await ok(act(B, id, 'join')), joined);

  const arrived = await ok(act(B, id, 'arrived'));
  assert.equal(arrived.myState, 'arrived');
  assert.ok(arrived.responders[0].arrivedAt);
  assert.deepEqual(await ok(act(B, id, 'arrived')), arrived);
  assert.deepEqual(await ok(act(B, id, 'join')), arrived, 'joining again does not undo the arrival');

  const left = await ok(act(B, id, 'leave'));
  assert.equal(left.myState, null);
  assert.deepEqual(left.responders, []);
  assert.deepEqual(await ok(act(B, id, 'leave')), left);
  await ok(act(A, id, 'close'));
  assert.deepEqual([await rescuerRow(A), await rescuerRow(B)], rowsBefore);
});

test('every refused join', async () => {
  const id = await open(A, { peopleNeeded: 1 });
  refused(await act(A, id, 'join'), 'own_call');
  assert.equal((await dispatch(B, 'victim', '5')).status, 200);
  refused(await act(B, id, 'join'), 'assigned');
  assert.equal((await h.api('POST', `/api/rescuers/resolve/${B.rescuerId}`, {}, officialAuth)).status, 200);
  const other = await open(B);
  refused(await act(B, id, 'join'), 'has_open_call');
  await ok(act(C, other, 'join'));
  refused(await act(C, id, 'join'), 'other_call');
  await ok(act(D, id, 'join'));
  await ok(act(C, other, 'leave'));
  refused(await act(C, id, 'join'), 'full');
  await ok(act(A, id, 'close'));
  refused(await act(C, id, 'join'), 'closed');
  refused(await act(D, id, 'join'), 'closed');
  assert.equal((await act(C, 'unknown-call', 'join')).status, 404);
});

test('a closed call keeps its responders, who are free to join another', async () => {
  const id = await open(A);
  await ok(act(B, id, 'join'));
  assert.deepEqual(ids(await ok(act(A, id, 'close'))), [B.rescuerId]);
  const other = await open(C);
  await ok(act(B, other, 'join'));
  assert.deepEqual(ids(await ok(act(B, id, 'leave'))), [B.rescuerId], 'leaving a closed call changes nothing');
  assert.equal(await openCallsOf(B), 1);
});

test('refused arrivals', async () => {
  const id = await open(A);
  refused(await act(B, id, 'arrived'), 'not_responding');
  refused(await act(A, id, 'arrived'), 'not_responding');
  await ok(act(B, id, 'join'));
  await ok(act(C, id, 'join'));
  await ok(act(C, id, 'arrived'));
  await ok(act(A, id, 'close'));
  refused(await act(B, id, 'arrived'), 'closed');
  assert.equal((await ok(act(C, id, 'arrived'))).myState, 'arrived');
  refused(await act(D, id, 'arrived'), 'not_responding');
  for (const action of ['arrived', 'leave']) assert.equal((await act(B, 'unknown-call', action)).status, 404);
});

// ── Close and expiry ──────────────────────────────────────────────────────────
test('the caller or an official closes a call, once; another rescuer may not', async () => {
  const id = await open(A);
  await ok(act(B, id, 'join'));
  for (const r of [B, C]) assert.equal((await act(r, id, 'close')).status, 403);
  assert.equal((await callRow(id)).status, 'open');
  const closed = await ok(act(A, id, 'close'));
  assert.equal(closed.status, 'closed');
  assert.ok(closed.closedAt);
  assert.equal((await callRow(id)).closed_by, 'caller');
  const again = await ok(act('official', id, 'close'));
  assert.equal(again.closedAt, closed.closedAt);
  assert.equal(again.mine, false);
  assert.equal((await callRow(id)).closed_by, 'caller');

  const id2 = await open(A);
  await ok(act('official', id2, 'close'));
  assert.equal((await callRow(id2)).closed_by, 'bk.official@example.com');
  for (const who of [A, 'official']) assert.equal((await act(who, 'unknown-call', 'close')).status, 404);
});

test('a call older than 12 h closes by itself and blocks nothing', async () => {
  const HOUR = 60 * 60 * 1000;
  const age = (id, ms) => h.dbRun('UPDATE backup_calls SET created_at=? WHERE id=?', [new Date(Date.now() - ms).toISOString(), id]);
  const id = await open(A);
  await ok(act(B, id, 'join'));
  await age(id, 12 * HOUR - 60000);
  assert.equal((await list('official')).length, 1);
  await age(id, 12 * HOUR + 1000);
  assert.deepEqual(await list('official'), []);
  const row = await callRow(id);
  assert.deepEqual([row.status, row.closed_by], ['closed', 'expired']);
  assert.ok(row.closed_at);

  // Without a GET in between: the caller opens a new one, its responder joins
  // it, and an old one can no longer be joined or sent to.
  const old = await open(A);
  await ok(act(B, old, 'join'));
  await age(old, 13 * HOUR);
  const fresh = await open(A);
  await ok(act(B, fresh, 'join'));
  await age(fresh, 13 * HOUR);
  refused(await act(C, fresh, 'join'), 'closed');
  const late = await open(A);
  await age(late, 13 * HOUR);
  refused(await send(late, C), 'closed');
});

// ── Rescuer SOS ───────────────────────────────────────────────────────────────
const openRescuerSos = async (r, body = {}) => {
  const res = await post(r, { id: newId(), kind: 'sos', ...body });
  assert.equal(res.status, 201, res.text);
  return res.body.call;
};

test('a rescuer SOS needs no reason or head count and is shown as kind sos', async () => {
  const call = await openRescuerSos(A, { reason: 'people', peopleNeeded: 3, note: 'Leg stuck', lat: 6.9, lng: 122.07 });
  assert.deepEqual([call.kind, call.reason, call.peopleNeeded, call.note], ['sos', 'sos', null, 'Leg stuck']);
  assert.deepEqual([call.caller.lat, call.caller.lng], [6.9, 122.07]);
  assert.equal((await callRow(call.id)).people_needed, 0);
  for (const kind of ['SOS', 'urgent', 1]) {
    assert.equal((await post(B, { id: newId(), kind, reason: 'people', peopleNeeded: 1 })).status, 400, String(kind));
  }
  assert.equal((await post(B, { id: newId(), kind: 'backup' })).status, 400, 'a backup call still needs a reason');
  assert.equal((await post(B, { id: newId(), kind: null, reason: 'people', peopleNeeded: 1 })).status, 201);
});

test('a rescuer SOS is listed before newer backup calls, and is never full', async () => {
  const sos = await openRescuerSos(A);
  const backup = await open(B, { peopleNeeded: 1 });
  assert.deepEqual((await list(D)).map(c => c.id), [sos.id, backup]);
  await ok(act(C, sos.id, 'join'));
  await ok(act(D, sos.id, 'join'));
  assert.deepEqual(ids(await ok(act(D, sos.id, 'arrived'))), [C.rescuerId, D.rescuerId]);
});

test('a rescuer SOS replaces their open backup call; a backup call never replaces an SOS', async () => {
  const backup = await open(A);
  await ok(act(B, backup, 'join'));
  const sos = await openRescuerSos(A);
  const row = await callRow(backup);
  assert.deepEqual([row.status, row.closed_by], ['closed', 'sos']);
  assert.deepEqual((await list(C)).map(c => c.id), [sos.id]);
  assert.equal(await openCallsOf(B), 0, 'the responder of the closed call is free');

  const refusedBackup = await post(A, { id: newId(), reason: 'people', peopleNeeded: 1 });
  refused(refusedBackup, 'already_open');
  assert.equal(refusedBackup.body.call.id, sos.id);
  const secondSos = await post(A, { id: newId(), kind: 'sos' });
  refused(secondSos, 'already_open');
  assert.equal(secondSos.body.call.id, sos.id);
});

test('re-sending an old SOS id does not close the backup call opened after it', async () => {
  const sos = await openRescuerSos(A);
  await ok(act('official', sos.id, 'close'));
  const backup = await open(A);
  const again = await ok(post(A, { id: sos.id, kind: 'sos' }));
  assert.equal(again.status, 'closed');
  assert.equal((await callRow(backup)).status, 'open');
});

test('a rescuer SOS does not close after 12 h; the caller or an official closes it', async () => {
  const sos = await openRescuerSos(A);
  await h.dbRun('UPDATE backup_calls SET created_at=? WHERE id=?', [new Date(Date.now() - 48 * 3600 * 1000).toISOString(), sos.id]);
  assert.deepEqual((await list('official')).map(c => c.id), [sos.id]);
  assert.equal((await ok(act(A, sos.id, 'close'))).status, 'closed');
});

test('a rescuer SOS pushes its own text to the other rescuers, without names or places', async () => {
  const sos = await openRescuerSos(A, { note: 'secret note', lat: 6.9123, lng: 122.0712 });
  const got = await pushes();
  assert.deepEqual(got.map(m => m.to).sort(), [tok(B), tok(C), tok(D)].sort());
  for (const { to, ...m } of got) {
    assert.deepEqual(m, { title: 'Rescuer SOS', body: 'A rescuer is trapped or hurt and needs help now.', sound: 'default',
      priority: 'high', channelId: 'backup', data: { type: 'backup', callId: sos.id } });
  }
});

// ── Send ──────────────────────────────────────────────────────────────────────
test('an official sends a rescuer, also past peopleNeeded; sending again changes nothing', async () => {
  const id = await open(A, { peopleNeeded: 1 });
  await ok(act(B, id, 'join'));
  await pushes();
  const sent = await ok(send(id, C));
  assert.deepEqual(ids(sent), [B.rescuerId, C.rescuerId]);
  assert.deepEqual(sent.responders.map(r => r.sentByOfficial), [false, true]);
  assert.equal(sent.mine, false);
  assert.equal(sent.myState, null);
  assert.equal((await list(C))[0].myState, 'coming');
  assert.deepEqual((await pushes()).map(m => m.to), [tok(C)]);

  await ok(act(C, id, 'arrived'));
  const again = await ok(send(id, C));
  assert.equal(again.responders[1].state, 'arrived');
  // One who answered by themselves stays so. The id may come as text.
  const self = await ok(act('official', id, 'send', { rescuerId: String(B.rescuerId) }));
  assert.equal(self.responders[0].sentByOfficial, false);
  assert.deepEqual(await pushes(), []);
});

test('sending moves the rescuer from another call', async () => {
  const from = await open(A);
  const to = await open(B);
  await ok(act(C, from, 'join'));
  await ok(act(C, from, 'arrived'));
  const call = await ok(send(to, C));
  assert.deepEqual(call.responders.map(r => [r.rescuerId, r.state, r.sentByOfficial, r.arrivedAt]), [[C.rescuerId, 'coming', true, null]]);
  assert.deepEqual(ids((await list('official')).find(c => c.id === from)), []);
});

test('sending an assigned rescuer recalls them: the SOS goes back to the queue', async () => {
  const id = await open(A);
  const sos = await openSos();
  assert.equal((await h.api('PUT', '/api/push-token', { token: 'ExponentPushToken[bk-sos]' }, bearer(sos.token))).status, 200);
  assert.equal((await dispatch(B, 'alert', sos.id)).status, 200);
  await pushes();
  await ok(send(id, B));
  const row = await rescuerRow(B);
  assert.deepEqual([row.status, row.assigned_target_type, row.assigned_target_id, row.assignment_status], ['available', null, null, null]);
  const back = await sosRow(sos.id);
  assert.deepEqual([back.status, back.assigned_rescuer_id], ['active', null]);
  assert.deepEqual((await pushes()).map(m => [m.to, m.title]).sort(),
    [['ExponentPushToken[bk-sos]', 'Looking for another rescuer'], [tok(B), 'You were sent as backup']]);

  assert.equal((await dispatch(C, 'victim', '9')).status, 200);
  await ok(send(id, C));
  assert.equal((await rescuerRow(C)).assigned_target_type, null);
});

test('a refused send releases nobody and notifies nobody', async () => {
  const id = await open(A);
  const closed = await open(B);
  await ok(act(B, closed, 'close'));
  const sos = await openSos();
  assert.equal((await dispatch(C, 'alert', sos.id)).status, 200);
  const other = await open(D);
  await ok(act(B, other, 'join'));
  await pushes();
  refused(await send(closed, C), 'closed');
  refused(await send(closed, B), 'own_call');
  assert.equal((await send('unknown-call', C)).status, 404);
  refused(await send(id, D), 'has_open_call');
  refused(await send(id, U), 'not_approved');
  refused(await send(id, A), 'own_call');
  assert.equal((await send(id, { rescuerId: 99999 })).status, 404);
  for (const rescuerId of [undefined, null, '', 'K-C', 0, -1, 1.5, {}, [C.rescuerId], true]) {
    assert.equal((await act('official', id, 'send', { rescuerId })).status, 400, JSON.stringify(rescuerId));
  }
  // An assigned rescuer with an open call of their own: refused, still assigned.
  await open(C);
  refused(await send(id, C), 'has_open_call');
  assert.equal((await rescuerRow(C)).assigned_target_id, sos.id);
  assert.equal((await sosRow(sos.id)).assigned_rescuer_id, C.rescuerId);
  assert.equal((await list(B)).find(c => c.id === other).myState, 'coming');
  assert.deepEqual((await pushes()).filter(m => m.title !== 'Backup needed'), []);
});

// ── Who may do what ───────────────────────────────────────────────────────────
test('auth: no session, citizen, official, and a rescuer who lost approval', async () => {
  const id = await open(A);
  const asCitizen = bearer(citizen.token);
  const routes = [
    ['POST', '/api/backup-calls', 'rescuer'], ['GET', '/api/backup-calls', 'reader'],
    ['POST', `/api/backup-calls/${id}/join`, 'rescuer'], ['POST', `/api/backup-calls/${id}/arrived`, 'rescuer'],
    ['POST', `/api/backup-calls/${id}/leave`, 'rescuer'], ['POST', `/api/backup-calls/${id}/close`, 'reader'],
    ['POST', `/api/backup-calls/${id}/send`, 'official'],
  ];
  await h.dbRun('UPDATE users SET is_rescuer_verified=0 WHERE id=?', [B.userId]);
  for (const [method, url, guard] of routes) {
    const body = method === 'GET' ? undefined : {};
    const status = async headers => (await h.api(method, url, body, headers)).status;
    assert.equal(await status({}), 401, url);
    assert.equal(await status(asCitizen), guard === 'rescuer' ? 401 : 403, url);
    assert.equal(await status(bearer(B.token)), guard === 'official' ? 403 : 401, url);
    if (guard === 'rescuer') assert.equal(await status(officialAuth), 401, url);
    if (guard === 'official') assert.equal(await status(bearer(A.token)), 403, url);
  }
  await h.dbRun('UPDATE users SET is_rescuer_verified=1 WHERE id=?', [B.userId]);
  assert.equal((await callRow(id)).status, 'open');
});

// ── Neighbouring rules ────────────────────────────────────────────────────────
test('dispatching takes a rescuer off the call they were going to, not their own call', async () => {
  const id = await open(A);
  await ok(act(B, id, 'join'));
  const sos = await openSos();
  assert.equal((await dispatch(B, 'alert', sos.id)).status, 200);
  assert.deepEqual(ids((await list('official'))[0]), []);
  await ok(act(C, id, 'join'));
  assert.equal((await dispatch(C, 'victim', '3')).status, 200);
  assert.deepEqual(ids((await list('official'))[0]), []);
  assert.equal((await dispatch(A, 'victim', '4')).status, 200);
  assert.equal((await list(A))[0].mine, true);
});

test('a failed dispatch leaves the rescuer on the call', async () => {
  const id = await open(A);
  await ok(act(B, id, 'join'));
  const sos = await openSos();
  assert.equal((await h.api('POST', `/api/sos/${sos.id}/resolve`, {}, officialAuth)).status, 200);
  assert.equal((await dispatch(B, 'alert', sos.id)).status, 409);
  assert.equal((await dispatch(B, 'alert', 'SOS-NOPE')).status, 404);
  assert.equal((await dispatch(B, 'nonsense', '1')).status, 400);
  // The SOS closes while the dispatch is running, after its first check.
  const late = await openSos();
  await h.dbRun(`CREATE TRIGGER bk_close_late AFTER UPDATE OF assigned_target_id ON rescuers WHEN NEW.assigned_target_id='${late.id}'
    BEGIN UPDATE citizen_sos SET status='cancelled' WHERE id='${late.id}'; END`);
  const res = await dispatch(B, 'alert', late.id);
  await h.dbRun('DROP TRIGGER bk_close_late');
  assert.equal(res.status, 409, res.text);
  assert.equal((await rescuerRow(B)).assigned_target_type, null);
  assert.equal((await list(B))[0].myState, 'coming');
});

test('deleting a rescuer closes their call and takes them off another', async () => {
  const X = await h.createRescuer('bk.x@example.com', official, { idNumber: 'K-X' });
  const Y = await h.createRescuer('bk.y@example.com', official, { idNumber: 'K-Y' });
  const own = await open(X);
  const id = await open(A);
  await ok(act(Y, id, 'join'));
  for (const r of [X, Y]) assert.equal((await h.api('DELETE', `/api/rescuers/${r.rescuerId}`, undefined, officialAuth)).status, 200);
  const calls = await list('official');
  assert.deepEqual(calls.map(c => c.id), [id]);
  assert.deepEqual(ids(calls[0]), []);
  const row = await callRow(own);
  assert.deepEqual([row.status, row.closed_by], ['closed', 'removed']);
  assert.equal((await act(Y, id, 'join')).status, 401);
  // The closed call of a deleted rescuer can still be shown.
  assert.equal((await ok(act('official', own, 'close'))).caller.name, 'Rescuer');
});

test('removing approval closes their call and takes them off another', async () => {
  const X = await h.createRescuer('bk.rx@example.com', official, { idNumber: 'K-RX' });
  const reject = () => h.api('POST', `/api/admin/rescuers/${X.userId}/reject`, {}, h.admin);
  const approve = () => h.api('POST', `/api/admin/rescuers/${X.userId}/approve`, {}, h.admin);
  const own = await open(X);
  assert.equal((await reject()).status, 200);
  assert.equal((await callRow(own)).closed_by, 'removed');
  assert.equal((await approve()).status, 200);
  const id = await open(A);
  await ok(act(X, id, 'join'));
  assert.equal((await reject()).status, 200);
  assert.deepEqual(ids((await list('official'))[0]), []);
  refused(await send(id, X), 'not_approved');
});

// ── Pushes ────────────────────────────────────────────────────────────────────
test('a new call notifies the other approved rescuers without names, places or the note', async () => {
  const labels = { people: 'More people', medical: 'Medical help', equipment: 'Equipment', transport: 'Transport' };
  for (const [reason, label] of Object.entries(labels)) {
    const id = await open(A, { reason, note: 'secret note', sosId: 'SOS-SECRET', lat: 6.9123, lng: 122.0712 });
    const got = await pushes();
    assert.deepEqual(got.map(m => m.to).sort(), [tok(B), tok(C), tok(D)].sort());
    for (const { to, ...m } of got) {
      assert.deepEqual(m, { title: 'Backup needed', body: `A rescuer needs help: ${label}.`, sound: 'default', priority: 'high',
        channelId: 'backup', data: { type: 'backup', callId: id } });
    }
    await ok(act(A, id, 'close'));
  }
  assert.deepEqual(await pushes(), [], 'closing notifies nobody');
});

test('the push to a rescuer who is sent', async () => {
  const id = await open(A);
  await pushes();
  await ok(send(id, B));
  assert.deepEqual(await pushes(), [{ to: tok(B), title: 'You were sent as backup', body: 'Open ZamboAlert to see where to go.',
    sound: 'default', priority: 'high', channelId: 'backup', data: { type: 'backup', callId: id } }]);
});

// ── Races ─────────────────────────────────────────────────────────────────────
const ROUNDS = 12;

test('race: several rescuers take the last place, one gets it', async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const id = await open(A, { peopleNeeded: 1 });
    const got = await Promise.all([B, C, D].map(r => act(r, id, 'join')));
    assert.deepEqual(got.map(r => r.status).sort(), [200, 409, 409]);
    for (const r of got.filter(x => x.status === 409)) refused(r, 'full');
    assert.equal((await ok(act(A, id, 'close'))).responders.length, 1);
  }
});

test('race: one rescuer joins two calls, is on one', async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const a = await open(A);
    const b = await open(B);
    const got = await Promise.all([act(C, a, 'join'), act(C, b, 'join')]);
    assert.deepEqual(got.map(r => r.status).sort(), [200, 409]);
    refused(got.find(r => r.status === 409), 'other_call');
    assert.equal(await openCallsOf(C), 1);
    await Promise.all([act(A, a, 'close'), act(B, b, 'close')]);
  }
});

test('race: join and close', async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const id = await open(A);
    const [join, close] = await Promise.all([act(B, id, 'join'), act(A, id, 'close')]);
    assert.equal(close.status, 200);
    if (join.status !== 200) refused(join, 'closed');
    assert.equal(await openCallsOf(B), 0);
    const row = await h.dbGet('SELECT COUNT(*) AS n FROM backup_responders WHERE call_id=?', [id]);
    assert.equal(row.n, join.status === 200 ? 1 : 0);
  }
});

test('race: the same id twice, two ids at once, and one id from two rescuers', async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const body = { id: newId(), reason: 'people', peopleNeeded: 1 };
    const same = await Promise.all([post(A, body), post(A, body), post(A, body)]);
    assert.deepEqual(same.map(r => r.status).sort(), [200, 200, 201]);
    assert.equal((await pushes()).length, 3);
    await ok(act(A, body.id, 'close'));

    const two = await Promise.all([post(A, { ...body, id: newId() }), post(A, { ...body, id: newId() })]);
    assert.deepEqual(two.map(r => r.status).sort(), [201, 409]);
    refused(two.find(r => r.status === 409), 'already_open');
    assert.equal((await pushes()).length, 3);
    await ok(act(A, two.find(r => r.status === 201).body.call.id, 'close'));

    const shared = { ...body, id: newId() };
    const clash = await Promise.all([post(A, shared), post(B, shared)]);
    assert.deepEqual(clash.map(r => r.status).sort(), [201, 409]);
    refused(clash.find(r => r.status === 409), 'id_taken');
    await ok(act('official', shared.id, 'close'));
    await pushes();
  }
});

test('race: opening a call while joining another', async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const id = await open(A);
    const mine = newId();
    const [created, join] = await Promise.all([post(B, { id: mine, reason: 'people', peopleNeeded: 1 }), act(B, id, 'join')]);
    assert.equal(created.status, 201);
    if (join.status !== 200) refused(join, 'has_open_call');
    assert.equal(await openCallsOf(B), 0);
    await Promise.all([act(A, id, 'close'), act(B, mine, 'close')]);
  }
});

test('race: an official sends a rescuer who is joining another call', async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const a = await open(A);
    const b = await open(B);
    await pushes();
    const [sent, sentAgain, join] = await Promise.all([send(b, C), send(b, C), act(C, a, 'join')]);
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sentAgain.status, 200, sentAgain.text);
    if (join.status !== 200) refused(join, 'other_call');
    assert.deepEqual((await list(C)).filter(c => c.myState).map(c => c.id), [b], 'the official decides');
    assert.equal((await pushes()).length, 1, 'sent twice, told once');
    await Promise.all([act(A, a, 'close'), act(B, b, 'close')]);
  }
});

test('race: send, dispatch and join leave a rescuer either assigned or going, never both', async () => {
  const sos = await openSos();
  for (let i = 0; i < ROUNDS; i++) {
    const id = await open(A);
    const jobs = [() => send(id, B), () => dispatch(B, 'alert', sos.id), () => act(B, id, 'join')];
    if (i % 2) jobs.reverse();
    const got = await Promise.all(jobs.map(run => run()));
    for (const r of got) assert.ok(r.status === 200 || r.body.code === 'assigned', r.text);
    const assigned = (await rescuerRow(B)).assigned_target_id === sos.id;
    assert.equal(await openCallsOf(B), assigned ? 0 : 1);
    assert.equal((await sosRow(sos.id)).assigned_rescuer_id, assigned ? B.rescuerId : null, 'the SOS agrees');
    assert.equal((await h.api('POST', `/api/rescuers/resolve/${B.rescuerId}`, {}, officialAuth)).status, 200);
    await ok(act(A, id, 'close'));
  }
});

test('race: a rescuer is deleted or un-approved while opening, joining or being sent', async () => {
  for (let i = 0; i < 6; i++) {
    const X = await h.createRescuer(`bk.race${i}@example.com`, official, { idNumber: `K-R${i}` });
    const id = await open(A);
    const remove = i % 2
      ? h.api('DELETE', `/api/rescuers/${X.rescuerId}`, undefined, officialAuth)
      : h.api('POST', `/api/admin/rescuers/${X.userId}/reject`, {}, h.admin);
    const work = [act(X, id, 'join'), send(id, X), post(X, { id: newId(), reason: 'people', peopleNeeded: 1 })];
    const [removed, ...rest] = await Promise.all([remove, ...work]);
    assert.equal(removed.status, 200, removed.text);
    for (const r of rest) assert.notEqual(r.status, 500, r.text);
    assert.equal(await openCallsOf(X), 0);
    assert.deepEqual((await list('official')).map(c => c.id), [id]);
    await ok(act(A, id, 'close'));
  }
});
