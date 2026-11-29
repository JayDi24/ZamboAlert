// Rescuer "Skip for now": a pending rescuer signs in again later, gets a fresh
// docUploadToken from the 403 pending answer, and finishes the ID upload.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
before(async () => { h = await startApp(); });
after(async () => { await h.close(); });

const PASSWORD = 'Rescuer#123';
const PENDING_MSG = 'Your rescuer account is pending verification by the admin dashboard.';

async function signupOnly(email) {
  const s = await h.api('POST', '/api/auth/signup', {
    firstName: 'Skip', lastName: 'Per', email, password: PASSWORD, role: 'rescuer', contactNumber: '09175550000',
  });
  assert.equal(s.status, 200, s.text);
  return s.body.docUploadToken;
}
const login = (email, password) => h.api('POST', '/api/auth/login', { email, password, role: 'rescuer' });
const docs = (email, docUploadToken) => h.api('POST', '/api/auth/rescuer-verify', {
  email, idType: 'Barangay ID', idNumber: 'S-1', idFrontUri: 'data:f', idBackUri: 'data:b', docUploadToken,
});
const register = (email, docUploadToken, first_name = 'Skip') => h.api('POST', '/api/rescuers/register', {
  email, first_name, last_name: 'Per', phone_number: '09175550000', id_type: 'Barangay ID', id_number: 'S-1', docUploadToken,
});

test('pending rescuer: wrong password is a normal failure, not the pending answer', async () => {
  const email = 'skip.wrong@example.com';
  await signupOnly(email);
  const r = await login(email, 'Wrong#999');
  assert.equal(r.status, 400);
  assert.equal(r.body.rescuerPending, undefined);
  assert.equal(r.body.docUploadToken, undefined);
  const row = await h.dbGet('SELECT failed_attempts FROM users WHERE email=?', [email]);
  assert.equal(row.failed_attempts, 1, 'counts as a failed attempt');

  // Correct password resets the counter.
  const ok = await login(email, PASSWORD);
  assert.equal(ok.status, 403);
  const after2 = await h.dbGet('SELECT failed_attempts FROM users WHERE email=?', [email]);
  assert.equal(after2.failed_attempts, 0);
});

test('pending rescuer: lockout still comes first', async () => {
  const email = 'skip.lock@example.com';
  await signupOnly(email);
  for (let i = 0; i < 5; i++) await login(email, 'Wrong#999');
  const r = await login(email, PASSWORD);
  assert.equal(r.status, 429);
  assert.equal(r.body.docUploadToken, undefined);
});

test('pending rescuer: correct password -> 403 with a fresh token that finishes the ID upload', async () => {
  const email = 'skip.flow@example.com';
  const signupToken = await signupOnly(email);

  const p = await login(email, PASSWORD);
  assert.equal(p.status, 403, p.text);
  assert.equal(p.body.error, PENDING_MSG);
  assert.equal(p.body.message, PENDING_MSG);
  assert.equal(p.body.rescuerPending, true);
  assert.equal(p.body.needsIdUpload, true);
  assert.equal(p.body.email, email);
  assert.equal(p.body.firstName, 'Skip');
  assert.equal(p.body.lastName, 'Per');
  assert.equal(p.body.contactNumber, '09175550000');
  assert.match(p.body.docUploadToken, /^[0-9a-f]{48}$/);
  assert.notEqual(p.body.docUploadToken, signupToken);
  const row = await h.dbGet('SELECT doc_upload_token_hash, doc_upload_token_expires FROM users WHERE email=?', [email]);
  assert.ok(row.doc_upload_token_hash && row.doc_upload_token_hash !== p.body.docUploadToken, 'stored hashed');
  const ttl = Number(row.doc_upload_token_expires) - Date.now();
  assert.ok(ttl > 23 * 3600 * 1000 && ttl <= 24 * 3600 * 1000, '24 h expiry');

  // The signup token was replaced by the new one.
  assert.equal((await docs(email, signupToken)).status, 401);

  const token = p.body.docUploadToken;
  assert.equal((await h.api('POST', '/api/auth/rescuer-status', { email, docUploadToken: token })).body.status, 'pending');

  // ID uploaded but no rescuers row yet: still needs upload.
  assert.equal((await docs(email, token)).status, 200);
  const mid = await login(email, PASSWORD);
  assert.equal(mid.status, 403);
  assert.equal(mid.body.needsIdUpload, true);

  const token2 = mid.body.docUploadToken;
  const reg = await register(email, token2);
  assert.equal(reg.status, 201, reg.text);
  assert.equal(reg.body.isVerified, false);

  const done = await login(email, PASSWORD);
  assert.equal(done.status, 403);
  assert.equal(done.body.rescuerPending, true);
  assert.equal(done.body.needsIdUpload, false);

  // Registering again updates the unverified row instead of failing.
  const again = await register(email, done.body.docUploadToken, 'Skipped');
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.rescuerId, reg.body.rescuerId);
  assert.equal(again.body.isVerified, false);
  const rows = await h.dbGet('SELECT COUNT(*) AS n FROM rescuers WHERE email=?', [email]);
  assert.equal(rows.n, 1);
  const rr = await h.dbGet('SELECT first_name, is_verified, status FROM rescuers WHERE id=?', [reg.body.rescuerId]);
  assert.equal(rr.first_name, 'Skipped');
  assert.equal(rr.is_verified, 0);
  assert.equal(rr.status, 'offline');

  // Once approved, the row is locked and login succeeds normally.
  assert.equal((await h.api('POST', `/api/admin/rescuers/${(await h.dbGet('SELECT id FROM users WHERE email=?', [email])).id}/approve`, {}, h.admin)).status, 200);
  assert.equal((await register(email, done.body.docUploadToken)).status, 400);
  assert.equal((await h.api('POST', '/api/auth/verify-email', { email, code: h.lastCode(email) })).status, 200);
  const ok = await login(email, PASSWORD);
  assert.equal(ok.status, 200, ok.text);
  assert.ok(ok.body.session.token);
});

test('register upsert applies auto-approve like a new registration', async () => {
  const email = 'skip.auto@example.com';
  const token = await signupOnly(email);
  assert.equal((await docs(email, token)).status, 200);
  const first = await register(email, token);
  assert.equal(first.status, 201);
  assert.equal(first.body.isVerified, false);

  await h.dbRun("UPDATE settings SET value='0' WHERE key='require_rescuer_approval'");
  try {
    const before2 = h.app.sentMail.filter(m => m.to === email).length;
    const again = await register(email, token);
    assert.equal(again.status, 200, again.text);
    assert.equal(again.body.isVerified, true);
    const rr = await h.dbGet('SELECT is_verified, status FROM rescuers WHERE email=?', [email]);
    assert.equal(rr.is_verified, 1);
    assert.equal(rr.status, 'available');
    const u = await h.dbGet('SELECT is_rescuer_verified FROM users WHERE email=?', [email]);
    assert.equal(u.is_rescuer_verified, 1);
    assert.equal(h.app.sentMail.filter(m => m.to === email).length, before2 + 1, 'approval code sent');
  } finally {
    await h.dbRun("UPDATE settings SET value='1' WHERE key='require_rescuer_approval'");
  }
});
