// A citizen pressing SOS can say what they need: `needs` (bitmask 0-255, bit
// table in zamboalert-app/src/services/sosNeeds.ts) and an optional
// `description` (plain text, max 140 chars). Officials and rescuers read them
// on GET /api/sos and the virtual pods of GET /api/telemetry; the phone reads
// its own on the owner-key routes.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { startApp } = require('./_helpers');

let h;
let officialAuth;
let rescuerAuth;
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('needs.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
  const rescuer = await h.createRescuer('needs.rescuer@example.com', official);
  rescuerAuth = { Authorization: `Bearer ${rescuer.token}` };
});
after(async () => { await h.close(); });

const bearer = token => ({ Authorization: `Bearer ${token}` });
const key = ownerKey => ({ 'X-SOS-Key': ownerKey });
const podNodeId = clientId => crypto.createHash('md5').update(clientId).digest('hex').slice(0, 6).toUpperCase();

let n = 0;
/** A new citizen's SOS with `extra` body fields; returns { id, ownerKey, clientId, body }. */
async function raise(extra = {}) {
  const who = await h.citizenSession(`needs.c${++n}@example.com`, { firstName: 'Lia', lastName: `Santos${n}` });
  const clientId = `needs-phone-${n}`;
  const r = await h.api('POST', '/api/sos',
    { clientId, disasterType: 'flood', lat: 6.91, lng: 122.07, ...extra }, bearer(who.token));
  assert.equal(r.status, 201, r.text);
  return { id: r.body.id, ownerKey: r.body.ownerKey, clientId, body: r.body };
}

const listItem = async (id, auth = officialAuth) =>
  (await h.api('GET', '/api/sos', undefined, auth)).body.find(s => s.id === id);
const virtualPod = async (clientId, auth = officialAuth) =>
  (await h.api('GET', '/api/telemetry', undefined, auth)).body.find(p => p.nodeId === podNodeId(clientId));
const status = async (id, ownerKey) => (await h.api('GET', `/api/sos/${id}/status`, undefined, key(ownerKey))).body;
const heartbeat = (id, ownerKey, body) => h.api('PUT', `/api/sos/${id}`, { lat: 6.91, lng: 122.07, ...body }, key(ownerKey));
const stored = id => h.dbGet('SELECT needs, description FROM citizen_sos WHERE id=?', [id]);

/** needs/description as seen on every reader route. */
async function seenEverywhere(sos) {
  const item = await listItem(sos.id);
  const rescuerItem = await listItem(sos.id, rescuerAuth);
  const pod = await virtualPod(sos.clientId);
  const mine = await status(sos.id, sos.ownerKey);
  const pick = o => ({ needs: o.needs, description: o.description });
  return { list: pick(item), rescuerList: pick(rescuerItem), pod: pick(pod), status: pick(mine) };
}

const everywhere = value => ({ list: value, rescuerList: value, pod: value, status: value });

test('an SOS without needs: needs 0 and description null everywhere', async () => {
  const sos = await raise();
  assert.equal(sos.body.needs, 0);
  assert.equal(sos.body.description, null);
  assert.deepEqual(await stored(sos.id), { needs: 0, description: null });
  assert.deepEqual(await seenEverywhere(sos), everywhere({ needs: 0, description: null }));
});

test('needs and description are stored and shown on the list, the virtual pod and the status', async () => {
  const sos = await raise({ needs: 0b00000101, description: 'Two kids,\n one elderly.\tWater at chest level' });
  const want = { needs: 5, description: 'Two kids, one elderly. Water at chest level' };
  assert.deepEqual({ needs: sos.body.needs, description: sos.body.description }, want);
  assert.deepEqual(await stored(sos.id), want);
  assert.deepEqual(await seenEverywhere(sos), everywhere(want));
});

