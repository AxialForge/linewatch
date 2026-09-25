'use strict';
// Configuration tracking: every config.everyMinutes, read the console's configuration objects
// (networks, Wi-Fi networks, firewall policies, port forwards, routes, traffic rules, static DNS
// records, per-client settings such as fixed addresses, site settings, device settings, the console
// itself), normalise each one (secrets and volatile counters removed), and compare it with the copy
// in `config_objects`. Every difference becomes a `config_changes` row with the field-by-field diff
// and a `change_log` entry with a one-line summary. The first run only records the baseline.
//
// Everything here is read-only against UniFi.
const crypto = require('crypto');

const VOLATILE = /^(x_|_id$|site_id$|attr_|hits$|last_hit$|last_alert_id$|utm_token$|.*password|.*passphrase|.*secret|.*token$|.*psk|private_preshared_keys$)/i;
const WATCH_USER = ['mac', 'name', 'use_fixedip', 'fixed_ip', 'network_id', 'local_dns_record', 'local_dns_record_enabled', 'blocked', 'usergroup_id', 'virtual_network_override_enabled', 'virtual_network_override_id', 'fixed_ap_enabled', 'fixed_ap_mac', 'noted'];
const WATCH_DEVICE = ['name', 'ip', 'port_overrides', 'radio_table', 'led_override', 'led_override_color', 'mgmt_network_id', 'config_network', 'ethernet_overrides', 'outdoor_mode_override', 'snmp_contact', 'snmp_location', 'jumboframe_enabled', 'stp_version', 'stp_priority', 'flowctrl_enabled', 'dot1x_portctrl_enabled', 'disabled', 'locked', 'lcm_brightness', 'lcm_idle_timeout', 'lcm_night_mode_enabled', 'wlangroup_id_na', 'wlangroup_id_ng', 'wlangroup_id_6e', 'atf_enabled', 'bandsteering_mode', 'model', 'type'];
const WATCH_CONSOLE = ['version', 'udm_version', 'console_display_version', 'update_available', 'update_downloaded', 'timezone', 'hostname', 'unsupported_device_count', 'data_retention_time_in_hours_for_hourly_scale', 'data_retention_time_in_hours_for_daily_scale'];

