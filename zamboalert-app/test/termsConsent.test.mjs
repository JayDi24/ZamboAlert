import test from 'node:test';
import assert from 'node:assert/strict';

import { isTermsAccepted } from '../src/services/termsRules.ts';

test('nothing saved is not an agreement', () => {
  assert.equal(isTermsAccepted(null, 1), false);
  assert.equal(isTermsAccepted(undefined, 1), false);
});

test('a value that is not an object is not an agreement', () => {
  assert.equal(isTermsAccepted('1', 1), false);
  assert.equal(isTermsAccepted(1, 1), false);
  assert.equal(isTermsAccepted(true, 1), false);
});

test('an object without a numeric version is not an agreement', () => {
  assert.equal(isTermsAccepted({}, 1), false);
  assert.equal(isTermsAccepted({ acceptedAt: '2026-12-11T00:00:00.000Z' }, 1), false);
  assert.equal(isTermsAccepted({ version: '1' }, 1), false);
  assert.equal(isTermsAccepted({ version: NaN }, 1), false);
});

test('an agreement to an older version must be asked again', () => {
  assert.equal(isTermsAccepted({ version: 1, acceptedAt: 'x' }, 2), false);
});

test('an agreement to the same version is accepted', () => {
  assert.equal(isTermsAccepted({ version: 1, acceptedAt: 'x' }, 1), true);
});

test('an agreement to a newer version is accepted', () => {
  assert.equal(isTermsAccepted({ version: 3, acceptedAt: 'x' }, 2), true);
});
