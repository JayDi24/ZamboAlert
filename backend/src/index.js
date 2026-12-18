/**
 * ZamboAlert Unified Backend — index.js
 *
 * Single Express server on PORT (default 3000) that replaces BOTH:
 *   - backend/src/index.js  (root backend: LoRa gateway telemetry, mobile auth)
 *   - zamboalert-web/backend/server.js  (web backend: SQLite admin CRUD)
 *
 * Auth strategy:
 *   - Mobile app (citizen / rescuer): SHA-256 password hash, session token
 *   - Web dashboard (barangay_official): bcrypt password, JWT + 2FA flow
 *
 * Database: SQLite (backend/src/zamboalert.db)
 * Live telemetry: hardware pods in an in-memory array in database.js (reset on
 * restart); citizen phone SOS in the citizen_sos table (survives restarts)
 */

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const nodemailer = require('nodemailer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { db, ready: dbReady, podTelemetry } = require('./database');
const { PUSH_TOKEN_RE, pushToUser, pushToAudience, sentPush } = require('./push');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const IS_TEST = process.env.NODE_ENV === 'test';
// NODE_ENV=test only: sendMail records messages here instead of sending them.
const sentMail = [];
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('FATAL: JWT_SECRET is not set. Add it to backend/.env (or the Render env vars).');
  process.exit(1);
}
const VERIFICATION_CODE_TTL_MS = 10 * 60 * 1000;   // 10 min
const TWO_FA_TTL_MS            = 5 * 60 * 1000;    // 5 min
const PASSWORD_RESET_TTL_MS    = 15 * 60 * 1000;   // 15 min (matches email text)
const DOC_UPLOAD_TOKEN_TTL_MS  = 24 * 60 * 60 * 1000; // 24 h
const LOCKOUT_MS               = 15 * 60 * 1000;   // 15 min
const MAX_CODE_ATTEMPTS        = 5;   // wrong guesses per email/2FA/reset code
const MAX_LOGIN_FAILURES       = 5;   // wrong passwords before lockout
const MAX_2FA_RESENDS          = 3;   // resends per password-verified 2FA challenge
const DASHBOARD_SESSION_MS     = 60 * 60 * 1000;            // 1 h dashboard JWT
const TRUSTED_DEVICE_TTL_MS    = 30 * 24 * 60 * 60 * 1000;  // 30 days, never extended
// Citizen SOS: no heartbeat for 10 min = stale (no virtual pod on the map).
const CITIZEN_SOS_TTL_MS       = 10 * 60 * 1000;   // 10 min
const CITIZEN_SOS_LIST_MS      = 24 * 60 * 60 * 1000; // 24 h: open SOS stay in GET /api/sos
const CITIZEN_SOS_RESOLVED_MS  = 60 * 60 * 1000;   // 60 min: resolved SOS stay in GET /api/sos
const POD_TTL_MS              = 90 * 1000;         // 90 s
// A rescuer is online while their app reported within this window (location_updated_at).
const RESCUER_ONLINE_MS       = 60 * 1000;         // 60 s
// A rescuer's own SOS pick (targetSosId) shows on the dashboard only while the
// phone sent it within this long (the app sends it at least every 15 s).
const RESCUER_TARGET_FRESH_MS = 90 * 1000;         // 90 s
const TARGET_SOS_ID_MAX_LEN   = 64;
// Rescuer location fixes: older than this are refused; a phone clock further
// ahead than the skew is replaced by the server time.
const LOCATION_MAX_AGE_MS     = 10 * 60 * 1000;    // 10 min
const LOCATION_FUTURE_SKEW_MS = 30 * 1000;         // 30 s
// Oldest buffered packet a gateway may deliver (its `ageMs`).
const TELEMETRY_MAX_AGE_MS    = 10 * 60 * 1000;    // 10 min
// A pod takes turns naming each SOS phone it hears (one per packet, each
// repeated every few seconds). A name not repeated for this long is gone.
const POD_VICTIM_TTL_MS       = 30 * 1000;         // 30 s
// The phone sends an SOS heartbeat every 60 s. Silent for this long, its SOS is
// judged by the pods that hear its beacon instead (see beaconTurnedOff).
const SOS_PHONE_SILENT_MS     = 3 * 60 * 1000;     // 3 min
// A gateway asks GET /api/gateway/config every 15 s; three missed checks = offline.
const GATEWAY_ONLINE_WINDOW_MS = 45 * 1000;
const DISASTER_TYPES = new Set(['earthquake', 'flood', 'landslide']);
// Backup calls: closed by themselves after this long; a call made without
// signal may reach the server this much later (its `ageMs`).
const BACKUP_CALL_TTL_MS      = 12 * 60 * 60 * 1000; // 12 h
const BACKUP_MAX_AGE_MS       = 24 * 60 * 60 * 1000; // 24 h

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// CORS — wide open (LAN + cloud usage)
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Gateway-Key, X-Admin-Key');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Expose-Headers', 'Content-Disposition'); // CSV export filenames
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Serve legacy admin public dashboard (hardware dashboard page)
app.use(express.static(path.join(__dirname, '../public')));

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Custom SHA-256 (mobile app password hashing — keeps mobile compatibility) */
function sha256(ascii) {
  function rightRotate(value, amount) {
    return (value >>> amount) | (value << (32 - amount));
  }
  const hash = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106bb041,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  let asciiLength = ascii.length;
  let words = [];
  for (let i = 0; i < asciiLength; i++) words[i >> 2] |= ascii.charCodeAt(i) << (24 - (i % 4) * 8);
  words[asciiLength >> 2] |= 0x80 << (24 - (asciiLength % 4) * 8);
  let wordCount = ((asciiLength + 8) >> 6) * 16 + 16;
  while (words.length < wordCount) words.push(0);
  words[wordCount - 1] = asciiLength * 8;
  for (let i = 0; i < wordCount; i += 16) {
    let w = [];
    for (let j = 0; j < 16; j++) w[j] = words[i + j];
    for (let j = 16; j < 64; j++) {
      let s0 = rightRotate(w[j-15], 7) ^ rightRotate(w[j-15], 18) ^ (w[j-15] >>> 3);
      let s1 = rightRotate(w[j-2], 17) ^ rightRotate(w[j-2], 19) ^ (w[j-2] >>> 10);
      w[j] = (w[j-16] + s0 + w[j-7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let j = 0; j < 64; j++) {
      let S1 = rightRotate(e,6) ^ rightRotate(e,11) ^ rightRotate(e,25);
      let ch = (e & f) ^ (~e & g);
      let temp1 = (h + S1 + ch + K[j] + w[j]) | 0;
      let S0 = rightRotate(a,2) ^ rightRotate(a,13) ^ rightRotate(a,22);
      let maj = (a & b) ^ (a & c) ^ (b & c);
      let temp2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    hash[0] = (hash[0]+a)|0; hash[1] = (hash[1]+b)|0;
    hash[2] = (hash[2]+c)|0; hash[3] = (hash[3]+d)|0;
    hash[4] = (hash[4]+e)|0; hash[5] = (hash[5]+f)|0;
    hash[6] = (hash[6]+g)|0; hash[7] = (hash[7]+h)|0;
  }
  return hash.map(v => { let h = (v>>>0).toString(16); return '00000000'.substring(h.length) + h; }).join('');
}

function generateCode() {
  return crypto.randomInt(100000, 1000000).toString();
}

function validNumber(v, min, max) {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

/** Constant-time comparison of two hex digests (false if either is missing). */
function hashesEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** Short, collision-resistant id for a citizen phone: 8 uppercase hex chars of sha256(clientId). */
function sosShortId(clientId) {
  return crypto.createHash('sha256').update(clientId).digest('hex').slice(0, 8).toUpperCase();
}

/** Node id of the virtual "CITIZEN-APP-GATEWAY" pod that mirrors a phone SOS. */
function virtualPodNodeId(clientId) {
  return crypto.createHash('md5').update(clientId).digest('hex').slice(0, 6).toUpperCase();
}

function minutesUntil(ts) {
  return Math.max(1, Math.ceil((Number(ts) - Date.now()) / 60000));
}

/**
 * Counts one wrong password for a user; the MAX_LOGIN_FAILURES-th starts a
 * lockout and resets the counter. Returns the lockout end time if the account
 * is now locked, else null.
 */
async function recordWrongPassword(userId) {
  await dbRun(
    `UPDATE users SET
       lockout_until = CASE WHEN COALESCE(failed_attempts,0)+1 >= ? THEN ? ELSE lockout_until END,
       failed_attempts = CASE WHEN COALESCE(failed_attempts,0)+1 >= ? THEN 0 ELSE COALESCE(failed_attempts,0)+1 END
     WHERE id=?`,
    [MAX_LOGIN_FAILURES, Date.now() + LOCKOUT_MS, MAX_LOGIN_FAILURES, userId]
  );
  const after = await dbGet('SELECT lockout_until FROM users WHERE id=?', [userId]);
  return after && after.lockout_until && Number(after.lockout_until) > Date.now() ? after.lockout_until : null;
}

function lockoutMessage(lockoutUntil) {
  const n = minutesUntil(lockoutUntil);
  return `Too many failed sign-in attempts. Try again in ${n} minute${n === 1 ? '' : 's'}.`;
}

const OFFICIAL_PENDING_MSG = 'Your barangay official account is waiting for approval by an administrator.';
const RESCUER_PENDING_MSG = 'Your rescuer account is pending verification by the admin dashboard.';

/** True only for an official explicitly marked unapproved (0); NULL/legacy rows count as approved. */
function isOfficialPending(user) {
  return user.official_approved !== null && user.official_approved !== undefined && Number(user.official_approved) === 0;
}

// Promise wrappers over the callback sqlite3 API
function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => db.get(sql, params, (err, row) => err ? reject(err) : resolve(row)));
}
function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => db.run(sql, params, function (err) { err ? reject(err) : resolve(this); }));
}
function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows)));
}

/**
 * Count one wrong guess against the code currently stored in `codeCol`
 * (atomically, and only if that code is still the current one). If the count
 * reaches MAX_CODE_ATTEMPTS the code is cleared. Returns true when the code was
 * burned (caller should answer 429).
 */
async function countWrongGuess(userId, codeCol, expiresCol, attemptsCol, storedHash) {
  await dbRun(`UPDATE users SET ${attemptsCol}=COALESCE(${attemptsCol},0)+1 WHERE id=? AND ${codeCol}=?`, [userId, storedHash]);
  const row = await dbGet(`SELECT ${attemptsCol} AS n FROM users WHERE id=?`, [userId]);
  if ((Number(row && row.n) || 0) >= MAX_CODE_ATTEMPTS) {
    await dbRun(`UPDATE users SET ${codeCol}=NULL, ${expiresCol}=NULL, ${attemptsCol}=0 WHERE id=? AND ${codeCol}=?`, [userId, storedHash]);
    return true;
  }
  return false;
}

// ── Email helpers ─────────────────────────────────────────────────────────────

function getTransporter() {
  const gmailUser = process.env.GMAIL_USER;
  const gmailPass = (process.env.GMAIL_APP_PASSWORD || process.env.GMAIL_PASSWORD || '').replace(/\s/g, '');
  if (gmailUser && gmailPass) {
    const port = parseInt(process.env.SMTP_PORT || '465');
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port,
      secure: port === 465,
      auth: { user: gmailUser, pass: gmailPass },
      family: 4,
      connectionTimeout: 7000,
      greetingTimeout: 7000,
      socketTimeout: 12000,
      tls: { rejectUnauthorized: false },
    });
  }
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    const port = parseInt(process.env.SMTP_PORT || '587');
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: process.env.SMTP_SECURE === 'true' || port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      family: 4,
      connectionTimeout: 7000,
      greetingTimeout: 7000,
      socketTimeout: 12000,
      tls: { rejectUnauthorized: false },
    });
  }
  return null;
}

async function sendMail(to, subject, text, html, code = null) {
  // 0. Test mode: capture instead of sending (never contacts a provider)
  if (IS_TEST) {
    // `sentMail.failing` stands in for a provider outage; the code is still
    // recorded, as the console fallback below would print it.
    sentMail.push({ to, subject, text, code, failed: Boolean(sentMail.failing) });
    return !sentMail.failing;
  }

  // 1. Resend API (HTTPS — immune to SMTP port blocking)
  if (process.env.RESEND_API_KEY) {
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.RESEND_FROM || 'ZamboAlert <onboarding@resend.dev>', to: [to], subject, text, html }),
      });
      if (resp.ok) { console.log(`[Resend] Email sent to ${to}`); return true; }
      console.warn('[Resend] Error:', await resp.text());
    } catch (e) { console.warn('[Resend] Failed:', e.message); }
  }

  // 2. Brevo API (HTTPS)
  if (process.env.BREVO_API_KEY) {
    try {
      const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sender: { name: 'ZamboAlert Security', email: process.env.BREVO_FROM_EMAIL || process.env.GMAIL_USER || 'admin@zamboalert.com' },
          to: [{ email: to }], subject, textContent: text, htmlContent: html,
        }),
      });
      if (resp.ok) { console.log(`[Brevo] Email sent to ${to}`); return true; }
      console.warn('[Brevo] Error:', await resp.text());
    } catch (e) { console.warn('[Brevo] Failed:', e.message); }
  }

  // 3. Mailjet API (HTTPS). Render's free plan blocks outgoing SMTP ports,
  // so SMTP below times out there.
  if (process.env.MAILJET_API_KEY && process.env.MAILJET_SECRET_KEY) {
    const from = process.env.MAILJET_FROM_EMAIL || process.env.GMAIL_USER;
    try {
      const auth = Buffer.from(`${process.env.MAILJET_API_KEY}:${process.env.MAILJET_SECRET_KEY}`).toString('base64');
      const resp = await fetch('https://api.mailjet.com/v3.1/send', {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          Messages: [{
            From: { Email: from, Name: process.env.SMTP_FROM_NAME || 'ZamboAlert Security' },
            To: [{ Email: to }],
            Subject: subject, TextPart: text, HTMLPart: html,
          }],
        }),
      });
      const body = await resp.text();
      let status = null;
      try { status = JSON.parse(body).Messages[0].Status; } catch { /* not the expected JSON */ }
      if (resp.ok && status === 'success') { console.log(`[Mailjet] Email sent to ${to} from ${from}`); return true; }
      console.warn(`[Mailjet] Error from ${from}:`, body);
    } catch (e) { console.warn('[Mailjet] Failed:', e.message); }
  }

  // 4. Nodemailer SMTP fallback
  const transporter = getTransporter();
  const fromEmail = process.env.GMAIL_USER || process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER || 'no-reply@zamboalert.com';
  const fromName = process.env.SMTP_FROM_NAME || 'ZamboAlert Security';
  if (transporter) {
    try {
      const info = await transporter.sendMail({ from: `"${fromName}" <${fromEmail}>`, to, subject, text, html });
      // Host, sender and the server's reply show which account and service
      // really took the message, to trace mail that is accepted but never arrives.
      const host = transporter.options && transporter.options.host;
      const rejected = info.rejected && info.rejected.length ? ` | rejected: ${info.rejected.join(', ')}` : '';
      console.log(`[SMTP ${host}] Email sent to ${to} from ${fromEmail} | ${info.response}${rejected}`);
      return true;
    } catch (err) {
      console.error(`[SMTP ${transporter.options && transporter.options.host}] Failed from ${fromEmail}: ${err.message}`);
      if (code && !IS_PROD) console.log(`>>> FALLBACK CODE for ${to}: ${code} <<<`);
      return false;
    }
  }
  console.log(`[No mailer configured] Email to: ${to}${code && !IS_PROD ? ` | code: ${code}` : ''}`);
  return false;
}

function verificationEmailHtml(username, code, expiryMinutes = 10) {
  return `<div style="font-family:sans-serif;padding:20px;border:1px solid #f1f1f1;border-radius:8px;max-width:500px;margin:auto;">
    <h2 style="color:#b91c1c;text-align:center;">ZamboAlert Security</h2>
    <p>Hello <strong>${username}</strong>,</p>
    <p>Your email verification code is:</p>
    <div style="font-size:24px;font-weight:bold;text-align:center;padding:15px;background:#fef2f2;border:1px dashed #f87171;color:#b91c1c;margin:20px 0;border-radius:4px;letter-spacing:4px;">${code}</div>
    <p style="font-size:12px;color:#6b7280;text-align:center;">Expires in ${expiryMinutes} minutes.</p>
  </div>`;
}

function rescuerApprovedEmailHtml(username, code) {
  return `<div style="font-family:sans-serif;padding:20px;border:1px solid #f1f1f1;border-radius:8px;max-width:500px;margin:auto;">
    <h2 style="color:#b91c1c;text-align:center;">ZamboAlert Security</h2>
    <p>Hello <strong>${username}</strong>,</p>
    <p>Your ZamboAlert rescuer account was approved by the barangay admin. Enter this code in the ZamboAlert app to finish signing in:</p>
    <div style="font-size:24px;font-weight:bold;text-align:center;padding:15px;background:#fef2f2;border:1px dashed #f87171;color:#b91c1c;margin:20px 0;border-radius:4px;letter-spacing:4px;">${code}</div>
    <p style="font-size:12px;color:#6b7280;text-align:center;">Expires in 10 minutes.</p>
  </div>`;
}

function twoFaEmailHtml(username, code) {
  return `<div style="font-family:sans-serif;padding:20px;border:1px solid #f1f1f1;border-radius:8px;max-width:500px;margin:auto;">
    <h2 style="color:#b91c1c;text-align:center;">ZamboAlert 2FA Security</h2>
    <p>Hello <strong>${username}</strong>,</p>
    <p>Your 2-Factor login code is:</p>
    <div style="font-size:24px;font-weight:bold;text-align:center;padding:15px;background:#fef2f2;border:1px dashed #f87171;color:#b91c1c;margin:20px 0;border-radius:4px;letter-spacing:4px;">${code}</div>
    <p style="font-size:12px;color:#6b7280;text-align:center;">Expires in 5 minutes.</p>
  </div>`;
}

// ── Dashboard session & trusted browsers ──────────────────────────────────────

/** Response body that signs an official into the web dashboard. */
function buildDashboardSession(user) {
  const name = `${user.first_name} ${user.last_name}`.trim();
  const token = jwt.sign(
    { sub: name, email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: Math.floor(DASHBOARD_SESSION_MS / 1000) }
  );
  return {
    success: true, message: 'Login successful.', token,
    user: name, expiry: Date.now() + DASHBOARD_SESSION_MS,
  };
}

const hashDeviceToken = token => crypto.createHash('sha256').update(token).digest('hex');

/**
 * Remembers a browser that just passed the 2FA code and returns its token, or
 * undefined if it could not be saved (sign-in must still succeed then).
 */
async function trustDevice(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  try {
    await dbRun('DELETE FROM trusted_devices WHERE user_id=? AND expires_at<=?', [userId, Date.now()]);
    await dbRun('INSERT INTO trusted_devices (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
      [hashDeviceToken(token), userId, Date.now() + TRUSTED_DEVICE_TTL_MS]);
    return token;
  } catch (e) {
    console.error('Could not remember this browser:', e.message);
    return undefined;
  }
}

/** True only for an unexpired token issued to this user. Errors mean "ask for a code". */
async function isTrustedDevice(userId, token) {
  if (typeof token !== 'string' || !token) return false;
  try {
    const row = await dbGet(
      'SELECT 1 AS found FROM trusted_devices WHERE token_hash=? AND user_id=? AND expires_at>?',
      [hashDeviceToken(token), userId, Date.now()]
    );
    return Boolean(row);
  } catch (e) {
    console.error('Could not check the remembered browser:', e.message);
    return false;
  }
}

// ── Middleware: Web dashboard session guard ───────────────────────────────────
// Requires the JWT issued by POST /api/auth/verify-2fa, sent as
// "Authorization: Bearer <token>". Only dashboard roles may pass.
const DASHBOARD_ROLES = new Set(['barangay_official', 'admin']);
function requireOfficial(req, res, next) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.get('Authorization') || '');
  if (!match) {
    return res.status(401).json({ error: 'Sign in required.', message: 'Sign in required.' });
  }
  let payload;
  try {
    payload = jwt.verify(match[1], JWT_SECRET);
  } catch (e) {
    const message = e.name === 'TokenExpiredError' ? 'Session expired. Please sign in again.' : 'Invalid session. Please sign in again.';
    return res.status(401).json({ error: message, message });
  }
  // Mobile session JWTs (kind: 'mobile') never grant dashboard access.
  if (payload.kind === 'mobile' || !DASHBOARD_ROLES.has(payload.role)) {
    return res.status(403).json({ error: 'This account cannot use the dashboard.', message: 'This account cannot use the dashboard.' });
  }
  req.official = payload;
  next();
}

// ── Middleware: Rescuer mobile session guard ──────────────────────────────────
// Requires the mobile session JWT from buildSession(), sent as
// "Authorization: Bearer <token>". Only verified-login rescuers may pass, and
// the account must still exist and be approved (a deleted or un-approved
// rescuer's 7-day token stops working immediately).
async function requireRescuer(req, res, next) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.get('Authorization') || '');
  if (!match) {
    return res.status(401).json({ message: 'Sign in required.' });
  }
  let payload;
  try {
    payload = jwt.verify(match[1], JWT_SECRET);
  } catch (e) {
    const message = e.name === 'TokenExpiredError' ? 'Session expired. Please sign in again.' : 'Invalid session. Please sign in again.';
    return res.status(401).json({ message });
  }
  if (payload.kind !== 'mobile' || payload.role !== 'rescuer') {
    return res.status(401).json({ message: 'Rescuer session required.' });
  }
  // Look up by user id, so a token from a deleted account is refused even if
  // the same email has registered again (the new account gets a new id).
  let account;
  try {
    account = await dbGet("SELECT is_rescuer_verified FROM users WHERE id=? AND role='rescuer'", [String(payload.userId)]);
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
  if (!account || account.is_rescuer_verified !== 1) {
    return res.status(401).json({ message: 'This rescuer account was removed or is no longer approved. Please sign in again.' });
  }
  req.mobileUser = payload;
  next();
}

// ── Middleware: Citizen mobile session guard ──────────────────────────────────
// Requires the mobile session JWT of a citizen whose account still exists.
// Sending an SOS needs a real account so the dashboard sees a real name and a
// deleted account cannot keep raising alerts. Sets req.mobileUser and
// req.citizenAccount (first/last name for the SOS).
async function requireCitizen(req, res, next) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.get('Authorization') || '');
  if (!match) {
    return res.status(401).json({ message: 'Sign in required.' });
  }
  let payload;
  try {
    payload = jwt.verify(match[1], JWT_SECRET);
  } catch (e) {
    const message = e.name === 'TokenExpiredError' ? 'Session expired. Please sign in again.' : 'Invalid session. Please sign in again.';
    return res.status(401).json({ message });
  }
  if (payload.kind !== 'mobile' || payload.role !== 'citizen') {
    return res.status(401).json({ message: 'Citizen session required.' });
  }
  let account;
  try {
    account = await dbGet("SELECT id, first_name, last_name FROM users WHERE id=? AND role='citizen'", [String(payload.userId)]);
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
  if (!account) {
    return res.status(401).json({ message: 'This account was removed. Please sign in again.' });
  }
  req.mobileUser = payload;
  req.citizenAccount = account;
  next();
}

// GET /api/citizens/me/session — the citizen app calls this after restoring a
// saved login, to find out that the token or account is no longer valid
// (requireCitizen answers 401), so it can ask the user to sign in again.
app.get('/api/citizens/me/session', requireCitizen, (req, res) => {
  res.json({ active: true });
});

// ── Middleware: Live data reader guard ────────────────────────────────────────
// Live SOS positions are personal data, so only the dashboard (official JWT)
// and approved rescuers may read them. The token is decoded once here to pick
// the right guard; that guard then applies its own full checks.
function requireReader(req, res, next) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.get('Authorization') || '');
  if (!match) {
    return res.status(401).json({ error: 'Sign in required.', message: 'Sign in required.' });
  }
  let payload;
  try {
    payload = jwt.verify(match[1], JWT_SECRET);
  } catch (e) {
    const message = e.name === 'TokenExpiredError' ? 'Session expired. Please sign in again.' : 'Invalid session. Please sign in again.';
    return res.status(401).json({ error: message, message });
  }
  if (payload.kind === 'mobile' && payload.role === 'rescuer') return requireRescuer(req, res, next);
  if (payload.kind !== 'mobile' && DASHBOARD_ROLES.has(payload.role)) return requireOfficial(req, res, next);
  const message = 'This account cannot view live SOS data.';
  return res.status(403).json({ error: message, message });
}

