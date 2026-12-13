// The app's one react-native-ble-plx BleManager, shared by the rescuer scan
// and the Bluetooth status checks. Loaded lazily: Expo Go has no native BLE
// module, so the require may fail and the manager is then null.

let BleManagerClass: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  BleManagerClass = require('react-native-ble-plx')?.BleManager ?? null;
} catch {
  BleManagerClass = null;
}

/** True when this build has the native BLE module. */
export const bleManagerAvailable: boolean = Boolean(BleManagerClass);

// One manager for the app's lifetime. ble-plx returns a shared instance from
// `new BleManager()` and clears it only after destroy() resolves, so a screen
// that unmounts and mounts again could get the instance being destroyed and
// wait forever for Bluetooth state. Never destroying it avoids that.
let sharedManager: any = null;

/** The shared manager, or null when the native BLE module is missing. */
export function getBleManager(): any {
  if (!sharedManager && BleManagerClass) sharedManager = new BleManagerClass();
  return sharedManager;
}
