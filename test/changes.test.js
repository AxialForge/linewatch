'use strict';
// The 0.2 additions: ping parsing, port / radio / roam diffs, configuration normalising and diffing,
// the probe and DNS state machines (with fakes), the traffic import, and the change log in the timeline.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { parsePing, createProbes, pingArgs } = require('../src/main/probes');
const { createDns, lookup, validName } = require('../src/main/dnsprobe');
const { normalize, diffObjects, stable, hashOf, summarize, createConfigTracker, COLLECTIONS } = require('../src/main/config');
const { parseUserReport, parseSiteReport, createTraffic } = require('../src/main/traffic');
const { diffClients, diffPorts, diffRadios } = require('../src/main/poller');
const { parseHealth, parseDevices, parseClients, parsePorts, parseRadios } = require('../src/main/unifi');
const { Db } = require('../src/main/db');
const { Settings } = require('../src/main/settings');
const { createService, CHANGE_SOURCES } = require('../src/main/service');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lw-ch-'));
const wait = (ms) => new Promise(r => setTimeout(r, ms));

// ---- ping ------------------------------------------------------------------------------------
const WIN = `\nPinging 192.168.1.1 with 32 bytes of data:\nReply from 192.168.1.1: bytes=32 time=2ms TTL=64\nReply from 192.168.1.1: bytes=32 time<1ms TTL=64\nReply from 192.168.1.1: bytes=32 time<1ms TTL=64\n\nPing statistics for 192.168.1.1:\n    Packets: Sent = 3, Received = 3, Lost = 0 (0% loss),\nApproximate round trip times in milli-seconds:\n    Minimum = 0ms, Maximum = 2ms, Average = 0ms\n`;
let p = parsePing(WIN);
assert.deepStrictEqual([p.sent, p.received, p.lossPct, p.min, p.max, p.avg, p.jitter], [3, 3, 0, 0.5, 2, 1, 0.8]);
p = parsePing('\nPinging 192.168.1.250 with 32 bytes of data:\nRequest timed out.\nRequest timed out.\n\nPing statistics for 192.168.1.250:\n    Packets: Sent = 2, Received = 0, Lost = 2 (100% loss),\n');
assert.deepStrictEqual([p.sent, p.received, p.lossPct, p.avg], [2, 0, 100, null]);
p = parsePing('PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data.\n64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=12.4 ms\n64 bytes from 1.1.1.1: icmp_seq=2 ttl=57 time=13.0 ms\n64 bytes from 1.1.1.1: icmp_seq=4 ttl=57 time=12.6 ms\n\n--- 1.1.1.1 ping statistics ---\n4 packets transmitted, 3 received, 25% packet loss, time 606ms\nrtt min/avg/max/mdev = 12.400/12.667/13.000/0.249 ms\n');
assert.deepStrictEqual([p.sent, p.received, p.lossPct, p.min, p.max, p.avg, p.jitter], [4, 3, 25, 12.4, 13, 12.7, 0.5]);
p = parsePing('Reply from 192.168.1.5: Destination host unreachable.\nReply from 192.168.1.5: Destination host unreachable.\n\n    Packets: Sent = 2, Received = 2, Lost = 0 (0% loss),\n');
assert.deepStrictEqual([p.received, p.lossPct], [0, 100], 'unreachable replies are not replies');
assert.ok(pingArgs('1.1.1.1', 5).includes('1.1.1.1'));

