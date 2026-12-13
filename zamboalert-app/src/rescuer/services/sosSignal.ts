// Whether a phone SOS from the server can still be called live, and what to say
// when it cannot. No React Native imports, so it can be tested with `node --test`.

/** The phone sends a heartbeat every 60 s; three missed ones mean it is offline. */
export const SOS_SILENT_AFTER_MS = 3 * 60_000;

export interface SosSignal {
  live: boolean;
  text: string;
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
    };
  }
  if (age !== null && age < SOS_SILENT_AFTER_MS) return { live: true, text: 'live beacon' };
  return {
    live: false,
    text: age === null ? 'citizen offline · no recent signal' : `citizen offline · no signal for ${span}`,
  };
}
