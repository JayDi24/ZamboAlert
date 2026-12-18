// Backup calls of one signed-in rescuer: asks the server for the open calls,
// sends the rescuer's answers, and keeps both in the right order, so a list
// asked for before an answer never undoes it. The own call is in
// ownBackupCall.ts, what the rescuer is told in backupAlerts.ts. No React
// Native imports, so it can be tested with plain `node --test`; the timers are
// in useBackupCalls.ts.
import type { BackupAction, BackupApi, BackupCall } from './backupCalls';
import { createBackupAlerts, type BackupAlertsDeps } from './backupAlerts';
import {
  createOwnBackupCall,
  type BackupDraft,
  type BackupFix,
  type OwnBackupDeps,
  type OwnBackupView,
} from './ownBackupCall';
import { actionFailedNotice, goingCall, newestFirst, ownCallNotice, type BackupNotice } from './backupRules';

export const BACKUP_POLL_MS = 5_000;
/** For a server without backup calls (404). */
export const BACKUP_POLL_RARE_MS = 60_000;

export interface BackupState extends OwnBackupView {
  /** Other rescuers' open calls, newest first. With no signal the last list stays. */
  calls: BackupCall[];
  /** Calls put away with "Not now". */
  hidden: string[];
  /** The last list arrived. */
  online: boolean;
  /** When the last list arrived (phone clock). */
  syncedAt: number | null;
  /** The answer being sent. */
  busy: { id: string; action: BackupAction } | null;
}

export const EMPTY_BACKUP_STATE: BackupState = {
  own: null,
  closePending: false,
  calls: [],
  hidden: [],
  online: false,
  syncedAt: null,
  busy: null,
};

export interface BackupSessionDeps {
  /** Null in an `offline-` session: nothing is asked or sent. */
  api: BackupApi | null;
  own: Pick<OwnBackupDeps, 'load' | 'save'>;
  alerts: Omit<BackupAlertsDeps, 'onNotice' | 'onChange' | 'now'>;
  getFix: () => BackupFix | null;
  /** This rescuer has an assignment from the barangay. */
  isAssigned: () => boolean;
  onState: (state: BackupState) => void;
  onNotice: (notice: BackupNotice) => void;
  onUnauthorized: () => void;
  now?: () => number;
  newId?: () => string;
}

