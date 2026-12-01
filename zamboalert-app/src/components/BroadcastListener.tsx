import { useEffect, useRef } from 'react';
import { Alert } from 'react-native';
import { useAuth } from '../context/AuthContext';
import { Broadcast, broadcastTime, fetchBroadcastInbox } from '../services/broadcastInbox';

const POLL_MS = 30_000;
// On the first check after opening the app, only broadcasts from this recent
// window pop up; older ones are marked as seen silently.
const CATCH_UP_MS = 30 * 60 * 1000;

const TITLES: Record<Broadcast['priority'], string> = {
  emergency: 'EMERGENCY BROADCAST',
  advisory: 'Advisory',
  info: 'Information',
};

/**
 * Renders nothing. While a citizen or rescuer is signed in, polls the
 * broadcast inbox and shows an alert for each new broadcast.
 */
export default function BroadcastListener() {
  const { user, session } = useAuth();
  const token = session?.token ?? null;
  const role = user?.role;
  const seenRef = useRef<Set<number>>(new Set());
  const primedRef = useRef(false);

  useEffect(() => {
    const eligible = role === 'citizen' || role === 'rescuer';
    if (!eligible || !token || token.startsWith('offline-')) return;

    seenRef.current = new Set();
    primedRef.current = false;
    let cancelled = false;
    let inFlight = false;

    async function poll() {
      if (inFlight) return;
      inFlight = true;
      try {
        const items = await fetchBroadcastInbox(token as string);
        if (cancelled || !items) return;

        const isFirstCheck = !primedRef.current;
        primedRef.current = true;
        const now = Date.now();

        // Oldest first, so several new broadcasts read in order.
        const unseen = items
          .filter(b => !seenRef.current.has(b.id))
          .sort((a, b) => a.id - b.id);

        for (const b of unseen) {
          seenRef.current.add(b.id);
          if (isFirstCheck && now - broadcastTime(b.created_at) > CATCH_UP_MS) continue;
          Alert.alert(TITLES[b.priority] ?? 'Broadcast', b.message);
        }
      } finally {
        inFlight = false;
      }
    }

    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [role, token]);

  return null;
}
