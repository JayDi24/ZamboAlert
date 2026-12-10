// src/context/AuthContext.tsx
import React, { createContext, useContext, useEffect, useState, ReactNode } from 'react';
import { Platform } from 'react-native';
import { API_BASE_URL } from '../config';
import { clearAuth, loadAuth, saveAuth } from '../services/authStorage';
import { sha256 } from '../services/sha256';
import { loadJson, saveJson } from '../services/localStore';
import {
  OFFLINE_LOGINS_KEY,
  checkOfflineLogin,
  forgetLogin,
  newSalt,
  parseOfflineLogins,
  rememberLogin,
  updateRememberedUser,
} from '../services/offlineLogin';
import { changePassword as postPasswordChange } from '../services/citizenProfile';

// ── Password policy (ported from teammate's Auth.tsx) ──────────────────────
export type PasswordRequirements = {
  length: boolean;
  uppercase: boolean;
  lowercase: boolean;
  number: boolean;
  special: boolean;
};

export type PasswordPolicyResult = {
  requirements: PasswordRequirements;
  score: number; // 0 to 5
  label: 'Weak' | 'Fair' | 'Good' | 'Strong' | 'Excellent';
};

export function checkPasswordPolicy(pass: string): PasswordPolicyResult {
  const requirements: PasswordRequirements = {
    length: pass.length >= 8,
    uppercase: /[A-Z]/.test(pass),
    lowercase: /[a-z]/.test(pass),
    number: /[0-9]/.test(pass),
    special: /[^A-Za-z0-9]/.test(pass),
  };
  const score = Object.values(requirements).filter(Boolean).length;
  const labels: PasswordPolicyResult['label'][] = ['Weak', 'Weak', 'Fair', 'Good', 'Strong', 'Excellent'];
  return { requirements, score, label: labels[score] };
}

export const MIN_PASSWORD_SCORE = 4;

// ── Types ────────────────────────────────────────────────────────────────
type Role = 'citizen' | 'rescuer';

type UserRecord = {
  id: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  email: string;
  passwordHash: string;
  role: Role;
  failedAttempts: number;
  lockoutUntil?: number;
  isVerified: boolean;
  passwordResetCode?: string;
  mfaEnabled: boolean;
  mfaSecret: string;
  contactNumber: string;
  idType?: string;
  idNumber?: string;
  isRescuerVerified?: boolean;
};

export type PublicUser = {
  id: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  name: string;
  email: string;
  role: Role;
  mfaEnabled: boolean;
  mfaSecret: string;
  contactNumber: string;
  idType?: string;
  idNumber?: string;
  isRescuerVerified?: boolean;
};

export type SessionDetails = {
  id: string;
  loginTime: number;
  deviceInfo: string;
  ipAddress: string;
  token: string;
  expiresAt: number;
};

// Which sub-screen the login flow is currently on, driven from context so
// LoginScreen can just render off of it.
export type AuthStep = 'login' | 'verify_email' | 'mfa';

// A rescuer who signed up but is not approved yet ("Skip for now" or still
// under review). login() returns this instead of setting `error` so the login
// screen can reopen rescuer verification with a fresh upload token.
export type PendingRescuerLogin = {
  email: string;
  docUploadToken: string;
  needsIdUpload: boolean;
  firstName: string;
  lastName: string;
  contactNumber: string;
  message: string;
};

// Successful signup; null from signUp() means it failed (see `error`).
export type SignUpResult = {
  docUploadToken?: string;
};

