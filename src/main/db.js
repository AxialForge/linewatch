'use strict';
// SQLite store on Node's built-in node:sqlite. No native addon, no npm install.
//
// Times are integer milliseconds since the epoch (UTC) everywhere; the renderer formats them.
// Schema changes go through MIGRATIONS: never edit an old one, append a new one. migrate() copies
// the file aside before it runs anything.
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS samples (
  ts          INTEGER PRIMARY KEY,
  wan_up      INTEGER,
  rx_bps      REAL,       -- WAN download, bits per second (UniFi reports bytes/s; converted on the way in)
  tx_bps      REAL,
  latency_ms  REAL,
  drops       INTEGER,
  availability REAL,
  clients     INTEGER,
  wired       INTEGER,
  wireless    INTEGER,
  guests      INTEGER,
  gw_cpu      REAL,
  gw_mem      REAL,
  gw_temp     REAL,
  wan_ip      TEXT,
  isp         TEXT
);
CREATE TABLE IF NOT EXISTS hourly (
  hour        INTEGER PRIMARY KEY,   -- ms at the start of the hour
  n           INTEGER,
  rx_avg REAL, rx_max REAL, tx_avg REAL, tx_max REAL,
  lat_avg REAL, lat_max REAL,
  clients_avg REAL, clients_max INTEGER,
  down_samples INTEGER
);
CREATE TABLE IF NOT EXISTS clients (
  mac         TEXT PRIMARY KEY,
  name        TEXT,
  hostname    TEXT,
  vendor      TEXT,
  ip          TEXT,
  network     TEXT,
  is_wired    INTEGER,
  uplink      TEXT,
  first_seen  INTEGER,
  last_seen   INTEGER,
  online      INTEGER DEFAULT 0,
  known       INTEGER DEFAULT 0,     -- 1 once someone has marked it as expected
  note        TEXT
);
CREATE TABLE IF NOT EXISTS client_events (
  id    INTEGER PRIMARY KEY,
  ts    INTEGER NOT NULL,
  mac   TEXT NOT NULL,
  kind  TEXT NOT NULL,               -- new | join | leave | ip
  detail TEXT
);
CREATE INDEX IF NOT EXISTS client_events_ts ON client_events(ts);
CREATE INDEX IF NOT EXISTS client_events_mac ON client_events(mac, ts);
CREATE TABLE IF NOT EXISTS devices (
  mac         TEXT PRIMARY KEY,
  name        TEXT,
  model       TEXT,
  type        TEXT,
  version     TEXT,
  ip          TEXT,
  state       INTEGER,
  uptime      INTEGER,
  clients     INTEGER,
  cpu         REAL,
  mem         REAL,
  temp        REAL,
  first_seen  INTEGER,
  last_seen   INTEGER
);
CREATE TABLE IF NOT EXISTS device_events (
  id    INTEGER PRIMARY KEY,
  ts    INTEGER NOT NULL,
  mac   TEXT NOT NULL,
  kind  TEXT NOT NULL,               -- new | offline | online | upgraded | restarted
  detail TEXT
);
CREATE INDEX IF NOT EXISTS device_events_ts ON device_events(ts);
CREATE TABLE IF NOT EXISTS wan_events (
  id    INTEGER PRIMARY KEY,
  ts    INTEGER NOT NULL,
  kind  TEXT NOT NULL,               -- down | up | ip | isp
  detail TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id          TEXT PRIMARY KEY,      -- UniFi's own id, so re-reading a page never duplicates
  ts          INTEGER NOT NULL,
  category    TEXT,
  subcategory TEXT,
  key         TEXT,
  severity    TEXT,
  title       TEXT,
  message     TEXT,
  client_mac  TEXT,
  device_mac  TEXT,
  raw         TEXT
);
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
CREATE TABLE IF NOT EXISTS speedtests (
  id          INTEGER PRIMARY KEY,
  ts          INTEGER NOT NULL,
  source      TEXT NOT NULL,         -- gateway | pi | browser | iperf
  trigger     TEXT,                  -- schedule | manual | unifi (imported from the gateway's own schedule)
  down_mbps   REAL,
  up_mbps     REAL,
  ping_ms     REAL,
  jitter_ms   REAL,
  server      TEXT,
  client      TEXT,                  -- browser tests: the address and browser that ran it
  ok          INTEGER DEFAULT 1,
  error       TEXT,
  ext_id      TEXT UNIQUE,           -- gateway: 'gw-<rundate>' so the history import is idempotent
  detail      TEXT
);
CREATE INDEX IF NOT EXISTS speedtests_ts ON speedtests(ts);
CREATE TABLE IF NOT EXISTS syslog (
  id        INTEGER PRIMARY KEY,
  ts        INTEGER NOT NULL,
  host      TEXT,
  facility  INTEGER,
  severity  INTEGER,
  app       TEXT,
  msg       TEXT
);
CREATE INDEX IF NOT EXISTS syslog_ts ON syslog(ts);
CREATE TABLE IF NOT EXISTS jobs (
  name        TEXT PRIMARY KEY,
  last_run    INTEGER,
  last_ok     INTEGER,
  last_error  TEXT,
  detail      TEXT
);
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT
);
`;

// Append-only. Each entry: { version, name, sql }.
const MIGRATIONS = [
  { version: 1, name: 'change log, configuration snapshots, addresses, probes, DNS, ports, radios, traffic', sql: `
