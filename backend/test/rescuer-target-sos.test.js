const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

// POST /api/rescuers/me/location targetSosId: the server SOS a rescuer picked on
// the phone, shown on GET /api/rescuers/locations as target_sos_id.

let h;
let official;
let officialAuth;
before(async () => {
  h = await startApp();
  official = await h.approvedOfficialToken('target.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
});
after(async () => { await h.close(); });

const bearer = token => ({ Authorization: `Bearer ${token}` });
const postLocation = (token, body) =>
  h.api('POST', '/api/rescuers/me/location', { lat: 6.9, lng: 122.07, ...body }, bearer(token));
const listed = async rescuerId => {
  const list = await h.api('GET', '/api/rescuers/locations', undefined, officialAuth);
  assert.equal(list.status, 200, list.text);
  return list.body.find(x => x.id === rescuerId);
};
const stored = rescuerId => h.dbGet('SELECT target_sos_id, target_sos_at FROM rescuers WHERE id=?', [rescuerId]);

test('targetSosId: set (trimmed), kept when absent, cleared with null or empty string', async () => {
  const r = await h.createRescuer('target.set@example.com', official, { idNumber: 'T-1' });

  const set = await postLocation(r.token, { targetSosId: '  sos-abc-1 ' });
  assert.equal(set.status, 200, set.text);
  assert.equal((await listed(r.rescuerId)).target_sos_id, 'sos-abc-1');
  assert.ok((await stored(r.rescuerId)).target_sos_at);
  assert.equal('target_sos_at' in (await listed(r.rescuerId)), false, 'the stamp is not sent');

  // An older app (no field) keeps the stored pick and does not refresh its stamp.
  const at = (await stored(r.rescuerId)).target_sos_at;
  assert.equal((await postLocation(r.token, {})).status, 200);
  assert.equal((await listed(r.rescuerId)).target_sos_id, 'sos-abc-1');
  assert.equal((await stored(r.rescuerId)).target_sos_at, at);

  assert.equal((await postLocation(r.token, { targetSosId: null })).status, 200);
  assert.equal((await listed(r.rescuerId)).target_sos_id, null);
  assert.deepEqual({ ...(await stored(r.rescuerId)) }, { target_sos_id: null, target_sos_at: null });

  assert.equal((await postLocation(r.token, { targetSosId: 'sos-2' })).status, 200);
  assert.equal((await listed(r.rescuerId)).target_sos_id, 'sos-2');
  assert.equal((await postLocation(r.token, { targetSosId: '   ' })).status, 200);
  assert.equal((await listed(r.rescuerId)).target_sos_id, null);
});

test('targetSosId: wrong type or over 64 chars is 400 and changes nothing; the text is stored as-is', async () => {
  const r = await h.createRescuer('target.bad@example.com', official, { idNumber: 'T-2' });
  assert.equal((await postLocation(r.token, { targetSosId: 'keep-me' })).status, 200);

  for (const targetSosId of [42, true, {}, ['a'], 'x'.repeat(65)]) {
    const res = await postLocation(r.token, { targetSosId });
    assert.equal(res.status, 400, `targetSosId ${JSON.stringify(targetSosId)}`);
  }
  assert.equal((await listed(r.rescuerId)).target_sos_id, 'keep-me');

  assert.equal((await postLocation(r.token, { targetSosId: 'x'.repeat(64) })).status, 200);
  assert.equal((await listed(r.rescuerId)).target_sos_id, 'x'.repeat(64));

  const odd = "a'); DROP TABLE rescuers;--";
  assert.equal((await postLocation(r.token, { targetSosId: odd })).status, 200);
  assert.equal((await listed(r.rescuerId)).target_sos_id, odd);
});

test('targetSosId: a late (out-of-order) fix still updates the pick', async () => {
  const r = await h.createRescuer('target.late@example.com', official, { idNumber: 'T-3' });
  assert.equal((await postLocation(r.token, { lat: 6.95, recordedAt: Date.now() - 5000 })).body.stored, true);
  const late = await postLocation(r.token, { lat: 6.8, recordedAt: Date.now() - 60000, targetSosId: 'sos-late' });
  assert.equal(late.status, 200, late.text);
  assert.equal(late.body.stored, false);
  const mine = await listed(r.rescuerId);
  assert.equal(mine.latitude, 6.95);
  assert.equal(mine.target_sos_id, 'sos-late');
});

test('targetSosId: null on the list after 90 s without a refresh, or while the rescuer is offline', async () => {
  const r = await h.createRescuer('target.stale@example.com', official, { idNumber: 'T-4' });
  assert.equal((await postLocation(r.token, { targetSosId: 'sos-stale' })).status, 200);
  assert.equal((await listed(r.rescuerId)).target_sos_id, 'sos-stale');

  // Pick sent 91 s ago (still online through later contact without the field).
  const old = new Date(Date.now() - 91000).toISOString();
  await h.dbRun('UPDATE rescuers SET target_sos_at=? WHERE id=?', [old, r.rescuerId]);
  let mine = await listed(r.rescuerId);
  assert.equal(mine.online, true);
  assert.equal(mine.target_sos_id, null);

  // Within 90 s: shown again.
  await h.dbRun('UPDATE rescuers SET target_sos_at=? WHERE id=?', [new Date(Date.now() - 80000).toISOString(), r.rescuerId]);
  assert.equal((await listed(r.rescuerId)).target_sos_id, 'sos-stale');

  // Fresh pick, but the rescuer is offline (last contact 2 min ago).
  await h.dbRun('UPDATE rescuers SET target_sos_at=?, location_updated_at=? WHERE id=?',
    [new Date().toISOString(), new Date(Date.now() - 120000).toISOString(), r.rescuerId]);
  mine = await listed(r.rescuerId);
  assert.equal(mine.online, false);
  assert.equal(mine.target_sos_id, null);
  assert.equal((await stored(r.rescuerId)).target_sos_id, 'sos-stale', 'kept in the row');
});

test('targetSosId: no other route lets a rescuer set it', async () => {
  const r = await h.createRescuer('target.other@example.com', official, { idNumber: 'T-5' });
  const auth = bearer(r.token);
  const sneak = { targetSosId: 'sneaky', target_sos_id: 'sneaky', target_sos_at: new Date().toISOString() };

  await h.api('PUT', '/api/rescuers/me', { name: 'Res Cuer', contactNumber: '09171234567', ...sneak }, auth);
  await h.api('PUT', '/api/rescuers/me/pod', { podId: 'ABCDEF12', ...sneak }, auth);
  await h.api('POST', '/api/rescuers/me/assignment/accept', sneak, auth);
  await h.api('POST', '/api/rescuers/me/assignment/arrived', sneak, auth);
  // The official-only location route refuses the rescuer's mobile token.
  const asOfficial = await h.api('POST', '/api/rescuers/location',
    { rescuerId: r.rescuerId, latitude: 6.9, longitude: 122.07, ...sneak }, auth);
  assert.ok([401, 403].includes(asOfficial.status), `status ${asOfficial.status}`);
  // Even an official's location route never writes the pick.
  assert.equal((await h.api('POST', '/api/rescuers/location',
    { rescuerId: r.rescuerId, latitude: 6.9, longitude: 122.07, ...sneak }, officialAuth)).status, 200);

  assert.deepEqual({ ...(await stored(r.rescuerId)) }, { target_sos_id: null, target_sos_at: null });
  await h.api('DELETE', '/api/rescuers/me/pod', undefined, auth);
});
