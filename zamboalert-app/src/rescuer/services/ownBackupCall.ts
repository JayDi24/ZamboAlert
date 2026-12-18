// The rescuer's own backup call. It is kept on the phone before the first send
// and sent again until the server has it, so a call made with no signal, or
// just before the app was closed, is not lost. No React Native imports, so it
// can be tested with plain `node --test`.
//
//   draft (the open form) -> unsent -> open -> closed
//
// unsent: on the phone only, or sent with no answer yet. open: the server said
// so. The phone makes the id, so sending the same call twice makes one call.
import { SOS_DESCRIPTION_MAX, sanitizeDescription } from '../../services/sosNeeds';
import { normalizeTargetSosId } from './rescuerLocation';
import {
  parseBackupCall,
  type BackupApi,
  type BackupCall,
  type BackupCallBody,
  type BackupKind,
  type BackupResult,
} from './backupCalls';

/** What a rescuer SOS is stored with: no reason to pick, no head count. */
export const RESCUER_SOS_REASON = 'sos';

/** A call that could not be sent for this long is dropped. */
export const UNSENT_MAX_AGE_MS = 12 * 60 * 60 * 1000;
/** How long a cancelled id is remembered (the server closes a call by itself after 12 h). */
export const CANCELLED_KEEP_MS = 24 * 60 * 60 * 1000;
export const BACKUP_NOTE_MAX = SOS_DESCRIPTION_MAX;

/** The server's limit for `ageMs`. */
const MAX_FIX_AGE_MS = 24 * 60 * 60 * 1000;
/** Most requests in one round, so a confused server is not asked forever. */
const MAX_STEPS = 6;

/** What the rescuer filled in. */
export interface BackupDraft {
  reason: string;
  peopleNeeded: number;
  note: string;
  sosId: string | null;
}

/** A live GPS fix and when it reached the phone (phone clock). */
export interface BackupFix {
  lat: number;
  lng: number;
  at: number;
}

/** The own call as kept on the phone. */
interface OwnCall extends BackupDraft {
  id: string;
  /** Saved before rescuer SOS existed: backup. */
  kind: BackupKind;
  lat: number | null;
  lng: number | null;
  /** When the position was fixed (phone clock); null without a position. */
  fixAt: number | null;
  /** When the rescuer made it (phone clock). */
  createdAt: number;
  /** A send was started whose outcome is not known: the server may have it. */
  maybeSent: boolean;
  /** The call as the server last gave it; null until the server confirmed it. */
  call: BackupCall | null;
}

/**
 * A call the rescuer ended. Never sent or taken over again; until `settled`,
 * the server must still be told.
 */
interface CancelledCall {
  id: string;
  at: number;
  settled: boolean;
}

export interface SavedOwnBackup {
  v: 1;
  own: OwnCall | null;
  cancelled: CancelledCall[];
}

/** What the screens show. */
export interface OwnBackupView {
  own: {
    kind: BackupKind;
    reason: string;
    note: string;
    peopleNeeded: number;
    /** Others can see where the rescuer is. */
    hasPosition: boolean;
    /** Null until the server confirmed the call. */
    call: BackupCall | null;
    /** Why the last try failed; null while the first one is on its way. */
    problem: 'offline' | 'server' | null;
  } | null;
  /** An ended call the server has not confirmed as closed: others may still see it. */
  closePending: boolean;
}

/** `about`: whether the call is a backup call or a rescuer SOS. */
export type OwnBackupEvent = { about: BackupKind } & (
  | { kind: 'sent' }
  /** Closed by an official or after 12 h, not by this rescuer. */
  | { kind: 'closed' }
  /** Another open call of this rescuer was already on the server: shown instead of the new one. */
  | { kind: 'adopted' }
  | { kind: 'refused'; message: string }
  | { kind: 'expired' }
);

export interface OwnBackupDeps {
  load: () => Promise<unknown>;
  save: (value: SavedOwnBackup) => Promise<unknown>;
  /** Null in an `offline-` session: the call waits for a real one. */
  api: Pick<BackupApi, 'open' | 'close'> | null;
  /** The newest live fix, or null. */
  getFix: () => BackupFix | null;
  onChange: () => void;
  onEvent: (event: OwnBackupEvent) => void;
  /** The server answered a change: a list asked for before this is out of date. */
  onAnswered: () => void;
  onUnauthorized: () => void;
  now?: () => number;
  newId?: () => string;
}

