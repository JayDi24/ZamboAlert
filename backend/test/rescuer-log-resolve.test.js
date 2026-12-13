// A rescuer logging a victim SAFE (POST /api/logs/rescuer) resolves that
// citizen's SOS: by sos_id, or by beacon name + type when exactly one open SOS
// matches. Re-sent logs answer OK again; closed SOS stay as they are.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
let officialAuth;
let R;   // approved rescuer
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('logres.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
  R = await h.createRescuer('logres.r@example.com', official, { firstName: 'Rico', lastName: 'Diaz', idNumber: 'R-L' });
});
after(async () => { await h.close(); });

const phone = () => ({ Authorization: `Bearer ${R.token}` });

let n = 0;
/** A fresh citizen with one open SOS; returns { id, ownerKey }. */
async function openSos(firstName, disasterType = 'flood') {
  n += 1;
  const citizen = await h.citizenSession(`logres.c${n}@example.com`, { firstName, lastName: `Lim${n}` });
  const r = await h.api('POST', '/api/sos', { clientId: `phone-logres-${n}`, disasterType, lat: 6.91, lng: 122.07 },
    { Authorization: `Bearer ${citizen.token}` });
  assert.equal(r.status, 201, r.text);
  return r.body;
}

const sosRow = id => h.dbGet('SELECT * FROM citizen_sos WHERE id=?', [id]);
const log = body => h.api('POST', '/api/logs/rescuer', { log_type: 'victim_update', victim_label: 'V', ...body }, phone());

test('safe + sos_id resolves the SOS and frees the assigned rescuer', async () => {
  const s = await openSos('Alma');
  const d = await h.api('POST', '/api/rescuers/dispatch',
    { rescuerId: R.rescuerId, targetType: 'alert', targetId: s.id, targetName: 'SOS Alma' }, officialAuth);
  assert.equal(d.status, 200, d.text);

  const r = await log({ victim_status: ' Safe ', sos_id: s.id, client_id: 'logres_safe_1' });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(r.body.sos_resolved, [s.id]);

  const row = await sosRow(s.id);
  assert.equal(row.status, 'resolved');
  assert.ok(row.resolved_at);
  assert.equal(row.resolved_by, 'logres.r@example.com');
  const rescuer = await h.dbGet('SELECT * FROM rescuers WHERE id=?', [R.rescuerId]);
  assert.equal(rescuer.status, 'available');
  assert.equal(rescuer.assigned_target_id, null);

  const stored = await h.dbGet('SELECT sos_id FROM rescuer_reports WHERE id=?', [r.body.id]);
  assert.equal(stored.sos_id, s.id);

  // The citizen's phone sees it closed; the dashboard map no longer shows it.
  const st = await h.api('GET', `/api/sos/${s.id}/status`, undefined, { 'X-SOS-Key': s.ownerKey });
  assert.equal(st.body.status, 'resolved');

  // The same log re-sent (lost answer) still answers OK and resolves nothing new.
  const again = await log({ victim_status: 'safe', sos_id: s.id, client_id: 'logres_safe_1' });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.id, r.body.id);
  assert.deepEqual(again.body.sos_resolved, []);
});

test('a repeated client_id still resolves when the first try did not reach the SOS', async () => {
  const s = await openSos('Bela');
  // First copy stored without a link (e.g. sent before the app knew the id).
  const first = await log({ victim_status: 'safe', client_id: 'logres_dup_2' });
  assert.equal(first.status, 201, first.text);
  assert.deepEqual(first.body.sos_resolved, []);
  const again = await log({ victim_status: 'safe', sos_id: s.id, client_id: 'logres_dup_2' });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.duplicate, true);
  assert.deepEqual(again.body.sos_resolved, [s.id]);
  assert.equal((await sosRow(s.id)).status, 'resolved');
});

test('injured + sos_id does not resolve', async () => {
  const s = await openSos('Cora');
  const r = await log({ victim_status: 'injured', sos_id: s.id });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(r.body.sos_resolved, []);
  assert.equal((await sosRow(s.id)).status, 'active');
  const stored = await h.dbGet('SELECT sos_id FROM rescuer_reports WHERE id=?', [r.body.id]);
  assert.equal(stored.sos_id, s.id);
});

test('match name with exactly one open SOS resolves it', async () => {
  const s = await openSos('Dédé');   // beacon name "Dede"
  const other = await openSos('Dexter', 'earthquake');
  const r = await log({ victim_status: 'safe', sos_match_name: 'DEDE', sos_match_type: 'FLOOD' });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(r.body.sos_resolved, [s.id]);
  assert.equal((await sosRow(s.id)).status, 'resolved');
  assert.equal((await sosRow(other.id)).status, 'active');
  const stored = await h.dbGet('SELECT sos_id FROM rescuer_reports WHERE id=?', [r.body.id]);
  assert.equal(stored.sos_id, s.id);
});