// ---- port / radio / roam diffs --------------------------------------------------------------
const names = new Map([['00:1b:21:00:00:02', 'Office switch'], ['00:1b:21:00:00:03', 'Hall AP']]);
const port = (o) => ({ device_mac: '00:1b:21:00:00:02', port_idx: 5, name: 'Port 5', up: 1, enabled: 1, speed: 1000, full_duplex: 1, is_uplink: 0, poe_enable: 0, poe_power: 0, rx_errors: 0, tx_errors: 0, ...o });
let ev = diffPorts(new Map([['00:1b:21:00:00:02:5', port({})]]), [port({ up: 0 })], names, 1);
assert.deepStrictEqual(ev.map(e => e.kind), ['down']); assert.ok(/Office switch port 5 link down/.test(ev[0].title));
ev = diffPorts(new Map([['00:1b:21:00:00:02:5', port({})]]), [port({ speed: 100 })], names, 1);
assert.deepStrictEqual(ev.map(e => [e.kind, e.severity]), [['speed', 'MEDIUM']]);
ev = diffPorts(new Map([['00:1b:21:00:00:02:5', port({ up: 0 })]]), [port({ speed: 2500, name: 'NAS' })], names, 1);
assert.deepStrictEqual(ev.map(e => e.kind), ['up']); assert.ok(/\(NAS\)/.test(ev[0].title));
ev = diffPorts(new Map([['00:1b:21:00:00:02:5', port({ rx_errors: 10 })]]), [port({ rx_errors: 45 })], names, 1);
assert.deepStrictEqual(ev.map(e => e.kind), ['errors']); assert.strictEqual(ev[0].detail.added, 35);
assert.deepStrictEqual(diffPorts(new Map(), [port({})], names, 1), [], 'a port seen for the first time is not an event');
const radio = (o) => ({ device_mac: '00:1b:21:00:00:03', radio: 'na', name: 'wifi1', channel: 36, width: 80, tx_power: 20, ...o });
ev = diffRadios(new Map([['00:1b:21:00:00:03:na', radio({})]]), [radio({ channel: 149 })], names, 1);
assert.deepStrictEqual(ev.map(e => e.kind), ['channel']); assert.ok(/Hall AP 5 GHz moved to channel 149/.test(ev[0].title));
const stored = new Map([['00:1b:21:11:11:11', { online: 1, ip: '192.0.2.10', uplink: 'Home via Hall AP' }]]);
const d = diffClients(stored, [{ mac: '00:1b:21:11:11:11', ip: '192.0.2.10', uplink: 'Home via Office AP' }], 5);
assert.deepStrictEqual(d.events.map(e => e.kind), ['roam']); assert.strictEqual(d.events[0].detail, 'Home via Hall AP → Home via Office AP');
assert.deepStrictEqual(diffClients(stored, [{ mac: '00:1b:21:11:11:11', ip: '192.0.2.10', uplink: 'Home via Office AP' }], 5, { quietLeave: true }).events, [], 'no roam after a gap: the stored uplink is stale');

// ---- UniFi parsers for the new fields --------------------------------------------------------
const GW = { mac: '00:1B:21:00:00:01', type: 'udm', model: 'UDMPRO', name: 'UDM Pro', state: 1, uplink: { gateways: ['198.51.100.1'], ip: '203.0.113.7' }, ipv4_active_leases: { active_leases: [{ leaseExpiry: 1790449430, mac: 'F4:00:00:00:00:01' }] }, port_table: [{ port_idx: 9, name: 'eth8', up: true, speed: 1000, full_duplex: true, is_uplink: true, rx_errors: 0 }] };
const AP = { mac: '00:1b:21:00:00:03', type: 'uap', name: 'Hall AP', state: 1, radio_table_stats: [{ radio: 'ng', name: 'wifi0', channel: 11, bw: 20, tx_power: 15, cu_total: 52, num_sta: 5, satisfaction: 99 }, { radio: 'na', name: 'wifi1', channel: 36, bw: 80, tx_power: 20, cu_total: 8, num_sta: 3 }] };
const h = parseHealth([{ subsystem: 'wan', status: 'ok' }, { subsystem: 'www', status: 'ok' }], [GW]);
assert.strictEqual(h.wan_gateway, '198.51.100.1'); assert.deepStrictEqual(h.leases, [{ mac: 'f4:00:00:00:00:01', expires: 1790449430000 }]); assert.strictEqual(h.wan_ip, '203.0.113.7');
assert.strictEqual(parsePorts(GW)[0].is_uplink, 1); assert.strictEqual(parseRadios(AP).length, 2); assert.strictEqual(parseRadios(AP)[0].util, 52);
assert.strictEqual(parseDevices([AP])[0].radios[1].channel, 36);
const c = parseClients([{ mac: '00:1B:21:11:11:11', is_wired: true, sw_mac: '00:1B:21:00:00:02', sw_port: 4, use_fixedip: true, os_name: 'x' }, { mac: 'da:00:00:22:22:22', ap_mac: '00:1B:21:00:00:03', signal: -55, essid: 'Home', channel: 36 }]);
assert.deepStrictEqual([c[0].ap_mac, c[0].sw_port, c[0].fixed_ip, c[0].os_name], ['00:1b:21:00:00:02', 4, 1, null]);
assert.deepStrictEqual([c[1].ap_mac, c[1].signal, c[1].essid, c[1].channel], ['00:1b:21:00:00:03', -55, 'Home', 36]);

