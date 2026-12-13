// SOS the citizen turned off that the server has not heard about yet. Kept on the
// phone, so an offline cancel is still sent after the app restarts.
// No React Native imports, so it can be tested with plain `node --test`.

export const PENDING_CANCELS_KEY = 'zamboalert_pending_sos_cancels';
/** After a day without a heartbeat the server stops listing the SOS anyway. */
export const PENDING_CANCEL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const SEND_TIMEOUT_MS = 15_000;

interface PendingCancel {
  id: string;
  ownerKey: string;
  at: number;
}

interface CancelQueueDeps {
  load: () => Promise<unknown>;
  save: (value: PendingCancel[]) => Promise<unknown>;
  baseUrl: string;
  fetchFn: (url: string, init: {
    method: string;
    headers: Record<string, string>;
    signal?: AbortSignal;
  }) => Promise<{ status: number }>;
  now?: () => number;
}

export function createSosCancelQueue({ load, save, baseUrl, fetchFn, now = Date.now }: CancelQueueDeps) {
  // One read-modify-write of the saved list at a time, so a cancel added while
  // others are being sent is not overwritten.
  let tail: Promise<unknown> = Promise.resolve();
  let flushing: Promise<unknown> = Promise.resolve();

  async function read(): Promise<PendingCancel[]> {
    const raw = await load();
    if (!Array.isArray(raw)) return [];
    return raw.filter((c): c is PendingCancel =>
      !!c && typeof c.id === 'string' && !!c.id && typeof c.ownerKey === 'string' && !!c.ownerKey
      && typeof c.at === 'number' && now() - c.at < PENDING_CANCEL_MAX_AGE_MS);
  }

  function update(change: (list: PendingCancel[]) => PendingCancel[]): Promise<void> {
    const next = tail.then(async () => {
      await save(change(await read()));
    });
    tail = next.catch(() => undefined);
    return next;
  }

  /** True when the server needs no more telling. */
  async function send({ id, ownerKey }: PendingCancel): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const { status } = await fetchFn(`${baseUrl}/api/sos/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'X-SOS-Key': ownerKey },
        signal: controller.signal,
      });
      // 404 / 403: the server has no SOS this key can cancel.
      return (status >= 200 && status < 300) || status === 403 || status === 404;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendAll(): Promise<string[]> {
    await tail;
    const done: string[] = [];
    for (const cancel of await read()) {
      if (await send(cancel)) done.push(cancel.id);
    }
    if (done.length) await update((list) => list.filter((c) => !done.includes(c.id)));
    return done;
  }

  return {
    add(id: string, ownerKey: string): Promise<void> {
      return update((list) => [...list.filter((c) => c.id !== id), { id, ownerKey, at: now() }]);
    },
    /** Sends what is waiting; returns the ids the server has now closed. */
    flush(): Promise<string[]> {
      const next = flushing.then(sendAll);
      flushing = next.catch(() => undefined);
      return next;
    },
  };
}