type AuthContextType = {
  user: PublicUser | null;
  session: SessionDetails | null;
  /** True while the login saved on the phone is being read at app start. */
  restoring: boolean;
  loading: boolean;
  error: string;
  clearError: () => void;

  authStep: AuthStep;
  pendingEmail: string;
  // Used for the recovery-code demo; email verification codes are never returned here.
  devCode: string | null;

  login: (email: string, password: string, role: string) => Promise<PendingRescuerLogin | null>;
  signUp: (firstName: string, lastName: string, email: string, password: string, role: string, contactNumber: string, idType?: string, idNumber?: string, idFrontUri?: string, idBackUri?: string, middleName?: string) => Promise<SignUpResult | null>;
  /** `forgetOffline`: also forget this account's offline login (session revoked). */
  logout: (options?: { forgetOffline?: boolean }) => void;
  updateUser: (updates: Partial<Pick<UserRecord, 'mfaEnabled' | 'mfaSecret'>>) => void;
  /** Applies a profile the server saved (name, number) to this session and the logins kept on the phone. */
  applyProfile: (updates: Partial<PublicUser>) => void;
  /** Changes the password on the server, then re-keys this phone's offline login. Throws with a message to show. */
  changePassword: (currentPassword: string, newPassword: string) => Promise<string>;

  verifyEmailCode: (code: string) => Promise<boolean>;
  resendVerificationCode: () => Promise<boolean>;

  verifyMfaCode: (code: string) => Promise<boolean>;
  cancelPendingAuth: () => void;
  beginEmailVerification: (email: string) => void;

  requestPasswordReset: (email: string) => Promise<boolean>;
  resetPassword: (email: string, code: string, newPassword: string) => Promise<boolean>;

  getLockoutSecondsRemaining: (email: string) => number;
};

const AuthContext = createContext<AuthContextType | null>(null);

const LOCKOUT_DURATION_MS = 30_000;
const MAX_FAILED_ATTEMPTS = 3;

// Wrong passwords tried offline (no server to rate-limit them): 3 in a row lock
// offline sign-in for 30 s.
let offlineFailures = 0;
let offlineLockedUntil = 0;

/** Remembers this login so it can be reopened with no signal. Never throws. */
async function rememberForOffline(email: string, password: string, role: string, user: PublicUser, session: SessionDetails) {
  if (!session?.token || session.token.startsWith('offline-')) return;
  try {
    const records = parseOfflineLogins(await loadJson<unknown>(OFFLINE_LOGINS_KEY));
    await saveJson(OFFLINE_LOGINS_KEY, rememberLogin(records, email, password, role, { user, session }, newSalt()));
  } catch (error) {
    console.warn('Could not remember the login for offline use', error);
  }
}

async function forgetOfflineLogin(userId: string) {
  const records = parseOfflineLogins(await loadJson<unknown>(OFFLINE_LOGINS_KEY));
  const next = forgetLogin(records, userId);
  if (next.length !== records.length) await saveJson(OFFLINE_LOGINS_KEY, next);
}

/** Sign-in with no network, from a login this phone made online before. */
async function tryOfflineLogin(
  email: string,
  password: string,
  role: string,
): Promise<{ ok: true; user: PublicUser; session: SessionDetails } | { ok: false; message: string | null }> {
  if (Date.now() < offlineLockedUntil) {
    const secs = Math.ceil((offlineLockedUntil - Date.now()) / 1000);
    return { ok: false, message: `Too many wrong passwords. Try again in ${secs} s.` };
  }
  const records = parseOfflineLogins(await loadJson<unknown>(OFFLINE_LOGINS_KEY));
  const result = checkOfflineLogin(records, email, password, role, Date.now());
  if (result.ok) {
    offlineFailures = 0;
    return { ok: true, user: result.auth.user, session: result.auth.session };
  }
  switch (result.reason) {
    case 'wrong_password':
      offlineFailures += 1;
      if (offlineFailures >= MAX_FAILED_ATTEMPTS) {
        offlineFailures = 0;
        offlineLockedUntil = Date.now() + LOCKOUT_DURATION_MS;
      }
      return { ok: false, message: 'No connection, and the password does not match the one last used on this phone.' };
    case 'expired':
      return { ok: false, message: 'No connection, and the saved login on this phone has expired. Connect to the internet to sign in.' };
    case 'pending':
      return { ok: false, message: 'Your account is pending admin verification before you can log in.' };
    default:
      return { ok: false, message: null };
  }
}

// Demo accounts exist only in dev builds; release builds start with no offline users.
let SESSION_USERS: UserRecord[] = !__DEV__ ? [] : [
  {
    id: '1', firstName: 'Test', lastName: 'Citizen', email: 'citizen@test.com',
    passwordHash: sha256('test1234'), role: 'citizen',
    failedAttempts: 0, isVerified: true, mfaEnabled: false, mfaSecret: '',
    contactNumber: '+639123456789',
  },
  {
    id: '2', firstName: 'Test', lastName: 'Rescuer', email: 'rescuer@test.com',
    passwordHash: sha256('test1234'), role: 'rescuer',
    failedAttempts: 0, isVerified: true, mfaEnabled: false, mfaSecret: '',
    contactNumber: '+639987654321',
    idType: 'Barangay ID',
    idNumber: 'BRGY-R01',
    isRescuerVerified: true,
  },
];

