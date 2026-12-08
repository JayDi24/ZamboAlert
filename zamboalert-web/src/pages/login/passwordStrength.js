/**
 * Password strength shown by PasswordStrengthMeter. Signup, password reset and
 * Settings → Change password all ask for a score of at least MIN_PASSWORD_SCORE.
 */
export const MIN_PASSWORD_SCORE = 3;

export function getPasswordStrength(password) {
  const checks = {
    length: password.length >= 8,
    upper: /[A-Z]/.test(password),
    lower: /[a-z]/.test(password),
    number: /[0-9]/.test(password),
    special: /[!@#$%^&*(),.?":{}|<>]/.test(password),
  };
  const score = Object.values(checks).filter(Boolean).length;
  if (password.length === 0) return { score, label: "None", color: "bg-slate-200", checks };
  if (score <= 2) return { score, label: "Weak (Insecure)", color: "bg-red-700", checks };
  if (score <= 4) return { score, label: "Medium (Fair)", color: "bg-amber-500", checks };
  return { score, label: "Strong (Secure)", color: "bg-green-500", checks };
}
