import test from 'node:test';
import assert from 'node:assert/strict';

import { checkProfileDraft, cleanPhMobile, formatPhMobile, initialsOf } from '../src/services/profileRules.ts';
import { updateRememberedUser } from '../src/services/offlineLogin.ts';

test('accepts PH mobile numbers in either form and strips separators', () => {
  assert.equal(cleanPhMobile('0917 555 1234'), '09175551234');
  assert.equal(cleanPhMobile('+63 (917) 555-1234'), '+639175551234');
  for (const bad of ['', '12345', '0817 555 1234', '+6391755512345', '091755512a4', '639175551234']) {
    assert.equal(cleanPhMobile(bad), null, bad);
  }
});

test('groups numbers for reading and leaves unknown text alone', () => {
  assert.equal(formatPhMobile('09175551234'), '0917 555 1234');
  assert.equal(formatPhMobile('+639175551234'), '+63 917 555 1234');
  assert.equal(formatPhMobile('landline 991'), 'landline 991');
});

test('initials come from the first and last name', () => {
  assert.equal(initialsOf('maria', 'santos'), 'MS');
  assert.equal(initialsOf(' Ana ', ''), 'A');
  assert.equal(initialsOf('', ''), '?');
});

test('the profile form reports each bad field', () => {
  assert.deepEqual(checkProfileDraft({ firstName: 'Ana', lastName: 'Cruz', contactNumber: '09171234567' }), {});
  const e = checkProfileDraft({ firstName: ' ', lastName: 'x'.repeat(61), contactNumber: '123' });
  assert.deepEqual(Object.keys(e).sort(), ['contactNumber', 'firstName', 'lastName']);
  assert.match(checkProfileDraft({ firstName: 'A', lastName: 'B', contactNumber: '' }).contactNumber, /required/);
});

test('an edited profile replaces only that user in the offline records', () => {
  const rec = (id) => ({ v: 1, email: `${id}@x.com`, role: 'citizen', salt: 's', hash: 'h',
    auth: { user: { id, name: 'Old', email: `${id}@x.com` }, session: { token: 't', expiresAt: 1 } } });
  const out = updateRememberedUser([rec('1'), rec('2')], { id: '1', name: 'New' });
  assert.equal(out[0].auth.user.name, 'New');
  assert.equal(out[0].auth.user.email, '1@x.com');
  assert.equal(out[0].hash, 'h');
  assert.equal(out[1].auth.user.name, 'Old');
});
