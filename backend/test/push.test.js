// Phone notifications: push token registration, who gets which push (and when
// nothing is sent), and the sender itself against a stubbed Expo service.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const sqlite3 = require('sqlite3');
const { startApp } = require('./_helpers');

let h, push, official, officialAuth;
let A, B, U;   // approved rescuers A and B, unapproved rescuer U

/** broadcasts as it existed before `hazard`; push_tokens did not exist yet. */
async function createLegacyDb(dbPath) {
  const db = new sqlite3.Database(dbPath);
  const run = sql => new Promise((resolve, reject) => db.run(sql, err => (err ? reject(err) : resolve())));
  await run(`
    CREATE TABLE broadcasts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'emergency',
      audience TEXT NOT NULL DEFAULT 'all',
      created_by TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
  await run("INSERT INTO broadcasts (message) VALUES ('from before the upgrade')");
  await new Promise(resolve => db.close(resolve));
}

const tok = name => `ExponentPushToken[${name}]`;
const bearer = token => ({ Authorization: `Bearer ${token}` });
const putToken = (session, token, platform) =>
  h.api('PUT', '/api/push-token', { token, platform }, bearer(session));
const tokenRow = token => h.dbGet('SELECT * FROM push_tokens WHERE token=?', [token]);

before(async () => {
  h = await startApp({ beforeRequire: createLegacyDb });
  push = require('../src/push');
  official = await h.approvedOfficialToken('push.official@example.com');
  officialAuth = bearer(official);
  A = await h.createRescuer('push.a@example.com', official, { firstName: 'Alma', lastName: 'Santos', idNumber: 'P-A' });
  B = await h.createRescuer('push.b@example.com', official, { firstName: 'Ben', lastName: 'Cruz', idNumber: 'P-B' });
  U = await h.createRescuer('push.u@example.com', official, { idNumber: 'P-U', approve: false });
});
after(async () => { await h.close(); });

/** Pushes recorded since the last call (waits for the background work). */
async function pushes() {
  await push.pushIdle();
  return h.app.sentPush.splice(0);
}
beforeEach(async () => { await pushes(); });

const dispatch = (rescuerId, targetId, targetType = 'alert') =>
  h.api('POST', '/api/rescuers/dispatch', { rescuerId, targetType, targetId }, officialAuth);
const recall = r => h.api('POST', `/api/rescuers/resolve/${r.rescuerId}`, {}, officialAuth);
const arrive = r => h.api('POST', '/api/rescuers/me/assignment/arrived', {}, bearer(r.token));

let n = 0;
/** A fresh citizen with a registered phone and one open SOS. */
async function openSos() {
  n += 1;
  const citizen = await h.citizenSession(`push.c${n}@example.com`, { firstName: 'Maria', lastName: `Lim${n}` });
  const token = tok(`citizen-${n}`);
  assert.equal((await putToken(citizen.token, token, 'android')).status, 200);
  const r = await h.api('POST', '/api/sos', { clientId: `phone-push-${n}`, disasterType: 'flood', lat: 6.91, lng: 122.07 },
    bearer(citizen.token));
  assert.equal(r.status, 201, r.text);
  return { ...r.body, token, citizen };
}

const brief = list => list.map(m => [m.to, m.data.event, m.data.sosId]);

// ── Migration ─────────────────────────────────────────────────────────────────
test('an old database gets broadcasts.hazard and push_tokens; old broadcasts read as general', async () => {
  const log = (await h.api('GET', '/api/broadcasts', undefined, officialAuth)).body.broadcasts;
  assert.equal(log.find(b => b.message === 'from before the upgrade').hazard, null);
  const cols = await new Promise((resolve, reject) =>
    h.app.db.all('PRAGMA table_info(push_tokens)', [], (err, rows) => (err ? reject(err) : resolve(rows.map(r => r.name)))));
  assert.deepEqual(cols, ['token', 'user_id', 'platform', 'created_at', 'updated_at']);
  assert.ok(await h.dbGet("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_push_tokens_user'"));
});

// ── Tokens ────────────────────────────────────────────────────────────────────
test('a phone registers; registering again keeps one row', async () => {
  const c = await h.citizenSession('push.reg@example.com');
  const r = await putToken(c.token, tok('reg-1'), 'android');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body, { registered: true });
  const row = await tokenRow(tok('reg-1'));
  assert.equal(row.user_id, String(c.userId));
  assert.equal(row.platform, 'android');
  assert.ok(row.created_at);
  assert.equal((await putToken(c.token, tok('reg-1'), 'android')).status, 200);
  assert.equal((await h.dbGet('SELECT COUNT(*) AS n FROM push_tokens WHERE user_id=?', [c.userId])).n, 1);
  // The other token form, no platform, and a rescuer session.
  assert.equal((await putToken(A.token, 'ExpoPushToken[a_B-9]')).status, 200);
  assert.equal((await tokenRow('ExpoPushToken[a_B-9]')).platform, null);
  await h.dbRun('DELETE FROM push_tokens');
});

test('a malformed token is refused', async () => {
  const bad = [undefined, null, '', 5, {}, [tok('x')], 'abc', 'ExponentPushToken[]', 'ExponentPushToken[a b]',
    `${tok('x')}\n`, ` ${tok('x')}`, 'FcmToken[abc]', tok('x'.repeat(201))];
  for (const token of bad) {
    assert.equal((await putToken(A.token, token)).status, 400, JSON.stringify(token));
  }
  assert.equal((await h.api('PUT', '/api/push-token', undefined, bearer(A.token))).status, 400);
  assert.equal((await h.dbGet('SELECT COUNT(*) AS n FROM push_tokens')).n, 0);
});

test('only a citizen or an approved rescuer session may register', async () => {
  const body = { token: tok('auth') };
  for (const method of ['PUT', 'DELETE']) {
    assert.equal((await h.api(method, '/api/push-token', body)).status, 401);
    assert.equal((await h.api(method, '/api/push-token', body, officialAuth)).status, 403);
  }
  await h.dbRun('UPDATE users SET is_rescuer_verified=0 WHERE id=?', [B.userId]);
  assert.equal((await putToken(B.token, tok('auth'))).status, 401);
  await h.dbRun('UPDATE users SET is_rescuer_verified=1 WHERE id=?', [B.userId]);
  assert.equal(await tokenRow(tok('auth')), undefined);
});

test('a token moves to the account that registered it last; only its owner can delete it', async () => {
  const c1 = await h.citizenSession('push.move1@example.com');
  const c2 = await h.citizenSession('push.move2@example.com');
  const del = (c, token) => h.api('DELETE', '/api/push-token', { token }, bearer(c.token));
  await putToken(c1.token, tok('shared'));
  await putToken(c2.token, tok('shared'));
  assert.equal((await tokenRow(tok('shared'))).user_id, String(c2.userId));

  const notMine = await del(c1, tok('shared'));
  assert.equal(notMine.status, 200);
  assert.deepEqual(notMine.body, { registered: false });
  assert.ok(await tokenRow(tok('shared')), 'another account\'s token stays');

  for (let i = 0; i < 2; i++) {
    const r = await del(c2, tok('shared'));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { registered: false });
    assert.equal(await tokenRow(tok('shared')), undefined);
  }
  assert.equal((await del(c2, undefined)).status, 200);
});

test('deleting a rescuer account deletes its tokens and no others', async () => {
  const D = await h.createRescuer('push.del@example.com', official, { idNumber: 'P-DEL' });
  await putToken(D.token, tok('del-1'));
  await putToken(D.token, tok('del-2'));
  await putToken(A.token, tok('kept'));
  assert.equal((await h.api('DELETE', `/api/rescuers/${D.rescuerId}`, undefined, officialAuth)).status, 200);
  assert.equal(await tokenRow(tok('del-1')), undefined);
  assert.equal(await tokenRow(tok('del-2')), undefined);
  assert.ok(await tokenRow(tok('kept')));
  await h.dbRun('DELETE FROM push_tokens');
});

// ── Broadcasts ────────────────────────────────────────────────────────────────
test('a broadcast reaches exactly its audience, never an unapproved rescuer', async () => {
  const c = await h.citizenSession('push.bcast@example.com');
  await putToken(c.token, tok('bc-citizen'));
  await putToken(c.token, tok('bc-citizen-2'));
  await putToken(A.token, tok('bc-rescuer'));
  // Not approved (as after losing approval with a token still stored).
  await h.dbRun("INSERT INTO push_tokens (token, user_id) VALUES (?, ?)", [tok('bc-unapproved'), U.userId]);
  // Left behind by an account that no longer exists.
  await h.dbRun("INSERT INTO push_tokens (token, user_id) VALUES (?, 'gone')", [tok('bc-orphan')]);

  const expected = {
    all: ['bc-citizen', 'bc-citizen-2', 'bc-rescuer'],
    citizen: ['bc-citizen', 'bc-citizen-2'],
    rescuer: ['bc-rescuer'],
  };
  for (const [audience, names] of Object.entries(expected)) {
    const r = await h.api('POST', '/api/broadcasts', { message: `For ${audience}`, audience, hazard: 'flood' }, officialAuth);
    assert.equal(r.status, 201);
    const sent = await pushes();
    assert.deepEqual(sent.map(m => m.to).sort(), names.map(tok).sort(), audience);
    assert.deepEqual(sent.find(m => m.to === tok(names[0])), {
      to: tok(names[0]), title: 'FLOOD ALERT', body: `For ${audience}`, sound: 'default', priority: 'high',
      channelId: 'alerts', data: { type: 'broadcast', id: r.body.broadcast.id },
    });
  }

  const title = async body => {
    await h.api('POST', '/api/broadcasts', { message: 'm', audience: 'rescuer', ...body }, officialAuth);
    return (await pushes()).map(m => m.title);
  };
  assert.deepEqual(await title({}), ['EMERGENCY BROADCAST']);
  assert.deepEqual(await title({ priority: 'advisory' }), ['Advisory']);
  assert.deepEqual(await title({ priority: 'info' }), ['Information']);
  assert.deepEqual(await title({ priority: 'info', hazard: 'earthquake' }), ['EARTHQUAKE ALERT']);
  assert.deepEqual(await title({ hazard: 'volcano' }), [], 'a refused broadcast sends nothing');
  await h.dbRun('DELETE FROM push_tokens');
});

test('pushToAudience can leave one account out', async () => {
  await putToken(A.token, tok('ex-a'));
  await putToken(B.token, tok('ex-b'));
  push.pushToAudience('rescuer', { title: 't', body: 'b', channelId: 'backup', data: {} }, { exceptUserId: A.userId });
  assert.deepEqual((await pushes()).map(m => m.to), [tok('ex-b')]);
  await h.dbRun('DELETE FROM push_tokens');
});

// ── SOS events ────────────────────────────────────────────────────────────────
test('dispatch, arrival and recall each tell the citizen once, with no personal data', async () => {
  const s = await openSos();
  assert.equal((await dispatch(A.rescuerId, s.id)).status, 200);
  const common = { to: s.token, sound: 'default', priority: 'high', channelId: 'rescue' };
  const data = event => ({ type: 'sos', sosId: s.id, event });
  assert.deepEqual(await pushes(), [{
    ...common, title: 'Help is coming',
    body: 'A rescuer has been sent to you. Stay where you are if it is safe.', data: data('assigned'),
  }]);

  await h.api('POST', '/api/rescuers/me/assignment/accept', {}, bearer(A.token));
  assert.deepEqual(await pushes(), [], 'accepting sends nothing');

  // Twice at the same moment, then once more.
  await Promise.all([arrive(A), arrive(A)]);
  assert.equal((await arrive(A)).status, 200);
  assert.deepEqual(await pushes(), [{
    ...common, title: 'Your rescuer has arrived',
    body: 'Look around and call out so they can find you.', data: data('arrived'),
  }]);

  assert.equal((await recall(A)).status, 200);
  assert.deepEqual(await pushes(), [{
    ...common, title: 'Looking for another rescuer',
    body: 'Your rescuer can no longer come. Your SOS is still active.', data: data('unassigned'),
  }]);
  await recall(A);
  assert.deepEqual(await pushes(), [], 'recalling a free rescuer sends nothing');
});

test('dispatching the same rescuer again sends nothing, also when sent twice at once', async () => {
  const s = await openSos();
  const both = await Promise.all([dispatch(A.rescuerId, s.id), dispatch(A.rescuerId, s.id)]);
  assert.deepEqual(both.map(r => r.status), [200, 200]);
  assert.deepEqual(brief(await pushes()), [[s.token, 'assigned', s.id]]);

  await h.api('POST', '/api/rescuers/me/assignment/accept', {}, bearer(A.token));
  assert.equal((await dispatch('P-A', s.id)).status, 200);
  assert.deepEqual(await pushes(), []);
  const row = await h.dbGet('SELECT status, assigned_rescuer_id, accepted_at FROM citizen_sos WHERE id=?', [s.id]);
  assert.deepEqual(row, { status: 'assigned', assigned_rescuer_id: A.rescuerId, accepted_at: null }, 'progress still restarts');
  await recall(A);
});

test('swapping the rescuer on one SOS sends only assigned', async () => {
  const s = await openSos();
  await dispatch(A.rescuerId, s.id);
  await pushes();
  assert.equal((await dispatch(B.rescuerId, s.id)).status, 200);
  assert.deepEqual(brief(await pushes()), [[s.token, 'assigned', s.id]]);
  // A was already released: recalling them does not touch this SOS.
  await recall(A);
  assert.deepEqual(await pushes(), []);
  await recall(B);
});

test('moving a rescuer to another SOS tells both citizens; to a victim, only the first', async () => {
  const x = await openSos();
  const y = await openSos();
  await dispatch(A.rescuerId, x.id);
  await pushes();
  assert.equal((await dispatch(A.rescuerId, y.id)).status, 200);
  assert.deepEqual(brief(await pushes()).sort(),
    [[x.token, 'unassigned', x.id], [y.token, 'assigned', y.id]].sort());

  const log = await h.api('POST', '/api/logs/casualties', { victim_name: 'Pedro', status: 'injured', location: 'Purok 3' }, officialAuth);
  assert.equal((await dispatch(A.rescuerId, log.body.logId, 'victim')).status, 200);
  assert.deepEqual(brief(await pushes()), [[y.token, 'unassigned', y.id]]);
  assert.equal((await arrive(A)).status, 200);
  assert.deepEqual(await pushes(), [], 'arriving at a logged victim tells no citizen');
  await recall(A);
  assert.deepEqual(await pushes(), []);
});

test('deleting or un-approving the rescuer tells the citizen', async () => {
  const D = await h.createRescuer('push.del2@example.com', official, { idNumber: 'P-DEL2' });
  const s1 = await openSos();
  await dispatch(D.rescuerId, s1.id);
  await pushes();
  assert.equal((await h.api('DELETE', `/api/rescuers/${D.rescuerId}`, undefined, officialAuth)).status, 200);
  assert.deepEqual(brief(await pushes()), [[s1.token, 'unassigned', s1.id]]);

  const R = await h.createRescuer('push.rej@example.com', official, { idNumber: 'P-REJ' });
  const s2 = await openSos();
  await dispatch(R.rescuerId, s2.id);
  await pushes();
  for (let i = 0; i < 2; i++) {
    assert.equal((await h.api('POST', `/api/admin/rescuers/${R.userId}/reject`, {}, h.admin)).status, 200);
    assert.deepEqual(brief(await pushes()), i === 0 ? [[s2.token, 'unassigned', s2.id]] : []);
  }
});

test('closing an SOS sends nothing: resolved, cancelled, replaced or logged safe', async () => {
  const closers = [
    s => h.api('POST', `/api/sos/${s.id}/resolve`, {}, officialAuth),
    s => h.api('DELETE', `/api/sos/${s.id}`, undefined, { 'X-SOS-Key': s.ownerKey }),
    s => h.api('POST', '/api/sos', { clientId: 'new-phone', disasterType: 'flood', lat: 6.9, lng: 122 }, bearer(s.citizen.token)),
    s => h.api('POST', '/api/logs/rescuer', {
      log_type: 'victim_update', victim_status: 'safe', victim_label: 'x', message: 'safe', client_id: `log-${s.id}`, sos_id: s.id,
    }, bearer(A.token)),
  ];
  for (const close of closers) {
    const s = await openSos();
    await dispatch(A.rescuerId, s.id);
    await pushes();
    const r = await close(s);
    assert.ok(r.status === 200 || r.status === 201, r.text);
    assert.ok(['resolved', 'cancelled'].includes((await h.dbGet('SELECT status FROM citizen_sos WHERE id=?', [s.id])).status));
    await recall(A);
    assert.deepEqual(await pushes(), []);
    // Dispatching to the closed SOS is refused and silent.
    assert.equal((await dispatch(A.rescuerId, s.id)).status, 409);
    assert.deepEqual(await pushes(), []);
  }
});

test('an SOS that closes during the dispatch gets no assigned push', async () => {
  const s = await openSos();
  // Closes the SOS when the rescuer row is written, i.e. after the open check.
  await h.dbRun(`CREATE TRIGGER close_mid_dispatch AFTER UPDATE OF assigned_target_id ON rescuers
    WHEN NEW.assigned_target_id='${s.id}'
    BEGIN UPDATE citizen_sos SET status='cancelled' WHERE id='${s.id}'; END`);
  try {
    assert.equal((await dispatch(A.rescuerId, s.id)).status, 409);
  } finally {
    await h.dbRun('DROP TRIGGER close_mid_dispatch');
  }
  assert.deepEqual(await pushes(), []);
  assert.equal((await h.dbGet('SELECT assigned_target_id AS t FROM rescuers WHERE id=?', [A.rescuerId])).t, null);
});

test('an SOS without an account sends nothing and the dispatch still works', async () => {
  const s = await openSos();
  await h.dbRun('UPDATE citizen_sos SET user_id=NULL WHERE id=?', [s.id]);
  assert.equal((await dispatch(A.rescuerId, s.id)).status, 200);
  assert.equal((await arrive(A)).status, 200);
  assert.equal((await recall(A)).status, 200);
  assert.deepEqual(await pushes(), []);
});

// ── Sender (stubbed Expo) ─────────────────────────────────────────────────────
const realFetch = globalThis.fetch;

/**
 * Runs `work` with Expo answered by `reply(messages, options)`; all other requests are
 * real. Returns { calls, logs }: the batches posted and everything logged.
 */
async function withExpo(reply, work) {
  const calls = [];
  const logs = [];
  const realWarn = console.warn;
  console.warn = (...args) => { logs.push(args.join(' ')); };
  globalThis.fetch = async (url, options) => {
    if (!String(url).startsWith('https://exp.host/')) return realFetch(url, options);
    const messages = JSON.parse(options.body);
    calls.push({ url: String(url), options, messages });
    return reply(messages, options);
  };
  try {
    await work();
    await push.pushIdle();
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  }
  return { calls, logs };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const allOk = messages => json({ data: messages.map(() => ({ status: 'ok', id: 'x' })) });
const make = count => Array.from({ length: count }, (_, i) => ({ to: tok(`m${i}`), title: 't', body: 'b', data: {} }));
/** An Expo that never answers; it only ends when the request is aborted. */
const hang = (_messages, { signal }) => new Promise((_, reject) =>
  signal.addEventListener('abort', () => reject(signal.reason)));

test('sender: posts to Expo in batches of at most 100', async () => {
  const messages = make(205);
  const { calls, logs } = await withExpo(allOk, () => push.deliverPush(messages));
  assert.deepEqual(calls.map(c => c.messages.length), [100, 100, 5]);
  assert.deepEqual(calls.flatMap(c => c.messages), messages);
  assert.equal(calls[0].url, 'https://exp.host/--/api/v2/push/send');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.deepEqual(logs, []);
  assert.equal((await withExpo(allOk, () => push.deliverPush([]))).calls.length, 0);
  assert.equal((await withExpo(allOk, () => push.deliverPush(make(100)))).calls.length, 1);
});

test('sender: forgets only the phones answered DeviceNotRegistered', async () => {
  const messages = make(103);
  for (const i of [0, 1, 2, 101, 102]) {
    await h.dbRun('INSERT INTO push_tokens (token, user_id) VALUES (?, ?)', [messages[i].to, A.userId]);
  }
  const dead = new Set([tok('m1'), tok('m102')]);
  const { logs } = await withExpo(batch => json({
    data: batch.map(m => {
      if (dead.has(m.to)) {
        return { status: 'error', message: `"${m.to}" is not a registered push notification recipient`, details: { error: 'DeviceNotRegistered' } };
      }
      if (m.to === tok('m2')) return { status: 'error', message: `slow down ${m.to}`, details: { error: 'MessageRateExceeded' } };
      return { status: 'ok', id: 'x' };
    }),
  }), () => push.deliverPush(messages));
  for (const [name, kept] of [['m0', true], ['m1', false], ['m2', true], ['m101', true], ['m102', false]]) {
    assert.equal(Boolean(await tokenRow(tok(name))), kept, name);
  }
  assert.ok(logs.some(l => l.includes('DeviceNotRegistered')));
  assert.ok(logs.some(l => l.includes('MessageRateExceeded')));
  assert.ok(!logs.join('\n').includes('PushToken['), 'no token in the log');
  await h.dbRun('DELETE FROM push_tokens');
});

test('sender: a failed batch is logged without tokens and the next one is still sent', async () => {
  const failures = [
    () => { throw new TypeError(`fetch failed for ${tok('m0')}`); },
    () => json({ errors: [{ code: 'INTERNAL', message: tok('m0') }] }, 500),
    () => new Response('<html>not json</html>'),
    () => json(null),
    () => json({ errors: [{ code: 'X', message: tok('m0') }] }),
  ];
  for (const fail of failures) {
    const { calls, logs } = await withExpo(
      batch => (batch[0].to === tok('m0') ? fail() : allOk(batch)),
      () => push.deliverPush(make(150)));
    assert.equal(calls.length, 2, String(fail));
    assert.equal(logs.length, 1, String(fail));
    assert.ok(!logs[0].includes('PushToken['), logs[0]);
  }
});

test('sender: gives up on an Expo that does not answer', async () => {
  const started = Date.now();
  const { calls, logs } = await withExpo(hang, () => push.deliverPush(make(1), { timeoutMs: 50 }));
  assert.ok(Date.now() - started < 5000);
  assert.equal(calls.length, 1);
  assert.equal(logs.length, 1);
});

test('requests outside test mode: never wait for Expo, never fail with it', async () => {
  const s = await openSos();
  const unhandled = [];
  const onUnhandled = e => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  process.env.NODE_ENV = 'production';
  try {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let answered = 0;
    const { calls } = await withExpo(async batch => { await held; answered += 1; return allOk(batch); }, async () => {
      assert.equal((await dispatch(A.rescuerId, s.id)).status, 200);
      assert.equal(answered, 0, 'the request finished while Expo was still silent');
      release();
    });
    assert.deepEqual(calls.map(c => brief(c.messages)), [[[s.token, 'assigned', s.id]]]);

    const { logs } = await withExpo(() => { throw new Error('network down'); }, async () => {
      assert.equal((await arrive(A)).status, 200);
      assert.equal((await recall(A)).status, 200);
      assert.equal((await h.api('POST', '/api/broadcasts', { message: 'm', audience: 'all' }, officialAuth)).status, 201);
    });
    assert.equal(logs.length, 3);

    // The token table itself unreadable: still no effect on the request.
    await h.dbRun('ALTER TABLE push_tokens RENAME TO push_tokens_away');
    const broken = await withExpo(allOk, async () => {
      assert.equal((await dispatch(A.rescuerId, s.id)).status, 200);
    });
    await h.dbRun('ALTER TABLE push_tokens_away RENAME TO push_tokens');
    assert.equal(broken.calls.length, 0);
    assert.equal(broken.logs.length, 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally {
    process.env.NODE_ENV = 'test';
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(h.app.sentPush, [], 'nothing was captured: this was the real path');
});
