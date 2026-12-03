// Sends the citizen's SOS photo to the server. No React Native imports here,
// so it can be tested with plain `node --test`.

export type SosPhoto = {
  uri: string;
  /** Image bytes as base64 (no `data:` prefix). */
  base64: string;
  mimeType: string;
};

/**
 * - sent: the server stored the photo.
 * - rejected: too large (413), invalid image (400) or SOS closed (409); never retry.
 * - gone: the server no longer knows this SOS id (403/404); the heartbeat
 *   re-creates the SOS and the photo goes to the new id.
 * - retry: network error, timeout, 5xx or anything else; try again later.
 */
export type PhotoUploadOutcome = 'sent' | 'rejected' | 'gone' | 'retry';

const PHOTO_UPLOAD_TIMEOUT_MS = 60_000;

export function classifyPhotoUploadStatus(status: number): PhotoUploadOutcome {
  if (status >= 200 && status < 300) return 'sent';
  if (status === 400 || status === 409 || status === 413) return 'rejected';
  if (status === 403 || status === 404) return 'gone';
  return 'retry';
}

/** Drops a `data:image/...;base64,` prefix if one is present. */
export function stripDataUrlPrefix(base64: string): string {
  return base64.replace(/^data:[^,]*,/, '');
}

type FetchLike = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}) => Promise<{ status: number }>;

/** PUT /api/sos/:id/photo. Never throws; failures come back as an outcome. */
export async function putSosPhoto(
  fetchFn: FetchLike,
  baseUrl: string,
  id: string,
  ownerKey: string,
  photo: SosPhoto,
  timeoutMs = PHOTO_UPLOAD_TIMEOUT_MS,
): Promise<PhotoUploadOutcome> {
  const base64 = stripDataUrlPrefix(photo.base64 || '');
  if (!base64) return 'rejected';

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchFn(`${baseUrl}/api/sos/${encodeURIComponent(id)}/photo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-SOS-Key': ownerKey },
      body: JSON.stringify({ photo: base64, mimeType: photo.mimeType || 'image/jpeg' }),
      signal: controller?.signal,
    });
    return classifyPhotoUploadStatus(response.status);
  } catch {
    return 'retry';
  } finally {
    if (timer) clearTimeout(timer);
  }
}
