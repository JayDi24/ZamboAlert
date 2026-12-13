// Bluetooth and Location: permission requests, "turn on" actions, and hooks
// that keep their state current (for the first-run setup screens and the
// warning banner). The SOS beacon, rescuer scan and GPS code keep their own
// requests; this module only asks and reports.
import { useEffect, useMemo, useState } from 'react';
import { AppState, Linking, PermissionsAndroid, Platform } from 'react-native';
import type { Permission } from 'react-native';
import * as Location from 'expo-location';
import { getBleManager } from './bleManager';
import {
  adapterFromBleState,
  bluetoothPermissionNames,
  summarizeResults,
  type AdapterState,
  type BluetoothStatus,
  type LocationStatus,
  type PermissionState,
  type ServicesState,
} from './permissionRules';

export type RequestResult = 'granted' | 'denied' | 'blocked';

// ── Change notices ───────────────────────────────────────────────────────────
// A request or "turn on" in one place (setup screen, a banner) refreshes every
// mounted status hook at once, without waiting for the next check.

const listeners = new Set<() => void>();

function notifyChanged() {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // A listener's failure must not stop the others.
    }
  }
}

/** Calls `listener` after any request or "turn on" made through this module. */
export function onPermissionsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// ── Bluetooth ────────────────────────────────────────────────────────────────

// Android has no "check" that tells a refusal-for-good apart from not asked
// yet; remember what the last request in this app run said.
let bluetoothBlocked = false;

function androidBluetoothNames(): Permission[] {
  return bluetoothPermissionNames(Number(Platform.Version)) as Permission[];
}

/** Whether the app may use Bluetooth. iOS and web: always 'granted'. */
export async function checkBluetoothPermission(): Promise<RequestResult> {
  if (Platform.OS !== 'android') return 'granted';
  const checks = await Promise.all(androidBluetoothNames().map((name) => PermissionsAndroid.check(name)));
  if (checks.every(Boolean)) {
    bluetoothBlocked = false;
    return 'granted';
  }
  return bluetoothBlocked ? 'blocked' : 'denied';
}

/** Asks for the Bluetooth permissions (system dialog). iOS and web: 'granted'. */
export async function requestBluetoothPermission(): Promise<RequestResult> {
  if (Platform.OS !== 'android') return 'granted';
  const names = androidBluetoothNames();
  let result: RequestResult = 'denied';
  try {
    const answers = await PermissionsAndroid.requestMultiple(names);
    result = summarizeResults(answers as Record<string, string>, names);
  } catch {
    result = 'denied';
  }
  bluetoothBlocked = result === 'blocked';
  notifyChanged();
  return result;
}

/**
 * Asks Android to turn Bluetooth on (the system "allow this app to turn on
 * Bluetooth" dialog); if that cannot open, the Bluetooth settings page.
 */
export async function turnOnBluetooth(): Promise<void> {
  try {
    if (Platform.OS === 'android') {
      try {
        await Linking.sendIntent('android.bluetooth.adapter.action.REQUEST_ENABLE');
      } catch {
        await Linking.sendIntent('android.settings.BLUETOOTH_SETTINGS');
      }
    } else {
      await Linking.openSettings();
    }
  } catch (error) {
    console.warn('[devicePermissions] could not open Bluetooth settings', error);
  } finally {
    notifyChanged();
  }
}

/** Opens this app's page in the phone settings (for a permission refused for good). */
export async function openAppSettings(): Promise<void> {
  try {
    await Linking.openSettings();
  } catch (error) {
    console.warn('[devicePermissions] could not open app settings', error);
  }
}

/** Bluetooth permission and on/off state, kept current while mounted. */
export function useBluetoothStatus(): BluetoothStatus {
  const [permission, setPermission] = useState<PermissionState>(
    Platform.OS === 'android' ? 'unknown' : 'granted',
  );
  const [adapter, setAdapter] = useState<AdapterState>('unknown');

  useEffect(() => {
    let alive = true;
    let seq = 0;
    const manager = Platform.OS === 'web' ? null : getBleManager();
    const applyState = (state: unknown) => {
      if (alive) setAdapter(adapterFromBleState(state));
    };

    const refresh = async () => {
      const mine = ++seq;
      try {
        const next = await checkBluetoothPermission();
        if (alive && mine === seq) setPermission(next);
      } catch {
        // Keep the last known value.
      }
      // The state stream may not report again after a permission grant
      // (it can say "Unauthorized" before), so read it directly too.
      if (manager) {
        Promise.resolve()
          .then(() => manager.state())
          .then((state: unknown) => {
            if (mine === seq) applyState(state);
          })
          .catch(() => {});
      }
    };

    let stateSub: { remove: () => void } | null = null;
    if (manager) {
      try {
        stateSub = manager.onStateChange(applyState, true);
      } catch {
        stateSub = null;
      }
    }
    void refresh();
    const appSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    const stopListening = onPermissionsChanged(() => void refresh());

    return () => {
      alive = false;
      stateSub?.remove();
      appSub.remove();
      stopListening();
    };
  }, []);

  return useMemo(() => ({ permission, adapter }), [permission, adapter]);
}

// ── Location ─────────────────────────────────────────────────────────────────

const LOCATION_RECHECK_MS = 10_000;

function locationPermissionFrom(answer: { status: string; canAskAgain?: boolean }): RequestResult {
  if (answer.status === 'granted') return 'granted';
  return answer.canAskAgain === false ? 'blocked' : 'denied';
}

/** Asks for foreground location (system dialog). */
export async function requestLocationPermission(): Promise<RequestResult> {
  let result: RequestResult = 'denied';
  try {
    result = locationPermissionFrom(await Location.requestForegroundPermissionsAsync());
  } catch {
    result = 'denied';
  }
  notifyChanged();
  return result;
}

/**
 * Asks Android to turn Location on (the system dialog); if that fails or is
 * refused, the Location settings page.
 */
export async function turnOnLocation(): Promise<void> {
  try {
    if (Platform.OS === 'android') {
      try {
        await Location.enableNetworkProviderAsync();
      } catch {
        await Linking.sendIntent('android.settings.LOCATION_SOURCE_SETTINGS');
      }
    } else {
      await Linking.openSettings();
    }
  } catch (error) {
    console.warn('[devicePermissions] could not open Location settings', error);
  } finally {
    notifyChanged();
  }
}

/** Location permission and whether Location is on, re-checked every 10 s while mounted. */
export function useLocationStatus(): LocationStatus {
  const [permission, setPermission] = useState<PermissionState>('unknown');
  const [services, setServices] = useState<ServicesState>('unknown');

  useEffect(() => {
    let alive = true;
    let seq = 0;

    const refresh = async () => {
      const mine = ++seq;
      let nextPermission: PermissionState | null = null;
      let nextServices: ServicesState = 'unknown';
      try {
        nextPermission = locationPermissionFrom(await Location.getForegroundPermissionsAsync());
      } catch {
        nextPermission = null;
      }
      try {
        nextServices = (await Location.hasServicesEnabledAsync()) ? 'on' : 'off';
      } catch {
        nextServices = 'unknown';
      }
      if (!alive || mine !== seq) return;
      if (nextPermission) setPermission(nextPermission);
      setServices(nextServices);
    };

    void refresh();
    const timer = setInterval(() => void refresh(), LOCATION_RECHECK_MS);
    const appSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh();
    });
    const stopListening = onPermissionsChanged(() => void refresh());

    return () => {
      alive = false;
      clearInterval(timer);
      appSub.remove();
      stopListening();
    };
  }, []);

  return useMemo(() => ({ permission, services }), [permission, services]);
}