test('match name with two open SOS resolves none', async () => {
  const a = await openSos('Elena');
  const b = await openSos('Elena');
  const r = await log({ victim_status: 'safe', sos_match_name: 'Elen', sos_match_type: 'flood' });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(r.body.sos_resolved, []);
  assert.equal((await sosRow(a.id)).status, 'active');
  assert.equal((await sosRow(b.id)).status, 'active');
  const stored = await h.dbGet('SELECT sos_id FROM rescuer_reports WHERE id=?', [r.body.id]);
  assert.equal(stored.sos_id, null);
});

test('an already cancelled SOS stays cancelled; unknown ids and bad types are ignored', async () => {
  const s = await openSos('Fely');
  const c = await h.api('DELETE', `/api/sos/${s.id}`, undefined, { 'X-SOS-Key': s.ownerKey });
  assert.equal(c.status, 200, c.text);
  const r = await log({ victim_status: 'safe', sos_id: s.id });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(r.body.sos_resolved, []);
  assert.equal((await sosRow(s.id)).status, 'cancelled');

  const unknown = await log({ victim_status: 'safe', sos_id: 'SOS-NOPE0000' });
  assert.equal(unknown.status, 201, unknown.text);
  assert.deepEqual(unknown.body.sos_resolved, []);

  const g = await openSos('Gina');
  const bad = await log({ victim_status: 'safe', sos_id: 42, sos_match_name: ['Gina'] });
  assert.equal(bad.status, 201, bad.text);
  assert.deepEqual(bad.body.sos_resolved, []);
  assert.equal((await sosRow(g.id)).status, 'active');
});

test('a re-sent name-matched log does not close a namesake that opened since', async () => {
  const first = await openSos('Hana');
  const r = await log({ victim_status: 'safe', sos_match_name: 'Hana', sos_match_type: 'flood', client_id: 'logres_name_3' });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(r.body.sos_resolved, [first.id]);
  const namesake = await openSos('Hana');
  const again = await log({ victim_status: 'safe', sos_match_name: 'Hana', sos_match_type: 'flood', client_id: 'logres_name_3' });
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(again.body.sos_resolved, []);
  assert.equal((await sosRow(namesake.id)).status, 'active');
});

test('a re-sent log that first matched several SOS never closes a namesake later', async () => {
  const a = await openSos('Bettina');
  const b = await openSos('Bettina');
  const body = { victim_status: 'safe', sos_match_name: 'Bettina', sos_match_type: 'flood', client_id: 'resend-ambig-01' };
  const first = await log(body);
  assert.equal(first.status, 201, first.text);
  assert.deepEqual(first.body.sos_resolved, []);
  const r = await h.api('POST', `/api/sos/${a.id}/resolve`, {}, officialAuth);
  assert.equal(r.status, 200, r.text);
  const again = await log(body);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.duplicate, true);
  assert.deepEqual(again.body.sos_resolved, []);
  assert.notEqual((await sosRow(b.id)).status, 'resolved');
});

test('a safe log made offline before a newer SOS does not close that SOS', async () => {
  // Rescuer marks "Joy" safe with no internet; the citizen sends a new SOS before the log arrives.
  const s = await openSos('Joy');
  await new Promise(r => setTimeout(r, 20));
  const late = await log({ victim_status: 'safe', sos_match_name: 'Joy', sos_match_type: 'flood', age_ms: 60_000 });
  assert.equal(late.status, 201, late.text);
  assert.deepEqual(late.body.sos_resolved, []);
  assert.equal((await sosRow(s.id)).status, 'active');

  // The same rule by recorded_at alone (older apps send no age_ms).
  const old = new Date(Date.now() - 60_000).toISOString();
  const viaClock = await log({ victim_status: 'safe', sos_match_name: 'Joy', sos_match_type: 'flood', recorded_at: old });
  assert.deepEqual(viaClock.body.sos_resolved, []);
  assert.equal((await sosRow(s.id)).status, 'active');

  // Made after the SOS: closes it.
  const now = await log({ victim_status: 'safe', sos_match_name: 'Joy', sos_match_type: 'flood', age_ms: 0 });
  assert.deepEqual(now.body.sos_resolved, [s.id]);
});

test('age_ms wins over a wrong phone clock; a bad age_ms is ignored', async () => {
  const s = await openSos('Kara');
  await new Promise(r => setTimeout(r, 20));
  // Phone clock 1 h behind, but the log was made just now.
  const behind = new Date(Date.now() - 60 * 60_000).toISOString();
  const r = await log({ victim_status: 'safe', sos_match_name: 'Kara', sos_match_type: 'flood', recorded_at: behind, age_ms: 0 });
  assert.deepEqual(r.body.sos_resolved, [s.id]);

  const t = await openSos('Lorna');
  const bad = await log({ victim_status: 'safe', sos_match_name: 'Lorna', sos_match_type: 'flood', age_ms: -5 });
  assert.deepEqual(bad.body.sos_resolved, [t.id]);
});
