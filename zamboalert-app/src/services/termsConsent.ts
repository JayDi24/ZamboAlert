// Remembers, once per phone install, that the user agreed to the Terms and
// Privacy Policy. Kept on the phone only; logging out does not clear it.
import { loadJson, saveJson } from './localStore';
import { TERMS_VERSION } from '../legal/terms';
import { isTermsAccepted } from './termsRules';

export { isTermsAccepted } from './termsRules';

const TERMS_KEY = 'zamboalert_terms_accepted';

export type TermsAgreement = { version: number; acceptedAt: string };

/** True when this phone already agreed to the current terms version. Never throws. */
export async function loadTermsAccepted(): Promise<boolean> {
  const saved = await loadJson<TermsAgreement>(TERMS_KEY);
  return isTermsAccepted(saved, TERMS_VERSION);
}

/** Saves the agreement to the current terms version. Throws if the phone refused it. */
export async function saveTermsAccepted(): Promise<void> {
  const agreement: TermsAgreement = { version: TERMS_VERSION, acceptedAt: new Date().toISOString() };
  const ok = await saveJson(TERMS_KEY, agreement);
  if (!ok) throw new Error('Could not save the terms agreement on this phone');
}
