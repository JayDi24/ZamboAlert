// The citizen's own SOS status (X-SOS-Key routes) carries the assigned rescuer's
// live position while the rescuer is online and the SOS is assigned/accepted/arrived.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
let officialAuth;
let A;
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('pos.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
  A = await h.createRescuer('pos.a@example.com', official, { firstName: 'Alma', lastName: 'Santos', idNumber: 'R-PA' });
});
after(async () => { await h.close(); });

const phone = r => ({ Authorization: `Bearer ${r.token}` });

let n = 0;
async function openSos() {
  n += 1;
  const citizen = await h.citizenSession(`pos.c${n}@example.com`, { firstName: 'Maria', lastName: `Lim${n}` });
  const r = await h.api('POST', '/api/sos', { clientId: `phone-pos-${n}`, disasterType: 'flood', lat: 6.91, lng: 122.07 },
    { Authorization: `Bearer ${citizen.token}` });
  assert.equal(r.status, 201, r.text);
  return r.body;
}
const ownerKey = s => ({ 'X-SOS-Key': s.ownerKey });
const sosStatus = s => h.api('GET', `/api/sos/${s.id}/status`, undefined, ownerKey(s));
const dispatch = (rescuerId, s) =>
  h.api('POST', '/api/rescuers/dispatch', { rescuerId, targetType: 'alert', targetId: s.id, targetName: 'SOS' }, officialAuth);
const postLocation = body => h.api('POST', '/api/rescuers/me/location', body, phone(A));

test('no rescuer assigned: rescuer is null', async () => {
  const s = await openSos();
  const st = await sosStatus(s);
  assert.equal(st.status, 200, st.text);
  assert.equal(st.body.status, 'active');
  assert.equal(st.body.rescuer, null);

  const hb = await h.api('PUT', `/api/sos/${s.id}`, { lat: 6.92, lng: 122.08 }, ownerKey(s));
  assert.equal(hb.status, 200, hb.text);
  assert.equal(hb.body.rescuer, null);
});

test('assigned, rescuer online: status and heartbeat carry the position; stale or resolved: null', async () => {
  const s = await openSos();
  const d = await dispatch(A.rescuerId, s);
  assert.equal(d.status, 200, d.text);

  // Assigned but the rescuer never sent a location yet.
  let st = await sosStatus(s);
  assert.equal(st.body.status, 'assigned');
  assert.equal(st.body.rescuer, null);

  const loc = await postLocation({ lat: 6.915, lng: 122.075, accuracy: 12 });
  assert.equal(loc.status, 200, loc.text);
  const row = await h.dbGet('SELECT location_updated_at FROM rescuers WHERE id=?', [A.rescuerId]);

  st = await sosStatus(s);
  assert.equal(st.status, 200, st.text);
  assert.deepEqual(st.body.rescuer, { lat: 6.915, lng: 122.075, accuracy: 12, updatedAt: row.location_updated_at });

  const hb = await h.api('PUT', `/api/sos/${s.id}`, { lat: 6.92, lng: 122.08 }, ownerKey(s));
  assert.equal(hb.status, 200, hb.text);
  assert.equal(hb.body.rescuer.lat, 6.915);
  assert.equal(hb.body.rescuer.lng, 122.075);

  // Accepted too; no accuracy sent -> accuracy null.
  const acc = await h.api('POST', '/api/rescuers/me/assignment/accept', {}, phone(A));
  assert.equal(acc.status, 200, acc.text);
  await postLocation({ lat: 6.916, lng: 122.076, recordedAt: Date.now() + 1000 });
  st = await sosStatus(s);
  assert.equal(st.body.status, 'accepted');
  assert.equal(st.body.rescuer.lat, 6.916);

  // Last contact older than 60 s: offline -> null.
  const twoMinAgo = new Date(Date.now() - 120 * 1000).toISOString();
  await h.dbRun('UPDATE rescuers SET location_updated_at=? WHERE id=?', [twoMinAgo, A.rescuerId]);
  st = await sosStatus(s);
  assert.equal(st.body.status, 'accepted');
  assert.equal(st.body.rescuer, null);

  // Back online, then the official resolves: null.
  await postLocation({ lat: 6.917, lng: 122.077, recordedAt: Date.now() + 2000 });
  st = await sosStatus(s);
  assert.ok(st.body.rescuer);
  const res = await h.api('POST', `/api/sos/${s.id}/resolve`, {}, officialAuth);
  assert.equal(res.status, 200, res.text);
  st = await sosStatus(s);
  assert.equal(st.body.status, 'resolved');
  assert.equal(st.body.rescuer, null);
});

test('the rescuer position is not exposed on GET /api/sos', async () => {
  const s = await openSos();
  await dispatch(A.rescuerId, s);
  await postLocation({ lat: 6.918, lng: 122.078, recordedAt: Date.now() + 3000 });
  const list = await h.api('GET', '/api/sos', undefined, officialAuth);
  assert.equal(list.status, 200, list.text);
  const item = list.body.find(i => i.id === s.id);
  assert.ok(item);
  assert.equal(item.rescuer, undefined);
});
