import { useEffect, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { isOfflineToken } from '../services/profilePaths';
import { registerForPushes, startNotifications, unregisterFromPushes } from '../services/notifications';
import type { PushSession } from '../services/pushRegistration';

/**
 * Renders nothing. Starts the notification listeners, and keeps this phone
 * registered for the pushes of whoever is signed in: registered after sign-in
 * (and at each app start), removed on sign-out without holding it up.
 */
export default function NotificationSetup() {
  const { user, session } = useAuth();
  const userId = user?.id ?? null;
  const token = session?.token ?? null;
  const registeredRef = useRef<PushSession | null>(null);

  useEffect(() => startNotifications(), []);

  useEffect(() => {
    const previous = registeredRef.current;
    const next = userId && token && !isOfflineToken(token) ? { userId, sessionToken: token } : null;
    // Removed first: the next account must not get this one's alerts.
    if (previous && previous.userId !== userId) unregisterFromPushes(previous);
    if (next) registerForPushes(next);
    registeredRef.current = next;
  }, [userId, token]);

  return null;
}