test('bad values are sanitized, never a reason to refuse the SOS', async () => {
  for (const [needs, want] of [['5', 0], [256, 0], [-1, 0], [1.5, 0], [true, 0], [255, 255], [0, 0]]) {
    const sos = await raise({ needs, description: 42 });
    assert.equal(sos.body.needs, want, `needs ${JSON.stringify(needs)}`);
    assert.deepEqual(await stored(sos.id), { needs: want, description: null });
  }
  // Control characters become spaces; 140 characters at most, whole characters.
  const long = await raise({ description: `\u0000${'a'.repeat(139)}\u{1F30A}more text` });
  assert.equal(long.body.description, `${'a'.repeat(139)}\u{1F30A}`);
  assert.equal((await stored(long.id)).description, `${'a'.repeat(139)}\u{1F30A}`);
  // Only whitespace: no description.
  const blank = await raise({ description: ' \n\t ' });
  assert.equal(blank.body.description, null);
  assert.equal((await stored(blank.id)).description, null);
});

test('a heartbeat without the fields keeps them; sending them changes or clears them', async () => {
  const sos = await raise({ needs: 2, description: 'Trapped under the stairs' });
  const hb = async body => {
    const r = await heartbeat(sos.id, sos.ownerKey, body);
    assert.equal(r.status, 200, r.text);
    return { needs: r.body.needs, description: r.body.description };
  };

  assert.deepEqual(await hb({}), { needs: 2, description: 'Trapped under the stairs' });
  assert.deepEqual(await hb({ needs: null, description: null }), { needs: 2, description: 'Trapped under the stairs' });
  assert.deepEqual(await hb({ needs: 2 | 64 }), { needs: 66, description: 'Trapped under the stairs' });
  assert.deepEqual(await hb({ description: 'Water rising\nfast' }), { needs: 66, description: 'Water rising fast' });
  assert.deepEqual(await stored(sos.id), { needs: 66, description: 'Water rising fast' });
  assert.deepEqual(await seenEverywhere(sos), everywhere({ needs: 66, description: 'Water rising fast' }));

  // Explicit 0 / '' clears.
  assert.deepEqual(await hb({ description: '' }), { needs: 66, description: null });
  assert.deepEqual(await hb({ needs: 0 }), { needs: 0, description: null });
  assert.deepEqual(await stored(sos.id), { needs: 0, description: null });
});

test('cancel and resolve keep needs/description; closed rows still answer with them', async () => {
  const cancelled = await raise({ needs: 1, description: 'Bleeding leg' });
  const del = await h.api('DELETE', `/api/sos/${cancelled.id}`, undefined, key(cancelled.ownerKey));
  assert.equal(del.status, 200, del.text);
  assert.equal(del.body.status, 'cancelled');
  assert.deepEqual({ needs: del.body.needs, description: del.body.description }, { needs: 1, description: 'Bleeding leg' });
  // A heartbeat after the cancel is refused and changes nothing.
  const late = await heartbeat(cancelled.id, cancelled.ownerKey, { needs: 0, description: '' });
  assert.equal(late.status, 409);
  assert.deepEqual(await stored(cancelled.id), { needs: 1, description: 'Bleeding leg' });

  const resolved = await raise({ needs: 8, description: 'Insulin' });
  const r = await h.api('POST', `/api/sos/${resolved.id}/resolve`, {}, officialAuth);
  assert.equal(r.status, 200, r.text);
  const item = await listItem(resolved.id);
  assert.equal(item.status, 'resolved');
  assert.deepEqual({ needs: item.needs, description: item.description }, { needs: 8, description: 'Insulin' });
  assert.equal(await virtualPod(resolved.clientId), undefined, 'no virtual pod once resolved');
});

test('needs/description stay behind auth: none of the open routes show them', async () => {
  const secret = 'Unique needle text 7f3a';
  const sos = await raise({ needs: 3, description: secret });
  for (const path of ['/api/sos', '/api/telemetry', `/api/sos/${sos.id}/status`]) {
    const r = await h.api('GET', path);
    assert.ok(r.status === 401 || r.status === 403, `${path} answered ${r.status}`);
    assert.ok(!r.text.includes(secret), path);
  }
  for (const path of ['/health', '/', '/api/admin/rescuers', '/api/admin/officials', '/api/admin/stats']) {
    const r = await h.api('GET', path);
    assert.ok(!r.text.includes(secret), `${path} leaks the description`);
  }
  // A wrong owner key gets nothing either.
  const wrong = await h.api('GET', `/api/sos/${sos.id}/status`, undefined, key('f'.repeat(64)));
  assert.equal(wrong.status, 403);
  assert.ok(!wrong.text.includes(secret));
});
