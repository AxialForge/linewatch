'use strict';
// The logging loop. Every unifi.pollSeconds: read health, clients and devices from the console,
// store one sample, and turn differences against the last poll into events (a client joined, left,
// changed address or was never seen before; a device went offline, restarted or was upgraded; the
// WAN went down or changed address). Every unifi.eventSeconds: copy new entries of the console's
// own system log. Once an hour: roll samples up by hour and apply the retention settings.
//
// Rows are never deleted except by retention (samples, syslog). Events, clients and speed tests
// are kept forever; the NAS gets a daily copy of everything.
const { parseHealth, parseClients, parseDevices, renderEvent } = require('./unifi');

const HOUR = 3600000;
// A locally administered MAC (second hex digit 2, 6, A or E) is a phone's private Wi-Fi address.
const isPrivateMac = (mac) => /^[0-9a-f][26ae]/i.test(mac || '');

/**
 * Pure: compare the stored client table with a fresh list. Returns the events and the rows to write.
 *   stored: Map mac → { online, ip, name, ... }   current: parseClients() output
 */
function diffClients(stored, current, now, { quietLeave = false } = {}) {
  const events = [], upserts = [], offline = [];
  const seen = new Set();
  for (const c of current) {
    seen.add(c.mac);
    const old = stored.get(c.mac);
    if (!old) {
      events.push({ ts: now, mac: c.mac, kind: 'new', detail: [c.name || c.hostname || c.vendor || 'unnamed', c.ip, isPrivateMac(c.mac) ? 'private MAC' : null].filter(Boolean).join(' · ') });
      events.push({ ts: now, mac: c.mac, kind: 'join', detail: c.uplink || null });
    } else {
      if (!old.online) events.push({ ts: now, mac: c.mac, kind: 'join', detail: c.uplink || null });
      if (old.ip && c.ip && old.ip !== c.ip) events.push({ ts: now, mac: c.mac, kind: 'ip', detail: `${old.ip} → ${c.ip}` });
    }
    upserts.push(c);
  }
  for (const [mac, old] of stored) {
    if (old.online && !seen.has(mac)) { offline.push(mac); events.push({ ts: now, mac, kind: 'leave', detail: quietLeave ? 'noticed after Linewatch was offline' : null }); }
  }
  return { events, upserts, offline };
}

/** Pure: device changes. stored: Map mac → row, current: parseDevices() output. */
function diffDevices(stored, current, now) {
  const events = [];
  for (const d of current) {
    const old = stored.get(d.mac);
    if (!old) { events.push({ ts: now, mac: d.mac, kind: 'new', detail: `${d.name} (${d.model || d.type})` }); continue; }
    const wasUp = old.state === 1, isUp = d.state === 1;
    if (wasUp && !isUp) events.push({ ts: now, mac: d.mac, kind: 'offline', detail: d.name });
    else if (!wasUp && isUp) events.push({ ts: now, mac: d.mac, kind: 'online', detail: d.name });
    if (old.version && d.version && old.version !== d.version) events.push({ ts: now, mac: d.mac, kind: 'upgraded', detail: `${old.version} → ${d.version}` });
    else if (isUp && old.uptime != null && d.uptime != null && d.uptime + 120 < old.uptime) events.push({ ts: now, mac: d.mac, kind: 'restarted', detail: d.name });
  }
  return events;
}

