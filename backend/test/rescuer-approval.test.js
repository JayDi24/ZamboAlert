const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
before(async () => { h = await startApp(); });
after(async () => { await h.close(); });

const PASSWORD = 'Rescuer#123';
const EXPIRED_MSG = 'Your verification session has expired. Contact the barangay office to finish rescuer verification.';
const PENDING_MSG = 'Your rescuer account is pending verification by the admin dashboard.';

const mailsTo = email => h.app.sentMail.filter(m => m.to === email.toLowerCase());

/** Signup + ID documents + rescuers row. Returns { docUploadToken, rescuerId, userId }. */
async function pendingRescuer(email) {
  const s = await h.api('POST', '/api/auth/signup', {
    firstName: 'Appr', lastName: 'Oval', email, password: PASSWORD, role: 'rescuer', contactNumber: '0917',
  });
  assert.equal(s.status, 200, s.text);
  const { docUploadToken } = s.body;
  assert.equal((await h.api('POST', '/api/auth/rescuer-verify', {
    email, idType: 'Barangay ID', idNumber: 'B-7', idFrontUri: 'data:f', idBackUri: 'data:b', docUploadToken,
  })).status, 200);
  const reg = await h.api('POST', '/api/rescuers/register', {
    email, first_name: 'Appr', last_name: 'Oval', phone_number: '0917', id_type: 'Barangay ID', id_number: 'B-7', docUploadToken,
  });
  assert.equal(reg.status, 201, reg.text);
  const user = await h.dbGet('SELECT id FROM users WHERE email=?', [email]);
  return { docUploadToken, rescuerId: reg.body.rescuerId, userId: user.id, isVerified: reg.body.isVerified };
}

const status = (email, docUploadToken) => h.api('POST', '/api/auth/rescuer-status', { email, docUploadToken });

test('rescuer signup sends no mail and stores no verification code', async () => {
  const email = 'nomail.rescuer@example.com';
  const before = h.app.sentMail.length;
  const s = await h.api('POST', '/api/auth/signup', {
    firstName: 'No', lastName: 'Mail', email, password: PASSWORD, role: 'rescuer', contactNumber: '0917',
  });
  assert.equal(s.status, 200);
  assert.equal(s.body.success, true);
  assert.equal(s.body.email, email);
  assert.match(s.body.docUploadToken, /^[0-9a-f]{48}$/);
  assert.equal(h.app.sentMail.length, before, 'no mail at rescuer signup');
  const row = await h.dbGet(
    'SELECT email_verification_code_hash, email_verification_expires_at FROM users WHERE email=?', [email]);
  assert.equal(row.email_verification_code_hash, null);
  assert.equal(row.email_verification_expires_at, null);

  // Citizens still get their code at signup.
  const c = await h.api('POST', '/api/auth/signup', {
    firstName: 'Ci', lastName: 'Tizen', email: 'mail.citizen@example.com', password: 'Citizen#1', role: 'citizen', contactNumber: '0917',
  });
  assert.equal(c.status, 200);
  assert.equal(mailsTo('mail.citizen@example.com').length, 1);
});

