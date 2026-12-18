// Tells the rescuer about other rescuers' backup calls, each thing once: a new
// call (vibration and notification), and a change to the call they are going
// to. What was told, and the calls put away with "Not now", are kept on the
// phone, so a restart does not repeat them. No React Native imports, so it can
// be tested with plain `node --test`.
import type { AppNotification } from '../../services/notificationRules';
import type { BackupCall } from './backupCalls';
import {
  backupNotificationId,
  goingCall,
  goingNotice,
  newCallNotification,
  newestFirst,
  sentAsBackupNotification,
  type BackupNotice,
  type GoingEvent,
} from './backupRules';
import { toMs } from './sosFix';

/** A call older than this at the first check after the app started only shows its card. */
export const CATCH_UP_MS = 30 * 60 * 1000;
/** Slack for a phone clock that differs from the server's. */
const CLOCK_SLACK_MS = 60_000;
/** Still going to a call in a list asked for this long after "Can't go": that tap never arrived. */
const LEAVE_LOST_MS = 30_000;

/** A tap whose answer may be lost: it explains a change seen in the list. */
interface AskedAction {
  id: string;
  action: 'join' | 'leave';
  /** When it was tapped (phone clock). */
  at: number;
}

export interface BackupMarks {
  v: 1;
  /** Calls that need no notification any more. */
  told: string[];
  /** Calls that need no vibration any more. */
  buzzed: string[];
  /** Calls put away with "Not now". */
  hidden: string[];
  /** The call this rescuer is going to, as far as they were told. */
  going: { id: string; name: string } | null;
  asked: AskedAction | null;
  /** This rescuer's number in the calls, once one showed it. */
  rescuerId: number | null;
}

export interface BackupAlertsDeps {
  load: () => Promise<unknown>;
  save: (marks: BackupMarks) => Promise<unknown>;
  /** False: the app is in the background and the push shows it. */
  shouldNotify: (callId: string) => Promise<boolean>;
  /** A push showed `n` at `since` (phone clock) or later. */
  shownByPush: (n: AppNotification, since: number) => Promise<boolean>;
  /** Shows the notification; false when it could not be shown. */
  post: (n: AppNotification) => Promise<boolean>;
  dismiss: (id: string) => Promise<unknown>;
  /** `urgent`: a rescuer SOS, which buzzes longer. */
  vibrate: (urgent?: boolean) => void;
  inFront: () => boolean;
  onNotice: (notice: BackupNotice) => void;
  onChange: () => void;
  now?: () => number;
}

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '') : [];

/** The marks saved on the phone, skipping anything damaged. */
export function parseBackupMarks(value: unknown): BackupMarks {
  const raw = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const going = raw.going as { id?: unknown; name?: unknown } | null | undefined;
  const asked = raw.asked as { id?: unknown; action?: unknown; at?: unknown } | null | undefined;
  return {
    v: 1,
    told: ids(raw.told),
    buzzed: ids(raw.buzzed),
    hidden: ids(raw.hidden),
    going: going && typeof going.id === 'string' && typeof going.name === 'string'
      ? { id: going.id, name: going.name } : null,
    asked: asked && typeof asked.id === 'string' && typeof asked.at === 'number'
      && (asked.action === 'join' || asked.action === 'leave')
      ? { id: asked.id, action: asked.action, at: asked.at } : null,
    rescuerId: typeof raw.rescuerId === 'number' && Number.isFinite(raw.rescuerId) ? raw.rescuerId : null,
  };
}

/** This rescuer's number: the caller of their own call, or the only responder in their state. */
export function findMyRescuerId(calls: BackupCall[]): number | null {
  const mine = calls.find((c) => c.mine && c.caller.rescuerId !== null);
  if (mine) return mine.caller.rescuerId;
  const going = goingCall(calls);
  const same = going ? going.responders.filter((r) => r.state === going.myState) : [];
  return same.length === 1 ? same[0].rescuerId : null;
}

