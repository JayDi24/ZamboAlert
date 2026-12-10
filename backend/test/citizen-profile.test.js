// The signed-in citizen edits their own profile from the app's Settings:
// name, contact number, profile photo, password.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

const PASSWORD = 'Citizen#123';
// Smallest JPEG/PNG headers the server recognises by magic bytes.
const JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4]).toString('base64');
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).toString('base64');

let h;
before(async () => { h = await startApp(); });
after(async () => { await h.close(); });

async function citizen(email) {
  const s = await h.citizenSession(email);
  return { ...s, auth: { Authorization: `Bearer ${s.token}` } };
}

test('profile routes need a citizen token', async () => {
  for (const [method, path] of [
    ['GET', '/api/citizens/me'], ['PUT', '/api/citizens/me'],
    ['GET', '/api/citizens/me/photo'], ['PUT', '/api/citizens/me/photo'],
    ['DELETE', '/api/citizens/me/photo'], ['POST', '/api/citizens/me/password'],
  ]) {
    const r = await h.api(method, path, method === 'GET' ? undefined : {});
    assert.equal(r.status, 401, `${method} ${path}`);
  }
});

test('reads the profile, and saves name and contact number', async () => {
  const c = await citizen('profile.edit@example.com');
  const r0 = await h.api('GET', '/api/citizens/me', undefined, c.auth);
  assert.equal(r0.status, 200);
  assert.equal(r0.body.email, 'profile.edit@example.com');
  assert.equal(r0.body.contactNumber, '09170000000');
  assert.equal(r0.body.hasPhoto, false);

  const r = await h.api('PUT', '/api/citizens/me',
    { firstName: ' Maria ', lastName: 'Santos', contactNumber: '+63 917-555-1234' }, c.auth);
  assert.equal(r.status, 200);
  assert.equal(r.body.firstName, 'Maria');
  assert.equal(r.body.contactNumber, '+639175551234');
  assert.equal(r.body.user.name, 'Maria Santos');
  assert.equal(r.body.user.contactNumber, '+639175551234');

  const row = await h.dbGet('SELECT first_name, contact_number, phone_number FROM users WHERE id=?', [c.userId]);
  assert.deepEqual({ ...row }, { first_name: 'Maria', contact_number: '+639175551234', phone_number: '+639175551234' });
});

test('refuses bad names and numbers without changing anything', async () => {
  const c = await citizen('profile.bad@example.com');
  const bad = [
    {}, { firstName: '', lastName: 'X', contactNumber: '09171234567' },
    { firstName: 'A', lastName: 'X'.repeat(61), contactNumber: '09171234567' },
    { firstName: 'A', lastName: 'B', contactNumber: '12345' },
    { firstName: 'A', lastName: 'B', contactNumber: '0817 123 4567' },
    { firstName: 'A', lastName: 'B', contactNumber: 9171234567 },
  ];
  for (const body of bad) {
    const r = await h.api('PUT', '/api/citizens/me', body, c.auth);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(r.body.message);
  }
  const row = await h.dbGet('SELECT first_name, contact_number FROM users WHERE id=?', [c.userId]);
  assert.equal(row.first_name, 'Cita');
  assert.equal(row.contact_number, '09170000000');
});

test('sets, replaces, reads and removes the profile photo; only the owner sees it', async () => {
  const c = await citizen('profile.photo@example.com');
  const other = await citizen('profile.other@example.com');

  assert.equal((await h.api('GET', '/api/citizens/me/photo', undefined, c.auth)).status, 404);
  const set = await h.api('PUT', '/api/citizens/me/photo', { photo: JPEG }, c.auth);
  assert.equal(set.status, 200);
  assert.equal(set.body.hasPhoto, true);

  const rep = await h.api('PUT', '/api/citizens/me/photo', { photo: `data:image/png;base64,${PNG}` }, c.auth);
  assert.equal(rep.status, 200);
  const got = await h.api('GET', '/api/citizens/me', undefined, c.auth);
  assert.equal(got.body.hasPhoto, true);
  assert.equal(got.body.photoAt, rep.body.photoAt);

  const raw = await h.api('GET', '/api/citizens/me/photo', undefined, c.auth);
  assert.equal(raw.status, 200);
  assert.equal((await h.api('GET', '/api/citizens/me/photo', undefined, other.auth)).status, 404);

  assert.equal((await h.api('DELETE', '/api/citizens/me/photo', undefined, c.auth)).status, 200);
  assert.equal((await h.api('GET', '/api/citizens/me', undefined, c.auth)).body.hasPhoto, false);
});

test('refuses photos that are not images', async () => {
  const c = await citizen('profile.notimg@example.com');
  for (const photo of [undefined, '', 'not base64!', Buffer.from('hello world').toString('base64')]) {
    const r = await h.api('PUT', '/api/citizens/me/photo', { photo }, c.auth);
    assert.equal(r.status, 400, String(photo));
  }
});

test('changes the password after checking the current one', async () => {
  const email = 'profile.pw@example.com';
  const c = await citizen(email);
  const login = password => h.api('POST', '/api/auth/login', { email, password, role: 'citizen' });

  const wrong = await h.api('POST', '/api/citizens/me/password',
    { currentPassword: 'Nope#0000', newPassword: 'Changed#456' }, c.auth);
  assert.equal(wrong.status, 400);
  const row = await h.dbGet('SELECT failed_attempts FROM users WHERE id=?', [c.userId]);
  assert.equal(row.failed_attempts, 1);

  for (const body of [{}, { currentPassword: PASSWORD, newPassword: 'short' }, { currentPassword: PASSWORD, newPassword: PASSWORD }]) {
    assert.equal((await h.api('POST', '/api/citizens/me/password', body, c.auth)).status, 400, JSON.stringify(body));
  }

  const ok = await h.api('POST', '/api/citizens/me/password',
    { currentPassword: PASSWORD, newPassword: 'Changed#456' }, c.auth);
  assert.equal(ok.status, 200);
  assert.equal((await login(PASSWORD)).status, 400);
  assert.equal((await login('Changed#456')).status, 200);
});
