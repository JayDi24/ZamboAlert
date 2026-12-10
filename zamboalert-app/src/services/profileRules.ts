// Rules for the citizen profile form in Settings. No React Native imports, so
// they can be tested with plain `node --test`. The backend checks the same
// number format (cleanPhMobile in backend/src/index.js).

/** Longest first or last name the server accepts. */
export const NAME_MAX = 60;

/**
 * Philippine mobile number with spaces, dashes, dots and brackets ignored:
 * 09XXXXXXXXX or +639XXXXXXXXX. Returns the cleaned number, or null.
 */
export function cleanPhMobile(raw: string): string | null {
  const s = raw.replace(/[\s\-().]/g, '');
  return /^(?:\+63|0)9\d{9}$/.test(s) ? s : null;
}

/** Groups a cleaned number for reading: "0917 555 1234" or "+63 917 555 1234". */
export function formatPhMobile(raw: string): string {
  const s = cleanPhMobile(raw);
  if (!s) return raw;
  const local = s.slice(-10); // 9XXXXXXXXX
  const grouped = `${local.slice(0, 3)} ${local.slice(3, 6)} ${local.slice(6)}`;
  return s.startsWith('+63') ? `+63 ${grouped}` : `0${grouped}`;
}

/** One letter from each of the first and last name, for the photo placeholder. */
export function initialsOf(firstName?: string, lastName?: string): string {
  const pick = (s?: string) => (s || '').trim().charAt(0).toUpperCase();
  return `${pick(firstName)}${pick(lastName)}` || '?';
}

export type ProfileDraft = { firstName: string; lastName: string; contactNumber: string };
export type ProfileErrors = Partial<Record<keyof ProfileDraft, string>>;

/** Field errors for the profile form; empty object when it can be saved. */
export function checkProfileDraft(d: ProfileDraft): ProfileErrors {
  const errors: ProfileErrors = {};
  for (const [key, label] of [['firstName', 'First name'], ['lastName', 'Last name']] as const) {
    const v = d[key].trim();
    if (!v) errors[key] = `${label} is required.`;
    else if (v.length > NAME_MAX) errors[key] = `${label} must be at most ${NAME_MAX} characters.`;
  }
  if (!d.contactNumber.trim()) errors.contactNumber = 'Mobile number is required.';
  else if (!cleanPhMobile(d.contactNumber)) errors.contactNumber = 'Use a PH mobile number, like 0917 123 4567.';
  return errors;
}
