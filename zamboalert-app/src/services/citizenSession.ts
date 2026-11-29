import { API_BASE_URL } from '../config';

/**
 * True only when the server answers 401 (token expired or invalid, account
 * removed). Offline and server errors return false, so the user stays signed in.
 */
export async function isCitizenSessionRejected(token: string): Promise<boolean> {
  try {
    const response = await fetch(`${API_BASE_URL}/api/citizens/me/session`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    });
    return response.status === 401;
  } catch {
    return false;
  }
}
