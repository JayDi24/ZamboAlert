const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h, official, citizen, rescuer;
before(async () => {
  h = await startApp();
  official = await h.approvedOfficialToken('broadcast.admin@example.com');
  citizen = await h.citizenSession('broadcast.citizen@example.com');
  rescuer = (await h.createRescuer('broadcast.rescuer@example.com', official)).token;
});
after(async () => { await h.close(); });

const officialAuth = () => ({ Authorization: `Bearer ${official}` });
const bearer = token => ({ Authorization: `Bearer ${token}` });

async function send(body, auth = officialAuth()) {
  return h.api('POST', '/api/broadcasts', body, auth);
}

async function inbox(token) {
  const r = await h.api('GET', '/api/broadcasts/inbox', undefined, bearer(token));
  assert.equal(r.status, 200, r.text);
  return r.body.broadcasts.map(b => b.message);
}

test('an official can send a broadcast to each audience', async () => {
  for (const audience of ['all', 'rescuer', 'citizen']) {
    const r = await send({ message: `to ${audience}`, priority: 'advisory', audience });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.body.broadcast.audience, audience);
    assert.equal(r.body.broadcast.priority, 'advisory');
  }
});

test('sending validates the message, priority and audience', async () => {
  assert.equal((await send({ message: '   ', audience: 'all' })).status, 400);
  assert.equal((await send({ message: 'x'.repeat(281), audience: 'all' })).status, 400);
  assert.equal((await send({ message: 'ok', priority: 'panic', audience: 'all' })).status, 400);
  assert.equal((await send({ message: 'ok', audience: 'barangay' })).status, 400);
});

test('defaults are emergency priority and everyone', async () => {
  const r = await send({ message: 'default targeting' });
  assert.equal(r.status, 201);
  assert.equal(r.body.broadcast.priority, 'emergency');
  assert.equal(r.body.broadcast.audience, 'all');
});

test('phones cannot send broadcasts', async () => {
  const r = await send({ message: 'citizen tries', audience: 'all' }, bearer(citizen.token));
  assert.ok(r.status === 401 || r.status === 403, `got ${r.status}`);
});

test('citizens only see broadcasts for citizens or everyone', async () => {
  await send({ message: 'rescuers only msg', audience: 'rescuer' });
  await send({ message: 'citizens only msg', audience: 'citizen' });
  const messages = await inbox(citizen.token);
  assert.ok(messages.includes('citizens only msg'));
  assert.ok(!messages.includes('rescuers only msg'));
  assert.ok(messages.includes('to all'));
});

test('rescuers only see broadcasts for rescuers or everyone', async () => {
  const messages = await inbox(rescuer);
  assert.ok(messages.includes('rescuers only msg'));
  assert.ok(!messages.includes('citizens only msg'));
  assert.ok(messages.includes('to all'));
});

test('broadcasts older than a day are left out of the inbox', async () => {
  const old = await send({ message: 'stale broadcast', audience: 'all' });
  await h.dbRun("UPDATE broadcasts SET created_at = datetime('now', '-2 days') WHERE id=?", [old.body.broadcast.id]);
  assert.ok(!(await inbox(citizen.token)).includes('stale broadcast'));
});

test('officials can read the full broadcast log, newest first, with the sender', async () => {
  const r = await h.api('GET', '/api/broadcasts', undefined, officialAuth());
  assert.equal(r.status, 200, r.text);
  const log = r.body.broadcasts;
  const messages = log.map(b => b.message);
  // The log keeps every audience and broadcasts older than the 24 h inbox window.
  assert.ok(messages.includes('rescuers only msg'));
  assert.ok(messages.includes('citizens only msg'));
  assert.ok(messages.includes('stale broadcast'));
  assert.equal(log[0].message, 'stale broadcast');
  for (let i = 1; i < log.length; i++) assert.ok(log[i - 1].id > log[i].id);
  assert.equal(log[0].created_by, 'broadcast.admin@example.com');
});

test('phones and anonymous callers cannot read the broadcast log', async () => {
  assert.equal((await h.api('GET', '/api/broadcasts')).status, 401);
  const r = await h.api('GET', '/api/broadcasts', undefined, bearer(citizen.token));
  assert.ok(r.status === 401 || r.status === 403, `got ${r.status}`);
});

test('the inbox refuses dashboard tokens and missing tokens', async () => {
  assert.equal((await h.api('GET', '/api/broadcasts/inbox', undefined, officialAuth())).status, 403);
  assert.equal((await h.api('GET', '/api/broadcasts/inbox')).status, 401);
});

// ── Hazard ────────────────────────────────────────────────────────────────────
const HAZARDS = ['earthquake', 'flood', 'landslide', 'typhoon', 'tsunami', 'fire'];

test('a broadcast can name its hazard; the POST, the log and the inbox return it', async () => {
  for (const hazard of HAZARDS) {
    const r = await send({ message: `hazard ${hazard}`, audience: 'all', hazard });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.body.broadcast.hazard, hazard);
    const log = (await h.api('GET', '/api/broadcasts', undefined, officialAuth())).body.broadcasts;
    assert.equal(log.find(b => b.id === r.body.broadcast.id).hazard, hazard);
    for (const token of [citizen.token, rescuer]) {
      const items = (await h.api('GET', '/api/broadcasts/inbox', undefined, bearer(token))).body.broadcasts;
      assert.equal(items.find(b => b.id === r.body.broadcast.id).hazard, hazard);
    }
  }
});

test('an absent, null or empty hazard is a general message; anything else is refused', async () => {
  for (const body of [{}, { hazard: null }, { hazard: '' }]) {
    const r = await send({ message: 'general', audience: 'all', ...body });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.body.broadcast.hazard, null);
  }
  const before = (await h.dbGet('SELECT COUNT(*) AS n FROM broadcasts')).n;
  for (const hazard of ['volcano', 'FLOOD', ' ', 0, false, 5, ['flood'], {}]) {
    assert.equal((await send({ message: 'bad hazard', audience: 'all', hazard })).status, 400, JSON.stringify(hazard));
  }
  assert.equal((await h.dbGet('SELECT COUNT(*) AS n FROM broadcasts')).n, before, 'nothing stored');
});
