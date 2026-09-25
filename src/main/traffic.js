'use strict';
// Data usage: copies of the console's own per-client and per-site byte counters. UniFi keeps hourly
// figures for 7 days and daily ones for 90; Linewatch copies them every hour and keeps them forever
// (client_hours, client_days, site_hours), so "who used what, when" survives the console's retention.
//
// Directions are UniFi's: for a client, tx_bytes is what the network sent *to* it (its download) and
// rx_bytes what it sent (its upload). For the site, wan-rx is download and wan-tx upload.
const HOUR = 3600000, DAY = 86400000;
const lowerMac = (m) => (m ? String(m).toLowerCase() : null);
const num = (v) => (v == null || isNaN(Number(v)) ? null : Number(v));

/** report rows → { mac, t, rx, tx } (per-client) */
function parseUserReport(rows) {
  return (rows || []).filter(r => r && r.user && r.time != null).map(r => ({ mac: lowerMac(r.user), t: Number(r.time), rx: num(r.rx_bytes) || 0, tx: num(r.tx_bytes) || 0 }));
}
/** hourly.site rows → { t, wan_rx, wan_tx, wlan, clients, wired, wireless } */
function parseSiteReport(rows) {
  return (rows || []).filter(r => r && r.time != null).map(r => ({ t: Number(r.time), wan_rx: num(r['wan-rx_bytes']) || 0, wan_tx: num(r['wan-tx_bytes']) || 0, wlan: num(r.wlan_bytes), clients: num(r.num_sta), wired: num(r['lan-num_sta']), wireless: num(r['wlan-num_sta']) }));
}

