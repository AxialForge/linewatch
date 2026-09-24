'use strict';
// Pure parsers and state machines: UniFi replies, client / device diffing, speed-test output, syslog,
// quiet hours, CSV, and one full poll cycle against a fake console on a throwaway database.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseHealth, parseClients, parseDevices, renderEvent, parseSpeedHistory } = require('../src/main/unifi');
const { diffClients, diffDevices, isPrivateMac, createPoller } = require('../src/main/poller');
const { parseLibrespeed, parseIperf, inQuiet } = require('../src/main/speedtest');
const { parseSyslog } = require('../src/main/syslog');
const { csv, nasCheck, nextDay, dayStart } = require('../src/main/nas');
const { Db } = require('../src/main/db');
const { Settings } = require('../src/main/settings');

// ---- fixtures: shaped like Network 10.6 on a UDM Pro, with made-up addresses ----
const HEALTH = [
  { subsystem: 'wlan', num_user: 30, num_guest: 1, status: 'ok' },
  { subsystem: 'wan', status: 'ok', wan_ip: '203.0.113.7', isp_name: 'Example ISP', 'rx_bytes-r': 5000, 'tx_bytes-r': 1650, 'gw_system-stats': { cpu: '13.4', mem: '69.6', uptime: '585309' }, gw_name: 'UDM Pro', gw_version: '5.1.33', uptime_stats: { WAN: { availability: 100, alerting_monitors: [{ target: 'ping.ui.com', type: 'icmp', latency_average: 13, availability: 100 }] } } },
  { subsystem: 'www', status: 'ok', latency: 13, drops: 1, 'rx_bytes-r': 5000, 'tx_bytes-r': 1650 },
  { subsystem: 'lan', num_user: 14, num_guest: 0, status: 'ok' },
];
const DEVICES = [
  { mac: '00:1B:21:00:00:01', type: 'udm', model: 'UDMPRO', name: 'UDM Pro', version: '5.1.33', state: 1, uptime: 585000, num_sta: 48, 'system-stats': { cpu: '11.8', mem: '69.9' }, temperatures: [{ name: 'CPU', type: 'cpu', value: 46.75 }], wan1: { name: 'eth8', speed: 1000, max_speed: 10000, full_duplex: true } },
  { mac: '00:1b:21:00:00:02', type: 'usw', model: 'USL8A', name: 'Office switch', version: '7.5.15', state: 1, uptime: 1000, num_sta: 3, 'system-stats': { cpu: '6', mem: '40' } },
];
const STA = [
  { mac: '00:1B:21:11:11:11', hostname: 'desktop', name: 'Desktop PC', oui: 'Intel', ip: '192.0.2.10', is_wired: true, last_uplink_name: 'Office switch', 'rx_bytes-r': 100, 'tx_bytes-r': 2000, wired_rate_mbps: 1000 },
  { mac: 'da:00:00:22:22:22', hostname: 'phone', oui: '', ip: '192.0.2.20', is_wired: false, essid: 'Home', last_uplink_name: 'Hall AP', signal: -55, rx_rate: 866000 },
];

// ---- parseHealth ----
const h = parseHealth(HEALTH, DEVICES);
assert.strictEqual(h.wan_up, 1);
assert.strictEqual(h.rx_bps, 40000, 'bytes/s become bits/s');
assert.strictEqual(h.tx_bps, 13200);
assert.strictEqual(h.latency_ms, 13);
assert.strictEqual(h.clients, 44); assert.strictEqual(h.wired, 14); assert.strictEqual(h.wireless, 30); assert.strictEqual(h.guests, 1);
assert.strictEqual(h.gw_cpu, 13.4); assert.strictEqual(h.gw_temp, 46.75);
assert.deepStrictEqual(h.wan_speed, { port: 'eth8', linkMbps: 1000, maxMbps: 10000, fullDuplex: true });
assert.strictEqual(h.monitors[0].latency, 13);
assert.strictEqual(parseHealth([{ subsystem: 'wan', status: 'error' }, { subsystem: 'www', status: 'error' }]).wan_up, 0);
assert.strictEqual(parseHealth([]).wan_up, null, 'no subsystems → unknown, not down');

// ---- parseClients / parseDevices ----
const cl = parseClients(STA);
assert.strictEqual(cl[0].mac, '00:1b:21:11:11:11');
assert.strictEqual(cl[0].uplink, 'Office switch');
assert.strictEqual(cl[1].uplink, 'Home via Hall AP');
assert.strictEqual(cl[1].rate_mbps, 866);
assert.strictEqual(cl[1].name, 'phone', 'hostname when no alias');
const dv = parseDevices(DEVICES);
assert.strictEqual(dv[0].mac, '00:1b:21:00:00:01'); assert.strictEqual(dv[0].temp, 46.75); assert.strictEqual(dv[1].temp, null);

