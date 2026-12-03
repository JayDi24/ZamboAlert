// Pure sizing rules for the SOS photo. No React Native imports, so
// `node --test` can load this file directly.

/** The backend answers 413 above 3 MiB of decoded image bytes. */
export const SOS_PHOTO_SERVER_LIMIT_BYTES = 3 * 1024 * 1024;

/** Stay below the server limit with some headroom. */
export const SOS_PHOTO_TARGET_BYTES = 2.5 * 1024 * 1024;

export type SosPhotoStep = { maxSide: number; compress: number };

/** Tried in order until the encoded JPEG fits under the target. */
export const SOS_PHOTO_STEPS: readonly SosPhotoStep[] = [
  { maxSide: 1600, compress: 0.7 },
  { maxSide: 1280, compress: 0.6 },
  { maxSide: 1024, compress: 0.5 },
];

/** Decoded byte size of a base64 string (approximate; ignores padding). */
export function estimateDecodedBytes(base64: string): number {
  return Math.floor(base64.length * 3 / 4);
}

export function fitsSosPhotoTarget(base64: string, target = SOS_PHOTO_TARGET_BYTES): boolean {
  return estimateDecodedBytes(base64) <= target;
}

/**
 * The resize to apply so the longest side is at most `maxSide`, or null when
 * the image already fits (never upscales). Only the longer dimension is given,
 * so the manipulator keeps the aspect ratio. Unknown size: null.
 */
export function resizeFor(
  width: number | undefined,
  height: number | undefined,
  maxSide: number,
): { width: number } | { height: number } | null {
  if (!width || !height || width <= 0 || height <= 0) return null;
  if (Math.max(width, height) <= maxSide) return null;
  return width >= height ? { width: maxSide } : { height: maxSide };
}

/**
 * Runs `encode` for each step in order and returns the first result under the
 * target. If none fits, returns the last step's result anyway.
 */
export async function encodeUnderTarget<T extends { base64: string }>(
  encode: (step: SosPhotoStep) => Promise<T>,
  steps: readonly SosPhotoStep[] = SOS_PHOTO_STEPS,
  target = SOS_PHOTO_TARGET_BYTES,
): Promise<T> {
  if (steps.length === 0) throw new Error('No SOS photo steps');
  let last!: T;
  for (const step of steps) {
    last = await encode(step);
    if (fitsSosPhotoTarget(last.base64, target)) return last;
  }
  return last;
}
