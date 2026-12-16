// Registers this phone's push token with the backend for the signed-in account,
// and removes it on sign-out. Without Firebase in the build there is no token:
// nothing is registered and alerts work only while the app is running.
// No React Native imports, so it can be tested with plain `node --test`.

export const PUSH_REGISTRATION_KEY = 'zamboalert_push_registration';

const SEND_TIMEOUT_MS = 15_000;
const TOKEN_TIMEOUT_MS = 20_000;

export type PushSession = { userId: string; sessionToken: string };

/** The token the server last accepted, and for whom. */
export type PushRegistrationRecord = { v: 1; userId: string; token: string };

export interface PushRegistrationDeps {
  /** This phone's Expo push token. Rejects when there is none now (no Firebase, no internet). */
  getToken: () => Promise<string>;
  load: () => Promise<unknown>;
  save: (record: PushRegistrationRecord) => Promise<unknown>;
  clear: () => Promise<unknown>;
  baseUrl: string;
  platform: string;
  fetchFn: (url: string, init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  }) => Promise<{ status: number }>;
}

export function parsePushRegistration(raw: unknown): PushRegistrationRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<PushRegistrationRecord>;
  if (r.v !== 1 || typeof r.userId !== 'string' || !r.userId || typeof r.token !== 'string' || !r.token) return null;
  return { v: 1, userId: r.userId, token: r.token };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

export function createPushRegistration(deps: PushRegistrationDeps) {
  let session: PushSession | null = null;
  // Registered in this run of the app. The saved record only says that the
  // server had the token before: it may have lost it since (database reset).
  let registered = false;
  // The session whose registration waits in the queue, so it is queued once.
  let queuedFor: PushSession | null = null;
  let record: PushRegistrationRecord | null = null;
  // The token last sent, accepted or not: a reply can be lost.
  let lastToken: string | null = null;
  const loaded = deps.load().then(
    (raw) => { record = parsePushRegistration(raw); },
    () => undefined,
  );
  // One request at a time, in order: the removal for one account can never
  // overtake the registration for the next.
  let tail: Promise<void> = loaded;

  function run(task: () => Promise<void>): Promise<void> {
    tail = tail.then(task).catch(() => undefined);
    return tail;
  }

  async function forget() {
    if (!record) return;
    record = null;
    await deps.clear();
  }

  /** The HTTP status, or null when the server gave no answer. */
  async function send(method: 'PUT' | 'DELETE', sessionToken: string, body: object): Promise<number | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const { status } = await deps.fetchFn(`${deps.baseUrl}/api/push-token`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      return status;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function register(s: PushSession) {
    let token: string;
    try {
      token = await withTimeout(deps.getToken(), TOKEN_TIMEOUT_MS);
    } catch {
      return;
    }
    // Signed out, or another account signed in, while waiting for the token.
    if (session !== s) return;
    lastToken = token;
    if (record && record.token !== token) await forget();
    const status = await send('PUT', s.sessionToken, { token, platform: deps.platform });
    if (status !== null && status >= 200 && status < 300) {
      record = { v: 1, userId: s.userId, token };
      if (session === s) registered = true;
      await deps.save(record);
    } else if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      // Refused: no pushes for this account. Offline or a server error keeps
      // what the server accepted before.
      await forget();
    }
  }

  function start(s: PushSession): Promise<void> {
    if (queuedFor === s) return tail;
    queuedFor = s;
    return run(async () => {
      if (queuedFor === s) queuedFor = null;
      if (session === s) await register(s);
    });
  }

  return {
    /** Signed in with a session the server issued: registers the phone. */
    signedIn(next: PushSession): Promise<void> {
      session = next;
      registered = false;
      return start(next);
    },
    /** The app came back to the front: tries again if this run has not registered yet. */
    retry(): Promise<void> {
      return session && !registered ? start(session) : Promise.resolve();
    },
    /** The phone's push token changed. */
    tokenChanged(): Promise<void> {
      registered = false;
      return session ? start(session) : Promise.resolve();
    },
    /** Signed out: removes the phone from the account (best effort, do not wait for it). */
    signedOut(previous: PushSession): Promise<void> {
      if (session?.userId === previous.userId) {
        session = null;
        registered = false;
      }
      return run(async () => {
        const token = lastToken ?? record?.token ?? null;
        if (record?.userId === previous.userId) await forget();
        if (token) await send('DELETE', previous.sessionToken, { token });
      });
    },
    /** Whether the server sends this account's pushes to this phone. */
    async acceptedFor(userId: string): Promise<boolean> {
      await loaded;
      return session?.userId === userId && record?.userId === userId;
    },
  };
}
