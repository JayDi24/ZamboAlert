// What the rescuer sees of backup calls: labels, distances, which call's card
// shows and with which buttons, and the notices. No React Native imports, so it
// can be tested with plain `node --test`.
import type { AppNotification } from '../../services/notificationRules';
import type { BackupAction, BackupCall, BackupResponder } from './backupCalls';
import type { OwnBackupEvent, OwnBackupView } from './ownBackupCall';
import { distanceM, formatDistance, isValidLatLng, type LatLng } from './navigation';
import { formatFixAge, toMs } from './sosFix';

// ── The form ─────────────────────────────────────────────────────────────────

/** Same values and labels as the backend. */
export const BACKUP_REASONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'people', label: 'More people' },
  { value: 'medical', label: 'Medical help' },
  { value: 'equipment', label: 'Equipment' },
  { value: 'transport', label: 'Transport' },
];

export const PEOPLE_MIN = 1;
export const PEOPLE_MAX = 10;

export function clampPeople(n: number): number {
  return Math.min(PEOPLE_MAX, Math.max(PEOPLE_MIN, Math.round(n)));
}

export function reasonLabel(reason: string): string {
  if (reason === 'sos') return 'Rescuer SOS';
  return BACKUP_REASONS.find((r) => r.value === reason)?.label ?? 'Backup';
}

export const isRescuerSos = (call: Pick<BackupCall, 'kind'>): boolean => call.kind === 'sos';

export const NO_GPS_TEXT = 'No GPS yet: others will see your call but not where you are.';

// ── Texts ────────────────────────────────────────────────────────────────────

/**
 * "1 of 2 coming": everyone who answered, also those who have arrived. A
 * rescuer SOS has no head count: "2 coming", or "Nobody coming yet".
 */
export function comingText(call: Pick<BackupCall, 'responders' | 'peopleNeeded' | 'kind'>): string {
  const n = call.responders.length;
  if (call.kind === 'sos') return n === 0 ? 'Nobody coming yet' : `${n} coming`;
  return `${n} of ${call.peopleNeeded} coming`;
}

export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || 'Rescuer';
}

/** Coordinates of something that may have none. */
function spot(p: { lat: number | null; lng: number | null } | null | undefined): LatLng | null {
  return p && isValidLatLng(p) ? { lat: p.lat as number, lng: p.lng as number } : null;
}

/** How far the caller is from this rescuer: "650 m away". */
export function callerDistanceText(me: LatLng | null, call: BackupCall): string {
  const at = spot(call.caller);
  if (!at) return 'Location unknown';
  const from = spot(me);
  return from ? `${formatDistance(distanceM(from, at))} away` : 'Distance unknown';
}

/** Says that the caller's position is an old one; null while they are online. */
export function callerOfflineText(call: BackupCall, now: number): string | null {
  if (call.caller.online || !spot(call.caller)) return null;
  const age = formatFixAge(toMs(call.caller.locatedAt), now);
  return age ? `${firstName(call.caller.name)} is offline · position from ${age}` : null;
}

/** A responder as the caller sees them: "Arrived", "650 m away", or coming with no position. */
export function responderText(me: LatLng | null, responder: BackupResponder): string {
  if (responder.state === 'arrived') return 'Arrived';
  const at = spot(responder);
  const from = spot(me);
  if (at && from) return `${formatDistance(distanceM(from, at))} away`;
  return responder.online ? 'Coming' : 'Coming · no signal from them';
}

/** The state of the own call, as a heading. */
export function ownStateText(own: NonNullable<OwnBackupView['own']>): string {
  if (own.call) return 'SENT';
  if (own.problem === 'offline') return 'NOT SENT YET - no signal, trying again';
  if (own.problem === 'server') return 'NOT SENT YET - server problem, trying again';
  return 'NOT SENT YET - sending now';
}

/** How old the calls on the screen are while the server cannot be reached; null when it can. */
export function staleText(online: boolean, syncedAt: number | null, now: number): string | null {
  if (online) return null;
  const age = formatFixAge(syncedAt, now);
  return `No connection${age ? ` · last update ${age}` : ''}`;
}

// ── The button on the map ────────────────────────────────────────────────────

export type BackupButtonState = 'off' | 'unsent' | 'on';

/** The BACKUP button: off while the own call is a rescuer SOS (the SOS button shows that). */
export function backupButtonState(view: OwnBackupView): BackupButtonState {
  if (!view.own || view.own.kind === 'sos') return 'off';
  return view.own.call ? 'on' : 'unsent';
}

/** The SOS button: on only for an own rescuer SOS. */
export function sosButtonState(view: OwnBackupView): BackupButtonState {
  if (!view.own || view.own.kind !== 'sos') return 'off';
  return view.own.call ? 'on' : 'unsent';
}