// ---- configuration normalising / diffing ------------------------------------------------------
const wlan = { _id: 'abc', site_id: 's', name: 'Home', x_passphrase: 'secret', private_preshared_keys: [1], enabled: true, wpa_mode: 'wpa2', hits: 5 };
const n = normalize(wlan, COLLECTIONS.wlan);
assert.deepStrictEqual(Object.keys(n).sort(), ['enabled', 'name', 'wpa_mode']);
assert.strictEqual(stable({ b: 1, a: [{ d: 1, c: 2 }] }), '{"a":[{"c":2,"d":1}],"b":1}');
assert.strictEqual(hashOf({ a: 1, b: 2 }), hashOf({ b: 2, a: 1 }));
const diff = diffObjects({ enabled: true, name: 'Home', gone: 1 }, { enabled: false, name: 'Home', added: [1, 2] });
assert.deepStrictEqual(diff, [{ key: 'added', from: null, to: [1, 2] }, { key: 'enabled', from: true, to: false }, { key: 'gone', from: 1, to: null }]);
assert.strictEqual(summarize(COLLECTIONS.firewall, 'Block IoT', 'changed', [{ key: 'enabled', from: true, to: false }], new Map()), 'Firewall policy "Block IoT" changed: enabled: on → off');
const user = normalize({ mac: 'aa', name: 'NAS', use_fixedip: true, fixed_ip: '192.0.2.4', last_seen: 5, oui: 'x' }, COLLECTIONS.fixedip);
assert.deepStrictEqual(Object.keys(user).sort(), ['fixed_ip', 'mac', 'name', 'use_fixedip']);

