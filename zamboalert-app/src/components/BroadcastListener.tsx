import { useEffect } from 'react';
import { Alert, AppState } from 'react-native';
import { useAuth } from '../context/AuthContext';
import { createBroadcastAlerts } from '../services/broadcastAlerts';
import { fetchBroadcastInbox } from '../services/broadcastInbox';
import { loadJson, saveJson } from '../services/localStore';
import { broadcastTitle } from '../services/notificationRules';
import {
  isInFront,
  onPush,
  postNotification,
  pushAcceptedFor,
  wasPushHeldBack,
} from '../services/notifications';
import { storeKeyFor } from '../rescuer/services/logOutbox';

const POLL_MS = 30_000;

/**
 * Renders nothing. While a citizen or rescuer is signed in, polls the
 * broadcast inbox and shows each new broadcast as a popup and a notification
 * (the rules are in broadcastAlerts).
 */
export default function BroadcastListener() {
  const { user, session } = useAuth();
  const token = session?.token ?? null;
  const role = user?.role;
  const userId = user?.id ?? null;

  useEffect(() => {
    const eligible = role === 'citizen' || role === 'rescuer';
    if (!eligible || !userId || !token || token.startsWith('offline-')) return;

    const notifiedKey = storeKeyFor('zamboalert_notified_broadcasts', userId);
    const alerts = createBroadcastAlerts({
      load: () => loadJson<unknown>(notifiedKey),
      save: (keys) => saveJson(notifiedKey, keys),
      popup: (b) => Alert.alert(broadcastTitle(b), b.message),
      post: postNotification,
      inFront: isInFront,
      pushAccepted: () => pushAcceptedFor(userId),
      pushHeldBack: wasPushHeldBack,
    });
    let cancelled = false;
    let inFlight = false;
    // Asked for during a check: that check may have missed what was asked about.
    let again = false;

    async function poll() {
      if (inFlight) return;
      inFlight = true;
      try {
        do {
          again = false;
          const check = alerts.startCheck();
          const items = await fetchBroadcastInbox(token as string);
          if (cancelled) return;
          if (items) await alerts.handle(items, check);
        } while (again && !cancelled);
      } finally {
        inFlight = false;
      }
    }

    function checkNow() {
      again = inFlight;
      void poll();
    }

    poll();
    const timer = setInterval(poll, POLL_MS);
    const stopPushes = onPush('broadcast', checkNow);
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      alerts.cameToFront();
      checkNow();
    });
    return () => {
      cancelled = true;
      alerts.stop();
      clearInterval(timer);
      stopPushes();
      appStateSub.remove();
    };
  }, [role, userId, token]);

  return null;
}
