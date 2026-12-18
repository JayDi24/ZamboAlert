/**
 * database.js — Unified SQLite Database for ZamboAlert
 *
 * Replaces both the old db.json (root backend) and zamboalert.db (web backend)
 * with a single SQLite database: backend/src/zamboalert.db
 *
 * Tables:
 *  - users            (mobile + web auth, all roles)
 *  - rescuers         (registered rescue personnel with verification status)
 *  - casualty_logs    (victim / casualty tracking)
 *  - settings         (system dispatch rules)
 *  - incidents        (incident & analytics logs)
 *  - citizen_sos      (citizen phone GPS SOS and its dispatch progress)
 *  - citizen_sos_photos (one optional photo per citizen SOS)
 *  - profile_photos   (one optional profile photo per citizen account)
 *  - broadcasts       (official broadcasts to rescuers, citizens, or both)
 *  - push_tokens      (phones that receive notifications, per account)
 *  - backup_calls     (a rescuer asking other rescuers to come and help)
 *  - backup_responders (who answered or was sent to a backup call)
 *
 * In-memory structures (NOT persisted — reset on restart):
 *  - podTelemetry[]   (LoRa gateway hardware pods — 90s TTL)
 */

const sqlite3 = require('sqlite3');
const path = require('path');

const DB_PATH = process.env.ZAMBOALERT_DB_PATH || path.join(__dirname, 'zamboalert.db');

// Resolves once every CREATE TABLE / ALTER TABLE migration and the default
// settings seed have finished. Tests await it before the first request.
let resolveReady;
const ready = new Promise(resolve => { resolveReady = resolve; });
let resolveSeeded;
const seeded = new Promise(resolve => { resolveSeeded = resolve; });

const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) {
    console.error('Database connection error:', err.message);
    process.exit(1);
  }
  console.log(`[DB] Connected to SQLite database at ${DB_PATH}`);
  db.run('PRAGMA journal_mode=WAL');
  db.run('PRAGMA foreign_keys=ON');
  createTables();
});