export function newBackupCallId(now: number = Date.now(), rand: () => number = Math.random): string {
  const r = Math.floor(rand() * 36 ** 8).toString(36).padStart(8, '0');
  return `backup-${now.toString(36)}-${r}`;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function parseOwn(value: unknown): OwnCall | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<OwnCall>;
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.reason !== 'string' || !raw.reason) return null;
  if (!finite(raw.peopleNeeded) || !finite(raw.createdAt)) return null;
  const located = finite(raw.lat) && finite(raw.lng) && finite(raw.fixAt);
  return {
    id: raw.id,
    kind: raw.kind === 'sos' ? 'sos' : 'backup',
    reason: raw.reason,
    peopleNeeded: raw.peopleNeeded,
    note: typeof raw.note === 'string' ? raw.note : '',
    sosId: typeof raw.sosId === 'string' ? raw.sosId : null,
    lat: located ? (raw.lat as number) : null,
    lng: located ? (raw.lng as number) : null,
    fixAt: located ? (raw.fixAt as number) : null,
    createdAt: raw.createdAt,
    // Unknown counts as sent: an extra close is harmless, a forgotten one is not.
    maybeSent: raw.maybeSent !== false,
    call: parseBackupCall(raw.call),
  };
}

/** The state saved on the phone, skipping anything damaged. */
export function parseSavedOwnBackup(value: unknown): SavedOwnBackup {
  const raw = (value && typeof value === 'object' ? value : {}) as { own?: unknown; cancelled?: unknown };
  const cancelled = Array.isArray(raw.cancelled) ? raw.cancelled : [];
  return {
    v: 1,
    own: parseOwn(raw.own),
    cancelled: cancelled
      .filter((c): c is CancelledCall => !!c && typeof c.id === 'string' && !!c.id && finite(c.at))
      .map((c) => ({ id: c.id, at: c.at, settled: c.settled === true })),
  };
}

/** The request body at `now`. Without a fix it has no position. */
export function backupCallBody(own: OwnCall, now: number): BackupCallBody {
  return {
    id: own.id,
    ...(own.kind === 'sos' ? { kind: 'sos' as const } : {}),
    reason: own.reason,
    peopleNeeded: own.peopleNeeded,
    ...(own.note ? { note: own.note } : {}),
    ...(own.sosId ? { sosId: own.sosId } : {}),
    ...(own.lat !== null && own.lng !== null && own.fixAt !== null
      ? { lat: own.lat, lng: own.lng, ageMs: Math.min(MAX_FIX_AGE_MS, Math.max(0, Math.round(now - own.fixAt))) }
      : {}),
  };
}

/** What has to be on the phone; a responder who only moved is not worth a write. */
function saveStamp({ own, cancelled }: SavedOwnBackup): string {
  return JSON.stringify([
    own && [own.id, own.maybeSent, own.fixAt, own.call && own.call.responders.map((r) => [r.rescuerId, r.state])],
    cancelled,
  ]);
}

