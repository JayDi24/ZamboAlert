// Dispatch → rescuer: the dashboard sends a rescuer to an SOS, the rescuer app
// reports progress, and both sides (rescuers row + citizen_sos row) stay in sync.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
let officialAuth;
let A, B, U;   // approved rescuers A and B, unapproved rescuer U
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('disp.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
  A = await h.createRescuer('disp.a@example.com', official, { firstName: 'Alma', lastName: 'Santos', idNumber: 'R-A' });
  B = await h.createRescuer('disp.b@example.com', official, { firstName: 'Ben', lastName: 'Cruz', idNumber: 'R-B' });
  U = await h.createRescuer('disp.u@example.com', official, { idNumber: 'R-U', approve: false });
});
after(async () => { await h.close(); });

const phone = r => ({ Authorization: `Bearer ${r.token}` });

let n = 0;
/** A fresh citizen with one open SOS; returns { id, ownerKey, clientId, citizen }. */
async function openSos(lat = 6.91, lng = 122.07) {
  n += 1;
  const citizen = await h.citizenSession(`disp.c${n}@example.com`, { firstName: 'Maria', lastName: `Lim${n}` });
  const clientId = `phone-disp-${n}`;
  const r = await h.api('POST', '/api/sos', { clientId, disasterType: 'flood', lat, lng },
    { Authorization: `Bearer ${citizen.token}` });
  assert.equal(r.status, 201, r.text);
  return { ...r.body, clientId, citizen };
}

const dispatch = (rescuerId, targetType, targetId, targetName) =>
  h.api('POST', '/api/rescuers/dispatch', { rescuerId, targetType, targetId, targetName }, officialAuth);
const assignment = async r => {
  const res = await h.api('GET', '/api/rescuers/me/assignment', undefined, phone(r));
  assert.equal(res.status, 200, res.text);
  return res.body.assignment;
};
const sosRow = id => h.dbGet('SELECT * FROM citizen_sos WHERE id=?', [id]);
const rescuerRow = r => h.dbGet('SELECT * FROM rescuers WHERE id=?', [r.rescuerId]);
const sosStatus = s => h.api('GET', `/api/sos/${s.id}/status`, undefined, { 'X-SOS-Key': s.ownerKey });

async function assertReleased(r) {
  const row = await rescuerRow(r);
  assert.equal(row.status, 'available');
  for (const col of ['assigned_target_type', 'assigned_target_id', 'assigned_target_name',
    'assignment_status', 'assigned_at', 'assignment_accepted_at', 'assignment_arrived_at']) {
    assert.equal(row[col], null, col);
  }
  assert.equal(await assignment(r), null);
}

async function assertBackInQueue(id) {
  const row = await sosRow(id);
  assert.equal(row.status, 'active');
  for (const col of ['assigned_rescuer_id', 'assigned_at', 'accepted_at', 'arrived_at']) assert.equal(row[col], null, col);
}

