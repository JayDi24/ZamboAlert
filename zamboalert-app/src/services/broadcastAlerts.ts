// Shows each broadcast of the inbox once: as a popup while the app is in front,
// and as a notification. No React Native imports, so it can be tested with
// plain `node --test`.
import {
  broadcastKey,
  broadcastNotification,
  NOTIFIED_BROADCASTS_MAX,
  parseNotifiedBroadcasts,
  pollingShows,
  pushKey,
  type AppNotification,
  type BroadcastInfo,
} from './notificationRules';
import { broadcastTime } from './broadcastInbox';

// On the first check after opening the app, only broadcasts from this recent
// window pop up; older ones are marked as seen silently.
export const CATCH_UP_MS = 30 * 60 * 1000;

export interface BroadcastAlertsDeps {
  load: () => Promise<unknown>;
  save: (keys: string[]) => Promise<unknown>;
  popup: (b: BroadcastInfo) => void;
  /** Shows the notification; false when it could not be shown. */
  post: (n: AppNotification) => Promise<boolean>;
  inFront: () => boolean;
  pushAccepted: () => Promise<boolean>;
  /** The push for this alert came while the app was in front and was not shown. */
  pushHeldBack: (key: string) => boolean;
  now?: () => number;
}

/** A check started while the app was not in front. */
const AWAY = 0;

export function createBroadcastAlerts(deps: BroadcastAlertsDeps) {
  const now = deps.now ?? Date.now;
  // Popups shown in this run of the app; a restart may show a recent one again.
  const popped = new Set<string>();
  // Notifications shown, kept on the phone: a restart never repeats one.
  let notified: string[] | null = null;
  let primed = false;
  let stopped = false;
  // Counts the times the app came to the front. The first check of a visit also
  // brings what came while the app was away, which a push may have shown.
  let visit = 1;
  let checkedVisit: number | null = null;

  return {
    /** The app came back to the front. */
    cameToFront() {
      visit += 1;
    },
    /** Call when a check starts; pass the result to handle(). */
    startCheck(): number {
      return deps.inFront() ? visit : AWAY;
    },
    /** Signed out: shows nothing any more. */
    stop() {
      stopped = true;
    },
    /** Shows what is new in an inbox the server sent. */
    async handle(items: BroadcastInfo[], check: number): Promise<void> {
      const done = notified ?? parseNotifiedBroadcasts(await deps.load());
      notified = done;
      const pushAccepted = await deps.pushAccepted();
      if (stopped) return;

      const isFirstCheck = !primed;
      primed = true;
      const maybePushed = pushAccepted && (check === AWAY || check !== checkedVisit);
      const before = done.length;

      // Oldest first, so several new broadcasts read in order.
      for (const b of [...items].sort((x, y) => x.id - y.id)) {
        if (stopped) break;
        const key = broadcastKey(b);
        const isNotified = done.includes(key);
        if (isFirstCheck && now() - broadcastTime(b.created_at) > CATCH_UP_MS) {
          popped.add(key);
          if (!isNotified) done.push(key);
          continue;
        }
        // A popup opened in the background could be lost: it waits for the app.
        const inFront = deps.inFront();
        if (inFront && !popped.has(key)) {
          popped.add(key);
          deps.popup(b);
        }
        if (isNotified) continue;

        const pushHeldBack = deps.pushHeldBack(pushKey({ type: 'broadcast', id: b.id }));
        if (!pollingShows({ inFront, pushAccepted, pushHeldBack })) continue;
        // It came while the app was away: the push showed it, and the popup now does.
        const leaveToPush = inFront && maybePushed && !pushHeldBack;
        const shown = !leaveToPush && await deps.post(broadcastNotification(b));
        // In front the popup was shown, even with notifications turned off.
        if (shown || inFront) done.push(key);
      }

      if (!stopped && deps.inFront()) checkedVisit = check;
      if (done.length === before) return;
      if (done.length > NOTIFIED_BROADCASTS_MAX) done.splice(0, done.length - NOTIFIED_BROADCASTS_MAX);
      await deps.save(done);
    },
  };
}
