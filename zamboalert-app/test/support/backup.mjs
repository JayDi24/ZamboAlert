// Shared by the backup call tests.
export const NOW = Date.parse('2026-12-16T08:00:00.000Z');
export const iso = (ms) => new Date(ms).toISOString();

/** A responder as the server gives it. */
export const going = (rescuerId, extra = {}) => ({
  rescuerId,
  name: `Rescuer ${rescuerId}`,
  state: 'coming',
  sentByOfficial: false,
  online: true,
  lat: 6.92,
  lng: 122.08,
  ...extra,
});

/** An open call of another rescuer as the server gives it. */
export function makeCall(id, { caller = {}, ...extra } = {}) {
  return {
    id,
    kind: 'backup',
    reason: 'equipment',
    peopleNeeded: 2,
    note: null,
    sosId: null,
    status: 'open',
    createdAt: iso(NOW - 60_000),
    responders: [],
    mine: false,
    myState: null,
    ...extra,
    caller: {
      rescuerId: 1,
      name: 'Juan Cruz',
      lat: 6.91,
      lng: 122.07,
      accuracy: 10,
      locatedAt: iso(NOW - 5_000),
      online: true,
      ...caller,
    },
  };
}

/** Lets every promise that is ready run. */
export const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Storage that survives a restart; `saves` keeps every written state. */
export function storage() {
  const s = {
    saves: [],
    load: async () => (s.saves.length ? JSON.parse(s.saves[s.saves.length - 1]) : null),
    save: async (value) => {
      s.saves.push(JSON.stringify(value));
    },
    last: () => (s.saves.length ? JSON.parse(s.saves[s.saves.length - 1]) : null),
  };
  return s;
}

/**
 * A server whose answers the test gives: each request waits in `sent` until
 * `answer(value)` is called on it.
 */
export function scriptedApi() {
  const sent = [];
  const request = (kind) => (...args) =>
    new Promise((resolve) => {
      sent.push({
        kind,
        args,
        answer: async (value) => {
          resolve(value);
          await settle();
        },
      });
    });
  return {
    sent,
    kinds: () => sent.map((r) => (r.kind === 'open' ? `open ${r.args[0].id}` : [r.kind, ...r.args].join(' '))),
    last: () => sent[sent.length - 1],
    list: request('list'),
    open: request('open'),
    close: request('close'),
    act: request('act'),
  };
}

export const OFFLINE = { status: 'offline', message: 'No connection.' };
export const NOT_FOUND = { status: 'not_found', message: 'Backup call not found.' };
export const ok = (call) => ({ status: 'ok', call });