test('full flow: dispatch -> accept -> arrived -> resolve', async () => {
  const s = await openSos();
  const d = await dispatch(A.rescuerId, 'alert', s.id, 'SOS Maria');
  assert.equal(d.status, 200, d.text);
  assert.equal(d.body.rescuerId, A.rescuerId);
  assert.equal(typeof d.body.message, 'string');

  let row = await sosRow(s.id);
  assert.equal(row.status, 'assigned');
  assert.equal(row.assigned_rescuer_id, A.rescuerId);
  assert.ok(row.assigned_at);
  let r = await rescuerRow(A);
  assert.equal(r.status, 'en-route');
  assert.equal(r.assignment_status, 'assigned');
  assert.equal(r.assigned_target_type, 'alert');
  assert.equal(r.assigned_target_id, s.id);

  // The citizen's phone and the dashboard see who is coming.
  const st = await sosStatus(s);
  assert.equal(st.body.status, 'assigned');
  assert.equal(st.body.rescuerName, 'Alma Santos');
  assert.equal(st.body.assignedAt, row.assigned_at);
  const item = (await h.api('GET', '/api/sos', undefined, officialAuth)).body.find(x => x.id === s.id);
  assert.equal(item.assignedRescuerId, A.rescuerId);
  assert.equal(item.assignedRescuerName, 'Alma Santos');

  // The rescuer sees the assignment with its target.
  let a = await assignment(A);
  assert.deepEqual(
    { ...a, assignedAt: undefined },
    {
      targetType: 'alert', targetId: s.id, targetName: 'SOS Maria', status: 'assigned',
      assignedAt: undefined, acceptedAt: null, arrivedAt: null,
      target: {
        name: `Maria Lim${n}`, lat: 6.91, lng: 122.07, disasterType: 'flood',
        lastSeenAt: row.last_seen_at, sosStatus: 'assigned',
      },
    }
  );
  assert.equal(a.assignedAt, row.assigned_at);

  // accept
  const acc = await h.api('POST', '/api/rescuers/me/assignment/accept', {}, phone(A));
  assert.equal(acc.status, 200, acc.text);
  assert.equal(acc.body.assignment.status, 'accepted');
  assert.ok(acc.body.assignment.acceptedAt);
  row = await sosRow(s.id);
  assert.equal(row.status, 'accepted');
  assert.equal(row.accepted_at, acc.body.assignment.acceptedAt);
  const acc2 = await h.api('POST', '/api/rescuers/me/assignment/accept', {}, phone(A));
  assert.equal(acc2.status, 200);
  assert.equal(acc2.body.assignment.acceptedAt, acc.body.assignment.acceptedAt, 'idempotent');

  // arrived
  const arr = await h.api('POST', '/api/rescuers/me/assignment/arrived', {}, phone(A));
  assert.equal(arr.status, 200, arr.text);
  assert.equal(arr.body.assignment.status, 'arrived');
  assert.ok(arr.body.assignment.arrivedAt);
  assert.equal(arr.body.assignment.acceptedAt, acc.body.assignment.acceptedAt);
  assert.equal(arr.body.assignment.target.sosStatus, 'arrived');
  row = await sosRow(s.id);
  assert.equal(row.status, 'arrived');
  assert.equal(row.arrived_at, arr.body.assignment.arrivedAt);
  r = await rescuerRow(A);
  assert.equal(r.status, 'on-scene');
  const arr2 = await h.api('POST', '/api/rescuers/me/assignment/arrived', {}, phone(A));
  assert.equal(arr2.status, 200);
  assert.equal(arr2.body.assignment.arrivedAt, arr.body.assignment.arrivedAt, 'idempotent');
  // accept after arrived does not step back
  const acc3 = await h.api('POST', '/api/rescuers/me/assignment/accept', {}, phone(A));
  assert.equal(acc3.body.assignment.status, 'arrived');
  assert.equal((await sosStatus(s)).body.status, 'arrived');

  // official resolves the SOS -> rescuer released
  const res = await h.api('POST', `/api/sos/${s.id}/resolve`, {}, officialAuth);
  assert.equal(res.status, 200);
  row = await sosRow(s.id);
  assert.equal(row.status, 'resolved');
  assert.equal(row.assigned_rescuer_id, A.rescuerId, 'history kept on the SOS');
  await assertReleased(A);
  const done = await sosStatus(s);
  assert.equal(done.body.status, 'resolved');
  assert.equal(done.body.rescuerName, 'Alma Santos');
});

test('arrived without accept fills accepted_at', async () => {
  const s = await openSos();
  assert.equal((await dispatch(A.rescuerId, 'alert', s.id)).status, 200);
  const arr = await h.api('POST', '/api/rescuers/me/assignment/arrived', {}, phone(A));
  assert.equal(arr.status, 200);
  assert.ok(arr.body.assignment.acceptedAt);
  assert.equal(arr.body.assignment.targetName, `Maria Lim${n}`, 'defaults to the SOS name');
  const row = await sosRow(s.id);
  assert.equal(row.status, 'arrived');
  assert.ok(row.accepted_at);
  assert.ok(row.arrived_at);
  await h.api('POST', `/api/rescuers/resolve/${A.rescuerId}`, {}, officialAuth);
});

test('reassigning an SOS to another rescuer releases the first', async () => {
  const s = await openSos();
  assert.equal((await dispatch(A.rescuerId, 'alert', s.id)).status, 200);
  await h.api('POST', '/api/rescuers/me/assignment/accept', {}, phone(A));
  assert.equal((await dispatch(B.rescuerId, 'alert', s.id)).status, 200);

  await assertReleased(A);
  const row = await sosRow(s.id);
  assert.equal(row.status, 'assigned');
  assert.equal(row.assigned_rescuer_id, B.rescuerId);
  assert.equal(row.accepted_at, null, 'progress restarts for the new rescuer');
  assert.equal((await assignment(B)).targetId, s.id);
  assert.equal((await sosStatus(s)).body.rescuerName, 'Ben Cruz');
  // A has nothing to accept now
  assert.equal((await h.api('POST', '/api/rescuers/me/assignment/accept', {}, phone(A))).status, 409);
  await h.api('POST', `/api/rescuers/resolve/${B.rescuerId}`, {}, officialAuth);
});

