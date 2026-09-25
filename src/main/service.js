'use strict';
// The core: settings, database, the UniFi poller, configuration tracking, probes, DNS checks, traffic
// import, speed tests, syslog, the NAS writer and every request handler as a Map of channel →
// function. server.js mounts the map as POST /api/<channel>; renderer/bridge-shape.js describes the
// same channels for the browser (test/service.test.js keeps the two in step). Same structure as
// MediaLedger's service.js, without the Electron shell.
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
const { createProbes } = require('./probes');
const { createDns } = require('./dnsprobe');
const { createConfigTracker } = require('./config');
const { createTraffic } = require('./traffic');
const sysmon = require('./sysmon');

const HOUR = 3600000, DAY = 86400000;
const RANGES = { '6h': [6 * HOUR, 60000], '24h': [DAY, 300000], '7d': [7 * DAY, 30 * 60000], '30d': [30 * DAY, 2 * HOUR], '1y': [365 * DAY, DAY] };
const CHANGE_SOURCES = new Set(['config', 'port', 'wifi', 'probe', 'dns', 'console']);
const ipNum = (ip) => { const p = String(ip || '').split('.').map(Number); return p.length === 4 && p.every(n => n >= 0 && n <= 255) ? ((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3] : null; };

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
  const config = createConfigTracker({ db, unifi, settings, log, send, notify });
  const gatewayIp = () => { try { return new URL(settings.get().unifi.host).hostname; } catch { return null; } };
  const resolveHost = (h) => (h === '$isp' ? (poller.state.live && poller.state.live.health ? poller.state.live.health.wan_gateway : null) || db.kvGet('wan.gateway', null) : h === '$gateway' ? gatewayIp() : h);
  const probes = createProbes({ db, settings, log, send, notify, resolveHost });
  const dns = createDns({ db, settings, log, send, notify, staticRecords: config.staticRecords, gatewayIp });
  const traffic = createTraffic({ db, unifi, settings, log });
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
    if (poller.state.ok) { try { await traffic.tick(now); } catch (e) { log('traffic: ' + e.message); } }
  }
  function sendSummary(now) {
    const y = dayStart(now) - 1; const a = dayStart(y);
    const s = nas.summary(a, dayStart(now));
    const gw = s.speedtests.find(x => x.source === 'gateway');
    const ch = Object.entries(s.changes || {}).map(([k, v]) => `${v} ${k}`).join(', ');
    const text = [`Linewatch summary for ${s.day}`, `Internet: ${s.outages} outage(s), latency avg ${s.latencyMs.avg ?? '—'} ms (max ${s.latencyMs.max ?? '—'})`, `Throughput: avg ${s.downloadMbps.avg ?? '—'} / peak ${s.downloadMbps.max ?? '—'} Mbit/s down`, s.usage && s.usage.downloadGB != null ? `Data: ${s.usage.downloadGB} GB down / ${s.usage.uploadGB} GB up` : null, gw ? `Speed test (UDM Pro): ${gw.downAvg} down / ${gw.upAvg} up, ${gw.pingAvg} ms` : 'No gateway speed test', `New devices: ${s.newClients}, most clients online: ${s.clientsMax ?? '—'}`, ch ? `Changes logged: ${ch}` : 'No changes logged'].filter(Boolean).join('\n');
    notify('dailySummary', `Network summary ${s.day}`, text, { summary: s });
  }

  // ---- data helpers --------------------------------------------------------------------------
  function series(range = '24h', now = Date.now()) {
    const [span, bucket] = RANGES[range] || RANGES['24h'];
    const from = now - span;
    const useHourly = bucket >= HOUR && span > 7 * DAY;
    const rows = useHourly
      ? db.all('SELECT (hour / ?) * ? AS t, AVG(rx_avg) rx, MAX(rx_max) rx_max, AVG(tx_avg) tx, MAX(tx_max) tx_max, AVG(lat_avg) lat, MAX(lat_max) lat_max, MAX(clients_max) clients, SUM(down_samples) down FROM hourly WHERE hour >= ? GROUP BY t ORDER BY t', bucket, bucket, from)
      : db.all('SELECT (ts / ?) * ? AS t, AVG(rx_bps) rx, MAX(rx_bps) rx_max, AVG(tx_bps) tx, MAX(tx_bps) tx_max, AVG(latency_ms) lat, MAX(latency_ms) lat_max, MAX(clients) clients, SUM(CASE WHEN wan_up=0 THEN 1 ELSE 0 END) down, AVG(gw_cpu) cpu, MAX(gw_temp) temp FROM samples WHERE ts >= ? GROUP BY t ORDER BY t', bucket, bucket, from);
    return { range, from, to: now, bucket, points: rows };
  }
  const spanOf = (range) => RANGES[range] || RANGES['24h'];

  function changeRows(a, b, sources, lim) {
    const list = [...sources].filter(s => CHANGE_SOURCES.has(s));
    if (!list.length) return [];
    return db.all(`SELECT * FROM change_log WHERE ts >= ? AND ts < ? AND source IN (${list.map(() => '?').join(',')}) ORDER BY ts DESC LIMIT ?`, a, b, ...list, lim)
      .map(r => ({ source: r.source, ts: r.ts, key: r.kind, title: r.title, message: (r.message || '').split('\n')[0], severity: r.severity || 'LOW', ref: r.ref, id: r.id }));
  }

  function timeline({ from, to, sources, category, q, limit = 500 } = {}) {
    const a = Number(from) || Date.now() - 7 * DAY, b = Number(to) || Date.now() + 60000;
    const want = new Set(sources && sources.length ? sources : ['unifi', 'client', 'device', 'internet', 'speed', ...CHANGE_SOURCES]);
    const out = [];
    const lim = Math.min(Number(limit) || 500, 5000);
    if (want.has('unifi')) for (const r of db.all(`SELECT e.ts, e.category, e.key, e.severity, e.title, e.message, e.client_mac mac FROM events e WHERE e.ts >= ? AND e.ts < ? ${category ? 'AND e.category = ?' : ''} ORDER BY e.ts DESC LIMIT ?`, ...[a, b, ...(category ? [category] : []), lim])) out.push({ source: 'unifi', ...r });
    if (!category) {
      if (want.has('client')) for (const r of db.all('SELECT e.ts, e.kind, e.detail, e.mac, c.name, c.vendor FROM client_events e LEFT JOIN clients c ON c.mac=e.mac WHERE e.ts >= ? AND e.ts < ? ORDER BY e.ts DESC LIMIT ?', a, b, lim)) out.push({ source: 'client', ts: r.ts, key: r.kind, title: { new: 'New device', join: 'Connected', leave: 'Disconnected', ip: 'Address changed', roam: 'Moved' }[r.kind] || r.kind, message: `${r.name || r.vendor || r.mac}${r.detail ? ' · ' + r.detail : ''}`, mac: r.mac, severity: r.kind === 'new' ? 'MEDIUM' : 'LOW' });
      if (want.has('device')) for (const r of db.all('SELECT e.ts, e.kind, e.detail, e.mac, d.name FROM device_events e LEFT JOIN devices d ON d.mac=e.mac WHERE e.ts >= ? AND e.ts < ? ORDER BY e.ts DESC LIMIT ?', a, b, lim)) out.push({ source: 'device', ts: r.ts, key: r.kind, title: `Network device ${r.kind}`, message: `${r.name || r.mac}${r.detail && r.detail !== r.name ? ' · ' + r.detail : ''}`, mac: r.mac, severity: r.kind === 'offline' ? 'HIGH' : 'LOW' });
      if (want.has('internet')) for (const r of db.all('SELECT * FROM wan_events WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ?', a, b, lim)) out.push({ source: 'internet', ts: r.ts, key: r.kind, title: { down: 'Internet down', up: 'Internet back', ip: 'WAN address changed', isp: 'ISP changed', gateway: 'ISP gateway changed' }[r.kind] || r.kind, message: r.detail || '', severity: r.kind === 'down' ? 'HIGH' : 'LOW' });
      if (want.has('speed')) for (const r of db.all('SELECT * FROM speedtests WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ?', a, b, lim)) if (r.ok) out.push({ source: 'speed', ts: r.ts, key: r.source, title: `Speed test (${r.source})`, message: `${r.down_mbps ?? '—'} down / ${r.up_mbps ?? '—'} up Mbit/s${r.ping_ms != null ? `, ${r.ping_ms} ms` : ''}`, severity: 'LOW' });
      out.push(...changeRows(a, b, want, lim));
    }
    let list = out.sort((x, y) => y.ts - x.ts);
    if (q) { const lq = String(q).toLowerCase(); list = list.filter(r => `${r.title} ${r.message} ${r.mac || ''} ${r.key || ''} ${r.ref || ''}`.toLowerCase().includes(lq)); }
    return list.slice(0, lim);
  }

  function addressesList() {
    const now = Date.now();
    const rows = db.all('SELECT a.ip, a.mac, a.first_seen, a.last_seen, c.name, c.hostname, c.vendor, c.online, c.fixed_ip, c.lease_end, c.network, c.is_wired, c.ip AS cur_ip FROM addresses a LEFT JOIN clients c ON c.mac = a.mac ORDER BY a.last_seen DESC');
    const byIp = new Map();
    for (const r of rows) {
      const e = byIp.get(r.ip) || { ip: r.ip, n: ipNum(r.ip), holders: [], online: 0 };
      e.holders.push(r);
      if (r.online && r.cur_ip === r.ip) e.online++;
      byIp.set(r.ip, e);
    }
    const reserved = new Map(config.objects('fixedip').filter(o => !o.removed_at && o.json.use_fixedip && o.json.fixed_ip).map(o => [o.json.fixed_ip, { mac: o.id, name: o.name }]));
    for (const [ip, r] of reserved) if (!byIp.has(ip)) byIp.set(ip, { ip, n: ipNum(ip), holders: [{ ip, mac: r.mac, name: r.name, first_seen: null, last_seen: null, online: 0, fixed_ip: 1, reservedOnly: true }], online: 0 });
    const list = [...byIp.values()].map(e => {
      const cur = e.holders[0];
      return { ip: e.ip, n: e.n, mac: cur.mac, name: cur.name || cur.hostname || null, vendor: cur.vendor || null, network: cur.network || null, is_wired: cur.is_wired, online: !!(cur.online && cur.cur_ip === e.ip), current: cur.cur_ip === e.ip, fixed: !!(cur.fixed_ip || reserved.has(e.ip)), reserved: reserved.get(e.ip) || null, reservedOnly: !!cur.reservedOnly, lease_end: cur.lease_end || null, first_seen: cur.first_seen, last_seen: cur.last_seen, holders: e.holders.length, conflict: e.online > 1 };
    }).sort((x, y) => (x.n ?? 1e12) - (y.n ?? 1e12));
    const pools = config.networks().filter(n => n.dhcp && n.start && n.stop).map(n => {
      const a = ipNum(n.start), b = ipNum(n.stop);
      const used = list.filter(x => x.n != null && x.n >= a && x.n <= b && x.online).length;
      const seen = list.filter(x => x.n != null && x.n >= a && x.n <= b).length;
      return { name: n.name, subnet: n.subnet, start: n.start, stop: n.stop, size: b >= a ? b - a + 1 : 0, used, seen, leaseSeconds: n.leaseSeconds, vlan: n.vlan, domain: n.domain };
    });
    return { list, pools, counts: { total: list.length, online: list.filter(x => x.online).length, fixed: list.filter(x => x.fixed).length, conflicts: list.filter(x => x.conflict).length }, now };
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
    const ports = db.get('SELECT COUNT(*) total, SUM(up) up, SUM(CASE WHEN enabled=1 AND up=0 THEN 1 ELSE 0 END) down, SUM(CASE WHEN up=1 AND speed < 1000 AND speed > 0 THEN 1 ELSE 0 END) slow FROM ports') || {};
    const dnsSum = dns.summary(now);
    return {
      now, poll: { ok: poller.state.ok, error: poller.state.error, lastPoll: poller.state.lastPoll, hasKey: !!settings.get().unifi.apiKey },
      health: live ? live.health : null, last,
      clients: { ...clients, newToday: db.get("SELECT COUNT(*) n FROM client_events WHERE kind='new' AND ts >= ?", dayStart(now)).n, new7d: db.get("SELECT COUNT(*) n FROM client_events WHERE kind='new' AND ts >= ?", now - 7 * DAY).n },
      devices, speed: { gateway: gw || null, pi: pi || null, gateway30: gw30, running: speed.busy() },
      availability7d: avail.n ? Math.round((1 - avail.down / avail.n) * 10000) / 100 : null,
      outages7d: db.get("SELECT COUNT(*) n FROM wan_events WHERE kind='down' AND ts >= ?", now - 7 * DAY).n,
      recent: timeline({ from: now - 2 * DAY, limit: 12, sources: ['unifi', 'client', 'device', 'internet'] }),
      recentChanges: timeline({ from: now - 7 * DAY, limit: 12, sources: [...CHANGE_SOURCES] }),
      topTalkers: live ? live.clients.filter(c => (c.rx_bps || 0) + (c.tx_bps || 0) > 0).sort((x, y) => (y.rx_bps + y.tx_bps) - (x.rx_bps + x.tx_bps)).slice(0, 8) : [],
      speedHistory: db.all("SELECT ts, down_mbps, up_mbps, ping_ms FROM speedtests WHERE source='gateway' AND ok=1 AND ts >= ? ORDER BY ts", now - 30 * DAY),
      nas: (() => { const c = nas.check(); const j = db.get("SELECT * FROM jobs WHERE name='nas:daily'"); return { ok: c.ok, reason: c.reason || null, free: c.free ?? null, lastRun: j ? j.last_run : null, lastOk: j ? j.last_ok : null }; })(),
      probes: probes.summary(now),
      dns: { enabled: dnsSum.enabled, lastRound: dnsSum.lastRound, resolvers: dnsSum.resolvers, failing: dnsSum.cells.filter(c => c.last && !c.last.ok).length, mismatches: dnsSum.cells.filter(c => c.mismatch).length, cells: dnsSum.cells.length },
      changes: { day: Object.fromEntries(db.all('SELECT source, COUNT(*) n FROM change_log WHERE ts >= ? GROUP BY source', now - DAY).map(r => [r.source, r.n])), week: Object.fromEntries(db.all('SELECT source, COUNT(*) n FROM change_log WHERE ts >= ? GROUP BY source', now - 7 * DAY).map(r => [r.source, r.n])), lastSnapshot: db.kvGet('config.last', null) },
      usage: traffic.summary(now),
      ports: { total: ports.total || 0, up: ports.up || 0, down: ports.down || 0, slow: ports.slow || 0, downList: db.all('SELECT p.device_mac, p.port_idx, p.name, d.name device FROM ports p LEFT JOIN devices d ON d.mac=p.device_mac WHERE p.enabled=1 AND p.up=0 AND p.is_uplink=0 ORDER BY d.name, p.port_idx LIMIT 40') },
      radios: db.all('SELECT r.*, d.name device FROM radios r LEFT JOIN devices d ON d.mac=r.device_mac ORDER BY d.name, r.radio'),
    };
  }

  // ---- handlers ------------------------------------------------------------------------------
  const applySettings = (before, after) => {
    const changed = (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]);
    if (changed('unifi')) poller.start();
    if (changed('syslog')) syslog.start();
    if (changed('speed')) { speed.iperfServer(false); speed.iperfServer(!!after.speed.iperf.serverEnabled); }
    if (changed('probes')) probes.start();
    if (changed('dns')) dns.start();
    if (changed('config')) config.start();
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
    ['live:status', () => ({ poll: { ok: poller.state.ok, error: poller.state.error, lastPoll: poller.state.lastPoll, lastEvents: poller.state.lastEvents, polls: poller.state.polls }, speed: speed.busy(), syslog: syslog.state, probes: probes.state(), dns: dns.state(), config: { last: db.kvGet('config.last', null) } })],
    ['poll:now', async () => { await poller.poll(); await poller.pollEvents(); return { ok: poller.state.ok, error: poller.state.error }; }],
    ['data:dashboard', () => dashboard()],
    ['data:series', (range) => series(range)],
    ['data:status', () => {
      const d = dashboard();
      const gb = (b) => (b == null ? null : Math.round(b / 1e8) / 10);
      return { app: 'Linewatch', ok: d.poll.ok, wan_up: d.health ? d.health.wan_up : null, download_mbps: d.health ? Math.round(d.health.rx_bps / 1e5) / 10 : null, upload_mbps: d.health ? Math.round(d.health.tx_bps / 1e5) / 10 : null, latency_ms: d.health ? d.health.latency_ms : null,
        clients_online: d.clients.online || 0, devices_online: d.devices.online || 0, new_clients_today: d.clients.newToday,
        last_speedtest: d.speed.gateway ? { at: new Date(d.speed.gateway.ts).toISOString(), down: d.speed.gateway.down_mbps, up: d.speed.gateway.up_mbps, ping: d.speed.gateway.ping_ms } : null,
        availability_7d: d.availability7d, nas_ok: d.nas.ok,
        gateway_cpu: d.health ? d.health.gw_cpu : null, gateway_temp_c: d.health ? d.health.gw_temp : null, wan_ip: d.health ? d.health.wan_ip : null,
        probes: d.probes.map(p => ({ name: p.name, ok: p.last ? !!p.last.ok : null, rtt_ms: p.last ? p.last.rtt_ms : null, loss_pct: p.last ? p.last.loss_pct : null, availability_24h: p.availability24h })),
        probes_down: d.probes.filter(p => p.status === 'down').length, dns_failing: d.dns.failing, dns_mismatches: d.dns.mismatches,
        changes_24h: Object.values(d.changes.day).reduce((a, b) => a + b, 0), config_changes_24h: d.changes.day.config || 0,
        usage_today_gb: { down: gb(d.usage.today.down), up: gb(d.usage.today.up) }, usage_month_gb: { down: gb(d.usage.month.down), up: gb(d.usage.month.up) },
        ports_down: d.ports.down, ports_slow: d.ports.slow };
    }],
    ['clients:list', () => {
      const live = new Map(((poller.state.live && poller.state.live.clients) || []).map(c => [c.mac, c]));
      const counts = new Map(db.all("SELECT mac, COUNT(*) n FROM client_events WHERE kind='join' AND ts >= ? GROUP BY mac", Date.now() - 7 * DAY).map(r => [r.mac, r.n]));
      const usage = new Map(db.all('SELECT mac, SUM(tx_bytes) down, SUM(rx_bytes) up FROM client_days WHERE day >= ? GROUP BY mac', dayStart(Date.now()) - 6 * DAY).map(r => [r.mac, r]));
      return db.all('SELECT * FROM clients ORDER BY online DESC, last_seen DESC').map(c => ({ ...c, live: live.get(c.mac) || null, joins7d: counts.get(c.mac) || 0, usage7d: usage.get(c.mac) || null }));
    }],
    ['clients:get', (mac) => {
      const c = db.get('SELECT * FROM clients WHERE mac=?', String(mac).toLowerCase()); if (!c) return null;
      const ap = c.ap_mac ? db.get('SELECT name, type FROM devices WHERE mac=?', c.ap_mac) : null;
      return { ...c, live: ((poller.state.live && poller.state.live.clients) || []).find(x => x.mac === c.mac) || null, apName: ap ? ap.name : null,
        events: db.all('SELECT * FROM client_events WHERE mac=? ORDER BY ts DESC LIMIT 300', c.mac),
        unifi: db.all('SELECT ts, category, key, title, message FROM events WHERE client_mac=? ORDER BY ts DESC LIMIT 300', c.mac),
        addresses: db.all('SELECT ip, first_seen, last_seen FROM addresses WHERE mac=? ORDER BY last_seen DESC', c.mac),
        traffic: traffic.client(c.mac, 30),
        config: config.object('fixedip', c.mac) };
    }],
    ['clients:setKnown', (mac, known) => { db.run('UPDATE clients SET known=? WHERE mac=?', known ? 1 : 0, String(mac).toLowerCase()); return true; }],
    ['clients:markAllKnown', () => db.run('UPDATE clients SET known=1 WHERE known=0').changes],
    ['clients:setNote', (mac, note) => { db.run('UPDATE clients SET note=? WHERE mac=?', String(note || '').slice(0, 500) || null, String(mac).toLowerCase()); return true; }],
    ['devices:list', () => {
      const ports = new Map(db.all('SELECT device_mac, COUNT(*) total, SUM(up) up, SUM(CASE WHEN enabled=1 AND up=0 THEN 1 ELSE 0 END) down, SUM(poe_power) poe FROM ports GROUP BY device_mac').map(r => [r.device_mac, r]));
      const radios = new Map(); for (const r of db.all('SELECT * FROM radios')) { if (!radios.has(r.device_mac)) radios.set(r.device_mac, []); radios.get(r.device_mac).push(r); }
      const live = new Map(((poller.state.live && poller.state.live.devices) || []).map(d => [d.mac, d]));
      return db.all('SELECT * FROM devices ORDER BY type, name').map(d => ({ ...d, ports: ports.get(d.mac) || null, radios: radios.get(d.mac) || [], uplink: live.has(d.mac) ? live.get(d.mac).uplink : null }));
    }],
    ['devices:events', (mac) => db.all('SELECT * FROM device_events WHERE mac=? ORDER BY ts DESC LIMIT 300', String(mac).toLowerCase())],
    ['devices:detail', (mac) => {
      const m = String(mac).toLowerCase();
      const d = db.get('SELECT * FROM devices WHERE mac=?', m); if (!d) return null;
      const onPort = new Map(db.all('SELECT mac, name, hostname, ip, sw_port FROM clients WHERE ap_mac=? AND online=1 AND sw_port IS NOT NULL', m).map(c => [c.sw_port, c]));
      const wifiClients = db.all('SELECT mac, name, hostname, ip, signal, essid FROM clients WHERE ap_mac=? AND online=1 AND is_wired=0 ORDER BY signal DESC', m);
      const devNames = new Map(db.all('SELECT mac, name FROM devices').map(r => [r.mac, r.name]));
      const downlinks = new Map(((poller.state.live && poller.state.live.devices) || []).filter(x => x.uplink && x.uplink.startsWith(d.name + ' port ')).map(x => [Number(x.uplink.split(' port ')[1]), x.name]));
      return { ...d, uplink: (poller.state.live && poller.state.live.devices || []).find(x => x.mac === m)?.uplink || null,
        ports: db.all('SELECT * FROM ports WHERE device_mac=? ORDER BY port_idx', m).map(p => ({ ...p, client: onPort.get(p.port_idx) || null, device: downlinks.get(p.port_idx) || null })),
        radios: db.all('SELECT * FROM radios WHERE device_mac=? ORDER BY radio', m), wifiClients, devNames: Object.fromEntries(devNames),
        events: db.all('SELECT * FROM device_events WHERE mac=? ORDER BY ts DESC LIMIT 100', m),
        changes: db.all("SELECT * FROM change_log WHERE (source IN ('port','wifi') AND ref LIKE ?) OR (source='config' AND ref=?) ORDER BY ts DESC LIMIT 200", m + ':%', 'device/' + m) };
    }],
    ['events:list', (opts) => timeline(opts || {})],
    ['events:categories', () => db.all('SELECT category, COUNT(*) n FROM events GROUP BY category ORDER BY n DESC')],
    ['changes:list', (opts = {}) => {
      const a = Number(opts.from) || Date.now() - 7 * DAY, b = Number(opts.to) || Date.now() + 60000;
      const src = opts.sources && opts.sources.length ? opts.sources.filter(s => CHANGE_SOURCES.has(s)) : [...CHANGE_SOURCES];
      if (!src.length) return [];
      let rows = db.all(`SELECT * FROM change_log WHERE ts >= ? AND ts < ? AND source IN (${src.map(() => '?').join(',')}) ORDER BY ts DESC LIMIT ?`, a, b, ...src, Math.min(Number(opts.limit) || 1000, 5000)).map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
      if (opts.q) { const lq = String(opts.q).toLowerCase(); rows = rows.filter(r => `${r.title} ${r.message || ''} ${r.ref || ''} ${r.kind}`.toLowerCase().includes(lq)); }
      return rows;
    }],
    ['changes:counts', () => { const now = Date.now(); const by = (since) => Object.fromEntries(db.all('SELECT source, COUNT(*) n FROM change_log WHERE ts >= ? GROUP BY source', since).map(r => [r.source, r.n])); return { day: by(now - DAY), week: by(now - 7 * DAY), month: by(now - 30 * DAY), all: by(0) }; }],
    ['config:status', () => config.status()],
    ['config:changes', (opts) => config.changes(opts || {})],
    ['config:objects', (collection) => config.objects(String(collection))],
    ['config:object', (collection, id) => config.object(String(collection), String(id))],
    ['config:snapshot', () => config.snapshot()],
    ['addresses:list', () => addressesList()],
    ['addresses:history', (ip) => db.all('SELECT a.*, c.name, c.hostname, c.vendor, c.online, c.ip AS cur_ip FROM addresses a LEFT JOIN clients c ON c.mac=a.mac WHERE a.ip=? ORDER BY a.last_seen DESC', String(ip))],
    ['addresses:wan', () => { const cur = db.get('SELECT wan_ip, isp FROM samples WHERE wan_ip IS NOT NULL ORDER BY ts DESC LIMIT 1') || {}; const since = cur.wan_ip ? (db.get("SELECT MAX(ts) t FROM wan_events WHERE kind='ip'") || {}).t : null; return { current: cur.wan_ip || null, isp: cur.isp || null, gateway: db.kvGet('wan.gateway', null), since: since || (db.get('SELECT MIN(ts) t FROM samples') || {}).t || null, history: db.all("SELECT ts, kind, detail FROM wan_events WHERE kind IN ('ip','isp','gateway') ORDER BY ts DESC LIMIT 200") }; }],
    ['probes:summary', () => probes.summary()],
    ['probes:series', (host, range) => { const [span, bucket] = spanOf(range); return { host, range, from: Date.now() - span, to: Date.now(), bucket, points: probes.series(String(host), span, bucket) }; }],
    ['probes:run', () => probes.round()],
    ['dns:summary', () => dns.summary()],
    ['dns:series', (resolver, range) => { const [span, bucket] = spanOf(range); return { resolver, range, from: Date.now() - span, to: Date.now(), bucket, points: dns.series(String(resolver), span, bucket) }; }],
    ['dns:run', () => dns.round()],
    ['dns:info', () => config.dnsInfo()],
    ['traffic:top', (opts) => traffic.top(opts || {})],
    ['traffic:site', (opts) => traffic.site(opts || {})],
    ['traffic:client', (mac, days) => traffic.client(String(mac), Number(days) || 30)],
    ['traffic:summary', () => traffic.summary()],
    ['traffic:import', async () => { const now = Date.now(); const h = await traffic.importHourly(now - 8 * DAY, now); const d = await traffic.importDaily(now - 95 * DAY, now); const s = await traffic.importSite(now - 8 * DAY, now); db.kvSet('traffic.hourly', now); return { hours: h, days: d, siteHours: s }; }],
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
    probes.start();
    dns.start();
    config.start();
    minuteTimer = setInterval(() => minute().catch(e => log('minute: ' + e.message)), 60000);
    setTimeout(() => minute().catch(e => log('minute: ' + e.message)), 20000);
  }
  function shutdown() { clearInterval(minuteTimer); poller.stop(); syslog.stop(); speed.iperfServer(false); sysmon.stop(); probes.stop(); dns.stop(); config.stop(); unifi.close(); db.close(); }

  return { handlers, settings, db, poller, speed, syslog, nas, probes, dns, config, traffic, start, shutdown, minute, series, timeline, dashboard };
}

module.exports = { createService, RANGES, CHANGE_SOURCES };
