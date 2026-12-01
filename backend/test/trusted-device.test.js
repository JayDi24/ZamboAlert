const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, sha256Hex } = require('./_helpers');

let h;
const email = 'trusted.official@example.com';
const otherEmail = 'other.official@example.com';
const password = 'Official#123';
const DAY_MS = 24 * 60 * 60 * 1000;

before(async () => {
  h = await startApp();
  for (const address of [email, otherEmail]) {
    const id = await h.registerOfficial(address, password);
    await h.approveOfficial(id);
  }
});
after(async () => { await h.close(); });

const login = (deviceToken, address = email, pass = password) =>
  h.api('POST', '/api/auth/login', { email: address, password: pass, deviceToken });

const mailCount = () => h.app.sentMail.length;

/** Password + email code, as on a new browser. Returns the verify-2fa body. */
async function signInWithCode(address = email, pass = password) {
  const l = await login(undefined, address, pass);
  assert.equal(l.body.requires2fa, true, l.text);
  const v = await h.api('POST', '/api/auth/verify-2fa', { username: address, code: h.lastCode(address) });
  assert.equal(v.status, 200, v.text);
  return v.body;
}

async function assertAsksForCode(response) {
  assert.equal(response.status, 200, response.text);
  assert.equal(response.body.requires2fa, true);
  assert.equal(response.body.token, undefined);
}

test('verify-2fa returns a device token that is stored only as a hash, for 30 days', async () => {
  const start = Date.now();
  const { deviceToken } = await signInWithCode();
  assert.match(deviceToken, /^[0-9a-f]{64}$/);
  const row = await h.dbGet('SELECT * FROM trusted_devices WHERE token_hash=?', [sha256Hex(deviceToken)]);
  assert.ok(row, 'hashed token row exists');
  assert.ok(row.expires_at >= start + 30 * DAY_MS && row.expires_at <= Date.now() + 30 * DAY_MS);
  const plain = await h.dbGet('SELECT COUNT(*) AS n FROM trusted_devices WHERE token_hash=?', [deviceToken]);
  assert.equal(plain.n, 0);
});

test('a trusted browser signs in with the password only: working session, no email', async () => {
  const { deviceToken } = await signInWithCode();
  const before = mailCount();
  const r = await login(deviceToken);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.trustedDevice, true);
  assert.equal(r.body.requires2fa, undefined);
  assert.equal(r.body.user, 'Ofi Cial');
  assert.ok(r.body.expiry > Date.now() && r.body.expiry <= Date.now() + 60 * 60 * 1000);
  assert.equal(mailCount(), before);
  const officials = await h.api('GET', '/api/officials', undefined, { Authorization: `Bearer ${r.body.token}` });
  assert.equal(officials.status, 200, officials.text);
});

test('signing in with a device token does not extend its 30 days', async () => {
  const { deviceToken } = await signInWithCode();
  const hash = sha256Hex(deviceToken);
  const soon = Date.now() + DAY_MS;
  await h.dbRun('UPDATE trusted_devices SET expires_at=? WHERE token_hash=?', [soon, hash]);
  assert.equal((await login(deviceToken)).body.trustedDevice, true);
  const row = await h.dbGet('SELECT expires_at FROM trusted_devices WHERE token_hash=?', [hash]);
  assert.equal(row.expires_at, soon);
});

test('no token, a wrong token or a non-string token asks for a code', async () => {
  await signInWithCode();
  for (const bad of [undefined, '', 'f'.repeat(64), 12345, { a: 1 }, ['x']]) {
    await assertAsksForCode(await login(bad));
  }
});

test('an expired token asks for a code and is removed at the next code check', async () => {
  const { deviceToken } = await signInWithCode();
  const hash = sha256Hex(deviceToken);
  await h.dbRun('UPDATE trusted_devices SET expires_at=? WHERE token_hash=?', [Date.now() - 1, hash]);
  await assertAsksForCode(await login(deviceToken));
  await signInWithCode();
  assert.equal(await h.dbGet('SELECT * FROM trusted_devices WHERE token_hash=?', [hash]), undefined);
});

test("another official's token does not skip the code", async () => {
  const { deviceToken } = await signInWithCode(otherEmail);
  await assertAsksForCode(await login(deviceToken, email));
});

test('two browsers of the same official are both remembered', async () => {
  const first = (await signInWithCode()).deviceToken;
  const second = (await signInWithCode()).deviceToken;
  assert.equal((await login(first)).body.trustedDevice, true);
  assert.equal((await login(second)).body.trustedDevice, true);
});

test('a valid token never replaces the password', async () => {
  const { deviceToken } = await signInWithCode();
  const r = await login(deviceToken, email, 'Wrong#12345');
  assert.equal(r.status, 400);
  assert.equal(r.body.token, undefined);
});

test('a valid token does not bypass lockout', async () => {
  const { deviceToken } = await signInWithCode();
  await h.dbRun('UPDATE users SET lockout_until=? WHERE email=?', [Date.now() + 60000, email]);
  const r = await login(deviceToken);
  await h.dbRun('UPDATE users SET lockout_until=NULL WHERE email=?', [email]);
  assert.equal(r.status, 429);
  assert.equal(r.body.token, undefined);
});

test('a valid token does not bypass admin approval', async () => {
  const { deviceToken } = await signInWithCode();
  await h.dbRun('UPDATE users SET official_approved=0 WHERE email=?', [email]);
  const r = await login(deviceToken);
  await h.dbRun('UPDATE users SET official_approved=1 WHERE email=?', [email]);
  assert.equal(r.status, 403);
  assert.equal(r.body.token, undefined);
});

test('a valid token does not bypass email verification', async () => {
  const { deviceToken } = await signInWithCode();
  await h.dbRun('UPDATE users SET is_verified=0 WHERE email=?', [email]);
  const r = await login(deviceToken);
  await h.dbRun('UPDATE users SET is_verified=1 WHERE email=?', [email]);
  assert.equal(r.body.requiresVerification, true);
  assert.equal(r.body.token, undefined);
});

test('a password reset revokes every remembered browser of that official only', async () => {
  const mine = (await signInWithCode()).deviceToken;
  const theirs = (await signInWithCode(otherEmail)).deviceToken;
  assert.equal((await h.api('POST', '/api/auth/forgot-password', { email })).status, 200);
  const newPassword = 'Changed#12345';
  const reset = await h.api('POST', '/api/auth/reset-password', { email, code: h.lastCode(email), newPassword });
  assert.equal(reset.status, 200, reset.text);
  await assertAsksForCode(await login(mine, email, newPassword));
  assert.equal((await login(theirs, otherEmail)).body.trustedDevice, true);
});

// Keep last: removes the table.
test('if trust cannot be stored or read, sign-in still works with a code', async () => {
  const { deviceToken } = await signInWithCode(otherEmail);
  await h.dbRun('DROP TABLE trusted_devices');
  await assertAsksForCode(await login(deviceToken, otherEmail));
  const body = await signInWithCode(otherEmail);
  assert.ok(body.token);
  assert.equal(body.deviceToken, undefined);
});