test('sending a rescuer to another SOS puts the previous one back in the queue', async () => {
  const s1 = await openSos();
  const s2 = await openSos();
  assert.equal((await dispatch(A.rescuerId, 'alert', s1.id)).status, 200);
  await h.api('POST', '/api/rescuers/me/assignment/arrived', {}, phone(A));
  // matched by id_number this time
  assert.equal((await dispatch('R-A', 'alert', s2.id)).status, 200);
  await assertBackInQueue(s1.id);
  const row2 = await sosRow(s2.id);
  assert.equal(row2.status, 'assigned');
  assert.equal(row2.assigned_rescuer_id, A.rescuerId);
  const r = await rescuerRow(A);
  assert.equal(r.status, 'en-route');
  assert.equal(r.assignment_status, 'assigned');
  assert.equal(r.assignment_accepted_at, null);
  assert.equal(r.assignment_arrived_at, null);

  // Dispatching A to a victim also returns s2 to the queue.
  const log = await h.api('POST', '/api/logs/casualties', {
    victim_name: 'Pedro', status: 'injured', location: 'Purok 3', latitude: 6.92, longitude: 122.08, disaster_type: 'Flood',
  }, officialAuth);
  assert.equal(log.status, 201);
  assert.equal((await dispatch(A.rescuerId, 'victim', log.body.logId, 'Pedro')).status, 200);
  await assertBackInQueue(s2.id);
  const a = await assignment(A);
  assert.equal(a.targetType, 'victim');
  assert.equal(a.targetId, String(log.body.logId));
  assert.equal(a.status, 'assigned');
  assert.equal(a.target.name, 'Pedro');
  assert.equal(a.target.location, 'Purok 3');
  assert.equal(a.target.lat, 6.92);
  assert.equal(a.target.lng, 122.08);
  // Victim progress does not touch any SOS.
  assert.equal((await h.api('POST', '/api/rescuers/me/assignment/arrived', {}, phone(A))).body.assignment.status, 'arrived');
  await assertBackInQueue(s1.id);
  await h.api('POST', `/api/rescuers/resolve/${A.rescuerId}`, {}, officialAuth);
});

test('recall releases the rescuer and puts the SOS back in the queue', async () => {
  const s = await openSos();
  assert.equal((await dispatch(B.rescuerId, 'alert', s.id)).status, 200);
  await h.api('POST', '/api/rescuers/me/assignment/accept', {}, phone(B));
  const r = await h.api('POST', `/api/rescuers/resolve/${B.rescuerId}`, {}, officialAuth);
  assert.equal(r.status, 200);
  await assertReleased(B);
  await assertBackInQueue(s.id);
  assert.equal((await sosStatus(s)).body.rescuerName, null);
});

test('citizen cancel (and a superseding SOS) releases the rescuer', async () => {
  const s = await openSos();
  assert.equal((await dispatch(A.rescuerId, 'alert', s.id)).status, 200);
  const c = await h.api('DELETE', `/api/sos/${s.id}`, undefined, { 'X-SOS-Key': s.ownerKey });
  assert.equal(c.status, 200);
  assert.equal(c.body.status, 'cancelled');
  await assertReleased(A);

  const s2 = await openSos();
  assert.equal((await dispatch(A.rescuerId, 'alert', s2.id)).status, 200);
  const again = await h.api('POST', '/api/sos', { clientId: s2.clientId, disasterType: 'flood', lat: 6.9, lng: 122 },
    { Authorization: `Bearer ${s2.citizen.token}` });
  assert.equal(again.status, 201);
  assert.equal((await sosRow(s2.id)).status, 'cancelled');
  await assertReleased(A);
});

test('a rescuer released elsewhere is not touched when the old SOS closes', async () => {
  const s1 = await openSos();
  const s2 = await openSos();
  assert.equal((await dispatch(A.rescuerId, 'alert', s1.id)).status, 200);
  assert.equal((await dispatch(B.rescuerId, 'alert', s1.id)).status, 200); // A released
  assert.equal((await dispatch(A.rescuerId, 'alert', s2.id)).status, 200);
  // s1 is resolved: B is released, A (now on s2) keeps its assignment.
  assert.equal((await h.api('POST', `/api/sos/${s1.id}/resolve`, {}, officialAuth)).status, 200);
  await assertReleased(B);
  assert.equal((await assignment(A)).targetId, s2.id);
  assert.equal((await sosRow(s2.id)).status, 'assigned');
  await h.api('POST', `/api/rescuers/resolve/${A.rescuerId}`, {}, officialAuth);
});

