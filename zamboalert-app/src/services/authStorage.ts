// Keeps the login on the phone (encrypted) so reopening the app skips the login screens.
import * as SecureStore from 'expo-secure-store';
import { parseStoredAuth, StoredAuth } from './storedSession';

const KEY = 'zamboalert_auth';

// Writes run one after another, so a quick logout cannot be overtaken by an earlier save.
let pending: Promise<void> = Promise.resolve();

function enqueue(task: () => Promise<void>) {
  pending = pending.then(task).catch((error) => console.warn('Could not update the saved login', error));
  return pending;
}

export function saveAuth(auth: StoredAuth) {
  return enqueue(() => SecureStore.setItemAsync(KEY, JSON.stringify(auth)));
}

export function clearAuth() {
  return enqueue(() => SecureStore.deleteItemAsync(KEY));
}

/** The saved login if it is still usable, otherwise null. Never throws. */
export async function loadAuth(): Promise<StoredAuth | null> {
  try {
    const raw = await SecureStore.getItemAsync(KEY);
    const auth = parseStoredAuth(raw, Date.now());
    if (raw && !auth) await clearAuth();
    return auth;
  } catch (error) {
    console.warn('Could not read the saved login', error);
    await clearAuth();
    return null;
  }
}
