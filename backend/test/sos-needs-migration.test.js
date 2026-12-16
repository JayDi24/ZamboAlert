// A database made before citizen_sos had `needs` / `description` gets both
// columns in place; SOS rows already in it read as "no needs given".
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const sqlite3 = require('sqlite3');
const { startApp } = require('./_helpers');

let h;

async function createLegacyDb(dbPath) {
  const db = new sqlite3.Database(dbPath);
  const run = (sql, params = []) => new Promise((resolve, reject) =>
    db.run(sql, params, err => (err ? reject(err) : resolve())));
  // citizen_sos as it existed before the needs columns.
  await run(`
    CREATE TABLE citizen_sos (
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
      cancelled_at TEXT,
      beacon_pod TEXT,
      beacon_heard_at TEXT
    )`);
  const now = new Date().toISOString();
  await run(
    `INSERT INTO citizen_sos (id, client_id, user_id, owner_key_hash, name, lat, lng, disaster_type, status, created_at, last_seen_at)
     VALUES ('SOS-0LDR0W00', 'old-phone', 'u-old', 'x', 'Old Row', 6.9, 122.0, 'flood', 'active', ?, ?)`,
    [now, now]
  );
  await new Promise(resolve => db.close(resolve));
}

before(async () => { h = await startApp({ beforeRequire: createLegacyDb }); });
after(async () => { await h.close(); });

test('the needs columns are added; an old row has needs 0 and no description', async () => {
  const cols = await new Promise((resolve, reject) =>
    h.app.db.all('PRAGMA table_info(citizen_sos)', [], (err, rows) => (err ? reject(err) : resolve(rows))));
  const needs = cols.find(c => c.name === 'needs');
  const description = cols.find(c => c.name === 'description');
  assert.ok(needs, 'needs column exists');
  assert.equal(needs.type, 'INTEGER');
  assert.equal(needs.notnull, 1);
  assert.equal(String(needs.dflt_value), '0');
  assert.ok(description, 'description column exists');
  assert.equal(description.type, 'TEXT');

  assert.deepEqual(
    await h.dbGet("SELECT needs, description FROM citizen_sos WHERE id='SOS-0LDR0W00'"),
    { needs: 0, description: null }
  );
  const official = await h.approvedOfficialToken('needs.migration@example.com');
  const list = (await h.api('GET', '/api/sos', undefined, { Authorization: `Bearer ${official}` })).body;
  const old = list.find(s => s.id === 'SOS-0LDR0W00');
  assert.ok(old, 'the old row is still listed');
  assert.equal(old.needs, 0);
  assert.equal(old.description, null);
});
