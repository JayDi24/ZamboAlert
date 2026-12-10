// Citizen signup must report whether the verification email went out.
// sendMail returns false on failure instead of throwing, so the route has to
// check its result. Outside production the code is printed in the backend
// console, so signup still succeeds and the printed code verifies the account.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
const password = 'Citizen#1234';

function signup(email) {
  return h.api('POST', '/api/auth/signup', {
    firstName: 'Test', lastName: 'Citizen', email, password,
    role: 'citizen', contactNumber: '09171234567',
  });
}

before(async () => { h = await startApp(); });
after(async () => {
  h.app.sentMail.failing = false;
  await h.close();
});

test('email working: signup reports the code as sent', async () => {
  const email = 'mail.ok@example.com';
  const r = await signup(email);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.emailSent, true);
  assert.ok(h.lastCode(email), 'verification mail captured');
});

test('email down outside production: signup reports emailSent false, and the printed code verifies', async () => {
  const email = 'mail.down@example.com';
  h.app.sentMail.failing = true;
  try {
    const r = await signup(email);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.emailSent, false);

    const v = await h.api('POST', '/api/auth/verify-email', { email, code: h.lastCode(email) });
    assert.equal(v.status, 200, v.text);
  } finally {
    h.app.sentMail.failing = false;
  }
});
