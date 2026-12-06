import { useEffect, useRef, useState } from 'react';
import { PermissionsAndroid, Platform } from 'react-native';
import type { PodTelemetry } from './telemetry';
import {
  POD_GATT_CHAR_UUID,
  POD_GATT_SERVICE_UUID,
  SOS_SERVICE_UUID,
  decodeBase64Bytes,
  decodeBleTelemetryFrame,
} from './bleFrameDecoder';
import { parseSosBeaconPayload } from '../../services/sosBeacon';
import { addRssiSample, rssiTrend, smoothRssi, type RssiSample, type SignalTrend } from './signalTrend';

export type BleOfflineStatus =
  | 'unavailable'
  | 'denied'
  | 'off'
  | 'scanning'
  | 'connected';

export interface DirectBleVictim {
  id: string;
  /** Averaged signal strength (dBm) of the last ~2 s; steadier than one reading. */
  rssi: number;
  /** Closer / farther / steady over the last few seconds; null while unsure. */
  trend: SignalTrend | null;
  lastSeenAt: number;
  name: string | null;
  /** SOS button the citizen pressed, from the beacon payload; null if unknown. */
  disasterType: string | null;
}

const VICTIM_STALE_MS = 15_000;
const POD_STALE_MS = 5 * 60_000;
/** A fast scan hears a beacon ~10 times a second; redraw at most this often. */
const VICTIM_PUBLISH_MS = 500;
/** Android ScanSettings.SCAN_MODE_LOW_LATENCY. The library default (low power)
 *  listens ~0.5 s every 5 s: too few readings to follow the signal on foot. */
const SCAN_MODE_LOW_LATENCY = 2;

interface HeardVictim {
  id: string;
  lastSeenAt: number;
  name: string | null;
  disasterType: string | null;
  samples: RssiSample[];
}

let BleManagerClass: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  BleManagerClass = require('react-native-ble-plx')?.BleManager ?? null;
} catch {
  BleManagerClass = null;
}

async function requestBleScanPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;

  if (Number(Platform.Version) >= 31) {
    const result = await PermissionsAndroid.requestMultiple([
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
      PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
    ]);
    return (
      result[PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN] === PermissionsAndroid.RESULTS.GRANTED &&
      result[PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT] === PermissionsAndroid.RESULTS.GRANTED
    );
  }

  const fine = await PermissionsAndroid.request(
    PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION,
  );
  return fine === PermissionsAndroid.RESULTS.GRANTED;
}

function hasServiceUuid(device: any, targetUuid: string): boolean {
  const target = targetUuid.toLowerCase();
  const uuids: unknown = device?.serviceUUIDs;
  if (!Array.isArray(uuids)) return false;
  return uuids.some((u) => typeof u === 'string' && u.toLowerCase() === target);
}

/**
 * Scans via BLE for nearby Citizen SOS beacons (SOS_SERVICE_UUID) and
 * connects to a held/nearby ZamboAlert Pod (POD_GATT_SERVICE_UUID) to receive
 * local + LoRa-relayed PodTelemetry completely offline.
 */
