// Rules for phone notifications: channels, texts, what a push means, and who
// shows an alert (the push or the app's own polling) so nobody sees it twice
// and nothing is lost. No React Native imports, so it can be tested with plain
// `node --test`.

export type NotificationChannelId = 'alerts' | 'rescue' | 'backup';

export type AppNotification = {
  /** The same id replaces the earlier notification. */
  id: string;
  title: string;
  body: string;
  channel: NotificationChannelId;
  /** What a tap opens; same shape as the `data` of a push. */
  data?: Record<string, unknown>;
};

/** The Android channels (the user sees the names in the phone settings). */
export const NOTIFICATION_CHANNELS: ReadonlyArray<{
  id: NotificationChannelId;
  name: string;
  importance: 'max' | 'high';
}> = [
  { id: 'alerts', name: 'Disaster alerts', importance: 'max' },
  { id: 'rescue', name: 'Rescue updates', importance: 'high' },
  { id: 'backup', name: 'Backup calls', importance: 'max' },
];

// ── Broadcasts ───────────────────────────────────────────────────────────────

/** The fields of a broadcast these rules need. */
export type BroadcastInfo = {
  id: number;
  message: string;
  priority: string;
  /** Disaster type of the warning; null (or absent, from an older server) = general message. */
  hazard?: string | null;
  created_at: string;
};

const HAZARDS = new Set(['earthquake', 'flood', 'landslide', 'typhoon', 'tsunami', 'fire']);

const PRIORITY_TITLES = new Map([
  ['emergency', 'EMERGENCY BROADCAST'],
  ['advisory', 'Advisory'],
  ['info', 'Information'],
]);

/** "EARTHQUAKE ALERT" for a disaster warning, else a title by priority. */
export function broadcastTitle(b: { priority: string; hazard?: string | null }): string {
  if (b.hazard && HAZARDS.has(b.hazard)) return `${b.hazard.toUpperCase()} ALERT`;
  return PRIORITY_TITLES.get(b.priority) ?? 'Broadcast';
}

/**
 * What a broadcast is remembered by. The id alone is not enough: the numbers
 * start again when the server's database is reset, and a new warning would
 * then look like one already shown.
 */
export function broadcastKey(b: { id: number; created_at: string }): string {
  return `${b.id}@${b.created_at}`;
}

export function broadcastNotification(b: BroadcastInfo): AppNotification {
  return {
    id: `broadcast-${b.id}`,
    title: broadcastTitle(b),
    body: b.message,
    channel: 'alerts',
    data: { type: 'broadcast', id: b.id },
  };
}

/** Most broadcasts remembered as notified (the inbox holds the last 24 h, 20 at most). */
export const NOTIFIED_BROADCASTS_MAX = 60;

/** The saved list of notified broadcasts, skipping anything damaged. */
export function parseNotifiedBroadcasts(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string' && k !== '') : [];
}

// ── Rescue updates (citizen) ─────────────────────────────────────────────────

export type RescueEvent = 'assigned' | 'arrived' | 'unassigned';

// The same texts as the backend's pushes.
const RESCUE_TEXTS: Record<RescueEvent, { title: string; body: string }> = {
  assigned: {
    title: 'Help is coming',
    body: 'A rescuer has been sent to you. Stay where you are if it is safe.',
  },
  arrived: {
    title: 'Your rescuer has arrived',
    body: 'Look around and call out so they can find you.',
  },
  unassigned: {
    title: 'Looking for another rescuer',
    body: 'Your rescuer can no longer come. Your SOS is still active.',
  },
};

/** One notification per SOS: each update replaces the one before. */
export function rescueNotificationId(sosId: string): string {
  return `sos-${sosId}`;
}

export function rescueNotification(sosId: string, event: RescueEvent): AppNotification {
  return {
    id: rescueNotificationId(sosId),
    ...RESCUE_TEXTS[event],
    channel: 'rescue',
    data: { type: 'sos', sosId, event },
  };
}

/** Which rescuer an SOS has, as far as the server's status tells. */
export type RescuerMark = {
  rescuer: string | null;
  /** When the server assigned the rescuer (ISO). */
  assignedAt: string | null;
};

/** The last rescue update this citizen was told about, kept on the phone. */
export type RescueTold = RescuerMark & {
  v: 1;
  sosId: string;
  event: RescueEvent;
  /** When it was shown (phone clock). */
  at: number;
};

/** The saved update if it is about this SOS, else null. */
export function parseRescueTold(raw: unknown, sosId: string): RescueTold | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Partial<RescueTold>;
  if (t.v !== 1 || t.sosId !== sosId) return null;
  if (t.event !== 'assigned' && t.event !== 'arrived' && t.event !== 'unassigned') return null;
  return {
    v: 1,
    sosId,
    event: t.event,
    rescuer: typeof t.rescuer === 'string' ? t.rescuer : null,
    assignedAt: typeof t.assignedAt === 'string' ? t.assignedAt : null,
    at: typeof t.at === 'number' && Number.isFinite(t.at) ? t.at : 0,
  };
}

/**
 * Whether another rescuer took over. The status has no rescuer id, so it takes
 * another name and another assignment time: a rescuer who edits their name, or
 * is dispatched to the same SOS again, is still the same one.
 */
export function isOtherRescuer(told: RescuerMark, now: RescuerMark): boolean {
  if (!told.rescuer || !now.rescuer || told.rescuer === now.rescuer) return false;
  return !told.assignedAt || !now.assignedAt || told.assignedAt !== now.assignedAt;
}

