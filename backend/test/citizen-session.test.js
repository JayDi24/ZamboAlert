const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./_helpers');

let h;
before(async () => { h = await startApp(); });
after(async () => { await h.close(); });

const check = token => h.api('GET', '/api/citizens/me/session', undefined,
  token ? { Authorization: `Bearer ${token}` } : {});

test('a saved citizen token is accepted while the account exists', async () => {
  const citizen = await h.citizenSession('session.ok@example.com');
  const r = await check(citizen.token);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { active: true });
});

test('a missing or unreadable token is rejected with 401', async () => {
  assert.equal((await check()).status, 401);
  assert.equal((await check('not-a-jwt')).status, 401);
});

test('a token whose account is gone is rejected with 401', async () => {
  const citizen = await h.citizenSession('session.gone@example.com');
  await h.dbRun('DELETE FROM users WHERE id=?', [citizen.userId]);
  assert.equal((await check(citizen.token)).status, 401);
});
