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
 * Live telemetry: in-memory arrays in database.js (reset on restart)
 */

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const nodemailer = require('nodemailer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const { db, ready: dbReady, podTelemetry, citizenSos } = require('./database');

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
const CITIZEN_SOS_TTL_MS       = 10 * 60 * 1000;   // 10 min
const POD_TTL_MS               = 90 * 1000;         // 90 s
const DISASTER_TYPES = new Set(['earthquake', 'flood', 'landslide']);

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

function lockoutMessage(lockoutUntil) {
  const n = minutesUntil(lockoutUntil);
  return `Too many failed sign-in attempts. Try again in ${n} minute${n === 1 ? '' : 's'}.`;
}

const OFFICIAL_PENDING_MSG = 'Your barangay official account is waiting for approval by an administrator.';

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
    sentMail.push({ to, subject, text, code });
    return true;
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

  // 3. Nodemailer SMTP fallback
  const transporter = getTransporter();
  const fromEmail = process.env.GMAIL_USER || process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER || 'no-reply@zamboalert.com';
  const fromName = process.env.SMTP_FROM_NAME || 'ZamboAlert Security';
  if (transporter) {
    try {
      await transporter.sendMail({ from: `"${fromName}" <${fromEmail}>`, to, subject, text, html });
      console.log(`[SMTP] Email sent to ${to}`);
      return true;
    } catch (err) {
      console.error(`[SMTP] Failed: ${err.message}`);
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

// ── Middleware: Admin key guard ────────────────────────────────────────────────
function requireAdminKey(req, res, next) {
  const expectedKey = process.env.ADMIN_API_KEY || '';
  if (!expectedKey) {
    if (IS_PROD) return res.status(503).json({ error: 'Admin API is not configured on this server.' });
    return next(); // permissive in local dev only
  }
  const supplied = (req.get('X-Admin-Key') || req.query.adminKey || '').trim();
  if (!supplied || supplied.length !== expectedKey.length || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expectedKey))) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing admin key.' });
  }
  next();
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

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 1: LoRa Gateway Telemetry (Hardware Pods)
// ══════════════════════════════════════════════════════════════════════════════

app.post('/api/telemetry', (req, res) => {
  const expectedKey = process.env.GATEWAY_API_KEY || '';
  const suppliedKey = req.get('X-Gateway-Key') || '';
  if (!expectedKey) return res.status(503).json({ message: 'Gateway telemetry is not configured on this server.' });
  const sb = Buffer.from(suppliedKey), eb = Buffer.from(expectedKey);
  if (sb.length !== eb.length || !crypto.timingSafeEqual(sb, eb)) {
    return res.status(401).json({ message: 'Invalid gateway key.' });
  }

  const body = req.body || {};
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
    validNumber(body.loraSnr, -50, 50);

  if (!valid) return res.status(400).json({ message: 'Invalid telemetry packet.' });

  const receivedAt = new Date().toISOString();
  const report = {
    nodeId, gatewayId, seq: body.seq, msgType: body.msgType, fix,
    lat: fix ? body.lat : null, lng: fix ? body.lng : null,
    gatewayLat: body.gatewayLat, gatewayLng: body.gatewayLng,
    sats: body.sats, bleVictims: body.bleVictims,
    nearestRssi: body.nearestRssi, nearestVictimId: body.nearestVictimId,
    victimStatus: body.victimStatus, hopCount: body.hopCount,
    uptime: body.uptime, loraRssi: body.loraRssi, loraSnr: body.loraSnr,
    receivedAt,
  };
  const idx = podTelemetry.findIndex(p => p.nodeId === nodeId);
  if (idx === -1) podTelemetry.push(report); else podTelemetry[idx] = report;
  return res.status(202).json({ message: 'Telemetry received.', nodeId });
});

app.get('/api/telemetry', (req, res) => {
  const podCutoff     = Date.now() - POD_TTL_MS;
  const citizenCutoff = Date.now() - CITIZEN_SOS_TTL_MS;
  const active = podTelemetry
    .filter(r => {
      const t = Date.parse(r.receivedAt);
      if (!Number.isFinite(t)) return false;
      return t >= (r.gatewayId === 'CITIZEN-APP-GATEWAY' ? citizenCutoff : podCutoff);
    })
    .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  return res.json(active);
});

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 2: Citizen Phone GPS SOS
// ══════════════════════════════════════════════════════════════════════════════

app.post('/api/sos', (req, res) => {
  const body = req.body || {};
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim().slice(0, 64) : '';
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : 'Citizen';
  const disasterType = typeof body.disasterType === 'string' ? body.disasterType.trim().toLowerCase() : '';
  // lat and lng both null/omitted = "no location". If either is given, both must be valid.
  const latGiven = body.lat !== undefined && body.lat !== null;
  const lngGiven = body.lng !== undefined && body.lng !== null;
  const hasLocation = latGiven || lngGiven;
  if (!clientId || !DISASTER_TYPES.has(disasterType) ||
      (hasLocation && (!validNumber(body.lat, -90, 90) || !validNumber(body.lng, -180, 180)))) {
    return res.status(400).json({ message: 'Invalid citizen SOS payload.' });
  }
  const lat = hasLocation ? body.lat : null;
  const lng = hasLocation ? body.lng : null;
  const shortId = sosShortId(clientId);
  const receivedAt = new Date().toISOString();
  const report = {
    id: `SOS-${shortId}`, clientId,
    name: name || 'Citizen', lat, lng,
    disasterType, status: 'active', receivedAt,
  };
  const idx = citizenSos.findIndex(s => s.clientId === clientId);
  if (idx === -1) citizenSos.push(report); else citizenSos[idx] = report;

  // Mirror to podTelemetry as a virtual "CITIZEN-APP-GATEWAY" pod — only when
  // the phone has a location. Without one, drop any earlier virtual pod so the
  // map does not show a stale position.
  const virtualNodeId = virtualPodNodeId(clientId);
  const pidx = podTelemetry.findIndex(p => p.nodeId === virtualNodeId);
  if (!hasLocation) {
    if (pidx !== -1 && podTelemetry[pidx].gatewayId === 'CITIZEN-APP-GATEWAY') podTelemetry.splice(pidx, 1);
    return res.status(202).json({ message: 'Citizen SOS received.', id: report.id, clientId, virtualNodeId: null });
  }
  const virtualPod = {
    nodeId: virtualNodeId, gatewayId: 'CITIZEN-APP-GATEWAY',
    seq: 1, msgType: 1, fix: true, lat, lng,
    gatewayLat: lat, gatewayLng: lng, sats: 12, bleVictims: 1,
    nearestRssi: -45, nearestVictimId: shortId,
    victimStatus: 3, hopCount: 0, uptime: 60, loraRssi: -50, loraSnr: 9.0,
    receivedAt,
  };
  if (pidx === -1) podTelemetry.push(virtualPod); else podTelemetry[pidx] = virtualPod;

  return res.status(202).json({ message: 'Citizen SOS received.', id: report.id, clientId, virtualNodeId });
});

app.get('/api/sos', (req, res) => {
  const cutoff = Date.now() - CITIZEN_SOS_TTL_MS;
  const active = citizenSos
    .filter(r => r.status === 'active' && Number.isFinite(Date.parse(r.receivedAt)) && Date.parse(r.receivedAt) >= cutoff)
    .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  return res.json(active);
});

app.delete('/api/sos', (req, res) => {
  const body = req.body || {};
  const clientId = (typeof body.clientId === 'string' && body.clientId.trim()) ||
    (typeof req.query.clientId === 'string' && req.query.clientId.trim()) || '';
  if (!clientId) return res.status(400).json({ message: 'clientId is required.' });

  const before = citizenSos.length;
  citizenSos.splice(0, citizenSos.length, ...citizenSos.filter(s => s.clientId !== clientId));
  const virtualNodeId = virtualPodNodeId(clientId);
  podTelemetry.splice(0, podTelemetry.length, ...podTelemetry.filter(p => p.nodeId !== virtualNodeId));

  return res.status(200).json({ message: 'Citizen SOS cleared.', clientId });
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

    try {
      const html = verificationEmailHtml(`${firstName} ${lastName}`, code);
      await sendMail(email.trim().toLowerCase(), 'Your ZamboAlert verification code',
        `Your verification code is ${code}. It expires in 10 minutes.`, html, code);
    } catch (mailErr) {
      console.error('Signup email failed:', mailErr.message);
      return res.status(503).json({ error: 'Could not send verification email. Check Gmail config and try again.', ...tokenField });
    }

    return res.json({ success: true, email: email.trim().toLowerCase(), ...tokenField });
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
      const msg = 'Your rescuer account is pending verification by the admin dashboard.';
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
      if (user.role === 'rescuer' && user.is_rescuer_verified === 0) {
        return res.status(403).json({
          error: 'Your rescuer account is pending verification by the admin dashboard.',
          message: 'Your rescuer account is pending verification by the admin dashboard.',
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
          await dbRun(
            `UPDATE users SET
               lockout_until = CASE WHEN COALESCE(failed_attempts,0)+1 >= ? THEN ? ELSE lockout_until END,
               failed_attempts = CASE WHEN COALESCE(failed_attempts,0)+1 >= ? THEN 0 ELSE COALESCE(failed_attempts,0)+1 END
             WHERE id=?`,
            [MAX_LOGIN_FAILURES, Date.now() + LOCKOUT_MS, MAX_LOGIN_FAILURES, user.id]
          );
          const after = await dbGet('SELECT lockout_until FROM users WHERE id=?', [user.id]);
          if (after && after.lockout_until && Number(after.lockout_until) > Date.now()) {
            const msg = lockoutMessage(after.lockout_until);
            return res.status(429).json({ error: msg, message: msg });
          }
        } catch (e) {
          return res.status(500).json({ error: 'Database error.', message: 'Database error.' });
        }
        return res.status(400).json({ error: 'Incorrect email or password.', message: 'Incorrect email or password.' });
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
        if (!emailSent) {
          return res.status(503).json({ error: 'Could not send the 2FA email. Please try again shortly.', message: 'Could not send the 2FA email. Please try again shortly.' });
        }
        return res.json({
          message: 'Credentials accepted. 2FA verification code sent to your email.',
          username: `${user.first_name} ${user.last_name}`.trim(),
          email: user.email,
          requires2fa: true,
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

  const token = jwt.sign(
    { sub: `${user.first_name} ${user.last_name}`.trim(), email: user.email, role: user.role },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  return res.json({
    success: true, message: 'Login successful.', token,
    user: `${user.first_name} ${user.last_name}`.trim(),
    expiry: Date.now() + 60 * 60 * 1000,
  });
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
    return res.json({ success: true, message: 'Password reset successfully.' });
  } catch (e) {
    return res.status(500).json({ error: 'Failed to reset password.', message: 'Failed to reset password.' });
  }
});

// Rescuer ID-document uploads are authorized by the docUploadToken returned
// from /api/auth/signup (role rescuer). Returns the matching rescuer user row,
// or null when the token is missing, wrong, or expired.
const DOC_TOKEN_EXPIRED_MSG = 'Your verification session has expired. Contact the barangay office to finish rescuer verification.';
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
    `SELECT id, id_number, first_name, last_name, status, latitude, longitude, location_updated_at
     FROM rescuers
     WHERE latitude IS NOT NULL AND longitude IS NOT NULL`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
      res.json(rows);
    }
  );
});

// GET /api/rescuers/me/session — the rescuer app polls this to find out that its
// account was deleted or un-approved (requireRescuer answers 401), so it can sign out.
app.get('/api/rescuers/me/session', requireRescuer, (req, res) => {
  res.json({ active: true });
});

// POST /api/rescuers/me/location — rescuer mobile app reports its own GPS.
// Does not touch the rescuer's status.
app.post('/api/rescuers/me/location', requireRescuer, (req, res) => {
  const body = req.body || {};
  if (!validNumber(body.lat, -90, 90) || !validNumber(body.lng, -180, 180)) {
    return res.status(400).json({ message: 'Valid lat (-90..90) and lng (-180..180) are required.' });
  }
  const updatedAt = new Date().toISOString();
  db.run(
    'UPDATE rescuers SET latitude=?, longitude=?, location_updated_at=? WHERE LOWER(TRIM(email))=LOWER(TRIM(?))',
    [body.lat, body.lng, updatedAt, req.mobileUser.email || ''],
    function (err) {
      if (err) return res.status(500).json({ message: 'Failed to update location', error: err.message });
      if (this.changes === 0) return res.status(404).json({ message: 'Rescuer profile not found.' });
      res.json({ message: 'Location updated.', updatedAt });
    }
  );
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
  // Same upload token as /api/auth/rescuer-verify: only the rescuer who just
  // signed up can create their rescuers row.
  let tokenUser;
  try {
    tokenUser = await findRescuerByDocToken(email, docUploadToken);
  } catch (e) {
    return res.status(500).json({ message: 'Database error.' });
  }
  if (!tokenUser) return res.status(401).json({ error: DOC_TOKEN_EXPIRED_MSG, message: DOC_TOKEN_EXPIRED_MSG });
  db.get("SELECT value FROM settings WHERE key = 'require_rescuer_approval'", [], (err, row) => {
    const defaultVerified = (!err && row && row.value === '0') ? 1 : 0;
    const defaultStatus = defaultVerified === 1 ? 'available' : 'offline';
    db.run(
      `INSERT INTO rescuers (email, first_name, last_name, phone_number, id_type, id_number, is_verified, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [email, first_name, last_name, phone_number || null, id_type, id_number, defaultVerified, defaultStatus],
      async function (insertErr) {
        if (insertErr) {
          if (insertErr.message.includes('UNIQUE')) return res.status(400).json({ message: 'Email is already registered.' });
          return res.status(500).json({ message: 'Failed to register rescuer', error: insertErr.message });
        }
        const rescuerId = this.lastID;
        if (defaultVerified === 1) {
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
        res.status(201).json({
          message: defaultVerified === 1 ?'Rescuer registered and auto-approved.' : 'Rescuer registered. Pending admin approval.',
          rescuerId,
          isVerified: defaultVerified === 1,
        });
      }
    );
  });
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
    const row = await dbGet('SELECT email FROM rescuers WHERE id=?', [req.params.id]);
    if (!row) return res.status(404).json({ message: 'Rescuer not found.' });

    await dbRun('DELETE FROM rescuers WHERE id=?', [req.params.id]);
    let accountDeleted = false;
    if (row.email) {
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

// POST /api/rescuers/dispatch
app.post('/api/rescuers/dispatch', requireOfficial, (req, res) => {
  const { rescuerId, targetType, targetId, targetName } = req.body;
  if (!rescuerId || !targetType) return res.status(400).json({ message: 'Rescuer ID and Target Type are required.' });
  db.run(
    "UPDATE rescuers SET status='en-route', assigned_target_type=?, assigned_target_id=?, assigned_target_name=? WHERE id=? OR id_number=?",
    [targetType, String(targetId), targetName, rescuerId, rescuerId],
    err => {
      if (err) return res.status(500).json({ message: 'Failed to dispatch rescuer', error: err.message });
      res.json({ message: 'Rescuer dispatched successfully.' });
    }
  );
});

// POST /api/rescuers/resolve/:id
app.post('/api/rescuers/resolve/:id', requireOfficial, (req, res) => {
  const { id } = req.params;
  db.run(
    "UPDATE rescuers SET status='available', assigned_target_type=NULL, assigned_target_id=NULL, assigned_target_name=NULL WHERE id=? OR id_number=?",
    [id, id],
    err => {
      if (err) return res.status(500).json({ message: 'Failed to resolve rescuer dispatch', error: err.message });
      res.json({ message: 'Rescuer dispatch resolved successfully.' });
    }
  );
});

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
app.get('/api/admin/rescuers', requireAdminKey, (req, res) => {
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
  await dbRun(
    'UPDATE rescuers SET is_verified=?, status=? WHERE LOWER(TRIM(email))=LOWER(TRIM(?))',
    [approved ? 1 : 0, approved ? 'available' : 'offline', userRow.email]
  );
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

app.post('/api/admin/rescuers/:id/approve', requireAdminKey, async (req, res) => {
  try {
    const user = await dbGet("SELECT id, email FROM users WHERE id=? AND role='rescuer'", [req.params.id]);
    if (!user) return res.status(404).json({ error: 'Rescuer account not found.' });
    await setRescuerApproval(user, true);
    res.json({ success: true, message: 'Rescuer approved successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/rescuers/approve-by-email', requireAdminKey, async (req, res) => {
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

app.post('/api/admin/rescuers/:id/reject', requireAdminKey, async (req, res) => {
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
app.get('/api/admin/officials', requireAdminKey, async (req, res) => {
  try {
    const rows = await dbAll(
      "SELECT id, first_name, last_name, email, is_verified, official_approved, created_at FROM users WHERE role='barangay_official' ORDER BY created_at DESC"
    );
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

app.post('/api/admin/officials/:id/approve', requireAdminKey, async (req, res) => {
  try {
    const result = await dbRun("UPDATE users SET official_approved=1 WHERE id=? AND role='barangay_official'", [req.params.id]);
    if (result.changes === 0) return res.status(404).json({ error: 'Barangay official account not found.' });
    res.json({ success: true, message: 'Barangay official approved.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/officials/:id/reject', requireAdminKey, async (req, res) => {
  try {
    const user = await dbGet("SELECT id, official_approved FROM users WHERE id=? AND role='barangay_official'", [req.params.id]);
    if (!user) return res.status(404).json({ error: 'Barangay official account not found.' });
    if (!isOfficialPending(user)) {
      return res.status(400).json({ error: 'This account is already approved and cannot be rejected here.' });
    }
    await dbRun("DELETE FROM users WHERE id=? AND role='barangay_official' AND official_approved=0", [user.id]);
    res.json({ success: true, message: 'Barangay official registration rejected and removed.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/admin/stats', requireAdminKey, (req, res) => {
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
      if (r.key === 'require_rescuer_approval') out.requireRescuerApproval = r.value === '1';
      else out[r.key] = r.value;
    });
    if (out.requireRescuerApproval === undefined) out.requireRescuerApproval = true;
    res.json(out);
  });
});

app.post('/api/settings', requireOfficial, (req, res) => {
  const { key, value } = req.body;
  if (!key) return res.status(400).json({ message: 'Setting key is required.' });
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
// Shown to officials in Reports & Analytics.
const RESCUER_LOG_TYPES = new Set(['casualty_count', 'victim_update']);
app.post('/api/logs/rescuer', requireRescuer, (req, res) => {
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
  db.get(
    'SELECT first_name, last_name FROM rescuers WHERE LOWER(TRIM(email))=LOWER(TRIM(?))',
    [email],
    (lookupErr, r) => {
      const name = r ? `${r.first_name || ''} ${r.last_name || ''}`.trim() : String(b.rescuer_name || '').slice(0, 100);
      db.run(
        `INSERT INTO rescuer_reports (rescuer_email, rescuer_name, log_type, disaster_type, casualty_count, victim_label, victim_status, notes, message, latitude, longitude)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [email, name || null, b.log_type, b.disaster_type ? String(b.disaster_type).slice(0, 50) : null, count,
         b.victim_label ? String(b.victim_label).slice(0, 100) : null,
         b.victim_status ? String(b.victim_status).slice(0, 50) : null,
         b.notes ? String(b.notes).slice(0, 500) : null,
         b.message ? String(b.message).slice(0, 500) : null,
         validNumber(b.latitude, -90, 90) && validNumber(b.longitude, -180, 180) ? b.latitude : null,
         validNumber(b.latitude, -90, 90) && validNumber(b.longitude, -180, 180) ? b.longitude : null],
        function (err) {
          if (err) return res.status(500).json({ message: 'Failed to save rescuer log', error: err.message });
          res.status(201).json({ message: 'Rescuer log recorded.', id: this.lastID });
        }
      );
    }
  );
});

app.get('/api/logs/rescuer', requireOfficial, (req, res) => {
  db.all('SELECT * FROM rescuer_reports ORDER BY created_at DESC LIMIT 500', [], (err, rows) => {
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

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 7: Households / Resident Registry
// ══════════════════════════════════════════════════════════════════════════════

app.get('/api/households', requireOfficial, (req, res) => {
  const { purok } = req.query;
  let sql = 'SELECT * FROM households';
  const params = [];
  if (purok && purok !== 'ALL') { sql += ' WHERE purok_zone=?'; params.push(purok); }
  sql += ' ORDER BY created_at DESC';
  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    res.json(rows);
  });
});

app.post('/api/households', requireOfficial, (req, res) => {
  const { resident_name, household_head, phone_number, purok_zone, occupants_count, vulnerable_count, status, latitude, longitude } = req.body;
  if (!resident_name || !phone_number || !purok_zone) {
    return res.status(400).json({ message: 'Resident Name, Phone Number, and Purok/Zone are required.' });
  }
  db.run(
    `INSERT INTO households (resident_name, household_head, phone_number, purok_zone, occupants_count, vulnerable_count, status, latitude, longitude)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [resident_name, household_head||resident_name, phone_number, purok_zone,
     occupants_count?parseInt(occupants_count):1, vulnerable_count?parseInt(vulnerable_count):0,
     status||'Active', latitude?parseFloat(latitude):null, longitude?parseFloat(longitude):null],
    function (err) {
      if (err) return res.status(500).json({ message: 'Failed to add household record', error: err.message });
      res.status(201).json({ message: 'Household registered successfully', householdId: this.lastID });
    }
  );
});

app.put('/api/households/:id', requireOfficial, (req, res) => {
  const { id } = req.params;
  const { resident_name, household_head, phone_number, purok_zone, occupants_count, vulnerable_count, status, latitude, longitude } = req.body;
  db.run(
    `UPDATE households SET resident_name=?, household_head=?, phone_number=?, purok_zone=?,
     occupants_count=?, vulnerable_count=?, status=?, latitude=?, longitude=? WHERE id=?`,
    [resident_name, household_head, phone_number, purok_zone,
     parseInt(occupants_count||1), parseInt(vulnerable_count||0), status,
     latitude?parseFloat(latitude):null, longitude?parseFloat(longitude):null, id],
    err => {
      if (err) return res.status(500).json({ message: 'Failed to update household', error: err.message });
      res.json({ message: 'Household updated successfully.' });
    }
  );
});

app.delete('/api/households/:id', requireOfficial, (req, res) => {
  db.run('DELETE FROM households WHERE id=?', [req.params.id], err => {
    if (err) return res.status(500).json({ message: 'Failed to delete household', error: err.message });
    res.json({ message: 'Household record deleted.' });
  });
});

app.post('/api/households/broadcast', requireOfficial, (req, res) => {
  const { purok_zone, message, priority } = req.body;
  if (!message) return res.status(400).json({ message: 'Broadcast message is required.' });
  let sql = "SELECT phone_number, resident_name FROM households WHERE status='Active'";
  const params = [];
  if (purok_zone && purok_zone !== 'ALL') { sql += ' AND purok_zone=?'; params.push(purok_zone); }
  db.all(sql, params, (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    console.log(`[BROADCAST] ${rows.length} households (${purok_zone||'All Zones'}): "${message}"`);
    res.json({
      message: `Broadcast recorded for ${rows.length} household contact(s). SMS sending is not connected yet, so no messages were sent.`,
      recipientsCount: rows.length, smsSent: false, timestamp: new Date().toISOString(),
    });
  });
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

// ══════════════════════════════════════════════════════════════════════════════
// SECTION 9: Manpower & Worst-Case Disaster Scenarios
// ══════════════════════════════════════════════════════════════════════════════

app.get('/api/manpower/barangays', requireOfficial, (req, res) => {
  db.all("SELECT * FROM barangays ORDER BY risk_level='Extreme' DESC, risk_level='High' DESC, name ASC", [], (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    res.json(rows);
  });
});

app.put('/api/manpower/barangays/:id', requireOfficial, (req, res) => {
  const { active_sar, active_tanods, active_medics, active_logistics, active_boat_crews, rescue_boats, ambulances, contact_person, contact_number } = req.body;
  db.run(
    `UPDATE barangays SET active_sar=?, active_tanods=?, active_medics=?, active_logistics=?,
     active_boat_crews=?, rescue_boats=?, ambulances=?, contact_person=?, contact_number=? WHERE id=?`,
    [parseInt(active_sar||0), parseInt(active_tanods||0), parseInt(active_medics||0), parseInt(active_logistics||0),
     parseInt(active_boat_crews||0), parseInt(rescue_boats||0), parseInt(ambulances||0), contact_person, contact_number, req.params.id],
    err => {
      if (err) return res.status(500).json({ message: 'Failed to update barangay manpower', error: err.message });
      res.json({ message: 'Barangay manpower inventory updated successfully.' });
    }
  );
});

app.get('/api/manpower/alerts', requireOfficial, (req, res) => {
  db.all('SELECT * FROM manpower_alerts ORDER BY deficit_percentage DESC, deficit_count DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    res.json(rows);
  });
});

app.post('/api/manpower/alerts', requireOfficial, (req, res) => {
  const {
    barangay_id, barangay_name, disaster_type='Flash Flood', scenario_level='Level 3 - Severe Disaster',
    projected_affected_pop=0, required_sar=0, required_tanods=0, required_medics=0, required_logistics=0,
    required_total, available_total=0, deficit_count, deficit_percentage, alert_level,
    status='Active', mobilization_status='Pending Mobilization', triggered_by='Command Center Manual Trigger',
  } = req.body;
  if (!barangay_name) return res.status(400).json({ message: 'Barangay name is required.' });

  const reqTotal = required_total !== undefined
    ? Number(required_total)
    : Number(required_sar) + Number(required_tanods) + Number(required_medics) + Number(required_logistics);
  const availTotal = Number(available_total);
  const defCount = deficit_count !== undefined ? Number(deficit_count) : Math.max(0, reqTotal - availTotal);
  const defPct = deficit_percentage !== undefined
    ? Number(deficit_percentage)
    : (reqTotal > 0 ? parseFloat(((defCount / reqTotal) * 100).toFixed(1)) : 0);

  let calculatedLevel = alert_level;
  if (!calculatedLevel) {
    if (defPct >= 50 || defCount >= 40) calculatedLevel = 'CRITICAL RED';
    else if (defPct >= 30 || defCount >= 20) calculatedLevel = 'SEVERE ORANGE';
    else if (defPct >= 15 || defCount >= 10) calculatedLevel = 'MODERATE YELLOW';
    else calculatedLevel = 'SUFFICIENT GREEN';
  }

  db.run(
    `INSERT INTO manpower_alerts (barangay_id, barangay_name, disaster_type, scenario_level, projected_affected_pop,
     required_sar, required_tanods, required_medics, required_logistics, required_total, available_total,
     deficit_count, deficit_percentage, alert_level, status, mobilization_status, triggered_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [barangay_id||null, barangay_name.trim(), disaster_type, scenario_level, Number(projected_affected_pop),
     Number(required_sar), Number(required_tanods), Number(required_medics), Number(required_logistics),
     reqTotal, availTotal, defCount, defPct, calculatedLevel, status, mobilization_status, triggered_by],
    function (err) {
      if (err) return res.status(500).json({ message: 'Failed to record manpower alert', error: err.message });
      res.status(201).json({ message: 'Manpower alert recorded successfully.', alertId: this.lastID,
        barangay_name, alert_level: calculatedLevel, deficit_count: defCount, deficit_percentage: defPct });
    }
  );
});

app.post('/api/manpower/trigger-alert', requireOfficial, (req, res) => {
  const { barangay_name, custom_message } = req.body;
  if (!barangay_name) return res.status(400).json({ message: 'Barangay Name is required.' });
  db.run(
    "UPDATE manpower_alerts SET alert_level='CRITICAL RED', mobilization_status='Red Alert Recorded (no broadcast sent)' WHERE barangay_name=?",
    [barangay_name],
    err => {
      if (err) return res.status(500).json({ message: 'Failed to update alert state', error: err.message });
      console.log(`[MANPOWER RED ALERT] Barangay ${barangay_name}: "${custom_message || 'ALL UNITS REPORT IMMEDIATELY.'}"`);
      res.json({ message: `Red alert recorded for Barangay ${barangay_name}. No broadcast was sent.`, barangay_name, broadcastSent: false, timestamp: new Date().toISOString() });
    }
  );
});

app.post('/api/manpower/mutual-aid-transfer', requireOfficial, (req, res) => {
  const { from_barangay, to_barangay, disaster_type, sar_count=0, tanod_count=0, medic_count=0, logistics_count=0, notes } = req.body;
  if (!from_barangay || !to_barangay) return res.status(400).json({ message: 'Source and Destination Barangay are required.' });
  const total = parseInt(sar_count||0) + parseInt(tanod_count||0) + parseInt(medic_count||0) + parseInt(logistics_count||0);
  if (total <= 0) return res.status(400).json({ message: 'At least 1 personnel must be selected for transfer.' });
  db.run(
    `INSERT INTO manpower_transfers (from_barangay, to_barangay, disaster_type, sar_count, tanod_count, medic_count, logistics_count, total_personnel, status, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'En-Route', ?)`,
    [from_barangay, to_barangay, disaster_type||'Flash Flood', parseInt(sar_count||0), parseInt(tanod_count||0),
     parseInt(medic_count||0), parseInt(logistics_count||0), total, notes||`Mutual Aid from ${from_barangay} to ${to_barangay}`],
    function (err) {
      if (err) return res.status(500).json({ message: 'Failed to record mutual aid transfer', error: err.message });
      db.run("UPDATE manpower_alerts SET mobilization_status='Mutual Aid Reinforcements En-Route' WHERE barangay_name=?", [to_barangay]);
      res.status(201).json({ message: `Mutual aid transfer recorded: ${total} personnel from ${from_barangay} to ${to_barangay}.`, transferId: this.lastID, total_personnel: total });
    }
  );
});

app.get('/api/manpower/transfers', requireOfficial, (req, res) => {
  db.all('SELECT * FROM manpower_transfers ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    res.json(rows);
  });
});

app.post('/api/manpower/escalate-agency', requireOfficial, (req, res) => {
  const { target_barangays, disaster_type, scenario_level, requested_agency, requested_units, total_reinforcements, priority='Critical Priority', notes } = req.body;
  if (!target_barangays || !requested_agency || !requested_units) {
    return res.status(400).json({ message: 'Target Barangays, Requested Agency, and Requested Units are required.' });
  }
  const refNo = `ESC-ZCD-${Math.floor(1000 + Math.random() * 9000)}`;
  db.run(
    `INSERT INTO manpower_escalations (reference_no, target_barangays, disaster_type, scenario_level, requested_agency, requested_units, total_reinforcements, priority, notes, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Recorded - not transmitted')`,
    [refNo, Array.isArray(target_barangays) ? target_barangays.join(', ') : target_barangays,
     disaster_type||'Flash Flood', scenario_level||'Level 4 - Worst-Case Catastrophe',
     requested_agency, requested_units, parseInt(total_reinforcements||10), priority, notes||'Emergency Disaster Augmentation Requisition'],
    function (err) {
      if (err) return res.status(500).json({ message: 'Failed to record agency escalation', error: err.message });
      res.status(201).json({ message: `Escalation request recorded (reference ${refNo}). It was not sent to ${requested_agency}; contact the agency directly.`, reference_no: refNo, escalationId: this.lastID, transmitted: false });
    }
  );
});

app.get('/api/manpower/escalations', requireOfficial, (req, res) => {
  db.all('SELECT * FROM manpower_escalations ORDER BY created_at DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
    res.json(rows);
  });
});

// NOTE: /api/manpower/export must be declared BEFORE /api/manpower/:id if you had one
app.get('/api/manpower/export', requireOfficial, (req, res) => {
  db.all(
    `SELECT a.*, b.population, b.district, b.risk_level, b.rescue_boats, b.ambulances, b.contact_person, b.contact_number
     FROM manpower_alerts a LEFT JOIN barangays b ON a.barangay_name = b.name
     ORDER BY a.deficit_percentage DESC`,
    [],
    (err, rows) => {
      if (err) return res.status(500).json({ message: 'Database query error', error: err.message });
      const headers = ["Alert ID","Barangay","District","Population","Vulnerability Risk","Disaster Scenario",
        "Scenario Level","Projected Affected Pop","Required SAR","Required Tanods","Required Medics",
        "Required Logistics","Total Required Manpower","Available Manpower","Deficit Count (Shortage)",
        "Deficit %","Alert Level","Mobilization Status","Rescue Boats","Ambulances","Contact Person","Contact Number"];
      const csvRows = [headers.join(',')];
      rows.forEach(r => {
        csvRows.push([
          r.id, `"${(r.barangay_name||'').replace(/"/g,'""')}"`, `"${(r.district||'').replace(/"/g,'""')}"`,
          r.population||0, r.risk_level||'High', `"${(r.disaster_type||'').replace(/"/g,'""')}"`,
          `"${(r.scenario_level||'').replace(/"/g,'""')}"`, r.projected_affected_pop||0,
          r.required_sar||0, r.required_tanods||0, r.required_medics||0, r.required_logistics||0,
          r.required_total||0, r.available_total||0, r.deficit_count||0,
          `${r.deficit_percentage||0}%`, r.alert_level||'CRITICAL RED',
          `"${(r.mobilization_status||'').replace(/"/g,'""')}"`,
          r.rescue_boats||0, r.ambulances||0,
          `"${(r.contact_person||'').replace(/"/g,'""')}"`, `"${(r.contact_number||'').replace(/"/g,'""')}"`
        ].join(','));
      });
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="ZCDRRMO_Worst_Case_Disaster_Manpower_Alert_Report.csv"');
      res.send(csvRows.join('\n'));
    }
  );
});

// ── Start server ──────────────────────────────────────────────────────────────
// Only when run directly (npm start / npm run dev). Tests require() the app and
// listen on their own ephemeral port.
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🚨 ZamboAlert Unified Backend running on http://0.0.0.0:${PORT}`);
    console.log(`   LoRa telemetry, Citizen SOS, Mobile Auth, Web Admin API — all on :${PORT}`);
    console.log(`   SQLite DB: ${require('./database').db ? 'connected' : 'initializing...'}\n`);
    startKeepAwake();
  });
}

module.exports = app;
module.exports.sentMail = sentMail;  // NODE_ENV=test mail capture
module.exports.dbReady = dbReady;    // resolves when schema migrations are done
module.exports.db = db;
module.exports.podTelemetry = podTelemetry;
module.exports.citizenSos = citizenSos;

// ── Keep-awake (Render free tier) ─────────────────────────────────────────────
// Free Render web services sleep after 15 min without inbound traffic, and a
// restart wipes the in-memory podTelemetry / citizenSos stores. Pinging our own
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
