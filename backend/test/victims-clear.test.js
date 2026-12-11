// POST /api/logs/victims/clear: the dashboard's "Clear" on the Victims tab.
// Victim updates are hidden (cleared_at), not deleted, so a log a phone
// re-sends later is still seen as a duplicate. Casualty records are deleted.
// Other rescuer logs (casualty counts) stay.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
let officialAuth;
let R;
before(async () => {
  h = await startApp();
  const official = await h.approvedOfficialToken('vclear.official@example.com');
  officialAuth = { Authorization: `Bearer ${official}` };
  R = await h.createRescuer('vclear.r@example.com', official, { firstName: 'Vic', lastName: 'Cruz', idNumber: 'R-V' });
});
after(async () => { await h.close(); });

const phone = () => ({ Authorization: `Bearer ${R.token}` });

test('needs an official', async () => {
  const r = await h.api('POST', '/api/logs/victims/clear', {});
  assert.equal(r.status, 401);
  const p = await h.api('POST', '/api/logs/victims/clear', {}, phone());
  assert.ok(p.status === 401 || p.status === 403, p.text);
});

test('clears victim updates and casualty records, keeps other logs', async () => {
  const v = await h.api('POST', '/api/logs/rescuer',
    { log_type: 'victim_update', victim_label: 'Ana', victim_status: 'injured', client_id: 'vclear_1' }, phone());
  assert.equal(v.status, 201, v.text);
  const c = await h.api('POST', '/api/logs/rescuer',
    { log_type: 'casualty_count', casualty_count: 3, client_id: 'vclear_2' }, phone());
  assert.equal(c.status, 201, c.text);
  const cas = await h.api('POST', '/api/logs/casualties',
    { victim_name: 'Ben', status: 'Injured', disaster_type: 'Flood', location: 'Zone 1' }, officialAuth);
  assert.ok(cas.status === 200 || cas.status === 201, cas.text);

  const r = await h.api('POST', '/api/logs/victims/clear', {}, officialAuth);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.victimUpdatesCleared, 1);
  assert.equal(r.body.casualtiesCleared, 1);

  const logs = await h.api('GET', '/api/logs/rescuer', undefined, officialAuth);
  assert.equal(logs.status, 200);
  assert.equal(logs.body.filter(l => l.log_type === 'victim_update').length, 0);
  assert.equal(logs.body.filter(l => l.log_type === 'casualty_count').length, 1);

  const casualties = await h.api('GET', '/api/logs/casualties', undefined, officialAuth);
  assert.equal(casualties.body.length, 0);

  // The row is kept, so the same log re-sent is still a duplicate and stays hidden.
  const again = await h.api('POST', '/api/logs/rescuer',
    { log_type: 'victim_update', victim_label: 'Ana', victim_status: 'injured', client_id: 'vclear_1' }, phone());
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.duplicate, true);
  const after = await h.api('GET', '/api/logs/rescuer', undefined, officialAuth);
  assert.equal(after.body.filter(l => l.log_type === 'victim_update').length, 0);

  // A new update after the clear shows.
  const fresh = await h.api('POST', '/api/logs/rescuer',
    { log_type: 'victim_update', victim_label: 'Cara', victim_status: 'trapped', client_id: 'vclear_3' }, phone());
  assert.equal(fresh.status, 201, fresh.text);
  const latest = await h.api('GET', '/api/logs/rescuer', undefined, officialAuth);
  assert.deepEqual(latest.body.filter(l => l.log_type === 'victim_update').map(l => l.victim_label), ['Cara']);
});
