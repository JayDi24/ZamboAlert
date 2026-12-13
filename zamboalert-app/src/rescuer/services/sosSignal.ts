// Whether a phone SOS from the server can still be called live, and what to say
// when it cannot. No React Native imports, so it can be tested with `node --test`.

/** The phone sends a heartbeat every 60 s; three missed ones mean it is offline. */
export const SOS_SILENT_AFTER_MS = 3 * 60_000;

export interface SosSignal {
  live: boolean;
  text: string;
  /**
   * The rescuer is online but the phone is silent: the citizen may have
   * cancelled with no internet (the cancel waits on their phone) or lost
   * internet. Only the citizen's phone or a pod can tell which.
   */
  mayHaveCancelled: boolean;
}

export function sosSignal(
  lastSeenAt: string | null | undefined,
  rescuerOffline: boolean,
  now: number,
): SosSignal {
  const seen = Date.parse(lastSeenAt ?? '');
  const age = Number.isFinite(seen) ? Math.max(0, now - seen) : null;
  const minutes = age === null ? 0 : Math.floor(age / 60_000);
  const span = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`;

  if (rescuerOffline) {
    return {
      live: false,
      text: age === null ? 'you are offline · last signal unknown' : `you are offline · citizen last heard ${span} ago`,
      mayHaveCancelled: false,
    };
  }
  if (age !== null && age < SOS_SILENT_AFTER_MS) return { live: true, text: 'live beacon', mayHaveCancelled: false };
  return {
    live: false,
    text: age === null
      ? 'no recent signal · citizen offline or cancelled'
      : `no signal for ${span} · citizen offline or cancelled`,
    mayHaveCancelled: true,
  };
}

/**
 * The warning for a rescuer about to go to a silent SOS, or null while it is
 * heard (by the server, a pod or this phone) or this rescuer is offline.
 */
export function silentSosWarning(signal: SosSignal | null | undefined): string | null {
  if (!signal || signal.live || !signal.mayHaveCancelled) return null;
  const silence = signal.text.split(' · ')[0];
  return `${silence[0].toUpperCase()}${silence.slice(1)}. The citizen may have cancelled without internet, or lost connection.`;
}
