import test from 'node:test';
import assert from 'node:assert/strict';

import { parseStoredAuth } from '../src/services/storedSession.ts';

const NOW = 1_800_000_000_000;

function saved({ user = {}, session = {} } = {}) {
  return JSON.stringify({
    user: { id: '1700000000000', role: 'citizen', name: 'Ana Cruz', email: 'ana@example.com', ...user },
    session: { token: 'header.payload.signature', expiresAt: NOW + 60_000, ...session },
  });
}

test('restores a saved citizen login that has not expired', () => {
  const auth = parseStoredAuth(saved(), NOW);
  assert.equal(auth.user.name, 'Ana Cruz');
  assert.equal(auth.session.token, 'header.payload.signature');
});

test('restores a saved rescuer login', () => {
  assert.equal(parseStoredAuth(saved({ user: { role: 'rescuer' } }), NOW).user.role, 'rescuer');
});

test('rejects a login that has expired', () => {
  assert.equal(parseStoredAuth(saved({ session: { expiresAt: NOW } }), NOW), null);
});

test('rejects an offline demo session the server would never accept', () => {
  assert.equal(parseStoredAuth(saved({ session: { token: 'offline-abc123' } }), NOW), null);
});

test('rejects missing or damaged data', () => {
  for (const raw of [null, '', 'not json', 'null', '{}', '{"user":{}}']) {
    assert.equal(parseStoredAuth(raw, NOW), null, `raw: ${raw}`);
  }
});

test('rejects a role the mobile app has no screens for', () => {
  assert.equal(parseStoredAuth(saved({ user: { role: 'barangay_official' } }), NOW), null);
});

test('rejects a session with no token, no expiry, or no user id', () => {
  assert.equal(parseStoredAuth(saved({ session: { token: '' } }), NOW), null);
  assert.equal(parseStoredAuth(saved({ session: { expiresAt: undefined } }), NOW), null);
  assert.equal(parseStoredAuth(saved({ user: { id: undefined } }), NOW), null);
});
