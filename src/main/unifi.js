'use strict';
// UniFi Network client for a UniFi OS console (UDM Pro), plus the pure parsers that turn its
// replies into Linewatch rows. Tested against Network 10.6 on a UDM Pro.
//
// One credential: an API key (Network → Settings → Control Plane → Integrations). On UniFi OS the
// key is accepted by the integration API *and* by the classic /api/s/<site>/… and v2 endpoints, which
// carry what a logger needs (WAN rates, latency, client detail, the system log, the gateway speed
// test). All calls go through the console's /proxy/network prefix.
//
// The console's certificate is self-signed, so TLS verification is off for this one host only
// (a dedicated agent; nothing else in the process is affected).
const https = require('https');
const http = require('http');

function createUnifi(getCfg) {
  const agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true, maxSockets: 4 });

  function request(method, path, body, { timeoutMs = 15000 } = {}) {
    const cfg = getCfg();
    if (!cfg.apiKey) return Promise.reject(Object.assign(new Error('No UniFi API key yet. Add one under Settings → UniFi.'), { code: 'NOKEY' }));
    const url = new URL(path, cfg.host.replace(/\/+$/, '') + '/');
    const lib = url.protocol === 'http:' ? http : https;
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = lib.request(url, {
        method, agent: url.protocol === 'https:' ? agent : undefined, timeout: timeoutMs,
        headers: { 'X-API-KEY': cfg.apiKey, accept: 'application/json', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}) },
      }, (res) => {
        const chunks = [];
        res.on('data', d => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 401 || res.statusCode === 403) return reject(Object.assign(new Error(`The console refused the API key (${res.statusCode}). Create a new key under Settings → Control Plane → Integrations.`), { code: 'AUTH' }));
          if (res.statusCode >= 400) return reject(Object.assign(new Error(`${method} ${url.pathname} answered ${res.statusCode}`), { code: 'HTTP', status: res.statusCode }));
          try { resolve(JSON.parse(text)); } catch { reject(new Error(`${url.pathname}: not JSON (${text.slice(0, 60)})`)); }
        });
      });
      req.on('timeout', () => req.destroy(new Error(`${url.pathname}: no answer in ${timeoutMs / 1000} s`)));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
  const site = () => encodeURIComponent(getCfg().site || 'default');
  const classic = (p) => `/proxy/network/api/s/${site()}/${p}`;
  const data = (r) => (r && Array.isArray(r.data) ? r.data : []);

  return {
    request,
    info: () => request('GET', '/proxy/network/integration/v1/info'),
    health: async () => data(await request('GET', classic('stat/health'))),
    clients: async () => data(await request('GET', classic('stat/sta'))),
    devices: async () => data(await request('GET', classic('stat/device'))),
    // The v2 system log: the same list as the Network app's "System Log" page.
    systemLog: (from, to, page = 0, pageSize = 200) => request('POST', `/proxy/network/v2/api/site/${site()}/system-log/all`, { timestampFrom: from, timestampTo: to, pageSize, pageNumber: page }),
    speedtestStart: () => request('POST', classic('cmd/devmgr'), { cmd: 'speedtest' }),
    speedtestStatus: async () => data(await request('POST', classic('cmd/devmgr'), { cmd: 'speedtest-status' }))[0] || null,
    speedtestHistory: async (start, end = Date.now()) => data(await request('POST', classic('stat/report/archive.speedtest'), { attrs: ['xput_download', 'xput_upload', 'latency', 'rundate'], start, end }, { timeoutMs: 30000 })),
    close: () => agent.destroy(),
  };
}

// ---- parsers (pure; covered by test/unifi.test.js) --------------------------------------------
const num = (v) => (v == null || v === '' || isNaN(Number(v)) ? null : Number(v));
const lowerMac = (m) => (m ? String(m).toLowerCase() : null);

/** stat/health → one sample row. UniFi's *-r fields are bytes per second; Linewatch stores bits. */
function parseHealth(subsystems, devices = []) {
  const by = Object.fromEntries((subsystems || []).map(s => [s.subsystem, s]));
  const wan = by.wan || {}, www = by.www || {}, lan = by.lan || {}, wlan = by.wlan || {};
  const gw = (devices || []).find(d => d.type === 'udm' || d.type === 'ugw' || d.type === 'uxg') || null;
  const sys = wan['gw_system-stats'] || (gw && gw['system-stats']) || {};
  const cpuTemp = gw && Array.isArray(gw.temperatures) ? (gw.temperatures.find(t => t.type === 'cpu') || gw.temperatures[0] || {}).value : null;
  const wired = num(lan.num_user), wireless = num(wlan.num_user);
  const guests = (num(lan.num_guest) || 0) + (num(wlan.num_guest) || 0);
  const avail = wan.uptime_stats && wan.uptime_stats.WAN ? num(wan.uptime_stats.WAN.availability) : null;
  const rx = num(wan['rx_bytes-r'] != null ? wan['rx_bytes-r'] : www['rx_bytes-r']);
  const tx = num(wan['tx_bytes-r'] != null ? wan['tx_bytes-r'] : www['tx_bytes-r']);
  return {
    wan_up: wan.status ? (wan.status === 'ok' && www.status !== 'error' ? 1 : 0) : null,
    rx_bps: rx == null ? null : rx * 8,
    tx_bps: tx == null ? null : tx * 8,
    latency_ms: num(www.latency),
    drops: num(www.drops),
    availability: avail,
    clients: wired == null && wireless == null ? num(wan.num_sta) : (wired || 0) + (wireless || 0),
    wired, wireless, guests,
    gw_cpu: num(sys.cpu), gw_mem: num(sys.mem), gw_temp: num(cpuTemp),
    wan_ip: wan.wan_ip || null,
    isp: wan.isp_name || wan.isp_organization || null,
    gw: { name: wan.gw_name || (gw && gw.name) || null, version: wan.gw_version || (gw && gw.version) || null, model: gw ? gw.model : null, uptime: num(sys.uptime) },
    wan_speed: gw && gw.wan1 ? { port: gw.wan1.name || gw.wan1.ifname || null, linkMbps: num(gw.wan1.speed), maxMbps: num(gw.wan1.max_speed), fullDuplex: gw.wan1.full_duplex !== false } : null,
    monitors: wan.uptime_stats && wan.uptime_stats.WAN ? (wan.uptime_stats.WAN.alerting_monitors || []).map(m => ({ target: m.target, type: m.type, latency: num(m.latency_average), availability: num(m.availability) })) : [],
  };
}

