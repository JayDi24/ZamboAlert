// Rules for the Bluetooth and Location setup (first-run permission screens and
// the warning banner on the main screens). No React Native imports, so it can
// be tested with plain `node --test`.

export type PermissionState = 'granted' | 'denied' | 'blocked' | 'unknown';
export type AdapterState = 'on' | 'off' | 'unknown' | 'unsupported';
export type ServicesState = 'on' | 'off' | 'unknown';
export type AppRole = 'citizen' | 'rescuer';

export type BluetoothStatus = { permission: PermissionState; adapter: AdapterState };
export type LocationStatus = { permission: PermissionState; services: ServicesState };

/** Android API level that split Bluetooth into its own runtime permissions. */
export const ANDROID_BLUETOOTH_PERMISSIONS_API = 31;

/** Android runtime permissions the app needs for Bluetooth on this API level. */
export function bluetoothPermissionNames(androidApiLevel: number): string[] {
  if (androidApiLevel >= ANDROID_BLUETOOTH_PERMISSIONS_API) {
    return [
      'android.permission.BLUETOOTH_SCAN',
      'android.permission.BLUETOOTH_CONNECT',
      'android.permission.BLUETOOTH_ADVERTISE',
    ];
  }
  // Before Android 12, a BLE scan needs fine location instead.
  return ['android.permission.ACCESS_FINE_LOCATION'];
}

/** A react-native-ble-plx State value as the adapter state shown to the user. */
export function adapterFromBleState(state: unknown): AdapterState {
  if (state === 'PoweredOn') return 'on';
  if (state === 'PoweredOff') return 'off';
  if (state === 'Unsupported') return 'unsupported';
  // Unknown, Resetting, Unauthorized (no permission yet), or anything else.
  return 'unknown';
}

/**
 * One answer for a group of permissions (PermissionsAndroid.requestMultiple
 * results): granted only when every name was granted; blocked when any was
 * refused for good ("never_ask_again"); otherwise denied.
 */
export function summarizeResults(
  results: Record<string, string>,
  names: string[],
): 'granted' | 'denied' | 'blocked' {
  const values = names.map((name) => results?.[name]);
  if (values.some((v) => v === 'never_ask_again')) return 'blocked';
  if (names.length > 0 && values.every((v) => v === 'granted')) return 'granted';
  return 'denied';
}

/**
 * What the one button of the setup page (Bluetooth and Location together) does:
 * - 'checking': a permission not read yet
 * - 'request': ask for every permission still missing (one tap, both dialogs)
 * - 'settings': a permission refused for good and nothing left to ask
 * - 'turn-on-bluetooth' / 'turn-on-location': allowed but switched off
 * - 'ready': nothing left to do (an unknown or unsupported adapter does not
 *   block the user, since there is nothing they can turn on)
 */
export type SetupAction =
  | 'checking'
  | 'request'
  | 'settings'
  | 'turn-on-bluetooth'
  | 'turn-on-location'
  | 'ready';

export function setupAction(bluetooth: BluetoothStatus, location: LocationStatus): SetupAction {
  const permissions = [bluetooth.permission, location.permission];
  if (permissions.includes('unknown')) return 'checking';
  if (permissions.includes('denied')) return 'request';
  if (permissions.includes('blocked')) return 'settings';
  if (bluetooth.adapter === 'off') return 'turn-on-bluetooth';
  if (location.services === 'off') return 'turn-on-location';
  return 'ready';
}

export type WarningKind = 'bluetooth' | 'location';
/** 'permission': can still be asked; 'blocked': only from settings; 'off': switched off. */
export type WarningProblem = 'permission' | 'blocked' | 'off';
export type Warning = { kind: WarningKind; problem: WarningProblem };

function warningFor(kind: WarningKind, permission: PermissionState, power: AdapterState | ServicesState): Warning | null {
  // At most one row per kind: a missing permission first, since the on/off
  // state may not even be readable without it.
  if (permission === 'blocked') return { kind, problem: 'blocked' };
  if (permission === 'denied') return { kind, problem: 'permission' };
  if (permission === 'granted' && power === 'off') return { kind, problem: 'off' };
  // 'unknown' permission (still checking) and unknown/unsupported power: no row.
  return null;
}

/** Banner rows to show, Bluetooth first. Empty when nothing is wrong. */
export function deviceWarnings({ bluetooth, location }: { bluetooth: BluetoothStatus; location: LocationStatus }): Warning[] {
  const rows: Warning[] = [];
  const bt = warningFor('bluetooth', bluetooth.permission, bluetooth.adapter);
  if (bt) rows.push(bt);
  const loc = warningFor('location', location.permission, location.services);
  if (loc) rows.push(loc);
  return rows;
}

/** Title, detail and button label of a banner row. */
export function warningCopy(warning: Warning, role: AppRole): { title: string; detail: string; action: string } {
  const rescuer = role === 'rescuer';
  if (warning.kind === 'bluetooth') {
    return {
      title: warning.problem === 'off' ? 'Bluetooth is off' : 'Bluetooth permission is off',
      detail: rescuer ? 'You cannot find SOS phones offline.' : 'Your SOS cannot reach rescue pods offline.',
      action: warning.problem === 'blocked' ? 'Settings' : 'Turn on',
    };
  }
  return {
    title: warning.problem === 'off' ? 'Location is off' : 'Location permission is off',
    detail: rescuer ? 'No route to victims.' : 'Rescuers cannot see where you are.',
    action: warning.problem === 'blocked' ? 'Settings' : 'Turn on',
  };
}

/** Saved value of the first-run setup flag, as written by permissionOnboarding. */
export type OnboardingRecord = { v: number; doneAt: string };
export const PERMISSION_ONBOARDING_VERSION = 1;

/** True when the saved value records a finished setup of this version or newer. */
export function isOnboardingDone(raw: unknown, version: number = PERMISSION_ONBOARDING_VERSION): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const v = (raw as { v?: unknown }).v;
  return typeof v === 'number' && Number.isFinite(v) && v >= version;
}
