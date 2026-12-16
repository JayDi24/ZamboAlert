/**
 * push.js — phone notifications through the Expo push service
 *
 * pushToUser / pushToAudience look up the phones in `push_tokens` and send in
 * the background: they return at once, never throw and are never awaited by a
 * request, so a push problem cannot fail or slow down an API call.
 *
 * The text passes through Expo and Google: never put a person's name, position
 * or phone number in it (a broadcast's own text is public). Token values are
 * never logged.
 */

const { db } = require('./database');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const PUSH_BATCH_SIZE = 100;        // Expo's limit of messages per request
const PUSH_TIMEOUT_MS = 10 * 1000;  // 10 s per batch
const PUSH_TOKEN_RE = /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{1,200}\]$/;

// NODE_ENV=test only: messages are recorded here instead of being sent.
const sentPush = [];

// Background sends still running, for pushIdle().
const pending = new Set();

function dbAll(sql, params) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
}

/** Text that is safe to log: Expo quotes the token in some of its errors. */
function withoutTokens(text) {
  return String(text).replace(/Expo(nent)?PushToken\[[^\]]*\]?/g, '[token]').slice(0, 200);
}

/** Runs `work` in the background. A failure is logged, never thrown. */
function inBackground(work) {
  const job = Promise.resolve()
    .then(work)
    .catch(e => console.warn('[Push] Failed:', withoutTokens(e && e.message)))
    .finally(() => pending.delete(job));
  pending.add(job);
}

/** Resolves when no push is being looked up or sent. For tests. */
async function pushIdle() {
  while (pending.size) await Promise.all(pending);
}

/**
 * Who may receive a push, as a condition on users `u`. Approval is read when
 * the push is sent, so a rescuer who lost approval stops receiving at once.
 */
const CITIZEN_SQL = "u.role='citizen'";
const APPROVED_RESCUER_SQL = "(u.role='rescuer' AND u.is_rescuer_verified=1)";
const AUDIENCE_SQL = {
  all: `(${CITIZEN_SQL} OR ${APPROVED_RESCUER_SQL})`,
  citizen: CITIZEN_SQL,
  rescuer: APPROVED_RESCUER_SQL,
};

/**
 * Sends `note` ({ title, body, channelId, data }) to every phone of one user
 * (users.id). Nothing happens without a user id (an SOS may have none).
 */
function pushToUser(userId, note) {
  if (userId === null || userId === undefined || userId === '') return;
  inBackground(() => pushToUsersWhere('u.id=?', [String(userId)], note));
}

/**
 * Sends `note` to an audience: 'all' (citizens and approved rescuers),
 * 'citizen' or 'rescuer' (approved ones only). `exceptUserId` (users.id) leaves
 * one account out, e.g. the rescuer who made a backup call.
 */
function pushToAudience(audience, note, { exceptUserId = null } = {}) {
  inBackground(() => {
    const who = AUDIENCE_SQL[audience];
    if (!who) throw new Error(`Unknown audience ${audience}`);
    return pushToUsersWhere(`${who} AND u.id IS NOT ?`,
      [exceptUserId === null || exceptUserId === undefined ? null : String(exceptUserId)], note);
  });
}

async function pushToUsersWhere(where, params, { title, body, channelId, data }) {
  const rows = await dbAll(
    `SELECT t.token FROM push_tokens t JOIN users u ON u.id = t.user_id WHERE ${where}`, params);
  const messages = rows.map(r => ({
    to: r.token, title, body, sound: 'default', priority: 'high', channelId, data,
  }));
  // Test mode: capture instead of sending (never contacts Expo)
  if (process.env.NODE_ENV === 'test') {
    sentPush.push(...messages);
    return;
  }
  await deliverPush(messages);
}

/**
 * Posts messages to Expo, 100 at a time, and forgets the phones Expo says no
 * longer have the app. A failed batch is logged and the next one is still sent.
 */
async function deliverPush(messages, { timeoutMs = PUSH_TIMEOUT_MS } = {}) {
  for (let i = 0; i < messages.length; i += PUSH_BATCH_SIZE) {
    const batch = messages.slice(i, i + PUSH_BATCH_SIZE);
    try {
      await deliverBatch(batch, timeoutMs);
    } catch (e) {
      console.warn(`[Push] Batch of ${batch.length} failed:`, withoutTokens(e && e.message));
    }
  }
}

async function deliverBatch(batch, timeoutMs) {
  const resp = await fetch(EXPO_PUSH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(batch),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`Expo answered ${resp.status}`);

  // One ticket per message, in the same order.
  const { data } = await resp.json();
  const tickets = Array.isArray(data) ? data : [];
  const gone = [];
  const errors = {};
  batch.forEach((message, i) => {
    const ticket = tickets[i];
    if (ticket && ticket.status === 'ok') return;
    const code = (ticket && ticket.details && ticket.details.error) || 'no ticket';
    errors[code] = (errors[code] || 0) + 1;
    if (code === 'DeviceNotRegistered') gone.push(message.to);
  });
  for (const [code, count] of Object.entries(errors)) {
    console.warn(`[Push] ${count} of ${batch.length} not sent: ${withoutTokens(code)}`);
  }
  if (gone.length) {
    await dbAll(`DELETE FROM push_tokens WHERE token IN (${gone.map(() => '?').join(',')})`, gone);
  }
}

module.exports = { PUSH_TOKEN_RE, pushToUser, pushToAudience, deliverPush, pushIdle, sentPush };