/**
 * Whether an official put this rescuer on a call. The call does not say which
 * responder the phone belongs to, so until that is known the responders in the
 * same state decide; if those differ, the rescuer's own tap does.
 */
export function wasSentByOfficial(call: BackupCall, rescuerId: number | null, askedToJoin: boolean): boolean {
  const me = rescuerId === null ? undefined : call.responders.find((r) => r.rescuerId === rescuerId);
  if (me) return me.sentByOfficial;
  const candidates = call.responders.filter((r) => r.state === call.myState);
  if (candidates.every((r) => r.sentByOfficial)) return candidates.length > 0;
  return !askedToJoin && candidates.some((r) => r.sentByOfficial);
}

/** What changed about the call this rescuer goes to, since `known`; null when nothing is worth telling. */
export function goingChange(
  known: BackupMarks['going'],
  calls: BackupCall[],
  context: { asked: AskedAction | null; rescuerId: number | null; assigned: boolean },
): GoingEvent | null {
  const { asked } = context;
  const going = goingCall(calls);
  if (going) {
    if (going.id === known?.id) return null;
    const name = going.caller.name;
    const askedToJoin = asked?.action === 'join' && asked.id === going.id;
    if (wasSentByOfficial(going, context.rescuerId, askedToJoin)) return { kind: 'sentByOfficial', name };
    // Their own tap, after they were told that it failed. Else it is from before a reinstall.
    return askedToJoin ? { kind: 'joined', name } : null;
  }
  if (!known) return null;
  if (!calls.some((c) => c.id === known.id)) return { kind: 'callClosed', name: known.name };
  if (asked?.action === 'leave' && asked.id === known.id) return null;
  return { kind: 'removed', name: known.name, assigned: context.assigned };
}