// ---- renderEvent ----
const ev = renderEvent({ id: 'x1', timestamp: 1790216156511, category: 'CLIENT_DEVICES', key: 'CLIENT_DISCONNECTED_WIRELESS_2', severity: 'LOW', title_raw: 'WiFi Client Disconnected', message_raw: '{CLIENT} disconnected from {WLAN}. Missing: {NOPE}', parameters: { CLIENT: { id: 'DA:00:00:22:22:22', name: 'phone' }, WLAN: { name: 'Home' } } });
assert.strictEqual(ev.message, 'phone disconnected from Home. Missing: {NOPE}');
assert.strictEqual(ev.client_mac, 'da:00:00:22:22:22');
assert.strictEqual(ev.title, 'WiFi Client Disconnected');

// ---- parseSpeedHistory: the 0/0/0 companion row is kept but marked failed ----
const sh = parseSpeedHistory([{ rundate: 1790158244, xput_download: 923, xput_upload: 979, latency: 14 }, { rundate: 1790158300, xput_download: 0, xput_upload: 0, latency: 0 }]);
assert.deepStrictEqual([sh[0].ok, sh[0].down_mbps, sh[0].ts, sh[0].ext_id], [1, 923, 1790158244000, 'gw-1790158244']);
assert.deepStrictEqual([sh[1].ok, sh[1].down_mbps], [0, null]);

// ---- diffClients ----
const now = 1_000_000;
let d = diffClients(new Map(), cl, now);
assert.deepStrictEqual(d.events.map(e => e.kind), ['new', 'join', 'new', 'join']);
assert.ok(/private MAC/.test(d.events[2].detail), 'phone private MAC flagged');
const stored = new Map([['00:1b:21:11:11:11', { online: 1, ip: '192.0.2.10' }], ['da:00:00:22:22:22', { online: 0, ip: '192.0.2.21' }], ['00:1b:21:99:99:99', { online: 1, ip: '192.0.2.99' }]]);
d = diffClients(stored, cl, now);
assert.deepStrictEqual(d.events.map(e => `${e.kind}:${e.mac.slice(-2)}`).sort(), ['ip:22', 'join:22', 'leave:99'].sort());
assert.deepStrictEqual(d.offline, ['00:1b:21:99:99:99']);
assert.ok(isPrivateMac('da:00:00:00:00:00') && isPrivateMac('02:00:00:00:00:00') && !isPrivateMac('00:1b:21:00:00:00'));

// ---- diffDevices ----
const dd = diffDevices(new Map([['00:1b:21:00:00:02', { state: 1, version: '7.5.14', uptime: 90000 }], ['00:1b:21:00:00:01', { state: 0, version: '5.1.33', uptime: 10 }]]), dv, now);
assert.deepStrictEqual(dd.map(e => e.kind).sort(), ['online', 'upgraded']);
assert.deepStrictEqual(diffDevices(new Map([['00:1b:21:00:00:02', { state: 1, version: '7.5.15', uptime: 90000 }]]), [dv[1]], now).map(e => e.kind), ['restarted']);

// ---- speed-test tools ----
assert.deepStrictEqual(parseLibrespeed('[{"timestamp":"2026-09-23T10:00:00Z","server":{"name":"Example","url":"x"},"ping":12.34,"jitter":1.26,"upload":912.44,"download":935.15}]'), { down_mbps: 935.2, up_mbps: 912.4, ping_ms: 12.3, jitter_ms: 1.3, server: 'Example' });
assert.throws(() => parseLibrespeed('[]'), /no result/);
assert.deepStrictEqual(parseIperf(JSON.stringify({ end: { sum_received: { bits_per_second: 941234567 }, sum_sent: { retransmits: 3 } } })), { mbps: 941.2, retransmits: 3 });
assert.throws(() => parseIperf('{"error":"unable to connect to server: Connection refused"}'), /unable to connect/);

// ---- quiet hours ----
const at = (hh, mm) => { const x = new Date(2026, 8, 23, hh, mm); return x.getTime(); };
assert.ok(inQuiet(at(2, 0), '01:00', '05:00') && !inQuiet(at(6, 0), '01:00', '05:00'));
assert.ok(inQuiet(at(23, 30), '22:00', '06:00') && inQuiet(at(3, 0), '22:00', '06:00') && !inQuiet(at(12, 0), '22:00', '06:00'));
assert.ok(!inQuiet(at(3, 0), '', ''));

