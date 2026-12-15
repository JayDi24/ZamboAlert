// When a citizen's online SOS sends its position again because they moved, so a
// moving citizen's pin follows them instead of updating once a minute.
// No React Native imports, so it can be tested with `node --test`.

import { beaconDistanceM } from './sosBeacon';

/** Moving this far from the last position the server has calls for an update. */
export const SOS_MOVE_UPDATE_M = 10;
/** Position updates for movement go out at most this often. */
export const SOS_MOVE_UPDATE_MIN_MS = 10_000;

type Point = { lat: number; lng: number };

/**
 * True when the server should get `current` now: the citizen is 10 m or more
 * from `lastSent` (the position in the last send that reached the server) and
 * that send is at least 10 s old. False with either position missing (an SOS
 * sent without a location is updated by the heartbeat's own rule).
 */
export function shouldSendMovedSos(
  lastSent: Point | null,
  current: Point | null,
  lastSentAt: number,
  now: number,
): boolean {
  if (!lastSent || !current) return false;
  if (now - lastSentAt < SOS_MOVE_UPDATE_MIN_MS) return false;
  return beaconDistanceM(lastSent, current) >= SOS_MOVE_UPDATE_M;
}
