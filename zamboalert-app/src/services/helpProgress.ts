// Pure helpers for the citizen's "Help is on the way" card: the rescuer's live
// position from the server and how far along the rescuer is (4 stages).
// No React Native or Expo imports, so `node --test` can load this file.
import { distanceM } from '../rescuer/services/navigation';

/** The assigned rescuer's last reported position (GET /api/sos/:id/status). */
export type RescuerPosition = {
  lat: number;
  lng: number;
  /** Horizontal accuracy radius in metres, when the rescuer's phone reported one. */
  accuracy: number | null;
  /** ISO time the server got the fix. */
  updatedAt: string;
};

export type HelpStage = 'on_the_way' | 'closer' | 'nearby' | 'here';

export const HELP_STAGES: readonly HelpStage[] = ['on_the_way', 'closer', 'nearby', 'here'];

/** Within this distance the rescuer counts as here. */
export const HERE_M = 30;
/** Within this distance the rescuer counts as nearby. */
export const NEARBY_M = 200;
/** Within this distance the rescuer counts as getting closer. */
export const CLOSER_M = 1000;

export const HELP_STAGE_COPY: Record<HelpStage, { step: string; sentence: string }> = {
  on_the_way: { step: 'On the way', sentence: 'The rescuer has not arrived yet.' },
  closer: { step: 'Getting closer', sentence: 'The rescuer is getting closer.' },
  nearby: { step: 'Nearby', sentence: 'The rescuer is nearby.' },
  here: { step: 'Here', sentence: 'The rescuer is here.' },
};

function isLat(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= -90 && v <= 90;
}

function isLng(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= -180 && v <= 180;
}

/** The server's `rescuer` field, or null when absent or malformed. */
export function parseRescuerPosition(raw: unknown): RescuerPosition | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { lat, lng, accuracy, updatedAt } = raw as {
    lat?: unknown; lng?: unknown; accuracy?: unknown; updatedAt?: unknown;
  };
  if (!isLat(lat) || !isLng(lng)) return null;
  let acc: number | null;
  if (accuracy === null || accuracy === undefined) {
    acc = null;
  } else if (typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0) {
    acc = accuracy;
  } else {
    return null;
  }
  if (typeof updatedAt !== 'string' || !updatedAt) return null;
  return { lat, lng, accuracy: acc, updatedAt };
}

type Point = { lat: number; lng: number } | null | undefined;

function validPoint(p: Point): p is { lat: number; lng: number } {
  return !!p && isLat(p.lat) && isLng(p.lng);
}

/**
 * Where the rescuer is on the way to the citizen. `stage` is null when no
 * rescuer is assigned (any status other than assigned/accepted/arrived).
 */
export function helpStage(
  status: string | null | undefined,
  citizen: Point,
  rescuer: Point,
): { stage: HelpStage | null; distanceM: number | null } {
  if (status !== 'assigned' && status !== 'accepted' && status !== 'arrived') {
    return { stage: null, distanceM: null };
  }
  const d = validPoint(citizen) && validPoint(rescuer) ? distanceM(citizen, rescuer) : null;
  if (status === 'arrived') return { stage: 'here', distanceM: d };
  if (d === null) return { stage: 'on_the_way', distanceM: null };
  if (d <= HERE_M) return { stage: 'here', distanceM: d };
  if (d <= NEARBY_M) return { stage: 'nearby', distanceM: d };
  if (d <= CLOSER_M) return { stage: 'closer', distanceM: d };
  return { stage: 'on_the_way', distanceM: d };
}

/** "just now", "12s ago", "3 min ago", "2 h ago". */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ago`;
}

/**
 * The stage sentence, with the distance when known:
 * "The rescuer is nearby · 150 m away" or "The rescuer is nearby."
 */
export function stageSummary(stage: HelpStage, distance: string | null): string {
  const sentence = HELP_STAGE_COPY[stage].sentence;
  if (!distance) return sentence;
  return `${sentence.replace(/\.$/, '')} · ${distance} away`;
}