// ---- syslog ----
const s1 = parseSyslog('<30>Sep 23 10:09:48 UDM-Pro dnsmasq-dhcp[123]: DHCPACK(br0) 192.0.2.20 da:00:00:22:22:22 phone', new Date(2026, 8, 23, 10, 10).getTime());
assert.deepStrictEqual([s1.facility, s1.severity, s1.host, s1.app, s1.msg], [3, 6, 'UDM-Pro', 'dnsmasq-dhcp', 'DHCPACK(br0) 192.0.2.20 da:00:00:22:22:22 phone']);
assert.strictEqual(new Date(s1.ts).getHours(), 10);
const s2 = parseSyslog('<134>1 2026-09-23T10:09:48.123Z udm kernel - - - [WAN_IN-3000] DESCR="block" SRC=198.51.100.1');
assert.deepStrictEqual([s2.facility, s2.severity, s2.host, s2.app, s2.ts], [16, 6, 'udm', 'kernel', Date.parse('2026-09-23T10:09:48.123Z')]);
assert.ok(s2.msg.includes('DESCR="block"'));
const s3 = parseSyslog('<14>Dec 31 23:59:59 host app: late', new Date(2027, 0, 1, 0, 0, 5).getTime());
assert.strictEqual(new Date(s3.ts).getFullYear(), 2026, 'December line read in January belongs to last year');
assert.strictEqual(parseSyslog('garbage', 5, '10.0.0.1').host, '10.0.0.1');

// ---- CSV + days ----
assert.strictEqual(csv([{ a: 'x,y', b: '=1+1' }], [['a', r => r.a], ['b', r => r.b]]), '﻿a,b\r\n"x,y","=1+1"\r\n');
const dstDay = new Date(2026, 2, 8).getTime(); // US spring-forward day is 23 h long
assert.strictEqual(new Date(nextDay(dstDay)).getDate(), 9);
assert.strictEqual(dayStart(new Date(2026, 8, 23, 15).getTime()), new Date(2026, 8, 23).getTime());
assert.strictEqual(nasCheck('').ok, false);
assert.ok(/does not exist/.test(nasCheck(path.join(os.tmpdir(), 'lw-nope-' + Date.now())).reason));

// ---- one poll cycle against a fake console ----
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-core-'));
  const db = new Db(path.join(dir, 'linewatch.db'));
  const settings = new Settings(dir);
  let sta = STA, health = HEALTH, notes = [];
  const unifi = { health: async () => health, clients: async () => sta, devices: async () => DEVICES, systemLog: async () => ({ data: [{ id: 'e1', timestamp: Date.now(), category: 'SECURITY', key: 'THREAT_BLOCKED_V3', title_raw: 'Threat blocked', message_raw: 'blocked' }], total_page_count: 1 }) };
  const poller = createPoller({ db, unifi, settings, log: () => {}, send: () => {}, notify: (...a) => notes.push(a) });
  await poller.poll();
  assert.ok(poller.state.ok, poller.state.error);
  assert.strictEqual(db.get('SELECT COUNT(*) n FROM clients').n, 2);
  assert.strictEqual(notes.filter(n => n[0] === 'newDevice').length, 0, 'first poll does not announce every client');
  assert.strictEqual(db.get("SELECT COUNT(*) n FROM client_events WHERE kind='new'").n, 0, 'nor log them as new');
  assert.strictEqual(db.get('SELECT COUNT(*) n FROM clients WHERE known=0').n, 0, 'clients present at start count as known');
  sta = [...STA, { mac: '00:1b:21:33:33:33', hostname: 'tv', ip: '192.0.2.30', is_wired: true }];
  health = HEALTH.map(x => x.subsystem === 'wan' ? { ...x, status: 'error' } : x.subsystem === 'www' ? { ...x, status: 'error' } : x);
  await new Promise(r => setTimeout(r, 5));
  await poller.poll();
  assert.strictEqual(notes.filter(n => n[0] === 'newDevice').length, 1, 'second poll announces the newcomer');
  assert.strictEqual(db.get("SELECT COUNT(*) n FROM wan_events WHERE kind='down'").n, 1);
  assert.ok(notes.some(n => n[0] === 'wanDown'));
  sta = []; await new Promise(r => setTimeout(r, 5)); await poller.poll();
  assert.strictEqual(db.get('SELECT COUNT(*) n FROM clients WHERE online=1').n, 3, 'an empty client list is treated as a bad read');
  await poller.pollEvents(); await poller.pollEvents();
  assert.strictEqual(db.get('SELECT COUNT(*) n FROM events').n, 1, 'system log is copied once');
  poller.rollup(Date.now());
  assert.ok(db.get('SELECT COUNT(*) n FROM hourly').n >= 1);
  db.close();
  console.log('core tests passed');
})().catch(e => { console.error(e); process.exit(1); });
