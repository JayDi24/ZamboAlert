// Remembers, once per phone install, that the Bluetooth + Location setup was
// finished (or skipped). Kept on the phone only; logging out does not clear it.
import { loadJson, saveJson } from './localStore';
import { isOnboardingDone, PERMISSION_ONBOARDING_VERSION, type OnboardingRecord } from './permissionRules';
import { parseSavedSos, SAVED_SOS_KEY } from './savedSos';

const ONBOARDING_KEY = 'permission-onboarding-v1';

/** True when this phone already went through the setup. Never throws. */
export async function loadPermissionsOnboarded(): Promise<boolean> {
  return isOnboardingDone(await loadJson<unknown>(ONBOARDING_KEY));
}

/** Records the setup as done. Returns false if the phone refused to save it. */
export function savePermissionsOnboarded(): Promise<boolean> {
  const record: OnboardingRecord = { v: PERMISSION_ONBOARDING_VERSION, doneAt: new Date().toISOString() };
  return saveJson(ONBOARDING_KEY, record);
}

/**
 * True when this citizen has a saved SOS the app will resume on start (the
 * same check AppStateContext uses), so the setup must not stand in front of
 * it. Read only: never removes the saved SOS. Never throws.
 */
export async function hasResumableSos(userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  const raw = await loadJson<unknown>(SAVED_SOS_KEY);
  return parseSavedSos(raw, userId, Date.now()) !== null;
}