// ── Middleware: Broadcast inbox guard ─────────────────────────────────────────
// Broadcasts reach approved rescuers and citizens on their phones. Each role
// keeps its own full account check (requireRescuer / requireCitizen).
function requireBroadcastInbox(req, res, next) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.get('Authorization') || '');
  if (!match) {
    return res.status(401).json({ message: 'Sign in required.' });
  }
  let payload;
  try {
    payload = jwt.verify(match[1], JWT_SECRET);
  } catch (e) {
    const message = e.name === 'TokenExpiredError' ? 'Session expired. Please sign in again.' : 'Invalid session. Please sign in again.';
    return res.status(401).json({ message });
  }
  if (payload.kind === 'mobile' && payload.role === 'rescuer') return requireRescuer(req, res, next);
  if (payload.kind === 'mobile' && payload.role === 'citizen') return requireCitizen(req, res, next);
  return res.status(403).json({ message: 'Only citizens and rescuers have a broadcast inbox.' });
}

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 1: LoRa Gateway Telemetry (Hardware Pods)
// ══════════════════════════════════════════════════════════════════════════════

// MeshPacket.disasterType codes (ZA_DISASTER_* in firmware mesh_packet.h).
const POD_DISASTER_TYPES = { 1: 'earthquake', 2: 'flood', 3: 'landslide' };

// Last contact from a hardware gateway, for the dashboard's online/offline
// status. In memory like podTelemetry, so it resets on restart.
// { lastSeenAt, gatewayId, wifiSsid, configVersion, via: 'wifi' | 'usb' }
let gatewayLastSeen = null;

function noteGatewaySeen(update) {
  const merged = { ...(gatewayLastSeen || {}) };
  for (const [k, v] of Object.entries(update)) {
    if (v !== undefined && v !== null && v !== '') merged[k] = v;
  }
  merged.lastSeenAt = new Date().toISOString();
  gatewayLastSeen = merged;
}

function gatewayStatusForDashboard() {
  if (!gatewayLastSeen) return null;
  const ageMs = Date.now() - Date.parse(gatewayLastSeen.lastSeenAt);
  return {
    online: ageMs <= GATEWAY_ONLINE_WINDOW_MS,
    lastSeenAt: gatewayLastSeen.lastSeenAt,
    gatewayId: gatewayLastSeen.gatewayId || null,
    wifiSsid: gatewayLastSeen.wifiSsid || null,
    configVersion: Number.isFinite(gatewayLastSeen.configVersion) ? gatewayLastSeen.configVersion : null,
    via: gatewayLastSeen.via || null,
  };
}

function ingestTelemetryPacket(rawBody) {
  const body = rawBody || {};
  const nodeId = typeof body.nodeId === 'string' ? body.nodeId.toUpperCase() : '';
  const gatewayId = typeof body.gatewayId === 'string' ? body.gatewayId : '';
  const fix = body.fix === true;
  const valid =
    /^[0-9A-F]{1,8}$/.test(nodeId) &&
    gatewayId.length > 0 && gatewayId.length <= 40 &&
    Number.isInteger(body.seq) && body.seq >= 0 && body.seq <= 4294967295 &&
    [0, 1].includes(body.msgType) &&
    typeof body.fix === 'boolean' &&
    (!fix || (validNumber(body.lat, -90, 90) && validNumber(body.lng, -180, 180))) &&
    validNumber(body.gatewayLat, -90, 90) && validNumber(body.gatewayLng, -180, 180) &&
    Number.isInteger(body.sats) && body.sats >= 0 && body.sats <= 255 &&
    Number.isInteger(body.bleVictims) && body.bleVictims >= 0 && body.bleVictims <= 255 &&
    Number.isInteger(body.nearestRssi) && body.nearestRssi >= -127 && body.nearestRssi <= 0 &&
    typeof body.nearestVictimId === 'string' && /^[A-Za-z0-9_]{0,8}$/.test(body.nearestVictimId) &&
    Number.isInteger(body.victimStatus) && body.victimStatus >= 0 && body.victimStatus <= 255 &&
    Number.isInteger(body.hopCount) && body.hopCount >= 0 && body.hopCount <= 255 &&
    Number.isInteger(body.uptime) && body.uptime >= 0 && body.uptime <= 4294967295 &&
    Number.isInteger(body.loraRssi) && body.loraRssi >= -164 && body.loraRssi <= 10 &&
    validNumber(body.loraSnr, -50, 50) &&
    // Optional: older gateways do not send it.
    (body.disasterType === undefined ||
      (Number.isInteger(body.disasterType) && body.disasterType >= 0 && body.disasterType <= 255)) &&
    // Optional: the pod that last re-broadcast the packet. Absent when the packet
    // came straight from its origin pod, or from a gateway/pod on older firmware.
    (body.relayerId === undefined ||
      (typeof body.relayerId === 'string' && /^[0-9A-Fa-f]{1,8}$/.test(body.relayerId))) &&
    // Optional: how long the gateway held the packet before this post (it
    // buffers while Wi-Fi or the server is down). Absent = received just now.
    (body.ageMs === undefined ||
      (Number.isInteger(body.ageMs) && body.ageMs >= 0 && body.ageMs <= TELEMETRY_MAX_AGE_MS));

  if (!valid) return null;

  // A buffered packet keeps the time the gateway heard it, so a late delivery
  // never shows an old position as fresh (and falls out of POD_TTL_MS on time).
  const receivedAtMs = Date.now() - (body.ageMs || 0);
  const receivedAt = new Date(receivedAtMs).toISOString();
  // Optional (newer pods/gateways): the named phone's own GPS from its beacon,
  // and the pod's GPS HDOP. A bad value is dropped, never the whole packet.
  const victimPos = body.nearestVictimId ? optionalVictimPosition(body) : null;
  const hdop = validNumber(body.hdop, 0, 99.9) ? body.hdop : null;
  const report = {
    nodeId, gatewayId, seq: body.seq, msgType: body.msgType, fix,
    lat: fix ? body.lat : null, lng: fix ? body.lng : null,
    gatewayLat: body.gatewayLat, gatewayLng: body.gatewayLng,
    sats: body.sats, bleVictims: body.bleVictims,
    nearestRssi: body.nearestRssi, nearestVictimId: body.nearestVictimId,
    victimStatus: body.victimStatus, hopCount: body.hopCount,
    uptime: body.uptime, loraRssi: body.loraRssi, loraSnr: body.loraSnr,
    // SOS button the nearest phone pressed (from its BLE beacon); null if unknown.
    disasterType: POD_DISASTER_TYPES[body.disasterType] || null,
    relayerId: body.relayerId === undefined ? null : body.relayerId.toUpperCase(),
    hdop,
    victimLat: victimPos ? victimPos.lat : null,
    victimLng: victimPos ? victimPos.lng : null,
    victimAccuracy: victimPos ? victimPos.accuracy : null,
    receivedAt,
  };
  const idx = podTelemetry.findIndex(p => p.nodeId === nodeId);
  if (idx === -1) {
    report.victims = mergePodVictims([], report, receivedAtMs);
    podTelemetry.push(report);
  } else if (Date.parse(podTelemetry[idx].receivedAt) <= receivedAtMs) {
    report.victims = mergePodVictims(podTelemetry[idx].victims || [], report, receivedAtMs);
    podTelemetry[idx] = report;
  }
  // else: a late buffered packet older than the one already stored; keep the newer.
  return report;
}

/**
 * The named phone's position from a packet ({ lat, lng, accuracy }), or null
 * when absent or invalid (out of range, or 0,0 = a beacon with no GPS fix).
 * accuracy (metres) is null when absent or invalid.
 */
function optionalVictimPosition(body) {
  const { victimLat: lat, victimLng: lng, victimAccuracy: acc } = body;
  if (!validNumber(lat, -90, 90) || !validNumber(lng, -180, 180)) return null;
  if (lat === 0 && lng === 0) return null;
  return { lat, lng, accuracy: validNumber(acc, 0, 10000) ? acc : null };
}

/**
 * Every SOS phone a pod hears, built up packet by packet: each packet names one
 * phone (nearestVictimId), and the pod takes turns through all of them.
 * - bleVictims 0: the pod hears nobody now, so the list empties.
 * - a named packet adds or refreshes that name, with the phone's position when
 *   the packet carries one; without one, the last known position (and its
 *   locatedAt) stays while the name is still within POD_VICTIM_TTL_MS.
 * - names not repeated within POD_VICTIM_TTL_MS drop out, and the list never
 *   holds more names than the pod says it hears (newest kept).
 */
function mergePodVictims(prev, report, atMs) {
  if (!report.bleVictims) return [];
  const byName = new Map(prev.map(v => [v.name, v]));
  if (report.nearestVictimId) {
    const old = byName.get(report.nearestVictimId);
    const oldAlive = old && atMs - Date.parse(old.lastSeenAt) <= POD_VICTIM_TTL_MS;
    const hasPos = report.victimLat !== null && report.victimLng !== null;
    const pos = hasPos
      ? { lat: report.victimLat, lng: report.victimLng,
          accuracy: report.victimAccuracy, locatedAt: report.receivedAt }
      : oldAlive && old.locatedAt
        ? { lat: old.lat, lng: old.lng, accuracy: old.accuracy, locatedAt: old.locatedAt }
        : { lat: null, lng: null, accuracy: null, locatedAt: null };
    byName.set(report.nearestVictimId, {
      name: report.nearestVictimId,
      disasterType: report.disasterType,
      rssi: report.nearestRssi,
      lastSeenAt: report.receivedAt,
      ...pos,
    });
  }
  return Array.from(byName.values())
    .filter(v => atMs - Date.parse(v.lastSeenAt) <= POD_VICTIM_TTL_MS)
    .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
    .slice(0, report.bleVictims);
}

// Hearing updates run one at a time, in the order the packets arrived, so a
// burst of packets (USB serial lines come back to back) never saves an older
// hearing over a newer one.
let beaconHearingQueue = Promise.resolve();

/**
 * Records on each open citizen SOS the pod that last named it and when, from a
 * stored pod report. Never rejects: a DB error only loses this hint.
 */
function noteBeaconHearing(report) {
  // Checked now: a late buffered packet that was not stored says nothing new.
  if (!podTelemetry.includes(report) || !(report.victims || []).length) return beaconHearingQueue;
  beaconHearingQueue = beaconHearingQueue.then(() => recordBeaconHearing(report));
  return beaconHearingQueue;
}

async function recordBeaconHearing(report) {
  try {
    const cutoff = new Date(Date.now() - CITIZEN_SOS_LIST_MS).toISOString();
    const rows = await dbAll(
      `SELECT id, name, disaster_type, beacon_heard_at FROM citizen_sos
       WHERE status IN ${OPEN_SOS_SQL} AND last_seen_at >= ?`, [cutoff]);
    for (const row of rows) {
      for (const v of report.victims) {
        if (!sameSosCitizen(row.name, row.disaster_type, v.name, v.disasterType)) continue;
        if (row.beacon_heard_at && Date.parse(row.beacon_heard_at) >= Date.parse(v.lastSeenAt)) continue;
        await dbRun('UPDATE citizen_sos SET beacon_pod=?, beacon_heard_at=? WHERE id=?',
          [report.nodeId, v.lastSeenAt, row.id]);
        row.beacon_heard_at = v.lastSeenAt;
      }
    }
  } catch (e) {
    console.error('Could not record which pod heard an SOS beacon', e);
  }
}

/**
 * True when this open SOS was turned off on a phone with no internet: the
 * phone sent no heartbeat for SOS_PHONE_SILENT_MS, and the pod that last heard
 * its beacon still reports but has not named it for POD_VICTIM_TTL_MS, and no
 * pod hears it now. Hides the SOS only; the row stays open, so it comes back
 * if a pod hears the beacon again or the phone reconnects. A pod that went
 * quiet proves nothing.
 */
function beaconTurnedOff(row, now) {
  const seen = Date.parse(row.last_seen_at);
  if (Number.isFinite(seen) && now - seen < SOS_PHONE_SILENT_MS) return false;
  const heardAt = Date.parse(row.beacon_heard_at || '');
  if (!row.beacon_pod || !Number.isFinite(heardAt)) return false;
  let podReport = null;
  for (const p of podTelemetry) {
    if (!(now - Date.parse(p.receivedAt) <= POD_TTL_MS)) continue;
    const hearsNow = (p.victims || []).some(v =>
      now - Date.parse(v.lastSeenAt) <= POD_VICTIM_TTL_MS &&
      sameSosCitizen(row.name, row.disaster_type, v.name, v.disasterType));
    if (hearsNow) return false;
    if (p.nodeId === row.beacon_pod) podReport = p;
  }
  return !!podReport && Date.parse(podReport.receivedAt) - heardAt >= POD_VICTIM_TTL_MS;
}

/**
 * One pod report from a gateway plugged in by USB: the offline setup, with the
 * backend on a PC and no internet. Resolves true when the packet was valid.
 */
async function ingestSerialPacket(packet) {
  const report = ingestTelemetryPacket(packet);
  if (!report) return false;
  noteGatewaySeen({ gatewayId: report.gatewayId, via: 'usb' });
  await noteBeaconHearing(report);
  return true;
}

function requireGatewayKey(req, res, next) {
  const expectedKey = process.env.GATEWAY_API_KEY || '';
  const suppliedKey = req.get('X-Gateway-Key') || '';
  if (!expectedKey) return res.status(503).json({ message: 'Gateway telemetry is not configured on this server.' });
  const sb = Buffer.from(suppliedKey), eb = Buffer.from(expectedKey);
  if (sb.length !== eb.length || !crypto.timingSafeEqual(sb, eb)) {
    return res.status(401).json({ message: 'Invalid gateway key.' });
  }
  return next();
}

app.post('/api/telemetry', requireGatewayKey, async (req, res) => {
  const report = ingestTelemetryPacket(req.body);
  if (!report) return res.status(400).json({ message: 'Invalid telemetry packet.' });
  noteGatewaySeen({ gatewayId: report.gatewayId, via: 'wifi' });
  await noteBeaconHearing(report);
  return res.status(202).json({ message: 'Telemetry received.', nodeId: report.nodeId });
});

const GATEWAY_CONFIG_KEYS = [
  'gateway_wifi_ssid',
  'gateway_wifi_password',
  'gateway_server_url',
  'gateway_config_version',
];

let serialGatewayHandle = {
  getStatus: () => ({ connected: false, portPath: null }),
  sendWifiConfig: () => false,
};

/** Reads saved gateway WiFi & server config from settings. */
function readGatewayConfig() {
  return new Promise((resolve, reject) => {
    db.all(
      `SELECT key, value FROM settings WHERE key IN (${GATEWAY_CONFIG_KEYS.map(() => '?').join(',')})`,
      GATEWAY_CONFIG_KEYS,
      (err, rows) => {
        if (err) return reject(err);
        const m = Object.fromEntries((rows || []).map(r => [r.key, r.value]));
        const versionNum = Number(m.gateway_config_version);
        resolve({
          wifiSsid: m.gateway_wifi_ssid || '',
          wifiPassword: m.gateway_wifi_password || '',
          serverUrl: m.gateway_server_url || '',
          configVersion: Number.isFinite(versionNum) && versionNum > 0 ? versionNum : 0,
        });
      }
    );
  });
}

app.get('/api/gateway/config', requireGatewayKey, async (req, res) => {
  try {
    const cfg = await readGatewayConfig();
    const clientVer = Number(req.query.version || 0);
    // The gateway's 15 s check doubles as its heartbeat. gatewayId/ssid are
    // sent by newer firmware only.
    const gwId = typeof req.query.gatewayId === 'string' && /^[A-Za-z0-9-]{1,40}$/.test(req.query.gatewayId)
      ? req.query.gatewayId : undefined;
    const gwSsid = typeof req.query.ssid === 'string' && Buffer.byteLength(req.query.ssid, 'utf8') <= 32
      ? req.query.ssid : undefined;
    noteGatewaySeen({
      gatewayId: gwId,
      wifiSsid: gwSsid,
      configVersion: Number.isFinite(clientVer) && clientVer >= 0 ? clientVer : undefined,
      via: 'wifi',
    });
    if (!cfg.wifiSsid || (Number.isFinite(clientVer) && clientVer >= cfg.configVersion)) {
      return res.json({ upToDate: true, version: cfg.configVersion });
    }
    return res.json({
      upToDate: false,
      version: cfg.configVersion,
      ssid: cfg.wifiSsid,
      password: cfg.wifiPassword,
      serverUrl: cfg.serverUrl,
    });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to read gateway config.' });
  }
});

const GATEWAY_LOCATION_KEYS = ['gateway_lat', 'gateway_lng'];

/** Dashboard-set gateway position { lat, lng }, or null when unset/invalid or on a DB error. */
function readGatewayLocation() {
  return new Promise(resolve => {
    db.all('SELECT key, value FROM settings WHERE key IN (?, ?)', GATEWAY_LOCATION_KEYS, (err, rows) => {
      if (err || !rows) return resolve(null);
      const m = Object.fromEntries(rows.map(r => [r.key, r.value]));
      const lat = Number(m.gateway_lat), lng = Number(m.gateway_lng);
      if (m.gateway_lat == null || m.gateway_lng == null ||
          !validNumber(lat, -90, 90) || !validNumber(lng, -180, 180)) return resolve(null);
      resolve({ lat, lng });
    });
  });
}

/**
 * Rescuers who registered a pod, keyed by pod_id (one query per request).
 * A DB error gives an empty map, so pods still show (with owner: null).
 */
function readPodOwners() {
  return new Promise(resolve => {
    db.all(
      `SELECT id, first_name, last_name, status, latitude, longitude, location_accuracy,
         location_heading, location_updated_at, pod_id
       FROM rescuers WHERE pod_id IS NOT NULL`,
      [],
      (err, rows) => {
        if (err || !rows) return resolve(new Map());
        resolve(new Map(rows.map(r => [r.pod_id, r])));
      }
    );
  });
}

/** The `owner` of a hardware pod in GET /api/telemetry; position only while the rescuer is online. */
function podOwnerObject(row, now) {
  if (!row) return null;
  const online = rescuerOnline(row.location_updated_at, now);
  return {
    rescuerId: row.id,
    name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
    status: row.status,
    online,
    lat: online ? row.latitude : null,
    lng: online ? row.longitude : null,
    accuracy: online ? row.location_accuracy : null,
    heading: online ? row.location_heading : null,
    locationUpdatedAt: row.location_updated_at || null,
  };
}

