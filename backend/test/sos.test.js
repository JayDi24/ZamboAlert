const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp, sha256Hex } = require('./_helpers');

let h;
let citizen;        // { token, userId } — "Juan Dela Cruz"
let officialAuth;   // dashboard JWT header
let rescuerAuth;    // approved rescuer mobile JWT header
before(async () => {
  h = await startApp();
  citizen = await h.citizenSession('sos.citizen@example.com', { firstName: 'Juan', lastName: 'Dela Cruz' });
  const official = await h.approvedOfficialToken('sos.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
  const rescuer = await h.createRescuer('sos.rescuer@example.com', official);
  rescuerAuth = { Authorization: `Bearer ${rescuer.token}` };
});
after(async () => { await h.close(); });

const bearer = token => ({ Authorization: `Bearer ${token}` });
const key = ownerKey => ({ 'X-SOS-Key': ownerKey });
const shortId = clientId => sha256Hex(clientId).slice(0, 8).toUpperCase();
const podNodeId = clientId => crypto.createHash('md5').update(clientId).digest('hex').slice(0, 6).toUpperCase();

/** POST /api/sos as `who` (defaults to the shared citizen). */
const sos = (clientId, lat, lng, extra = {}, who = citizen) =>
  h.api('POST', '/api/sos', { clientId, disasterType: 'flood', lat, lng, ...extra }, bearer(who.token));

/** A fresh citizen account, so "one open SOS per account" does not interfere between tests. */
let n = 0;
const newCitizen = () => h.citizenSession(`sos.c${++n}@example.com`, { firstName: 'Ana', lastName: `Reyes${n}` });

const list = async (auth = officialAuth) => (await h.api('GET', '/api/sos', undefined, auth)).body;
const citizenPods = async (auth = officialAuth) =>
  (await h.api('GET', '/api/telemetry', undefined, auth)).body.filter(p => p.gatewayId === 'CITIZEN-APP-GATEWAY');
const status = (id, ownerKey) => h.api('GET', `/api/sos/${id}/status`, undefined, key(ownerKey));
const heartbeat = (id, ownerKey, body) => h.api('PUT', `/api/sos/${id}`, body, key(ownerKey));

test('creating an SOS needs a citizen session', async () => {
  const body = { clientId: 'phone-auth-1', disasterType: 'flood', lat: 6.9, lng: 122.0 };
  assert.equal((await h.api('POST', '/api/sos', body)).status, 401);
  assert.equal((await h.api('POST', '/api/sos', body, bearer('not-a-jwt'))).status, 401);
  assert.equal((await h.api('POST', '/api/sos', body, rescuerAuth)).status, 401);
  assert.equal((await h.api('POST', '/api/sos', body, officialAuth)).status, 401);
  assert.equal(await h.dbGet("SELECT id FROM citizen_sos WHERE client_id='phone-auth-1'"), undefined);
});

test('create returns id + ownerKey once; the row is persisted with the account name and a hashed key', async () => {
  const who = await newCitizen();
  const r = await sos('phone-create-1', 6.91, 122.07, { name: 'Spoofed Name' }, who);
  assert.equal(r.status, 201, r.text);
  assert.match(r.body.id, /^SOS-[0-9A-F]{8}$/);
  assert.match(r.body.ownerKey, /^[0-9a-f]{64}$/);
  assert.equal(r.body.status, 'active');
  assert.equal(typeof r.body.message, 'string');

  const row = await h.dbGet('SELECT * FROM citizen_sos WHERE id=?', [r.body.id]);
  assert.ok(row, 'row is stored in SQLite');
  assert.equal(row.name, `Ana Reyes${n}`, 'name comes from the account, not the body');
  assert.equal(row.user_id, who.userId);
  assert.equal(row.client_id, 'phone-create-1');
  assert.equal(row.owner_key_hash, sha256Hex(r.body.ownerKey));
  assert.notEqual(row.owner_key_hash, r.body.ownerKey);
  assert.equal(row.status, 'active');
  assert.equal(row.lat, 6.91);
  assert.equal(row.lng, 122.07);
  assert.equal(row.disaster_type, 'flood');
  assert.equal(row.created_at, row.last_seen_at);
  assert.ok(!Number.isNaN(Date.parse(row.created_at)));

  // Not mirrored into the in-memory pod store any more.
  assert.equal(h.app.podTelemetry.length, 0);
  assert.equal(h.app.citizenSos, undefined);
});

test('PUT / DELETE / status need the right X-SOS-Key', async () => {
  const who = await newCitizen();
  const r = await sos('phone-key-1', 6.9, 122.0, {}, who);
  const { id, ownerKey } = r.body;
  const wrong = 'f'.repeat(64);
  const loc = { lat: 6.95, lng: 122.05 };

  assert.equal((await h.api('GET', `/api/sos/${id}/status`)).status, 403);
  assert.equal((await status(id, wrong)).status, 403);
  assert.equal((await h.api('PUT', `/api/sos/${id}`, loc)).status, 403);
  assert.equal((await heartbeat(id, wrong, loc)).status, 403);
  assert.equal((await h.api('DELETE', `/api/sos/${id}`, undefined, key(wrong))).status, 403);
  // A citizen session is not a substitute for the key.
  assert.equal((await h.api('DELETE', `/api/sos/${id}`, undefined, bearer(who.token))).status, 403);
  assert.equal((await h.dbGet('SELECT status FROM citizen_sos WHERE id=?', [id])).status, 'active');

  assert.equal((await status('SOS-00000000', ownerKey)).status, 404);
  assert.equal((await heartbeat('SOS-00000000', ownerKey, loc)).status, 404);
  assert.equal((await h.api('DELETE', '/api/sos/SOS-00000000', undefined, key(ownerKey))).status, 404);

  const s = await status(id, ownerKey);
  assert.equal(s.status, 200);
  assert.deepEqual(s.body, {
    id, status: 'active', rescuerName: null,
    assignedAt: null, acceptedAt: null, arrivedAt: null, resolvedAt: null, cancelledAt: null, rescuer: null,
    needs: 0, description: null,
  });
});

test('heartbeat updates location and last_seen_at; validation matches create', async () => {
  const who = await newCitizen();
  const { id, ownerKey } = (await sos('phone-hb-1', 6.9, 122.0, {}, who)).body;
  await h.dbRun('UPDATE citizen_sos SET last_seen_at=? WHERE id=?', [new Date(Date.now() - 60000).toISOString(), id]);
  const before = (await h.dbGet('SELECT last_seen_at FROM citizen_sos WHERE id=?', [id])).last_seen_at;

  const hb = await heartbeat(id, ownerKey, { lat: 6.93, lng: 122.04, disasterType: 'earthquake' });
  assert.equal(hb.status, 200, hb.text);
  assert.equal(hb.body.id, id);
  assert.equal(hb.body.status, 'active');
  const row = await h.dbGet('SELECT lat, lng, disaster_type, last_seen_at FROM citizen_sos WHERE id=?', [id]);
  assert.equal(row.lat, 6.93);
  assert.equal(row.lng, 122.04);
  assert.equal(row.disaster_type, 'earthquake');
  assert.ok(row.last_seen_at > before);

  // disasterType is optional on a heartbeat
  assert.equal((await heartbeat(id, ownerKey, { lat: 6.94, lng: 122.04 })).status, 200);
  assert.equal((await h.dbGet('SELECT disaster_type FROM citizen_sos WHERE id=?', [id])).disaster_type, 'earthquake');

  assert.equal((await heartbeat(id, ownerKey, { lat: 6.9, lng: null })).status, 400);
  assert.equal((await heartbeat(id, ownerKey, { lat: 95, lng: 122 })).status, 400);
  assert.equal((await heartbeat(id, ownerKey, { lat: 6.9, lng: 122, disasterType: 'fire' })).status, 400);
});

test('a phone that loses location has its virtual pod removed; no-location SOS makes no pod', async () => {
  const who = await newCitizen();
  const clientId = 'phone-moving-1';
  const r = await sos(clientId, 6.95, 122.1, {}, who);
  const { id, ownerKey } = r.body;
  let pod = (await citizenPods()).find(p => p.nodeId === podNodeId(clientId));
  assert.ok(pod, 'virtual pod appears in telemetry');
  assert.equal(pod.nearestVictimId, shortId(clientId));
  assert.equal(pod.lat, 6.95);
  assert.equal(pod.lng, 122.1);
  assert.equal(pod.fix, true);
  assert.equal(pod.receivedAt, (await h.dbGet('SELECT last_seen_at FROM citizen_sos WHERE id=?', [id])).last_seen_at);

  assert.equal((await heartbeat(id, ownerKey, { lat: null, lng: null })).status, 200);
  assert.ok(!(await citizenPods()).some(p => p.nodeId === podNodeId(clientId)));
  const entry = (await list()).find(s => s.id === id);
  assert.equal(entry.lat, null);
  assert.equal(entry.lng, null);

  const other = await newCitizen();
  const before = (await citizenPods()).length;
  const nl = await h.api('POST', '/api/sos', { clientId: 'phone-noloc-1', disasterType: 'earthquake' }, bearer(other.token));
  assert.equal(nl.status, 201);
  assert.equal((await citizenPods()).length, before);
  const e2 = (await list()).find(s => s.id === nl.body.id);
  assert.equal(e2.lat, null);
  assert.equal(e2.lng, null);
});

test('a single or invalid coordinate is rejected', async () => {
  assert.equal((await sos('phone-bad-1', 6.9, null)).status, 400);
  assert.equal((await sos('phone-bad-2', null, 122.0)).status, 400);
  assert.equal((await h.api('POST', '/api/sos', { clientId: 'phone-bad-3', disasterType: 'flood', lat: 6.9 }, bearer(citizen.token))).status, 400);
  assert.equal((await sos('phone-bad-4', '6.9', 122.0)).status, 400);
  assert.equal((await sos('phone-bad-5', 95, 122.0)).status, 400);
  assert.equal((await sos('phone-bad-6', 6.9, 122.0, { disasterType: 'fire' })).status, 400);
  assert.equal((await sos('', 6.9, 122.0)).status, 400);
});

test('GET /api/sos and GET /api/telemetry need an official or rescuer token', async () => {
  for (const path of ['/api/sos', '/api/telemetry']) {
    assert.equal((await h.api('GET', path)).status, 401, path);
    assert.equal((await h.api('GET', path, undefined, bearer('garbage'))).status, 401, path);
    assert.equal((await h.api('GET', path, undefined, bearer(citizen.token))).status, 403, path);
    const o = await h.api('GET', path, undefined, officialAuth);
    assert.equal(o.status, 200, path);
    assert.ok(Array.isArray(o.body));
    const r = await h.api('GET', path, undefined, rescuerAuth);
    assert.equal(r.status, 200, path);
    assert.ok(Array.isArray(r.body));
  }
});

test('list items have exactly the contract fields (never clientId or ownerKey)', async () => {
  const who = await newCitizen();
  const { id } = (await sos('phone-fields-1', 6.9, 122.0, {}, who)).body;
  const items = await list(rescuerAuth);
  assert.ok(items.length > 0);
  const expected = [
    'acceptedAt', 'arrivedAt', 'assignedAt', 'assignedRescuerId', 'assignedRescuerName', 'createdAt',
    'description', 'disasterType', 'hasPhoto', 'id', 'lastSeenAt', 'lat', 'lng', 'name', 'needs', 'photoAt',
    'receivedAt', 'resolvedAt', 'stale', 'status',
  ];
  for (const item of items) assert.deepEqual(Object.keys(item).sort(), expected);
  const mine = items.find(s => s.id === id);
  assert.equal(mine.name, `Ana Reyes${n}`);
  assert.equal(mine.status, 'active');
  assert.equal(mine.stale, false);
  assert.equal(mine.receivedAt, mine.lastSeenAt);
  assert.equal(mine.assignedRescuerId, null);
  assert.equal(mine.assignedRescuerName, null);
  assert.ok(!JSON.stringify(items).includes('phone-fields-1'));
});

test('list is newest first; stale after 10 min (no pod), gone after 24 h', async () => {
  const a = await newCitizen();
  const b = await newCitizen();
  const ra = (await sos('phone-order-a', 6.9, 122.0, {}, a)).body;
  await new Promise(r => setTimeout(r, 5));
  const rb = (await sos('phone-order-b', 6.9, 122.0, {}, b)).body;
  let items = await list();
  assert.ok(items.findIndex(s => s.id === rb.id) < items.findIndex(s => s.id === ra.id));

  // 11 min without a heartbeat: still listed, marked stale, no virtual pod.
  await h.dbRun('UPDATE citizen_sos SET last_seen_at=? WHERE id=?', [new Date(Date.now() - 11 * 60000).toISOString(), ra.id]);
  items = await list();
  assert.equal(items.find(s => s.id === ra.id).stale, true);
  assert.ok(!(await citizenPods()).some(p => p.nodeId === podNodeId('phone-order-a')));
  assert.ok((await citizenPods()).some(p => p.nodeId === podNodeId('phone-order-b')));

  // 25 h: dropped from the list (the row stays in the table).
  await h.dbRun('UPDATE citizen_sos SET last_seen_at=? WHERE id=?', [new Date(Date.now() - 25 * 3600000).toISOString(), ra.id]);
  assert.ok(!(await list()).some(s => s.id === ra.id));
  assert.ok(await h.dbGet('SELECT id FROM citizen_sos WHERE id=?', [ra.id]));
});

test('a new SOS from the same account cancels the earlier open one', async () => {
  const who = await newCitizen();
  const first = (await sos('phone-super-1', 6.9, 122.0, {}, who)).body;
  const second = (await sos('phone-super-2', 6.91, 122.01, {}, who)).body;
  assert.notEqual(first.id, second.id);

  const s1 = await status(first.id, first.ownerKey);
  assert.equal(s1.body.status, 'cancelled');
  assert.ok(s1.body.cancelledAt);
  assert.equal((await status(second.id, second.ownerKey)).body.status, 'active');

  const items = await list();
  assert.ok(!items.some(s => s.id === first.id));
  assert.ok(items.some(s => s.id === second.id));
  assert.ok(!(await citizenPods()).some(p => p.nodeId === podNodeId('phone-super-1')));

  // The cancelled one never reopens.
  assert.equal((await heartbeat(first.id, first.ownerKey, { lat: 6.9, lng: 122 })).status, 409);
  // Exactly one open SOS remains for this account.
  const otherRow = await h.dbGet("SELECT COUNT(*) AS c FROM citizen_sos WHERE user_id=? AND status='active'", [who.userId]);
  assert.equal(otherRow.c, 1);
});

test('citizen cancel is idempotent and blocks later heartbeats', async () => {
  const who = await newCitizen();
  const { id, ownerKey } = (await sos('phone-cancel-1', 6.9, 122.0, {}, who)).body;
  const c1 = await h.api('DELETE', `/api/sos/${id}`, undefined, key(ownerKey));
  assert.equal(c1.status, 200);
  assert.equal(c1.body.status, 'cancelled');
  const c2 = await h.api('DELETE', `/api/sos/${id}`, undefined, key(ownerKey));
  assert.equal(c2.status, 200);
  assert.equal(c2.body.cancelledAt, c1.body.cancelledAt);

  const hb = await heartbeat(id, ownerKey, { lat: 6.9, lng: 122 });
  assert.equal(hb.status, 409);
  assert.equal(hb.body.status, 'cancelled');
  assert.ok(!(await list()).some(s => s.id === id));

  // An official cannot resolve a cancelled SOS.
  assert.equal((await h.api('POST', `/api/sos/${id}/resolve`, {}, officialAuth)).status, 409);
});

test('official resolve: 409 heartbeat afterwards; listed for 60 min; idempotent', async () => {
  const who = await newCitizen();
  const { id, ownerKey } = (await sos('phone-resolve-1', 6.9, 122.0, {}, who)).body;

  assert.equal((await h.api('POST', `/api/sos/${id}/resolve`, {})).status, 401);
  assert.equal((await h.api('POST', `/api/sos/${id}/resolve`, {}, rescuerAuth)).status, 403);
  assert.equal((await h.api('POST', '/api/sos/SOS-00000000/resolve', {}, officialAuth)).status, 404);

  const r = await h.api('POST', `/api/sos/${id}/resolve`, {}, officialAuth);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { id, status: 'resolved' });
  const row = await h.dbGet('SELECT status, resolved_at, resolved_by FROM citizen_sos WHERE id=?', [id]);
  assert.equal(row.status, 'resolved');
  assert.equal(row.resolved_by, 'sos.official@example.com');
  assert.ok(row.resolved_at);
  const again = await h.api('POST', `/api/sos/${id}/resolve`, {}, officialAuth);
  assert.equal(again.status, 200);
  assert.equal((await h.dbGet('SELECT resolved_at FROM citizen_sos WHERE id=?', [id])).resolved_at, row.resolved_at);

  const hb = await heartbeat(id, ownerKey, { lat: 6.95, lng: 122.05 });
  assert.equal(hb.status, 409);
  assert.equal(hb.body.status, 'resolved');
  assert.equal(hb.body.resolvedAt, row.resolved_at);
  const after = await h.dbGet('SELECT status, lat FROM citizen_sos WHERE id=?', [id]);
  assert.equal(after.status, 'resolved', 'never reopened');
  assert.equal(after.lat, 6.9);

  // Resolved SOS: listed (no virtual pod) while resolved within the last 60 min.
  const item = (await list()).find(s => s.id === id);
  assert.equal(item.status, 'resolved');
  assert.equal(item.resolvedAt, row.resolved_at);
  assert.ok(!(await citizenPods()).some(p => p.nodeId === podNodeId('phone-resolve-1')));
  await h.dbRun('UPDATE citizen_sos SET resolved_at=? WHERE id=?', [new Date(Date.now() - 61 * 60000).toISOString(), id]);
  assert.ok(!(await list()).some(s => s.id === id));
});

test('the legacy DELETE /api/sos?clientId= route is gone', async () => {
  const who = await newCitizen();
  const { id } = (await sos('phone-legacy-1', 6.9, 122.0, {}, who)).body;
  const r = await h.api('DELETE', '/api/sos?clientId=phone-legacy-1');
  assert.equal(r.status, 404);
  assert.equal((await h.dbGet('SELECT status FROM citizen_sos WHERE id=?', [id])).status, 'active');
});
