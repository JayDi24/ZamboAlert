// Citizen profile calls for Settings (GET/PUT /api/citizens/me, photo,
// password). Each throws an Error whose message can be shown to the user.
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { API_BASE_URL } from '../config';
import { fetchWithTimeout } from './fetchWithTimeout';
import type { PublicUser } from '../context/AuthContext';

export type CitizenProfile = {
  firstName: string;
  lastName: string;
  email: string;
  contactNumber: string;
  hasPhoto: boolean;
  photoAt: string | null;
};

const OFFLINE_MESSAGE = 'No connection. Try again when you have signal.';

async function call<T>(token: string, path: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
  let response: Response;
  try {
    response = await fetchWithTimeout(
      `${API_BASE_URL}${path}`,
      {
        ...init,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
      },
      timeoutMs,
    );
  } catch {
    throw new Error(OFFLINE_MESSAGE);
  }
  const data = await response.json().catch(() => ({} as Record<string, unknown>));
  if (!response.ok) {
    const message = typeof data.message === 'string' && data.message ? data.message : 'Something went wrong. Try again.';
    throw Object.assign(new Error(message), { status: response.status });
  }
  return data as T;
}

export function fetchProfile(token: string) {
  return call<CitizenProfile>(token, '/api/citizens/me');
}

export function saveProfile(token: string, body: { firstName: string; lastName: string; contactNumber: string }) {
  return call<CitizenProfile & { user: Partial<PublicUser> }>(token, '/api/citizens/me', {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export function uploadPhoto(token: string, base64: string) {
  return call<{ hasPhoto: true; photoAt: string }>(
    token,
    '/api/citizens/me/photo',
    { method: 'PUT', body: JSON.stringify({ photo: base64 }) },
    45_000,
  );
}

export function removePhoto(token: string) {
  return call<{ hasPhoto: false }>(token, '/api/citizens/me/photo', { method: 'DELETE' });
}

export function changePassword(token: string, currentPassword: string, newPassword: string) {
  return call<{ message: string }>(token, '/api/citizens/me/password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

/** Image source for the signed-in citizen's photo; `photoAt` busts the cache after a change. */
export function photoSource(token: string, photoAt: string | null) {
  return {
    uri: `${API_BASE_URL}/api/citizens/me/photo?v=${encodeURIComponent(photoAt || '')}`,
    headers: { Authorization: `Bearer ${token}` },
  };
}

/** Picker result (cropped square) to a 512 px wide JPEG, a few dozen KB. */
export async function preparePhoto(uri: string): Promise<{ uri: string; base64: string }> {
  const context = ImageManipulator.manipulate(uri).resize({ width: 512 });
  const image = await context.renderAsync();
  try {
    const saved = await image.saveAsync({ compress: 0.8, format: SaveFormat.JPEG, base64: true });
    if (!saved.base64) throw new Error('Could not read the photo.');
    return { uri: saved.uri, base64: saved.base64 };
  } finally {
    image.release();
    context.release();
  }
}
