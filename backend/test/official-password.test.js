// The signed-in official changes their own password (Settings → Account).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

const OLD = 'Official#123';
const NEW = 'Changed#456';
let h;

before(async () => { h = await startApp(); });
after(async () => { await h.close(); });

const change = (body, auth) => h.api('POST', '/api/officials/me/password', body, auth);
const login = (email, password) => h.api('POST', '/api/auth/login', { email, password });

async function official(email) {
  return { Authorization: `Bearer ${await h.approvedOfficialToken(email)}` };
}

test('password change needs an official JWT', async () => {
  const r = await change({ currentPassword: OLD, newPassword: NEW }, {});
  assert.equal(r.status, 401);
});

test('a correct change updates both hashes, so web and mobile logins use the new password', async () => {
  const email = 'pw.ok@example.com';
  const auth = await official(email);
  const before = await h.dbGet('SELECT id, password_hash, password_bcrypt FROM users WHERE email=?', [email]);
  await h.dbRun('INSERT INTO trusted_devices (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
    ['remembered-browser', before.id, Date.now() + 60_000]);

  const r = await change({ currentPassword: OLD, newPassword: NEW }, auth);
  assert.equal(r.status, 200);
  assert.ok(r.body.message);

  const after = await h.dbGet('SELECT password_hash, password_bcrypt FROM users WHERE email=?', [email]);
  assert.notEqual(after.password_hash, before.password_hash);
  assert.notEqual(after.password_bcrypt, before.password_bcrypt);

  assert.equal((await login(email, OLD)).status, 400);
  const ok = await login(email, NEW);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.requires2fa, true);

  // Remembered browsers must pass 2FA again, as after a password reset.
  const left = await h.dbGet('SELECT COUNT(*) n FROM trusted_devices WHERE user_id=?', [before.id]);
  assert.equal(left.n, 0);
});

test('a wrong current password is refused and counts toward the login lockout', async () => {
  const email = 'pw.wrong@example.com';
  const auth = await official(email);
  const r = await change({ currentPassword: 'Nope#0000', newPassword: NEW }, auth);
  assert.equal(r.status, 400);
  assert.ok(r.body.message);
  const row = await h.dbGet('SELECT failed_attempts FROM users WHERE email=?', [email]);
  assert.equal(row.failed_attempts, 1);
  assert.equal((await login(email, OLD)).status, 200);

  // Five wrong guesses lock the account; the next try is refused even with the right password.
  for (let i = 0; i < 5; i++) await change({ currentPassword: 'Nope#0000', newPassword: NEW }, auth);
  const locked = await change({ currentPassword: OLD, newPassword: NEW }, auth);
  assert.equal(locked.status, 429);
});

test('invalid new passwords are refused', async () => {
  const email = 'pw.bad@example.com';
  const auth = await official(email);
  const bad = [
    {}, { currentPassword: OLD }, { newPassword: NEW }, { currentPassword: OLD, newPassword: 'Ab#1' },
    { currentPassword: OLD, newPassword: OLD }, { currentPassword: OLD, newPassword: 12345678 },
    { currentPassword: OLD, newPassword: 'A#1' + 'x'.repeat(126) },
  ];
  for (const body of bad) {
    const r = await change(body, auth);
    assert.equal(r.status, 400, `body ${JSON.stringify(body)}`);
    assert.ok(r.body.message);
  }
  assert.equal((await login(email, OLD)).status, 200);
});