/**
 * The update to tell the citizen for the server's SOS status, or null when
 * there is nothing new since `told` (null: nothing told about this SOS yet).
 */
export function nextRescueEvent(told: RescueTold | null, status: string, now: RescuerMark): RescueEvent | null {
  const toldRescuer = told !== null && told.event !== 'unassigned';
  switch (status) {
    case 'active':
      return toldRescuer ? 'unassigned' : null;
    // Accepted only says that the rescuer who was sent has seen it.
    case 'assigned':
    case 'accepted':
      return toldRescuer && !isOtherRescuer(told, now) ? null : 'assigned';
    case 'arrived':
      return told?.event === 'arrived' && !isOtherRescuer(told, now) ? null : 'arrived';
    default:
      return null;
  }
}

// ── Pushes ───────────────────────────────────────────────────────────────────

export type PushType = 'broadcast' | 'sos' | 'backup';

export type PushData =
  | { type: 'broadcast'; id: number }
  | { type: 'sos'; sosId: string; event: RescueEvent }
  | { type: 'backup'; callId: string };

/** The `data` of a push or notification of this app, or null when it is something else. */
export function parsePushData(raw: unknown): PushData | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  if (d.type === 'broadcast') {
    return typeof d.id === 'number' && Number.isInteger(d.id) ? { type: 'broadcast', id: d.id } : null;
  }
  if (d.type === 'sos') {
    if (typeof d.sosId !== 'string' || !d.sosId) return null;
    if (d.event !== 'assigned' && d.event !== 'arrived' && d.event !== 'unassigned') return null;
    return { type: 'sos', sosId: d.sosId, event: d.event };
  }
  if (d.type === 'backup') {
    return typeof d.callId === 'string' && d.callId ? { type: 'backup', callId: d.callId } : null;
  }
  return null;
}

/** Names one alert, whichever way it reached the phone. */
export function pushKey(push: PushData): string {
  switch (push.type) {
    case 'broadcast':
      return `broadcast:${push.id}`;
    case 'sos':
      return `sos:${push.sosId}:${push.event}`;
    case 'backup':
      return `backup:${push.callId}`;
  }
}

export type AlertSituation = {
  /** The app is on the screen. */
  inFront: boolean;
  /** The server has this phone's push token for this account. */
  pushAccepted: boolean;
  /** The push for it came while the app was in front and was not shown. */
  pushHeldBack: boolean;
};

/**
 * Whether the app's own polling shows an alert it found. In front it always
 * does (a push is held back there). In the background the push does when the
 * server can send one; the alert must then stay unmarked, so it is still found
 * when the app comes back and the push never arrived.
 */
export function pollingShows({ inFront, pushAccepted, pushHeldBack }: AlertSituation): boolean {
  return inFront || !pushAccepted || pushHeldBack;
}

/** A notification in the phone's notification bar. */
export type TrayItem = {
  id: string;
  title: string | null;
  data: unknown;
  /** When it was posted (phone clock). */
  at: number;
};

/**
 * Whether a push for `n` is in the notification bar, posted at `since` or
 * later. Android shows a background push itself and keeps only its text, so
 * one without our data is matched by its title.
 */
export function trayHasPush(items: TrayItem[], n: AppNotification, since: number): boolean {
  const wanted = parsePushData(n.data);
  return items.some((item) => {
    if (item.id === n.id || !(item.at >= since)) return false;
    const push = parsePushData(item.data);
    if (push) return wanted !== null && pushKey(push) === pushKey(wanted);
    return item.title === n.title;
  });
}

// ── Permission ───────────────────────────────────────────────────────────────

/** 'denied': can still be asked; 'blocked': only from the phone settings. */
export type NotificationPermission = 'granted' | 'denied' | 'blocked';

/**
 * The phone's answer as one state. `granted` is not used: Android can report
 * it as true while notifications are switched off in the settings.
 */
export function notificationPermissionFrom(answer: { status: string; canAskAgain?: boolean }): NotificationPermission {
  if (answer.status === 'granted') return 'granted';
  return answer.canAskAgain === false ? 'blocked' : 'denied';
}

/**
 * The screen must have been calm (app in front, nothing else asking) for this
 * long before the notification prompt: the first GPS start can still open a
 * system dialog, and of two prompts at once one is lost.
 */
export const NOTIFICATION_PROMPT_CALM_MS = 3_000;

export type PromptMoment = {
  permission: NotificationPermission;
  /** Already asked on this phone install. */
  asked: boolean;
  /** An SOS is on, or one saved on the phone is about to resume. */
  sosOn: boolean;
  /** Something else is asking, or the citizen is choosing an emergency. */
  promptsHeld: boolean;
  inFront: boolean;
};

/** 'ask' now, 'wait' for a calm moment, or 'never' (answered before, or nothing to ask). */
export function notificationPromptDecision(m: PromptMoment): 'ask' | 'wait' | 'never' {
  if (m.permission !== 'denied' || m.asked) return 'never';
  return m.inFront && !m.sosOn && !m.promptsHeld ? 'ask' : 'wait';
}

/** True when the saved value says the prompt was already shown on this install. */
export function wasNotificationAsked(raw: unknown): boolean {
  return Boolean(raw) && typeof raw === 'object' && (raw as { v?: unknown }).v === 1;
}
