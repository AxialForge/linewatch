'use strict';
// The core: settings, database, the UniFi poller, speed tests, syslog, the NAS writer and every
// request handler as a Map of channel → function. server.js mounts the map as POST /api/<channel>;
// renderer/bridge-shape.js describes the same channels for the browser (test/service.test.js keeps
// the two in step). Same structure as MediaLedger's service.js, without the Electron shell.
const fs = require('fs');
const path = require('path');
const { Settings } = require('./settings');
const { Db } = require('./db');
const { createUnifi, parseHealth } = require('./unifi');
const { createPoller } = require('./poller');
const { createSpeedtest } = require('./speedtest');
const { createSyslog } = require('./syslog');
const { createNas, dayStart, dayKey } = require('./nas');
const { createNotifier } = require('./notify');
const sysmon = require('./sysmon');

const HOUR = 3600000, DAY = 86400000;
const RANGES = { '6h': [6 * HOUR, 60000], '24h': [DAY, 300000], '7d': [7 * DAY, 30 * 60000], '30d': [30 * DAY, 2 * HOUR], '1y': [365 * DAY, DAY] };

function createService({ dataDir, log = () => {}, send = () => {} }) {
  const settings = new Settings(dataDir);
  const db = new Db(path.join(dataDir, 'linewatch.db'), { log });
  const notifier = createNotifier(() => settings.get().notify, log);
  const notify = (event, title, text, data) => notifier.send(event, title, text, data).catch(e => log('notify: ' + e.message));
  const unifi = createUnifi(() => settings.get().unifi);
  const poller = createPoller({ db, unifi, settings, log, send, notify });
  const speed = createSpeedtest({ db, unifi, settings, log, send, notify });
  const syslog = createSyslog({ db, settings, log });
  const nas = createNas({ db, settings, dataDir, log, notify });
  const sysCtx = { settings, userData: dataDir, db, busy: () => !!speed.busy() };
  let minuteTimer = null;

  // ---- once-a-day jobs at HH:MM (local time), remembered in kv so a restart does not repeat them
  function dueToday(key, hhmm, now) {
    const [h, m] = String(hhmm || '').split(':').map(Number);
    if (isNaN(h)) return false;
    const at = new Date(now); at.setHours(h, m || 0, 0, 0);
    return now >= at.getTime() && db.kvGet(key, '') !== dayKey(now);
  }
  async function minute(now = Date.now()) {
    const s = settings.get();
    try { await speed.tick(now); } catch (e) { log('speed tick: ' + e.message); }
    if (s.nas.enabled && dueToday('job.nasDaily', s.nas.dailyTime, now)) { db.kvSet('job.nasDaily', dayKey(now)); try { nas.catchUp(now); } catch { /* logged, retried hourly below */ } }
    else if (s.nas.enabled && new Date(now).getMinutes() === 7 && db.kvGet('nas.nextDay', dayStart(now)) < dayStart(now) && db.kvGet('job.nasDaily', '') === dayKey(now)) { try { nas.catchUp(now); } catch { /* still offline */ } }
    if (s.nas.enabled && dueToday('job.nasBackup', s.nas.backupTime, now)) { db.kvSet('job.nasBackup', dayKey(now)); try { nas.backup(); } catch { /* logged */ } }
    if (s.notify.events.dailySummary && dueToday('job.summary', s.notify.dailyTime, now)) { db.kvSet('job.summary', dayKey(now)); sendSummary(now); }
    if (s.speed.gateway.importHistory && now - db.kvGet('speed.gwImported', 0) > 6 * HOUR) { try { await speed.importGateway(); } catch (e) { if (e.code !== 'NOKEY') log('speed import: ' + e.message); } }
  }
  function sendSummary(now) {
    const y = dayStart(now) - 1; const a = dayStart(y);
    const s = nas.summary(a, dayStart(now));
    const gw = s.speedtests.find(x => x.source === 'gateway');
    const text = [`Linewatch summary for ${s.day}`, `Internet: ${s.outages} outage(s), latency avg ${s.latencyMs.avg ?? '—'} ms (max ${s.latencyMs.max ?? '—'})`, `Throughput: avg ${s.downloadMbps.avg ?? '—'} / peak ${s.downloadMbps.max ?? '—'} Mbit/s down`, gw ? `Speed test (UDM Pro): ${gw.downAvg} down / ${gw.upAvg} up, ${gw.pingAvg} ms` : 'No gateway speed test', `New devices: ${s.newClients}, most clients online: ${s.clientsMax ?? '—'}`].join('\n');
    notify('dailySummary', `Network summary ${s.day}`, text, { summary: s });
  }

  // ---- data helpers --------------------------------------------------------------------------
  function series(range = '24h', now = Date.now()) {
    const [span, bucket] = RANGES[range] || RANGES['24h'];
    const from = now - span;
    const useHourly = bucket >= HOUR && span > 7 * DAY;
    const rows = useHourly
      ? db.all('SELECT (hour / ?) * ? AS t, AVG(rx_avg) rx, MAX(rx_max) rx_max, AVG(tx_avg) tx, MAX(tx_max) tx_max, AVG(lat_avg) lat, MAX(lat_max) lat_max, MAX(clients_max) clients, SUM(down_samples) down FROM hourly WHERE hour >= ? GROUP BY t ORDER BY t', bucket, bucket, from)
      : db.all('SELECT (ts / ?) * ? AS t, AVG(rx_bps) rx, MAX(rx_bps) rx_max, AVG(tx_bps) tx, MAX(tx_bps) tx_max, AVG(latency_ms) lat, MAX(latency_ms) lat_max, MAX(clients) clients, SUM(CASE WHEN wan_up=0 THEN 1 ELSE 0 END) down FROM samples WHERE ts >= ? GROUP BY t ORDER BY t', bucket, bucket, from);
    return { range, from, to: now, bucket, points: rows };
  }

  function timeline({ from, to, sources, category, q, limit = 500 } = {}) {
    const a = Number(from) || Date.now() - 7 * DAY, b = Number(to) || Date.now() + 60000;
    const want = new Set(sources && sources.length ? sources : ['unifi', 'client', 'device', 'internet', 'speed']);
    const out = [];
    const lim = Math.min(Number(limit) || 500, 5000);
    if (want.has('unifi')) for (const r of db.all(`SELECT e.ts, e.category, e.key, e.severity, e.title, e.message, e.client_mac mac FROM events e WHERE e.ts >= ? AND e.ts < ? ${category ? 'AND e.category = ?' : ''} ORDER BY e.ts DESC LIMIT ?`, ...[a, b, ...(category ? [category] : []), lim])) out.push({ source: 'unifi', ...r });
    if (!category) {
      if (want.has('client')) for (const r of db.all('SELECT e.ts, e.kind, e.detail, e.mac, c.name, c.vendor FROM client_events e LEFT JOIN clients c ON c.mac=e.mac WHERE e.ts >= ? AND e.ts < ? ORDER BY e.ts DESC LIMIT ?', a, b, lim)) out.push({ source: 'client', ts: r.ts, key: r.kind, title: { new: 'New device', join: 'Connected', leave: 'Disconnected', ip: 'Address changed' }[r.kind] || r.kind, message: `${r.name || r.vendor || r.mac}${r.detail ? ' · ' + r.detail : ''}`, mac: r.mac, severity: r.kind === 'new' ? 'MEDIUM' : 'LOW' });
      if (want.has('device')) for (const r of db.all('SELECT e.ts, e.kind, e.detail, e.mac, d.name FROM device_events e LEFT JOIN devices d ON d.mac=e.mac WHERE e.ts >= ? AND e.ts < ? ORDER BY e.ts DESC LIMIT ?', a, b, lim)) out.push({ source: 'device', ts: r.ts, key: r.kind, title: `Network device ${r.kind}`, message: `${r.name || r.mac}${r.detail && r.detail !== r.name ? ' · ' + r.detail : ''}`, mac: r.mac, severity: r.kind === 'offline' ? 'HIGH' : 'LOW' });
      if (want.has('internet')) for (const r of db.all('SELECT * FROM wan_events WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ?', a, b, lim)) out.push({ source: 'internet', ts: r.ts, key: r.kind, title: { down: 'Internet down', up: 'Internet back', ip: 'WAN address changed', isp: 'ISP changed' }[r.kind] || r.kind, message: r.detail || '', severity: r.kind === 'down' ? 'HIGH' : 'LOW' });
      if (want.has('speed')) for (const r of db.all('SELECT * FROM speedtests WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ?', a, b, lim)) if (r.ok) out.push({ source: 'speed', ts: r.ts, key: r.source, title: `Speed test (${r.source})`, message: `${r.down_mbps ?? '—'} down / ${r.up_mbps ?? '—'} up Mbit/s${r.ping_ms != null ? `, ${r.ping_ms} ms` : ''}`, severity: 'LOW' });
    }
    let list = out.sort((x, y) => y.ts - x.ts);
    if (q) { const lq = String(q).toLowerCase(); list = list.filter(r => `${r.title} ${r.message} ${r.mac || ''} ${r.key || ''}`.toLowerCase().includes(lq)); }
    return list.slice(0, lim);
  }

  function dashboard() {
    const now = Date.now();
    const live = poller.state.live;
    const last = db.get('SELECT * FROM samples ORDER BY ts DESC LIMIT 1');
    const gw = db.get("SELECT * FROM speedtests WHERE source='gateway' AND ok=1 ORDER BY ts DESC LIMIT 1");
    const pi = db.get("SELECT * FROM speedtests WHERE source='pi' AND ok=1 ORDER BY ts DESC LIMIT 1");
    const gw30 = db.get("SELECT COUNT(*) n, AVG(down_mbps) down, MIN(down_mbps) down_min, AVG(up_mbps) up, AVG(ping_ms) ping FROM speedtests WHERE source='gateway' AND ok=1 AND ts >= ?", now - 30 * DAY);
    const clients = db.get('SELECT COUNT(*) total, SUM(online) online, SUM(CASE WHEN online=1 AND is_wired=1 THEN 1 ELSE 0 END) wired, SUM(CASE WHEN known=0 THEN 1 ELSE 0 END) unknown FROM clients');
    const devices = db.get('SELECT COUNT(*) total, SUM(CASE WHEN state=1 THEN 1 ELSE 0 END) online FROM devices');
    const avail = db.get('SELECT COUNT(*) n, SUM(CASE WHEN wan_up=0 THEN 1 ELSE 0 END) down FROM samples WHERE ts >= ?', now - 7 * DAY);
    return {
      now, poll: { ok: poller.state.ok, error: poller.state.error, lastPoll: poller.state.lastPoll, hasKey: !!settings.get().unifi.apiKey },
      health: live ? live.health : null, last,
      clients: { ...clients, newToday: db.get("SELECT COUNT(*) n FROM client_events WHERE kind='new' AND ts >= ?", dayStart(now)).n, new7d: db.get("SELECT COUNT(*) n FROM client_events WHERE kind='new' AND ts >= ?", now - 7 * DAY).n },
      devices, speed: { gateway: gw || null, pi: pi || null, gateway30: gw30, running: speed.busy() },
      availability7d: avail.n ? Math.round((1 - avail.down / avail.n) * 10000) / 100 : null,
      outages7d: db.get("SELECT COUNT(*) n FROM wan_events WHERE kind='down' AND ts >= ?", now - 7 * DAY).n,
      recent: timeline({ from: now - 2 * DAY, limit: 12, sources: ['unifi', 'client', 'device', 'internet'] }),
      topTalkers: live ? live.clients.filter(c => (c.rx_bps || 0) + (c.tx_bps || 0) > 0).sort((x, y) => (y.rx_bps + y.tx_bps) - (x.rx_bps + x.tx_bps)).slice(0, 8) : [],
      speedHistory: db.all("SELECT ts, down_mbps, up_mbps, ping_ms FROM speedtests WHERE source='gateway' AND ok=1 AND ts >= ? ORDER BY ts", now - 30 * DAY),
      nas: (() => { const c = nas.check(); const j = db.get("SELECT * FROM jobs WHERE name='nas:daily'"); return { ok: c.ok, reason: c.reason || null, free: c.free ?? null, lastRun: j ? j.last_run : null, lastOk: j ? j.last_ok : null }; })(),
    };
  }

  // ---- handlers ------------------------------------------------------------------------------
  const applySettings = (before, after) => {
    const changed = (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]);
    if (changed('unifi')) poller.start();
    if (changed('syslog')) syslog.start();
    if (changed('speed')) { speed.iperfServer(false); speed.iperfServer(!!after.speed.iperf.serverEnabled); }
  };
  const handlers = new Map([
    ['settings:get', () => settings.get()],
    ['settings:set', (patch) => { const before = structuredClone(settings.get()); const after = settings.set(patch || {}); applySettings(before, after); return after; }],
    ['settings:replace', (next) => { const before = structuredClone(settings.get()); const after = settings.replace(next || {}); applySettings(before, after); return after; }],
    ['unifi:test', async (candidate) => {
      const cfg = { ...settings.get().unifi, ...(candidate || {}) };
      const u = createUnifi(() => cfg);
      try {
        const [info, health, dev] = await Promise.all([u.info(), u.health(), u.devices()]);
        const h = parseHealth(health, dev);
        return { ok: true, version: info.applicationVersion || null, gateway: h.gw, wanUp: h.wan_up, clients: h.clients, devices: dev.length, wanSpeed: h.wan_speed };
      } catch (e) { return { ok: false, error: e.message }; } finally { u.close(); }
    }],
    ['live:status', () => ({ poll: { ok: poller.state.ok, error: poller.state.error, lastPoll: poller.state.lastPoll, lastEvents: poller.state.lastEvents, polls: poller.state.polls }, speed: speed.busy(), syslog: syslog.state })],
    ['poll:now', async () => { await poller.poll(); await poller.pollEvents(); return { ok: poller.state.ok, error: poller.state.error }; }],
    ['data:dashboard', () => dashboard()],
    ['data:series', (range) => series(range)],
    ['data:status', () => { const d = dashboard(); return { app: 'Linewatch', ok: d.poll.ok, wan_up: d.health ? d.health.wan_up : null, download_mbps: d.health ? Math.round(d.health.rx_bps / 1e5) / 10 : null, upload_mbps: d.health ? Math.round(d.health.tx_bps / 1e5) / 10 : null, latency_ms: d.health ? d.health.latency_ms : null, clients_online: d.clients.online || 0, devices_online: d.devices.online || 0, new_clients_today: d.clients.newToday, last_speedtest: d.speed.gateway ? { at: new Date(d.speed.gateway.ts).toISOString(), down: d.speed.gateway.down_mbps, up: d.speed.gateway.up_mbps, ping: d.speed.gateway.ping_ms } : null, availability_7d: d.availability7d, nas_ok: d.nas.ok }; }],
    ['clients:list', () => {
      const live = new Map(((poller.state.live && poller.state.live.clients) || []).map(c => [c.mac, c]));
      const counts = new Map(db.all("SELECT mac, COUNT(*) n FROM client_events WHERE kind='join' AND ts >= ? GROUP BY mac", Date.now() - 7 * DAY).map(r => [r.mac, r.n]));
      return db.all('SELECT * FROM clients ORDER BY online DESC, last_seen DESC').map(c => ({ ...c, live: live.get(c.mac) || null, joins7d: counts.get(c.mac) || 0 }));
    }],
    ['clients:get', (mac) => {
      const c = db.get('SELECT * FROM clients WHERE mac=?', String(mac).toLowerCase()); if (!c) return null;
      return { ...c, live: ((poller.state.live && poller.state.live.clients) || []).find(x => x.mac === c.mac) || null,
        events: db.all('SELECT * FROM client_events WHERE mac=? ORDER BY ts DESC LIMIT 300', c.mac),
        unifi: db.all('SELECT ts, category, key, title, message FROM events WHERE client_mac=? ORDER BY ts DESC LIMIT 300', c.mac) };
    }],
    ['clients:setKnown', (mac, known) => { db.run('UPDATE clients SET known=? WHERE mac=?', known ? 1 : 0, String(mac).toLowerCase()); return true; }],
    ['clients:markAllKnown', () => db.run('UPDATE clients SET known=1 WHERE known=0').changes],
    ['clients:setNote', (mac, note) => { db.run('UPDATE clients SET note=? WHERE mac=?', String(note || '').slice(0, 500) || null, String(mac).toLowerCase()); return true; }],
    ['devices:list', () => db.all('SELECT * FROM devices ORDER BY type, name')],
    ['devices:events', (mac) => db.all('SELECT * FROM device_events WHERE mac=? ORDER BY ts DESC LIMIT 300', String(mac).toLowerCase())],
    ['events:list', (opts) => timeline(opts || {})],
    ['events:categories', () => db.all('SELECT category, COUNT(*) n FROM events GROUP BY category ORDER BY n DESC')],
    ['speed:list', (opts = {}) => db.all(`SELECT * FROM speedtests WHERE ts >= ? ${opts.source ? 'AND source = ?' : ''} ORDER BY ts DESC LIMIT 2000`, ...[Date.now() - (Number(opts.days) || 90) * DAY, ...(opts.source ? [opts.source] : [])])],
    ['speed:runGateway', () => speed.runGateway('manual')],
    ['speed:runPi', () => speed.runPi('manual')],
    ['speed:runIperf', (i) => { const t = settings.get().speed.iperf.targets[Number(i)]; if (!t) throw new Error('No such iperf3 target'); return speed.runIperf(t, 'manual'); }],
    ['speed:import', () => speed.importGateway(365)],
    ['speed:tools', () => speed.tools()],
    ['syslog:list', (opts = {}) => {
      const where = ['ts >= ?'], args = [Number(opts.from) || Date.now() - DAY];
      if (opts.host) { where.push('host = ?'); args.push(opts.host); }
      if (opts.maxSeverity != null && opts.maxSeverity !== '') { where.push('severity <= ?'); args.push(Number(opts.maxSeverity)); }
      if (opts.q) { where.push('msg LIKE ?'); args.push(`%${opts.q}%`); }
      return { rows: db.all(`SELECT * FROM syslog WHERE ${where.join(' AND ')} ORDER BY ts DESC LIMIT ?`, ...args, Math.min(Number(opts.limit) || 500, 5000)), hosts: db.all('SELECT host, COUNT(*) n FROM syslog GROUP BY host ORDER BY n DESC LIMIT 50'), state: syslog.state };
    }],
    ['nas:status', () => nas.status()],
    ['nas:writeNow', () => nas.catchUp()],
    ['nas:writeDay', (day) => { const t = Date.parse(day + 'T00:00:00'); if (isNaN(t)) throw new Error('Pick a day'); return nas.writeDay(dayStart(t)); }],
    ['nas:backup', () => nas.backup()],
    ['nas:export', (opts) => nas.exportRange(opts || {})],
    ['nas:exports', () => { const d = path.join(dataDir, 'exports'); try { return fs.readdirSync(d).filter(f => f.endsWith('.zip')).sort().reverse().map(f => ({ name: f, bytes: fs.statSync(path.join(d, f)).size })); } catch { return []; } }],
    ['notify:test', () => notifier.send('test', 'Linewatch test notification', 'If you can read this, Linewatch notifications work.')],
    ['sys:stats', () => sysmon.stats(sysCtx)],
    ['db:stats', () => db.stats()],
    ['log:tail', (n = 300) => { try { const lines = fs.readFileSync(path.join(dataDir, 'linewatch.log'), 'utf8').trimEnd().split('\n'); return lines.slice(-Math.min(Number(n) || 300, 3000)); } catch { return []; } }],
  ]);

  function start() {
    poller.start();
    syslog.start();
    speed.iperfServer(!!settings.get().speed.iperf.serverEnabled);
    sysmon.start(sysCtx);
    minuteTimer = setInterval(() => minute().catch(e => log('minute: ' + e.message)), 60000);
    setTimeout(() => minute().catch(e => log('minute: ' + e.message)), 20000);
  }
  function shutdown() { clearInterval(minuteTimer); poller.stop(); syslog.stop(); speed.iperfServer(false); sysmon.stop(); unifi.close(); db.close(); }

  return { handlers, settings, db, poller, speed, syslog, nas, start, shutdown, minute, series, timeline, dashboard };
}

module.exports = { createService, RANGES };