function findUserByEmail(email: string): UserRecord | undefined {
  const clean = email.trim().toLowerCase();
  return SESSION_USERS.find((u) => u.email.toLowerCase() === clean);
}

function clearLockoutIfNeeded(user: UserRecord) {
  if (user.lockoutUntil && user.lockoutUntil <= Date.now()) {
    user.lockoutUntil = undefined;
    user.failedAttempts = 0;
  }
}

function toPublicUser(u: UserRecord): PublicUser {
  const nameParts = [u.firstName, u.middleName, u.lastName].filter(Boolean);
  return {
    id: u.id,
    firstName: u.firstName,
    middleName: u.middleName,
    lastName: u.lastName,
    name: nameParts.join(' ').trim(),
    email: u.email,
    role: u.role,
    mfaEnabled: u.mfaEnabled,
    mfaSecret: u.mfaSecret,
    contactNumber: u.contactNumber,
    idType: u.idType,
    idNumber: u.idNumber,
    isRescuerVerified: u.isRescuerVerified,
  };
}

function createSession(user: UserRecord): SessionDetails {
  return {
    id: `session-${user.id}-${Date.now()}`,
    loginTime: Date.now(),
    deviceInfo: `${Platform.OS === 'ios' ? 'iOS' : 'Android'} (offline)`,
    ipAddress: '127.0.0.1',
    token: `offline-${Math.random().toString(36).slice(2)}`,
    expiresAt: Date.now() + 60 * 60 * 1000, // 1 hour
  };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [session, setSession] = useState<SessionDetails | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [authStep, setAuthStep] = useState<AuthStep>('login');
  const [pendingEmail, setPendingEmail] = useState('');
  const [devCode, setDevCode] = useState<string | null>(null);

  useEffect(() => {
    void loadAuth().then((saved) => {
      if (saved) {
        setUser(saved.user);
        setSession(saved.session);
      }
      setRestoring(false);
    });
  }, []);

  /** Signs in with a session issued by the server and remembers it on this phone. */
  function startSession(nextUser: PublicUser, nextSession: SessionDetails) {
    setUser(nextUser);
    setSession(nextSession);
    void saveAuth({ user: nextUser, session: nextSession });
  }

  function clearError() {
    setError('');
  }

  function cancelPendingAuth() {
    setAuthStep('login');
    setPendingEmail('');
    setDevCode(null);
    setError('');
  }

  // Opens the email-code step for an address, e.g. after a rescuer is approved.
  function beginEmailVerification(email: string) {
    setPendingEmail(email);
    setDevCode(null);
    setError('');
    setAuthStep('verify_email');
  }

  async function login(email: string, password: string, role: string): Promise<PendingRescuerLogin | null> {
    setLoading(true);
    setError('');
    try {
      const response = await fetchWithTimeout(`${API_BASE_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, role })
      });

      if (!response.ok) {
        // Non-JSON bodies (proxy errors, etc.) must not fall through to the
        // offline fallback in the catch block.
        const data = await response.json().catch(() => ({} as Record<string, unknown>));
        const serverError = typeof data.error === 'string' ? data.error : '';
        const serverMessage = typeof data.message === 'string' ? data.message : '';
        if (
          response.status === 403 &&
          data.rescuerPending === true &&
          typeof data.docUploadToken === 'string' &&
          data.docUploadToken
        ) {
          return {
            email: typeof data.email === 'string' && data.email ? data.email : email,
            docUploadToken: data.docUploadToken,
            needsIdUpload: data.needsIdUpload === true,
            firstName: typeof data.firstName === 'string' ? data.firstName : '',
            lastName: typeof data.lastName === 'string' ? data.lastName : '',
            contactNumber: typeof data.contactNumber === 'string' ? data.contactNumber : '',
            message: serverMessage || serverError,
          };
        }
        if (response.status === 429) {
          // Lockout after too many attempts — prefer the human-readable message.
          setError(serverMessage || serverError || 'Too many login attempts. Please try again later.');
        } else {
          setError(serverError || serverMessage || 'Login failed.');
        }
        return null;
      }

      const data = await response.json();
      if (data.requiresVerification) {
        setPendingEmail(data.email);
        setDevCode(data.devCode);
        setAuthStep('verify_email');
        return null;
      }

      if (data.user?.role === 'rescuer' && data.user?.isRescuerVerified === false) {
        setError('Your account is pending admin verification before you can log in.');
        return null;
      }

      startSession(data.user, data.session);
      void rememberForOffline(email, password, role, data.user, data.session);
      return null;
    } catch (e) {
      // No connection: reopen a login this phone made online before.
      const offline = await tryOfflineLogin(email, password, role);
      if (offline.ok) {
        startSession(offline.user, offline.session);
        return null;
      }
      if (offline.message) {
        setError(offline.message);
        return null;
      }
      const found = findUserByEmail(email);
      if (found && found.passwordHash === sha256(password) && found.role === role) {
        if (found.role === 'rescuer' && found.isRescuerVerified === false) {
          setError('Your account is pending admin verification before you can log in.');
          return null;
        }
        setUser(toPublicUser(found));
        setSession(createSession(found));
        return null;
      }
      setError(
        e instanceof Error && e.name === 'AbortError'
          ? 'Login request timed out. Check your network and try again.'
          : 'No connection. This phone has not signed in to this account online yet, so it cannot sign in offline.'
      );
      return null;
    } finally {
      setLoading(false);
    }
  }

  async function verifyEmailCode(code: string): Promise<boolean> {
    setLoading(true);
    setError('');
    try {
      const response = await fetchWithTimeout(`${API_BASE_URL}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: pendingEmail, code })
      });

      if (!response.ok) {
        const data = await response.json();
        setError(data.error || 'Verification failed. Please try again.');
        return false;
      }

      const data = await response.json();
      setDevCode(null);

      // Backend returns 0/1 (or null for citizens), not a boolean.
      if (data.isRescuerVerified === false || data.isRescuerVerified === 0) {
        setError('Email verified. Your account is pending admin verification before you can log in.');
        setAuthStep('login');
        setPendingEmail('');
        return true;
      }

      if (data.user && data.session) {
        startSession(data.user, data.session);
      }
      setAuthStep('login');
      setPendingEmail('');
      return true;
    } catch (e) {
      setError('Connection error. Is the backend running?');
      return false;
    } finally {
      setLoading(false);
    }
  }

  async function resendVerificationCode(): Promise<boolean> {
    if (!pendingEmail) return false;
    setLoading(true);
    setError('');
    try {
      const response = await fetchWithTimeout(`${API_BASE_URL}/api/auth/resend-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: pendingEmail })
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error || 'Could not resend the verification email. Please try again.');
        return false;
      }
      return true;
    } catch {
      setError('Connection error. Could not resend the verification email.');
      return false;
    } finally {
      setLoading(false);
    }
  }

  async function verifyMfaCode(code: string): Promise<boolean> {
    setLoading(true);
    setError('');
    try {
      if (!code.trim() || code.trim().length !== 6) {
        setError('Please enter the 6-digit code from your authenticator.');
        return false;
      }
      // Fallback local support for MFA demo step
      const found = SESSION_USERS.find(u => u.email.toLowerCase() === pendingEmail.toLowerCase());
      if (found) {
        setUser(toPublicUser(found));
        setSession(createSession(found));
      }
      setAuthStep('login');
      setPendingEmail('');
      setDevCode(null);
      return true;
    } finally {
      setLoading(false);
    }
  }

  async function signUp(
    firstName: string,
    lastName: string,
    email: string,
    password: string,
    role: string,
    contactNumber: string,
    idType?: string,
    idNumber?: string,
    idFrontUri?: string,
    idBackUri?: string,
    middleName?: string
  ): Promise<SignUpResult | null> {
    setLoading(true);
    setError('');
    try {
      const policy = checkPasswordPolicy(password);
      if (policy.score < MIN_PASSWORD_SCORE) {
        setError('Password is too weak. Meet at least 4 of the 5 requirements.');
        return null;
      }

      const response = await fetchWithTimeout(`${API_BASE_URL}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          firstName,
          middleName,
          lastName,
          email,
          password,
          role,
          contactNumber,
          idType,
          idNumber,
          idFrontUri,
          idBackUri
        })
      });

      if (!response.ok) {
        const data = await response.json();
        setError(data.error || 'Registration failed.');
        return null;
      }

      const data = await response.json();
      setDevCode(null);
      // Rescuers get their email code only after admin approval, so they must
      // not land on the code screen yet (see beginEmailVerification).
      if (role !== 'rescuer') {
        setPendingEmail(data.email);
        setAuthStep('verify_email');
      }
      // Rescuer signups get a short-lived token that authorizes the ID
      // document upload on RescuerVerificationScreen.
      return {
        docUploadToken: typeof data.docUploadToken === 'string' ? data.docUploadToken : undefined,
      };
    } catch {
      setError('Connection error. Is the backend running?');
      return null;
    } finally {
      setLoading(false);
    }
  }

  async function requestPasswordReset(email: string): Promise<boolean> {
    setLoading(true);
    setError('');
    try {
      const response = await fetchWithTimeout(`${API_BASE_URL}/api/auth/request-reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email })
      });

      if (!response.ok) {
        const data = await response.json();
        setError(data.error || 'No account found for that email.');
        return false;
      }

      const data = await response.json();
      setDevCode(data.devCode);
      return true;
    } catch (e) {
      setError('Connection error. Is the backend running?');
      return false;
    } finally {
      setLoading(false);
    }
  }

  async function resetPassword(email: string, code: string, newPassword: string): Promise<boolean> {
    setLoading(true);
    setError('');
    try {
      const policy = checkPasswordPolicy(newPassword);
      if (policy.score < MIN_PASSWORD_SCORE) {
        setError('New password is too weak. Meet at least 4 of the 5 requirements.');
        return false;
      }

      const response = await fetchWithTimeout(`${API_BASE_URL}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code, newPassword })
      });

      if (!response.ok) {
        const data = await response.json();
        setError(data.error || 'Invalid or expired recovery code.');
        return false;
      }

      setDevCode(null);
      return true;
    } catch (e) {
      setError('Connection error. Is the backend running?');
      return false;
    } finally {
      setLoading(false);
    }
  }

  function getLockoutSecondsRemaining(email: string): number {
    const found = findUserByEmail(email);
    if (!found) return 0;
    clearLockoutIfNeeded(found);
    if (found.lockoutUntil && found.lockoutUntil > Date.now()) {
      return Math.ceil((found.lockoutUntil - Date.now()) / 1000);
    }
    return 0;
  }

  function logout(options?: { forgetOffline?: boolean }) {
    if (options?.forgetOffline && user?.id) void forgetOfflineLogin(user.id);
    void clearAuth();
    setUser(null);
    setSession(null);
    setError('');
    cancelPendingAuth();
  }

  function updateUser(updates: Partial<Pick<UserRecord, 'mfaEnabled' | 'mfaSecret'>>) {
    if (!user) return;
    const found = SESSION_USERS.find((u) => u.id === user.id);
    if (!found) return;
    Object.assign(found, updates);
    setUser(toPublicUser(found));
  }

  function applyProfile(updates: Partial<PublicUser>) {
    if (!user || !session) return;
    const merged: PublicUser = { ...user, ...updates, id: user.id, role: user.role };
    merged.name = [merged.firstName, merged.middleName, merged.lastName].filter(Boolean).join(' ').trim();
    setUser(merged);
    void saveAuth({ user: merged, session });
    void (async () => {
      try {
        const records = parseOfflineLogins(await loadJson<unknown>(OFFLINE_LOGINS_KEY));
        await saveJson(OFFLINE_LOGINS_KEY, updateRememberedUser(records, merged));
      } catch (e) {
        console.warn('Could not update the offline login', e);
      }
    })();
  }

  async function changePassword(currentPassword: string, newPassword: string): Promise<string> {
    if (!user || !session) throw new Error('Sign in again to change your password.');
    const result = await postPasswordChange(session.token, currentPassword, newPassword);
    // The old password must no longer open this phone offline.
    void rememberForOffline(user.email, newPassword, user.role, user, session);
    return result.message || 'Password changed.';
  }

  return (
    <AuthContext.Provider
      value={{
        user, session, restoring, loading, error, clearError,
        authStep, pendingEmail, devCode,
        login, signUp, logout, updateUser, applyProfile, changePassword,
        verifyEmailCode, resendVerificationCode,
        verifyMfaCode, cancelPendingAuth, beginEmailVerification,
        requestPasswordReset, resetPassword,
        getLockoutSecondsRemaining,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const FETCH_TIMEOUT_MS = 30000;

function fetchWithTimeout(url: string, options?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  return fetch(url, { ...options, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}