// ---- DNS ---------------------------------------------------------------------------------------
assert.ok(validName('medialedger.home') && validName('google.com') && !validName('bad name') && !validName(''));
const fakeResolver = (answers) => (ip) => ({ resolve4: async (name) => { const a = answers[`${ip}|${name}`]; if (a === 'TIMEOUT') { const e = new Error('t'); e.code = 'ETIMEOUT'; throw e; } if (!a) { const e = new Error('n'); e.code = 'ENOTFOUND'; throw e; } return a; }, resolve6: async () => { const e = new Error('x'); e.code = 'ENODATA'; throw e; } });
(async () => {
  const r = await lookup('10.0.0.1', 'a.test', { resolverFactory: fakeResolver({ '10.0.0.1|a.test': ['2.2.2.2', '1.1.1.1'] }) });
  assert.deepStrictEqual([r.ok, r.answers], [1, '1.1.1.1,2.2.2.2']);
  assert.strictEqual((await lookup('10.0.0.1', 'nope.test', { resolverFactory: fakeResolver({}) })).error, 'name not found');

  const dir = tmp();
  const db = new Db(path.join(dir, 'linewatch.db'));
  const settings = new Settings(dir);
  settings.set({ dns: { resolvers: [{ name: 'Gateway', ip: '10.0.0.1' }, { name: 'Public', ip: '9.9.9.9' }], names: ['pub.test'], includeStatic: true } });
  const answers = { '10.0.0.1|pub.test': ['5.5.5.5'], '9.9.9.9|pub.test': ['5.5.5.6'], '10.0.0.1|ledger.home': ['192.0.2.9'] };
  const notes = [];
  const dns = createDns({ db, settings, log: () => {}, send: () => {}, notify: (...a) => notes.push(a), staticRecords: () => [{ key: 'ledger.home', value: '192.0.2.9', record_type: 'A', enabled: true }], gatewayIp: () => '10.0.0.1', resolverFactory: fakeResolver(answers) });
  assert.strictEqual(dns.jobs().length, 3, 'two public lookups + one static record via the gateway');
  await dns.round(1000);
  assert.strictEqual(db.get('SELECT COUNT(*) n FROM dns_probes').n, 3);
  assert.strictEqual(db.get("SELECT COUNT(*) n FROM change_log WHERE source='dns'").n, 0, 'first round logs nothing');
  answers['10.0.0.1|pub.test'] = ['7.7.7.7']; answers['10.0.0.1|ledger.home'] = ['192.0.2.10'];
  await dns.round(2000);
  const logged = db.all("SELECT kind, title FROM change_log WHERE source='dns' ORDER BY id");
  assert.deepStrictEqual(logged.map(x => x.kind), ['answer', 'mismatch'], 'public answer changes are not logged; static ones are, and the mismatch with the record');
  assert.ok(/ledger.home now resolves to 192.0.2.10/.test(logged[0].title));
  answers['9.9.9.9|pub.test'] = 'TIMEOUT';
  await dns.round(3000); await dns.round(4000);
  assert.ok(db.get("SELECT 1 FROM change_log WHERE source='dns' AND kind='down' AND ref='9.9.9.9'"), 'resolver down after two failed rounds');
  answers['9.9.9.9|pub.test'] = ['5.5.5.6'];
  await dns.round(5000);
  assert.ok(db.get("SELECT 1 FROM change_log WHERE source='dns' AND kind='up' AND ref='9.9.9.9'"));
  const sum = dns.summary(5000);
  assert.strictEqual(sum.cells.length, 3); assert.strictEqual(sum.resolvers.find(r => r.ip === '9.9.9.9').fails24h, 2);
  assert.ok(notes.some(x => x[0] === 'dnsFail'));

  // ---- probes: TCP target against a local server, down after two rounds, up again ----
  const server = net.createServer(s => s.end()); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const portNo = server.address().port;
  settings.set({ probes: { targets: [{ name: 'Local', host: '127.0.0.1', kind: 'tcp', port: portNo }, { name: 'ISP', host: '$isp', kind: 'icmp' }], count: 1 } });
  const pnotes = [];
  const probes = createProbes({ db, settings, log: () => {}, send: () => {}, notify: (...a) => pnotes.push(a), resolveHost: (x) => (x === '$isp' ? null : x) });
  assert.strictEqual(probes.targets().length, 1, 'an unresolved $isp target is skipped');
  let r1 = await probes.round(10000);
  assert.strictEqual(r1.results[0].ok, 1); assert.ok(r1.results[0].rtt_ms != null);
  await new Promise(r => server.close(r));
  await probes.round(11000);
  assert.strictEqual(db.get("SELECT COUNT(*) n FROM change_log WHERE source='probe'").n, 0, 'one failure is not an outage');
  await probes.round(12000);
  assert.ok(db.get("SELECT 1 FROM change_log WHERE source='probe' AND kind='down' AND ref='127.0.0.1'"), 'two failures are');
  const server2 = net.createServer(s => s.end()); await new Promise(r => server2.listen(portNo, '127.0.0.1', r));
  await probes.round(13000);
  assert.ok(db.get("SELECT 1 FROM change_log WHERE source='probe' AND kind='up'"));
  await new Promise(r => server2.close(r));
  const ps = probes.summary(13000);
  assert.strictEqual(ps[0].status, 'ok'); assert.strictEqual(ps[0].rounds24h, 4); assert.strictEqual(ps[0].availability24h, 50);
  assert.ok(pnotes.filter(x => x[0] === 'probeDown').length === 2);
  assert.ok(probes.series('127.0.0.1', 60000, 1000, 13000).length >= 3);

  // ---- configuration tracker with a fake console ----
  let fw = [{ _id: 'f1', name: 'Block IoT', enabled: true, action: 'BLOCK', hits: 1 }];
  let sys = { version: '10.6.106', uptime: 5000, hostname: 'UDM' };
  const fake = { classicList: async (p) => (p === 'rest/setting' ? [{ _id: 's1', key: 'doh', state: 'auto', x_secret: 1 }] : p === 'rest/user' ? [{ mac: 'AA:00:00:00:00:01', name: 'NAS', use_fixedip: true, fixed_ip: '192.0.2.4', last_seen: 1 }, { mac: 'aa:00:00:00:00:02', name: 'nobody' }] : p === 'rest/networkconf' ? [{ _id: 'n1', name: 'LAN', purpose: 'corporate', dhcpd_enabled: true, dhcpd_start: '192.0.2.6', dhcpd_stop: '192.0.2.254', ip_subnet: '192.0.2.1/24' }] : []), v2List: async (p) => (p === 'firewall-policies' ? fw : p === 'static-dns' ? [{ _id: 'd1', key: 'ledger.home', value: '192.0.2.9', record_type: 'A', enabled: true }] : []), devices: async () => [{ mac: '00:1b:21:00:00:02', name: 'Office switch', port_overrides: [{ port_idx: 1, name: 'A' }], uptime: 1 }], sysinfo: async () => sys };
  const cnotes = [];
  const tracker = createConfigTracker({ db, unifi: fake, settings, log: () => {}, send: () => {}, notify: (...a) => cnotes.push(a) });
  let s1 = await tracker.snapshot(20000);
  assert.strictEqual(s1.changes, 0, 'baseline');
  assert.strictEqual(db.get("SELECT COUNT(*) n FROM config_objects WHERE collection='fixedip'").n, 1, 'only clients with something configured');
  assert.ok(!JSON.parse(db.get("SELECT json FROM config_objects WHERE collection='setting' AND id='doh'").json).x_secret, 'x_ fields are never stored');
  fw = [{ _id: 'f1', name: 'Block IoT', enabled: false, action: 'BLOCK', hits: 99 }, { _id: 'f2', name: 'Allow printer', enabled: true, action: 'ALLOW' }];
  sys = { version: '10.6.107', uptime: 100, hostname: 'UDM' };
  const s2 = await tracker.snapshot(21000);
  assert.strictEqual(s2.changes, 4, 'changed policy, added policy, console version, console restart');
  const ch = tracker.changes({ from: 0 });
  assert.ok(ch.some(x => x.kind === 'changed' && x.collection === 'firewall' && x.diff.length === 1 && x.diff[0].key === 'enabled'), 'hits do not count as a change');
  assert.ok(ch.some(x => x.kind === 'added' && x.name === 'Allow printer'));
  assert.ok(ch.some(x => x.kind === 'restart'));
  assert.ok(db.get("SELECT 1 FROM change_log WHERE source='console' AND kind='changed'"));
  fw = [fw[1]];
  await tracker.snapshot(22000);
  assert.ok(tracker.changes({ from: 0 }).some(x => x.kind === 'removed' && x.name === 'Block IoT'));
  assert.strictEqual(tracker.objects('firewall').filter(o => !o.removed_at).length, 1);
  assert.strictEqual(tracker.staticRecords()[0].key, 'ledger.home');
  assert.strictEqual(tracker.networks()[0].start, '192.0.2.6');
  assert.strictEqual(tracker.dnsInfo().doh.state, 'auto');
  assert.ok(cnotes.some(x => x[0] === 'configChange'));
  const st = tracker.status(22000);
  assert.ok(st.collections.find(x => x.key === 'firewall').changes >= 3);

  // ---- traffic import ----
  const rep = { 'hourly.user': [{ time: 3600000, user: 'AA:00:00:00:00:01', rx_bytes: 100, tx_bytes: 900 }, { time: 7200000, user: 'aa:00:00:00:00:01', rx_bytes: 1, tx_bytes: 2 }], 'daily.user': [{ time: 0, user: 'aa:00:00:00:00:01', rx_bytes: 1000, tx_bytes: 9000 }], 'hourly.site': [{ time: 3600000, 'wan-rx_bytes': 5000, 'wan-tx_bytes': 500, num_sta: 3 }] };
  const traffic = createTraffic({ db, unifi: { report: async (t) => rep[t] }, settings, log: () => {} });
  assert.strictEqual(parseUserReport(rep['hourly.user'])[0].mac, 'aa:00:00:00:00:01');
  assert.strictEqual(parseSiteReport(rep['hourly.site'])[0].wan_rx, 5000);
  await traffic.tick(Date.now());
  assert.strictEqual(db.get('SELECT COUNT(*) n FROM client_hours').n, 2);
  assert.strictEqual(db.get('SELECT COUNT(*) n FROM client_days').n, 1);
  assert.strictEqual(db.get('SELECT COUNT(*) n FROM site_hours').n, 1);
  await traffic.tick(Date.now());
  assert.strictEqual(db.get('SELECT COUNT(*) n FROM client_hours').n, 2, 'idempotent');
  assert.strictEqual(traffic.client('aa:00:00:00:00:01', 30).hours.length, 0, 'the fixture hours are in 1970');
  db.close();

  // ---- the timeline and the address table through the service ----
  const dir2 = tmp();
  const svc = createService({ dataDir: dir2, log: () => {}, send: () => {} });
  svc.db.logChange({ ts: Date.now() - 1000, source: 'port', kind: 'down', title: 'Office switch port 5 link down', ref: 'x:5' });
  svc.db.logChange({ ts: Date.now() - 500, source: 'config', kind: 'changed', severity: 'MEDIUM', title: 'Firewall policy "x" changed', message: 'enabled: on → off\nmore' });
  const tl = svc.timeline({ from: Date.now() - 60000 });
  assert.deepStrictEqual(tl.map(x => x.source), ['config', 'port']);
  assert.strictEqual(tl[0].message, 'enabled: on → off', 'first line only');
  assert.deepStrictEqual(svc.timeline({ from: Date.now() - 60000, sources: ['port'] }).map(x => x.source), ['port']);
  assert.ok(CHANGE_SOURCES.has('wifi'));
  svc.db.run("INSERT INTO clients(mac, name, ip, online, first_seen, last_seen) VALUES('aa:00:00:00:00:09', 'TV', '192.0.2.9', 1, 1, 2)");
  svc.db.run("INSERT INTO addresses(mac, ip, first_seen, last_seen) VALUES('aa:00:00:00:00:09', '192.0.2.9', 1, 2)");
  svc.db.run("INSERT INTO addresses(mac, ip, first_seen, last_seen) VALUES('aa:00:00:00:00:08', '192.0.2.9', 0, 1)");
  const al = svc.handlers.get('addresses:list')();
  assert.strictEqual(al.list.length, 1); assert.strictEqual(al.list[0].holders, 2); assert.strictEqual(al.list[0].name, 'TV'); assert.strictEqual(al.list[0].online, true);
  assert.strictEqual(svc.handlers.get('changes:list')({ sources: ['config'] }).length, 1);
  const status = svc.handlers.get('data:status')();
  assert.strictEqual(status.probes.length, 3, 'the default targets, none probed yet'); assert.ok(status.probes.every(p => p.ok === null)); assert.strictEqual(status.changes_24h, 2);
  const dash = svc.handlers.get('data:dashboard')();
  assert.strictEqual(dash.changes.day.port, 1); assert.ok(Array.isArray(dash.usage.days));
  svc.shutdown();
  await wait(10);
  console.log('changes tests passed');
})().catch(e => { console.error(e); process.exit(1); });
