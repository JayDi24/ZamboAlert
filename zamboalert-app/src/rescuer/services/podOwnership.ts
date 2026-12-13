// Which marker each pod becomes on the rescuer map, and where its SOS pins go,
// once a rescuer has registered the pod they carry (/api/rescuers/me/pod).
// No React Native imports, so it can be tested with plain `node --test`.
import type { PodOwner, PodTelemetry } from './telemetry';
import { liveVictims } from './podVictims';

/** A pod ID as the backend stores it: 8 uppercase hex characters. */
export const POD_ID_RE = /^[0-9A-F]{8}$/;

/**
 * The pod ID in `input` (trimmed, uppercased, spaces and dashes removed), or
 * null when it is not 8 hex characters.
 */
export function normalizePodId(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const id = input.trim().toUpperCase().replace(/[\s-]/g, '');
  return POD_ID_RE.test(id) ? id : null;
}

const CITIZEN_GATEWAY = 'CITIZEN-APP-GATEWAY';
const BLE_LOCAL = 'BLE-POD-LOCAL';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OwnershipContext {
  /** The pod this rescuer registered, or null. */
  myPodId: string | null;
  /** This phone's own position (the rescuer marker), or null with no fix. */
  ownPosition: LatLng | null;
}

/**
 * - own:   the rescuer's own pod; drawn as a badge on the rescuer's own marker
 * - owner: another rescuer's pod while that rescuer is online with a position;
 *          one combined marker at the rescuer's position
 * - plain: an ordinary pod marker at the pod's GPS fix
 */
export type PodMarkerKind = 'own' | 'owner' | 'plain';

type PodLike = Pick<PodTelemetry, 'nodeId' | 'gatewayId'> & { owner?: PodOwner | null };

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The owner, when online with a position (so they can be drawn), else null. */
export function ownerOnMap(owner: PodOwner | null | undefined): (PodOwner & LatLng) | null {
  if (!owner || owner.online !== true || !finite(owner.lat) || !finite(owner.lng)) return null;
  return owner as PodOwner & LatLng;
}

/**
 * Which marker a pod becomes. The own pod merges into the rescuer marker only
 * while this phone has a position; without one it shows as a plain pod, so
 * its position is not lost.
 */
export function podMarkerKind(pod: PodLike, ctx: OwnershipContext): PodMarkerKind {
  if (pod.gatewayId === CITIZEN_GATEWAY) return 'plain';
  if (ctx.myPodId && pod.nodeId === ctx.myPodId) return ctx.ownPosition ? 'own' : 'plain';
  return ownerOnMap(pod.owner) ? 'owner' : 'plain';
}

type AnchorPod = PodLike & Pick<PodTelemetry, 'fix' | 'sats' | 'lat' | 'lng'>;

/** True when the pod reports its own GPS position. */
export function podHasGpsFix(pod: Pick<PodTelemetry, 'fix' | 'sats' | 'lat' | 'lng'>): boolean {
  return Boolean(pod.fix) && pod.sats > 0 && finite(pod.lat) && finite(pod.lng);
}

export interface PodAnchor extends LatLng {
  /** false when the pin borrows a rescuer's position (marked approximate). */
  hasGpsFix: boolean;
}

/**
 * Where the SOS pins of a pod go:
 * - the pod's GPS fix when it has one;
 * - else this phone's position for the own pod, or for a pod this phone is
 *   connected to over Bluetooth (the SOS phone is within Bluetooth range of a
 *   pod that is within reach of the rescuer);
 * - else the owner's position for another online rescuer's pod (they carry it);
 * - else nowhere (null): a pod relayed over LoRa may be far away.
 */
export function podVictimAnchor(pod: AnchorPod, ctx: OwnershipContext): PodAnchor | null {
  if (podHasGpsFix(pod)) return { lat: pod.lat as number, lng: pod.lng as number, hasGpsFix: true };
  const kind = podMarkerKind(pod, ctx);
  if ((kind === 'own' || pod.gatewayId === BLE_LOCAL) && ctx.ownPosition) {
    return { lat: ctx.ownPosition.lat, lng: ctx.ownPosition.lng, hasGpsFix: false };
  }
  if (kind === 'owner') {
    const owner = ownerOnMap(pod.owner) as PodOwner & LatLng;
    return { lat: owner.lat, lng: owner.lng, hasGpsFix: false };
  }
  return null;
}

// ── Map page payload ────────────────────────────────────────────────────────

/** Owner fields sent to the map page. */
export interface MapPodOwner {
  name: string;
  status: string | null;
  online: boolean;
}

/** One pod marker on the map page (plain pod or combined owner marker). */
export interface MapPodEntry {
  nodeId: string;
  /** 'plain' at the pod's fix, or 'owner' at the owner's position. */
  kind: 'plain' | 'owner';
  lat: number;
  lng: number;
  loraRssi: number;
  hopCount: number;
  bleVictims: number;
  isAlert: boolean;
  /** SOS phones the pod names (0 when no SOS). */
  sosCallers: number;
  lastSeenSec: number | null;
  /** The registered rescuer, or null. */
  owner: MapPodOwner | null;
}

/** The own pod, drawn as a badge (and SOS ring) on the rescuer marker. */
export interface MapOwnPod {
  nodeId: string;
  isAlert: boolean;
  sosCallers: number;
}

