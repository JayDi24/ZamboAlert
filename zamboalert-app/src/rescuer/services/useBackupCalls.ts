// Backup calls for the rescuer screens: one session per signed-in rescuer
// (backupSession.ts), its timers, and which call's card shows.
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Vibration } from 'react-native';
import { loadJson, saveJson } from '../../services/localStore';
import {
  dismissNotification,
  isInFront,
  onBackupPush,
  pollingShouldNotify,
  postNotification,
  shownByPush,
} from '../../services/notifications';
import { isOfflineToken } from '../../services/profilePaths';
import { createBackupApi, type BackupCall } from './backupCalls';
import { createBackupSession, EMPTY_BACKUP_STATE, type BackupState } from './backupSession';
import type { BackupNotice } from './backupRules';
import { storeKeyFor } from './logOutbox';
import type { BackupDraft } from './ownBackupCall';
import { uploadFixFrom, type RescuerCoords } from './rescuerLocation';
import { toMs } from './sosFix';

/** How often an unsent call, or the end of one, is tried again. */
const OWN_RETRY_MS = 15_000;

type Session = ReturnType<typeof createBackupSession>;

/**
 * The open backup calls (asked for every 5 s while signed in online) and this
 * rescuer's own call, kept on the phone until the server has it. Nothing of
 * one account is shown or sent for another. A 401 stops everything and calls
 * `onUnauthorized`.
 */
export function useBackupCalls(
  token: string | null | undefined,
  userId: string | null,
  coords: RescuerCoords | null,
  assigned: boolean,
  handlers: { onNotice: (notice: BackupNotice) => void; onUnauthorized: () => void },
) {
  const [state, setState] = useState<BackupState>(EMPTY_BACKUP_STATE);
  // The call picked on the map, in the list or from a notification.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const coordsRef = useRef(coords);
  coordsRef.current = coords;
  const assignedRef = useRef(assigned);
  assignedRef.current = assigned;
  const newestAtRef = useRef(0);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (!token || !userId) return;

    const ownKey = storeKeyFor('zamboalert_rescuer_backup_call', userId);
    const marksKey = storeKeyFor('zamboalert_rescuer_backup_marks', userId);
    const online = !isOfflineToken(token);
    const session = createBackupSession({
      api: online ? createBackupApi(token) : null,
      own: { load: () => loadJson<unknown>(ownKey), save: (value) => saveJson(ownKey, value) },
      alerts: {
        load: () => loadJson<unknown>(marksKey),
        save: (marks) => saveJson(marksKey, marks),
        shouldNotify: (callId) => pollingShouldNotify(userId, { type: 'backup', callId }),
        shownByPush,
        post: postNotification,
        dismiss: dismissNotification,
        // A rescuer SOS: three long buzzes.
        vibrate: (urgent) => Vibration.vibrate(urgent ? [0, 800, 300, 800, 300, 800] : 500),
        inFront: isInFront,
      },
      // A live fix only: the phone's cached position has no known age.
      getFix: () => {
        const fix = uploadFixFrom(coordsRef.current);
        return fix && { lat: fix.lat, lng: fix.lng, at: fix.receivedAt };
      },
      isAssigned: () => assignedRef.current,
      onState: setState,
      onNotice: (notice) => handlersRef.current.onNotice(notice),
      onUnauthorized: () => handlersRef.current.onUnauthorized(),
    });
    sessionRef.current = session;

    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pollLoop = async () => {
      await session.poll();
      if (active) timer = setTimeout(pollLoop, session.pollDelay());
    };
    void session.retry();
    const retryTimer = setInterval(() => void session.retry(), OWN_RETRY_MS);
    const appStateSub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return;
      session.cameToFront();
      void session.retry();
      void session.poll(true);
    });
    // Subscribed only while the calls are asked for: else the phone shows the pushes itself.
    let stopPushes: (() => void) | undefined;
    if (online) {
      void pollLoop();
      stopPushes = onBackupPush(() => void session.poll(true));
    }

    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      clearInterval(retryTimer);
      appStateSub.remove();
      stopPushes?.();
      session.stop();
      sessionRef.current = null;
      setState(EMPTY_BACKUP_STATE);
      setSelectedId(null);
      newestAtRef.current = 0;
    };
  }, [token, userId]);

  // A call that comes in is shown instead of the one picked before. The list
  // has rescuer SOS first, so the newest is looked for.
  const newest = state.calls.reduce<BackupCall | undefined>(
    (best, c) => (!best || (toMs(c.createdAt) ?? 0) > (toMs(best.createdAt) ?? 0) ? c : best),
    undefined,
  );
  const newestId = newest?.id ?? null;
  const newestAt = toMs(newest?.createdAt) ?? 0;
  useEffect(() => {
    if (newestAt <= newestAtRef.current) return;
    if (newestAtRef.current > 0) setSelectedId((id) => (id === newestId ? id : null));
    newestAtRef.current = newestAt;
  }, [newestId, newestAt]);

  const call = useCallback((draft: BackupDraft) => {
    void sessionRef.current?.call(draft);
  }, []);
  const sos = useCallback((sosId: string | null) => {
    void sessionRef.current?.sos(sosId);
  }, []);
  const cancelOwn = useCallback(() => sessionRef.current?.cancelOwn(), []);
  const join = useCallback(async (id: string) => (await sessionRef.current?.join(id)) ?? false, []);
  const arrived = useCallback((id: string) => {
    void sessionRef.current?.arrived(id);
  }, []);
  const leave = useCallback((id: string) => {
    void sessionRef.current?.leave(id);
  }, []);
  const notNow = useCallback((id: string) => {
    sessionRef.current?.notNow(id);
    setSelectedId(null);
  }, []);

  return { state, selectedId, select: setSelectedId, call, sos, cancelOwn, join, arrived, leave, notNow };
}
