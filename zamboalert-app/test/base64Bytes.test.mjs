import test from 'node:test';
import assert from 'node:assert/strict';

import {
  Base64Error,
  base64DecodedLength,
  base64QuadCount,
  base64ToBytes,
  decodeBase64Range,
} from '../src/rescuer/services/base64Bytes.ts';

const bytesOf = (s) => Array.from(Buffer.from(s, 'base64'));

test('base64: decodes like Node for every padding case', () => {
  for (const text of ['', 'f', 'fo', 'foo', 'foob', 'fooba', 'foobar']) {
    const b64 = Buffer.from(text).toString('base64');
    assert.deepEqual(Array.from(base64ToBytes(b64)), Array.from(Buffer.from(text)), b64);
  }
});

test('base64: every byte value round-trips', () => {
  const all = Buffer.from(Array.from({ length: 256 * 3 + 2 }, (_, i) => (i * 7) & 255));
  const b64 = all.toString('base64');
  assert.ok(b64.includes('+') && b64.includes('/'));
  assert.deepEqual(Array.from(base64ToBytes(b64)), Array.from(all));
});

test('base64: random data of many lengths matches Buffer', () => {
  let seed = 12345;
  for (let len = 0; len < 200; len++) {
    const buf = Buffer.alloc(len);
    for (let i = 0; i < len; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      buf[i] = seed >>> 24;
    }
    const b64 = buf.toString('base64');
    assert.deepEqual(Array.from(base64ToBytes(b64)), bytesOf(b64));
    assert.equal(base64DecodedLength(b64), len);
  }
});

test('base64: decoding in ranges gives the same bytes as all at once', () => {
  const buf = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 31 + 7) & 255));
  const b64 = buf.toString('base64');
  const out = new Uint8Array(base64DecodedLength(b64));
  const quads = base64QuadCount(b64);
  for (let q = 0; q < quads; q += 7) decodeBase64Range(b64, out, q, q + 7);
  assert.deepEqual(Array.from(out), Array.from(buf));
});

test('base64: refuses bad input instead of guessing', () => {
  assert.throws(() => base64ToBytes('abc'), Base64Error); // length not a multiple of 4
  assert.throws(() => base64ToBytes('ab\ncd=='), Base64Error); // line break
  assert.throws(() => base64ToBytes('ab-d'), Base64Error); // URL-safe alphabet
  assert.throws(() => base64ToBytes('ab=dabcd'), Base64Error); // padding in the middle
  assert.throws(() => base64ToBytes('abc=abcd'), Base64Error); // padding before the end
  assert.throws(() => base64ToBytes('ab=d'), Base64Error); // '=' then a letter
  assert.throws(() => base64ToBytes('abcé'), Base64Error); // non-ASCII
  assert.throws(() => base64ToBytes(42), Base64Error);
});