// Hardware pods come from the in-memory podTelemetry store; phone SOS shows up
// as virtual "CITIZEN-APP-GATEWAY" pods built on the fly from citizen_sos, so
// a backend restart does not drop them from the map.
app.get('/api/telemetry', requireReader, async (req, res) => {
  const podCutoff = Date.now() - POD_TTL_MS;
  let pods = podTelemetry.filter(r => {
    const t = Date.parse(r.receivedAt);
    return Number.isFinite(t) && t >= podCutoff;
  });
  // The gateway still reports its compile-time GATEWAY_LAT/LNG. When an official
  // has set the gateway position on the dashboard (PUT /api/settings/gateway-location),
  // show that instead on every hardware pod. Copies only: the stored reports keep
  // the firmware value, and citizen virtual pods are untouched. A DB error here
  // falls back to the gateway-sent values. gatewayLocationSet tells the map
  // whether the position came from the dashboard (true) or the firmware (false).
  const gw = await readGatewayLocation();
  const owners = await readPodOwners();
  const now = Date.now();
  pods = pods.map(p => ({
    ...p,
    owner: podOwnerObject(owners.get(p.nodeId), now),
    ...(gw
      ? { gatewayLat: gw.lat, gatewayLng: gw.lng, gatewayLocationSet: true }
      : { gatewayLocationSet: false }),
    hdop: p.hdop ?? null,
    // Names the pod has not repeated lately are no longer in range.
    victims: (p.victims || [])
      .filter(v => now - Date.parse(v.lastSeenAt) <= POD_VICTIM_TTL_MS)
      .map(v => ({
        ...v,
        lat: v.lat ?? null, lng: v.lng ?? null,
        accuracy: v.accuracy ?? null, locatedAt: v.locatedAt ?? null,
      })),
  }));
  let virtualPods;
  try {
    virtualPods = await citizenVirtualPods();
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
  const active = pods.concat(virtualPods.map(v => ({ ...v, owner: null })))
    .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  return res.json(active);
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 2: Citizen Phone GPS SOS
// ══════════════════════════════════════════════════════════════════════════════
// Stored in the citizen_sos table. The phone creates an SOS with its citizen
// session, gets an ownerKey back once, and sends that key (X-SOS-Key) with every
// heartbeat / cancel / status poll. Officials and rescuers read the list.

// "Open" = still needs help (a rescuer may already be on the way). Closed rows
// (resolved / cancelled) never reopen.
const OPEN_SOS_STATUSES = new Set(['active', 'assigned', 'accepted', 'arrived']);
// Same statuses as an SQL list (constant text, never user input).
const OPEN_SOS_SQL = "('active','assigned','accepted','arrived')";

// SOS row plus the name and live position of its assigned rescuer (LEFT JOIN:
// null when none or deleted) and when its photo was uploaded (null when none;
// the bytes stay in citizen_sos_photos and are only read by GET /api/sos/:id/photo).
const SOS_WITH_RESCUER_SQL = `
  SELECT s.*, r.first_name AS rescuer_first_name, r.last_name AS rescuer_last_name,
    r.latitude AS rescuer_lat, r.longitude AS rescuer_lng, r.location_accuracy AS rescuer_accuracy,
    r.location_updated_at AS rescuer_location_updated_at,
    (SELECT p.created_at FROM citizen_sos_photos p WHERE p.sos_id = s.id) AS photo_at
  FROM citizen_sos s LEFT JOIN rescuers r ON r.id = s.assigned_rescuer_id`;

// Largest decoded SOS photo accepted (the JSON body limit is 10 MB of base64).
const SOS_PHOTO_MAX_BYTES = 3 * 1024 * 1024;

/**
 * Decode an SOS photo sent as plain base64 or a data:image/...;base64, URL.
 * Returns a non-empty Buffer, or null when the text is not valid base64.
 */
function decodeSosPhoto(photo) {
  if (typeof photo !== 'string') return null;
  let text = photo.trim();
  const dataUrl = /^data:image\/[A-Za-z0-9.+-]+;base64,/i.exec(text);
  if (dataUrl) text = text.slice(dataUrl[0].length);
  text = text.replace(/\s+/g, '');
  if (!text || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text) || text.length % 4 === 1) return null;
  const buf = Buffer.from(text, 'base64');
  return buf.length > 0 ? buf : null;
}

/** Image type from the file's magic bytes (never from what the client claims). */
function sosPhotoMime(buf) {
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// "Release a rescuer": free for a new dispatch, no target, no progress.
const RELEASE_RESCUER_SET = `status='available', assigned_target_type=NULL, assigned_target_id=NULL,
  assigned_target_name=NULL, assignment_status=NULL, assigned_at=NULL,
  assignment_accepted_at=NULL, assignment_arrived_at=NULL`;

/** Standard sha256 hex of an ownerKey (not the legacy password `sha256()` above). */
function ownerKeyHash(key) {
  return crypto.createHash('sha256').update(key).digest('hex');
}

/**
 * lat and lng both null/omitted = "no location" ({lat:null, lng:null}).
 * If either is given, both must be valid numbers; otherwise returns null.
 */
function parseSosLocation(body) {
  const latGiven = body.lat !== undefined && body.lat !== null;
  const lngGiven = body.lng !== undefined && body.lng !== null;
  if (!latGiven && !lngGiven) return { lat: null, lng: null };
  if (!validNumber(body.lat, -90, 90) || !validNumber(body.lng, -180, 180)) return null;
  return { lat: body.lat, lng: body.lng };
}

// What the citizen says they need. Same rules as the app's
// zamboalert-app/src/services/sosNeeds.ts: `needs` is a bitmask 0-255 (bit
// table there; 0 = none given), `description` is plain text on one line, at
// most 140 characters.
const SOS_NEEDS_MAX = 0xff;
const SOS_DESCRIPTION_MAX = 140;

/** The needs mask as an integer 0-255; anything else is 0. */
function sanitizeNeeds(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return 0;
  return value >= 0 && value <= SOS_NEEDS_MAX ? value : 0;
}

// C0 and C1 control characters, plus the Unicode line and paragraph separators.
const SOS_DESCRIPTION_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * The description as stored: control characters and line breaks become
 * spaces, runs of spaces collapse to one, the ends are trimmed, and it is cut
 * to 140 characters (whole characters, never half an emoji). Not a string = ''.
 */
function sanitizeDescription(text) {
  if (typeof text !== 'string') return '';
  const flat = text.replace(SOS_DESCRIPTION_CONTROL, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  if (chars.length <= SOS_DESCRIPTION_MAX) return flat;
  return chars.slice(0, SOS_DESCRIPTION_MAX).join('').trim();
}

/**
 * The needs fields of an SOS body. Each comes back undefined when the body
 * leaves it out (or sends null), so a heartbeat without them keeps the stored
 * values; needs 0 or description '' clears. An empty description is stored as
 * NULL. Never rejects: a bad value is sanitized (needs 0, description '').
 */
function parseSosNeeds(body) {
  const out = { needs: undefined, description: undefined };
  if (body.needs !== undefined && body.needs !== null) out.needs = sanitizeNeeds(body.needs);
  if (body.description !== undefined && body.description !== null) {
    out.description = sanitizeDescription(body.description) || null;
  }
  return out;
}

/** The needs and description of a citizen_sos row, as every SOS reply shows them. */
function sosNeedsFields(row) {
  return {
    needs: sanitizeNeeds(row.needs),
    description: typeof row.description === 'string' && row.description ? row.description : null,
  };
}

function sosRescuerName(row) {
  const name = `${row.rescuer_first_name || ''} ${row.rescuer_last_name || ''}`.trim();
  return name || null;
}

// SOS statuses during which the citizen sees the assigned rescuer's position.
const SOS_RESCUER_VISIBLE_STATUSES = new Set(['assigned', 'accepted', 'arrived']);

/**
 * Live position of the SOS's assigned rescuer for the citizen's map: only while
 * the SOS is assigned/accepted/arrived and the rescuer is online. Rows without
 * the rescuer_* columns come out null.
 */
function sosRescuerPosition(row) {
  if (!SOS_RESCUER_VISIBLE_STATUSES.has(row.status)) return null;
  if (!rescuerOnline(row.rescuer_location_updated_at, Date.now())) return null;
  const lat = row.rescuer_lat, lng = row.rescuer_lng;
  if (typeof lat !== 'number' || !Number.isFinite(lat) || typeof lng !== 'number' || !Number.isFinite(lng)) return null;
  const acc = row.rescuer_accuracy;
  return {
    lat,
    lng,
    accuracy: typeof acc === 'number' && Number.isFinite(acc) ? acc : null,
    updatedAt: row.rescuer_location_updated_at,
  };
}

/** What the citizen's phone sees about its own SOS (owner key routes only). */
function sosStatusObject(row) {
  return {
    id: row.id,
    status: row.status,
    rescuerName: sosRescuerName(row),
    assignedAt: row.assigned_at || null,
    acceptedAt: row.accepted_at || null,
    arrivedAt: row.arrived_at || null,
    resolvedAt: row.resolved_at || null,
    cancelledAt: row.cancelled_at || null,
    rescuer: sosRescuerPosition(row),
    ...sosNeedsFields(row),
  };
}

/** What officials and rescuers see. Never includes client_id or the owner key hash. */
function sosListItem(row, now) {
  const seen = Date.parse(row.last_seen_at);
  return {
    id: row.id,
    name: row.name,
    lat: row.lat,
    lng: row.lng,
    disasterType: row.disaster_type,
    ...sosNeedsFields(row),
    status: row.status,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    receivedAt: row.last_seen_at,
    stale: !Number.isFinite(seen) || seen < now - CITIZEN_SOS_TTL_MS,
    assignedRescuerId: row.assigned_rescuer_id ?? null,
    assignedRescuerName: sosRescuerName(row),
    assignedAt: row.assigned_at || null,
    acceptedAt: row.accepted_at || null,
    arrivedAt: row.arrived_at || null,
    resolvedAt: row.resolved_at || null,
    hasPhoto: Boolean(row.photo_at),
    photoAt: row.photo_at || null,
  };
}

/** Virtual map pods for open SOS that have a location and a heartbeat in the last 10 min. */
async function citizenVirtualPods() {
  const cutoff = new Date(Date.now() - CITIZEN_SOS_TTL_MS).toISOString();
  const rows = await dbAll(
    `SELECT client_id, name, lat, lng, disaster_type, needs, description, last_seen_at, beacon_pod, beacon_heard_at FROM citizen_sos
     WHERE status IN ${OPEN_SOS_SQL} AND lat IS NOT NULL AND lng IS NOT NULL AND last_seen_at >= ?`,
    [cutoff]
  );
  const now = Date.now();
  return rows.filter(r => !beaconTurnedOff(r, now)).map(r => ({
    nodeId: virtualPodNodeId(r.client_id || ''), gatewayId: 'CITIZEN-APP-GATEWAY',
    seq: 1, msgType: 1, fix: true, lat: r.lat, lng: r.lng,
    gatewayLat: r.lat, gatewayLng: r.lng, sats: 12, bleVictims: 1,
    nearestRssi: -45, nearestVictimId: sosShortId(r.client_id || ''),
    victimStatus: 3, hopCount: 0, uptime: 60, loraRssi: -50, loraSnr: 9.0,
    disasterType: typeof r.disaster_type === 'string' && r.disaster_type ? r.disaster_type.toLowerCase() : null,
    ...sosNeedsFields(r),
    receivedAt: r.last_seen_at,
  }));
}

/**
 * Release the rescuer assigned to this SOS, but only while that rescuer is still
 * on it — they may already have been dispatched somewhere else.
 */
function releaseRescuerFromSos(sos) {
  if (sos.assigned_rescuer_id === null || sos.assigned_rescuer_id === undefined) return Promise.resolve();
  return dbRun(
    `UPDATE rescuers SET ${RELEASE_RESCUER_SET}
     WHERE id=? AND assigned_target_type='alert' AND assigned_target_id=?`,
    [sos.assigned_rescuer_id, sos.id]
  );
}

// Notification texts for the citizen of an SOS. They pass through Expo and
// Google: no names, positions or phone numbers.
const SOS_PUSH_TEXTS = {
  assigned: { title: 'Help is coming', body: 'A rescuer has been sent to you. Stay where you are if it is safe.' },
  arrived: { title: 'Your rescuer has arrived', body: 'Look around and call out so they can find you.' },
  unassigned: { title: 'Looking for another rescuer', body: 'Your rescuer can no longer come. Your SOS is still active.' },
};

/**
 * Notify the citizens of the SOS rows that an UPDATE really changed (its
 * `RETURNING id, user_id` rows; none = nothing is sent).
 */
function pushSosEvent(rows, event) {
  for (const sos of rows) {
    pushToUser(sos.user_id, {
      ...SOS_PUSH_TEXTS[event], channelId: 'rescue', data: { type: 'sos', sosId: sos.id, event },
    });
  }
}

/**
 * Put an SOS back in the queue (active, no rescuer) when its rescuer is recalled
 * or sent elsewhere, and tell the citizen. Only if it is still open and still
 * assigned to that rescuer.
 */
const SOS_BACK_TO_QUEUE_SET = "status='active', assigned_rescuer_id=NULL, assigned_at=NULL, accepted_at=NULL, arrived_at=NULL";
async function returnSosToQueue(sosId, rescuerId) {
  const rows = await dbAll(
    `UPDATE citizen_sos SET ${SOS_BACK_TO_QUEUE_SET}
     WHERE id=? AND assigned_rescuer_id=? AND status IN ('assigned','accepted','arrived')
     RETURNING id, user_id`,
    [sosId, rescuerId]
  );
  pushSosEvent(rows, 'unassigned');
}

/**
 * Put every open SOS assigned to this rescuer back in the queue and tell the
 * citizens — used when the rescuer is deleted or loses approval and can no
 * longer respond.
 */
async function returnRescuerSosToQueue(rescuerId) {
  const rows = await dbAll(
    `UPDATE citizen_sos SET ${SOS_BACK_TO_QUEUE_SET}
     WHERE assigned_rescuer_id=? AND status IN ('assigned','accepted','arrived')
     RETURNING id, user_id`,
    [rescuerId]
  );
  pushSosEvent(rows, 'unassigned');
}

/**
 * Close an open SOS as resolved and free its rescuer. `sos` needs id and
 * assigned_rescuer_id. Returns true if this call closed it (false when it was
 * already resolved or cancelled).
 */
async function resolveOpenSos(sos, resolvedBy) {
  const r = await dbRun(
    `UPDATE citizen_sos SET status='resolved', resolved_at=?, resolved_by=? WHERE id=? AND status IN ${OPEN_SOS_SQL}`,
    [new Date().toISOString(), resolvedBy || null, sos.id]
  );
  if (!r.changes) return false;
  await releaseRescuerFromSos(sos);
  return true;
}

// Longest SOS name a beacon carries (SOS_NAME_MAX in the app's sosBeacon.ts).
const SOS_BEACON_NAME_MAX = 8;

/** A name as a beacon carries it: no accents, letters/digits only, cut short, lowercase. */
function sosBeaconName(name) {
  if (typeof name !== 'string' || !name) return '';
  return name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]/g, '')
    .slice(0, SOS_BEACON_NAME_MAX).toLowerCase();
}

/**
 * Same rule as sameSosCitizen() in the app: one beacon name starts the other,
 * and the SOS types agree when both are known.
 */
function sameSosCitizen(nameA, typeA, nameB, typeB) {
  const a = sosBeaconName(nameA);
  const b = sosBeaconName(nameB);
  if (!a || !b) return false;
  if (!a.startsWith(b) && !b.startsWith(a)) return false;
  const ta = (typeA || '').toLowerCase();
  const tb = (typeB || '').toLowerCase();
  return !ta || !tb || ta === tb;
}

function getSosWithRescuer(id) {
  return dbGet(`${SOS_WITH_RESCUER_SQL} WHERE s.id=?`, [id]);
}

/**
 * Load SOS :id and check its X-SOS-Key. On failure answers 404 / 403 and
 * returns null. The key is compared as a constant-time sha256 digest match.
 */
async function loadOwnedSos(req, res) {
  const row = await getSosWithRescuer(String(req.params.id));
  if (!row) {
    res.status(404).json({ message: 'SOS not found.' });
    return null;
  }
  const key = req.get('X-SOS-Key') || '';
  if (!key || !hashesEqual(row.owner_key_hash, ownerKeyHash(key))) {
    res.status(403).json({ message: 'This SOS was sent from another device.' });
    return null;
  }
  return row;
}

// POST /api/sos — citizen raises an SOS. The name comes from the account, not
// the body, so the dashboard shows who really sent it. Optional `needs` (mask
// 0-255) and `description` (max 140 chars) say what the citizen needs.
app.post('/api/sos', requireCitizen, async (req, res) => {
  const body = req.body || {};
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim().slice(0, 64) : '';
  const disasterType = typeof body.disasterType === 'string' ? body.disasterType.trim().toLowerCase() : '';
  const loc = parseSosLocation(body);
  if (!clientId || !DISASTER_TYPES.has(disasterType) || !loc) {
    return res.status(400).json({ message: 'Invalid citizen SOS payload.' });
  }
  // Optional: what the citizen needs. Sanitized, never a reason to refuse the SOS.
  const given = parseSosNeeds(body);
  const needs = given.needs ?? 0;
  const description = given.description ?? null;
  const acct = req.citizenAccount;
  const userId = String(acct.id);
  const name = `${acct.first_name || ''} ${acct.last_name || ''}`.trim().slice(0, 80) || 'Citizen';
  const now = new Date().toISOString();
  const ownerKey = crypto.randomBytes(32).toString('hex');
  try {
    // One open SOS per account: a new one (e.g. the app was reinstalled and lost
    // its ownerKey) replaces the earlier ones and frees their rescuers. Cancel
    // first, then insert, so a race leaves two open rows rather than none.
    const earlier = await dbAll(
      `SELECT id, assigned_rescuer_id FROM citizen_sos WHERE user_id=? AND status IN ${OPEN_SOS_SQL}`, [userId]);
    for (const old of earlier) {
      const r = await dbRun(
        `UPDATE citizen_sos SET status='cancelled', cancelled_at=? WHERE id=? AND status IN ${OPEN_SOS_SQL}`, [now, old.id]);
      if (r.changes) await releaseRescuerFromSos(old);
    }

    // Random id (not derived from clientId, so it cannot be guessed); retry on
    // the rare primary-key collision.
    let id;
    for (let attempt = 0; ; attempt++) {
      id = `SOS-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      try {
        await dbRun(
          `INSERT INTO citizen_sos (id, client_id, user_id, owner_key_hash, name, lat, lng, disaster_type, needs, description, status, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
          [id, clientId, userId, ownerKeyHash(ownerKey), name, loc.lat, loc.lng, disasterType, needs, description, now, now]
        );
        break;
      } catch (e) {
        if (attempt < 4 && /UNIQUE|PRIMARY KEY/i.test(e.message)) continue;
        throw e;
      }
    }
    return res.status(201).json({ id, ownerKey, status: 'active', needs, description, message: 'Citizen SOS received.' });
  } catch (e) {
    return res.status(500).json({ message: 'Could not save the SOS.' });
  }
});

// PUT /api/sos/:id — heartbeat from the phone (location + still alive).
// A resolved / cancelled SOS answers 409 with its status and is never reopened.
// `needs` / `description` change only when sent (0 / '' clears them).
app.put('/api/sos/:id', async (req, res) => {
  try {
    const row = await loadOwnedSos(req, res);
    if (!row) return;
    if (!OPEN_SOS_STATUSES.has(row.status)) return res.status(409).json(sosStatusObject(row));

    const body = req.body || {};
    const loc = parseSosLocation(body);
    let disasterType = row.disaster_type;
    let validType = true;
    if (body.disasterType !== undefined && body.disasterType !== null) {
      disasterType = typeof body.disasterType === 'string' ? body.disasterType.trim().toLowerCase() : '';
      validType = DISASTER_TYPES.has(disasterType);
    }
    if (!loc || !validType) return res.status(400).json({ message: 'Invalid citizen SOS payload.' });

    // needs / description only change when the body sends them (column names
    // below are constants, never user input).
    const sets = ['lat=?', 'lng=?', 'disaster_type=?', 'last_seen_at=?'];
    const params = [loc.lat, loc.lng, disasterType, new Date().toISOString()];
    const given = parseSosNeeds(body);
    if (given.needs !== undefined) { sets.push('needs=?'); params.push(given.needs); }
    if (given.description !== undefined) { sets.push('description=?'); params.push(given.description); }

    // The status condition keeps a heartbeat that races a resolve from touching a closed row.
    const r = await dbRun(
      `UPDATE citizen_sos SET ${sets.join(', ')} WHERE id=? AND status IN ${OPEN_SOS_SQL}`,
      [...params, row.id]
    );
    const fresh = await getSosWithRescuer(row.id);
    return res.status(r.changes ? 200 : 409).json(sosStatusObject(fresh));
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
});

// DELETE /api/sos/:id — the citizen cancels. Frees the assigned rescuer.
// Idempotent: an already closed SOS just returns its status.
app.delete('/api/sos/:id', async (req, res) => {
  try {
    const row = await loadOwnedSos(req, res);
    if (!row) return;
    if (OPEN_SOS_STATUSES.has(row.status)) {
      const r = await dbRun(
        `UPDATE citizen_sos SET status='cancelled', cancelled_at=? WHERE id=? AND status IN ${OPEN_SOS_SQL}`,
        [new Date().toISOString(), row.id]
      );
      if (r.changes) await releaseRescuerFromSos(row);
    }
    return res.json(sosStatusObject(await getSosWithRescuer(row.id)));
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
});

// GET /api/sos/:id/status — the phone polls this to show dispatch progress.
app.get('/api/sos/:id/status', async (req, res) => {
  try {
    const row = await loadOwnedSos(req, res);
    if (!row) return;
    return res.json(sosStatusObject(row));
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
});

// PUT /api/sos/:id/photo — the phone attaches one photo to its open SOS
// (X-SOS-Key). Body: { photo: base64 or data URL, mimeType (ignored) }. A new
// upload replaces the earlier photo. The type comes from the magic bytes.
app.put('/api/sos/:id/photo', async (req, res) => {
  try {
    const row = await loadOwnedSos(req, res);
    if (!row) return;
    if (!OPEN_SOS_STATUSES.has(row.status)) return res.status(409).json(sosStatusObject(row));

    const data = decodeSosPhoto((req.body || {}).photo);
    if (!data) return res.status(400).json({ message: 'Photo must be a base64-encoded image.' });
    if (data.length > SOS_PHOTO_MAX_BYTES) return res.status(413).json({ message: 'Photo is too large.' });
    const mime = sosPhotoMime(data);
    if (!mime) return res.status(400).json({ message: 'Photo must be a JPEG, PNG, or WEBP image.' });

    // Only while the SOS is still open, so an upload racing a resolve/cancel
    // does not attach to a closed SOS.
    const r = await dbRun(
      `INSERT INTO citizen_sos_photos (sos_id, mime, data, created_at)
       SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM citizen_sos WHERE id=? AND status IN ${OPEN_SOS_SQL})
       ON CONFLICT(sos_id) DO UPDATE SET mime=excluded.mime, data=excluded.data, created_at=excluded.created_at`,
      [row.id, mime, data, new Date().toISOString(), row.id]
    );
    if (!r.changes) return res.status(409).json(sosStatusObject(await getSosWithRescuer(row.id)));
    return res.json({ id: row.id, hasPhoto: true });
  } catch (e) {
    return res.status(500).json({ message: 'Could not save the photo.' });
  }
});

// GET /api/sos/:id/photo — officials and approved rescuers view the SOS photo.
app.get('/api/sos/:id/photo', requireReader, async (req, res) => {
  try {
    const photo = await dbGet('SELECT mime, data FROM citizen_sos_photos WHERE sos_id=?', [String(req.params.id)]);
    if (!photo) return res.status(404).json({ message: 'No photo for this SOS.' });
    res.set({
      'Content-Type': photo.mime,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.send(photo.data);
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
});

// GET /api/sos — officials and rescuers: open SOS heard from in the last 24 h
// (older than 10 min = stale) plus SOS resolved in the last 60 min. Newest first.
app.get('/api/sos', requireReader, async (req, res) => {
  const now = Date.now();
  const openCutoff = new Date(now - CITIZEN_SOS_LIST_MS).toISOString();
  const resolvedCutoff = new Date(now - CITIZEN_SOS_RESOLVED_MS).toISOString();
  try {
    const rows = await dbAll(
      `${SOS_WITH_RESCUER_SQL}
       WHERE (s.status IN ${OPEN_SOS_SQL} AND s.last_seen_at >= ?)
          OR (s.status = 'resolved' AND s.resolved_at >= ?)
       ORDER BY s.created_at DESC, s.rowid DESC`,
      [openCutoff, resolvedCutoff]
    );
    const shown = rows.filter(r => !(OPEN_SOS_STATUSES.has(r.status) && beaconTurnedOff(r, now)));
    return res.json(shown.map(r => sosListItem(r, now)));
  } catch (e) {
    return res.status(500).json({ message: 'Database query error' });
  }
});

// POST /api/sos/:id/resolve — an official closes the SOS. Frees the rescuer if
// still assigned to it. Idempotent if already resolved; a cancelled SOS is 409.
app.post('/api/sos/:id/resolve', requireOfficial, async (req, res) => {
  const id = String(req.params.id);
  try {
    const row = await dbGet('SELECT id, status, assigned_rescuer_id FROM citizen_sos WHERE id=?', [id]);
    if (!row) return res.status(404).json({ message: 'SOS not found.' });
    if (OPEN_SOS_STATUSES.has(row.status)) {
      if (await resolveOpenSos(row, req.official.email || req.official.sub || null)) {
        return res.json({ id, status: 'resolved' });
      }
      // Closed by someone else in the meantime: answer for the status it has now.
      row.status = (await dbGet('SELECT status FROM citizen_sos WHERE id=?', [id])).status;
    }
    if (row.status === 'resolved') return res.json({ id, status: 'resolved' });
    return res.status(409).json({ message: 'This SOS was cancelled by the citizen.', id, status: row.status });
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 3: Authentication — Mobile App (SHA-256, session tokens)
// ══════════════════════════════════════════════════════════════════════════════

// Helper: find user in SQLite by email
function findUserByEmail(email) {
  return new Promise((resolve, reject) => {
    db.get('SELECT * FROM users WHERE LOWER(email) = ?', [email.toLowerCase()], (err, row) => {
      if (err) reject(err); else resolve(row);
    });
  });
}

function buildPublicUser(u) {
  return {
    id: u.id, firstName: u.first_name, lastName: u.last_name,
    name: `${u.first_name} ${u.last_name}`.trim(),
    email: u.email, role: u.role,
    mfaEnabled: !!u.mfa_enabled,
    contactNumber: u.contact_number,
    idType: u.id_type, idNumber: u.id_number,
    isRescuerVerified: u.is_rescuer_verified,
  };
}

function buildSession(u, ip) {
  const token = jwt.sign(
    { userId: u.id, email: u.email, role: u.role, kind: 'mobile' },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
  return {
    id: `session-${u.id}-${Date.now()}`,
    loginTime: Date.now(),
    deviceInfo: 'App Connected (Live)',
    ipAddress: ip || '127.0.0.1',
    token,
    expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };
}

// POST /api/auth/signup  — Mobile signup
app.post('/api/auth/signup', async (req, res) => {
  const { firstName, lastName, email, password, role, contactNumber, idType, idNumber, idFrontUri, idBackUri } = req.body;
  if (!firstName || !lastName || !email || !password || !role || !contactNumber) {
    return res.status(400).json({ error: 'All primary fields are required.' });
  }
  // Mobile signup may only create citizens or rescuers — never officials/admins.
  if (role !== 'citizen' && role !== 'rescuer') {
    return res.status(400).json({ error: 'Invalid account type.' });
  }
  try {
    const existing = await findUserByEmail(email.trim());
    if (existing) return res.status(400).json({ error: 'An account with this email already exists. Try logging in.' });

    const userId = String(Date.now());
    const isRescuer = role === 'rescuer';
    // Rescuers get no email code at signup: it is sent only after an admin
    // approves them (see sendRescuerApprovalCode).
    const code = isRescuer ? null : generateCode();
    // Rescuers get a random token (valid 24 h) that authorizes uploading their
    // ID documents via /api/auth/rescuer-verify and /api/rescuers/register,
    // and polling /api/auth/rescuer-status.
    const docUploadToken = isRescuer ? crypto.randomBytes(24).toString('hex') : null;
    await new Promise((resolve, reject) => {
      db.run(
        `INSERT INTO users (id, first_name, last_name, email, password_hash, role, is_verified, is_rescuer_verified,
           contact_number, id_type, id_number, id_front_uri, id_back_uri,
           email_verification_code_hash, email_verification_expires_at,
           doc_upload_token_hash, doc_upload_token_expires)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId, firstName.trim(), lastName.trim(), email.trim().toLowerCase(),
          sha256(password), role,
          isRescuer ? 0 : null,
          contactNumber.trim(),
          isRescuer ? (idType || null) : null,
          isRescuer ? (idNumber || null) : null,
          isRescuer ? (idFrontUri || null) : null,
          isRescuer ? (idBackUri || null) : null,
          code ? sha256(code) : null,
          code ? Date.now() + VERIFICATION_CODE_TTL_MS : null,
          docUploadToken ? sha256(docUploadToken) : null,
          docUploadToken ? Date.now() + DOC_UPLOAD_TOKEN_TTL_MS : null,
        ],
        err => err ? reject(err) : resolve()
      );
    });
    const tokenField = docUploadToken ? { docUploadToken } : {};

    if (isRescuer) {
      return res.json({ success: true, email: email.trim().toLowerCase(), ...tokenField });
    }

    // sendMail returns false on failure (it does not throw).
    let emailSent = false;
    try {
      const html = verificationEmailHtml(`${firstName} ${lastName}`, code);
      emailSent = await sendMail(email.trim().toLowerCase(), 'Your ZamboAlert verification code',
        `Your verification code is ${code}. It expires in 10 minutes.`, html, code);
    } catch (mailErr) {
      console.error('Signup email failed:', mailErr.message);
    }
    // In production nobody can see the code without the email. Outside
    // production (a laptop backend with no internet) sendMail printed it in
    // the console, so still open the code screen.
    if (!emailSent && IS_PROD) {
      return res.status(503).json({
        error: 'Your account was created, but we could not send the verification email. Log in later to get a new code.',
        email: email.trim().toLowerCase(),
        emailSent: false,
        ...tokenField,
      });
    }

    return res.json({ success: true, email: email.trim().toLowerCase(), emailSent, ...tokenField });
  } catch (err) {
    console.error('Signup error:', err);
    return res.status(500).json({ error: 'Could not create your account. Please try again.' });
  }
});

// POST /api/auth/register  — Web dashboard + mobile alias
app.post('/api/auth/register', async (req, res) => {
  const { firstName, lastName, email, password, phoneNumber, contactNumber } = req.body;
  if (!firstName || !lastName || !email || !password) {
    return res.status(400).json({ message: 'All fields are required.', error: 'All fields are required.' });
  }
  const cleanEmail = email.trim().toLowerCase();
  try {
    const existing = await findUserByEmail(cleanEmail);
    const code = generateCode();
    const codeExpires = Date.now() + VERIFICATION_CODE_TTL_MS;
    const phone = (phoneNumber || contactNumber || 'N/A').trim();

    if (existing) {
      if (existing.is_verified) {
        return res.status(400).json({ message: 'An account with this email already exists. Please log in.' });
      }
      // Only an unverified barangay official registration may be restarted here;
      // never overwrite an unverified citizen/rescuer/admin account.
      if (existing.role !== 'barangay_official') {
        return res.status(400).json({ message: 'An account with this email already exists.', error: 'An account with this email already exists.' });
      }
      // Unverified official — update, send a new code, and (re)queue for approval
      const bcryptHash = await bcrypt.hash(password, 10);
      await new Promise((resolve, reject) => {
        db.run(
          `UPDATE users SET first_name=?, last_name=?, password_hash=?, password_bcrypt=?, contact_number=?,
             email_verification_code_hash=?, email_verification_expires_at=?, email_verification_attempts=0,
             official_approved=0 WHERE id=?`,
          [firstName.trim(), lastName.trim(),
           sha256(password), bcryptHash, phone, sha256(code), codeExpires, existing.id],
          err => err ? reject(err) : resolve()
        );
      });
    } else {
      const userId = String(Date.now());
      // Role is never taken from the request: this endpoint only creates web-dashboard
      // accounts, and public self-signup must not be able to pick or escalate a role.
      const userRole = 'barangay_official';
      // Hash with bcrypt for web dashboard logins; keep sha256 for mobile compat
      const bcryptHash = await bcrypt.hash(password, 10);
      await new Promise((resolve, reject) => {
        db.run(
          `INSERT INTO users (id, first_name, last_name, email, username, password_hash, password_bcrypt, role,
             contact_number, phone_number, email_verification_code_hash, email_verification_expires_at, is_verified,
             official_approved)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
          [
            userId, firstName.trim(), lastName.trim(), cleanEmail,
            `${firstName.trim()} ${lastName.trim()}`,
            sha256(password), bcryptHash, userRole, phone, phone,
            sha256(code), codeExpires,
          ],
          err => err ? reject(err) : resolve()
        );
      });
    }

    const username = `${firstName.trim()} ${lastName.trim()}`;
    const emailSent = await sendMail(
      cleanEmail,
      'Verify your ZamboAlert Account',
      `Your verification code is: ${code}. It expires in 10 minutes.`,
      verificationEmailHtml(username, code),
      code
    );
    if (!emailSent) {
      return res.status(503).json({ error: 'Account created, but we could not send the verification email. Use "Resend code" to try again.' });
    }
    return res.json({ success: true, message: 'Verification code sent to your email.', email: cleanEmail });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Could not create your account. Please try again.' });
  }
});

// POST /api/auth/verify-email
app.post('/api/auth/verify-email', (req, res) => {
  const { email, code } = req.body;
  if (!email || !code) return res.status(400).json({ error: 'Email and verification code are required.' });

  db.get('SELECT * FROM users WHERE LOWER(email) = ?', [email.trim().toLowerCase()], (err, user) => {
    if (err) return res.status(500).json({ error: 'Database error.' });
    if (!user) return res.status(404).json({ error: 'User account not found.' });

    const isExpired = !user.email_verification_expires_at || user.email_verification_expires_at <= Date.now();
    const matchesCode = hashesEqual(user.email_verification_code_hash, sha256(code.trim()));

    if (isExpired) return res.status(400).json({ error: 'That verification code has expired. Request a new code and try again.' });
    if (!matchesCode) {
      // Max 5 wrong guesses per code; then the code is cleared and a new one is needed.
      countWrongGuess(user.id, 'email_verification_code_hash', 'email_verification_expires_at',
        'email_verification_attempts', user.email_verification_code_hash)
        .then(burned => burned
          ? res.status(429).json({ error: 'Too many incorrect attempts. Request a new code and try again.' })
          : res.status(400).json({ error: 'Incorrect verification code. Please try again.' }))
        .catch(() => res.status(500).json({ error: 'Database error.' }));
      return;
    }

    db.run(
      'UPDATE users SET is_verified=1, email_verification_code_hash=NULL, email_verification_expires_at=NULL, email_verification_attempts=0 WHERE id=?',
      [user.id],
      updateErr => {
        if (updateErr) return res.status(500).json({ error: 'Could not complete verification.' });
        if (user.role === 'citizen' || (user.role === 'rescuer' && user.is_rescuer_verified === 1)) {
          const session = buildSession(user, req.ip);
          return res.json({ success: true, isVerified: true, isRescuerVerified: user.is_rescuer_verified, user: buildPublicUser(user), session });
        }
        return res.json({ success: true, isVerified: true, isRescuerVerified: user.is_rescuer_verified });
      }
    );
  });
});

// POST /api/auth/resend-code
app.post('/api/auth/resend-code', async (req, res) => {
  const { email, type } = req.body; // type: 'register' | 'mfa'
  if (!email) return res.status(400).json({ error: 'Email is required.' });

  db.get('SELECT * FROM users WHERE LOWER(email) = ?', [email.trim().toLowerCase()], async (err, user) => {
    if (err) return res.status(500).json({ error: 'Database error.' });
    if (!user) return res.status(404).json({ error: 'User account not found.' });

    const isMfa = type === 'mfa';
    // A rescuer's email code is only sent after admin approval.
    if (!isMfa && user.role === 'rescuer' && user.is_rescuer_verified !== 1) {
      const msg = RESCUER_PENDING_MSG;
      return res.status(403).json({ error: msg, message: msg });
    }
    const code = generateCode();
    const expires = isMfa ? Date.now() + TWO_FA_TTL_MS : Date.now() + VERIFICATION_CODE_TTL_MS;

    if (isMfa) {
      // A 2FA code may only be re-sent while a password-verified login
      // challenge is still pending; otherwise anyone could request codes.
      const pending = !!user.two_fa_code && Number(user.two_fa_expires) > Date.now();
      if (!pending) {
        return res.status(400).json({ error: 'Sign in again to get a new code.', message: 'Sign in again to get a new code.' });
      }
      if ((Number(user.two_fa_resends) || 0) >= MAX_2FA_RESENDS) {
        return res.status(429).json({ error: 'Too many code requests. Sign in again.', message: 'Too many code requests. Sign in again.' });
      }
    }

    // New code: fresh expiry and a reset wrong-guess counter.
    const sql = isMfa
      ? 'UPDATE users SET two_fa_code=?, two_fa_expires=?, two_fa_attempts=0, two_fa_resends=COALESCE(two_fa_resends,0)+1 WHERE id=?'
      : 'UPDATE users SET email_verification_code_hash=?, email_verification_expires_at=?, email_verification_attempts=0 WHERE id=?';
    const val = sha256(code);

    db.run(sql, [val, expires, user.id], async updateErr => {
      if (updateErr) return res.status(500).json({ error: 'Could not update verification request.' });

      const username = `${user.first_name} ${user.last_name}`.trim();
      const subject = isMfa ? 'Your ZamboAlert Login 2FA Code' : 'Verify your ZamboAlert Account';
      const html = isMfa ? twoFaEmailHtml(username, code) : verificationEmailHtml(username, code, isMfa ? 5 : 10);
      const emailSent = await sendMail(user.email, subject, `Your code is: ${code}.`, html, code);
      if (!emailSent) return res.status(503).json({ error: 'Could not send the email. Please try again shortly.' });
      return res.json({ success: true, message: 'Code sent.' });
    });
  });
});

// POST /api/auth/login — Unified login (mobile direct token, web 2FA flow)
app.post('/api/auth/login', async (req, res) => {
  const email = (req.body.email || req.body.username || '').trim().toLowerCase();
  const { password, role } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.', message: 'Email and password are required.' });
  }

  db.get(
    'SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?',
    [email, email],
    async (err, user) => {
      if (err) return res.status(500).json({ error: 'Database error.', message: 'Database error.' });
      if (!user) return res.status(400).json({ error: 'Incorrect email or password.', message: 'Incorrect email or password.' });

      // Locked out after too many wrong passwords: refuse without checking the password.
      if (user.lockout_until && Number(user.lockout_until) > Date.now()) {
        const msg = lockoutMessage(user.lockout_until);
        return res.status(429).json({ error: msg, message: msg });
      }

      if (role && user.role !== role) {
        return res.status(400).json({
          error: `This account is registered as a ${user.role}, not a ${role}.`,
          message: `This account is registered as a ${user.role}, not a ${role}.`,
        });
      }
      // Password verification: try SHA-256 first (mobile), then bcrypt (web dashboard)
      const sha256Match = user.password_hash === sha256(password);
      let bcryptMatch = false;
      if (!sha256Match && user.password_bcrypt) {
        bcryptMatch = await bcrypt.compare(password, user.password_bcrypt);
      }

      if (!sha256Match && !bcryptMatch) {
        try {
          // Count the failure; the 5th one starts a lockout and resets the counter.
          const lockedUntil = await recordWrongPassword(user.id);
          if (lockedUntil) {
            const msg = lockoutMessage(lockedUntil);
            return res.status(429).json({ error: msg, message: msg });
          }
        } catch (e) {
          return res.status(500).json({ error: 'Database error.', message: 'Database error.' });
        }
        return res.status(400).json({ error: 'Incorrect email or password.', message: 'Incorrect email or password.' });
      }

      // Rescuer still waiting for approval (checked only after a correct
      // password): hand out a fresh docUploadToken so the app can resume the
      // ID upload ("Skip for now") or keep polling /api/auth/rescuer-status.
      if (user.role === 'rescuer' && user.is_rescuer_verified === 0) {
        const docUploadToken = crypto.randomBytes(24).toString('hex');
        let rescuerRow;
        try {
          await dbRun(
            'UPDATE users SET failed_attempts=0, lockout_until=NULL, doc_upload_token_hash=?, doc_upload_token_expires=? WHERE id=?',
            [sha256(docUploadToken), Date.now() + DOC_UPLOAD_TOKEN_TTL_MS, user.id]
          );
          rescuerRow = await findRescuerRowByEmail(user.email);
        } catch (e) {
          return res.status(500).json({ error: 'Database error.', message: 'Database error.' });
        }
        return res.status(403).json({
          error: RESCUER_PENDING_MSG,
          message: RESCUER_PENDING_MSG,
          rescuerPending: true,
          needsIdUpload: !user.id_front_uri || !rescuerRow,
          email: user.email,
          docUploadToken,
          firstName: user.first_name,
          lastName: user.last_name,
          contactNumber: user.contact_number,
        });
      }

      db.run('UPDATE users SET failed_attempts=0, lockout_until=NULL WHERE id=?', [user.id]);

      if (!user.is_verified) {
        // Re-send verification code
        const code = generateCode();
        db.run('UPDATE users SET email_verification_code_hash=?, email_verification_expires_at=?, email_verification_attempts=0 WHERE id=?',
          [sha256(code), Date.now() + VERIFICATION_CODE_TTL_MS, user.id]);
        const username = `${user.first_name} ${user.last_name}`.trim();
        try {
          await sendMail(user.email, 'Verify your ZamboAlert Account', `Your code is ${code}.`,
            verificationEmailHtml(username, code), code);
        } catch (e) { /* non-fatal */ }
        return res.json({ requiresVerification: true, email: user.email, unverified: true, message: 'Please verify your email.' });
      }

      // Web dashboard users (barangay_official) require admin approval, then 2FA
      if (DASHBOARD_ROLES.has(user.role)) {
        if (isOfficialPending(user)) {
          return res.status(403).json({ error: OFFICIAL_PENDING_MSG, message: OFFICIAL_PENDING_MSG });
        }
        // A browser that passed the code in the last 30 days needs no new one.
        if (await isTrustedDevice(user.id, req.body.deviceToken)) {
          return res.json({ ...buildDashboardSession(user), trustedDevice: true });
        }
        const code = generateCode();
        const expires = Date.now() + TWO_FA_TTL_MS;
        // New password-verified challenge: hashed code, fresh attempt/resend counters.
        try {
          await dbRun('UPDATE users SET two_fa_code=?, two_fa_expires=?, two_fa_attempts=0, two_fa_resends=0 WHERE id=?',
            [sha256(code), expires, user.id]);
        } catch (e) {
          return res.status(500).json({ error: 'Database error.', message: 'Database error.' });
        }
        const username = `${user.first_name} ${user.last_name}`.trim();
        const emailSent = await sendMail(
          user.email,
          'Your ZamboAlert Login 2FA Code',
          `Your 2FA code is: ${code}. It expires in 5 minutes.`,
          twoFaEmailHtml(username, code),
          code
        );
        // In production nobody can see the code without the email. Outside
        // production (a laptop backend with no internet) sendMail printed it
        // in the console, so still ask for it.
        if (!emailSent && IS_PROD) {
          return res.status(503).json({ error: 'Could not send the 2FA email. Please try again shortly.', message: 'Could not send the 2FA email. Please try again shortly.' });
        }
        return res.json({
          message: emailSent
            ? 'Credentials accepted. 2FA verification code sent to your email.'
            : 'Email could not be sent. Use the code printed in the backend window.',
          username: `${user.first_name} ${user.last_name}`.trim(),
          email: user.email,
          requires2fa: true,
          emailSent,
        });
      }

      // Mobile users: direct token response
      const session = buildSession(user, req.ip);
      return res.json({
        success: true, user: buildPublicUser(user), session,
        token: session.token, message: 'Signed in successfully.',
      });
    }
  );
});

// POST /api/auth/verify-2fa
app.post('/api/auth/verify-2fa', async (req, res) => {
  const usernameOrEmail = (req.body.username || req.body.email || '').toString().trim().toLowerCase();
  const code = (req.body.code || '').toString().trim();
  const fail = (status, msg) => res.status(status).json({ error: msg, message: msg });
  if (!usernameOrEmail) return fail(400, 'Username or email is required.');
  if (!code) return fail(400, 'Enter the 2FA code from your email.');

  let user;
  try {
    user = await dbGet('SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?', [usernameOrEmail, usernameOrEmail]);
  } catch (e) {
    return fail(500, 'Database error.');
  }
  if (!user) return fail(404, 'User account not found.');
  if (!DASHBOARD_ROLES.has(user.role)) return fail(403, 'This account cannot use the dashboard.');
  if (isOfficialPending(user)) return fail(403, OFFICIAL_PENDING_MSG);

  // There must be a pending challenge created by a password-verified login.
  if (!user.two_fa_code || !user.two_fa_expires) return fail(400, 'Sign in again to get a new code.');
  if (Date.now() > Number(user.two_fa_expires)) return fail(400, '2FA code has expired.');

  if (!hashesEqual(user.two_fa_code, sha256(code))) {
    try {
      const burned = await countWrongGuess(user.id, 'two_fa_code', 'two_fa_expires', 'two_fa_attempts', user.two_fa_code);
      return burned ? fail(429, 'Too many attempts. Sign in again.') : fail(400, 'Invalid 2FA code.');
    } catch (e) {
      return fail(500, 'Database error.');
    }
  }

  // Consume the challenge; if it was cleared or replaced meanwhile, refuse.
  try {
    const result = await dbRun(
      'UPDATE users SET two_fa_code=NULL, two_fa_expires=NULL, two_fa_attempts=0, two_fa_resends=0 WHERE id=? AND two_fa_code=?',
      [user.id, user.two_fa_code]
    );
    if (result.changes !== 1) return fail(400, 'Sign in again to get a new code.');
  } catch (e) {
    return fail(500, 'Database error.');
  }

  const deviceToken = await trustDevice(user.id);
  return res.json({ ...buildDashboardSession(user), deviceToken });
});

// POST /api/auth/forgot-password  /  POST /api/auth/request-reset
const handleForgotPassword = async (req, res) => {
  const email = (req.body.email || req.body.username || '').trim().toLowerCase();
  if (!email) return res.status(400).json({ error: 'Email is required.', message: 'Email is required.' });

  db.get('SELECT * FROM users WHERE LOWER(email) = ?', [email], async (err, user) => {
    if (err) return res.status(500).json({ error: 'Database error.' });
    if (!user) return res.status(404).json({ error: 'No account found for that email.', message: 'No account found for that email.' });

    const code = generateCode();
    // Stored hashed, valid 15 minutes, with a fresh wrong-guess counter.
    try {
      await dbRun('UPDATE users SET password_reset_code=?, password_reset_expires=?, password_reset_attempts=0 WHERE id=?',
        [sha256(code), Date.now() + PASSWORD_RESET_TTL_MS, user.id]);
    } catch (e) {
      return res.status(500).json({ error: 'Database error.', message: 'Database error.' });
    }

    const username = `${user.first_name} ${user.last_name}`.trim();
    const html = `<div style="font-family:sans-serif;padding:20px;max-width:500px;margin:auto;">
      <h2 style="color:#b91c1c;">ZamboAlert Security</h2>
      <p>Hello <strong>${username}</strong>, your password reset code is:</p>
      <div style="font-size:24px;font-weight:bold;text-align:center;padding:15px;background:#fef2f2;color:#b91c1c;margin:20px 0;letter-spacing:4px;">${code}</div>
      <p style="font-size:12px;color:#6b7280;">Expires in 15 minutes. If you did not request this, ignore this email.</p>
    </div>`;
    const emailSent = await sendMail(user.email, 'Reset your ZamboAlert Password',
      `Your password reset code is: ${code}. Expires in 15 minutes.`, html, code);

    if (!emailSent) return res.status(503).json({ error: 'Could not send the reset email. Please try again shortly.', message: 'Could not send the reset email. Please try again shortly.' });
    return res.json({ success: true, message: 'Password reset code sent to your email.', email: user.email });
  });
};
app.post('/api/auth/forgot-password', handleForgotPassword);
app.post('/api/auth/request-reset', handleForgotPassword);

// POST /api/auth/reset-password
app.post('/api/auth/reset-password', async (req, res) => {
  const { email, code, newPassword } = req.body;
  if (!email || !code || !newPassword) return res.status(400).json({ error: 'All fields are required.' });

  const invalid = { error: 'Invalid or expired recovery code.', message: 'Invalid or expired recovery code.' };
  try {
    const user = await dbGet('SELECT * FROM users WHERE LOWER(email) = ?', [String(email).trim().toLowerCase()]);
    if (!user || !user.password_reset_code) return res.status(400).json(invalid);
    if (!user.password_reset_expires || Number(user.password_reset_expires) <= Date.now()) {
      return res.status(400).json(invalid);
    }
    if (!hashesEqual(user.password_reset_code, sha256(String(code).trim()))) {
      const burned = await countWrongGuess(user.id, 'password_reset_code', 'password_reset_expires',
        'password_reset_attempts', user.password_reset_code);
      if (burned) {
        const msg = 'Too many incorrect attempts. Request a new recovery code.';
        return res.status(429).json({ error: msg, message: msg });
      }
      return res.status(400).json(invalid);
    }

    const bcryptHash = await bcrypt.hash(newPassword, 10);
    // Only succeeds if the same code is still current (not burned/replaced meanwhile).
    const result = await dbRun(
      `UPDATE users SET password_hash=?, password_bcrypt=?, password_reset_code=NULL, password_reset_expires=NULL,
         password_reset_attempts=0, failed_attempts=0, lockout_until=NULL, is_verified=1
       WHERE id=? AND password_reset_code=?`,
      [sha256(newPassword), bcryptHash, user.id, user.password_reset_code]
    );
    if (result.changes !== 1) return res.status(400).json(invalid);
    // Every remembered browser must pass the 2FA code again.
    await dbRun('DELETE FROM trusted_devices WHERE user_id=?', [user.id]);
    return res.json({ success: true, message: 'Password reset successfully.' });
  } catch (e) {
    return res.status(500).json({ error: 'Failed to reset password.', message: 'Failed to reset password.' });
  }
});

// Rescuer ID-document uploads are authorized by the docUploadToken returned
// from /api/auth/signup (role rescuer). Returns the matching rescuer user row,
// or null when the token is missing, wrong, or expired.
const DOC_TOKEN_EXPIRED_MSG = 'Your verification session has expired. Sign in again to continue rescuer verification.';
async function findRescuerByDocToken(email, token) {
  if (typeof email !== 'string' || typeof token !== 'string' || !email.trim() || !token) return null;
  const user = await dbGet("SELECT * FROM users WHERE LOWER(email) = ? AND role = 'rescuer'", [email.trim().toLowerCase()]);
  if (!user || !user.doc_upload_token_hash) return null;
  if (!user.doc_upload_token_expires || Number(user.doc_upload_token_expires) <= Date.now()) return null;
  return hashesEqual(user.doc_upload_token_hash, sha256(token)) ? user : null;
}

// POST /api/auth/rescuer-status — the mobile app polls this (with the signup
// docUploadToken) while waiting for admin approval. Read-only: never sends mail.
app.post('/api/auth/rescuer-status', async (req, res) => {
  const { email, docUploadToken } = req.body || {};
  try {
    const user = await findRescuerByDocToken(email, docUploadToken);
    if (!user) return res.status(401).json({ error: DOC_TOKEN_EXPIRED_MSG, message: DOC_TOKEN_EXPIRED_MSG });
    return res.json({ status: user.is_rescuer_verified === 1 ? 'approved' : 'pending' });
  } catch (e) {
    return res.status(500).json({ error: 'Database error.' });
  }
});

// POST /api/auth/rescuer-verify  (mobile rescuer submits ID docs)
app.post('/api/auth/rescuer-verify', async (req, res) => {
  const { email, idType, idNumber, idFrontUri, idBackUri, docUploadToken } = req.body;
  if (!email || !idType || !idNumber) return res.status(400).json({ error: 'Email, ID type, and ID number are required.' });

  try {
    const user = await findRescuerByDocToken(email, docUploadToken);
    if (!user) return res.status(401).json({ error: DOC_TOKEN_EXPIRED_MSG, message: DOC_TOKEN_EXPIRED_MSG });
    if (user.is_rescuer_verified === 1) {
      const msg = 'This rescuer account is already approved. Its ID documents cannot be changed here.';
      return res.status(409).json({ error: msg, message: msg });
    }
    const result = await dbRun(
      'UPDATE users SET id_type=?, id_number=?, id_front_uri=?, id_back_uri=?, is_rescuer_verified=0 WHERE id=? AND role=?',
      [String(idType).trim(), String(idNumber).trim(), idFrontUri || '', idBackUri || '', user.id, 'rescuer']
    );
    if (result.changes === 0) return res.status(404).json({ error: 'Rescuer account not found.' });
    return res.json({ success: true, message: 'Verification documents submitted. Awaiting admin approval.' });
  } catch (e) {
    return res.status(500).json({ error: 'Database error.' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 4: Rescuers (SQLite relational table — web admin panel)
// ══════════════════════════════════════════════════════════════════════════════

// GET /api/rescuers — includes ID photos from matching users row (by email)
app.get('/api/rescuers', requireOfficial, (req, res) => {
  db.all(
    `SELECT r.*, u.id_front_uri AS id_front_uri, u.id_back_uri AS id_back_uri
     FROM rescuers r
     LEFT JOIN users u ON LOWER(TRIM(u.email)) = LOWER(TRIM(r.email)) AND u.role = 'rescuer'
     ORDER BY r.created_at DESC`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
      res.json(rows);
    }
  );
});

// GET /api/rescuers/locations — live positions of rescuers that have reported GPS.
// Declared before /api/rescuers/:id so the wildcard does not swallow it.
app.get('/api/rescuers/locations', requireOfficial, (req, res) => {
  db.all(
    `SELECT id, id_number, first_name, last_name, status, latitude, longitude, location_updated_at,
       location_accuracy AS accuracy, location_heading AS heading, location_speed AS speed,
       location_recorded_at AS recorded_at, pod_id, target_sos_id, target_sos_at
     FROM rescuers
     WHERE latitude IS NOT NULL AND longitude IS NOT NULL`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
      const now = Date.now();
      res.json(rows.map(({ target_sos_at, ...r }) => {
        const online = rescuerOnline(r.location_updated_at, now);
        // The SOS the rescuer picked on the phone: only while online and sent
        // within RESCUER_TARGET_FRESH_MS, else null.
        const pickedAt = Date.parse(target_sos_at || '');
        const fresh = Number.isFinite(pickedAt) && now - pickedAt <= RESCUER_TARGET_FRESH_MS;
        return { ...r, target_sos_id: online && fresh ? r.target_sos_id || null : null, online };
      }));
    }
  );
});

// GET /api/rescuers/me/session — the rescuer app polls this to find out that its
// account was deleted or un-approved (requireRescuer answers 401), so it can sign out.
app.get('/api/rescuers/me/session', requireRescuer, (req, res) => {
  res.json({ active: true });
});

// ── Rescuer profile (app Settings) ───────────────────────────────────────────
// Same requests, rules and answers as /api/citizens/me* (shared handlers in
// the "Mobile profile" section). PUT /me also writes the name and number to
// the rescuer's `rescuers` row, which the dashboard shows. Declared before the
// /api/rescuers/:id routes so "me" is never taken as an id.
app.get('/api/rescuers/me', requireRescuer, (req, res) => sendMobileProfile(res, req.mobileUser.userId));
app.put('/api/rescuers/me', requireRescuer, (req, res) =>
  saveMobileProfile(req, res, req.mobileUser.userId, { syncRescuerRow: true }));
app.put('/api/rescuers/me/photo', requireRescuer, (req, res) => saveMobileProfilePhoto(req, res, req.mobileUser.userId));
app.delete('/api/rescuers/me/photo', requireRescuer, (req, res) => deleteMobileProfilePhoto(res, req.mobileUser.userId));
app.get('/api/rescuers/me/photo', requireRescuer, (req, res) => sendMobileProfilePhoto(res, req.mobileUser.userId));
app.post('/api/rescuers/me/password', requireRescuer, (req, res) => changeMobilePassword(req, res, req.mobileUser.userId));

/** Optional number field: undefined/null → null; else must be a finite number in [min, max] (or [min, max) when maxExclusive). Returns { ok, value }. */
function optionalNumber(v, min, max, maxExclusive = false) {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || (maxExclusive ? v >= max : v > max)) {
    return { ok: false, value: null };
  }
  return { ok: true, value: v };
}

/** Is the rescuer online: last contact (location_updated_at) within RESCUER_ONLINE_MS. */
function rescuerOnline(locationUpdatedAt, now = Date.now()) {
  const t = Date.parse(locationUpdatedAt || '');
  return Number.isFinite(t) && now - t <= RESCUER_ONLINE_MS;
}

// POST /api/rescuers/me/location — rescuer mobile app reports its own GPS.
// Body { lat, lng, accuracy?, heading?, speed?, recordedAt?, ageMs?, targetSosId? }.
// targetSosId is the server SOS the rescuer picked on the phone (string, up to
// 64 chars, trimmed); null or '' clears it, absent keeps it. Does not touch
// the rescuer's status. location_updated_at is always the server time of this
// contact (the online rule); the position fields only move forward in fix
// time, so a late fix never replaces a newer one.
app.post('/api/rescuers/me/location', requireRescuer, async (req, res) => {
  const body = req.body || {};
  if (!validNumber(body.lat, -90, 90) || !validNumber(body.lng, -180, 180)) {
    return res.status(400).json({ message: 'Valid lat (-90..90) and lng (-180..180) are required.' });
  }
  const accuracy = optionalNumber(body.accuracy, 0, 10000);
  if (!accuracy.ok) return res.status(400).json({ message: 'accuracy must be a number from 0 to 10000 (meters).' });
  const heading = optionalNumber(body.heading, 0, 360, true);
  if (!heading.ok) return res.status(400).json({ message: 'heading must be a number from 0 to below 360 (degrees).' });
  const speed = optionalNumber(body.speed, 0, 200);
  if (!speed.ok) return res.status(400).json({ message: 'speed must be a number from 0 to 200 (m/s).' });
  // undefined: keep the stored pick (older apps never send it).
  let targetSosId;
  if (body.targetSosId === null) targetSosId = null;
  else if (body.targetSosId !== undefined) {
    if (typeof body.targetSosId !== 'string' || body.targetSosId.trim().length > TARGET_SOS_ID_MAX_LEN) {
      return res.status(400).json({ message: 'targetSosId must be a string of up to 64 characters, or null.' });
    }
    targetSosId = body.targetSosId.trim() || null;
  }

  const nowMs = Date.now();
  let recordedMs = nowMs;
  // ageMs (how long ago the fix was taken) is immune to a wrong phone clock,
  // so when present it wins over recordedAt.
  const ageMs = optionalNumber(body.ageMs, 0, LOCATION_MAX_AGE_MS);
  if (!ageMs.ok) return res.status(400).json({ message: 'ageMs must be a number from 0 to 600000.' });
  if (ageMs.value !== null) {
    recordedMs = nowMs - ageMs.value;
  } else if (body.recordedAt !== undefined && body.recordedAt !== null) {
    if (typeof body.recordedAt === 'number') recordedMs = body.recordedAt;
    else if (typeof body.recordedAt === 'string' && body.recordedAt.trim()) recordedMs = Date.parse(body.recordedAt);
    else recordedMs = NaN;
    if (!Number.isFinite(recordedMs)) {
      return res.status(400).json({ message: 'recordedAt must be ms since epoch or an ISO time.' });
    }
  }
  // A phone clock running ahead is trusted only up to the server's now.
  if (recordedMs > nowMs + LOCATION_FUTURE_SKEW_MS) recordedMs = nowMs;
  if (nowMs - recordedMs > LOCATION_MAX_AGE_MS) {
    return res.status(400).json({ message: 'Location fix is too old.' });
  }
  const recordedAt = new Date(recordedMs).toISOString();
  const updatedAt = new Date(nowMs).toISOString();
  const email = req.mobileUser.email || '';
  // The SOS pick is written by both updates below (a late fix still carries the current pick).
  const targetSet = targetSosId === undefined ? '' : ', target_sos_id=?, target_sos_at=?';
  const targetParams = targetSosId === undefined ? [] : [targetSosId, targetSosId === null ? null : updatedAt];
  try {
    // ISO strings of the same format compare correctly as text.
    const stored = await dbRun(
      `UPDATE rescuers SET latitude=?, longitude=?, location_accuracy=?, location_heading=?, location_speed=?,
         location_recorded_at=?, location_updated_at=?${targetSet}
       WHERE LOWER(TRIM(email))=LOWER(TRIM(?)) AND (location_recorded_at IS NULL OR location_recorded_at <= ?)`,
      [body.lat, body.lng, accuracy.value, heading.value, speed.value, recordedAt, updatedAt, ...targetParams, email, recordedAt]
    );
    if (stored.changes > 0) return res.json({ message: 'Location updated.', updatedAt, stored: true });
    // Either no rescuer row, or it already holds a newer fix: only note the contact.
    const touched = await dbRun(
      `UPDATE rescuers SET location_updated_at=?${targetSet} WHERE LOWER(TRIM(email))=LOWER(TRIM(?))`,
      [updatedAt, ...targetParams, email]
    );
    if (touched.changes === 0) return res.status(404).json({ message: 'Rescuer profile not found.' });
    return res.json({ message: 'A newer location is already stored.', updatedAt, stored: false });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to update location', error: err.message });
  }
});

// ── Rescuer's own LoRa pod ────────────────────────────────────────────────────
// A rescuer may register one pod (its 8-char hex nodeId) so maps can draw the
// pod and the rescuer as one marker. A pod belongs to at most one rescuer
// (unique index on rescuers.pod_id). Declared before /api/rescuers/:id/pod and
// the other /api/rescuers/:id routes so "me" is never taken as an id.

const POD_ID_RE = /^[0-9A-F]{8}$/;
const POD_ID_FORMAT_MSG = 'Pod ID must be 8 characters (0-9, A-F).';
const POD_TAKEN_MSG = 'This pod is registered to another rescuer.';

/** Is this nodeId in the live hardware pod store (within POD_TTL_MS)? */
function podSeen(podId) {
  if (!podId) return false;
  const cutoff = Date.now() - POD_TTL_MS;
  return podTelemetry.some(p => p.nodeId === podId && Date.parse(p.receivedAt) >= cutoff);
}

// GET /api/rescuers/me/pod
app.get('/api/rescuers/me/pod', requireRescuer, async (req, res) => {
  try {
    const rescuer = await findRescuerRowByEmail(req.mobileUser.email);
    if (!rescuer) return res.status(404).json({ message: 'Rescuer profile not found.' });
    const podId = rescuer.pod_id || null;
    res.json({ podId, seen: podSeen(podId) });
  } catch (err) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// PUT /api/rescuers/me/pod — body { podId }; replaces the rescuer's previous pod.
app.put('/api/rescuers/me/pod', requireRescuer, async (req, res) => {
  const raw = (req.body || {}).podId;
  const podId = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!POD_ID_RE.test(podId)) return res.status(400).json({ message: POD_ID_FORMAT_MSG });
  try {
    const rescuer = await findRescuerRowByEmail(req.mobileUser.email);
    if (!rescuer) return res.status(404).json({ message: 'Rescuer profile not found.' });
    const holder = await dbGet('SELECT id FROM rescuers WHERE pod_id=? AND id<>?', [podId, rescuer.id]);
    if (holder) return res.status(409).json({ message: POD_TAKEN_MSG });
    try {
      await dbRun('UPDATE rescuers SET pod_id=? WHERE id=?', [podId, rescuer.id]);
    } catch (err) {
      // Another rescuer took it between the check and the write (unique index).
      if (err && err.code === 'SQLITE_CONSTRAINT') return res.status(409).json({ message: POD_TAKEN_MSG });
      throw err;
    }
    res.json({ podId, seen: podSeen(podId) });
  } catch (err) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// DELETE /api/rescuers/me/pod
app.delete('/api/rescuers/me/pod', requireRescuer, async (req, res) => {
  try {
    const r = await dbRun('UPDATE rescuers SET pod_id=NULL WHERE LOWER(TRIM(email))=LOWER(TRIM(?))', [req.mobileUser.email || '']);
    if (r.changes === 0) return res.status(404).json({ message: 'Rescuer profile not found.' });
    res.json({ podId: null });
  } catch (err) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// DELETE /api/rescuers/:id/pod — an official unlinks a rescuer's pod.
app.delete('/api/rescuers/:id/pod', requireOfficial, async (req, res) => {
  try {
    const r = await dbRun('UPDATE rescuers SET pod_id=NULL WHERE id=?', [req.params.id]);
    if (r.changes === 0) return res.status(404).json({ message: 'Rescuer not found.' });
    res.json({ podId: null });
  } catch (err) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// ── Rescuer's own dispatch assignment (rescuer mobile app) ────────────────────
// The rescuer row is found by the session email (same as /me/location). Progress
// is mirrored onto the SOS so the citizen's phone and the dashboard see it.

function findRescuerRowByEmail(email) {
  return dbGet('SELECT * FROM rescuers WHERE LOWER(TRIM(email))=LOWER(TRIM(?))', [email || '']);
}

/** The rescuer's current assignment with a summary of its target, or null. */
async function buildAssignment(rescuer) {
  if (!rescuer || !rescuer.assigned_target_type) return null;
  const targetType = rescuer.assigned_target_type;
  const targetId = rescuer.assigned_target_id === null ? null : String(rescuer.assigned_target_id);
  let target = null;
  if (targetType === 'alert' && targetId) {
    const s = await dbGet('SELECT name, lat, lng, disaster_type, last_seen_at, status FROM citizen_sos WHERE id=?', [targetId]);
    if (s) {
      target = {
        name: s.name, lat: s.lat, lng: s.lng, disasterType: s.disaster_type,
        lastSeenAt: s.last_seen_at, sosStatus: s.status,
      };
    }
  } else if (targetType === 'victim' && targetId) {
    const v = await dbGet(
      'SELECT victim_name, location, latitude, longitude, status, disaster_type FROM casualty_logs WHERE id=?', [targetId]);
    if (v) {
      target = {
        name: v.victim_name, location: v.location, lat: v.latitude, lng: v.longitude,
        status: v.status, disasterType: v.disaster_type,
      };
    }
  }
  return {
    targetType,
    targetId,
    targetName: rescuer.assigned_target_name || null,
    // Rows dispatched before assignment_status existed count as just assigned.
    status: rescuer.assignment_status || 'assigned',
    assignedAt: rescuer.assigned_at || null,
    acceptedAt: rescuer.assignment_accepted_at || null,
    arrivedAt: rescuer.assignment_arrived_at || null,
    target,
  };
}

const NO_ASSIGNMENT_MSG = 'You have no active assignment.';

// GET /api/rescuers/me/assignment
app.get('/api/rescuers/me/assignment', requireRescuer, async (req, res) => {
  try {
    const rescuer = await findRescuerRowByEmail(req.mobileUser.email);
    res.json({ assignment: await buildAssignment(rescuer) });
  } catch (err) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// POST /api/rescuers/me/assignment/accept — assigned -> accepted. Idempotent.
app.post('/api/rescuers/me/assignment/accept', requireRescuer, async (req, res) => {
  try {
    const rescuer = await findRescuerRowByEmail(req.mobileUser.email);
    if (!rescuer || !rescuer.assigned_target_type) return res.status(409).json({ message: NO_ASSIGNMENT_MSG });
    if (rescuer.assignment_status !== 'accepted' && rescuer.assignment_status !== 'arrived') {
      const now = new Date().toISOString();
      await dbRun("UPDATE rescuers SET assignment_status='accepted', assignment_accepted_at=? WHERE id=?", [now, rescuer.id]);
      if (rescuer.assigned_target_type === 'alert') {
        await dbRun(
          "UPDATE citizen_sos SET status='accepted', accepted_at=? WHERE id=? AND assigned_rescuer_id=? AND status='assigned'",
          [now, rescuer.assigned_target_id, rescuer.id]
        );
      }
    }
    const fresh = await dbGet('SELECT * FROM rescuers WHERE id=?', [rescuer.id]);
    res.json({ assignment: await buildAssignment(fresh) });
  } catch (err) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// POST /api/rescuers/me/assignment/arrived — assigned/accepted -> arrived; the
// rescuer is now on scene. Fills accepted_at if the accept step was skipped. Idempotent.
app.post('/api/rescuers/me/assignment/arrived', requireRescuer, async (req, res) => {
  try {
    const rescuer = await findRescuerRowByEmail(req.mobileUser.email);
    if (!rescuer || !rescuer.assigned_target_type) return res.status(409).json({ message: NO_ASSIGNMENT_MSG });
    if (rescuer.assignment_status !== 'arrived') {
      const now = new Date().toISOString();
      // Only while the same assignment is still on the row: a Safe log can close
      // the SOS and free this rescuer between the read above and this write.
      const r = await dbRun(
        `UPDATE rescuers SET assignment_status='arrived', assignment_accepted_at=COALESCE(assignment_accepted_at, ?),
           assignment_arrived_at=?, status='on-scene'
         WHERE id=? AND assigned_target_type=? AND assigned_target_id=?`,
        [now, now, rescuer.id, rescuer.assigned_target_type, rescuer.assigned_target_id]
      );
      if (!r.changes) return res.status(409).json({ message: NO_ASSIGNMENT_MSG });
      if (rescuer.assigned_target_type === 'alert') {
        const arrived = await dbAll(
          `UPDATE citizen_sos SET status='arrived', accepted_at=COALESCE(accepted_at, ?), arrived_at=?
           WHERE id=? AND assigned_rescuer_id=? AND status IN ('assigned','accepted')
           RETURNING id, user_id`,
          [now, now, rescuer.assigned_target_id, rescuer.id]
        );
        pushSosEvent(arrived, 'arrived');
      }
    }
    const fresh = await dbGet('SELECT * FROM rescuers WHERE id=?', [rescuer.id]);
    res.json({ assignment: await buildAssignment(fresh) });
  } catch (err) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// GET /api/rescuers/:id — single rescuer with ID document photos for admin review
app.get('/api/rescuers/:id', requireOfficial, (req, res) => {
  db.get(
    `SELECT r.*, u.id_front_uri AS id_front_uri, u.id_back_uri AS id_back_uri
     FROM rescuers r
     LEFT JOIN users u ON LOWER(TRIM(u.email)) = LOWER(TRIM(r.email)) AND u.role = 'rescuer'
     WHERE r.id = ?`,
    [req.params.id],
    (err, row) => {
      if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
      if (!row) return res.status(404).json({ message: 'Rescuer not found.' });
      res.json(row);
    }
  );
});

// POST /api/rescuers/register — register from mobile app
app.post('/api/rescuers/register', async (req, res) => {
  const { email, first_name, last_name, phone_number, id_type, id_number, docUploadToken } = req.body;
  if (!email || !first_name || !last_name || !id_type || !id_number) {
    return res.status(400).json({ message: 'Required fields are missing.' });
  }
  // Same upload token as /api/auth/rescuer-verify: only the rescuer who signed
  // up (or signed in again while pending) can create or update their rescuers row.
  let tokenUser;
  try {
    tokenUser = await findRescuerByDocToken(email, docUploadToken);
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
  if (!tokenUser) return res.status(401).json({ error: DOC_TOKEN_EXPIRED_MSG, message: DOC_TOKEN_EXPIRED_MSG });
  try {
    const setting = await dbGet("SELECT value FROM settings WHERE key = 'require_rescuer_approval'");
    const autoApprove = !!(setting && setting.value === '0');
    const existing = await findRescuerRowByEmail(email);
    let rescuerId;
    let isVerified;
    if (existing) {
      if (existing.is_verified === 1) return res.status(400).json({ message: 'Email is already registered.' });
      // Unverified row (e.g. the rescuer finished the ID upload later): update it.
      // Status/approval stay as they are unless auto-approve applies.
      if (autoApprove) {
        await dbRun(
          `UPDATE rescuers SET first_name=?, last_name=?, phone_number=?, id_type=?, id_number=?, is_verified=1, status='available'
           WHERE id=?`,
          [first_name, last_name, phone_number || null, id_type, id_number, existing.id]
        );
      } else {
        await dbRun(
          'UPDATE rescuers SET first_name=?, last_name=?, phone_number=?, id_type=?, id_number=? WHERE id=?',
          [first_name, last_name, phone_number || null, id_type, id_number, existing.id]
        );
      }
      rescuerId = existing.id;
      isVerified = autoApprove;
    } else {
      try {
        const result = await dbRun(
          `INSERT INTO rescuers (email, first_name, last_name, phone_number, id_type, id_number, is_verified, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [email, first_name, last_name, phone_number || null, id_type, id_number,
            autoApprove ? 1 : 0, autoApprove ? 'available' : 'offline']
        );
        rescuerId = result.lastID;
      } catch (insertErr) {
        if (insertErr.message.includes('UNIQUE')) return res.status(400).json({ message: 'Email is already registered.' });
        throw insertErr;
      }
      isVerified = autoApprove;
    }
    if (isVerified) {
      // Keep the mobile auth table in sync so auto-approved rescuers can log in,
      // then email the code that finishes their signup.
      try {
        await dbRun("UPDATE users SET is_rescuer_verified=1 WHERE LOWER(email)=? AND role='rescuer'",
          [email.trim().toLowerCase()]);
        await sendRescuerApprovalCode(tokenUser);
      } catch (syncErr) {
        console.error('Auto-approve sync failed:', syncErr.message);
      }
    }
    const status = existing ? 200 : 201;
    res.status(status).json({
      message: isVerified
        ? 'Rescuer registered and auto-approved.'
        : (existing ? 'Rescuer details updated. Pending admin approval.' : 'Rescuer registered. Pending admin approval.'),
      rescuerId,
      isVerified,
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to register rescuer', error: err.message });
  }
});

// POST /api/rescuers/verify/:id
app.post('/api/rescuers/verify/:id', requireOfficial, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await dbRun("UPDATE rescuers SET is_verified=1, status='available' WHERE id=?", [id]);
    if (result.changes === 0) return res.status(404).json({ message: 'Rescuer not found.' });

    // Sync to mobile users table by email, then email the rescuer their code.
    const row = await dbGet('SELECT email FROM rescuers WHERE id=?', [id]);
    if (row && row.email) {
      const cleanEmail = row.email.toLowerCase();
      await dbRun('UPDATE users SET is_rescuer_verified=1 WHERE LOWER(email)=? AND role=?', [cleanEmail, 'rescuer']);
      const user = await dbGet("SELECT id FROM users WHERE LOWER(email)=? AND role='rescuer'", [cleanEmail]);
      if (user) await sendRescuerApprovalCode(user);
    }
    res.json({ message: 'Rescuer verified and approved successfully.' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to verify rescuer', error: err.message });
  }
});

// DELETE /api/rescuers/:id
// Deletes the rescuer completely: the admin-panel row (rescuers) AND the mobile
// login account (users), so the same email can sign up again. Field logs in
// rescuer_reports / casualty_logs are kept as history (they store the name and
// email as text, not a foreign key). Existing phone sessions stop working
// because requireRescuer checks that the account still exists.
app.delete('/api/rescuers/:id', requireOfficial, async (req, res) => {
  try {
    const row = await dbGet('SELECT id, email FROM rescuers WHERE id=?', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Rescuer not found.' });

    // An SOS this rescuer was on goes back to the queue for someone else.
    await returnRescuerSosToQueue(row.id);
    await dbRun('DELETE FROM rescuers WHERE id=?', [req.params.id]);
    await removeFromBackup(row.id);
    let accountDeleted = false;
    if (row.email) {
      await dbRun(
        "DELETE FROM push_tokens WHERE user_id IN (SELECT id FROM users WHERE LOWER(TRIM(email))=LOWER(TRIM(?)) AND role='rescuer')",
        [row.email]
      );
      const result = await dbRun(
        "DELETE FROM users WHERE LOWER(TRIM(email))=LOWER(TRIM(?)) AND role='rescuer'",
        [row.email]
      );
      accountDeleted = result.changes > 0;
    }
    res.json({
      message: 'Rescuer account deleted. The same email can register again. Their field logs were kept.',
      accountDeleted,
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete rescuer', error: err.message });
  }
});

// POST /api/rescuers/dispatch — send a rescuer to an SOS alert or a logged victim.
// rescuerId may be rescuers.id or id_number. Reassigning keeps both sides
// consistent: the rescuer's previous SOS goes back to the queue, and a rescuer
// previously on this SOS is released.
const DISPATCH_TARGET_TYPES = new Set(['alert', 'victim']);

// Dispatching a rescuer and sending one as backup each take several writes and
// undo what the other does, so they run one at a time, in the order received.
let dispatchQueue = Promise.resolve();
function oneDispatchAtATime(handler) {
  return (req, res) => {
    const run = dispatchQueue.then(() => handler(req, res));
    dispatchQueue = run.catch(() => {});
    return run;
  };
}

app.post('/api/rescuers/dispatch', requireOfficial, oneDispatchAtATime(async (req, res) => {
  const { rescuerId, targetType, targetId, targetName } = req.body || {};
  if (!rescuerId || !targetType) return res.status(400).json({ message: 'Rescuer ID and Target Type are required.' });
  if (!DISPATCH_TARGET_TYPES.has(targetType)) {
    return res.status(400).json({ message: 'Target Type must be "alert" or "victim".' });
  }
  if (targetId === undefined || targetId === null || String(targetId).trim() === '') {
    return res.status(400).json({ message: 'Target ID is required.' });
  }
  const tId = String(targetId).trim();
  try {
    // Prefer an exact rescuers.id match over an id_number match.
    const rescuer = await dbGet(
      'SELECT * FROM rescuers WHERE id=? OR id_number=? ORDER BY (id=?) DESC LIMIT 1',
      [rescuerId, rescuerId, rescuerId]
    );
    if (!rescuer) return res.status(404).json({ message: 'Rescuer not found.' });
    if (rescuer.is_verified !== 1) return res.status(409).json({ message: 'This rescuer is not approved yet.' });

    let sos = null;
    if (targetType === 'alert') {
      sos = await dbGet('SELECT id, name, status, assigned_rescuer_id FROM citizen_sos WHERE id=?', [tId]);
      if (!sos) return res.status(404).json({ message: 'SOS alert not found.' });
      if (!OPEN_SOS_STATUSES.has(sos.status)) return res.status(409).json({ message: 'This SOS is already closed.' });
    }

    const now = new Date().toISOString();
    // The rescuer leaves their previous SOS: it goes back to the queue.
    if (rescuer.assigned_target_type === 'alert' && rescuer.assigned_target_id &&
        !(sos && rescuer.assigned_target_id === sos.id)) {
      await returnSosToQueue(rescuer.assigned_target_id, rescuer.id);
    }
    // Someone else was on this SOS: release them.
    if (sos && sos.assigned_rescuer_id !== null && Number(sos.assigned_rescuer_id) !== Number(rescuer.id)) {
      await releaseRescuerFromSos(sos);
    }

    await dbRun(
      `UPDATE rescuers SET status='en-route', assigned_target_type=?, assigned_target_id=?, assigned_target_name=?,
         assignment_status='assigned', assigned_at=?, assignment_accepted_at=NULL, assignment_arrived_at=NULL
       WHERE id=?`,
      [targetType, tId, targetName || (sos && sos.name) || null, now, rescuer.id]
    );
    if (sos) {
      // First as a new rescuer for this SOS (the citizen is told), else as the
      // rescuer it already has, sent again (progress restarts, nobody is told).
      const assign = sameRescuer => dbAll(
        `UPDATE citizen_sos SET status='assigned', assigned_rescuer_id=?, assigned_at=?, accepted_at=NULL, arrived_at=NULL
         WHERE id=? AND status IN ${OPEN_SOS_SQL} AND assigned_rescuer_id ${sameRescuer ? 'IS' : 'IS NOT'} ?
         RETURNING id, user_id`,
        [rescuer.id, now, sos.id, rescuer.id]
      );
      const assigned = await assign(false);
      pushSosEvent(assigned, 'assigned');
      if (!assigned.length && !(await assign(true)).length) {
        // The SOS was closed while we were dispatching: do not leave the rescuer en route.
        await dbRun(`UPDATE rescuers SET ${RELEASE_RESCUER_SET} WHERE id=?`, [rescuer.id]);
        return res.status(409).json({ message: 'This SOS is already closed.' });
      }
    }
    // Only now that the dispatch stands: they no longer go to a backup call.
    await leaveBackupCalls(rescuer.id);
    res.json({ message: 'Rescuer dispatched successfully.', rescuerId: rescuer.id });
  } catch (err) {
    res.status(500).json({ message: 'Failed to dispatch rescuer', error: err.message });
  }
}));

/**
 * Take a rescuer (id, assigned_target_type, assigned_target_id) off their
 * assignment. An open SOS they were on goes back to the queue.
 */
async function recallRescuer(r) {
  if (r.assigned_target_type === 'alert' && r.assigned_target_id) await returnSosToQueue(r.assigned_target_id, r.id);
  await dbRun(`UPDATE rescuers SET ${RELEASE_RESCUER_SET} WHERE id=?`, [r.id]);
}

// POST /api/rescuers/resolve/:id — recall: releases the rescuer. An open SOS it
// was on goes back to the queue so another rescuer can be sent.
app.post('/api/rescuers/resolve/:id', requireOfficial, async (req, res) => {
  const { id } = req.params;
  try {
    const rows = await dbAll(
      'SELECT id, assigned_target_type, assigned_target_id FROM rescuers WHERE id=? OR id_number=?', [id, id]);
    for (const r of rows) await recallRescuer(r);
    res.json({ message: 'Rescuer dispatch resolved successfully.' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to resolve rescuer dispatch', error: err.message });
  }
});

// ── Backup calls ──────────────────────────────────────────────────────────────
// A rescuer whose job is too big asks other rescuers to come. Who called and who
// is coming lives only in backup_calls / backup_responders: none of these routes
// touches rescuers.status or assigned_*, except the recall inside /send.

const BACKUP_REASONS = new Map([
  ['people', 'More people'],
  ['medical', 'Medical help'],
  ['equipment', 'Equipment'],
  ['transport', 'Transport'],
]);
// A rescuer SOS (kind 'sos'): the rescuer is trapped or hurt. Stored with this
// reason and no head count (people_needed 0): nobody is ever refused as "full".
const RESCUER_SOS_REASON = 'sos';
const BACKUP_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const BACKUP_CALL_NOT_FOUND_MSG = 'Backup call not found.';
// Refusals (409): `code` for the app, `message` for the person.
const BACKUP_REFUSALS = {
  id_taken: 'This backup call id is already used by another rescuer.',
  already_open: 'You already have an open backup call.',
  own_call: 'This is your own backup call.',
  closed: 'This backup call is already closed.',
  assigned: 'You are assigned to a citizen. The barangay can reassign you.',
  has_open_call: 'You have an open backup call. Close it before going to another one.',
  other_call: 'You are already going to another backup call.',
  full: 'Enough rescuers are already coming.',
  not_responding: 'You are not going to this backup call.',
  not_approved: 'This rescuer is not approved yet.',
};
// The same refusals when an official sends somebody else.
const BACKUP_SEND_REFUSALS = {
  own_call: 'This rescuer made this backup call.',
  has_open_call: 'This rescuer has an open backup call of their own.',
};
function refuseBackup(res, code, extra = {}) {
  return res.status(409).json({ code, message: BACKUP_REFUSALS[code], ...extra });
}

const OPEN_BACKUP_IDS_SQL = "(SELECT id FROM backup_calls WHERE status='open')";

/**
 * Everything that decides whether a rescuer may go to a call, as one row
 * (parameters: call id, rescuers.id). The writes below use it as the condition
 * of their single INSERT / UPDATE. SQLite runs one writing statement at a time,
 * so nothing can change between that check and the write: the last place goes to
 * one rescuer and nobody ends up on two open calls. Read on its own it tells why
 * a write was refused.
 */
const BACKUP_FACTS_SQL = `
  SELECT q.call_id, q.rescuer_id, c.status AS call_status, r.id IS NOT NULL AS rescuer_found,
    c.rescuer_id IS q.rescuer_id AS own,
    r.is_verified IS 1 AS approved,
    EXISTS (SELECT 1 FROM users u WHERE LOWER(TRIM(u.email))=LOWER(TRIM(r.email))
      AND u.role='rescuer' AND u.is_rescuer_verified=1) AS can_sign_in,
    r.assigned_target_type IS NOT NULL AS assigned,
    EXISTS (SELECT 1 FROM backup_calls o WHERE o.rescuer_id=q.rescuer_id AND o.status='open') AS has_open_call,
    EXISTS (SELECT 1 FROM backup_responders o WHERE o.rescuer_id=q.rescuer_id AND o.call_id<>q.call_id
      AND o.call_id IN ${OPEN_BACKUP_IDS_SQL}) AS on_other_call,
    (c.kind IS NOT 'sos' AND (SELECT COUNT(*) FROM backup_responders o WHERE o.call_id=q.call_id) >= c.people_needed) AS full,
    (SELECT o.state FROM backup_responders o WHERE o.call_id=q.call_id AND o.rescuer_id=q.rescuer_id) AS my_state
  FROM (SELECT ? AS call_id, ? AS rescuer_id) q
  LEFT JOIN backup_calls c ON c.id=q.call_id
  LEFT JOIN rescuers r ON r.id=q.rescuer_id`;
const BACKUP_JOIN_OK = `call_status='open' AND NOT own AND can_sign_in AND NOT assigned
  AND NOT has_open_call AND NOT on_other_call AND NOT full AND my_state IS NULL`;
const BACKUP_SEND_OK = "call_status='open' AND NOT own AND approved AND NOT has_open_call";

function backupFacts(callId, rescuerId) {
  return dbGet(BACKUP_FACTS_SQL, [callId, rescuerId]);
}

/** Puts a rescuer on a call if `condition` holds. Returns whether a row was added. */
async function addBackupResponder(callId, rescuerId, condition, sentBy) {
  const r = await dbRun(
    `INSERT INTO backup_responders (call_id, rescuer_id, state, sent_by, joined_at)
     SELECT call_id, rescuer_id, 'coming', ?, ? FROM (${BACKUP_FACTS_SQL}) WHERE ${condition}`,
    [sentBy, new Date().toISOString(), callId, rescuerId]
  );
  return r.changes > 0;
}

/** Takes a rescuer off the open call they were going to. Their own call stays open. */
function leaveBackupCalls(rescuerId) {
  return dbRun(`DELETE FROM backup_responders WHERE rescuer_id=? AND call_id IN ${OPEN_BACKUP_IDS_SQL}`, [rescuerId]);
}

/** Closes a call if it is still open. */
function closeBackupCall(callId, closedBy) {
  return dbRun("UPDATE backup_calls SET status='closed', closed_at=?, closed_by=? WHERE id=? AND status='open'",
    [new Date().toISOString(), closedBy, callId]);
}

/**
 * A deleted or un-approved rescuer: closes their open call and takes them off
 * the one they were going to. Call it after the account change is written: from
 * then on they cannot open or join a call again.
 */
async function removeFromBackup(rescuerId) {
  await dbRun("UPDATE backup_calls SET status='closed', closed_at=?, closed_by='removed' WHERE rescuer_id=? AND status='open'",
    [new Date().toISOString(), rescuerId]);
  await leaveBackupCalls(rescuerId);
}

/**
 * Closes calls older than BACKUP_CALL_TTL_MS. Every route runs it first. A
 * rescuer SOS stays open until the rescuer or an official closes it.
 */
function expireBackupCalls() {
  const now = Date.now();
  return dbRun("UPDATE backup_calls SET status='closed', closed_at=?, closed_by='expired' WHERE status='open' AND kind<>'sos' AND created_at < ?",
    [new Date(now).toISOString(), new Date(now - BACKUP_CALL_TTL_MS).toISOString()]);
}

// Columns of rescuer `r` that a call shows (all null when the rescuer was deleted).
const BACKUP_RESCUER_COLS = `r.first_name AS rescuer_first_name, r.last_name AS rescuer_last_name,
  r.latitude, r.longitude, r.location_accuracy, r.location_recorded_at, r.location_updated_at`;

/**
 * Where the caller is: the newer of the fix sent with the call and their live
 * location. It stays after they go offline; locatedAt says how old it is.
 */
function backupCallerPosition(row) {
  const none = { lat: null, lng: null, accuracy: null, locatedAt: null };
  const own = Number.isFinite(row.lat) && Number.isFinite(row.lng)
    ? { lat: row.lat, lng: row.lng, accuracy: null, locatedAt: row.located_at } : null;
  // A position set from the dashboard, or from before location_recorded_at
  // existed, has only the contact time.
  const live = Number.isFinite(row.latitude) && Number.isFinite(row.longitude)
    ? { lat: row.latitude, lng: row.longitude, accuracy: row.location_accuracy ?? null,
        locatedAt: row.location_recorded_at || row.location_updated_at || null } : null;
  if (!own || !live) return live || own || none;
  return Date.parse(live.locatedAt || '') >= Date.parse(own.locatedAt) ? live : own;
}

function backupResponderObject(row, now) {
  const online = rescuerOnline(row.location_updated_at, now);
  const located = online && Number.isFinite(row.latitude) && Number.isFinite(row.longitude);
  return {
    rescuerId: row.rescuer_id,
    name: sosRescuerName(row) || 'Rescuer',
    state: row.state,
    sentByOfficial: Boolean(row.sent_by),
    online,
    lat: located ? row.latitude : null,
    lng: located ? row.longitude : null,
    joinedAt: row.joined_at,
    arrivedAt: row.arrived_at || null,
  };
}

/**
 * Calls matching `where` (on backup_calls `c`) as the API shows them: rescuer
 * SOS first, then newest first. `viewerId` is the asking rescuer's
 * rescuers.id, null for an official.
 */
async function listBackupCalls(where, params, viewerId) {
  const calls = await dbAll(
    `SELECT c.*, ${BACKUP_RESCUER_COLS} FROM backup_calls c LEFT JOIN rescuers r ON r.id=c.rescuer_id
     WHERE ${where} ORDER BY c.kind='sos' DESC, c.created_at DESC, c.rowid DESC`, params);
  const responders = await dbAll(
    `SELECT b.*, ${BACKUP_RESCUER_COLS} FROM backup_responders b LEFT JOIN rescuers r ON r.id=b.rescuer_id
     WHERE b.call_id IN (SELECT c.id FROM backup_calls c WHERE ${where}) ORDER BY b.joined_at, b.rowid`, params);
  const now = Date.now();
  return calls.map(c => {
    const going = responders.filter(b => b.call_id === c.id).map(b => backupResponderObject(b, now));
    const me = viewerId === null ? undefined : going.find(b => b.rescuerId === viewerId);
    const sos = c.kind === 'sos';
    return {
      id: c.id,
      kind: sos ? 'sos' : 'backup',
      reason: c.reason,
      // A rescuer SOS has no head count.
      peopleNeeded: sos ? null : c.people_needed,
      note: c.note || null,
      sosId: c.sos_id || null,
      status: c.status,
      createdAt: c.created_at,
      closedAt: c.closed_at || null,
      caller: {
        rescuerId: c.rescuer_id,
        name: sosRescuerName(c) || 'Rescuer',
        ...backupCallerPosition(c),
        online: rescuerOnline(c.location_updated_at, now),
      },
      responders: going,
      mine: viewerId !== null && c.rescuer_id === viewerId,
      myState: me ? me.state : null,
    };
  });
}

/** One call as the API shows it, or null. */
async function getBackupCall(id, viewerId) {
  return (await listBackupCalls('c.id=?', [id], viewerId))[0] || null;
}

// POST /api/backup-calls — a rescuer asks for backup. Body { id, kind?, reason,
// peopleNeeded, note?, sosId?, lat?, lng?, ageMs? }. The phone makes the id, so
// re-sending after a lost answer gives the stored call (200) and notifies nobody
// again. sosId is only shown, not checked against citizen_sos.
// kind 'sos' (absent = 'backup'): the rescuer is trapped or hurt. No reason or
// peopleNeeded needed (both ignored); it closes the rescuer's open backup call
// (closed_by 'sos') and takes its place. An open SOS refuses a new call
// (already_open), so a backup call never replaces an SOS.
app.post('/api/backup-calls', requireRescuer, async (req, res) => {
  const body = req.body || {};
  if (typeof body.id !== 'string' || !BACKUP_ID_RE.test(body.id)) {
    return res.status(400).json({ message: 'id must be 8 to 64 letters, digits or dashes.' });
  }
  const kind = body.kind === undefined || body.kind === null ? 'backup' : body.kind;
  if (kind !== 'backup' && kind !== 'sos') return res.status(400).json({ message: "kind must be 'backup' or 'sos'." });
  const isSos = kind === 'sos';
  if (!isSos && !BACKUP_REASONS.has(body.reason)) return res.status(400).json({ message: 'Invalid backup reason.' });
  if (!isSos && (!Number.isInteger(body.peopleNeeded) || !validNumber(body.peopleNeeded, 1, 10))) {
    return res.status(400).json({ message: 'peopleNeeded must be a whole number from 1 to 10.' });
  }
  const reason = isSos ? RESCUER_SOS_REASON : body.reason;
  const peopleNeeded = isSos ? 0 : body.peopleNeeded;
  let sosId = null;
  if (body.sosId !== undefined && body.sosId !== null) {
    if (typeof body.sosId !== 'string' || body.sosId.trim().length > TARGET_SOS_ID_MAX_LEN) {
      return res.status(400).json({ message: 'sosId must be a string of up to 64 characters, or null.' });
    }
    sosId = body.sosId.trim() || null;
  }
  const loc = parseSosLocation(body);
  if (!loc) return res.status(400).json({ message: 'lat (-90..90) and lng (-180..180) must be sent together.' });
  const ageMs = optionalNumber(body.ageMs, 0, BACKUP_MAX_AGE_MS);
  if (!ageMs.ok) return res.status(400).json({ message: 'ageMs must be a number from 0 to 86400000.' });
  const note = sanitizeDescription(body.note) || null;

  try {
    const rescuer = await findRescuerRowByEmail(req.mobileUser.email);
    if (!rescuer) return res.status(404).json({ message: 'Rescuer profile not found.' });
    await expireBackupCalls();
    // More than one try only if the rescuer's other open call closes in between.
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = Date.now();
      const locatedAt = loc.lat === null ? null : new Date(now - (ageMs.value ?? 0)).toISOString();
      // An SOS takes the place of the rescuer's open backup call. Not on a
      // re-send of a stored id: that call may be long closed, and the backup
      // call opened after it must stay.
      if (isSos && !(await dbGet('SELECT 1 FROM backup_calls WHERE id=?', [body.id]))) {
        await dbRun(
          "UPDATE backup_calls SET status='closed', closed_at=?, closed_by='sos' WHERE rescuer_id=? AND status='open' AND kind<>'sos'",
          [new Date(now).toISOString(), rescuer.id]
        );
      }
      // Nothing is stored when the id exists, the rescuer has an open call
      // (unique index), or the account was removed a moment ago.
      const created = await dbRun(
        `INSERT INTO backup_calls (id, rescuer_id, kind, reason, people_needed, note, sos_id, lat, lng, located_at, status, created_at)
         SELECT ?, r.id, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ? FROM rescuers r
         WHERE r.id=? AND EXISTS (SELECT 1 FROM users u WHERE u.id=? AND u.is_rescuer_verified=1)
         ON CONFLICT DO NOTHING`,
        [body.id, kind, reason, peopleNeeded, note, sosId, loc.lat, loc.lng, locatedAt, new Date(now).toISOString(),
          rescuer.id, String(req.mobileUser.userId)]
      );
      if (created.changes) {
        // With the call stored they cannot join another, so this is final.
        await leaveBackupCalls(rescuer.id);
        // No name or position in the text: it passes through Expo and Google.
        pushToAudience('rescuer', isSos ? {
          title: 'Rescuer SOS',
          body: 'A rescuer is trapped or hurt and needs help now.',
          channelId: 'backup',
          data: { type: 'backup', callId: body.id },
        } : {
          title: 'Backup needed',
          body: `A rescuer needs help: ${BACKUP_REASONS.get(reason)}.`,
          channelId: 'backup',
          data: { type: 'backup', callId: body.id },
        }, { exceptUserId: req.mobileUser.userId });
        return res.status(201).json({ call: await getBackupCall(body.id, rescuer.id) });
      }
      const same = await getBackupCall(body.id, rescuer.id);
      if (same) return same.mine ? res.json({ call: same }) : refuseBackup(res, 'id_taken');
      const [open] = await listBackupCalls("c.rescuer_id=? AND c.status='open'", [rescuer.id], rescuer.id);
      if (open) return refuseBackup(res, 'already_open', { call: open });
      if (!(await backupFacts(body.id, rescuer.id)).can_sign_in) return res.status(401).json({ message: RESCUER_PENDING_MSG });
    }
    return res.status(500).json({ message: 'Could not save the backup call.' });
  } catch (err) {
    return res.status(500).json({ message: 'Could not save the backup call.' });
  }
});

// GET /api/backup-calls — officials and rescuers: the open calls, newest first.
app.get('/api/backup-calls', requireReader, async (req, res) => {
  try {
    const rescuer = req.mobileUser ? await findRescuerRowByEmail(req.mobileUser.email) : null;
    await expireBackupCalls();
    res.json({ calls: await listBackupCalls("c.status='open'", [], rescuer ? rescuer.id : null) });
  } catch (err) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// POST /api/backup-calls/:id/join — "I'm coming". Idempotent.
app.post('/api/backup-calls/:id/join', requireRescuer, async (req, res) => {
  const id = String(req.params.id);
  try {
    const rescuer = await findRescuerRowByEmail(req.mobileUser.email);
    if (!rescuer) return res.status(404).json({ message: 'Rescuer profile not found.' });
    await expireBackupCalls();
    // More than one try only if the reason for the refusal is gone when we look.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await addBackupResponder(id, rescuer.id, BACKUP_JOIN_OK, null)) {
        return res.json({ call: await getBackupCall(id, rescuer.id) });
      }
      const facts = await backupFacts(id, rescuer.id);
      if (!facts.call_status) return res.status(404).json({ message: BACKUP_CALL_NOT_FOUND_MSG });
      if (facts.own) return refuseBackup(res, 'own_call');
      if (facts.call_status !== 'open') return refuseBackup(res, 'closed');
      if (facts.my_state) return res.json({ call: await getBackupCall(id, rescuer.id) });
      if (facts.assigned) return refuseBackup(res, 'assigned');
      if (facts.has_open_call) return refuseBackup(res, 'has_open_call');
      if (facts.on_other_call) return refuseBackup(res, 'other_call');
      if (facts.full) return refuseBackup(res, 'full');
      if (!facts.can_sign_in) return res.status(401).json({ message: RESCUER_PENDING_MSG });
    }
    return res.status(500).json({ message: 'Could not join the backup call.' });
  } catch (err) {
    return res.status(500).json({ message: 'Database error.' });
  }
});

// POST /api/backup-calls/:id/arrived — a responder reached the caller. Idempotent.
app.post('/api/backup-calls/:id/arrived', requireRescuer, async (req, res) => {
  const id = String(req.params.id);
  try {
    const rescuer = await findRescuerRowByEmail(req.mobileUser.email);
    if (!rescuer) return res.status(404).json({ message: 'Rescuer profile not found.' });
    await expireBackupCalls();
    const r = await dbRun(
      `UPDATE backup_responders SET state='arrived', arrived_at=?
       WHERE call_id=? AND rescuer_id=? AND state='coming' AND call_id IN ${OPEN_BACKUP_IDS_SQL}`,
      [new Date().toISOString(), id, rescuer.id]
    );
    const call = await getBackupCall(id, rescuer.id);
    if (!call) return res.status(404).json({ message: BACKUP_CALL_NOT_FOUND_MSG });
    if (!r.changes && call.myState !== 'arrived') {
      return refuseBackup(res, call.myState && call.status !== 'open' ? 'closed' : 'not_responding');
    }
    return res.json({ call });
  } catch (err) {
    return res.status(500).json({ message: 'Database error.' });
  }
});

// POST /api/backup-calls/:id/leave — a responder can no longer go. Idempotent;
// a closed call keeps its list of responders.
app.post('/api/backup-calls/:id/leave', requireRescuer, async (req, res) => {
  const id = String(req.params.id);
  try {
    const rescuer = await findRescuerRowByEmail(req.mobileUser.email);
    if (!rescuer) return res.status(404).json({ message: 'Rescuer profile not found.' });
    await expireBackupCalls();
    await dbRun(`DELETE FROM backup_responders WHERE call_id=? AND rescuer_id=? AND call_id IN ${OPEN_BACKUP_IDS_SQL}`,
      [id, rescuer.id]);
    const call = await getBackupCall(id, rescuer.id);
    if (!call) return res.status(404).json({ message: BACKUP_CALL_NOT_FOUND_MSG });
    return res.json({ call });
  } catch (err) {
    return res.status(500).json({ message: 'Database error.' });
  }
});

// POST /api/backup-calls/:id/close — backup no longer needed: the rescuer who
// called, or an official. Idempotent.
app.post('/api/backup-calls/:id/close', requireReader, async (req, res) => {
  const id = String(req.params.id);
  try {
    const rescuer = req.mobileUser ? await findRescuerRowByEmail(req.mobileUser.email) : null;
    if (req.mobileUser && !rescuer) return res.status(404).json({ message: 'Rescuer profile not found.' });
    await expireBackupCalls();
    const row = await dbGet('SELECT rescuer_id FROM backup_calls WHERE id=?', [id]);
    if (!row) return res.status(404).json({ message: BACKUP_CALL_NOT_FOUND_MSG });
    if (rescuer && row.rescuer_id !== rescuer.id) {
      return res.status(403).json({ message: 'Only the rescuer who called, or the barangay, can close this backup call.' });
    }
    await closeBackupCall(id, rescuer ? 'caller' : req.official.email || req.official.sub || 'official');
    return res.json({ call: await getBackupCall(id, rescuer ? rescuer.id : null) });
  } catch (err) {
    return res.status(500).json({ message: 'Database error.' });
  }
});

// POST /api/backup-calls/:id/send — an official sends a rescuer (body
// { rescuerId }: rescuers.id) to a call, also past peopleNeeded. They leave the
// call they were going to, and an SOS or victim assignment is recalled.
// Already on this call: nothing changes and nobody is notified.
app.post('/api/backup-calls/:id/send', requireOfficial, oneDispatchAtATime(async (req, res) => {
  const id = String(req.params.id);
  const raw = (req.body || {}).rescuerId;
  const rescuerId = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
  if (!Number.isSafeInteger(rescuerId) || rescuerId < 1) {
    return res.status(400).json({ message: 'Rescuer ID is required.' });
  }
  const sentBy = req.official.email || req.official.sub || 'official';
  try {
    await expireBackupCalls();
    // More than one try only if the rescuer joins or leaves a call in between.
    for (let attempt = 0; attempt < 3; attempt++) {
      // From another open call to this one in a single write, else as a new
      // responder. Either write decides by itself whether the send is allowed.
      const moved = await dbRun(
        `UPDATE backup_responders SET call_id=?, state='coming', sent_by=?, joined_at=?, arrived_at=NULL
         WHERE rescuer_id=? AND call_id<>? AND call_id IN ${OPEN_BACKUP_IDS_SQL}
           AND EXISTS (SELECT 1 FROM (${BACKUP_FACTS_SQL}) WHERE ${BACKUP_SEND_OK})`,
        [id, sentBy, new Date().toISOString(), rescuerId, id, id, rescuerId]
      );
      if (moved.changes
        || await addBackupResponder(id, rescuerId, `${BACKUP_SEND_OK} AND NOT on_other_call AND my_state IS NULL`, sentBy)) {
        // The send stands: only now take them off their assignment.
        const rescuer = await dbGet(
          `SELECT r.id, r.assigned_target_type, r.assigned_target_id,
             (SELECT u.id FROM users u WHERE LOWER(TRIM(u.email))=LOWER(TRIM(r.email)) AND u.role='rescuer') AS user_id
           FROM rescuers r WHERE r.id=?`, [rescuerId]);
        if (rescuer && rescuer.assigned_target_type) await recallRescuer(rescuer);
        if (rescuer) {
          pushToUser(rescuer.user_id, {
            title: 'You were sent as backup',
            body: 'Open ZamboAlert to see where to go.',
            channelId: 'backup',
            data: { type: 'backup', callId: id },
          });
        }
        return res.json({ call: await getBackupCall(id, null) });
      }
      const facts = await backupFacts(id, rescuerId);
      if (!facts.call_status) return res.status(404).json({ message: BACKUP_CALL_NOT_FOUND_MSG });
      if (!facts.rescuer_found) return res.status(404).json({ message: 'Rescuer not found.' });
      if (facts.own) return refuseBackup(res, 'own_call', { message: BACKUP_SEND_REFUSALS.own_call });
      if (facts.call_status !== 'open') return refuseBackup(res, 'closed');
      if (facts.my_state) return res.json({ call: await getBackupCall(id, null) });
      if (!facts.approved) return refuseBackup(res, 'not_approved');
      if (facts.has_open_call) return refuseBackup(res, 'has_open_call', { message: BACKUP_SEND_REFUSALS.has_open_call });
    }
    return res.status(500).json({ message: 'Could not send the rescuer.' });
  } catch (err) {
    return res.status(500).json({ message: 'Database error.' });
  }
}));

// POST /api/rescuers/location
app.post('/api/rescuers/location', requireOfficial, (req, res) => {
  const { rescuerId, latitude, longitude, status } = req.body;
  if (!rescuerId || latitude === undefined || longitude === undefined) {
    return res.status(400).json({ message: 'Rescuer ID, latitude, and longitude are required.' });
  }
  let sql = 'UPDATE rescuers SET latitude=?, longitude=?, location_updated_at=?';
  const params = [parseFloat(latitude), parseFloat(longitude), new Date().toISOString()];
  if (status) { sql += ', status=?'; params.push(status); }
  sql += ' WHERE id=? OR id_number=?';
  params.push(rescuerId, rescuerId);
  db.run(sql, params, err => {
    if (err) return res.status(500).json({ message: 'Failed to update location', error: err.message });
    res.json({ message: 'Location updated successfully.' });
  });
});

// POST /api/rescuers/assign-zone
app.post('/api/rescuers/assign-zone', requireOfficial, (req, res) => {
  const { rescuerId, zone, role } = req.body;
  if (!rescuerId || !zone) return res.status(400).json({ message: 'Rescuer ID and Zone are required.' });
  let sql = 'UPDATE rescuers SET assigned_zone=?';
  const params = [zone];
  if (role) { sql += ', role=?'; params.push(role); }
  sql += ' WHERE id=? OR id_number=?';
  params.push(rescuerId, rescuerId);
  db.run(sql, params, err => {
    if (err) return res.status(500).json({ message: 'Failed to assign zone', error: err.message });
    res.json({ message: `Zone updated to ${zone} successfully.` });
  });
});

// ── Legacy admin rescuers routes (mobile app uses these) ──────────────────────
app.get('/api/admin/rescuers', (req, res) => {
  // Returns users table rescuers (mobile registrations)
  db.all("SELECT * FROM users WHERE role='rescuer'", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows.map(u => ({
      id: u.id, firstName: u.first_name, lastName: u.last_name,
      email: u.email, contactNumber: u.contact_number,
      idType: u.id_type, idNumber: u.id_number,
      idFrontUri: u.id_front_uri || null,
      idBackUri: u.id_back_uri || null,
      isRescuerVerified: u.is_rescuer_verified,
      isVerified: !!u.is_verified,
    })));
  });
});

// Dual-table rule: these routes update users.is_rescuer_verified AND the
// matching rescuers row (by email) so the mobile app and web panel agree.
async function setRescuerApproval(userRow, approved) {
  await dbRun('UPDATE users SET is_rescuer_verified=? WHERE id=? AND role=?', [approved ? 1 : 0, userRow.id, 'rescuer']);
  if (!approved) {
    // An un-approved rescuer cannot respond: their open SOS goes back to the
    // queue and their assignment is cleared.
    const rows = await dbAll('SELECT id FROM rescuers WHERE LOWER(TRIM(email))=LOWER(TRIM(?))', [userRow.email]);
    for (const r of rows) {
      await returnRescuerSosToQueue(r.id);
      await dbRun(`UPDATE rescuers SET ${RELEASE_RESCUER_SET} WHERE id=?`, [r.id]);
    }
  }
  await dbRun(
    'UPDATE rescuers SET is_verified=?, status=? WHERE LOWER(TRIM(email))=LOWER(TRIM(?))',
    [approved ? 1 : 0, approved ? 'available' : 'offline', userRow.email]
  );
  if (!approved) {
    const row = await findRescuerRowByEmail(userRow.email);
    if (row) await removeFromBackup(row.id);
  }
  if (approved) await sendRescuerApprovalCode(userRow);
}

/**
 * After a rescuer is approved, email them the code that finishes their signup
 * (verified through /api/auth/verify-email). Skipped when the email is already
 * verified. Never throws: a mail or DB failure is logged and must not fail the
 * approval itself (the rescuer can still get a fresh code by logging in).
 */
async function sendRescuerApprovalCode(userRow) {
  try {
    const user = await dbGet(
      "SELECT id, email, first_name, last_name, is_verified FROM users WHERE id=? AND role='rescuer'",
      [userRow.id]
    );
    if (!user || !user.email) return;
    if (user.is_verified === 1) return;
    const code = generateCode();
    await dbRun(
      'UPDATE users SET email_verification_code_hash=?, email_verification_expires_at=?, email_verification_attempts=0 WHERE id=?',
      [sha256(code), Date.now() + VERIFICATION_CODE_TTL_MS, user.id]
    );
    const name = `${user.first_name || ''} ${user.last_name || ''}`.trim();
    const sent = await sendMail(
      user.email,
      'Your ZamboAlert rescuer account is approved',
      `Your ZamboAlert rescuer account was approved by the barangay admin. Your code to finish signing in is ${code}. It expires in 10 minutes.`,
      rescuerApprovedEmailHtml(name, code),
      code
    );
    if (!sent) console.error(`Rescuer approval email could not be sent to ${user.email}`);
  } catch (err) {
    console.error('Rescuer approval code failed:', err.message);
  }
}

app.post('/api/admin/rescuers/:id/approve', async (req, res) => {
  try {
    const user = await dbGet("SELECT id, email FROM users WHERE id=? AND role='rescuer'", [req.params.id]);
    if (!user) return res.status(404).json({ error: 'Rescuer account not found.' });
    await setRescuerApproval(user, true);
    res.json({ success: true, message: 'Rescuer approved successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/rescuers/approve-by-email', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required.' });
  try {
    const user = await dbGet("SELECT id, email FROM users WHERE LOWER(email)=? AND role='rescuer'", [String(email).trim().toLowerCase()]);
    if (!user) return res.status(404).json({ error: 'Rescuer account not found.' });
    await setRescuerApproval(user, true);
    res.json({ success: true, message: 'Rescuer approved and synced.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/rescuers/:id/reject', async (req, res) => {
  try {
    const user = await dbGet("SELECT id, email FROM users WHERE id=? AND role='rescuer'", [req.params.id]);
    if (!user) return res.status(404).json({ error: 'Rescuer account not found.' });
    await setRescuerApproval(user, false);
    res.json({ success: true, message: 'Rescuer status set to rejected/pending.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Barangay official approval (new web-dashboard accounts) ────────────────────
// Shared by the open admin routes (/api/admin/officials*) and the dashboard
// routes (/api/officials*, official JWT).
function listOfficialRows() {
  return dbAll(
    "SELECT id, first_name, last_name, email, is_verified, official_approved, created_at FROM users WHERE role='barangay_official' ORDER BY created_at DESC"
  );
}

/** Sets official_approved=1. Returns false when no such official exists. */
async function approveOfficialAccount(id) {
  const result = await dbRun("UPDATE users SET official_approved=1 WHERE id=? AND role='barangay_official'", [String(id)]);
  return result.changes > 0;
}

/**
 * Deletes a not-yet-approved official registration. Returns 'ok', 'not_found',
 * 'approved' or 'self' (when selfEmail matches the account).
 */
async function rejectOfficialAccount(id, selfEmail = null) {
  const user = await dbGet("SELECT id, email, official_approved FROM users WHERE id=? AND role='barangay_official'", [String(id)]);
  if (!user) return 'not_found';
  if (selfEmail && String(user.email || '').toLowerCase() === String(selfEmail).toLowerCase()) return 'self';
  if (!isOfficialPending(user)) return 'approved';
  await dbRun("DELETE FROM users WHERE id=? AND role='barangay_official' AND official_approved=0", [user.id]);
  return 'ok';
}

const OFFICIAL_NOT_FOUND_MSG = 'Barangay official account not found.';
const OFFICIAL_ALREADY_APPROVED_MSG = 'This account is already approved and cannot be rejected here.';
const OFFICIAL_SELF_REJECT_MSG = 'You cannot reject your own account.';

app.get('/api/admin/officials', async (req, res) => {
  try {
    const rows = await listOfficialRows();
    res.json(rows.map(u => ({
      id: u.id,
      name: `${u.first_name} ${u.last_name}`.trim(),
      email: u.email,
      is_verified: u.is_verified,
      official_approved: u.official_approved,
      created_at: u.created_at,
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/officials/:id/approve', async (req, res) => {
  try {
    if (!(await approveOfficialAccount(req.params.id))) return res.status(404).json({ error: OFFICIAL_NOT_FOUND_MSG });
    res.json({ success: true, message: 'Barangay official approved.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/officials/:id/reject', async (req, res) => {
  try {
    const outcome = await rejectOfficialAccount(req.params.id);
    if (outcome === 'not_found') return res.status(404).json({ error: OFFICIAL_NOT_FOUND_MSG });
    if (outcome === 'approved') return res.status(400).json({ error: OFFICIAL_ALREADY_APPROVED_MSG });
    res.json({ success: true, message: 'Barangay official registration rejected and removed.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/officials — dashboard list of official accounts, pending first then newest.
// isSelf compares with the email in the verify-2fa JWT (it carries no user id).
// ── Signed-in official's own profile (Settings → Account) ─────────────────────
// The account is found by the email in the JWT. Email is not editable here: it is
// the login name and where 2FA codes go, so changing it would need re-verification.
const PROFILE_LIMITS = { firstName: 60, lastName: 60, jobTitle: 80, station: 80 };

function officialProfile(u) {
  return {
    firstName: u.first_name || '', lastName: u.last_name || '', email: u.email,
    jobTitle: u.job_title || '', station: u.station || '', createdAt: u.created_at,
  };
}

async function findSignedInOfficial(req) {
  const email = String(req.official.email || '').toLowerCase();
  return email ? dbGet('SELECT * FROM users WHERE LOWER(email)=?', [email]) : null;
}

app.get('/api/officials/me', requireOfficial, async (req, res) => {
  try {
    const user = await findSignedInOfficial(req);
    if (!user) return res.status(404).json({ message: 'Account not found.' });
    res.json(officialProfile(user));
  } catch (err) {
    res.status(500).json({ message: 'Failed to load profile.' });
  }
});

app.put('/api/officials/me', requireOfficial, async (req, res) => {
  const body = req.body || {};
  const values = {};
  for (const [field, max] of Object.entries(PROFILE_LIMITS)) {
    const raw = body[field] === undefined || body[field] === null ? '' : body[field];
    if (typeof raw !== 'string') return res.status(400).json({ message: `${field} must be text.` });
    const v = raw.trim();
    if (v.length > max) return res.status(400).json({ message: `${field} must be at most ${max} characters.` });
    values[field] = v;
  }
  if (!values.firstName || !values.lastName) {
    return res.status(400).json({ message: 'First name and last name are required.' });
  }
  try {
    const user = await findSignedInOfficial(req);
    if (!user) return res.status(404).json({ message: 'Account not found.' });
    await dbRun('UPDATE users SET first_name=?, last_name=?, job_title=?, station=? WHERE id=?',
      [values.firstName, values.lastName, values.jobTitle || null, values.station || null, user.id]);
    res.json(officialProfile(await dbGet('SELECT * FROM users WHERE id=?', [user.id])));
  } catch (err) {
    res.status(500).json({ message: 'Failed to save profile.' });
  }
});

// Change the signed-in official's password. Checks the current one (a wrong
// guess counts toward the same lockout as login), then writes both hashes so
// the mobile and web logins keep working, and forgets remembered browsers as a
// password reset does.
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;

app.post('/api/officials/me/password', requireOfficial, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const bad = message => res.status(400).json({ error: message, message });
  if (typeof currentPassword !== 'string' || !currentPassword ||
      typeof newPassword !== 'string' || !newPassword) {
    return bad('Current password and new password are required.');
  }
  if (newPassword.length < PASSWORD_MIN || newPassword.length > PASSWORD_MAX) {
    return bad(`New password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`);
  }
  if (newPassword === currentPassword) return bad('New password must be different from the current one.');

  try {
    const user = await findSignedInOfficial(req);
    if (!user) return res.status(404).json({ message: 'Account not found.' });
    if (user.lockout_until && Number(user.lockout_until) > Date.now()) {
      const msg = lockoutMessage(user.lockout_until);
      return res.status(429).json({ error: msg, message: msg });
    }
    const matches = user.password_hash === sha256(currentPassword) ||
      (!!user.password_bcrypt && await bcrypt.compare(currentPassword, user.password_bcrypt));
    if (!matches) {
      const lockedUntil = await recordWrongPassword(user.id);
      if (lockedUntil) {
        const msg = lockoutMessage(lockedUntil);
        return res.status(429).json({ error: msg, message: msg });
      }
      return bad('Current password is incorrect.');
    }

    await dbRun('UPDATE users SET password_hash=?, password_bcrypt=?, failed_attempts=0, lockout_until=NULL WHERE id=?',
      [sha256(newPassword), await bcrypt.hash(newPassword, 10), user.id]);
    await dbRun('DELETE FROM trusted_devices WHERE user_id=?', [user.id]);
    res.json({ success: true, message: 'Password changed. Use the new password next time you sign in.' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to change password.' });
  }
});

// ── Mobile profile (citizen and rescuer app Settings) ────────────────────────
// The signed-in citizen or rescuer reads and edits their own name and contact
// number, sets a profile photo, and changes their password. Email is
// read-only. The handlers below are shared by /api/citizens/me* (here) and
// /api/rescuers/me* (declared before the /api/rescuers/:id routes); both key
// everything by users.id.
const CITIZEN_NAME_MAX = 60;
const PROFILE_PHOTO_MAX_BYTES = 3 * 1024 * 1024;

/**
 * Philippine mobile number, spaces/dashes/brackets ignored: 09XXXXXXXXX or
 * +639XXXXXXXXX. Returns the cleaned number, or null when it is not one.
 */
function cleanPhMobile(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[\s\-().]/g, '');
  return /^(?:\+63|0)9\d{9}$/.test(s) ? s : null;
}

async function citizenProfile(userId) {
  const u = await dbGet('SELECT id, first_name, last_name, email, contact_number FROM users WHERE id=?', [userId]);
  if (!u) return null;
  const photo = await dbGet('SELECT created_at FROM profile_photos WHERE user_id=?', [userId]);
  return {
    firstName: u.first_name || '', lastName: u.last_name || '',
    email: u.email, contactNumber: u.contact_number || '',
    hasPhoto: !!photo, photoAt: photo ? photo.created_at : null,
  };
}

/** GET …/me */
async function sendMobileProfile(res, userId) {
  try {
    res.json(await citizenProfile(userId));
  } catch (err) {
    res.status(500).json({ message: 'Failed to load profile.' });
  }
}

/**
 * PUT …/me — body { firstName, lastName, contactNumber }; all required and
 * checked before anything is written. With syncRescuerRow the matching
 * `rescuers` row (same email; the dashboard reads names/phones from it) gets
 * the same name and number; if that write fails the users row is put back,
 * so the two tables never disagree.
 */
async function saveMobileProfile(req, res, userId, { syncRescuerRow = false } = {}) {
  const body = req.body || {};
  const bad = message => res.status(400).json({ message });
  const names = {};
  for (const field of ['firstName', 'lastName']) {
    if (typeof body[field] !== 'string') return bad('First name and last name are required.');
    const v = body[field].trim();
    if (!v) return bad('First name and last name are required.');
    if (v.length > CITIZEN_NAME_MAX) return bad(`Names must be at most ${CITIZEN_NAME_MAX} characters.`);
    names[field] = v;
  }
  const phone = cleanPhMobile(body.contactNumber);
  if (!phone) return bad('Enter a mobile number like 09171234567 or +639171234567.');
  try {
    const id = userId;
    let previous = null;
    if (syncRescuerRow) {
      previous = await dbGet('SELECT email, first_name, last_name, contact_number, phone_number FROM users WHERE id=?', [id]);
      if (!previous) return res.status(404).json({ message: 'Account not found.' });
    }
    await dbRun('UPDATE users SET first_name=?, last_name=?, contact_number=?, phone_number=? WHERE id=?',
      [names.firstName, names.lastName, phone, phone, id]);
    if (syncRescuerRow) {
      try {
        await dbRun('UPDATE rescuers SET first_name=?, last_name=?, phone_number=? WHERE LOWER(TRIM(email))=LOWER(TRIM(?))',
          [names.firstName, names.lastName, phone, previous.email || '']);
      } catch (err) {
        await dbRun('UPDATE users SET first_name=?, last_name=?, contact_number=?, phone_number=? WHERE id=?',
          [previous.first_name, previous.last_name, previous.contact_number, previous.phone_number, id]).catch(() => {});
        throw err;
      }
    }
    const user = await dbGet('SELECT * FROM users WHERE id=?', [id]);
    res.json({ ...(await citizenProfile(id)), user: buildPublicUser(user) });
  } catch (err) {
    res.status(500).json({ message: 'Failed to save profile.' });
  }
}

/**
 * PUT …/me/photo — body { photo: base64 or data URL }. Replaces any earlier
 * photo. The type comes from the magic bytes, as for SOS photos.
 */
async function saveMobileProfilePhoto(req, res, userId) {
  const data = decodeSosPhoto((req.body || {}).photo);
  if (!data) return res.status(400).json({ message: 'Photo must be a base64-encoded image.' });
  if (data.length > PROFILE_PHOTO_MAX_BYTES) return res.status(413).json({ message: 'Photo is too large.' });
  const mime = sosPhotoMime(data);
  if (!mime) return res.status(400).json({ message: 'Photo must be a JPEG, PNG, or WEBP image.' });
  try {
    const at = new Date().toISOString();
    await dbRun(
      `INSERT INTO profile_photos (user_id, mime, data, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET mime=excluded.mime, data=excluded.data, created_at=excluded.created_at`,
      [userId, mime, data, at]
    );
    res.json({ hasPhoto: true, photoAt: at });
  } catch (err) {
    res.status(500).json({ message: 'Could not save the photo.' });
  }
}

/** DELETE …/me/photo */
async function deleteMobileProfilePhoto(res, userId) {
  try {
    await dbRun('DELETE FROM profile_photos WHERE user_id=?', [userId]);
    res.json({ hasPhoto: false, photoAt: null });
  } catch (err) {
    res.status(500).json({ message: 'Could not remove the photo.' });
  }
}

/** GET …/me/photo — the image bytes, or 404. */
async function sendMobileProfilePhoto(res, userId) {
  try {
    const photo = await dbGet('SELECT mime, data FROM profile_photos WHERE user_id=?', [userId]);
    if (!photo) return res.status(404).json({ message: 'No profile photo.' });
    res.set({
      'Content-Type': photo.mime,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(photo.data);
  } catch (err) {
    res.status(500).json({ message: 'Database error.' });
  }
}

/**
 * POST …/me/password — same rules as the official's password change: the
 * current password is checked (wrong guesses count toward the login lockout),
 * both hashes written.
 */
async function changeMobilePassword(req, res, userId) {
  const { currentPassword, newPassword } = req.body || {};
  const bad = message => res.status(400).json({ message });
  if (typeof currentPassword !== 'string' || !currentPassword ||
      typeof newPassword !== 'string' || !newPassword) {
    return bad('Current password and new password are required.');
  }
  if (newPassword.length < PASSWORD_MIN || newPassword.length > PASSWORD_MAX) {
    return bad(`New password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters.`);
  }
  if (newPassword === currentPassword) return bad('New password must be different from the current one.');

  try {
    const user = await dbGet('SELECT * FROM users WHERE id=?', [userId]);
    if (!user) return res.status(404).json({ message: 'Account not found.' });
    if (user.lockout_until && Number(user.lockout_until) > Date.now()) {
      return res.status(429).json({ message: lockoutMessage(user.lockout_until) });
    }
    const matches = user.password_hash === sha256(currentPassword) ||
      (!!user.password_bcrypt && await bcrypt.compare(currentPassword, user.password_bcrypt));
    if (!matches) {
      const lockedUntil = await recordWrongPassword(user.id);
      if (lockedUntil) return res.status(429).json({ message: lockoutMessage(lockedUntil) });
      return bad('Current password is incorrect.');
    }
    await dbRun('UPDATE users SET password_hash=?, password_bcrypt=?, failed_attempts=0, lockout_until=NULL WHERE id=?',
      [sha256(newPassword), await bcrypt.hash(newPassword, 10), user.id]);
    res.json({ success: true, message: 'Password changed.' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to change password.' });
  }
}

app.get('/api/citizens/me', requireCitizen, (req, res) => sendMobileProfile(res, req.citizenAccount.id));
app.put('/api/citizens/me', requireCitizen, (req, res) => saveMobileProfile(req, res, req.citizenAccount.id));
app.put('/api/citizens/me/photo', requireCitizen, (req, res) => saveMobileProfilePhoto(req, res, req.citizenAccount.id));
app.delete('/api/citizens/me/photo', requireCitizen, (req, res) => deleteMobileProfilePhoto(res, req.citizenAccount.id));
app.get('/api/citizens/me/photo', requireCitizen, (req, res) => sendMobileProfilePhoto(res, req.citizenAccount.id));
app.post('/api/citizens/me/password', requireCitizen, (req, res) => changeMobilePassword(req, res, req.citizenAccount.id));

app.get('/api/officials', requireOfficial, async (req, res) => {
  try {
    const selfEmail = String(req.official.email || '').toLowerCase();
    const list = (await listOfficialRows()).map(u => ({
      id: u.id,
      name: `${u.first_name || ''} ${u.last_name || ''}`.trim(),
      email: u.email,
      emailVerified: u.is_verified === 1,
      approved: u.official_approved !== 0,
      createdAt: u.created_at,
      isSelf: !!selfEmail && String(u.email || '').toLowerCase() === selfEmail,
    }));
    // Rows already come newest first; a stable sort keeps that within each group.
    list.sort((a, b) => Number(a.approved) - Number(b.approved));
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: 'Failed to load officials.', message: 'Failed to load officials.' });
  }
});

app.post('/api/officials/:id/approve', requireOfficial, async (req, res) => {
  try {
    if (!(await approveOfficialAccount(req.params.id))) {
      return res.status(404).json({ error: OFFICIAL_NOT_FOUND_MSG, message: OFFICIAL_NOT_FOUND_MSG });
    }
    res.json({ success: true, message: 'Barangay official approved.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to approve official.', message: 'Failed to approve official.' });
  }
});

app.post('/api/officials/:id/reject', requireOfficial, async (req, res) => {
  try {
    const outcome = await rejectOfficialAccount(req.params.id, req.official.email);
    const fail = (status, msg) => res.status(status).json({ error: msg, message: msg });
    if (outcome === 'not_found') return fail(404, OFFICIAL_NOT_FOUND_MSG);
    if (outcome === 'self') return fail(400, OFFICIAL_SELF_REJECT_MSG);
    if (outcome === 'approved') return fail(400, OFFICIAL_ALREADY_APPROVED_MSG);
    res.json({ success: true, message: 'Barangay official registration rejected and removed.' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to reject official.', message: 'Failed to reject official.' });
  }
});

app.get('/api/admin/stats', (req, res) => {
  db.all('SELECT role, is_rescuer_verified FROM users', [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const totalCitizens = rows.filter(u => u.role === 'citizen').length;
    const rescuers = rows.filter(u => u.role === 'rescuer');
    res.json({
      totalCitizens,
      totalRescuers: rescuers.length,
      pendingRescuers: rescuers.filter(u => !u.is_rescuer_verified).length,
      approvedRescuers: rescuers.filter(u => u.is_rescuer_verified === 1).length,
    });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 5: Settings
// ══════════════════════════════════════════════════════════════════════════════

app.get('/api/settings', requireOfficial, (req, res) => {
  db.all('SELECT * FROM settings', [], (err, rows) => {
    if (err) return res.status(500).json({ message: 'Failed to fetch settings', error: err.message });
    const out = {};
    rows.forEach(r => {
      if (r.key === 'gateway_wifi_password') return; // Never expose WiFi password in generic settings dump
      if (r.key === 'require_rescuer_approval') out.requireRescuerApproval = r.value === '1';
      else out[r.key] = r.value;
    });
    if (out.requireRescuerApproval === undefined) out.requireRescuerApproval = true;
    res.json(out);
  });
});

app.get('/api/settings/gateway-config', requireOfficial, async (req, res) => {
  try {
    const cfg = await readGatewayConfig();
    const serial = serialGatewayHandle.getStatus();
    return res.json({
      wifiSsid: cfg.wifiSsid,
      hasPassword: cfg.wifiPassword.length > 0,
      serverUrl: cfg.serverUrl,
      configVersion: cfg.configVersion,
      serialConnected: serial.connected,
      serialPort: serial.portPath,
      gateway: gatewayStatusForDashboard(),
    });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to fetch gateway configuration.' });
  }
});

app.put('/api/settings/gateway-config', requireOfficial, async (req, res) => {
  const body = req.body && !Array.isArray(req.body) ? req.body : {};
  const wifiSsid = typeof body.wifiSsid === 'string' ? body.wifiSsid.trim() : '';
  const hasNewPassword = typeof body.wifiPassword === 'string' && body.wifiPassword.length > 0;
  const wifiPasswordInput = typeof body.wifiPassword === 'string' ? body.wifiPassword : '';
  const serverUrl = typeof body.serverUrl === 'string' ? body.serverUrl.trim() : '';

  if (!wifiSsid || Buffer.byteLength(wifiSsid, 'utf8') > 32) {
    return res.status(400).json({ message: 'wifiSsid must be a non-empty string up to 32 bytes.' });
  }
  if (wifiPasswordInput.length > 63) {
    return res.status(400).json({ message: 'wifiPassword must be at most 63 characters.' });
  }
  if (serverUrl) {
    let parsed;
    try {
      parsed = new URL(serverUrl);
    } catch {
      return res.status(400).json({ message: 'serverUrl must be a valid http:// or https:// URL.' });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return res.status(400).json({ message: 'serverUrl must use http:// or https://.' });
    }
  }

  try {
    const existing = await readGatewayConfig();
    const nextPassword = hasNewPassword ? wifiPasswordInput : existing.wifiPassword;
    const nextVersion = Math.max(Date.now(), existing.configVersion + 1);
    const nextServerUrl = serverUrl || existing.serverUrl;

    await new Promise((resolve, reject) => {
      db.run(
        'INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?), (?, ?), (?, ?), (?, ?)',
        [
          'gateway_wifi_ssid', wifiSsid,
          'gateway_wifi_password', nextPassword,
          'gateway_server_url', nextServerUrl,
          'gateway_config_version', String(nextVersion),
        ],
        (err) => (err ? reject(err) : resolve())
      );
    });

    const serialPushed = serialGatewayHandle.sendWifiConfig({
      ssid: wifiSsid,
      password: nextPassword,
      serverUrl: nextServerUrl,
      version: nextVersion,
    });

    return res.json({
      wifiSsid,
      hasPassword: nextPassword.length > 0,
      serverUrl: nextServerUrl,
      configVersion: nextVersion,
      serialPushed,
    });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to save gateway configuration.' });
  }
});

// Gateway map position set from the dashboard. Overrides the compile-time
// GATEWAY_LAT/LNG the gateway firmware sends (see GET /api/telemetry).
// Both null clears it, so the firmware value shows again.
app.put('/api/settings/gateway-location', requireOfficial, (req, res) => {
  const { lat, lng } = req.body || {};
  if (lat === null && lng === null) {
    return db.run(`DELETE FROM settings WHERE key IN (${GATEWAY_LOCATION_KEYS.map(() => '?').join(',')})`,
      GATEWAY_LOCATION_KEYS, err => {
        if (err) return res.status(500).json({ message: 'Failed to clear gateway location.' });
        res.json({ lat: null, lng: null });
      });
  }
  if (!validNumber(lat, -90, 90) || !validNumber(lng, -180, 180)) {
    return res.status(400).json({ message: 'lat must be a number from -90 to 90 and lng from -180 to 180, or both null to clear.' });
  }
  const latStr = lat.toFixed(6), lngStr = lng.toFixed(6);
  // One statement, so both keys are written or neither is.
  db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?), (?, ?)',
    ['gateway_lat', latStr, 'gateway_lng', lngStr], err => {
      if (err) return res.status(500).json({ message: 'Failed to save gateway location.' });
      res.json({ lat: Number(latStr), lng: Number(lngStr) });
    });
});

app.post('/api/settings', requireOfficial, (req, res) => {
  const { key, value } = req.body;
  if (!key) return res.status(400).json({ message: 'Setting key is required.' });
  if (GATEWAY_LOCATION_KEYS.includes(key)) {
    return res.status(400).json({ message: 'Use PUT /api/settings/gateway-location to set the gateway location.' });
  }
  if (GATEWAY_CONFIG_KEYS.includes(key)) {
    return res.status(400).json({ message: 'Use PUT /api/settings/gateway-config to set the gateway configuration.' });
  }
  const valStr = typeof value === 'boolean' ? (value ? '1' : '0') : String(value);
  db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, valStr], err => {
    if (err) return res.status(500).json({ message: 'Failed to save setting', error: err.message });
    res.json({ message: 'Setting saved successfully.', key, value });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 6: Casualty / Victim Logs
// ══════════════════════════════════════════════════════════════════════════════

app.get('/api/logs/casualties', requireOfficial, (req, res) => {
  db.all('SELECT * FROM casualty_logs ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    res.json(rows);
  });
});

app.post('/api/logs/casualties', requireOfficial, (req, res) => {
  const { rescuer_id, rescuer_name, victim_name, age, gender, status, injury_details, location, latitude, longitude, disaster_type } = req.body;
  if (!victim_name || !status) return res.status(400).json({ message: 'Victim name and status are required.' });
  db.run(
    `INSERT INTO casualty_logs (rescuer_id, rescuer_name, victim_name, age, gender, status, injury_details, location, latitude, longitude, disaster_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [rescuer_id||null, rescuer_name||null, victim_name, age?parseInt(age):null, gender||'Unknown',
     status, injury_details||null, location||null, latitude?parseFloat(latitude):null, longitude?parseFloat(longitude):null, disaster_type||'Unknown'],
    function (err) {
      if (err) return res.status(500).json({ message: 'Failed to insert log', error: err.message });
      res.status(201).json({ message: 'Casualty/Victim log recorded successfully', logId: this.lastID });
    }
  );
});

// Rescuer app submits a field log (casualty count or victim status update).
// Shown to officials in Reports & Analytics. A victim_update with status 'safe'
// also resolves the citizen's SOS (see resolveSosFromLog).
const RESCUER_LOG_TYPES = new Set(['casualty_count', 'victim_update']);

/**
 * A victim logged SAFE closes that citizen's SOS: the one named by sos_id, or
 * else the single open SOS (in the GET /api/sos window) whose name and type
 * match sos_match_name / sos_match_type (an SOS heard only from a pod or a
 * Bluetooth beacon). Several matches close none. Already closed or unknown:
 * nothing. A name match counts only an SOS sent before the log was made: a log
 * made offline and sent later must not close the citizen's newer SOS.
 * Returns { resolved: [ids], sosId: id to store on the log or null }.
 */
async function resolveSosFromLog(b, resolvedBy) {
  const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const sosId = str(b.sos_id, 64);
  const matchName = str(b.sos_match_name, 100);
  const matchType = str(b.sos_match_type, 50);
  const safe = b.log_type === 'victim_update'
    && typeof b.victim_status === 'string' && b.victim_status.trim().toLowerCase() === 'safe';
  if (b.log_type !== 'victim_update') return { resolved: [], sosId: null };
  if (!safe) return { resolved: [], sosId };

  if (sosId) {
    const row = await dbGet('SELECT id, status, assigned_rescuer_id FROM citizen_sos WHERE id=?', [sosId]);
    const closed = row && OPEN_SOS_STATUSES.has(row.status) && await resolveOpenSos(row, resolvedBy);
    return { resolved: closed ? [row.id] : [], sosId };
  }
  if (matchName) {
    const openCutoff = new Date(Date.now() - CITIZEN_SOS_LIST_MS).toISOString();
    const rows = await dbAll(
      `SELECT id, name, disaster_type, assigned_rescuer_id, created_at FROM citizen_sos
       WHERE status IN ${OPEN_SOS_SQL} AND last_seen_at >= ?`,
      [openCutoff]
    );
    const madeAt = rescuerLogMadeAt(b);
    const hits = rows.filter(r => sameSosCitizen(matchName, matchType, r.name, r.disaster_type)
      && !(madeAt !== null && Date.parse(r.created_at) > madeAt));
    if (hits.length === 1 && await resolveOpenSos(hits[0], resolvedBy)) {
      return { resolved: [hits[0].id], sosId: hits[0].id };
    }
  }
  return { resolved: [], sosId: null };
}

app.post('/api/logs/rescuer', requireRescuer, async (req, res) => {
  const b = req.body || {};
  if (!RESCUER_LOG_TYPES.has(b.log_type)) {
    return res.status(400).json({ message: 'log_type must be casualty_count or victim_update.' });
  }
  const count = b.casualty_count === undefined || b.casualty_count === null || b.casualty_count === ''
    ? null : parseInt(b.casualty_count, 10);
  if (b.log_type === 'casualty_count' && (!Number.isInteger(count) || count < 0)) {
    return res.status(400).json({ message: 'A valid casualty_count is required.' });
  }
  if (b.log_type === 'victim_update' && !String(b.victim_label || '').trim()) {
    return res.status(400).json({ message: 'victim_label is required.' });
  }
  const email = req.mobileUser.email || '';
  // Logs made offline are re-sent until the server answers; client_id stores each once.
  const clientId = typeof b.client_id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(b.client_id) ? b.client_id : null;
  const createdAt = rescuerLogTime(b.recorded_at);

  // Runs for a re-sent log too (its first answer may have been lost); closing
  // an SOS twice does nothing.
  // A re-sent copy whose first copy is already linked to an SOS closes that
  // one again, never a namesake that opened since. Name matching runs only on
  // the first copy: a re-sent copy closes only an SOS named by id, so one that
  // first matched several SOS cannot close a namesake left open later.
  let sosLink;
  try {
    const stored = clientId
      ? await dbGet('SELECT sos_id FROM rescuer_reports WHERE rescuer_email=? AND client_id=?', [email, clientId])
      : null;
    const linked = stored ? { ...b, sos_id: stored.sos_id || b.sos_id, sos_match_name: undefined } : b;
    sosLink = await resolveSosFromLog(linked, email || null);
  } catch (e) {
    return res.status(500).json({ message: 'Failed to save rescuer log', error: e.message });
  }
  const sosResolved = sosLink.resolved;

  const insert = () => db.get(
    'SELECT first_name, last_name FROM rescuers WHERE LOWER(TRIM(email))=LOWER(TRIM(?))',
    [email],
    (lookupErr, r) => {
      const name = r ? `${r.first_name || ''} ${r.last_name || ''}`.trim() : String(b.rescuer_name || '').slice(0, 100);
      db.run(
        `INSERT INTO rescuer_reports (rescuer_email, rescuer_name, log_type, disaster_type, casualty_count, victim_label, victim_status, notes, message, latitude, longitude, client_id, sos_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))`,
        [email, name || null, b.log_type, b.disaster_type ? String(b.disaster_type).slice(0, 50) : null, count,
         b.victim_label ? String(b.victim_label).slice(0, 100) : null,
         b.victim_status ? String(b.victim_status).slice(0, 50) : null,
         b.notes ? String(b.notes).slice(0, 500) : null,
         b.message ? String(b.message).slice(0, 500) : null,
         validNumber(b.latitude, -90, 90) && validNumber(b.longitude, -180, 180) ? b.latitude : null,
         validNumber(b.latitude, -90, 90) && validNumber(b.longitude, -180, 180) ? b.longitude : null,
         clientId, sosLink.sosId, createdAt],
        function (err) {
          if (err && clientId && /UNIQUE/i.test(err.message)) return sendExisting();
          if (err) return res.status(500).json({ message: 'Failed to save rescuer log', error: err.message });
          res.status(201).json({ message: 'Rescuer log recorded.', id: this.lastID, sos_resolved: sosResolved });
        }
      );
    }
  );

  // Same log sent again (its first answer was lost): report the stored row, add nothing.
  const sendExisting = () => db.get(
    'SELECT id FROM rescuer_reports WHERE rescuer_email=? AND client_id=?',
    [email, clientId],
    (err, row) => {
      if (err) return res.status(500).json({ message: 'Failed to save rescuer log', error: err.message });
      if (!row) return insert();
      res.status(200).json({ message: 'Rescuer log already recorded.', id: row.id, duplicate: true, sos_resolved: sosResolved });
    }
  );

  if (clientId) sendExisting();
  else insert();
});

/**
 * When the rescuer made the log (it may reach the server hours later), as an
 * SQLite UTC timestamp. Null (use the server time) unless it is a valid time
 * within the last 7 days and not in the future (5 min clock slack).
 */
/**
 * When the rescuer made this log (server ms), or null if unknown. `age_ms`
 * (measured on the phone at send time, 0 to 7 days) does not depend on the
 * phone clock, so it wins over `recorded_at`.
 */
function rescuerLogMadeAt(b) {
  const age = Number(b.age_ms);
  if (b.age_ms !== undefined && b.age_ms !== null && Number.isFinite(age) && age >= 0 && age <= 7 * 24 * 60 * 60_000) {
    return Date.now() - age;
  }
  const at = rescuerLogTime(b.recorded_at);
  return at === null ? null : Date.parse(`${at.replace(' ', 'T')}Z`);
}

function rescuerLogTime(value) {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const now = Date.now();
  if (ms > now + 5 * 60_000 || ms < now - 7 * 24 * 60 * 60_000) return null;
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

app.get('/api/logs/rescuer', requireOfficial, (req, res) => {
  db.all('SELECT * FROM rescuer_reports WHERE cleared_at IS NULL ORDER BY created_at DESC LIMIT 500', [], (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    res.json(rows);
  });
});

app.post('/api/logs/casualties/clear', requireOfficial, (req, res) => {
  db.run('DELETE FROM casualty_logs', [], err => {
    if (err) return res.status(500).json({ message: 'Failed to clear casualty logs', error: err.message });
    res.json({ message: 'All casualty logs cleared.' });
  });
});

// POST /api/logs/victims/clear — the dashboard Victims tab "Clear" button.
// Victim updates from rescuer phones are hidden (cleared_at), not deleted, so
// a log a phone re-sends later is still recognised by its client_id and stays
// hidden. Casualty records are deleted. Casualty-count logs are kept.
app.post('/api/logs/victims/clear', requireOfficial, async (req, res) => {
  try {
    const now = new Date().toISOString();
    const updates = await dbRun(
      "UPDATE rescuer_reports SET cleared_at=? WHERE log_type='victim_update' AND cleared_at IS NULL", [now]);
    const casualties = await dbRun('DELETE FROM casualty_logs');
    res.json({
      message: 'Victim logs cleared.',
      victimUpdatesCleared: updates.changes,
      casualtiesCleared: casualties.changes,
    });
  } catch (err) {
    console.error('[logs] victims clear failed:', err.message);
    res.status(500).json({ message: 'Failed to clear victim logs.' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 7b: Broadcasts to rescuers and citizens
// ══════════════════════════════════════════════════════════════════════════════
const BROADCAST_PRIORITIES = new Set(['emergency', 'advisory', 'info']);
const BROADCAST_AUDIENCES = new Set(['all', 'rescuer', 'citizen']);
const BROADCAST_HAZARDS = new Set(['earthquake', 'flood', 'landslide', 'typhoon', 'tsunami', 'fire']);
const BROADCAST_PUSH_TITLES = { emergency: 'EMERGENCY BROADCAST', advisory: 'Advisory', info: 'Information' };
const BROADCAST_INBOX_WINDOW = "datetime('now', '-1 day')";

// POST /api/broadcasts — a dashboard official sends a message to the chosen
// audience: 'all', 'rescuer', or 'citizen'. Optional `hazard` names the disaster
// it warns about. Phones get a notification and pick it up from the inbox.
app.post('/api/broadcasts', requireOfficial, async (req, res) => {
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  const priority = req.body?.priority || 'emergency';
  const audience = req.body?.audience || 'all';
  const hazard = req.body?.hazard === undefined || req.body.hazard === '' ? null : req.body.hazard;
  if (!message) return res.status(400).json({ message: 'Broadcast message is required.' });
  if (message.length > 280) return res.status(400).json({ message: 'Broadcast message must be 280 characters or fewer.' });
  if (!BROADCAST_PRIORITIES.has(priority)) return res.status(400).json({ message: 'Invalid broadcast priority.' });
  if (!BROADCAST_AUDIENCES.has(audience)) return res.status(400).json({ message: 'Invalid broadcast audience.' });
  if (hazard !== null && !BROADCAST_HAZARDS.has(hazard)) return res.status(400).json({ message: 'Invalid broadcast hazard.' });
  try {
    const result = await dbRun(
      'INSERT INTO broadcasts (message, priority, audience, hazard, created_by) VALUES (?,?,?,?,?)',
      [message, priority, audience, hazard, req.official.email || req.official.sub || null]
    );
    const row = await dbGet('SELECT id, message, priority, audience, hazard, created_at FROM broadcasts WHERE id=?', [result.lastID]);
    pushToAudience(audience, {
      title: hazard ? `${hazard.toUpperCase()} ALERT` : BROADCAST_PUSH_TITLES[priority],
      body: message,
      channelId: 'alerts',
      data: { type: 'broadcast', id: result.lastID },
    });
    res.status(201).json({ message: 'Broadcast sent.', broadcast: row });
  } catch (e) {
    res.status(500).json({ message: 'Failed to send broadcast.' });
  }
});

// GET /api/broadcasts — the dashboard's Broadcast Log: every broadcast, newest
// first, with who sent it. Unlike the phone inbox it keeps all audiences and
// has no 24-hour window, so officials can show what was sent and when.
app.get('/api/broadcasts', requireOfficial, async (req, res) => {
  try {
    const rows = await dbAll(
      `SELECT id, message, priority, audience, hazard, created_by, created_at FROM broadcasts
       ORDER BY id DESC LIMIT 500`
    );
    res.json({ broadcasts: rows });
  } catch (e) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// GET /api/broadcasts/inbox — the rescuer or citizen phone reads recent
// broadcasts addressed to its role (or to everyone) from the last 24 hours.
app.get('/api/broadcasts/inbox', requireBroadcastInbox, async (req, res) => {
  const audience = req.mobileUser.role === 'rescuer' ? 'rescuer' : 'citizen';
  try {
    const rows = await dbAll(
      `SELECT id, message, priority, audience, hazard, created_at FROM broadcasts
       WHERE audience IN ('all', ?) AND created_at >= ${BROADCAST_INBOX_WINDOW}
       ORDER BY id DESC LIMIT 20`,
      [audience]
    );
    res.json({ broadcasts: rows });
  } catch (e) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 7c: Phone notifications (sent by push.js)
// ══════════════════════════════════════════════════════════════════════════════

// PUT /api/push-token — the citizen or rescuer phone registers for notifications.
// A phone last used by another account moves to this one.
app.put('/api/push-token', requireBroadcastInbox, async (req, res) => {
  const token = req.body?.token;
  if (typeof token !== 'string' || !PUSH_TOKEN_RE.test(token)) {
    return res.status(400).json({ message: 'Invalid push token.' });
  }
  const platform = typeof req.body.platform === 'string' ? req.body.platform.trim().slice(0, 20) || null : null;
  const now = new Date().toISOString();
  try {
    await dbRun(
      `INSERT INTO push_tokens (token, user_id, platform, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(token) DO UPDATE SET user_id=excluded.user_id, platform=excluded.platform, updated_at=excluded.updated_at`,
      [token, String(req.mobileUser.userId), platform, now, now]
    );
    res.json({ registered: true });
  } catch (e) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// DELETE /api/push-token — sign-out: this phone gets no more notifications for
// this account. Idempotent; a token that now belongs to another account stays.
app.delete('/api/push-token', requireBroadcastInbox, async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  try {
    await dbRun('DELETE FROM push_tokens WHERE token=? AND user_id=?', [token, String(req.mobileUser.userId)]);
    res.json({ registered: false });
  } catch (e) {
    res.status(500).json({ message: 'Database error.' });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 8: Incidents & Analytics
// ══════════════════════════════════════════════════════════════════════════════

// NOTE: /api/incidents/export must be declared BEFORE /api/incidents/:id
app.get('/api/incidents/export', requireOfficial, (req, res) => {
  db.all('SELECT * FROM incidents ORDER BY date_occurred DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    const headers = ["ID","Title","Disaster Type","Date Occurred","Peak Water Level (m)","Affected Households",
      "Total Rescued","Casualties","Avg Response Time (min)","Dispatch Time (min)","On Scene Time (min)",
      "Purok/Zone","Damage Estimate (PHP)","Status","Summary"];
    const csvRows = [headers.join(',')];
    rows.forEach(r => {
      csvRows.push([
        r.id, `"${(r.title||'').replace(/"/g,'""')}"`, r.disaster_type, r.date_occurred,
        r.water_level_m||0, r.affected_households||0, r.total_rescued||0, r.casualties_count||0,
        r.avg_response_time_mins||0, r.dispatch_time_mins||0, r.on_scene_time_mins||0,
        `"${(r.purok_zone||'').replace(/"/g,'""')}"`, r.damage_estimate_php||0, r.status,
        `"${(r.summary_notes||'').replace(/"/g,'""')}"`
      ].join(','));
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="ZamboAlert_ZCDRRMO_Incident_Analytics_Report.csv"');
    res.send(csvRows.join('\n'));
  });
});

app.get('/api/incidents', requireOfficial, (req, res) => {
  db.all('SELECT * FROM incidents ORDER BY date_occurred DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    res.json(rows);
  });
});

app.post('/api/incidents', requireOfficial, (req, res) => {
  const { title, disaster_type, date_occurred, water_level_m, affected_households, total_rescued,
    casualties_count, avg_response_time_mins, dispatch_time_mins, on_scene_time_mins,
    purok_zone, damage_estimate_php, status, summary_notes } = req.body;
  if (!title || !date_occurred) return res.status(400).json({ message: 'Title and Date Occurred are required.' });
  db.run(
    `INSERT INTO incidents (title, disaster_type, date_occurred, water_level_m, affected_households, total_rescued,
     casualties_count, avg_response_time_mins, dispatch_time_mins, on_scene_time_mins, purok_zone,
     damage_estimate_php, status, summary_notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [title, disaster_type||'Flood', date_occurred, water_level_m?parseFloat(water_level_m):null,
     affected_households?parseInt(affected_households):0, total_rescued?parseInt(total_rescued):0,
     casualties_count?parseInt(casualties_count):0, avg_response_time_mins?parseInt(avg_response_time_mins):15,
     dispatch_time_mins?parseFloat(dispatch_time_mins):4.0, on_scene_time_mins?parseFloat(on_scene_time_mins):11.0,
     purok_zone||'Barangay Wide', damage_estimate_php?parseFloat(damage_estimate_php):0.0,
     status||'Closed', summary_notes||null],
    function (err) {
      if (err) return res.status(500).json({ message: 'Failed to insert incident report', error: err.message });
      res.status(201).json({ message: 'Incident report recorded successfully', incidentId: this.lastID });
    }
  );
});

app.delete('/api/incidents/:id', requireOfficial, (req, res) => {
  db.run('DELETE FROM incidents WHERE id=?', [req.params.id], err => {
    if (err) return res.status(500).json({ message: 'Failed to delete incident report', error: err.message });
    res.json({ message: 'Incident report deleted.' });
  });
});

// ── Start server ──────────────────────────────────────────────────────────────
// Only when run directly (npm start / npm run dev). Tests require() the app and
// listen on their own ephemeral port.
if (require.main === module) {
  const { startSerialGatewayReader } = require('./serialGateway');
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🚨 ZamboAlert Unified Backend running on http://0.0.0.0:${PORT}`);
    console.log(`   LoRa telemetry, Citizen SOS, Mobile Auth, Web Admin API — all on :${PORT}`);
    console.log(`   SQLite DB: ${require('./database').db ? 'connected' : 'initializing...'}\n`);
    startKeepAwake();
    serialGatewayHandle = startSerialGatewayReader((packet) => {
      return ingestSerialPacket(packet);
    });
  });
}

module.exports = app;
module.exports.sentMail = sentMail;  // NODE_ENV=test mail capture
module.exports.sentPush = sentPush;  // NODE_ENV=test push capture
module.exports.dbReady = dbReady;    // resolves when schema migrations are done
module.exports.db = db;
module.exports.podTelemetry = podTelemetry;
module.exports.ingestSerialPacket = ingestSerialPacket; // USB gateway path, for tests

// ── Keep-awake (Render free tier) ─────────────────────────────────────────────
// Free Render web services sleep after 15 min without inbound traffic, and a
// restart wipes the in-memory podTelemetry store. Pinging our own
// public URL counts as inbound traffic. RENDER_EXTERNAL_URL is set by Render
// automatically, so this never runs locally. Set KEEP_AWAKE=0 to disable.
const KEEP_AWAKE_INTERVAL_MS = 10 * 60 * 1000; // 10 min (< 15 min idle limit)
function startKeepAwake() {
  const baseUrl = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  if (!baseUrl || process.env.KEEP_AWAKE === '0') return;
  const ping = async () => {
    try {
      const resp = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(30000) });
      if (!resp.ok) console.warn(`[Keep-awake] /health returned ${resp.status}`);
    } catch (e) {
      console.warn('[Keep-awake] Ping failed:', e.message);
    }
  };
  setInterval(ping, KEEP_AWAKE_INTERVAL_MS).unref();
  console.log(`   Keep-awake: pinging ${baseUrl}/health every ${KEEP_AWAKE_INTERVAL_MS / 60000} min`);
}
