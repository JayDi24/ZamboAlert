// The phone's notification bar: shows and removes notifications, the permission,
// this phone's push token, and what an arriving or tapped push means for the
// app. The only file that uses expo-notifications. On web, and in an APK built
// before notifications were added, every function does nothing.
import { AppState, Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { API_BASE_URL } from '../config';
import { loadJson, removeJson, saveJson } from './localStore';
import {
  NOTIFICATION_CHANNELS,
  notificationPermissionFrom,
  parsePushData,
  pollingShows,
  pushKey,
  trayHasPush,
  type AppNotification,
  type NotificationPermission,
  type PushData,
  type PushType,
  type TrayItem,
} from './notificationRules';
import { createPushRegistration, PUSH_REGISTRATION_KEY, type PushSession } from './pushRegistration';

type NotificationsModule = typeof import('expo-notifications');

function loadModule(): NotificationsModule | null {
  if (Platform.OS === 'web') return null;
  // Checked first: importing the package without its native part throws.
  if (!requireOptionalNativeModule('ExpoNotificationsHandlerModule')) return null;
  try {
    return require('expo-notifications') as NotificationsModule;
  } catch (error) {
    console.warn('[notifications] not available in this build', error);
    return null;
  }
}

const Notifications = loadModule();

// ── Channels ─────────────────────────────────────────────────────────────────

let channelsReady: Promise<void> | null = null;

/** Creates the Android channels once per app run. Throws if the phone refused. */
function ensureChannels(N: NotificationsModule): Promise<void> {
  if (Platform.OS !== 'android') return Promise.resolve();
  if (!channelsReady) {
    channelsReady = (async () => {
      for (const channel of NOTIFICATION_CHANNELS) {
        await N.setNotificationChannelAsync(channel.id, {
          name: channel.name,
          importance: channel.importance === 'max' ? N.AndroidImportance.MAX : N.AndroidImportance.HIGH,
          enableVibrate: true,
          lockscreenVisibility: N.AndroidNotificationVisibility.PUBLIC,
        });
      }
    })();
    channelsReady.catch(() => {
      channelsReady = null;
    });
  }
  return channelsReady;
}

// ── Showing ──────────────────────────────────────────────────────────────────

/**
 * Shows a notification and says whether it was shown: false without the
 * permission, or when the phone refused it. Never throws.
 */
export async function postNotification(n: AppNotification): Promise<boolean> {
  if (!Notifications) return false;
  try {
    if ((await checkNotificationPermission()) !== 'granted') return false;
    await ensureChannels(Notifications);
    await Notifications.scheduleNotificationAsync({
      identifier: n.id,
      content: {
        title: n.title,
        body: n.body,
        data: n.data ?? {},
        sound: 'default',
        priority: Notifications.AndroidNotificationPriority.MAX,
      },
      trigger: { channelId: n.channel },
    });
    const push = parsePushData(n.data);
    if (push) heldBack.delete(pushKey(push));
    return true;
  } catch (error) {
    console.warn('[notifications] could not show a notification', error);
    return false;
  }
}

/** Shows a notification now. The same id replaces the earlier one. Never throws. */
export async function showNotification(n: AppNotification): Promise<void> {
  await postNotification(n);
}

/** Takes a notification shown by this app out of the notification bar. Never throws. */
export async function dismissNotification(id: string): Promise<void> {
  if (!Notifications) return;
  try {
    await Notifications.dismissNotificationAsync(id);
  } catch (error) {
    console.warn('[notifications] could not remove a notification', error);
  }
}

// ── Permission ───────────────────────────────────────────────────────────────

/** Whether notifications may be shown; 'unavailable' on web and in an older APK. Never throws. */
export async function checkNotificationPermission(): Promise<NotificationPermission | 'unavailable'> {
  if (!Notifications) return 'unavailable';
  try {
    return notificationPermissionFrom(await Notifications.getPermissionsAsync());
  } catch {
    return 'unavailable';
  }
}

/**
 * Shows the system prompt (Android 13+; older versions answer at once).
 * Use requestNotificationPermission in devicePermissions, which also tells the
 * screens that show the state.
 */
export async function askNotificationPermission(): Promise<NotificationPermission | 'unavailable'> {
  if (!Notifications) return 'unavailable';
  return notificationPermissionFrom(await Notifications.requestPermissionsAsync());
}

// ── Pushes ───────────────────────────────────────────────────────────────────

// Pushes that came while the app was in front and were not shown: the app's
// polling shows them, even if its answer arrives just after the app left the
// screen. Key -> when (phone clock).
const heldBack = new Map<string, number>();
const HELD_BACK_MS = 60_000;

// Pushes the user tapped: those are no longer in the notification bar. Only
// for the check right after the app opened, so a push tapped long after the
// app told the same thing cannot hide a newer alert.
const tappedAt = new Map<string, number>();
const TAPPED_MS = 60_000;

/** The push named `key` (see pushKey) came while the app was in front and was not shown. */
export function wasPushHeldBack(key: string): boolean {
  const at = heldBack.get(key);
  return at !== undefined && Date.now() - at < HELD_BACK_MS;
}

/**
 * Whether the app's own polling must show an alert of `userId` it found now.
 * False: the app is in the background and the push shows it; leave it unmarked.
 */
export async function pollingShouldNotify(userId: string, push: PushData): Promise<boolean> {
  const pushAccepted = await pushAcceptedFor(userId);
  return pollingShows({ inFront: isInFront(), pushAccepted, pushHeldBack: wasPushHeldBack(pushKey(push)) });
}

/** Whether a push for `n` was shown at `since` or later: still in the notification bar, or tapped. */
export async function shownByPush(n: AppNotification, since: number): Promise<boolean> {
  if (!Notifications) return false;
  const push = parsePushData(n.data);
  const tapped = push ? tappedAt.get(pushKey(push)) : undefined;
  if (tapped !== undefined && tapped >= since && Date.now() - tapped < TAPPED_MS) return true;
  try {
    const items: TrayItem[] = (await Notifications.getPresentedNotificationsAsync()).map((item) => ({
      id: item.request.identifier,
      title: item.request.content.title,
      data: item.request.content.data,
      at: item.date,
    }));
    return trayHasPush(items, n, since);
  } catch {
    return false;
  }
}

export function isInFront(): boolean {
  return AppState.currentState === 'active';
}

type PushListener = { type: PushType; listener: (push: PushData, opened: boolean) => void };
const pushListeners = new Set<PushListener>();

/** Calls `listener` when a push of this type arrives in front or is tapped: time to check the server. */
export function onPush(type: PushType, listener: (push: PushData, opened: boolean) => void): () => void {
  const entry: PushListener = { type, listener };
  pushListeners.add(entry);
  return () => {
    pushListeners.delete(entry);
  };
}

export type BackupPushEvent = {
  callId: string;
  /** True when the user tapped it; false when it arrived while the app was in front. */
  opened: boolean;
};

/**
 * Calls `listener` when a backup push arrives in front or is tapped, so the
 * backup calls are checked at once. While nobody listens, the phone shows
 * backup pushes itself, also in front.
 */
export function onBackupPush(listener: (event: BackupPushEvent) => void): () => void {
  return onPush('backup', (push, opened) => {
    if (push.type === 'backup') listener({ callId: push.callId, opened });
  });
}

function notifyPushListeners(push: PushData, opened: boolean) {
  for (const entry of Array.from(pushListeners)) {
    if (entry.type !== push.type) continue;
    try {
      entry.listener(push, opened);
    } catch (error) {
      console.warn('[notifications] push listener failed', error);
    }
  }
}

// ── Taps ─────────────────────────────────────────────────────────────────────

// A tap can open the app from closed: it waits here until the screen that
// handles it is mounted (login restored, setup done), for at most this long.
const PENDING_TAP_MS = 5 * 60_000;
let pendingTap: { push: PushData; at: number } | null = null;
const tapListeners = new Map<PushType, (push: PushData) => void>();

/**
 * Calls `listener` when the user taps a notification of this type, also for a
 * tap that opened the app before this was called. One listener per type.
 */
export function onNotificationTap(type: PushType, listener: (push: PushData) => void): () => void {
  tapListeners.set(type, listener);
  const waiting = pendingTap;
  if (waiting && waiting.push.type === type) {
    pendingTap = null;
    if (Date.now() - waiting.at < PENDING_TAP_MS) listener(waiting.push);
  }
  return () => {
    if (tapListeners.get(type) === listener) tapListeners.delete(type);
  };
}

type NotificationResponse = import('expo-notifications').NotificationResponse;
type NotificationRequest = import('expo-notifications').NotificationRequest;

/** It came as a push, not from showNotification. */
function isPush(request: NotificationRequest): boolean {
  return (request.trigger as { type?: string } | null)?.type === 'push';
}

let lastResponse = '';

function handleResponse(N: NotificationsModule, response: NotificationResponse) {
  // The tap that opened the app comes both from the listener and from
  // getLastNotificationResponse.
  const { request, date } = response.notification;
  const id = `${request.identifier}@${date}`;
  if (id === lastResponse) return;
  lastResponse = id;
  try {
    N.clearLastNotificationResponse();
  } catch {
    // It only keeps a reload of the app from opening the same tap again.
  }
  const push = parsePushData(request.content.data);
  if (!push) return;
  if (isPush(request)) tappedAt.set(pushKey(push), Date.now());
  notifyPushListeners(push, true);
  const open = tapListeners.get(push.type);
  if (open) open(push);
  else pendingTap = { push, at: Date.now() };
}

// ── Push token ───────────────────────────────────────────────────────────────

// The phone's own (Firebase) token behind the last Expo token. Fetching it also
// reports it as "changed".
let deviceToken: unknown = null;

const registration = createPushRegistration({
  getToken: async () => {
    if (!Notifications) throw new Error('no notifications in this build');
    // Pushes name a channel: it must exist before the first one can come.
    await ensureChannels(Notifications);
    const device = await Notifications.getDevicePushTokenAsync();
    deviceToken = device.data;
    return (await Notifications.getExpoPushTokenAsync({ devicePushToken: device })).data;
  },
  load: () => loadJson<unknown>(PUSH_REGISTRATION_KEY),
  save: (record) => saveJson(PUSH_REGISTRATION_KEY, record),
  clear: () => removeJson(PUSH_REGISTRATION_KEY),
  baseUrl: API_BASE_URL,
  platform: Platform.OS,
  fetchFn: (url, init) => fetch(url, init),
});

/** Registers this phone for the pushes of a signed-in account (a session the server issued). */
export function registerForPushes(session: PushSession): void {
  if (Notifications) void registration.signedIn(session);
}

/**
 * Signed out: the account's pushes stop coming to this phone, and what it still
 * shows is removed for the next person. Runs in the background.
 */
export function unregisterFromPushes(session: PushSession): void {
  if (!Notifications) return;
  void registration.signedOut(session);
  heldBack.clear();
  tappedAt.clear();
  pendingTap = null;
  Notifications.dismissAllNotificationsAsync().catch(() => {});
}

/** Whether the server sends this account's pushes to this phone. Never throws. */
export function pushAcceptedFor(userId: string): Promise<boolean> {
  return registration.acceptedFor(userId);
}

// ── Start ────────────────────────────────────────────────────────────────────

/**
 * Starts listening for pushes, taps and a changed token, and creates the
 * channels. Returns the function that stops it.
 */
export function startNotifications(): () => void {
  const N = Notifications;
  if (!N) return () => {};

  // Asked only while the app is in front; in the background Android shows a
  // push itself.
  N.setNotificationHandler({
    handleNotification: async ({ request }) => {
      let show = true;
      if (isPush(request)) {
        const push = parsePushData(request.content.data);
        // The app's own check shows it. One that nothing here checks is shown as it is.
        if (push && Array.from(pushListeners).some((entry) => entry.type === push.type)) {
          show = false;
          heldBack.set(pushKey(push), Date.now());
          notifyPushListeners(push, false);
        }
      }
      return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
    },
  });

  ensureChannels(N).catch((error) => console.warn('[notifications] could not create the channels', error));

  const subscriptions: Array<{ remove(): void }> = [];
  try {
    subscriptions.push(N.addNotificationResponseReceivedListener((response) => handleResponse(N, response)));
    const opened = N.getLastNotificationResponse();
    if (opened) handleResponse(N, opened);
    subscriptions.push(N.addPushTokenListener((token) => {
      if (token.data === deviceToken) return;
      void registration.tokenChanged();
    }));
  } catch (error) {
    console.warn('[notifications] could not listen for notifications', error);
  }
  // With no internet (or no Firebase) at the last try: once per return to the app.
  subscriptions.push(AppState.addEventListener('change', (state) => {
    if (state === 'active') void registration.retry();
  }));
  return () => {
    for (const subscription of subscriptions) subscription.remove();
  };
}
