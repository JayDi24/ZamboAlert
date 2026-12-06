// Small JSON values kept on the phone (encrypted) so field work survives the
// app being closed or killed: an active SOS, unsent rescuer logs, a queued
// Accept/Arrived, the offline login. Values are split into pieces because
// expo-secure-store may refuse values over 2048 bytes.
import * as SecureStore from 'expo-secure-store';
import { joinChunks, splitChunks, toAsciiJson } from './storeChunks';

// Writes for one key run one after another, so a quick clear cannot be
// overtaken by an earlier save.
const queues = new Map<string, Promise<unknown>>();

function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  queues.set(key, next.catch(() => undefined));
  return next;
}

const countKey = (key: string) => `${key}.n`;
const partKey = (key: string, i: number) => `${key}.${i}`;

async function readCount(key: string): Promise<number> {
  const raw = await SecureStore.getItemAsync(countKey(key));
  const n = raw === null ? 0 : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

async function removeParts(key: string, from: number, to: number) {
  for (let i = from; i < to; i++) {
    await SecureStore.deleteItemAsync(partKey(key, i)).catch(() => {});
  }
}

/** Saves a value. Returns false when it is too large or the phone refused it. */
export function saveJson(key: string, value: unknown): Promise<boolean> {
  return enqueue(key, async () => {
    const chunks = splitChunks(toAsciiJson(value));
    if (!chunks) {
      console.warn(`[localStore] ${key} is too large to keep on the phone`);
      return false;
    }
    try {
      const before = await readCount(key);
      // Hide the old value while its pieces are rewritten, so a crash mid-way
      // reads as "nothing saved" instead of a mix of old and new pieces.
      await SecureStore.deleteItemAsync(countKey(key));
      for (let i = 0; i < chunks.length; i++) {
        await SecureStore.setItemAsync(partKey(key, i), chunks[i]);
      }
      await SecureStore.setItemAsync(countKey(key), String(chunks.length));
      await removeParts(key, chunks.length, before);
      return true;
    } catch (error) {
      console.warn(`[localStore] could not save ${key}`, error);
      return false;
    }
  });
}

/** The saved value, or null when there is none or it is damaged. Never throws. */
export function loadJson<T>(key: string): Promise<T | null> {
  return enqueue(key, async () => {
    try {
      const n = await readCount(key);
      if (n === 0) return null;
      const chunks: Array<string | null> = [];
      for (let i = 0; i < n; i++) chunks.push(await SecureStore.getItemAsync(partKey(key, i)));
      return joinChunks<T>(chunks);
    } catch (error) {
      console.warn(`[localStore] could not read ${key}`, error);
      return null;
    }
  });
}

/** Forgets a value. Never throws. */
export function removeJson(key: string): Promise<void> {
  return enqueue(key, async () => {
    try {
      const n = await readCount(key);
      await SecureStore.deleteItemAsync(countKey(key));
      await removeParts(key, 0, n);
    } catch (error) {
      console.warn(`[localStore] could not clear ${key}`, error);
    }
  });
}