// key → { label, sensitive (MEDIUM severity), fetch(unifi) → array, id(o), name(o), pick?: [keys], volatile?: [keys] }
const COLLECTIONS = {
  network:       { label: 'Network', sensitive: true, fetch: u => u.classicList('rest/networkconf'), name: o => o.name },
  wlan:          { label: 'Wi-Fi network', sensitive: true, fetch: u => u.classicList('rest/wlanconf'), name: o => o.name },
  zone:          { label: 'Firewall zone', sensitive: true, fetch: u => u.v2List('firewall/zone'), name: o => o.name },
  // Zone-based firewall (Network 9+): the predefined matrix has one "Allow All Traffic" per zone pair, so the zone names go into the display name.
  firewall:      { label: 'Firewall policy', sensitive: true, fetch: u => u.v2List('firewall-policies'), name: (o, names) => { const z = (s) => (s && s.zone_id && names ? names.get(String(s.zone_id)) : null) || null; const a = z(o.source), b = z(o.destination); return a || b ? `${o.name} (${a || '?'} → ${b || '?'})` : o.name; } },
  firewallrule:  { label: 'Firewall rule', sensitive: true, fetch: u => u.classicList('rest/firewallrule'), name: o => o.name },
  firewallgroup: { label: 'Firewall group', sensitive: true, fetch: u => u.classicList('rest/firewallgroup'), name: o => o.name },
  portforward:   { label: 'Port forward', sensitive: true, fetch: u => u.classicList('rest/portforward'), name: o => o.name },
  route:         { label: 'Static route', sensitive: true, fetch: u => u.classicList('rest/routing'), name: o => o.name || o['static-route_network'] },
  trafficrule:   { label: 'Traffic rule', sensitive: true, fetch: u => u.v2List('trafficrules'), name: o => o.description || o.name },
  trafficroute:  { label: 'Traffic route', sensitive: false, fetch: u => u.v2List('trafficroutes'), name: o => o.description || o.name },
  acl:           { label: 'ACL rule', sensitive: true, fetch: u => u.v2List('acl-rules'), name: o => o.name },
  staticdns:     { label: 'DNS record', sensitive: true, fetch: u => u.v2List('static-dns'), name: o => `${o.key} → ${o.value}` },
  fixedip:       { label: 'Client setting', sensitive: true, fetch: async u => (await u.classicList('rest/user')).filter(o => o.use_fixedip || o.local_dns_record_enabled || o.blocked || o.usergroup_id || o.virtual_network_override_enabled || o.fixed_ap_enabled), id: o => String(o.mac || '').toLowerCase(), name: o => o.name || o.hostname || o.mac, pick: WATCH_USER },
  portprofile:   { label: 'Port profile', sensitive: false, fetch: u => u.classicList('rest/portconf'), name: o => o.name },
  dhcpoption:    { label: 'DHCP option', sensitive: false, fetch: u => u.classicList('rest/dhcpoption'), name: o => o.name },
  ddns:          { label: 'Dynamic DNS', sensitive: false, fetch: u => u.classicList('rest/dynamicdns'), name: o => o.host_name || o.service },
  setting:       { label: 'Setting', sensitive: true, fetch: u => u.classicList('rest/setting'), id: o => o.key, name: o => o.key },
  device:        { label: 'Device', sensitive: false, fetch: u => u.devices(), id: o => String(o.mac || '').toLowerCase(), name: o => o.name || o.model, pick: WATCH_DEVICE },
  console:       { label: 'Console', sensitive: false, fetch: async u => [{ ...(await u.sysinfo()), key: 'console' }], id: () => 'console', name: o => o.hostname || 'console', pick: WATCH_CONSOLE },
};

/** Deterministic JSON: object keys sorted at every level. */
function stable(v) {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}

/** Copy of `o` with secrets, ids and volatile fields removed (and only `pick` keys when given). */
function normalize(o, col = {}) {
  const out = {};
  const keys = col.pick ? col.pick.filter(k => k in o) : Object.keys(o);
  const extra = new Set(col.volatile || []);
  for (const k of keys) { if (VOLATILE.test(k) || extra.has(k)) continue; out[k] = o[k]; }
  return out;
}
const hashOf = (o) => crypto.createHash('sha1').update(stable(o)).digest('hex');

/** Field-by-field difference: [{ key, from, to }]. Nested values are compared whole. */
function diffObjects(a, b) {
  const out = [];
  for (const k of [...new Set([...Object.keys(a || {}), ...Object.keys(b || {})])].sort()) {
    const x = a ? a[k] : undefined, y = b ? b[k] : undefined;
    if (stable(x) !== stable(y)) out.push({ key: k, from: x === undefined ? null : x, to: y === undefined ? null : y });
  }
  return out;
}

/** A short, readable form of a value for summaries. `names` maps UniFi ids to names. */
function short(v, names) {
  if (v == null) return '—';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') { const n = names && names.get(v); const s = n ? `${n}` : v; return s.length > 60 ? s.slice(0, 57) + '…' : s; }
  if (Array.isArray(v)) return v.length <= 4 && v.every(x => typeof x !== 'object') ? `[${v.map(x => short(x, names)).join(', ')}]` : `[${v.length} item${v.length === 1 ? '' : 's'}]`;
  return '{…}';
}
function summarize(col, name, kind, diff, names) {
  const head = `${col.label} "${name || '?'}"`;
  if (kind === 'added') return `${head} added`;
  if (kind === 'removed') return `${head} removed`;
  const parts = diff.slice(0, 3).map(d => `${d.key}: ${short(d.from, names)} → ${short(d.to, names)}`);
  return `${head} changed: ${parts.join('; ')}${diff.length > 3 ? ` and ${diff.length - 3} more` : ''}`;
}