export const BACKUP_BUTTON_TEXT: Record<BackupButtonState, string> = {
  off: 'BACKUP',
  unsent: 'BACKUP NOT SENT',
  on: 'BACKUP ON',
};

export const SOS_BUTTON_TEXT: Record<BackupButtonState, string> = {
  off: 'SOS',
  unsent: 'SOS NOT SENT',
  on: 'SOS ON',
};

/** Seconds of the countdown after SOS is pressed, during which Cancel stops it. */
export const RESCUER_SOS_COUNTDOWN_S = 3;

// ── The card ─────────────────────────────────────────────────────────────────

/** Rescuer SOS first, then newest first. */
export function newestFirst(calls: BackupCall[]): BackupCall[] {
  return [...calls].sort(
    (a, b) =>
      Number(isRescuerSos(b)) - Number(isRescuerSos(a)) || (toMs(b.createdAt) ?? 0) - (toMs(a.createdAt) ?? 0),
  );
}

/** The call this rescuer is going to (or has reached). */
export function goingCall(calls: BackupCall[]): BackupCall | null {
  return calls.find((c) => c.myState !== null) ?? null;
}

/**
 * The one call whose card shows, and the others for "+2 more". The call picked
 * on the map or in the list first, then the one this rescuer is going to, then
 * the newest. "Not now" takes a call out, unless it is picked or being answered.
 */
export function chooseCard(
  calls: BackupCall[],
  hidden: readonly string[],
  selectedId: string | null,
): { call: BackupCall; others: BackupCall[] } | null {
  const going = goingCall(calls);
  const shown = [
    ...(going ? [going] : []),
    ...newestFirst(calls.filter((c) => c !== going && !hidden.includes(c.id))),
  ];
  const call = calls.find((c) => c.id === selectedId) ?? shown[0];
  return call ? { call, others: shown.filter((c) => c !== call) } : null;
}

export interface JoinSituation {
  /** Has an assignment from the barangay, in any state. */
  assigned: boolean;
  /** Has an open call on the server. */
  ownOpen: boolean;
  /** The call this rescuer is going to. */
  goingId: string | null;
}

/** Why this rescuer cannot answer a call now, in the server's words and order; null when they can. */
export function joinBlock(call: BackupCall, s: JoinSituation): string | null {
  if (s.assigned) return 'You are assigned to a citizen. The barangay can reassign you.';
  if (s.ownOpen) return 'You have an open backup call. Close it before going to another one.';
  if (s.goingId !== null && s.goingId !== call.id) return 'You are already going to another backup call.';
  if (!isRescuerSos(call) && call.responders.length >= call.peopleNeeded) return 'Enough rescuers are already coming.';
  return null;
}

export type CardButton = 'join' | 'notNow' | 'route' | 'arrived' | 'leave';

export function cardButtons(call: BackupCall, s: JoinSituation): CardButton[] {
  const route: CardButton[] = spot(call.caller) ? ['route'] : [];
  if (call.myState === 'coming') return [...route, 'arrived', 'leave'];
  if (call.myState === 'arrived') return [...route, 'leave'];
  return joinBlock(call, s) ? ['notNow'] : ['join', 'notNow'];
}

export function cardButtonLabel(button: CardButton, call: BackupCall): string {
  switch (button) {
    case 'join':
      return "I'M COMING";
    case 'notNow':
      return 'Not now';
    case 'route':
      return 'Show route';
    case 'arrived':
      return "I've arrived";
    case 'leave':
      return call.myState === 'arrived' ? 'Leave' : "Can't go";
  }
}

export function cardTitle(call: BackupCall): string {
  const who = firstName(call.caller.name).toUpperCase();
  if (isRescuerSos(call)) {
    if (call.myState === 'coming') return `YOU ARE GOING TO HELP ${who}`;
    if (call.myState === 'arrived') return `YOU ARE HELPING ${who}`;
    return `RESCUER SOS · ${who} NEEDS HELP`;
  }
  if (call.myState === 'coming') return `YOU ARE GOING TO BACK UP ${who}`;
  if (call.myState === 'arrived') return `YOU ARE BACKING UP ${who}`;
  return 'BACKUP NEEDED';
}

// ── The map ──────────────────────────────────────────────────────────────────

export interface BackupPin {
  id: string;
  lat: number;
  lng: number;
  name: string;
  selected: boolean;
  label: string;
  /** A rescuer SOS: drawn red. */
  sos: boolean;
}

