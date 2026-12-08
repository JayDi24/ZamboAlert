// The signed-in official reads and edits their own profile (Settings → Account).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

const EMAIL = 'profile.official@example.com';
let h;
let auth;
before(async () => {
  h = await startApp();
  auth = { Authorization: `Bearer ${await h.approvedOfficialToken(EMAIL)}` };
});
after(async () => { await h.close(); });

test('profile routes need an official JWT', async () => {
  assert.equal((await h.api('GET', '/api/officials/me')).status, 401);
  assert.equal((await h.api('PUT', '/api/officials/me', { firstName: 'A', lastName: 'B' })).status, 401);
});

test('GET /api/officials/me returns the signed-in official', async () => {
  const r = await h.api('GET', '/api/officials/me', undefined, auth);
  assert.equal(r.status, 200);
  assert.equal(r.body.firstName, 'Ofi');
  assert.equal(r.body.lastName, 'Cial');
  assert.equal(r.body.email, EMAIL);
  assert.equal(r.body.jobTitle, '');
  assert.equal(r.body.station, '');
  assert.ok(r.body.createdAt);
});

test('PUT /api/officials/me saves name, title and station; email is not changed', async () => {
  const r = await h.api('PUT', '/api/officials/me', {
    firstName: '  Maria ', lastName: 'Dela Cruz', jobTitle: 'Barangay Captain', station: 'Tumaga Barangay Hall',
    email: 'other@example.com',
  }, auth);
  assert.equal(r.status, 200);
  assert.equal(r.body.firstName, 'Maria');
  assert.equal(r.body.lastName, 'Dela Cruz');
  assert.equal(r.body.jobTitle, 'Barangay Captain');
  assert.equal(r.body.station, 'Tumaga Barangay Hall');
  assert.equal(r.body.email, EMAIL);

  const row = await h.dbGet('SELECT first_name, last_name, job_title, station FROM users WHERE email=?', [EMAIL]);
  assert.deepEqual({ ...row }, {
    first_name: 'Maria', last_name: 'Dela Cruz', job_title: 'Barangay Captain', station: 'Tumaga Barangay Hall',
  });
  assert.equal((await h.dbGet('SELECT COUNT(*) n FROM users WHERE email=?', ['other@example.com'])).n, 0);

  // Empty title/station clear them.
  const c = await h.api('PUT', '/api/officials/me', { firstName: 'Maria', lastName: 'Dela Cruz', jobTitle: '', station: '' }, auth);
  assert.equal(c.status, 200);
  assert.equal(c.body.jobTitle, '');
  assert.equal(c.body.station, '');
});

test('PUT /api/officials/me rejects missing or overlong fields', async () => {
  const bad = [
    {}, { firstName: '', lastName: 'X' }, { firstName: 'X', lastName: '   ' }, { firstName: 5, lastName: 'X' },
    { firstName: 'X'.repeat(61), lastName: 'X' }, { firstName: 'X', lastName: 'X', jobTitle: 'X'.repeat(81) },
    { firstName: 'X', lastName: 'X', station: 7 },
  ];
  for (const body of bad) {
    const r = await h.api('PUT', '/api/officials/me', body, auth);
    assert.equal(r.status, 400, `body ${JSON.stringify(body)}`);
    assert.ok(r.body.message);
  }
});
