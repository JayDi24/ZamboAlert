// Asks once per phone install whether the app may show notifications, at a calm
// moment after the Bluetooth + Location setup (see notificationPromptDecision).
// Once answered, only the Settings row asks again.
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { loadJson, saveJson } from './localStore';
import { NOTIFICATION_PROMPT_CALM_MS, notificationPromptDecision, wasNotificationAsked } from './notificationRules';
import { checkNotificationPermission, isInFront } from './notifications';
import { promptsHeld, requestNotificationPermission } from './devicePermissions';
import { hasResumableSos } from './permissionOnboarding';

const ASKED_KEY = 'notification-permission-asked-v1';

type Props = {
  /** Signed-in user on the main screens, with the first-run setup done; else null. */
  userId: string | null;
  isCitizen: boolean;
  sosActive: boolean;
};

export function useNotificationPrompt({ userId, isCitizen, sosActive }: Props) {
  useEffect(() => {
    if (!userId || sosActive) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cancel = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    // A system prompt takes the app off the screen, so coming back starts the wait again.
    const wait = () => {
      cancel();
      if (alive && isInFront()) timer = setTimeout(() => void tryToAsk(), NOTIFICATION_PROMPT_CALM_MS);
    };
    const tryToAsk = async () => {
      const permission = await checkNotificationPermission();
      const asked = wasNotificationAsked(await loadJson<unknown>(ASKED_KEY));
      // A saved SOS resumes by itself at app start and asks for its own permissions.
      const resumable = isCitizen && await hasResumableSos(userId);
      if (!alive || permission === 'unavailable') return;
      const decision = notificationPromptDecision({
        permission, asked, sosOn: resumable, promptsHeld: promptsHeld(), inFront: isInFront(),
      });
      if (decision === 'wait') {
        wait();
        return;
      }
      appSub.remove();
      if (decision === 'never') return;
      await requestNotificationPermission();
      // Saved after the answer: a prompt lost to an app restart is asked again.
      await saveJson(ASKED_KEY, { v: 1, askedAt: new Date().toISOString() });
    };

    const appSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') wait();
      else cancel();
    });
    wait();
    return () => {
      alive = false;
      cancel();
      appSub.remove();
    };
  }, [userId, isCitizen, sosActive]);
}
