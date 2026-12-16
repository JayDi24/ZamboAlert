// Strict, fast base64 -> bytes for large embedded data (the bundled walk
// graph, ~1.2 MB of text). A lookup table and charCodeAt, no regex and no
// indexOf, so it stays quick on Hermes (no JIT); no atob or Buffer needed.
// Decodes in slices (`decodeBase64Range`) so a caller can yield to the UI
// between them. Pure: no React Native imports, so `node --test` loads it.
//
// (bleFrameDecoder.ts has a lenient decoder for short BLE values; this one
// refuses anything that is not canonical base64 instead of guessing.)

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const PAD = 61; // '='

const LOOKUP: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) table[ALPHABET.charCodeAt(i)] = i;
  return table;
})();

export class Base64Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Base64Error';
  }
}

/**
 * Bytes `text` decodes to. Throws Base64Error unless the length is a multiple
 * of 4 (no whitespace or line breaks allowed).
 */
export function base64DecodedLength(text: string): number {
  if (typeof text !== 'string') throw new Base64Error('expected a string');
  const len = text.length;
  if (len % 4 !== 0) throw new Base64Error(`length ${len} is not a multiple of 4`);
  if (len === 0) return 0;
  let padding = 0;
  if (text.charCodeAt(len - 1) === PAD) padding = text.charCodeAt(len - 2) === PAD ? 2 : 1;
  return (len / 4) * 3 - padding;
}

/** Number of 4-character groups in `text` (decode unit for `decodeBase64Range`). */
export function base64QuadCount(text: string): number {
  return Math.floor(text.length / 4);
}

function value(text: string, i: number): number {
  const code = text.charCodeAt(i);
  const v = code < 128 ? LOOKUP[code] : -1;
  if (v < 0) throw new Base64Error(`bad character at ${i}`);
  return v;
}

/**
 * Decodes the 4-character groups [fromQuad, toQuad) of `text` into `out`
 * (sized by `base64DecodedLength`). Only the last group may carry '='
 * padding. Throws Base64Error on any character outside the alphabet.
 */
export function decodeBase64Range(text: string, out: Uint8Array, fromQuad: number, toQuad: number): void {
  const quads = base64QuadCount(text);
  const end = Math.min(toQuad, quads);
  for (let q = Math.max(0, fromQuad); q < end; q++) {
    const i = q * 4;
    const o = q * 3;
    const a = value(text, i);
    const b = value(text, i + 1);
    const c3 = text.charCodeAt(i + 2);
    const c4 = text.charCodeAt(i + 3);
    if (q === quads - 1 && (c3 === PAD || c4 === PAD)) {
      if (c3 === PAD) {
        if (c4 !== PAD) throw new Base64Error(`bad padding at ${i + 2}`);
        out[o] = (a << 2) | (b >> 4);
      } else {
        const c = value(text, i + 2);
        out[o] = (a << 2) | (b >> 4);
        out[o + 1] = ((b & 15) << 4) | (c >> 2);
      }
      continue;
    }
    const n = (a << 18) | (b << 12) | (value(text, i + 2) << 6) | value(text, i + 3);
    out[o] = n >> 16;
    out[o + 1] = (n >> 8) & 255;
    out[o + 2] = n & 255;
  }
}

/** Whole string -> bytes. Throws Base64Error on bad input. */
export function base64ToBytes(text: string): Uint8Array {
  const out = new Uint8Array(base64DecodedLength(text));
  decodeBase64Range(text, out, 0, base64QuadCount(text));
  return out;
}