export function useRescuerBleOffline(enabled: boolean) {
  const [bleStatus, setBleStatus] = useState<BleOfflineStatus>(
    BleManagerClass && Platform.OS !== 'web' ? 'scanning' : 'unavailable',
  );
  const [connectedPodName, setConnectedPodName] = useState<string | null>(null);
  const [blePods, setBlePods] = useState<PodTelemetry[]>([]);
  const [directVictims, setDirectVictims] = useState<DirectBleVictim[]>([]);

  const podMapRef = useRef<Map<string, PodTelemetry>>(new Map());
  const victimMapRef = useRef<Map<string, HeardVictim>>(new Map());

  useEffect(() => {
    if (!enabled || !BleManagerClass || Platform.OS === 'web') {
      setBleStatus('unavailable');
      return;
    }

    let active = true;
    const manager = new BleManagerClass();
    let stateSub: { remove?: () => void } | null = null;
    let monitorSub: { remove?: () => void } | null = null;
    let disconnectSub: { remove?: () => void } | null = null;
    let connectedDevice: any = null;
    let connecting = false;
    let scanning = false;
    let lastVictimPublishAt = 0;
    let victimPublishTimer: ReturnType<typeof setTimeout> | null = null;

    const publishVictims = () => {
      if (!active) return;
      lastVictimPublishAt = Date.now();
      const now = lastVictimPublishAt;
      const list: DirectBleVictim[] = [];
      for (const v of victimMapRef.current.values()) {
        const rssi = smoothRssi(v.samples, now);
        if (rssi === null) continue;
        list.push({
          id: v.id,
          rssi,
          trend: rssiTrend(v.samples, now),
          lastSeenAt: v.lastSeenAt,
          name: v.name,
          disasterType: v.disasterType,
        });
      }
      setDirectVictims(list);
    };

    const schedulePublishVictims = () => {
      if (victimPublishTimer) return;
      const wait = Math.max(0, lastVictimPublishAt + VICTIM_PUBLISH_MS - Date.now());
      victimPublishTimer = setTimeout(() => {
        victimPublishTimer = null;
        publishVictims();
      }, wait);
    };

    const flushPods = () => {
      if (!active) return;
      const cutoff = Date.now() - POD_STALE_MS;
      for (const [id, pod] of podMapRef.current.entries()) {
        if (new Date(pod.receivedAt).getTime() < cutoff) {
          podMapRef.current.delete(id);
        }
      }
      setBlePods(Array.from(podMapRef.current.values()));
    };

    const flushVictims = () => {
      if (!active) return;
      const cutoff = Date.now() - VICTIM_STALE_MS;
      let changed = false;
      for (const [id, v] of victimMapRef.current.entries()) {
        if (v.lastSeenAt < cutoff) {
          victimMapRef.current.delete(id);
          changed = true;
        }
      }
      if (changed || victimMapRef.current.size > 0) {
        publishVictims();
      }
    };

    const handleFrame = (base64Value: string | null | undefined) => {
      if (!base64Value) return;
      const parsed = decodeBleTelemetryFrame(base64Value);
      if (!parsed) return;
      podMapRef.current.set(parsed.nodeId, parsed);
      flushPods();
    };

    const cleanupConnection = () => {
      monitorSub?.remove?.();
      monitorSub = null;
      disconnectSub?.remove?.();
      disconnectSub = null;
      connectedDevice = null;
      connecting = false;
      if (active) setConnectedPodName(null);
    };

    const connectToPod = async (device: any) => {
      if (!active || connecting || connectedDevice) return;
      connecting = true;
      try {
        const connected = await device.connect({ timeout: 8000 });
        if (!active) {
          await connected.cancelConnection().catch(() => {});
          return;
        }
        try {
          await connected.requestMTU(128);
        } catch {
          // Some devices negotiate MTU automatically; continue even if requestMTU fails.
        }
        await connected.discoverAllServicesAndCharacteristics();
        if (!active) {
          await connected.cancelConnection().catch(() => {});
          return;
        }

        connectedDevice = connected;
        connecting = false;
        setConnectedPodName(connected.localName || connected.name || 'ZamboAlert-Pod');
        setBleStatus('connected');

        disconnectSub = connected.onDisconnected(() => {
          cleanupConnection();
          if (active) {
            setBleStatus('scanning');
            startScan();
          }
        });

        try {
          const initial = await connected.readCharacteristicForService(
            POD_GATT_SERVICE_UUID,
            POD_GATT_CHAR_UUID,
          );
          handleFrame(initial?.value);
        } catch {
          // Characteristic may not have a value yet before first LoRa/BLE tick.
        }

        monitorSub = connected.monitorCharacteristicForService(
          POD_GATT_SERVICE_UUID,
          POD_GATT_CHAR_UUID,
          (error: unknown, characteristic: { value?: string | null } | null) => {
            if (error || !active) return;
            handleFrame(characteristic?.value);
          },
        );
      } catch {
        cleanupConnection();
        if (active) setBleStatus('scanning');
      }
    };

    const startScan = () => {
      if (!active || scanning) return;
      scanning = true;
      if (!connectedDevice) setBleStatus('scanning');
      try {
        manager.startDeviceScan(
          [SOS_SERVICE_UUID, POD_GATT_SERVICE_UUID],
          { allowDuplicates: true, scanMode: SCAN_MODE_LOW_LATENCY },
          (error: unknown, device: any) => {
            if (!active) return;
            if (error) {
              scanning = false;
              return;
            }
            if (!device) return;

            if (hasServiceUuid(device, SOS_SERVICE_UUID)) {
              const now = Date.now();
              const rssi = typeof device.rssi === 'number' ? device.rssi : Number.NaN;
              // Account name + SOS button from the citizen app's beacon payload.
              const info =
                typeof device.manufacturerData === 'string'
                  ? parseSosBeaconPayload(decodeBase64Bytes(device.manufacturerData))
                  : null;
              const prev = victimMapRef.current.get(device.id);
              victimMapRef.current.set(device.id, {
                id: device.id,
                lastSeenAt: now,
                name: info?.name || device.localName || device.name || prev?.name || null,
                disasterType: info?.disasterType ?? prev?.disasterType ?? null,
                samples: addRssiSample(prev?.samples ?? [], rssi, now),
              });
              schedulePublishVictims();
            }

            if (
              !connectedDevice &&
              !connecting &&
              hasServiceUuid(device, POD_GATT_SERVICE_UUID)
            ) {
              void connectToPod(device);
            }
          },
        );
      } catch {
        scanning = false;
      }
    };

    const stopScan = () => {
      if (!scanning) return;
      scanning = false;
      try {
        manager.stopDeviceScan();
      } catch {
        // Ignore stop errors during teardown.
      }
    };

    const pruneTimer = setInterval(() => {
      flushVictims();
      flushPods();
    }, 3000);

    (async () => {
      const granted = await requestBleScanPermissions();
      if (!active) return;
      if (!granted) {
        setBleStatus('denied');
        return;
      }

      stateSub = manager.onStateChange((state: string) => {
        if (!active) return;
        if (state === 'PoweredOn') {
          startScan();
        } else {
          stopScan();
          cleanupConnection();
          setBleStatus(state === 'Unauthorized' ? 'denied' : 'off');
        }
      }, true);
    })();

    return () => {
      active = false;
      clearInterval(pruneTimer);
      if (victimPublishTimer) clearTimeout(victimPublishTimer);
      stopScan();
      stateSub?.remove?.();
      if (connectedDevice) {
        void connectedDevice.cancelConnection().catch(() => {});
      }
      cleanupConnection();
      try {
        manager.destroy();
      } catch {
        // Ignore destroy errors.
      }
    };
  }, [enabled]);

  return {
    bleStatus,
    connectedPodName,
    blePods,
    directVictims,
  };
}