test('web approval emails a code; status flips to approved; the code finishes signup', async () => {
  const offId = await h.registerOfficial('appr.official@example.com');
  await h.approveOfficial(offId);
  const official = await h.officialToken('appr.official@example.com');
  const auth = { Authorization: `Bearer ${official}` };

  const email = 'web.rescuer@example.com';
  const { docUploadToken, rescuerId } = await pendingRescuer(email);
  assert.equal(mailsTo(email).length, 0);

  // Status while pending; bad / missing token is refused.
  const p = await status(email, docUploadToken);
  assert.equal(p.status, 200);
  assert.deepEqual(p.body, { status: 'pending' });
  const bad = await status(email, 'f'.repeat(48));
  assert.equal(bad.status, 401);
  assert.equal(bad.body.message, EXPIRED_MSG);
  assert.equal((await status(email)).status, 401);

  // No code can be requested while pending.
  const resend = await h.api('POST', '/api/auth/resend-code', { email });
  assert.equal(resend.status, 403);
  assert.equal(resend.body.message, PENDING_MSG);
  assert.equal(mailsTo(email).length, 0);
  const row = await h.dbGet('SELECT email_verification_code_hash FROM users WHERE email=?', [email]);
  assert.equal(row.email_verification_code_hash, null);

  // Web dashboard approval sends exactly one mail with a code.
  const v = await h.api('POST', `/api/rescuers/verify/${rescuerId}`, {}, auth);
  assert.equal(v.status, 200, v.text);
  const mails = mailsTo(email);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].subject, 'Your ZamboAlert rescuer account is approved');
  assert.match(mails[0].code, /^\d+$/);
  const u = await h.dbGet('SELECT is_rescuer_verified FROM users WHERE email=?', [email]);
  assert.equal(u.is_rescuer_verified, 1);
  const rr = await h.dbGet('SELECT is_verified, status FROM rescuers WHERE id=?', [rescuerId]);
  assert.equal(rr.is_verified, 1);
  assert.equal(rr.status, 'available');

  const a = await status(email, docUploadToken);
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, { status: 'approved' });
  assert.equal(mailsTo(email).length, 1, 'status polling sends no mail');

  const ve = await h.api('POST', '/api/auth/verify-email', { email, code: mails[0].code });
  assert.equal(ve.status, 200, ve.text);
  assert.ok(ve.body.user);
  assert.ok(ve.body.session && ve.body.session.token);

  // Approving again after the email is verified sends nothing.
  assert.equal((await h.api('POST', `/api/rescuers/verify/${rescuerId}`, {}, auth)).status, 200);
  assert.equal(mailsTo(email).length, 1);

  // Unknown rescuer is still a 404.
  assert.equal((await h.api('POST', '/api/rescuers/verify/999999', {}, auth)).status, 404);
});

test('admin-key approval paths email a code; reject does not', async () => {
  const email = 'key.rescuer@example.com';
  const { userId, docUploadToken } = await pendingRescuer(email);

  const appr = await h.api('POST', `/api/admin/rescuers/${userId}/approve`, {}, h.admin);
  assert.equal(appr.status, 200, appr.text);
  assert.equal(mailsTo(email).length, 1);
  assert.equal((await status(email, docUploadToken)).body.status, 'approved');

  const rej = await h.api('POST', `/api/admin/rescuers/${userId}/reject`, {}, h.admin);
  assert.equal(rej.status, 200);
  assert.equal(mailsTo(email).length, 1, 'reject sends no mail');
  assert.equal((await status(email, docUploadToken)).body.status, 'pending');

  const byEmail = await h.api('POST', '/api/admin/rescuers/approve-by-email', { email }, h.admin);
  assert.equal(byEmail.status, 200);
  assert.equal(mailsTo(email).length, 2);

  const ve = await h.api('POST', '/api/auth/verify-email', { email, code: h.lastCode(email) });
  assert.equal(ve.status, 200, ve.text);
  assert.ok(ve.body.session);
});

test('auto-approve on register emails a code', async () => {
  await h.dbRun("UPDATE settings SET value='0' WHERE key='require_rescuer_approval'");
  try {
    const email = 'auto.rescuer@example.com';
    const { isVerified, docUploadToken } = await pendingRescuer(email);
    assert.equal(isVerified, true);
    assert.equal(mailsTo(email).length, 1);
    assert.equal((await status(email, docUploadToken)).body.status, 'approved');
    const ve = await h.api('POST', '/api/auth/verify-email', { email, code: h.lastCode(email) });
    assert.equal(ve.status, 200, ve.text);
    assert.ok(ve.body.session);
  } finally {
    await h.dbRun("UPDATE settings SET value='1' WHERE key='require_rescuer_approval'");
  }
});
