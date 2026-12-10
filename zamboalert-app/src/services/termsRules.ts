// Decides whether the saved Terms agreement covers the current terms version.
// No React Native or Expo imports here, so it can be tested with plain `node --test`.

/** True only when `saved` is an agreement to `version` or a newer one. */
export function isTermsAccepted(saved: unknown, version: number): boolean {
  if (!saved || typeof saved !== 'object') return false;
  const savedVersion = (saved as { version?: unknown }).version;
  return typeof savedVersion === 'number' && Number.isFinite(savedVersion) && savedVersion >= version;
}
