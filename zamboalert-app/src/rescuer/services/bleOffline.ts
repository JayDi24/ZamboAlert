import { useEffect, useRef, useState } from 'react';
import { AppState, PermissionsAndroid, Platform } from 'react-native';
import { onPermissionsChanged } from '../../services/devicePermissions';
import type { PodTelemetry } from './telemetry';
import {
  POD_GATT_CHAR_UUID,
  POD_GATT_SERVICE_UUID,
  SOS_SERVICE_UUID,
  decodeBase64Bytes,
  decodeBleTelemetryFrame,
  isSosBeaconData,
} from './bleFrameDecoder';
import { parseSosBeaconPayload } from '../../services/sosBeacon';
import { mergePodVictims } from './podVictims';
import { addRssiSample, rssiTrend, smoothRssi, type RssiSample, type SignalTrend } from './signalTrend';
import { bleManagerAvailable, getBleManager } from '../../services/bleManager';

export type BleOfflineStatus =
  | 'unavailable'
  | 'denied'
  | 'off'
  | 'scanning'
  | 'connected'
  /** The scan failed to start or stopped; see bleError. Retried every few seconds. */
  | 'error';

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
  /** Which SOS press the beacon is (0x80-0xFF); null from an older citizen app. */
  session: number | null;
  /**
   * The citizen phone's own GPS from its beacon (v2 payload); null when no
   * advert carried one. A later advert without a position keeps the last one.
   */
  lat: number | null;
  lng: number | null;
  /** Metres; null when unknown. */
  accuracy: number | null;
  /** When this phone last heard that position (ms since epoch); null when none. */
  locatedAt: number | null;
}

const VICTIM_STALE_MS = 15_000;
const POD_STALE_MS = 5 * 60_000;
/** A fast scan hears a beacon ~10 times a second; redraw at most this often. */
const VICTIM_PUBLISH_MS = 500;
/** Android ScanSettings.SCAN_MODE_LOW_LATENCY. The library default (low power)
 *  listens ~0.5 s every 5 s: too few readings to follow the signal on foot. */
const SCAN_MODE_LOW_LATENCY = 2;
/** Wait before restarting a scan that failed (Android refuses >5 starts in 30 s). */
const SCAN_RETRY_MS = 7000;
/** react-native-ble-plx BleErrorCode.LocationServicesDisabled. */
const BLE_ERROR_LOCATION_OFF = 601;

/** Short, readable reason for a failed scan. */
function describeScanError(error: any): string {
  if (error?.errorCode === BLE_ERROR_LOCATION_OFF) {
    return 'Location is off: Android needs Location on to scan for Bluetooth';
  }
  const code = error?.errorCode != null ? ` (code ${error.errorCode})` : '';
  return `${error?.reason || error?.message || 'unknown error'}${code}`;
}

interface HeardVictim {
  id: string;
  lastSeenAt: number;
  name: string | null;
  disasterType: string | null;
  session: number | null;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  locatedAt: number | null;
  samples: RssiSample[];
}

/**
 * Whether the scan may run. Only checks, never shows the system prompt: the
 * first-run setup and the warning banner ask, so a rescuer who skipped
 * Bluetooth is not asked again when the main screen opens.
 */