type MapPod = AnchorPod &
  Pick<PodTelemetry, 'msgType' | 'bleVictims' | 'loraRssi' | 'hopCount' | 'receivedAt' | 'victims'>;

function sosCallerCount(pod: MapPod, isAlert: boolean, now: number): number {
  if (!isAlert) return 0;
  const named = liveVictims(pod.victims, now).length;
  return Math.max(named, pod.bleVictims > 0 ? pod.bleVictims : 0, 1);
}

/**
 * What the map page draws for `pods`: own pod (badge on the rescuer marker),
 * combined owner markers, and plain pod markers (only pods with a fix).
 */
export function mapPodPayload(
  pods: MapPod[],
  ctx: OwnershipContext,
  now: number = Date.now(),
): { pods: MapPodEntry[]; ownPod: MapOwnPod | null } {
  const entries: MapPodEntry[] = [];
  let ownPod: MapOwnPod | null = null;
  for (const p of pods) {
    if (p.gatewayId === CITIZEN_GATEWAY) continue;
    const isAlert = p.msgType === 1 || p.bleVictims > 0;
    const sosCallers = sosCallerCount(p, isAlert, now);
    const kind = podMarkerKind(p, ctx);
    if (kind === 'own') {
      // Two reports of one pod cannot both arrive here (merged by nodeId).
      ownPod = { nodeId: p.nodeId, isAlert, sosCallers };
      continue;
    }
    let lat: number;
    let lng: number;
    if (kind === 'owner') {
      const owner = ownerOnMap(p.owner) as PodOwner & LatLng;
      lat = owner.lat;
      lng = owner.lng;
    } else {
      if (!p.fix || !finite(p.lat) || !finite(p.lng)) continue;
      lat = p.lat;
      lng = p.lng;
    }
    const receivedMs = Date.parse(p.receivedAt);
    entries.push({
      nodeId: p.nodeId,
      kind,
      lat,
      lng,
      loraRssi: p.loraRssi,
      hopCount: p.hopCount,
      bleVictims: p.bleVictims,
      isAlert,
      sosCallers,
      lastSeenSec: Number.isFinite(receivedMs) ? Math.max(0, Math.round((now - receivedMs) / 1000)) : null,
      owner: p.owner
        ? { name: p.owner.name || 'Rescuer', status: p.owner.status ?? null, online: kind === 'owner' }
        : null,
    });
  }
  return { pods: entries, ownPod };
}

// ── Pods tab ────────────────────────────────────────────────────────────────

/** Real pods only: the backend also lists each phone SOS as a virtual pod. */
export function hardwarePods<T extends { gatewayId?: string }>(pods: T[]): T[] {
  return pods.filter((p) => p.gatewayId !== CITIZEN_GATEWAY);
}

/** How the rescuer's own pod is heard right now. */
export type MyPodLink = 'gateway' | 'bluetooth' | 'none';

/**
 * - gateway:   in the latest gateway telemetry (while the server answers)
 * - bluetooth: reported over Bluetooth (the connected pod, or relayed by it)
 * - none:      not seen
 */
export function myPodLink(
  podId: string | null,
  gatewayPods: Array<Pick<PodTelemetry, 'nodeId'>>,
  gatewayOnline: boolean,
  blePods: Array<Pick<PodTelemetry, 'nodeId'>>,
): MyPodLink {
  if (!podId) return 'none';
  if (gatewayOnline && gatewayPods.some((p) => p.nodeId === podId)) return 'gateway';
  if (blePods.some((p) => p.nodeId === podId)) return 'bluetooth';
  return 'none';
}

/**
 * The full ID of the pod this phone is connected to over Bluetooth: the
 * newest report the pod sent about itself. Null when not connected.
 */
export function connectedPodId(
  blePods: Array<Pick<PodTelemetry, 'nodeId' | 'gatewayId' | 'receivedAt'>>,
  connected: boolean,
): string | null {
  if (!connected) return null;
  let best: { id: string; at: number } | null = null;
  for (const p of blePods) {
    if (p.gatewayId !== BLE_LOCAL || !POD_ID_RE.test(p.nodeId)) continue;
    const at = Date.parse(p.receivedAt);
    const t = Number.isFinite(at) ? at : 0;
    if (!best || t > best.at) best = { id: p.nodeId, at: t };
  }
  return best ? best.id : null;
}

/**
 * Merges gateway telemetry with Bluetooth reports by nodeId; the newer report
 * per pod wins, but a Bluetooth report keeps the owner the server named.
 */
export function mergePodReports(gateway: PodTelemetry[], ble: PodTelemetry[]): PodTelemetry[] {
  const byNode = new Map<string, PodTelemetry>();
  for (const report of gateway) byNode.set(report.nodeId, report);
  for (const bleReport of ble) {
    const existing = byNode.get(bleReport.nodeId);
    if (!existing) {
      byNode.set(bleReport.nodeId, bleReport);
    } else if (new Date(bleReport.receivedAt).getTime() >= new Date(existing.receivedAt).getTime()) {
      byNode.set(bleReport.nodeId, existing.owner ? { ...bleReport, owner: existing.owner } : bleReport);
    }
  }
  return Array.from(byNode.values());
}