function createTraffic({ db, unifi, settings, log }) {
  const cfg = () => settings.get().traffic || {};
  const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  async function importHourly(since, now = Date.now()) {
    const rows = parseUserReport(await unifi.report('hourly.user', ['rx_bytes', 'tx_bytes', 'time'], since, now));
    db.transaction(() => { for (const r of rows) db.run('INSERT INTO client_hours(mac, hour, rx_bytes, tx_bytes) VALUES(?,?,?,?) ON CONFLICT(mac, hour) DO UPDATE SET rx_bytes=excluded.rx_bytes, tx_bytes=excluded.tx_bytes', r.mac, r.t, r.rx, r.tx); });
    return rows.length;
  }
  async function importDaily(since, now = Date.now()) {
    const rows = parseUserReport(await unifi.report('daily.user', ['rx_bytes', 'tx_bytes', 'time'], since, now));
    db.transaction(() => { for (const r of rows) db.run('INSERT INTO client_days(mac, day, rx_bytes, tx_bytes) VALUES(?,?,?,?) ON CONFLICT(mac, day) DO UPDATE SET rx_bytes=excluded.rx_bytes, tx_bytes=excluded.tx_bytes', r.mac, r.t, r.rx, r.tx); });
    return rows.length;
  }
  async function importSite(since, now = Date.now()) {
    const rows = parseSiteReport(await unifi.report('hourly.site', ['wan-rx_bytes', 'wan-tx_bytes', 'wlan_bytes', 'num_sta', 'lan-num_sta', 'wlan-num_sta', 'time'], since, now));
    db.transaction(() => { for (const r of rows) db.run('INSERT INTO site_hours(hour, wan_rx, wan_tx, wlan_bytes, clients, wired, wireless) VALUES(?,?,?,?,?,?,?) ON CONFLICT(hour) DO UPDATE SET wan_rx=excluded.wan_rx, wan_tx=excluded.wan_tx, wlan_bytes=excluded.wlan_bytes, clients=excluded.clients, wired=excluded.wired, wireless=excluded.wireless', r.t, r.wan_rx, r.wan_tx, r.wlan, r.clients, r.wired, r.wireless); });
    return rows.length;
  }

  /** Hourly: every 55 minutes (the last 6 hours, idempotent). Daily: once a day. First run reaches back as far as the console keeps. */
  async function tick(now = Date.now()) {
    if (!cfg().importHourly) return;
    const first = !db.kvGet('traffic.hourly', 0);
    if (now - db.kvGet('traffic.hourly', 0) > 55 * 60000) {
      try {
        const h = await importHourly(first ? now - 8 * DAY : now - 6 * HOUR, now);
        const s = await importSite(first ? now - 8 * DAY : now - 6 * HOUR, now);
        db.kvSet('traffic.hourly', now);
        if (first || h > 500) log(`traffic: imported ${h} client-hour rows and ${s} site hours`);
      } catch (e) { if (e.code !== 'NOKEY') log('traffic hourly: ' + e.message); }
    }
    if (db.kvGet('traffic.daily', '') !== dayKey(now) && (first || new Date(now).getHours() >= 1)) {
      try { const d = await importDaily(first ? now - 95 * DAY : now - 4 * DAY, now); db.kvSet('traffic.daily', dayKey(now)); if (first) log(`traffic: imported ${d} client-day rows`); }
      catch (e) { if (e.code !== 'NOKEY') log('traffic daily: ' + e.message); }
    }
  }

  // ---- reads ----------------------------------------------------------------------------------
  /** Top clients by bytes. days = 1 → today from hourly rows; otherwise the last N calendar days from daily rows. */
  function top({ days = 7, limit = 25 } = {}, now = Date.now()) {
    const n = Math.max(1, Number(days) || 7);
    const rows = n <= 1
      ? db.all('SELECT h.mac, SUM(h.tx_bytes) down, SUM(h.rx_bytes) up, c.name, c.hostname, c.vendor, c.is_wired FROM client_hours h LEFT JOIN clients c ON c.mac=h.mac WHERE h.hour >= ? GROUP BY h.mac ORDER BY down + up DESC LIMIT ?', dayStart(now), Math.min(Number(limit) || 25, 500))
      : db.all('SELECT d.mac, SUM(d.tx_bytes) down, SUM(d.rx_bytes) up, c.name, c.hostname, c.vendor, c.is_wired FROM client_days d LEFT JOIN clients c ON c.mac=d.mac WHERE d.day >= ? GROUP BY d.mac ORDER BY down + up DESC LIMIT ?', dayStart(now) - (n - 1) * DAY, Math.min(Number(limit) || 25, 500));
    const total = rows.reduce((a, r) => a + r.down + r.up, 0);
    return { days: n, total, rows: rows.map(r => ({ ...r, share: total ? Math.round((r.down + r.up) / total * 1000) / 10 : 0 })) };
  }
  /** Per-day site totals for the last N days: [{ day, key, down, up, wlan, clientsMax }] (local calendar days). */
  function site({ days = 30 } = {}, now = Date.now()) {
    const n = Math.max(1, Number(days) || 30);
    const from = dayStart(now) - (n - 1) * DAY;
    const byDay = new Map();
    for (const r of db.all('SELECT * FROM site_hours WHERE hour >= ? ORDER BY hour', from)) {
      const d = dayStart(r.hour); const e = byDay.get(d) || { day: d, key: dayKey(d), down: 0, up: 0, wlan: 0, clientsMax: null, hours: 0 };
      e.down += r.wan_rx || 0; e.up += r.wan_tx || 0; e.wlan += r.wlan_bytes || 0; e.hours++; if (r.clients != null) e.clientsMax = Math.max(e.clientsMax || 0, r.clients);
      byDay.set(d, e);
    }
    const out = []; for (let d = from; d <= dayStart(now); d += DAY) out.push(byDay.get(dayStart(d)) || { day: dayStart(d), key: dayKey(d), down: 0, up: 0, wlan: 0, clientsMax: null, hours: 0 });
    return out;
  }
  /** One client: daily totals for N days and the last 24 hours by hour. */
  function client(mac, days = 30, now = Date.now()) {
    const m = String(mac).toLowerCase();
    return {
      days: db.all('SELECT day, tx_bytes down, rx_bytes up FROM client_days WHERE mac=? AND day >= ? ORDER BY day', m, dayStart(now) - (Math.max(1, Number(days) || 30) - 1) * DAY),
      hours: db.all('SELECT hour, tx_bytes down, rx_bytes up FROM client_hours WHERE mac=? AND hour >= ? ORDER BY hour', m, now - DAY),
      total30: db.get('SELECT SUM(tx_bytes) down, SUM(rx_bytes) up FROM client_days WHERE mac=? AND day >= ?', m, dayStart(now) - 29 * DAY),
    };
  }
  /** For the dashboard and the status URL: today, yesterday, 7 days, this month, top 5 today. */
  function summary(now = Date.now()) {
    const t0 = dayStart(now), y0 = t0 - DAY;
    const sum = (a, b) => db.get('SELECT SUM(wan_rx) down, SUM(wan_tx) up FROM site_hours WHERE hour >= ? AND hour < ?', a, b) || {};
    const m = new Date(now); m.setDate(1); m.setHours(0, 0, 0, 0);
    const days30 = site({ days: 30 }, now);
    return { today: sum(t0, now + HOUR), yesterday: sum(y0, t0), week: sum(t0 - 6 * DAY, now + HOUR), month: sum(m.getTime(), now + HOUR), avgDay30: (() => { const d = days30.filter(x => x.hours > 0 && x.day < t0); return d.length ? { down: d.reduce((a, x) => a + x.down, 0) / d.length, up: d.reduce((a, x) => a + x.up, 0) / d.length } : null; })(), topToday: top({ days: 1, limit: 5 }, now).rows, days: days30, lastImport: db.kvGet('traffic.hourly', null) };
  }

  return { tick, importHourly, importDaily, importSite, top, site, client, summary };
}

module.exports = { createTraffic, parseUserReport, parseSiteReport };
