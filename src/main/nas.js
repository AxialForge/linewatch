'use strict';
// Everything Linewatch writes to the NAS. Layout under settings.nas.dir (the installer mounts the
// share at /mnt/linewatch):
//
//   daily/2026/2026-09-23/   events.csv  clients.csv  devices.csv  internet.csv  speedtests.csv
//                            throughput.csv (5-minute averages)  syslog.txt  summary.json
//   backups/                 linewatch-<stamp>.db (+ .settings.json, .web.json), newest `keepBackups` kept
//   exports/                 linewatch-<stamp>.zip, made from the NAS & exports page
//
// Daily folders are written once the day is over and rewritten if asked; nothing on the NAS is ever
// deleted except backups beyond the keep count. When the share is not mounted, nothing is written
// (see nasCheck: an unmounted /mnt/linewatch is just a folder on the SD card) and the day is retried.
const fs = require('fs');
const path = require('path');
const { writeZip } = require('./zip');

const DAY = 86400000;
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const nextDay = (ms) => { const d = new Date(ms); d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); return d.getTime(); }; // DST-safe
const iso = (ms) => (ms == null ? '' : new Date(ms).toISOString());
const stampNow = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

/** RFC 4180 CSV. cols: [[header, row => value]] */
function csv(rows, cols) {
  const cell = (v) => { if (v == null) return ''; const s = String(v); return /[",\r\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return '﻿' + [cols.map(c => cell(c[0])).join(','), ...rows.map(r => cols.map(c => cell(c[1](r))).join(','))].join('\r\n') + '\r\n';
}

/** Is the NAS folder usable? */
function nasCheck(dir, { allowLocal = false } = {}) {
  if (!dir) return { ok: false, reason: 'No NAS folder set' };
  let st;
  try { st = fs.statSync(dir); } catch (e) { return { ok: false, reason: `${dir} does not exist` }; }
  if (!st.isDirectory()) return { ok: false, reason: `${dir} is not a folder` };
  // On Linux the folder must live on a different filesystem than / : an unmounted share leaves an
  // empty folder on the SD card, and writing there would fill the card instead of the NAS.
  if (process.platform === 'linux' && !allowLocal) {
    try { if (fs.statSync('/').dev === st.dev) return { ok: false, reason: `${dir} is on the Pi's own disk, not the NAS (the share is not mounted)` }; } catch { /* ignore */ }
  }
  try { fs.accessSync(dir, fs.constants.W_OK); } catch { return { ok: false, reason: `${dir} is not writable by the service` }; }
  let free = null, total = null;
  try { const s = fs.statfsSync(dir); free = s.bavail * s.bsize; total = s.blocks * s.bsize; } catch { /* ignore */ }
  return { ok: true, free, total };
}

const SETS = {
  events: { label: 'UniFi system log', file: 'events.csv', rows: (db, a, b) => db.all('SELECT * FROM events WHERE ts >= ? AND ts < ? ORDER BY ts', a, b), cols: [['time', r => iso(r.ts)], ['category', r => r.category], ['type', r => r.key], ['severity', r => r.severity], ['title', r => r.title], ['message', r => r.message], ['client_mac', r => r.client_mac], ['device_mac', r => r.device_mac]] },
  clients: { label: 'Client joins, leaves and new devices', file: 'clients.csv', rows: (db, a, b) => db.all('SELECT e.*, c.name, c.vendor, c.ip FROM client_events e LEFT JOIN clients c ON c.mac = e.mac WHERE e.ts >= ? AND e.ts < ? ORDER BY e.ts', a, b), cols: [['time', r => iso(r.ts)], ['event', r => r.kind], ['mac', r => r.mac], ['name', r => r.name], ['vendor', r => r.vendor], ['ip', r => r.ip], ['detail', r => r.detail]] },
  devices: { label: 'Network gear events', file: 'devices.csv', rows: (db, a, b) => db.all('SELECT e.*, d.name, d.model FROM device_events e LEFT JOIN devices d ON d.mac = e.mac WHERE e.ts >= ? AND e.ts < ? ORDER BY e.ts', a, b), cols: [['time', r => iso(r.ts)], ['event', r => r.kind], ['mac', r => r.mac], ['name', r => r.name], ['model', r => r.model], ['detail', r => r.detail]] },
  internet: { label: 'Internet outages and address changes', file: 'internet.csv', rows: (db, a, b) => db.all('SELECT * FROM wan_events WHERE ts >= ? AND ts < ? ORDER BY ts', a, b), cols: [['time', r => iso(r.ts)], ['event', r => r.kind], ['detail', r => r.detail]] },
  speedtests: { label: 'Speed tests', file: 'speedtests.csv', rows: (db, a, b) => db.all('SELECT * FROM speedtests WHERE ts >= ? AND ts < ? ORDER BY ts', a, b), cols: [['time', r => iso(r.ts)], ['source', r => r.source], ['trigger', r => r.trigger], ['download_mbps', r => r.down_mbps], ['upload_mbps', r => r.up_mbps], ['ping_ms', r => r.ping_ms], ['jitter_ms', r => r.jitter_ms], ['server', r => r.server], ['client', r => r.client], ['ok', r => r.ok], ['error', r => r.error]] },
  throughput: { label: 'WAN throughput, latency, clients (5-minute averages)', file: 'throughput.csv', rows: (db, a, b) => db.all('SELECT (ts / 300000) * 300000 AS t, AVG(rx_bps) rx, MAX(rx_bps) rx_max, AVG(tx_bps) tx, MAX(tx_bps) tx_max, AVG(latency_ms) lat, MAX(clients) clients, MIN(wan_up) wan_up, AVG(gw_cpu) cpu, AVG(gw_temp) temp FROM samples WHERE ts >= ? AND ts < ? GROUP BY t ORDER BY t', a, b), cols: [['time', r => iso(r.t)], ['wan_up', r => r.wan_up], ['download_mbps_avg', r => mb(r.rx)], ['download_mbps_max', r => mb(r.rx_max)], ['upload_mbps_avg', r => mb(r.tx)], ['upload_mbps_max', r => mb(r.tx_max)], ['latency_ms', r => r.lat == null ? '' : r.lat.toFixed(1)], ['clients', r => r.clients], ['gateway_cpu', r => r.cpu == null ? '' : r.cpu.toFixed(1)], ['gateway_temp_c', r => r.temp == null ? '' : r.temp.toFixed(1)]] },
  changes: { label: 'Change log (configuration, ports, Wi-Fi, probes, DNS, console)', file: 'changes.csv', rows: (db, a, b) => db.all('SELECT * FROM change_log WHERE ts >= ? AND ts < ? ORDER BY ts', a, b), cols: [['time', r => iso(r.ts)], ['source', r => r.source], ['kind', r => r.kind], ['severity', r => r.severity], ['title', r => r.title], ['message', r => r.message], ['ref', r => r.ref]] },
  config: { label: 'Configuration changes with field diffs', file: 'config.csv', rows: (db, a, b) => db.all('SELECT * FROM config_changes WHERE ts >= ? AND ts < ? ORDER BY ts', a, b), cols: [['time', r => iso(r.ts)], ['collection', r => r.collection], ['object_id', r => r.object_id], ['name', r => r.name], ['kind', r => r.kind], ['summary', r => r.summary], ['diff_json', r => r.diff]] },
  probes: { label: 'Latency probes (ping, TCP, HTTP)', file: 'probes.csv', rows: (db, a, b) => db.all('SELECT * FROM probes WHERE ts >= ? AND ts < ? ORDER BY ts', a, b), cols: [['time', r => iso(r.ts)], ['target', r => r.target], ['kind', r => r.kind], ['ok', r => r.ok], ['rtt_ms', r => r.rtt_ms], ['rtt_min_ms', r => r.rtt_min], ['rtt_max_ms', r => r.rtt_max], ['jitter_ms', r => r.jitter_ms], ['loss_pct', r => r.loss_pct], ['error', r => r.error]] },
  dns: { label: 'DNS checks', file: 'dns.csv', rows: (db, a, b) => db.all('SELECT * FROM dns_probes WHERE ts >= ? AND ts < ? ORDER BY ts', a, b), cols: [['time', r => iso(r.ts)], ['resolver', r => r.resolver], ['name', r => r.name], ['ok', r => r.ok], ['ms', r => r.ms], ['answers', r => r.answers], ['error', r => r.error]] },
  addresses: { label: 'Address table (who had which address)', file: 'addresses.csv', rows: (db, a, b) => db.all('SELECT a.*, c.name, c.hostname, c.vendor, c.fixed_ip FROM addresses a LEFT JOIN clients c ON c.mac = a.mac WHERE a.last_seen >= ? AND a.first_seen < ? ORDER BY a.ip, a.last_seen', a, b), cols: [['ip', r => r.ip], ['mac', r => r.mac], ['name', r => r.name || r.hostname], ['vendor', r => r.vendor], ['fixed', r => r.fixed_ip ? 1 : 0], ['first_seen', r => iso(r.first_seen)], ['last_seen', r => iso(r.last_seen)]] },
  traffic: { label: 'Data usage per client per day', file: 'traffic.csv', rows: (db, a, b) => db.all('SELECT d.*, c.name, c.hostname FROM client_days d LEFT JOIN clients c ON c.mac = d.mac WHERE d.day >= ? AND d.day < ? ORDER BY d.day, d.tx_bytes + d.rx_bytes DESC', a, b), cols: [['day', r => iso(r.day).slice(0, 10)], ['mac', r => r.mac], ['name', r => r.name || r.hostname], ['download_bytes', r => Math.round(r.tx_bytes || 0)], ['upload_bytes', r => Math.round(r.rx_bytes || 0)]] },
  usage: { label: 'WAN data usage per hour', file: 'usage.csv', rows: (db, a, b) => db.all('SELECT * FROM site_hours WHERE hour >= ? AND hour < ? ORDER BY hour', a, b), cols: [['time', r => iso(r.hour)], ['download_bytes', r => Math.round(r.wan_rx || 0)], ['upload_bytes', r => Math.round(r.wan_tx || 0)], ['wifi_bytes', r => r.wlan_bytes == null ? '' : Math.round(r.wlan_bytes)], ['clients', r => r.clients], ['wired', r => r.wired], ['wireless', r => r.wireless]] },
};
const mb = (bps) => (bps == null ? '' : (bps / 1e6).toFixed(2));

function createNas({ db, settings, dataDir, log, notify }) {
  const cfg = () => settings.get().nas;
  const dir = () => cfg().dir;
  const check = () => (cfg().enabled ? nasCheck(dir(), { allowLocal: !!cfg().allowLocal }) : { ok: false, reason: 'NAS saving is switched off' });

  function dayFiles(a) {
    const b = nextDay(a);
    const out = [];
    for (const [key, s] of Object.entries(SETS)) out.push({ name: s.file, data: Buffer.from(csv(s.rows(db, a, b), s.cols)), key });
    const sys = db.all('SELECT * FROM syslog WHERE ts >= ? AND ts < ? ORDER BY ts', a, b);
    out.push({ name: 'syslog.txt', data: Buffer.from(sys.map(r => `${iso(r.ts)} ${r.host || '-'} ${r.app || '-'}: ${r.msg}`).join('\n') + (sys.length ? '\n' : '')) });
    out.push({ name: 'summary.json', data: Buffer.from(JSON.stringify(summary(a, b), null, 2)) });
    return out;
  }

  function summary(a, b) {
    const s = db.get('SELECT COUNT(*) n, AVG(rx_bps) rx, MAX(rx_bps) rx_max, AVG(tx_bps) tx, MAX(tx_bps) tx_max, AVG(latency_ms) lat, MAX(latency_ms) lat_max, MAX(clients) clients_max, SUM(CASE WHEN wan_up=0 THEN 1 ELSE 0 END) down FROM samples WHERE ts >= ? AND ts < ?', a, b) || {};
    const speed = db.all('SELECT source, COUNT(*) n, AVG(down_mbps) down, AVG(up_mbps) up, MIN(down_mbps) down_min, AVG(ping_ms) ping FROM speedtests WHERE ok=1 AND ts >= ? AND ts < ? GROUP BY source', a, b);
    const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
    const m = (bps) => (bps == null ? null : bps / 1e6);
    return {
      day: dayKey(a), generated: new Date().toISOString(), app: 'Linewatch',
      samples: s.n || 0, wanDownSamples: s.down || 0,
      downloadMbps: { avg: r1(m(s.rx)), max: r1(m(s.rx_max)) }, uploadMbps: { avg: r1(m(s.tx)), max: r1(m(s.tx_max)) },
      latencyMs: { avg: r1(s.lat), max: r1(s.lat_max) }, clientsMax: s.clients_max ?? null,
      newClients: db.get("SELECT COUNT(*) n FROM client_events WHERE kind='new' AND ts >= ? AND ts < ?", a, b).n,
      outages: db.get("SELECT COUNT(*) n FROM wan_events WHERE kind='down' AND ts >= ? AND ts < ?", a, b).n,
      unifiEvents: db.all('SELECT category, COUNT(*) n FROM events WHERE ts >= ? AND ts < ? GROUP BY category', a, b),
      speedtests: speed.map(x => ({ source: x.source, tests: x.n, downAvg: r1(x.down), downMin: r1(x.down_min), upAvg: r1(x.up), pingAvg: r1(x.ping) })),
      changes: Object.fromEntries(db.all('SELECT source, COUNT(*) n FROM change_log WHERE ts >= ? AND ts < ? GROUP BY source', a, b).map(r => [r.source, r.n])),
      probes: db.all('SELECT target, COUNT(*) n, SUM(ok) okn, AVG(CASE WHEN ok=1 THEN rtt_ms END) rtt FROM probes WHERE ts >= ? AND ts < ? GROUP BY target', a, b).map(p => ({ target: p.target, rounds: p.n, availability: p.n ? Math.round(p.okn / p.n * 1000) / 10 : null, rttAvg: r1(p.rtt) })),
      usage: (() => { const u = db.get('SELECT SUM(wan_rx) down, SUM(wan_tx) up FROM site_hours WHERE hour >= ? AND hour < ?', a, b) || {}; return { downloadGB: u.down == null ? null : Math.round(u.down / 1e8) / 10, uploadGB: u.up == null ? null : Math.round(u.up / 1e8) / 10 }; })(),
    };
  }

  /** Write one day's folder. Overwrites that day's files; touches nothing else. */
  function writeDay(a) {
    const c = check(); if (!c.ok) throw new Error(c.reason);
    const key = dayKey(a);
    const target = path.join(dir(), 'daily', key.slice(0, 4), key);
    fs.mkdirSync(target, { recursive: true });
    const files = dayFiles(a);
    for (const f of files) fs.writeFileSync(path.join(target, f.name), f.data);
    return { day: key, dir: target, files: files.length, bytes: files.reduce((n, f) => n + f.data.length, 0) };
  }

  /** Write every finished day not written yet (at most 31 per run), oldest first. */
  function catchUp(now = Date.now()) {
    const today = dayStart(now);
    const first = db.get('SELECT MIN(ts) t FROM samples').t;
    let a = db.kvGet('nas.nextDay', first ? dayStart(first) : today);
    const done = [];
    try {
      for (let i = 0; a < today && i < 31; i++, a = nextDay(a)) { done.push(writeDay(a)); db.kvSet('nas.nextDay', nextDay(a)); }
      db.jobDone('nas:daily', true, null, { written: done.map(d => d.day) });
      if (done.length) log(`nas: wrote ${done.map(d => d.day).join(', ')}`);
      return done;
    } catch (e) {
      db.jobDone('nas:daily', false, e.message);
      log('nas daily: ' + e.message);
      if (db.kvGet('nas.lastFailNotified', 0) < today) { db.kvSet('nas.lastFailNotified', today); notify('nasFailed', 'Linewatch could not write to the NAS', `${e.message}\nLinewatch keeps everything in its own database and writes the missing days when the share is back.`); }
      throw e;
    }
  }

  const BACKUP_RE = /^linewatch-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})\.(db|settings\.json|web\.json)$/;
  function listBackups() {
    const b = path.join(dir() || '', 'backups');
    if (!dir() || !fs.existsSync(b)) return [];
    const sets = new Map();
    for (const f of fs.readdirSync(b)) { const m = BACKUP_RE.exec(f); if (!m) continue; const s = sets.get(m[1]) || { stamp: m[1], files: [], bytes: 0 }; s.files.push(f); s.bytes += fs.statSync(path.join(b, f)).size; sets.set(m[1], s); }
    return [...sets.values()].sort((x, y) => y.stamp.localeCompare(x.stamp));
  }
  /** Consistent database copy (VACUUM INTO) plus settings and accounts, then prune to keepBackups. */
  function backup() {
    try {
      const c = check(); if (!c.ok) throw new Error(c.reason);
      const b = path.join(dir(), 'backups'); fs.mkdirSync(b, { recursive: true });
      const stamp = stampNow();
      // VACUUM INTO writes locally first: SQLite on a CIFS mount is slow and can hit locking quirks.
      const tmp = path.join(dataDir, `backup-${stamp}.db`);
      db.copyTo(tmp);
      fs.copyFileSync(tmp, path.join(b, `linewatch-${stamp}.db`)); fs.rmSync(tmp, { force: true });
      for (const f of ['settings.json', 'web.json']) if (fs.existsSync(path.join(dataDir, f))) fs.copyFileSync(path.join(dataDir, f), path.join(b, `linewatch-${stamp}.${f}`));
      const keep = Math.max(1, Number(cfg().keepBackups) || 14);
      for (const s of listBackups().slice(keep)) for (const f of s.files) { try { fs.rmSync(path.join(b, f)); } catch { /* ignore */ } }
      db.jobDone('nas:backup', true, null, { stamp });
      log(`nas: backup ${stamp}`);
      return { ok: true, stamp };
    } catch (e) {
      db.jobDone('nas:backup', false, e.message); log('nas backup: ' + e.message);
      notify('nasFailed', 'Linewatch backup failed', e.message);
      throw e;
    }
  }

  /** Export a date range (ms) of the chosen sets: a zip in <data>/exports (for download) and on the NAS. */
  function exportRange({ from, to, sets }) {
    const a = Number(from), b = Number(to);
    if (!(a < b)) throw new Error('Pick a start before the end');
    const keys = (sets && sets.length ? sets : [...Object.keys(SETS), 'syslog']).filter(k => SETS[k] || k === 'syslog');
    const entries = keys.map(k => k === 'syslog'
      ? { name: 'syslog.txt', data: Buffer.from(db.all('SELECT * FROM syslog WHERE ts >= ? AND ts < ? ORDER BY ts', a, b).map(r => `${iso(r.ts)} ${r.host || '-'} ${r.app || '-'}: ${r.msg}`).join('\n')) }
      : { name: SETS[k].file, data: Buffer.from(csv(SETS[k].rows(db, a, b), SETS[k].cols)) });
    const name = `linewatch-${dayKey(a)}-to-${dayKey(b - 1)}-${stampNow().slice(11)}.zip`;
    const local = path.join(dataDir, 'exports', name);
    writeZip(local, entries);
    let nasPath = null;
    const c = check();
    if (c.ok) { nasPath = path.join(dir(), 'exports', name); fs.mkdirSync(path.dirname(nasPath), { recursive: true }); fs.copyFileSync(local, nasPath); }
    // Keep the local download folder small: newest 20.
    const ex = path.join(dataDir, 'exports');
    for (const f of fs.readdirSync(ex).filter(f => f.endsWith('.zip')).sort().reverse().slice(20)) { try { fs.rmSync(path.join(ex, f)); } catch { /* ignore */ } }
    return { name, files: entries.length, bytes: fs.statSync(local).size, nasPath, nasError: c.ok ? null : c.reason };
  }

  function status() {
    const c = check();
    return { ...c, enabled: cfg().enabled, dir: dir(), nextDay: dayKey(db.kvGet('nas.nextDay', dayStart(Date.now()))), jobs: db.all("SELECT * FROM jobs WHERE name LIKE 'nas:%'"), backups: c.ok ? listBackups().slice(0, 30) : [], sets: Object.entries(SETS).map(([k, s]) => ({ key: k, label: s.label })).concat([{ key: 'syslog', label: 'Syslog lines' }]) };
  }

  return { check, writeDay, catchUp, backup, exportRange, status, listBackups, summary };
}

module.exports = { createNas, nasCheck, csv, dayKey, dayStart, nextDay, SETS };