export function createBackupSession(deps: BackupSessionDeps) {
  const now = deps.now ?? Date.now;
  const { api } = deps;

  let calls: BackupCall[] = [];
  let online = false;
  let syncedAt: number | null = null;
  let busy: BackupState['busy'] = null;
  let supported = true;
  let stopped = false;
  let blocked = false;
  // Counts the server's answers to changes. A list asked for at an older count is out of date.
  let version = 0;
  let polling: Promise<void> | null = null;
  let again = false;
  // Notices from while the app was not on the screen.
  let held: BackupNotice[] = [];

  const alerts = createBackupAlerts({ ...deps.alerts, now: deps.now, onNotice: notice, onChange: emit });
  const own = createOwnBackupCall({
    ...deps.own,
    api,
    getFix: deps.getFix,
    now: deps.now,
    newId: deps.newId,
    onChange: emit,
    onEvent: (event) => {
      // The server takes a rescuer who calls for backup off the call they were going to.
      if (event.kind === 'sent' || event.kind === 'adopted') {
        setGoing(null);
        emit();
      }
      notice(ownCallNotice(event));
    },
    onAnswered: () => {
      version += 1;
      void poll(true);
    },
    onUnauthorized: rejectToken,
  });
  const ready = Promise.all([alerts.ready, own.ready]);

  function emit() {
    if (stopped) return;
    deps.onState({ ...own.view(), calls, hidden: alerts.hidden(), online, syncedAt, busy });
  }

  function notice(n: BackupNotice) {
    if (stopped) return;
    if (deps.alerts.inFront()) deps.onNotice(n);
    else held.push(n);
  }

  function rejectToken() {
    if (blocked || stopped) return;
    blocked = true;
    deps.onUnauthorized();
  }

  /** This rescuer goes to `call`, and to no other. */
  function setGoing(call: BackupCall | null) {
    calls = calls.map((c) => (c.id !== call?.id && c.myState !== null ? { ...c, myState: null } : c));
    alerts.answered(call);
  }

  /** A call that is closed, as the answer to a tap said. */
  function removeCall(id: string) {
    const wasGoing = goingCall(calls)?.id === id;
    calls = calls.filter((c) => c.id !== id);
    if (wasGoing) alerts.answered(null);
    else alerts.refused();
  }

  async function readList(source: BackupApi): Promise<void> {
    const startedVersion = version;
    const startedAt = now();
    const result = await source.list();
    if (stopped || blocked) return;
    switch (result.status) {
      case 'ok':
        supported = true;
        online = true;
        if (version !== startedVersion) {
          again = true;
          return;
        }
        // Half of a tap that is being answered; the list after it tells.
        if (busy) return;
        syncedAt = now();
        calls = newestFirst(result.calls.filter((c) => !c.mine));
        own.applyList(result.calls);
        alerts.check(result.calls, startedAt, deps.isAssigned());
        break;
      case 'not_found':
        // An older server has no calls; or it is restarting, so nothing is forgotten.
        supported = false;
        online = true;
        calls = [];
        break;
      case 'unauthorized':
        rejectToken();
        return;
      default:
        online = false;
    }
    emit();
  }

  /** Asks for the list. `urgent`: also when one is on its way, which may miss what this is about. */
  function poll(urgent = false): Promise<void> {
    if (!api || stopped || blocked) return Promise.resolve();
    if (polling) {
      again = again || urgent;
      return polling;
    }
    polling = (async () => {
      try {
        await ready;
        do {
          again = false;
          await readList(api);
        } while (again && !stopped && !blocked);
      } finally {
        polling = null;
      }
    })();
    return polling;
  }

  /** Sends the rescuer's answer to a call. True when the server took it. */
  async function act(id: string, action: BackupAction): Promise<boolean> {
    await ready;
    if (!api || busy || stopped || blocked) return false;
    busy = { id, action };
    if (action !== 'arrived') alerts.asking(id, action);
    emit();
    const result = await api.act(id, action);
    busy = null;
    if (stopped) return false;
    let taken = false;
    let problem: string | null = null;
    switch (result.status) {
      case 'ok':
        version += 1;
        if (result.call.status === 'open') {
          calls = newestFirst([...calls.filter((c) => c.id !== id), result.call]);
          setGoing(result.call.myState ? result.call : null);
          taken = true;
        } else {
          // Closed meanwhile. It keeps its responders, so its myState says nothing.
          removeCall(id);
          taken = action === 'leave';
          if (!taken) problem = 'This backup call is already closed.';
        }
        break;
      case 'conflict':
      case 'not_found':
        version += 1;
        if (result.status !== 'conflict' || result.code === 'closed') removeCall(id);
        else alerts.refused();
        problem = result.message;
        break;
      case 'unauthorized':
        rejectToken();
        return false;
      default:
        // It may have arrived: the next list tells.
        problem = result.message;
    }
    if (problem !== null) {
      notice(actionFailedNotice(action, problem));
      // What the card showed was out of date.
      void poll(true);
    }
    emit();
    return taken;
  }

  return {
    ready,
    poll,
    /** How long to wait before the next list. */
    pollDelay: () => (supported ? BACKUP_POLL_MS : BACKUP_POLL_RARE_MS),
    /** Sends the own call, or its end, if one of them waits. */
    retry: () => own.flush(),
    call: (draft: BackupDraft) => own.create(draft),
    /** Rescuer SOS; `sosId` is the citizen SOS they were on, if any. */
    sos: (sosId: string | null) => own.createSos(sosId),
    cancelOwn: () => own.cancel(),
    join: (id: string) => act(id, 'join'),
    arrived: (id: string) => act(id, 'arrived'),
    leave: (id: string) => act(id, 'leave'),
    notNow: (id: string) => alerts.hide(id),
    /** The app is on the screen again: shows what was held back. */
    cameToFront() {
      const waiting = held;
      held = [];
      for (const n of waiting) deps.onNotice(n);
    },
    /** Resolves once everything found so far was told (for tests). */
    idle: () => alerts.idle(),
    /** Signed out: asks, sends and shows nothing any more; what waits stays on the phone. */
    stop() {
      stopped = true;
      own.stop();
      alerts.stop();
    },
  };
}