/** stat/sta → client rows keyed by lower-case MAC. */
function parseClients(list) {
  return (list || []).filter(c => c && c.mac).map(c => ({
    mac: lowerMac(c.mac),
    name: c.name || c.hostname || c.device_name || null,
    hostname: c.hostname || null,
    vendor: c.oui || c.dev_vendor || null,
    ip: c.ip || c.last_ip || null,
    network: c.network || c.last_connection_network_name || null,
    is_wired: c.is_wired ? 1 : 0,
    uplink: c.is_wired ? (c.last_uplink_name || c.sw_mac || null) : (c.essid ? `${c.essid}${c.last_uplink_name ? ' via ' + c.last_uplink_name : ''}` : c.last_uplink_name || null),
    guest: c.is_guest ? 1 : 0,
    rx_bps: num(c['rx_bytes-r']) == null ? null : num(c['rx_bytes-r']) * 8,
    tx_bps: num(c['tx_bytes-r']) == null ? null : num(c['tx_bytes-r']) * 8,
    signal: num(c.signal),
    satisfaction: num(c.satisfaction),
    uptime: num(c.uptime),
    rate_mbps: c.is_wired ? num(c.wired_rate_mbps) : (num(c.rx_rate) == null ? null : Math.round(num(c.rx_rate) / 1000)),
  }));
}

/** stat/device → network gear rows. state 1 = connected. */
function parseDevices(list) {
  return (list || []).filter(d => d && d.mac).map(d => {
    const sys = d['system-stats'] || {};
    const temp = Array.isArray(d.temperatures) && d.temperatures.length ? num((d.temperatures.find(t => t.type === 'cpu') || d.temperatures[0]).value) : num(d.general_temperature);
    return {
      mac: lowerMac(d.mac), name: d.name || d.model || d.mac, model: d.model || null, type: d.type || null, version: d.version || null,
      ip: d.ip || null, state: num(d.state), uptime: num(d.uptime), clients: num(d.num_sta), cpu: num(sys.cpu), mem: num(sys.mem), temp,
    };
  });
}

/**
 * One v2 system-log record → an events row. message_raw holds {PLACEHOLDERS} that name keys of
 * `parameters`; each parameter has a display `name` (and for clients and devices the MAC as `id`).
 */
function renderEvent(r) {
  const p = r.parameters || {};
  const fill = (s) => String(s || '').replace(/\{([A-Z0-9_]+)\}/g, (m, k) => (p[k] && p[k].name != null ? String(p[k].name) : m));
  const macOf = (o) => (o && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(o.id || '') ? o.id.toLowerCase() : null);
  return {
    id: String(r.id), ts: Number(r.timestamp) || Date.now(), category: r.category || null, subcategory: r.subcategory || null, key: r.key || r.event || null,
    severity: r.severity || null, title: fill(r.title_raw || r.event || r.key), message: fill(r.message_raw || r.message || ''),
    client_mac: macOf(p.CLIENT), device_mac: macOf(p.DEVICE),
  };
}

/**
 * archive.speedtest rows → speedtests rows. The UDM Pro logs a 0 / 0 / 0 row about a minute after
 * each real test (the second WAN interface, which has nothing plugged in); those are kept but marked
 * failed so charts and averages skip them.
 */
function parseSpeedHistory(rows) {
  return (rows || []).filter(r => r && r.rundate).map(r => {
    const down = num(r.xput_download), up = num(r.xput_upload), ping = num(r.latency);
    const failed = !down && !up && !ping;
    return { ext_id: `gw-${r.rundate}`, ts: Number(r.rundate) * 1000, source: 'gateway', trigger: 'unifi', down_mbps: failed ? null : down, up_mbps: failed ? null : up, ping_ms: failed ? null : ping, ok: failed ? 0 : 1, error: failed ? 'no result (second WAN interface or aborted test)' : null };
  });
}

module.exports = { createUnifi, parseHealth, parseClients, parseDevices, renderEvent, parseSpeedHistory };
