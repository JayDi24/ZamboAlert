// Pure helpers for the rescuer GPS map camera and own marker: when the camera
// follows the rescuer, the one-time zoom-in near the target, and turning the
// heading cone the short way round.
// No React Native or Expo imports, so `node --test` can load this file.
import { distanceM, isValidLatLng, type LatLng } from './navigation';

/** At most one follow camera move per this many ms. */
export const FOLLOW_MIN_INTERVAL_MS = 1000;
/** The dot must have moved this far since the last follow move (no jitter standing still). */
export const FOLLOW_MIN_MOVE_M = 3;
/** Follow camera move duration (0 when the OS asks for reduced motion). */
export const FOLLOW_EASE_MS = 700;
/** Follow resumes by itself after this long without a map gesture. */
export const FOLLOW_RESUME_MS = 10_000;
/** The route fit animation; follow waits this long (plus a little) before its first move. */
export const ROUTE_FIT_MS = 800;
/** Closer than this to the target: zoom in to at least APPROACH_MIN_ZOOM, once per approach. */
export const APPROACH_M = 150;
/** A new approach starts only after going this far away again. */
export const APPROACH_RESET_M = 250;
export const APPROACH_MIN_ZOOM = 17;
/** Heading changes smaller than this do not turn the cone. */
export const HEADING_MIN_CHANGE_DEG = 5;

/** The last follow camera move: when, and where it centred. */
export interface FollowMove {
  at: number;
  pos: LatLng;
}

export interface FollowInput {
  now: number;
  /** Where the rescuer dot is drawn now. */
  pos: LatLng | null | undefined;
  lastMove: FollowMove | null;
  /** No move before this time (e.g. while the route fit animates). */
  notBefore?: number;
  minIntervalMs?: number;
  minMoveM?: number;
}

/**
 * Whether a follow camera move should happen now.
 * move: go now. wait: check again in `ms` (throttled or held). skip: nothing
 * to do (no valid position, or the dot has not moved 3 m since the last move).
 */
export type FollowDecision = { kind: 'move' } | { kind: 'wait'; ms: number } | { kind: 'skip' };

export function followDecision({
  now,
  pos,
  lastMove,
  notBefore = 0,
  minIntervalMs = FOLLOW_MIN_INTERVAL_MS,
  minMoveM = FOLLOW_MIN_MOVE_M,
}: FollowInput): FollowDecision {
  if (!isValidLatLng(pos) || !Number.isFinite(now)) return { kind: 'skip' };
  if (lastMove && isValidLatLng(lastMove.pos) && distanceM(lastMove.pos, pos) < minMoveM) return { kind: 'skip' };
  if (Number.isFinite(notBefore) && now < notBefore) return { kind: 'wait', ms: notBefore - now };
  if (lastMove && Number.isFinite(lastMove.at)) {
    const since = now - lastMove.at;
    if (since >= 0 && since < minIntervalMs) return { kind: 'wait', ms: minIntervalMs - since };
  }
  return { kind: 'move' };
}

export interface ApproachZoom {
  /** Zoom to ease to, or null to keep the current zoom. */
  zoom: number | null;
  /** Whether this approach's zoom-in is used up. */
  applied: boolean;
}

/**
 * Near the target (under 150 m) the camera zooms in to at least 17, once per
 * approach, so a zoom the user picks afterwards is kept. Going over 250 m away
 * starts a new approach.
 */
export function approachZoom(
  distanceToTargetM: number | null | undefined,
  currentZoom: number | null | undefined,
  applied: boolean,
): ApproachZoom {
  if (typeof distanceToTargetM !== 'number' || !Number.isFinite(distanceToTargetM) || distanceToTargetM < 0) {
    return { zoom: null, applied };
  }
  if (distanceToTargetM > APPROACH_RESET_M) return { zoom: null, applied: false };
  if (distanceToTargetM >= APPROACH_M || applied) return { zoom: null, applied };
  const zoom = typeof currentZoom === 'number' && Number.isFinite(currentZoom) ? currentZoom : null;
  return { zoom: zoom !== null && zoom >= APPROACH_MIN_ZOOM ? null : APPROACH_MIN_ZOOM, applied: true };
}

/** Signed change from `from` to `to` the short way round, in (-180, 180]. */
export function shortestAngleDelta(from: number, to: number): number {
  const d = (((to - from) % 360) + 360) % 360;
  return d > 180 ? d - 360 : d;
}

/**
 * The angle the heading cone is drawn at. It is unwrapped (may leave 0-360) so
 * animating from the previous angle never spins the long way across 359 -> 0.
 * Null heading: null (plain dot). From null: the heading itself (0-360).
 * Changes under 5 degrees keep the previous angle.
 */
export function nextConeAngle(
  previous: number | null | undefined,
  heading: number | null | undefined,
  minChangeDeg: number = HEADING_MIN_CHANGE_DEG,
): number | null {
  if (typeof heading !== 'number' || !Number.isFinite(heading)) return null;
  const target = ((heading % 360) + 360) % 360;
  if (typeof previous !== 'number' || !Number.isFinite(previous)) return target;
  const delta = shortestAngleDelta(previous, target);
  return Math.abs(delta) < minChangeDeg ? previous : previous + delta;
}