CREATE TABLE IF NOT EXISTS change_log (
  id        INTEGER PRIMARY KEY,
  ts        INTEGER NOT NULL,
  source    TEXT NOT NULL,             -- config | port | wifi | probe | dns | console
  kind      TEXT NOT NULL,             -- added | removed | changed | down | up | slow | loss | errors | channel | answer | mismatch | update | restart
  severity  TEXT,                      -- LOW | MEDIUM | HIGH
  title     TEXT,
  message   TEXT,
  ref       TEXT,                      -- what it is about: collection/id, device:port, target, resolver/name
  detail    TEXT                       -- JSON
);
CREATE INDEX IF NOT EXISTS change_log_ts ON change_log(ts);
CREATE INDEX IF NOT EXISTS change_log_source ON change_log(source, ts);
CREATE TABLE IF NOT EXISTS config_objects (
  collection  TEXT NOT NULL,
  id          TEXT NOT NULL,
  name        TEXT,
  hash        TEXT,
  json        TEXT,                    -- normalised object (secrets and volatile fields removed)
  first_seen  INTEGER,
  last_seen   INTEGER,
  removed_at  INTEGER,
  PRIMARY KEY(collection, id)
);
CREATE TABLE IF NOT EXISTS config_changes (
  id          INTEGER PRIMARY KEY,
  ts          INTEGER NOT NULL,
  collection  TEXT NOT NULL,
  object_id   TEXT NOT NULL,
  name        TEXT,
  kind        TEXT NOT NULL,           -- added | removed | changed
  summary     TEXT,
  diff        TEXT                     -- JSON [{ key, from, to }]
);
CREATE INDEX IF NOT EXISTS config_changes_ts ON config_changes(ts);
CREATE TABLE IF NOT EXISTS addresses (
  mac         TEXT NOT NULL,
  ip          TEXT NOT NULL,
  first_seen  INTEGER,
  last_seen   INTEGER,
  PRIMARY KEY(mac, ip)
);
CREATE INDEX IF NOT EXISTS addresses_ip ON addresses(ip);
CREATE TABLE IF NOT EXISTS probes (
  id        INTEGER PRIMARY KEY,
  ts        INTEGER NOT NULL,
  target    TEXT NOT NULL,             -- the target's host
  kind      TEXT,
  ok        INTEGER,
  rtt_ms    REAL,
  rtt_min   REAL,
  rtt_max   REAL,
  jitter_ms REAL,
  loss_pct  REAL,
  error     TEXT
);
CREATE INDEX IF NOT EXISTS probes_target_ts ON probes(target, ts);
CREATE INDEX IF NOT EXISTS probes_ts ON probes(ts);
CREATE TABLE IF NOT EXISTS dns_probes (
  id        INTEGER PRIMARY KEY,
  ts        INTEGER NOT NULL,
  resolver  TEXT NOT NULL,
  name      TEXT NOT NULL,
  ok        INTEGER,
  ms        REAL,
  answers   TEXT,                      -- sorted, comma-separated
  error     TEXT
);
CREATE INDEX IF NOT EXISTS dns_probes_ts ON dns_probes(ts);
CREATE TABLE IF NOT EXISTS ports (
  device_mac  TEXT NOT NULL,
  port_idx    INTEGER NOT NULL,
  name        TEXT,
  up          INTEGER,
  enabled     INTEGER,
  speed       INTEGER,
  full_duplex INTEGER,
  is_uplink   INTEGER,
  poe_enable  INTEGER,
  poe_power   REAL,
  rx_bytes    INTEGER,
  tx_bytes    INTEGER,
  rx_errors   INTEGER,
  tx_errors   INTEGER,
  rx_dropped  INTEGER,
  link_down_count INTEGER,
  mac_count   INTEGER,
  media       TEXT,
  last_seen   INTEGER,
  PRIMARY KEY(device_mac, port_idx)
);
CREATE TABLE IF NOT EXISTS radios (
  device_mac   TEXT NOT NULL,
  radio        TEXT NOT NULL,
  name         TEXT,
  channel      INTEGER,
  width        INTEGER,
  tx_power     INTEGER,
  util         REAL,
  clients      INTEGER,
  satisfaction INTEGER,
  last_seen    INTEGER,
  PRIMARY KEY(device_mac, radio)
);
CREATE TABLE IF NOT EXISTS client_hours (
  mac       TEXT NOT NULL,
  hour      INTEGER NOT NULL,
  rx_bytes  REAL,
  tx_bytes  REAL,
  PRIMARY KEY(mac, hour)
);
CREATE INDEX IF NOT EXISTS client_hours_hour ON client_hours(hour);
CREATE TABLE IF NOT EXISTS client_days (
  mac       TEXT NOT NULL,
  day       INTEGER NOT NULL,
  rx_bytes  REAL,
  tx_bytes  REAL,
  PRIMARY KEY(mac, day)
);
CREATE INDEX IF NOT EXISTS client_days_day ON client_days(day);
CREATE TABLE IF NOT EXISTS site_hours (
  hour       INTEGER PRIMARY KEY,
  wan_rx     REAL,
  wan_tx     REAL,
  wlan_bytes REAL,
  clients    INTEGER,
  wired      INTEGER,
  wireless   INTEGER
);
ALTER TABLE clients ADD COLUMN ap_mac TEXT;
ALTER TABLE clients ADD COLUMN sw_port INTEGER;
ALTER TABLE clients ADD COLUMN signal INTEGER;
ALTER TABLE clients ADD COLUMN essid TEXT;
ALTER TABLE clients ADD COLUMN fixed_ip INTEGER;
ALTER TABLE clients ADD COLUMN lease_end INTEGER;
ALTER TABLE clients ADD COLUMN os_name TEXT;
` },
];

class Db {
  constructor(file, { log } = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.file = file;
    this.log = log || (() => {});
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(BASE_SCHEMA);
    this._stmts = new Map();
    this.migrate();
  }

  get userVersion() { return Number(this.db.prepare('PRAGMA user_version').get().user_version); }

  migrate() {
    const current = this.userVersion;
    const pending = MIGRATIONS.filter(m => m.version > current);
    if (!pending.length) return;
    this.backup('pre-migration-v' + current);
    for (const m of pending) {
      this.log(`db migrate → v${m.version} (${m.name})`);
      this.db.exec('BEGIN');
      try {
        const stripped = m.sql.replace(/--[^\n]*/g, '');
        for (const stmt of stripped.split(';').map(s => s.trim()).filter(Boolean)) {
          try { this.db.exec(stmt); }
          catch (e) { if (!/duplicate column name/i.test(e.message)) throw new Error(`${e.message} in: ${stmt.slice(0, 80)}`); }
        }
        this.db.exec(`PRAGMA user_version = ${m.version}`);
        this.db.exec('COMMIT');
      } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    }
  }

  /** Consistent copy of the live database via VACUUM INTO (safe while the service writes). */
  copyTo(dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
    this.db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    return dest;
  }
  // Local safety copies (before migrations), newest 10 kept in <file>.backups/.
  backup(label = 'manual') {
    const dir = this.file + '.backups';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const dest = this.copyTo(path.join(dir, `${stamp}-${label}.db`));
    const all = fs.readdirSync(dir).filter(f => f.endsWith('.db')).sort();
    for (const f of all.slice(0, Math.max(0, all.length - 10))) { try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ } }
    return dest;
  }
  stats() {
    const st = fs.statSync(this.file);
    const n = (t) => this.get(`SELECT COUNT(*) n FROM ${t}`).n;
    return { file: this.file, size: st.size, version: this.userVersion, samples: n('samples'), clients: n('clients'), events: n('events'), speedtests: n('speedtests'), syslog: n('syslog'), changes: n('change_log'), probes: n('probes'), configObjects: n('config_objects') };
  }

  /** One row in the change log (what Linewatch noticed: configuration, ports, Wi-Fi, probes, DNS, the console). */
  logChange({ ts = Date.now(), source, kind, severity = 'LOW', title, message = null, ref = null, detail = null }) {
    return this.run('INSERT INTO change_log(ts, source, kind, severity, title, message, ref, detail) VALUES(?,?,?,?,?,?,?,?)',
      ts, source, kind, severity, title, message, ref, detail == null ? null : JSON.stringify(detail)).lastInsertRowid;
  }

  kvGet(k, dflt = null) { const r = this.get('SELECT v FROM kv WHERE k=?', k); return r ? JSON.parse(r.v) : dflt; }
  kvSet(k, v) { this.run('INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, JSON.stringify(v)); }
  jobDone(name, ok, error = null, detail = null) {
    this.run('INSERT INTO jobs(name, last_run, last_ok, last_error, detail) VALUES(?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET last_run=excluded.last_run, last_ok=CASE WHEN excluded.last_ok IS NULL THEN jobs.last_ok ELSE excluded.last_ok END, last_error=excluded.last_error, detail=excluded.detail',
      name, Date.now(), ok ? Date.now() : null, error, detail == null ? null : JSON.stringify(detail));
  }

  prep(sql) {
    let s = this._stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this._stmts.set(sql, s); }
    return s;
  }
  run(sql, ...args) { return this.prep(sql).run(...args); }
  get(sql, ...args) { return this.prep(sql).get(...args); }
  all(sql, ...args) { return this.prep(sql).all(...args); }
  exec(sql) { return this.db.exec(sql); }
  transaction(fn) {
    this.db.exec('BEGIN');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  close() { try { this.db.close(); } catch { /* ignore */ } }
}

module.exports = { Db, MIGRATIONS };