function createConfigTracker({ db, unifi, settings, log, send, notify }) {
  const cfg = () => settings.get().config || {};
  let timer = null, running = false, lastRun = null;
  const failed = new Map(); // collection → last error message (logged once)
  const names = new Map();  // UniFi _id → display name, for readable summaries
  let lastUptime = null;

  async function snapshot(now = Date.now()) {
    if (running) return null;
    running = true;
    const changes = [];
    let collectionsOk = 0;
    try {
      for (const [key, col] of Object.entries(COLLECTIONS)) {
        let list;
        try { list = await col.fetch(unifi); failed.delete(key); }
        catch (e) {
          if (e.code === 'NOKEY') { running = false; return null; }
          if (failed.get(key) !== e.message) { failed.set(key, e.message); if (!(e.code === 'HTTP' && e.status === 404)) log(`config ${key}: ${e.message}`); }
          continue; // never treat a failed read as "everything was deleted"
        }
        collectionsOk++;
        const idOf = col.id || (o => String(o._id));
        const cur = new Map();
        for (const o of list || []) { if (!o || idOf(o) == null || idOf(o) === 'undefined') continue; const n = normalize(o, col); const nm = col.name(o, names) || idOf(o); cur.set(idOf(o), { name: String(nm), json: n, hash: hashOf(n) }); if (o._id && nm) names.set(String(o._id), String(nm)); }
        if (key === 'console') { const up = Number((list[0] || {}).uptime); if (lastUptime != null && up && up + 120 < lastUptime) changes.push({ ts: now, collection: 'console', object_id: 'console', name: cur.get('console') && cur.get('console').name, kind: 'restart', summary: `Console restarted (uptime ${Math.round(up / 60)} min)`, diff: [] }); if (up) lastUptime = up; }
        const baseline = !db.kvGet('config.baseline.' + key, false);
        const stored = new Map(db.all('SELECT id, name, hash, json FROM config_objects WHERE collection=? AND removed_at IS NULL', key).map(r => [r.id, r]));
        db.transaction(() => {
          for (const [id, c] of cur) {
            const old = stored.get(id);
            if (!old) {
              const wasRemoved = db.get('SELECT 1 FROM config_objects WHERE collection=? AND id=? AND removed_at IS NOT NULL', key, id);
              db.run('INSERT INTO config_objects(collection, id, name, hash, json, first_seen, last_seen, removed_at) VALUES(?,?,?,?,?,?,?,NULL) ON CONFLICT(collection, id) DO UPDATE SET name=excluded.name, hash=excluded.hash, json=excluded.json, last_seen=excluded.last_seen, removed_at=NULL', key, id, c.name, c.hash, JSON.stringify(c.json), now, now);
              if (!baseline) changes.push({ ts: now, collection: key, object_id: id, name: c.name, kind: 'added', summary: summarize(col, c.name, 'added', [], names) + (wasRemoved ? ' (again)' : ''), diff: diffObjects({}, c.json) });
            } else if (old.hash !== c.hash) {
              let prev = {}; try { prev = JSON.parse(old.json || '{}'); } catch { /* ignore */ }
              const diff = diffObjects(prev, c.json);
              db.run('UPDATE config_objects SET name=?, hash=?, json=?, last_seen=? WHERE collection=? AND id=?', c.name, c.hash, JSON.stringify(c.json), now, key, id);
              if (diff.length) changes.push({ ts: now, collection: key, object_id: id, name: c.name, kind: 'changed', summary: summarize(col, c.name, 'changed', diff, names), diff });
            } else db.run('UPDATE config_objects SET last_seen=?, name=? WHERE collection=? AND id=?', now, c.name, key, id);
          }
          for (const [id, old] of stored) if (!cur.has(id)) {
            db.run('UPDATE config_objects SET removed_at=? WHERE collection=? AND id=?', now, key, id);
            let prev = {}; try { prev = JSON.parse(old.json || '{}'); } catch { /* ignore */ }
            changes.push({ ts: now, collection: key, object_id: id, name: old.name, kind: 'removed', summary: summarize(col, old.name, 'removed', [], names), diff: diffObjects(prev, {}) });
          }
          if (baseline) db.kvSet('config.baseline.' + key, now);
        });
      }
      if (changes.length) {
        db.transaction(() => {
          for (const c of changes) {
            db.run('INSERT INTO config_changes(ts, collection, object_id, name, kind, summary, diff) VALUES(?,?,?,?,?,?,?)', c.ts, c.collection, c.object_id, c.name, c.kind, c.summary, JSON.stringify(c.diff));
            const col = COLLECTIONS[c.collection] || {};
            db.logChange({ ts: c.ts, source: c.collection === 'console' ? 'console' : 'config', kind: c.kind, severity: c.kind === 'restart' ? 'MEDIUM' : (col.sensitive ? 'MEDIUM' : 'LOW'), title: c.summary, message: c.diff.length ? c.diff.map(d => `${d.key}: ${short(d.from, names)} → ${short(d.to, names)}`).join('\n') : null, ref: `${c.collection}/${c.object_id}`, detail: { collection: c.collection, id: c.object_id, name: c.name, fields: c.diff.map(d => d.key) } });
          }
        });
        log(`config: ${changes.length} change(s): ${changes.slice(0, 3).map(c => c.summary).join(' | ')}${changes.length > 3 ? ' …' : ''}`);
        send('changes:new', { added: changes.length, source: 'config' });
        notify('configChange', `${changes.length} configuration change${changes.length === 1 ? '' : 's'} on the UDM Pro`, changes.slice(0, 12).map(c => '• ' + c.summary).join('\n') + (changes.length > 12 ? `\n… and ${changes.length - 12} more` : ''), { count: changes.length });
      }
      lastRun = now;
      db.kvSet('config.last', now);
      db.jobDone('config:snapshot', true, null, { collections: collectionsOk, changes: changes.length });
      return { ts: now, collections: collectionsOk, changes: changes.length };
    } catch (e) { log('config: ' + e.message); db.jobDone('config:snapshot', false, e.message); return null; }
    finally { running = false; }
  }

  // ---- reads ----------------------------------------------------------------------------------
  const parseRow = (r) => ({ ...r, json: (() => { try { return JSON.parse(r.json || '{}'); } catch { return {}; } })() });
  function objects(collection) {
    if (!COLLECTIONS[collection]) throw new Error('No such collection');
    const last = new Map(db.all('SELECT object_id, MAX(ts) ts FROM config_changes WHERE collection=? GROUP BY object_id', collection).map(r => [r.object_id, r.ts]));
    return db.all('SELECT * FROM config_objects WHERE collection=? ORDER BY removed_at IS NOT NULL, name', collection).map(r => ({ ...parseRow(r), lastChange: last.get(r.id) || null }));
  }
  function object(collection, id) {
    const r = db.get('SELECT * FROM config_objects WHERE collection=? AND id=?', collection, id);
    if (!r) return null;
    return { ...parseRow(r), label: (COLLECTIONS[collection] || {}).label, changes: db.all('SELECT * FROM config_changes WHERE collection=? AND object_id=? ORDER BY ts DESC LIMIT 200', collection, id).map(c => ({ ...c, diff: JSON.parse(c.diff || '[]') })) };
  }
  function changes({ from, to, collection, limit } = {}) {
    const a = Number(from) || 0, b = Number(to) || Date.now() + 60000;
    const rows = collection
      ? db.all('SELECT * FROM config_changes WHERE ts >= ? AND ts < ? AND collection=? ORDER BY ts DESC LIMIT ?', a, b, collection, Math.min(Number(limit) || 500, 5000))
      : db.all('SELECT * FROM config_changes WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT ?', a, b, Math.min(Number(limit) || 500, 5000));
    return rows.map(c => ({ ...c, label: (COLLECTIONS[c.collection] || {}).label || c.collection, diff: JSON.parse(c.diff || '[]') }));
  }
  function status(now = Date.now()) {
    const day = now - 86400000;
    const counts = new Map(db.all('SELECT collection, COUNT(*) n FROM config_objects WHERE removed_at IS NULL GROUP BY collection').map(r => [r.collection, r.n]));
    const recent = new Map(db.all('SELECT collection, COUNT(*) n FROM config_changes WHERE ts >= ? GROUP BY collection', day).map(r => [r.collection, r.n]));
    const total = new Map(db.all('SELECT collection, COUNT(*) n FROM config_changes GROUP BY collection').map(r => [r.collection, r.n]));
    return {
      enabled: !!cfg().enabled, everyMinutes: cfg().everyMinutes, last: lastRun || db.kvGet('config.last', null), running,
      job: db.get("SELECT * FROM jobs WHERE name='config:snapshot'") || null,
      collections: Object.entries(COLLECTIONS).map(([k, c]) => ({ key: k, label: c.label, sensitive: !!c.sensitive, objects: counts.get(k) || 0, changes24h: recent.get(k) || 0, changes: total.get(k) || 0, error: failed.get(k) || null })),
      changes24h: db.get('SELECT COUNT(*) n FROM config_changes WHERE ts >= ?', day).n,
    };
  }
  /** Static DNS records as the console has them (for the DNS checks). */
  const staticRecords = () => db.all("SELECT json FROM config_objects WHERE collection='staticdns' AND removed_at IS NULL").map(r => { try { return JSON.parse(r.json); } catch { return null; } }).filter(Boolean);
  /** Networks with their DHCP pools, for the Addresses page. */
  const networks = () => db.all("SELECT id, name, json FROM config_objects WHERE collection='network' AND removed_at IS NULL").map(r => { let j = {}; try { j = JSON.parse(r.json); } catch { /* ignore */ } return { id: r.id, name: r.name, purpose: j.purpose, enabled: j.enabled !== false, vlan: j.vlan_enabled ? j.vlan : null, subnet: j.ip_subnet || null, dhcp: !!j.dhcpd_enabled, start: j.dhcpd_start || null, stop: j.dhcpd_stop || null, leaseSeconds: j.dhcpd_leasetime || null, domain: j.domain_name || null, dns: [j.dhcpd_dns_1, j.dhcpd_dns_2, j.dhcpd_dns_3, j.dhcpd_dns_4].filter(Boolean), dnsFromGateway: !j.dhcpd_dns_enabled, wanDns: j.purpose === 'wan' ? { preference: j.wan_dns_preference || 'auto', servers: [j.wan_dns1, j.wan_dns2].filter(Boolean) } : null }; });
  /** What the console does with DNS: DoH, filtering, verification, the WAN's servers. */
  function dnsInfo() {
    const setting = (k) => { const r = db.get("SELECT json FROM config_objects WHERE collection='setting' AND id=?", k); try { return r ? JSON.parse(r.json) : null; } catch { return null; } };
    const doh = setting('doh') || {}, ips = setting('ips') || {}, usg = setting('usg') || {};
    return { doh: { state: doh.state || 'off', servers: doh.server_names || [], custom: doh.custom_servers || [] }, adBlocking: !!ips.ad_blocking_enabled, dnsFiltering: ips.dns_filtering || null, dnsFilters: (ips.dns_filters || []).length, verification: usg.dns_verification || null, networks: networks(), records: staticRecords() };
  }

  function start() { stop(); const c = cfg(); if (!c.enabled) return; setTimeout(() => snapshot().catch(() => {}), 30000); timer = setInterval(() => snapshot().catch(() => {}), Math.max(1, Number(c.everyMinutes) || 5) * 60000); }
  function stop() { clearInterval(timer); timer = null; }

  return { snapshot, objects, object, changes, status, staticRecords, networks, dnsInfo, start, stop, COLLECTIONS };
}

module.exports = { createConfigTracker, normalize, diffObjects, stable, hashOf, summarize, short, COLLECTIONS };
