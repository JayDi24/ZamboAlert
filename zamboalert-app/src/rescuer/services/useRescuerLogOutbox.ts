import { useCallback, useEffect, useRef, useState } from 'react';
import { loadJson, saveJson } from '../../services/localStore';
import {
  OutboxEntry,
  addToOutbox,
  afterSend,
  newLogClientId,
  parseOutbox,
  removeFromOutbox,
  storeKeyFor,
} from './logOutbox';
import { postRescuerLog, RescuerLogPayload } from './rescuerLogs';

const OUTBOX_KEY_PREFIX = 'zamboalert_rescuer_outbox';
const OUTBOX_RETRY_MS = 30_000;

/**
 * Field logs go into an outbox kept on the phone first, then to the server.
 * Unsent logs are retried every 30 s (and on app start) until the server
 * stores them, so logs made offline reach the dashboard once a signal returns.
 * `submit` resolves 'sent' when the log reached the server right away, or
 * 'queued' when it waits in the outbox. `onSynced` is told how many waiting
 * logs a later retry delivered.
 */
export function useRescuerLogOutbox(
  token: string | null | undefined,
  userId: string | null | undefined,
  onSynced?: (count: number) => void,
) {
  const [pendingCount, setPendingCount] = useState(0);
  const listRef = useRef<OutboxEntry[]>([]);
  const keyRef = useRef<string | null>(null);
  const loadedRef = useRef(false);
  const flushingRef = useRef(false);
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;

  const persist = useCallback((list: OutboxEntry[]) => {
    listRef.current = list;
    setPendingCount(list.length);
    if (keyRef.current) void saveJson(keyRef.current, list);
  }, []);

  /** Sends waiting logs oldest first; stops at the first one that cannot go yet. */
  const flush = useCallback(async (): Promise<Set<string>> => {
    const sent = new Set<string>();
    const currentToken = tokenRef.current;
    if (!currentToken || !loadedRef.current || flushingRef.current) return sent;
    flushingRef.current = true;
    try {
      let progress = true;
      while (progress) {
        progress = false;
        for (const entry of [...listRef.current]) {
          if (sent.has(entry.clientId)) continue;
          const outcome = await postRescuerLog(currentToken, {
            ...entry.payload,
            client_id: entry.clientId,
            recorded_at: entry.recordedAt,
          });
          const next = afterSend(outcome);
          if (next.remove) {
            persist(removeFromOutbox(listRef.current, [entry.clientId]));
            if (outcome === 'ok') sent.add(entry.clientId);
            progress = true;
          }
          if (next.stop) return sent;
        }
        // Logs added while this round ran are sent in the next one.
        progress = progress && listRef.current.some((e) => !sent.has(e.clientId));
      }
      return sent;
    } finally {
      flushingRef.current = false;
    }
  }, [persist]);

  // Load this rescuer's waiting logs, then try to send them.
  useEffect(() => {
    loadedRef.current = false;
    keyRef.current = userId ? storeKeyFor(OUTBOX_KEY_PREFIX, userId) : null;
    listRef.current = [];
    setPendingCount(0);
    if (!keyRef.current) return;
    const key = keyRef.current;
    let active = true;
    void loadJson<unknown>(key).then(async (raw) => {
      if (!active || keyRef.current !== key) return;
      // Keep anything submitted while the outbox was still loading.
      let list = parseOutbox(raw);
      for (const entry of listRef.current) list = addToOutbox(list, entry);
      loadedRef.current = true;
      persist(list);
      const sent = await flush();
      if (active && sent.size > 0) onSyncedRef.current?.(sent.size);
    });
    return () => {
      active = false;
    };
  }, [userId, persist, flush]);

  // Retry while logs are waiting.
  useEffect(() => {
    if (!token) return;
    const timer = setInterval(() => {
      if (listRef.current.length === 0) return;
      void flush().then((sent) => {
        if (sent.size > 0) onSyncedRef.current?.(sent.size);
      });
    }, OUTBOX_RETRY_MS);
    return () => clearInterval(timer);
  }, [token, flush]);

  const submit = useCallback(
    async (payload: RescuerLogPayload): Promise<'sent' | 'queued'> => {
      const entry: OutboxEntry = {
        clientId: newLogClientId(),
        recordedAt: new Date().toISOString(),
        payload,
      };
      // Saved on the phone before any network attempt.
      persist(addToOutbox(listRef.current, entry));
      const sent = await flush();
      if (sent.size > 1) onSyncedRef.current?.(sent.size - (sent.has(entry.clientId) ? 1 : 0));
      return listRef.current.some((e) => e.clientId === entry.clientId) ? 'queued' : 'sent';
    },
    [persist, flush],
  );

  return { pendingCount, submit };
}