function createTables() {
  db.serialize(() => {
    // ── Users (Mobile + Web accounts) ─────────────────────────────────────────
    db.run(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        first_name TEXT NOT NULL,
        last_name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        username TEXT,
        password_hash TEXT NOT NULL,
        password_bcrypt TEXT,
        role TEXT NOT NULL DEFAULT 'citizen',
        is_verified INTEGER DEFAULT 0,
        is_rescuer_verified INTEGER,
        failed_attempts INTEGER DEFAULT 0,
        mfa_enabled INTEGER DEFAULT 0,
        contact_number TEXT,
        phone_number TEXT,
        id_type TEXT,
        id_number TEXT,
        id_front_uri TEXT,
        id_back_uri TEXT,
        email_verification_code_hash TEXT,
        email_verification_expires_at INTEGER,
        two_fa_code TEXT,
        two_fa_expires INTEGER,
        password_reset_code TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Alter table to add any missing columns for existing installs
    const userCols = ['username', 'password_bcrypt', 'two_fa_code', 'two_fa_expires', 'password_reset_code'];
    userCols.forEach(col => {
      db.run(`ALTER TABLE users ADD COLUMN ${col} TEXT`, () => {});
    });

    // Typed columns added later (security: approval, code expiry, attempt limits).
    // official_approved defaults to 1 so accounts that existed before this
    // column was added stay approved; /api/auth/register inserts new
    // barangay officials with 0 (pending admin approval).
    const typedUserCols = [
      'official_approved INTEGER DEFAULT 1',
      'password_reset_expires INTEGER',
      'password_reset_attempts INTEGER DEFAULT 0',
      'two_fa_attempts INTEGER DEFAULT 0',
      'two_fa_resends INTEGER DEFAULT 0',
      'email_verification_attempts INTEGER DEFAULT 0',
      'lockout_until INTEGER',
      'doc_upload_token_hash TEXT',
      'doc_upload_token_expires INTEGER',
      // Dashboard official's own profile (Settings → Account): free-text office title and station.
      'job_title TEXT',
      'station TEXT',
    ];
    typedUserCols.forEach(def => {
      db.run(`ALTER TABLE users ADD COLUMN ${def}`, () => {});
    });

    // ── Rescuers (web admin approval panel) ──────────────────────────────────
    db.run(`
      CREATE TABLE IF NOT EXISTS rescuers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        first_name TEXT NOT NULL,
        last_name TEXT NOT NULL,
        phone_number TEXT,
        id_type TEXT NOT NULL,
        id_number TEXT NOT NULL,
        is_verified INTEGER DEFAULT 0,
        status TEXT DEFAULT 'available',
        assigned_target_type TEXT,
        assigned_target_id TEXT,
        assigned_target_name TEXT,
        role TEXT DEFAULT 'Rescuer',
        assigned_zone TEXT DEFAULT 'Unassigned',
        latitude REAL,
        longitude REAL,
        response_status TEXT DEFAULT 'available',
        location_updated_at TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Alter table to add any missing columns for existing installs
    db.run('ALTER TABLE rescuers ADD COLUMN location_updated_at TEXT', () => {});

    // Dispatch progress reported by the rescuer app (assigned -> accepted ->
    // arrived). NULL while the rescuer has no assignment.
    const rescuerAssignmentCols = [
      'assignment_status TEXT',
      'assigned_at TEXT',
      'assignment_accepted_at TEXT',
      'assignment_arrived_at TEXT',
    ];
    rescuerAssignmentCols.forEach(def => {
      db.run(`ALTER TABLE rescuers ADD COLUMN ${def}`, () => {});
    });

    // Rescuer live location detail (POST /api/rescuers/me/location) and the
    // rescuer's own LoRa pod. location_recorded_at is when the phone took the
    // fix (ISO); location_updated_at stays the last contact time. pod_id is
    // the pod's 8-char hex nodeId, held by at most one rescuer.
    const rescuerLocationPodCols = [
      'location_accuracy REAL',
      'location_heading REAL',
      'location_speed REAL',
      'location_recorded_at TEXT',
      'pod_id TEXT',
    ];
    rescuerLocationPodCols.forEach(def => {
      db.run(`ALTER TABLE rescuers ADD COLUMN ${def}`, () => {});
    });
    db.run(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_rescuers_pod_id ON rescuers(pod_id) WHERE pod_id IS NOT NULL',
      () => {}
    );

    // The server SOS the rescuer picked on the phone and has a route to (sent
    // with POST /api/rescuers/me/location as targetSosId), and when it was last
    // sent (ISO, server time). Not checked against citizen_sos: the dashboard
    // only compares it to the SOS ids it already shows.
    const rescuerTargetCols = [
      'target_sos_id TEXT',
      'target_sos_at TEXT',
    ];
    rescuerTargetCols.forEach(def => {
      db.run(`ALTER TABLE rescuers ADD COLUMN ${def}`, () => {});
    });

    // ── Citizen phone SOS ─────────────────────────────────────────────────────
    // Persisted so a backend restart does not drop active SOS signals. The
    // phone proves ownership of its row with an ownerKey; only its sha256 is
    // stored. assigned_rescuer_id is rescuers.id. Timestamps are ISO strings,
    // so they compare correctly as text.
    db.run(`
      CREATE TABLE IF NOT EXISTS citizen_sos (
        id TEXT PRIMARY KEY,
        client_id TEXT,
        user_id TEXT,
        owner_key_hash TEXT,
        name TEXT,
        lat REAL,
        lng REAL,
        disaster_type TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT,
        last_seen_at TEXT,
        assigned_rescuer_id INTEGER,
        assigned_at TEXT,
        accepted_at TEXT,
        arrived_at TEXT,
        resolved_at TEXT,
        resolved_by TEXT,
        cancelled_at TEXT
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_citizen_sos_status ON citizen_sos(status)');
    // The pod that last heard this citizen's Bluetooth beacon, and when. Lets
    // the server tell an SOS was turned off on a phone with no internet.
    for (const col of ['beacon_pod', 'beacon_heard_at']) {
      db.run(`ALTER TABLE citizen_sos ADD COLUMN ${col} TEXT`, () => {});
    }
    // What the citizen says they need: a bitmask 0-255 (bit table in
    // zamboalert-app/src/services/sosNeeds.ts; 0 = none given) and an optional
    // plain-text description, at most 140 characters.
    db.run('ALTER TABLE citizen_sos ADD COLUMN needs INTEGER NOT NULL DEFAULT 0', () => {});
    db.run('ALTER TABLE citizen_sos ADD COLUMN description TEXT', () => {});
    db.run('CREATE INDEX IF NOT EXISTS idx_citizen_sos_user ON citizen_sos(user_id)');

    // One optional photo per SOS. Kept out of citizen_sos so the `SELECT s.*`
    // behind every dashboard poll never loads the image bytes.
    db.run(`
      CREATE TABLE IF NOT EXISTS citizen_sos_photos (
        sos_id TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        data BLOB NOT NULL,
        created_at TEXT NOT NULL
      )
    `);

    // One optional profile photo per account (citizen Settings). Kept out of
    // users so the many `SELECT * FROM users` never load the image bytes.
    db.run(`
      CREATE TABLE IF NOT EXISTS profile_photos (
        user_id TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        data BLOB NOT NULL,
        created_at TEXT NOT NULL
      )
    `);

    // ── Casualty / Victim logs ────────────────────────────────────────────────
    db.run(`
      CREATE TABLE IF NOT EXISTS casualty_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rescuer_id TEXT,
        rescuer_name TEXT,
        victim_name TEXT NOT NULL,
        age INTEGER,
        gender TEXT,
        status TEXT NOT NULL,
        injury_details TEXT,
        location TEXT,
        latitude REAL,
        longitude REAL,
        disaster_type TEXT DEFAULT 'Unknown',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // ── Rescuer field logs (sent from the rescuer mobile app) ─────────────────
    db.run(`
      CREATE TABLE IF NOT EXISTS rescuer_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rescuer_email TEXT,
        rescuer_name TEXT,
        log_type TEXT NOT NULL,
        disaster_type TEXT,
        casualty_count INTEGER,
        victim_label TEXT,
        victim_status TEXT,
        notes TEXT,
        message TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    db.run('ALTER TABLE rescuer_reports ADD COLUMN latitude REAL', () => {});
    db.run('ALTER TABLE rescuer_reports ADD COLUMN longitude REAL', () => {});
    // Phone-made id of a log, so a log re-sent after an offline retry is stored once.
    db.run('ALTER TABLE rescuer_reports ADD COLUMN client_id TEXT', () => {});
    // citizen_sos.id this log closed (a victim logged SAFE), or the id it named.
    db.run('ALTER TABLE rescuer_reports ADD COLUMN sos_id TEXT', () => {});
    // Set when an official clears the Victims tab: the row is hidden from
    // GET /api/logs/rescuer but kept, so a re-sent log is still a duplicate.
    db.run('ALTER TABLE rescuer_reports ADD COLUMN cleared_at TEXT', () => {});
    db.run(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_rescuer_reports_client ON rescuer_reports(rescuer_email, client_id) WHERE client_id IS NOT NULL',
      () => {}
    );

    // ── Trusted browsers (dashboard 2FA) ──────────────────────────────────────
    // A browser that passed the 2FA code may sign in with the password only
    // until expires_at (ms). Only the SHA-256 of its token is stored.
    db.run(`
      CREATE TABLE IF NOT EXISTS trusted_devices (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `);

    // ── Settings ──────────────────────────────────────────────────────────────
    db.run(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
      )
    `, () => {
      db.get("SELECT COUNT(*) as count FROM settings", [], (err, row) => {
        if (!err && row && row.count === 0) {
          db.run("INSERT INTO settings (key, value) VALUES ('require_rescuer_approval', '1')", () => resolveSeeded());
          console.log('[DB] Seeded default settings.');
        } else {
          resolveSeeded();
        }
      });
    });

    // ── Incidents & Analytics ─────────────────────────────────────────────────
    db.run(`
      CREATE TABLE IF NOT EXISTS incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        disaster_type TEXT DEFAULT 'Flood',
        date_occurred TEXT NOT NULL,
        water_level_m REAL,
        affected_households INTEGER,
        total_rescued INTEGER,
        casualties_count INTEGER,
        avg_response_time_mins INTEGER,
        dispatch_time_mins REAL,
        on_scene_time_mins REAL,
        purok_zone TEXT,
        damage_estimate_php REAL,
        status TEXT DEFAULT 'Closed',
        summary_notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // ── LGU broadcasts (dashboard → rescuer / citizen mobile inbox) ──────────
    db.run(`
      CREATE TABLE IF NOT EXISTS broadcasts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'emergency',
        audience TEXT NOT NULL DEFAULT 'all',
        created_by TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Disaster this broadcast warns about (BROADCAST_HAZARDS in index.js);
    // NULL = general message.
    db.run('ALTER TABLE broadcasts ADD COLUMN hazard TEXT', () => {});

    // ── Phones that receive notifications ─────────────────────────────────────
    // Expo push token of each signed-in phone. One phone belongs to one account
    // (the last one that registered it); an account may have several phones.
    db.run(`
      CREATE TABLE IF NOT EXISTS push_tokens (
        token TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        platform TEXT,
        created_at TEXT,
        updated_at TEXT
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens(user_id)');

    // ── Backup calls (rescuer asks other rescuers to come) ────────────────────
    // id is made by the phone, so a re-sent call is stored once. rescuer_id is
    // rescuers.id. lat/lng/located_at are the caller's fix when the call was
    // made. status is 'open' or 'closed'; closed_by is 'caller', 'expired',
    // 'removed' (the rescuer lost their account or approval), 'sos' (the same
    // rescuer sent an SOS, which replaces it) or the official.
    db.run(`
      CREATE TABLE IF NOT EXISTS backup_calls (
        id TEXT PRIMARY KEY,
        rescuer_id INTEGER NOT NULL,
        reason TEXT NOT NULL,
        people_needed INTEGER NOT NULL,
        note TEXT,
        sos_id TEXT,
        lat REAL,
        lng REAL,
        located_at TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL,
        closed_at TEXT,
        closed_by TEXT
      )
    `);
    // kind: 'backup' (needs more hands) or 'sos' (the rescuer is trapped or
    // hurt: no reason or head count, never closed after 12 h, listed first).
    db.run("ALTER TABLE backup_calls ADD COLUMN kind TEXT NOT NULL DEFAULT 'backup'", () => {});
    // At most one open call per rescuer.
    db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_backup_calls_open ON backup_calls(rescuer_id) WHERE status='open'");
    // state is 'coming' or 'arrived'; sent_by is the official who sent them
    // (NULL = they answered themselves). Rows of a closed call are kept. "On at
    // most one open call" is checked by the statements that write here (see
    // BACKUP_FACTS_SQL in index.js), because it depends on the call's status.
    db.run(`
      CREATE TABLE IF NOT EXISTS backup_responders (
        call_id TEXT NOT NULL,
        rescuer_id INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'coming',
        sent_by TEXT,
        joined_at TEXT NOT NULL,
        arrived_at TEXT,
        PRIMARY KEY (call_id, rescuer_id)
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_backup_responders_rescuer ON backup_responders(rescuer_id)');

    // Runs after every statement queued above (serialized), then waits for the
    // settings seed, so `ready` means the schema is complete.
    db.get('SELECT 1', [], () => {
      seeded.then(() => resolveReady());
    });
  });
}

// ── In-memory live data store (reset on restart, no persistence needed) ───────
// Citizen phone SOS lives in the citizen_sos table instead.
const podTelemetry = [];   // LoRa hardware pods

module.exports = { db, ready, podTelemetry };