/** A pin for every call with a position, also those hidden with "Not now". */
export function backupPins(calls: BackupCall[], selectedId: string | null): BackupPin[] {
  return calls.flatMap((c) => {
    const at = spot(c.caller);
    if (!at) return [];
    const sos = isRescuerSos(c);
    return [{
      id: c.id,
      ...at,
      name: c.caller.name,
      selected: c.id === selectedId,
      label: sos
        ? `Rescuer SOS from ${c.caller.name}, ${comingText(c)}`
        : `Backup call from ${c.caller.name}, ${reasonLabel(c.reason)}, ${comingText(c)}`,
      sos,
    }];
  });
}

/** Where the route to the caller goes; it follows them. Null without a position. */
export function backupRouteTarget(call: BackupCall | null): (LatLng & { name: string; fixAt: number | null }) | null {
  const at = spot(call?.caller);
  return call && at ? { ...at, name: call.caller.name, fixAt: toMs(call.caller.locatedAt) } : null;
}

// ── Phone notifications ──────────────────────────────────────────────────────

/** The same id for both, so being sent replaces "Backup needed". */
export function backupNotificationId(callId: string): string {
  return `backup-${callId}`;
}

// The same texts as the backend's pushes.
export function newCallNotification(call: BackupCall): AppNotification {
  const sos = isRescuerSos(call);
  return {
    id: backupNotificationId(call.id),
    title: sos ? 'Rescuer SOS' : 'Backup needed',
    body: sos ? 'A rescuer is trapped or hurt and needs help now.' : `A rescuer needs help: ${reasonLabel(call.reason)}.`,
    channel: 'backup',
    data: { type: 'backup', callId: call.id },
  };
}

export function sentAsBackupNotification(callId: string): AppNotification {
  return {
    id: backupNotificationId(callId),
    title: 'You were sent as backup',
    body: 'Open ZamboAlert to see where to go.',
    channel: 'backup',
    data: { type: 'backup', callId },
  };
}

// ── Notices (toasts) ─────────────────────────────────────────────────────────

export interface BackupNotice {
  tone: 'success' | 'info' | 'error';
  title: string;
  description?: string;
}

/** What happened to the call this rescuer is going to. */
export type GoingEvent =
  | { kind: 'sentByOfficial'; name: string }
  | { kind: 'joined'; name: string }
  | { kind: 'removed'; name: string; assigned: boolean }
  | { kind: 'callClosed'; name: string };

export function goingNotice(event: GoingEvent): BackupNotice {
  const who = firstName(event.name);
  switch (event.kind) {
    case 'sentByOfficial':
      return { tone: 'info', title: 'You were sent as backup', description: `Go to ${event.name}.` };
    case 'joined':
      return { tone: 'success', title: `You are going to back up ${who}` };
    case 'removed':
      return {
        tone: 'info',
        title: `You are no longer going to back up ${who}`,
        description: event.assigned ? 'The barangay gave you an assignment.' : undefined,
      };
    case 'callClosed':
      return { tone: 'info', title: `${who}'s backup call is closed` };
  }
}

export function ownCallNotice(event: OwnBackupEvent): BackupNotice {
  if (event.about === 'sos') return ownSosNotice(event);
  switch (event.kind) {
    case 'sent':
      return { tone: 'success', title: 'Backup call sent', description: 'Other rescuers and the barangay can see it.' };
    case 'closed':
      return { tone: 'info', title: 'Your backup call was closed' };
    case 'adopted':
      return {
        tone: 'info',
        title: 'You already had an open backup call',
        description: 'It is shown now. The new one was not sent.',
      };
    case 'refused':
      return { tone: 'error', title: 'Backup call not sent', description: event.message };
    case 'expired':
      return {
        tone: 'error',
        title: 'Backup call not sent',
        description: 'There was no connection for 12 hours, so it was removed.',
      };
  }
}

function ownSosNotice(event: OwnBackupEvent): BackupNotice {
  switch (event.kind) {
    case 'sent':
      return { tone: 'success', title: 'SOS sent', description: 'Other rescuers and the barangay can see where you are.' };
    case 'closed':
      return { tone: 'info', title: 'Your SOS was closed' };
    case 'adopted':
      return { tone: 'info', title: 'Your SOS is already on', description: 'It is shown now.' };
    case 'refused':
      return { tone: 'error', title: 'SOS not sent', description: event.message };
    case 'expired':
      return {
        tone: 'error',
        title: 'SOS not sent',
        description: 'There was no connection for 12 hours, so it was removed.',
      };
  }
}

const ACTION_FAILED: Record<BackupAction, string> = {
  join: 'Could not answer the backup call',
  arrived: 'Could not send your arrival',
  leave: 'Could not take you off the backup call',
};

/** A tap the server refused, or that did not reach it. */
export function actionFailedNotice(action: BackupAction, message: string): BackupNotice {
  return { tone: 'error', title: ACTION_FAILED[action], description: message };
}
