// Laptop with no internet (local backend, NODE_ENV not production): the 2FA
// email cannot be sent, so the code is printed in the backend console. The
// login must still open the code screen so that printed code can be used.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
const email = 'offline.official@example.com';
const password = 'Official#123';

before(async () => {
  h = await startApp();
  const id = await h.registerOfficial(email, password);
  await h.approveOfficial(id);
});
after(async () => {
  h.app.sentMail.failing = false;
  await h.close();
});

test('email down outside production: login still asks for the code, and the printed code signs in', async () => {
  h.app.sentMail.failing = true;
  try {
    const l = await h.api('POST', '/api/auth/login', { email, password });
    assert.equal(l.status, 200, l.text);
    assert.equal(l.body.requires2fa, true);
    assert.equal(l.body.emailSent, false);
    assert.equal(l.body.token, undefined, 'no session before the code');

    const v = await h.api('POST', '/api/auth/verify-2fa', { username: email, code: h.lastCode(email) });
    assert.equal(v.status, 200, v.text);
    assert.ok(v.body.token, 'dashboard session issued');
  } finally {
    h.app.sentMail.failing = false;
  }
});

test('email working: login reports the code as sent', async () => {
  const l = await h.api('POST', '/api/auth/login', { email, password });
  assert.equal(l.status, 200, l.text);
  assert.equal(l.body.requires2fa, true);
  assert.notEqual(l.body.emailSent, false);
});