async function hasBleScanPermissions(): Promise<boolean> {
  if (Platform.OS !== 'android') return true;
  try {
    if (Number(Platform.Version) >= 31) {
      const [scan, connect] = await Promise.all([
        PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN),
        PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT),
      ]);
      return scan && connect;
    }
    return await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION);
  } catch {
    return false;
  }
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
    bleManagerAvailable && Platform.OS !== 'web' ? 'scanning' : 'unavailable',
  );
  const [connectedPodName, setConnectedPodName] = useState<string | null>(null);
  const [blePods, setBlePods] = useState<PodTelemetry[]>([]);
  const [directVictims, setDirectVictims] = useState<DirectBleVictim[]>([]);
  const [bleError, setBleError] = useState<string | null>(null);
  /** Where the scan is: permission, Bluetooth state, or how much it hears. For field testing. */
  const [bleDetail, setBleDetail] = useState<string>('starting');

  const podMapRef = useRef<Map<string, PodTelemetry>>(new Map());
  const victimMapRef = useRef<Map<string, HeardVictim>>(new Map());

  useEffect(() => {
    if (!enabled || !bleManagerAvailable || Platform.OS === 'web') {
      setBleStatus('unavailable');
      return;
    }

    let active = true;
    const manager = getBleManager();
    // Scan results since the scan started: every device, and ours only.
    let heardDevices = 0;
    let heardZambo = 0;
    let stateSub: { remove?: () => void } | null = null;
    let monitorSub: { remove?: () => void } | null = null;
    let disconnectSub: { remove?: () => void } | null = null;
    let connectedDevice: any = null;
    let connecting = false;
    let scanning = false;
    let lastVictimPublishAt = 0;
    let victimPublishTimer: ReturnType<typeof setTimeout> | null = null;
    let scanRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let scanErrorShown = false;

    const onScanFailed = (error: unknown) => {
      scanning = false;
      const reason = describeScanError(error);
      console.warn('[BLE] Rescuer scan failed:', reason, error);
      scanErrorShown = true;
      setBleError(reason);
      setBleDetail(`scan failed: ${reason}`);
      if (!connectedDevice) setBleStatus('error');
      if (!scanRetryTimer) {
        scanRetryTimer = setTimeout(() => {
          scanRetryTimer = null;
          startScan();
        }, SCAN_RETRY_MS);
      }
    };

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
          session: v.session,
          lat: v.lat,
          lng: v.lng,
          accuracy: v.accuracy,
          locatedAt: v.locatedAt,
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
      // Each frame names one SOS phone; keep every name the pod has sent lately.
      const prev = podMapRef.current.get(parsed.nodeId);
      parsed.victims = mergePodVictims(prev?.victims, parsed, Date.now());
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
      heardDevices = 0;
      heardZambo = 0;
      setBleDetail('scan started, heard nothing yet');
      try {
        // No service-UUID filter: on some phones the chip's 128-bit UUID
        // filter drops matching beacons. Ours are picked out below instead.
        manager.startDeviceScan(
          null,
          { allowDuplicates: true, scanMode: SCAN_MODE_LOW_LATENCY },
          (error: unknown, device: any) => {
            if (!active) return;
            if (error) {
              onScanFailed(error);
              return;
            }
            if (!device) return;
            heardDevices++;
            // Our beacon's service UUID now rides in the scan response, which
            // some phones do not report: the payload itself also marks it.
            const mfrBytes =
              typeof device.manufacturerData === 'string' ? decodeBase64Bytes(device.manufacturerData) : null;
            const isSosBeacon = hasServiceUuid(device, SOS_SERVICE_UUID) || isSosBeaconData(mfrBytes);
            if (isSosBeacon || hasServiceUuid(device, POD_GATT_SERVICE_UUID)) {
              heardZambo++;
            }
            if (scanErrorShown) {
              scanErrorShown = false;
              setBleError(null);
              if (!connectedDevice) setBleStatus('scanning');
            }

            if (isSosBeacon) {
              const now = Date.now();
              const rssi = typeof device.rssi === 'number' ? device.rssi : Number.NaN;
              // Account name, SOS button and (v2) GPS from the citizen app's beacon payload.
              const info = mfrBytes ? parseSosBeaconPayload(mfrBytes) : null;
              const prev = victimMapRef.current.get(device.id);
              // A new SOS press (another session) does not inherit the old position.
              const newSession =
                info?.session != null && prev?.session != null && info.session !== prev.session;
              const prevPos = newSession ? null : prev;
              const hasPos =
                info != null &&
                typeof info.lat === 'number' && Number.isFinite(info.lat) &&
                typeof info.lng === 'number' && Number.isFinite(info.lng);
              victimMapRef.current.set(device.id, {
                id: device.id,
                lastSeenAt: now,
                name: info?.name || device.localName || device.name || prev?.name || null,
                disasterType: info?.disasterType ?? prev?.disasterType ?? null,
                session: info ? info.session : prev?.session ?? null,
                // A later advert without a position keeps the last known one.
                lat: hasPos ? (info.lat as number) : prevPos?.lat ?? null,
                lng: hasPos ? (info.lng as number) : prevPos?.lng ?? null,
                accuracy: hasPos ? info.accuracy ?? null : prevPos?.accuracy ?? null,
                locatedAt: hasPos ? now : prevPos?.locatedAt ?? null,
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
      } catch (error) {
        onScanFailed(error);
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
      if (scanning) {
        setBleDetail(`heard ${heardDevices} BLE adverts, ${heardZambo} ZamboAlert`);
      }
    }, 3000);

    // Runs again when a permission is granted later (banner, phone settings).
    let began = false;
    const begin = async () => {
      if (began || !active) return;
      setBleDetail('checking Bluetooth permission');
      const granted = await hasBleScanPermissions();
      if (!active || began) return;
      if (!granted) {
        setBleDetail('Bluetooth permission denied');
        setBleStatus('denied');
        return;
      }
      began = true;

      setBleDetail('waiting for Bluetooth state');
      stateSub = manager.onStateChange((state: string) => {
        if (!active) return;
        if (state !== 'PoweredOn') setBleDetail(`Bluetooth state: ${state}`);
        if (state === 'PoweredOn') {
          startScan();
        } else {
          stopScan();
          cleanupConnection();
          setBleStatus(state === 'Unauthorized' ? 'denied' : 'off');
        }
      }, true);
    };
    void begin();
    const stopPermissionSub = onPermissionsChanged(() => void begin());
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void begin();
    });

    return () => {
      active = false;
      stopPermissionSub();
      appStateSub.remove();
      clearInterval(pruneTimer);
      if (victimPublishTimer) clearTimeout(victimPublishTimer);
      if (scanRetryTimer) clearTimeout(scanRetryTimer);
      stopScan();
      stateSub?.remove?.();
      if (connectedDevice) {
        void connectedDevice.cancelConnection().catch(() => {});
      }
      cleanupConnection();
      // The manager is shared for the app's lifetime (see getBleManager): not destroyed.
    };
  }, [enabled]);

  return {
    bleStatus,
    bleError,
    bleDetail,
    connectedPodName,
    blePods,
    directVictims,
  };
}