export function createOwnBackupCall(deps: OwnBackupDeps) {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => newBackupCallId(now()));

  let state: SavedOwnBackup = { v: 1, own: null, cancelled: [] };
  let savedStamp = saveStamp(state);
  let saving: Promise<unknown> = Promise.resolve();
  let problem: 'offline' | 'server' | null = null;
  let stopped = false;
  let blocked = false;
  let running: Promise<void> | null = null;
  let again = false;

  const ready: Promise<void> = deps.load().catch(() => null).then((raw) => {
    if (stopped) return;
    state = parseSavedOwnBackup(raw);
    savedStamp = saveStamp(state);
    if (!deps.api) problem = 'offline';
    deps.onChange();
  });

  function update(change: Partial<Omit<SavedOwnBackup, 'v'>>) {
    state = { ...state, ...change };
    const stamp = saveStamp(state);
    if (stamp !== savedStamp) {
      savedStamp = stamp;
      saving = deps.save(state).catch(() => undefined);
    }
    deps.onChange();
  }

  /** The cancelled list with `id` in it. */
  function withCancelled(id: string, settled: boolean): CancelledCall[] {
    return [...state.cancelled.filter((c) => c.id !== id), { id, at: now(), settled }];
  }

  const isCancelled = (id: string) => state.cancelled.some((c) => c.id === id);

  /** Ends the own call on the phone; the server is told if it may have it. */
  function drop() {
    const { own } = state;
    if (!own) return;
    problem = deps.api ? null : 'offline';
    update({
      own: null,
      cancelled: own.maybeSent || own.call ? withCancelled(own.id, false) : state.cancelled,
    });
  }

  /** Shows a call that is on the server as the own one. */
  function adopt(call: BackupCall): OwnCall {
    return {
      id: call.id,
      kind: call.kind,
      reason: call.reason,
      peopleNeeded: call.peopleNeeded,
      note: call.note ?? '',
      sosId: call.sosId,
      lat: null,
      lng: null,
      fixAt: null,
      createdAt: now(),
      maybeSent: true,
      call,
    };
  }

  function rejectToken() {
    blocked = true;
    deps.onUnauthorized();
  }

  /** Sends the unsent call once. True when the round should go on. */
  async function send(api: NonNullable<OwnBackupDeps['api']>, closesTried: Set<string>): Promise<boolean> {
    const before = state.own as OwnCall;
    const fix = deps.getFix();
    const own: OwnCall =
      fix && (before.fixAt === null || fix.at > before.fixAt)
        ? { ...before, lat: fix.lat, lng: fix.lng, fixAt: fix.at }
        : before;
    // Saved first: if the app is closed during the request, the next start
    // knows that the server may have this call.
    update({ own: { ...own, maybeSent: true } });
    await saving;
    if (stopped) return false;
    // Cancelled, or confirmed by the list, while that was saved.
    if (state.own?.id !== own.id || state.own.call) return true;

    const result = await api.open(backupCallBody(own, now()));
    if (stopped) return false;
    if (result.status === 'ok') deps.onAnswered();
    if (result.status === 'unauthorized') rejectToken();
    const current = state.own;
    // Cancelled meanwhile: whatever the answer, the round now closes it.
    if (!current || current.id !== own.id) return !blocked;
    return takeAnswer(result, current, before.maybeSent, closesTried);
  }

  /** `maybeSentBefore`: an earlier try of the same call had no answer. */
  function takeAnswer(
    result: BackupResult,
    current: OwnCall,
    maybeSentBefore: boolean,
    closesTried: Set<string>,
  ): boolean {
    problem = null;
    switch (result.status) {
      case 'ok':
        if (result.call.status !== 'open') {
          update({ own: null });
          deps.onEvent({ kind: 'closed', about: current.kind });
          return false;
        }
        update({ own: { ...current, call: result.call } });
        if (!current.call) deps.onEvent({ kind: 'sent', about: current.kind });
        return false;
      case 'conflict':
        // Another rescuer's call has this id: the same call under a new one.
        if (result.code === 'id_taken') {
          update({ own: { ...current, id: newId(), maybeSent: false } });
          return true;
        }
        if (result.code === 'already_open' && result.call) {
          const open = result.call;
          if (!isCancelled(open.id)) {
            // This one was refused; if an earlier try of it turns up late after all, it is closed.
            update({ own: adopt(open), cancelled: withCancelled(current.id, true) });
            deps.onEvent({ kind: 'adopted', about: open.kind });
            return false;
          }
          // The call this rescuer ended is still open there: close it first.
          update({
            own: { ...current, maybeSent: maybeSentBefore },
            cancelled: withCancelled(open.id, false),
          });
          problem = 'server';
          return !closesTried.has(open.id);
        }
        refuse(current, maybeSentBefore, result.message);
        return false;
      case 'invalid':
        refuse(current, maybeSentBefore, result.message);
        return false;
      case 'offline':
        problem = 'offline';
        deps.onChange();
        return false;
      default:
        problem = 'server';
        // 401 and 404 say that it was not stored; after any other answer it may be.
        update({
          own: result.status === 'error' ? current : { ...current, maybeSent: maybeSentBefore },
        });
        return false;
    }
  }

  function refuse(own: OwnCall, maybeSentBefore: boolean, message: string) {
    update({ own: null, cancelled: maybeSentBefore ? withCancelled(own.id, false) : state.cancelled });
    deps.onEvent({ kind: 'refused', message, about: own.kind });
  }

  /** Closes what was ended, then sends what is unsent. */
  async function round(): Promise<void> {
    await ready;
    if (stopped || blocked) return;
    const { own } = state;
    if (own && !own.call && now() - own.createdAt > UNSENT_MAX_AGE_MS) {
      drop();
      deps.onEvent({ kind: 'expired', about: own.kind });
    }
    if (state.cancelled.some((c) => now() - c.at > CANCELLED_KEEP_MS)) {
      update({ cancelled: state.cancelled.filter((c) => now() - c.at <= CANCELLED_KEEP_MS) });
    }
    const { api } = deps;
    if (!api) return;

    const closesTried = new Set<string>();
    // The SOS was tried at the start of this round and needs no second try in it.
    let sosDone = false;
    for (let step = 0; step < MAX_STEPS; step++) {
      // An unsent SOS goes out before any close: the server closes the backup
      // call it replaces by itself. The closes still follow in this round. Only
      // first: if it was refused because an ended call is still open there,
      // that close must go before the next try.
      const urgent = state.own && !state.own.call && state.own.kind === 'sos';
      if (step === 0 && urgent) {
        const tryAgain = await send(api, closesTried);
        if (stopped || blocked) return;
        sosDone = !tryAgain;
        continue;
      }
      const waiting = state.cancelled.find((c) => !c.settled && !closesTried.has(c.id));
      if (waiting) {
        closesTried.add(waiting.id);
        const result = await api.close(waiting.id);
        if (stopped) return;
        if (result.status === 'unauthorized') {
          rejectToken();
          return;
        }
        if (result.status === 'offline') {
          problem = 'offline';
          deps.onChange();
          return;
        }
        // 404: it never arrived. If a delayed request still opens it, applyList closes it again.
        if (result.status === 'not_found' || (result.status === 'ok' && result.call.status === 'closed')) {
          deps.onAnswered();
          update({ cancelled: withCancelled(waiting.id, true) });
        }
        continue;
      }
      if (!state.own || state.own.call || sosDone) return;
      if (!(await send(api, closesTried))) return;
    }
  }

  /** Stores a new own call, then sends it. */
  async function start(kind: BackupKind, draft: BackupDraft) {
    const fix = deps.getFix();
    problem = deps.api ? null : 'offline';
    update({
      own: {
        id: newId(),
        kind,
        reason: draft.reason,
        peopleNeeded: draft.peopleNeeded,
        note: sanitizeDescription(draft.note),
        sosId: normalizeTargetSosId(draft.sosId),
        lat: fix ? fix.lat : null,
        lng: fix ? fix.lng : null,
        fixAt: fix ? fix.at : null,
        createdAt: now(),
        maybeSent: false,
        call: null,
      },
    });
    await saving;
    void flush();
  }

  /** Sends what waits: one round at a time, and one more if asked during it. */
  function flush(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await round();
        } while (again && !stopped && !blocked);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    /** Read from the phone. */
    ready,

    view(): OwnBackupView {
      const { own } = state;
      return {
        own: own && {
          kind: own.kind,
          reason: own.reason,
          note: own.note,
          peopleNeeded: own.peopleNeeded,
          hasPosition: own.call ? own.call.caller.lat !== null : own.lat !== null,
          call: own.call,
          problem,
        },
        closePending: state.cancelled.some((c) => !c.settled),
      };
    },

    /** Keeps a new call on the phone and sends it. False when there is one already. */
    async create(draft: BackupDraft): Promise<boolean> {
      await ready;
      if (stopped || state.own) return false;
      await start('backup', draft);
      return true;
    },

    /**
     * Rescuer SOS: kept on the phone and sent like a call, ahead of anything
     * waiting. An own backup call ends (the server closes it too). False when
     * an SOS is on already.
     */
    async createSos(sosId: string | null): Promise<boolean> {
      await ready;
      if (stopped || state.own?.kind === 'sos') return false;
      if (state.own) drop();
      await start('sos', { reason: RESCUER_SOS_REASON, peopleNeeded: 0, note: '', sosId });
      return true;
    },

    /** "Backup no longer needed": ends the own call, sent or not. */
    cancel() {
      drop();
      void flush();
    },

    /** The open calls the server lists now; never pass an answer older than the last change. */
    applyList(calls: BackupCall[]) {
      const mine = calls.filter((c) => c.mine);
      const late = mine.find((c) => state.cancelled.some((x) => x.id === c.id && x.settled));
      if (late) {
        // Ended here, and a delayed request opened it after that.
        update({ cancelled: withCancelled(late.id, false) });
        void flush();
      }
      const current = mine.find((c) => !isCancelled(c.id)) ?? null;
      const { own } = state;
      if (own?.call) {
        if (!current) {
          update({ own: null });
          deps.onEvent({ kind: 'closed', about: own.kind });
        } else {
          update({ own: current.id === own.id ? { ...own, call: current } : adopt(current) });
        }
      } else if (own) {
        // The answer to the send was lost, but it arrived. Another open call is
        // taken over by the next send (already_open).
        if (current && current.id === own.id) {
          problem = null;
          update({ own: { ...own, call: current } });
          deps.onEvent({ kind: 'sent', about: own.kind });
        }
      } else if (current) {
        update({ own: adopt(current) });
      }
    },

    flush,

    /** Signed out: sends and reports nothing any more; what waits stays on the phone. */
    stop() {
      stopped = true;
    },
  };
}
