import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OFFLINE_LOGINS_MAX,
  checkOfflineLogin,
  forgetLogin,
  hashOfflinePassword,
  newSalt,
  parseOfflineLogins,
  rememberLogin,
} from '../src/services/offlineLogin.ts';

const NOW = 1_800_000_000_000;
const ROUNDS = 10; // fast in tests; the app uses OFFLINE_HASH_ROUNDS

const auth = (id, role = 'citizen', over = {}) => ({
  user: { id, role, name: `User ${id}`, email: `${id}@example.com`, ...over },
  session: { token: `token-${id}`, expiresAt: NOW + 60_000 },
});

const remember = (records, email, password, role, a) =>
  rememberLogin(records, email, password, role, a, 'salt-1', ROUNDS);
const check = (records, email, password, role, now = NOW) =>
  checkOfflineLogin(records, email, password, role, now, ROUNDS);

test('the password is stored only as a salted hash', () => {
  const [record] = remember([], 'Ana@Example.com', 'Secret#123', 'citizen', auth('1'));
  assert.equal(record.email, 'ana@example.com');
  assert.ok(!JSON.stringify(record).includes('Secret#123'));
  assert.equal(record.hash, hashOfflinePassword('Secret#123', 'salt-1', ROUNDS));
  assert.notEqual(hashOfflinePassword('Secret#123', 'salt-2', ROUNDS), record.hash);
  assert.notEqual(newSalt(), newSalt());
});

test('the same email, password and role reopen the saved session offline', () => {
  const records = remember([], 'ana@example.com', 'Secret#123', 'citizen', auth('1'));
  const result = check(records, ' ANA@example.com ', 'Secret#123', 'citizen');
  assert.equal(result.ok, true);
  assert.equal(result.auth.session.token, 'token-1');
});

test('wrong password, other role, or an unknown account is refused', () => {
  const records = remember([], 'ana@example.com', 'Secret#123', 'citizen', auth('1'));
  assert.deepEqual(check(records, 'ana@example.com', 'wrong', 'citizen'), { ok: false, reason: 'wrong_password' });
  assert.deepEqual(check(records, 'ana@example.com', 'Secret#123', 'rescuer'), { ok: false, reason: 'unknown' });
  assert.deepEqual(check(records, 'ben@example.com', 'Secret#123', 'citizen'), { ok: false, reason: 'unknown' });
  assert.deepEqual(check([], 'ana@example.com', 'Secret#123', 'citizen'), { ok: false, reason: 'unknown' });
});

test('an expired saved session needs an online sign-in', () => {
  const records = remember([], 'ana@example.com', 'Secret#123', 'citizen', auth('1'));
  assert.deepEqual(check(records, 'ana@example.com', 'Secret#123', 'citizen', NOW + 60_001), {
    ok: false,
    reason: 'expired',
  });
});

test('an unapproved rescuer cannot sign in offline', () => {
  const records = remember([], 'r@example.com', 'Secret#123', 'rescuer', auth('2', 'rescuer', { isRescuerVerified: false }));
  assert.deepEqual(check(records, 'r@example.com', 'Secret#123', 'rescuer'), { ok: false, reason: 'pending' });
});

test('a newer online login replaces the old record; only a few accounts are kept', () => {
  let records = remember([], 'ana@example.com', 'old', 'citizen', auth('1'));
  records = remember(records, 'ana@example.com', 'new', 'citizen', auth('1'));
  assert.equal(records.length, 1);
  assert.equal(check(records, 'ana@example.com', 'old', 'citizen').ok, false);
  assert.equal(check(records, 'ana@example.com', 'new', 'citizen').ok, true);
  for (let i = 0; i < 5; i++) records = remember(records, `u${i}@example.com`, 'p', 'citizen', auth(`u${i}`));
  assert.equal(records.length, OFFLINE_LOGINS_MAX);
  assert.equal(records[0].email, 'u4@example.com');
});

test('a revoked account is forgotten', () => {
  let records = remember([], 'ana@example.com', 'p', 'citizen', auth('1'));
  records = remember(records, 'ben@example.com', 'p', 'citizen', auth('2'));
  records = forgetLogin(records, '1');
  assert.deepEqual(records.map((r) => r.email), ['ben@example.com']);
});

test('damaged stored records are skipped', () => {
  const [good] = remember([], 'ana@example.com', 'p', 'citizen', auth('1'));
  assert.deepEqual(parseOfflineLogins([good, null, { v: 1, email: 'x' }]), [good]);
  assert.deepEqual(parseOfflineLogins('junk'), []);
});