function createPoller({ db, unifi, settings, log, send, notify }) {
  const state = { ok: false, error: null, lastPoll: null, lastEvents: null, live: null, running: false, polls: 0 };
  let pollTimer = null, eventTimer = null, lastHourly = 0, lastWan = null;

  const storedClients = () => new Map(db.all('SELECT mac, online, ip, name FROM clients').map(r => [r.mac, r]));
  const storedDevices = () => new Map(db.all('SELECT mac, state, version, uptime, name FROM devices').map(r => [r.mac, r]));

  async function poll() {
    if (state.running) return;
    state.running = true;
    const now = Date.now();
    try {
      const [health, sta, dev] = await Promise.all([unifi.health(), unifi.clients(), unifi.devices()]);
      const h = parseHealth(health, dev);
      const clients = parseClients(sta), devices = parseDevices(dev);
      const prevPoll = db.kvGet('poll.last', null);
      const gap = prevPoll && now - prevPoll > 5 * 60000;

      state.newClients = []; state.devEvents = [];
      db.transaction(() => {
        db.run('INSERT OR REPLACE INTO samples(ts, wan_up, rx_bps, tx_bps, latency_ms, drops, availability, clients, wired, wireless, guests, gw_cpu, gw_mem, gw_temp, wan_ip, isp) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          now, h.wan_up, h.rx_bps, h.tx_bps, h.latency_ms, h.drops, h.availability, h.clients, h.wired, h.wireless, h.guests, h.gw_cpu, h.gw_mem, h.gw_temp, h.wan_ip, h.isp);

        // Clients. An empty list while many were online is a bad read, not everyone leaving at once.
        const stored = storedClients();
        const onlineBefore = [...stored.values()].filter(r => r.online).length;
        if (!(clients.length === 0 && onlineBefore >= 3)) {
          const d = diffClients(stored, clients, now, { quietLeave: gap });
          // The very first poll finds every client "new". They were already there: record them as known
          // with a plain join, so the dashboard does not open with "50 new devices today".
          if (!prevPoll) d.events = d.events.filter(e => e.kind !== 'new').map(e => ({ ...e, detail: 'online when Linewatch started' }));
          for (const c of d.upserts) {
            db.run(`INSERT INTO clients(mac, name, hostname, vendor, ip, network, is_wired, uplink, first_seen, last_seen, online) VALUES(?,?,?,?,?,?,?,?,?,?,1)
              ON CONFLICT(mac) DO UPDATE SET name=COALESCE(excluded.name, clients.name), hostname=COALESCE(excluded.hostname, clients.hostname), vendor=COALESCE(excluded.vendor, clients.vendor), ip=COALESCE(excluded.ip, clients.ip), network=COALESCE(excluded.network, clients.network), is_wired=excluded.is_wired, uplink=excluded.uplink, last_seen=excluded.last_seen, online=1`,
            c.mac, c.name, c.hostname, c.vendor, c.ip, c.network, c.is_wired, c.uplink, now, now);
          }
          if (!prevPoll) db.run('UPDATE clients SET known=1');
          for (const mac of d.offline) db.run('UPDATE clients SET online=0 WHERE mac=?', mac);
          for (const e of d.events) db.run('INSERT INTO client_events(ts, mac, kind, detail) VALUES(?,?,?,?)', e.ts, e.mac, e.kind, e.detail);
          // The very first poll finds every client "new"; log it, but do not send fifty notifications.
          state.newClients = prevPoll ? d.events.filter(e => e.kind === 'new') : [];
        }

        // Devices
        const devEvents = diffDevices(storedDevices(), devices, now);
        for (const d of devices) {
          db.run(`INSERT INTO devices(mac, name, model, type, version, ip, state, uptime, clients, cpu, mem, temp, first_seen, last_seen) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(mac) DO UPDATE SET name=excluded.name, model=excluded.model, type=excluded.type, version=excluded.version, ip=excluded.ip, state=excluded.state, uptime=excluded.uptime, clients=excluded.clients, cpu=excluded.cpu, mem=excluded.mem, temp=excluded.temp, last_seen=excluded.last_seen`,
          d.mac, d.name, d.model, d.type, d.version, d.ip, d.state, d.uptime, d.clients, d.cpu, d.mem, d.temp, now, now);
        }
        for (const e of devEvents) db.run('INSERT INTO device_events(ts, mac, kind, detail) VALUES(?,?,?,?)', e.ts, e.mac, e.kind, e.detail);
        state.devEvents = devEvents;

        // WAN transitions
        const prev = lastWan || db.get('SELECT wan_up, wan_ip, isp FROM samples WHERE ts < ? ORDER BY ts DESC LIMIT 1', now) || null;
        state.wanChange = null;
        if (prev && prev.wan_up != null && h.wan_up != null && prev.wan_up !== h.wan_up) {
          const kind = h.wan_up ? 'up' : 'down';
          let detail = null;
          if (kind === 'up') { const d = db.get("SELECT ts FROM wan_events WHERE kind='down' ORDER BY ts DESC LIMIT 1"); if (d) detail = `down for ${Math.round((now - d.ts) / 60000)} min`; }
          db.run('INSERT INTO wan_events(ts, kind, detail) VALUES(?,?,?)', now, kind, detail);
          state.wanChange = { kind, detail };
        }
        if (prev && prev.wan_ip && h.wan_ip && prev.wan_ip !== h.wan_ip) db.run("INSERT INTO wan_events(ts, kind, detail) VALUES(?, 'ip', ?)", now, `${prev.wan_ip} → ${h.wan_ip}`);
        if (prev && prev.isp && h.isp && prev.isp !== h.isp) db.run("INSERT INTO wan_events(ts, kind, detail) VALUES(?, 'isp', ?)", now, `${prev.isp} → ${h.isp}`);
        lastWan = { wan_up: h.wan_up, wan_ip: h.wan_ip, isp: h.isp };
        db.kvSet('poll.last', now);
      });

      state.live = { ts: now, health: h, clients, devices };
      state.ok = true; state.error = null; state.lastPoll = now; state.polls++;
      send('poll:tick', { ts: now, wan_up: h.wan_up, rx_bps: h.rx_bps, tx_bps: h.tx_bps, latency_ms: h.latency_ms, clients: h.clients });
      afterPoll(now);
    } catch (e) {
      const changed = state.error !== e.message;
      state.ok = false; state.error = e.message;
      if (changed) { log(`poll: ${e.message}`); send('poll:error', { error: e.message }); }
    } finally { state.running = false; }
  }

  function afterPoll(now) {
    for (const e of state.newClients || []) {
      const c = db.get('SELECT name, hostname, vendor, ip FROM clients WHERE mac=?', e.mac) || {};
      notify('newDevice', `New device on the network: ${c.name || c.hostname || c.vendor || e.mac}`, `${c.name || c.hostname || 'Unnamed device'}\nMAC ${e.mac}${isPrivateMac(e.mac) ? ' (private Wi-Fi address; phones make a new one per network)' : ''}\nVendor ${c.vendor || 'unknown'}\nAddress ${c.ip || 'unknown'}`, { mac: e.mac });
    }
    if (state.wanChange) notify('wanDown', state.wanChange.kind === 'down' ? 'Internet connection is down' : 'Internet connection is back', state.wanChange.kind === 'down' ? 'The UDM Pro reports the WAN as down.' : `The WAN is up again${state.wanChange.detail ? ' (' + state.wanChange.detail + ')' : ''}.`, { wan: state.wanChange.kind });
    for (const e of (state.devEvents || []).filter(x => x.kind === 'offline')) notify('wanDown', `Network device offline: ${e.detail}`, `${e.detail} (${e.mac}) stopped answering the console.`, { mac: e.mac });
    if (now - lastHourly > HOUR / 4) { lastHourly = now; rollup(now); }
  }

  /** Hourly rollups for the current and previous hour, then retention. */
  function rollup(now) {
    try {
      const h0 = Math.floor(now / HOUR) * HOUR;
      for (const hour of [h0 - HOUR, h0]) {
        db.run(`INSERT OR REPLACE INTO hourly(hour, n, rx_avg, rx_max, tx_avg, tx_max, lat_avg, lat_max, clients_avg, clients_max, down_samples)
          SELECT ?, COUNT(*), AVG(rx_bps), MAX(rx_bps), AVG(tx_bps), MAX(tx_bps), AVG(latency_ms), MAX(latency_ms), AVG(clients), MAX(clients), SUM(CASE WHEN wan_up=0 THEN 1 ELSE 0 END)
          FROM samples WHERE ts >= ? AND ts < ? HAVING COUNT(*) > 0`, hour, hour, hour + HOUR);
      }
      const r = settings.get().retention;
      const cut = (days) => now - Math.max(1, Number(days) || 30) * 86400000;
      const a = db.run('DELETE FROM samples WHERE ts < ?', cut(r.samplesDays)).changes;
      const b = db.run('DELETE FROM syslog WHERE ts < ?', cut(r.syslogDays)).changes;
      if (a || b) log(`retention: removed ${a} samples, ${b} syslog lines`);
    } catch (e) { log('rollup: ' + e.message); }
  }

  /** Copy new system-log entries. First run reaches back 24 h. */
  async function pollEvents() {
    const now = Date.now();
    const since = db.kvGet('events.last', now - 86400000);
    try {
      let page = 0, added = 0, newest = since;
      const threats = [];
      for (;;) {
        const r = await unifi.systemLog(since - 60000, now, page, 200);
        const rows = (r && r.data) || [];
        for (const raw of rows) {
          const e = renderEvent(raw);
          const res = db.run('INSERT OR IGNORE INTO events(id, ts, category, subcategory, key, severity, title, message, client_mac, device_mac, raw) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
            e.id, e.ts, e.category, e.subcategory, e.key, e.severity, e.title, e.message, e.client_mac, e.device_mac, JSON.stringify(raw));
          if (res.changes) { added++; if (e.category === 'SECURITY') threats.push(e); }
          if (e.ts > newest) newest = e.ts;
        }
        page++;
        if (!rows.length || page >= (r.total_page_count || 1) || page >= 25) break;
      }
      db.kvSet('events.last', Math.max(newest, since));
      state.lastEvents = now;
      if (added) send('events:new', { added });
      for (const t of threats) notify('threat', t.title, t.message, { key: t.key });
    } catch (e) { if (e.code !== 'NOKEY') log(`events: ${e.message}`); }
  }

  function start() {
    stop();
    const u = settings.get().unifi;
    poll(); pollEvents();
    pollTimer = setInterval(poll, Math.max(10, Number(u.pollSeconds) || 30) * 1000);
    eventTimer = setInterval(pollEvents, Math.max(30, Number(u.eventSeconds) || 60) * 1000);
  }
  function stop() { clearInterval(pollTimer); clearInterval(eventTimer); pollTimer = eventTimer = null; }

  return { state, poll, pollEvents, start, stop, rollup };
}

module.exports = { createPoller, diffClients, diffDevices, isPrivateMac };
