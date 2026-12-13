// Which SOS phones each pod has heard, so the rescuer app can tell an SOS was
// turned off when its phone has no internet: the pod that heard the beacon
// still reports, but no longer hears it. Works offline (pod over Bluetooth or
// LoRa). No React Native imports, so it can be tested with plain `node --test`.
import { beaconName, sameSosCitizen } from '../../services/sosBeacon';
import { liveVictims, POD_VICTIM_TTL_MS } from './podVictims';
import type { PodTelemetry } from './telemetry';

/** Heard by a pod at `at` (ms). */
export interface PodHearing {
  podId: string;
  name: string;
  type: string | null;
  at: number;
}

type HearingPod = Pick<PodTelemetry, 'nodeId' | 'bleVictims' | 'nearestVictimId' | 'disasterType' | 'receivedAt' | 'victims'>;

/** The pod scans every ~5 s; this long without the name means the beacon is gone. */
export const POD_STOPPED_HEARING_MS = POD_VICTIM_TTL_MS;
/** A pod report older than this says nothing about now. */
export const POD_REPORT_FRESH_MS = 2 * 60_000;
const HEARING_KEEP_MS = 60 * 60_000;

/** The phones a pod's report names as in range now. */
function namesHeard(pod: HearingPod, now: number): Array<{ name: string; type: string | null; at: number }> {
  if (Array.isArray(pod.victims)) {
    return liveVictims(pod.victims, now).map((v) => ({ name: v.name, type: v.disasterType, at: Date.parse(v.lastSeenAt) }));
  }
  // Older pod firmware: only the nearest phone.
  if (pod.bleVictims > 0 && pod.nearestVictimId) {
    return [{ name: pod.nearestVictimId, type: pod.disasterType ?? null, at: Date.parse(pod.receivedAt) }];
  }
  return [];
}

/** The log after the latest pod reports. */
export function recordPodHearing(log: PodHearing[], pods: HearingPod[], now: number): PodHearing[] {
  const byKey = new Map<string, PodHearing>();
  for (const h of log) {
    if (now - h.at <= HEARING_KEEP_MS) byKey.set(`${h.podId}|${beaconName(h.name).toLowerCase()}`, h);
  }
  for (const pod of pods) {
    for (const n of namesHeard(pod, now)) {
      if (!n.name || !Number.isFinite(n.at)) continue;
      const key = `${pod.nodeId}|${beaconName(n.name).toLowerCase()}`;
      const prev = byKey.get(key);
      if (!prev || n.at >= prev.at) byKey.set(key, { podId: pod.nodeId, name: n.name, type: n.type, at: n.at });
    }
  }
  return Array.from(byKey.values());
}

/**
 * True when a pod that heard this citizen still reports but has not heard them
 * for POD_STOPPED_HEARING_MS, and no pod hears them now. A pod that went quiet
 * proves nothing, so then this is false.
 */
export function podStoppedHearing(
  sos: { name: string | null | undefined; disasterType: string | null | undefined },
  log: PodHearing[],
  pods: HearingPod[],
  now: number,
): boolean {
  const same = (name: string, type: string | null) => sameSosCitizen(sos.name, sos.disasterType, name, type);
  const fresh = pods.filter((p) => now - Date.parse(p.receivedAt) <= POD_REPORT_FRESH_MS);
  if (fresh.some((p) => namesHeard(p, now).some((n) => same(n.name, n.type)))) return false;
  return log.some((h) => {
    if (!same(h.name, h.type)) return false;
    const report = fresh.find((p) => p.nodeId === h.podId);
    return !!report && Date.parse(report.receivedAt) - h.at >= POD_STOPPED_HEARING_MS;
  });
}
