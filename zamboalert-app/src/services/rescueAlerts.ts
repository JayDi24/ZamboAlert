// Notifies the citizen when the server's status of their SOS changes: a rescuer
// was sent, arrived, or can no longer come. Heartbeat replies and the status
// poll both bring the status; they go through one queue, so a change is told
// once. No React Native imports, so it can be tested with plain `node --test`.
import {
  nextRescueEvent,
  parsePushData,
  parseRescueTold,
  pollingShows,
  pushKey,
  rescueNotification,
  rescueNotificationId,
  type AppNotification,
  type RescuerMark,
  type RescueTold,
} from './notificationRules';

export const RESCUE_TOLD_KEY = 'zamboalert_rescue_told';

export interface RescueAlertsDeps {
  load: () => Promise<unknown>;
  save: (told: RescueTold) => Promise<unknown>;
  clear: () => Promise<unknown>;
  /** Shows the notification; false when it could not be shown. */
  post: (n: AppNotification) => Promise<boolean>;
  dismiss: (id: string) => Promise<unknown>;
  inFront: () => boolean;
  pushAccepted: () => Promise<boolean>;
  /** The push for this alert came while the app was in front and was not shown. */
  pushHeldBack: (key: string) => boolean;
  /** A push already showed `n` at `since` or later (in the notification bar, or tapped). */
  shownByPush: (n: AppNotification, since: number) => Promise<boolean>;
  now?: () => number;
}

export type RescueStatus = RescuerMark & {
  sosId: string;
  status: string;
  /** When this SOS was started (phone clock). */
  startedAt: number;
  /** False once the SOS ended, was replaced, or another account is signed in. */
  isCurrent: () => boolean;
};

export function createRescueAlerts(deps: RescueAlertsDeps) {
  const now = deps.now ?? Date.now;
  // What was told last, read from the phone once: it survives a restart.
  let told: unknown;
  let loaded = false;
  let tail: Promise<void> = Promise.resolve();

  function run(task: () => Promise<void>): Promise<void> {
    tail = tail.then(task).catch(() => undefined);
    return tail;
  }

  async function load() {
    if (loaded) return;
    told = await deps.load();
    loaded = true;
  }

  async function remember(next: RescueTold) {
    told = next;
    await deps.save(next);
  }

  return {
    /** A status from the server. Never call it for a failed or missing reply. */
    update(s: RescueStatus): Promise<void> {
      return run(async () => {
        if (!s.isCurrent()) return;
        await load();
        const last = parseRescueTold(told, s.sosId);
        const mark: RescuerMark = { rescuer: s.rescuer, assignedAt: s.assignedAt };
        const event = nextRescueEvent(last, s.status, mark);
        if (!event) {
          // The same rescuer, with a name or time this phone did not have yet.
          if (last && last.event !== 'unassigned' && s.rescuer
            && (last.rescuer !== s.rescuer || last.assignedAt !== s.assignedAt)) {
            await remember({ ...last, ...mark });
          }
          return;
        }

        const n = rescueNotification(s.sosId, event);
        const push = parsePushData(n.data);
        const pushHeldBack = push !== null && deps.pushHeldBack(pushKey(push));
        const pushAccepted = await deps.pushAccepted();
        const inFront = deps.inFront();
        // The push shows it; left untold, so it is checked again when the app is back.
        if (!pollingShows({ inFront, pushAccepted, pushHeldBack })) return;
        // It may have come as a push while the app was away.
        const shown = pushAccepted && !pushHeldBack
          && await deps.shownByPush(n, last?.at ?? s.startedAt);
        // Stopped, or signed out, while that was checked.
        if (!s.isCurrent()) return;
        if (!shown && !(await deps.post(n))) return;
        await remember({ v: 1, sosId: s.sosId, event, ...mark, at: now() });
      });
    },
    /** The SOS is over: forgets what was told and takes its notification away. */
    end(): Promise<void> {
      return run(async () => {
        await load();
        const sosId = (told as Partial<RescueTold> | null | undefined)?.sosId;
        if (typeof sosId !== 'string' || !sosId) return;
        told = null;
        await deps.clear();
        await deps.dismiss(rescueNotificationId(sosId));
      });
    },
  };
}