test('dispatch errors: unknown rescuer, unverified rescuer, unknown or closed SOS, bad input, auth', async () => {
  const s = await openSos();
  assert.equal((await dispatch(999999, 'alert', s.id)).status, 404);
  assert.equal((await dispatch('NO-SUCH-ID', 'alert', s.id)).status, 404);
  const unv = await dispatch(U.rescuerId, 'alert', s.id);
  assert.equal(unv.status, 409);
  assert.equal((await sosRow(s.id)).status, 'active');
  assert.equal((await dispatch(A.rescuerId, 'alert', 'SOS-00000000')).status, 404);
  assert.equal((await dispatch(A.rescuerId, 'fire-truck', s.id)).status, 400);
  assert.equal((await dispatch(A.rescuerId, 'alert')).status, 400);
  assert.equal((await dispatch(undefined, 'alert', s.id)).status, 400);
  assert.equal((await h.api('POST', '/api/rescuers/dispatch', { rescuerId: A.rescuerId, targetType: 'alert', targetId: s.id })).status, 401);
  assert.equal((await h.api('POST', '/api/rescuers/dispatch', { rescuerId: A.rescuerId, targetType: 'alert', targetId: s.id }, phone(A))).status, 403);

  // closed SOS (cancelled, then resolved)
  await h.api('DELETE', `/api/sos/${s.id}`, undefined, { 'X-SOS-Key': s.ownerKey });
  assert.equal((await dispatch(A.rescuerId, 'alert', s.id)).status, 409);
  const s2 = await openSos();
  await h.api('POST', `/api/sos/${s2.id}/resolve`, {}, officialAuth);
  assert.equal((await dispatch(A.rescuerId, 'alert', s2.id)).status, 409);
  await assertReleased(A);
});

test('assignment routes: 409 with no assignment, rescuer session required', async () => {
  await h.api('POST', `/api/rescuers/resolve/${B.rescuerId}`, {}, officialAuth);
  assert.equal(await assignment(B), null);
  const acc = await h.api('POST', '/api/rescuers/me/assignment/accept', {}, phone(B));
  assert.equal(acc.status, 409);
  assert.equal(typeof acc.body.message, 'string');
  assert.equal((await h.api('POST', '/api/rescuers/me/assignment/arrived', {}, phone(B))).status, 409);

  assert.equal((await h.api('GET', '/api/rescuers/me/assignment')).status, 401);
  assert.equal((await h.api('POST', '/api/rescuers/me/assignment/accept', {})).status, 401);
  assert.equal((await h.api('GET', '/api/rescuers/me/assignment', undefined, officialAuth)).status, 401);
  const s = await openSos();
  assert.equal((await h.api('GET', '/api/rescuers/me/assignment', undefined, { Authorization: `Bearer ${s.citizen.token}` })).status, 401);
});

test('deleting a rescuer puts their open SOS back in the queue', async () => {
  const official = officialAuth.Authorization.slice('Bearer '.length);
  const D = await h.createRescuer('disp.del@example.com', official, { idNumber: 'R-DEL' });
  const s = await openSos();
  assert.equal((await dispatch(D.rescuerId, 'alert', s.id)).status, 200);
  assert.equal((await h.api('POST', '/api/rescuers/me/assignment/accept', {}, phone(D))).status, 200);
  assert.equal((await sosRow(s.id)).status, 'accepted');

  const del = await h.api('DELETE', `/api/rescuers/${D.rescuerId}`, undefined, officialAuth);
  assert.equal(del.status, 200, del.text);
  await assertBackInQueue(s.id);
  const st = await sosStatus(s);
  assert.equal(st.body.status, 'active');
  assert.equal(st.body.rescuerName, null);
});

test('un-approving a rescuer puts their open SOS back in the queue and clears the assignment', async () => {
  const official = officialAuth.Authorization.slice('Bearer '.length);
  const P = await h.createRescuer('disp.unappr@example.com', official, { idNumber: 'R-UNA' });
  const s = await openSos();
  assert.equal((await dispatch(P.rescuerId, 'alert', s.id)).status, 200);
  assert.equal((await h.api('POST', '/api/rescuers/me/assignment/arrived', {}, phone(P))).status, 200);
  assert.equal((await sosRow(s.id)).status, 'arrived');

  const rej = await h.api('POST', `/api/admin/rescuers/${P.userId}/reject`, {}, h.admin);
  assert.equal(rej.status, 200, rej.text);
  await assertBackInQueue(s.id);
  const r = await rescuerRow(P);
  assert.equal(r.is_verified, 0);
  assert.equal(r.status, 'offline');
  for (const col of ['assigned_target_type', 'assigned_target_id', 'assignment_status', 'assigned_at']) {
    assert.equal(r[col], null, col);
  }
  // The SOS can be dispatched to someone else.
  assert.equal((await dispatch(B.rescuerId, 'alert', s.id)).status, 200);
  await h.api('POST', `/api/rescuers/resolve/${B.rescuerId}`, {}, officialAuth);
});
