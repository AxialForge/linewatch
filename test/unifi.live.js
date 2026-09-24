'use strict';
// Live check against a real console (read-only calls only; never starts a speed test).
//   LINEWATCH_UNIFI_KEY=<key> [LINEWATCH_UNIFI_HOST=https://192.168.1.1] node test/unifi.live.js
// Prints counts and a few parsed fields, never MAC addresses or names.
const { createUnifi, parseHealth, parseClients, parseDevices, renderEvent, parseSpeedHistory } = require('../src/main/unifi');

(async () => {
  const cfg = { host: process.env.LINEWATCH_UNIFI_HOST || 'https://192.168.1.1', apiKey: process.env.LINEWATCH_UNIFI_KEY || '', site: 'default' };
  if (!cfg.apiKey) { console.log('set LINEWATCH_UNIFI_KEY'); process.exit(2); }
  const u = createUnifi(() => cfg);
  console.log('info', await u.info());
  const [health, sta, dev] = await Promise.all([u.health(), u.clients(), u.devices()]);
  const h = parseHealth(health, dev);
  console.log('health', { ...h, wan_ip: h.wan_ip ? '<set>' : null, isp: h.isp ? '<set>' : null, gw: { ...h.gw, name: '<name>' } });
  const c = parseClients(sta);
  console.log('clients', c.length, 'wired', c.filter(x => x.is_wired).length, 'with name', c.filter(x => x.name).length, 'with vendor', c.filter(x => x.vendor).length);
  const d = parseDevices(dev);
  console.log('devices', d.map(x => `${x.type}/${x.model} state=${x.state} cpu=${x.cpu} temp=${x.temp} clients=${x.clients}`).join('; '));
  const log = await u.systemLog(Date.now() - 3600000, Date.now(), 0, 50);
  const ev = (log.data || []).map(renderEvent);
  console.log('events', log.total_element_count, 'rendered sample:', ev.slice(0, 3).map(e => `${e.category}/${e.key} "${e.title}" unresolved=${/\{[A-Z_]+\}/.test(e.message)}`));
  const st = parseSpeedHistory(await u.speedtestHistory(Date.now() - 7 * 86400000));
  console.log('speedtests', st.length, 'ok', st.filter(x => x.ok).length, 'latest ok', st.filter(x => x.ok).slice(-1).map(x => `${new Date(x.ts).toISOString()} ${x.down_mbps}/${x.up_mbps} ${x.ping_ms} ms`));
  console.log('speedtest status', await u.speedtestStatus());
  u.close();
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
