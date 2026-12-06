// Splits JSON into pieces small enough for expo-secure-store, which may refuse
// values over 2048 bytes. No React Native imports, so it can be tested with
// plain `node --test`.

/** Characters per piece. The text is ASCII (see toAsciiJson), so also bytes. */
export const CHUNK_CHARS = 1800;
/** Most pieces one key may use (about 115 KB); larger values are refused. */
export const MAX_CHUNKS = 64;

/**
 * JSON with every non-ASCII character written as \uXXXX, so no piece boundary
 * can split a character and every piece is exactly its length in bytes.
 */
export function toAsciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** The pieces for a value, or null when it is too large to store. */
export function splitChunks(text: string, size: number = CHUNK_CHARS): string[] | null {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
  if (chunks.length === 0) chunks.push('');
  return chunks.length > MAX_CHUNKS ? null : chunks;
}

/** Parses joined pieces; null when any piece is missing or the JSON is damaged. */
export function joinChunks<T>(chunks: Array<string | null | undefined>): T | null {
  if (chunks.length === 0 || chunks.some((c) => typeof c !== 'string')) return null;
  try {
    return JSON.parse(chunks.join('')) as T;
  } catch {
    return null;
  }
}