export function createBackupAlerts(deps: BackupAlertsDeps) {
  const now = deps.now ?? Date.now;
  let marks = parseBackupMarks(null);
  let saved = JSON.stringify(marks);
  let stopped = false;
  let firstCheck = true;
  let lastCheckAt: number | null = null;
  // For each call, a time at which it did not exist yet (phone clock): a push for it is newer.
  const absentAt = new Map<string, number>();
  let openIds = new Set<string>();
  let tail: Promise<void> = Promise.resolve();

  const ready: Promise<void> = deps.load().catch(() => null).then((raw) => {
    if (stopped) return;
    marks = parseBackupMarks(raw);
    saved = JSON.stringify(marks);
    deps.onChange();
  });

  function update(change: Partial<Omit<BackupMarks, 'v'>>) {
    marks = { ...marks, ...change };
    const next = JSON.stringify(marks);
    if (next === saved) return;
    saved = next;
    void deps.save(marks).catch(() => undefined);
    deps.onChange();
  }

  const plus = (list: string[], id: string) => (list.includes(id) ? list : [...list, id]);
  const markTold = (id: string) => update({ told: plus(marks.told, id), buzzed: plus(marks.buzzed, id) });

  async function tellSent(call: BackupCall, since: number) {
    const n = sentAsBackupNotification(call.id);
    if (deps.inFront()) {
      // The notice on the screen says it.
      if (!(await deps.shownByPush(n, since)) && !stopped) deps.vibrate();
    } else if ((await deps.shouldNotify(call.id)) && !stopped && openIds.has(call.id)) {
      await deps.post(n);
    }
  }

  async function tellNew(call: BackupCall, since: number) {
    const pending = () => !stopped && openIds.has(call.id) && !marks.told.includes(call.id);
    if (!pending()) return;
    // Left untold when the push shows it, so it is checked again when the app is back.
    if (!(await deps.shouldNotify(call.id)) || !pending()) return;
    const n = newCallNotification(call);
    const shown = await deps.shownByPush(n, since);
    if (!pending()) return;
    if (shown) {
      markTold(call.id);
      return;
    }
    if (deps.inFront() && !marks.buzzed.includes(call.id)) {
      deps.vibrate(call.kind === 'sos');
      update({ buzzed: plus(marks.buzzed, call.id) });
    }
    // Without the permission it stays untold, but it does not vibrate again.
    if (await deps.post(n)) {
      if (!stopped) markTold(call.id);
    }
  }

  return {
    /** Read from the phone. */
    ready,

    hidden: (): string[] => marks.hidden,

    /** "Not now": the card goes away for good; nothing more is told about this call. */
    hide(id: string) {
      markTold(id);
      update({ hidden: plus(marks.hidden, id) });
    },

    /** Before a join or leave is sent: its answer may get lost. */
    asking(id: string, action: 'join' | 'leave') {
      update({ asked: { id, action, at: now() } });
    },

    /** The server answered the rescuer's own tap: `call` is where they go now, or null. */
    answered(call: BackupCall | null) {
      update({ asked: null, going: call ? { id: call.id, name: call.caller.name } : null });
      if (call) {
        markTold(call.id);
        update({ hidden: marks.hidden.filter((id) => id !== call.id) });
      }
    },

    /** The server refused the rescuer's own tap. */
    refused() {
      update({ asked: null });
    },

    /**
     * The open calls of a list the server gave, asked for at `startedAt` (phone
     * clock). Call it only after `ready`, and never with an outdated list.
     */
    check(calls: BackupCall[], startedAt: number, assigned: boolean) {
      if (stopped) return;
      const others = calls.filter((c) => !c.mine);
      const isFirst = firstCheck;
      firstCheck = false;
      for (const c of others) {
        if (absentAt.has(c.id)) continue;
        absentAt.set(c.id, lastCheckAt ?? (toMs(c.createdAt) ?? now()) - CLOCK_SLACK_MS);
      }
      const previousCheckAt = lastCheckAt;
      lastCheckAt = startedAt;

      // Closed calls: their notifications go, and nothing about them is kept.
      openIds = new Set(others.map((c) => c.id));
      const open = (id: string) => openIds.has(id);
      for (const id of marks.told) {
        if (!open(id)) void deps.dismiss(backupNotificationId(id));
      }
      for (const id of absentAt.keys()) {
        if (!open(id)) absentAt.delete(id);
      }

      const { asked } = marks;
      const rescuerId = findMyRescuerId(calls) ?? marks.rescuerId;
      const going = goingCall(others);
      const change = goingChange(marks.going, others, { asked, rescuerId, assigned });
      const moved = going?.id !== marks.going?.id;
      const leaveLost = asked?.action === 'leave' && startedAt - asked.at > LEAVE_LOST_MS;
      update({
        told: marks.told.filter(open),
        buzzed: marks.buzzed.filter(open),
        hidden: marks.hidden.filter(open),
        going: going ? { id: going.id, name: going.caller.name } : null,
        asked: moved || leaveLost ? null : asked,
        rescuerId,
      });
      if (going) markTold(going.id);
      if (change) deps.onNotice(goingNotice(change));

      const fresh = newestFirst(others).reverse().filter((c) => c.myState === null && !marks.told.includes(c.id));
      tail = tail.then(async () => {
        if (change?.kind === 'sentByOfficial' && going) {
          await tellSent(going, previousCheckAt ?? absentAt.get(going.id) ?? startedAt);
        }
        for (const c of fresh) {
          const age = now() - (toMs(c.createdAt) ?? now());
          if (isFirst && age > CATCH_UP_MS) markTold(c.id);
          else await tellNew(c, absentAt.get(c.id) ?? startedAt);
        }
      }).catch(() => undefined);
    },

    /** Resolves once everything found so far was told (for tests). */
    idle: (): Promise<void> => tail,

    /** Signed out: tells nothing any more. */
    stop() {
      stopped = true;
    },
  };
}
