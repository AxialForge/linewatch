'use strict';
// Speed tests from four places, because each one measures a different stretch of wire:
//
//   gateway  The UDM Pro's own test (UniFi's speed test, run on the console). The only one that can
//            see a full gigabit WAN: the console's WAN port is not limited by the Pi.
//   pi       librespeed-cli on the Pi. Internet → UDM → switch → Pi. A Pi 4's Ethernet tops out
//            near 940 Mbit/s, so on a gigabit plan this reads a little under the gateway test.
//   browser  Any phone or PC with the Linewatch page open downloads from and uploads to the Pi
//            (/speed/down, /speed/up). Measures that device's own link, Wi-Fi included.
//   iperf    iperf3 between the Pi and another machine on the LAN: wiring and switch check.
//            Linewatch also runs an iperf3 server so any PC can test against the Pi.
//
// One test at a time (a gigabit test saturates the link the others would measure).
const { spawn, execFile } = require('child_process');
const fs = require('fs');

const TOOLS_DIR = '/opt/linewatch-tools';

/** librespeed-cli --json → result. It prints an array with one object; speeds are Mbit/s. */
function parseLibrespeed(text) {
  const j = JSON.parse(String(text).trim());
  const r = Array.isArray(j) ? j[0] : j;
  if (!r || r.download == null) throw new Error('librespeed-cli gave no result');
  return { down_mbps: round1(r.download), up_mbps: round1(r.upload), ping_ms: round1(r.ping), jitter_ms: round1(r.jitter), server: r.server ? r.server.name || r.server.url || null : null };
}

/** iperf3 -J → Mbit/s received at the far end (the honest number), or the error iperf reported. */
function parseIperf(text) {
  const j = JSON.parse(String(text));
  if (j.error) throw new Error('iperf3: ' + j.error);
  const end = j.end || {};
  const bps = (end.sum_received && end.sum_received.bits_per_second) || (end.sum && end.sum.bits_per_second);
  if (bps == null) throw new Error('iperf3 gave no summary');
  return { mbps: round1(bps / 1e6), retransmits: end.sum_sent ? end.sum_sent.retransmits ?? null : null };
}

/** Is `now` inside the HH:MM–HH:MM quiet window? The window may cross midnight. Empty = never. */
function inQuiet(now, from, to) {
  if (!from || !to || from === to) return false;
  const m = (s) => { const [h, mm] = String(s).split(':').map(Number); return h * 60 + (mm || 0); };
  const d = new Date(now); const cur = d.getHours() * 60 + d.getMinutes();
  const a = m(from), b = m(to);
  return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}

const round1 = (x) => (x == null || isNaN(x) ? null : Math.round(Number(x) * 10) / 10);
const which = (cmd) => new Promise(res => execFile('sh', ['-c', `command -v ${cmd}`], { timeout: 3000 }, (e, out) => res(e ? null : String(out).trim() || null)));
function runJson(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${cmd} took longer than ${timeoutMs / 1000} s`)); }, timeoutMs);
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); reject(e.code === 'ENOENT' ? new Error(`${cmd} is not installed`) : e); });
    p.on('close', code => { clearTimeout(t); if (out.trim().startsWith('{') || out.trim().startsWith('[')) resolve(out); else reject(new Error((err.trim().split('\n').pop() || `${cmd} exited ${code}`).slice(0, 200))); });
  });
}

function createSpeedtest({ db, unifi, settings, log, send, notify }) {
  let busy = null; // { source, started }
  const cfg = () => settings.get().speed;

  function record(r) {
    const res = db.run('INSERT OR IGNORE INTO speedtests(ts, source, trigger, down_mbps, up_mbps, ping_ms, jitter_ms, server, client, ok, error, ext_id, detail) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      r.ts || Date.now(), r.source, r.trigger || 'manual', r.down_mbps ?? null, r.up_mbps ?? null, r.ping_ms ?? null, r.jitter_ms ?? null, r.server || null, r.client || null, r.ok === 0 ? 0 : 1, r.error || null, r.ext_id || null, r.detail ? JSON.stringify(r.detail) : null);
    if (res.changes && r.source === 'gateway' && r.ok !== 0 && r.down_mbps != null && r.down_mbps < (Number(cfg().slowMbps) || 0)) {
      notify('slowSpeed', `Slow internet: ${r.down_mbps} Mbit/s down`, `The UDM Pro speed test measured ${r.down_mbps} down / ${r.up_mbps} up, ${r.ping_ms} ms. Your threshold is ${cfg().slowMbps} Mbit/s.`, { down: r.down_mbps, up: r.up_mbps });
    }
    return res.changes;
  }

  async function exclusive(source, fn) {
    if (busy) throw new Error(`A ${busy.source} test is already running`);
    busy = { source, started: Date.now() };
    send('speed:progress', { running: true, source, message: `${source} test running…` });
    try { const r = await fn(); send('speed:progress', { running: false, source, message: `${source} test finished`, result: r }); return r; }
    catch (e) { send('speed:progress', { running: false, source, error: e.message }); throw e; }
    finally { busy = null; }
  }

  /** Copy the console's own speed-test history (its daily scheduled run included). Idempotent. */
  async function importGateway(days = 365) {
    const since = db.kvGet('speed.gwImported', Date.now() - days * 86400000);
    const rows = require('./unifi').parseSpeedHistory(await unifi.speedtestHistory(since - 86400000));
    let added = 0;
    for (const r of rows) added += record(r);
    db.kvSet('speed.gwImported', Date.now());
    if (added) log(`speed: imported ${added} gateway test(s)`);
    return added;
  }

  /** Ask the console to run its test, then wait for the result to appear in its history. */
  function runGateway(trigger = 'manual') {
    return exclusive('gateway', async () => {
      const started = Date.now();
      await unifi.speedtestStart();
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 5000));
        let st = null; try { st = await unifi.speedtestStatus(); } catch { /* keep waiting */ }
        if (st) send('speed:progress', { running: true, source: 'gateway', message: st.status_download === 1 ? 'measuring download…' : st.status_upload === 1 ? 'measuring upload…' : st.status_ping === 1 ? 'measuring latency…' : 'waiting for the console…' });
        const rows = require('./unifi').parseSpeedHistory(await unifi.speedtestHistory(started - 10000));
        const fresh = rows.filter(r => r.ts >= started - 10000);
        const good = fresh.find(r => r.ok);
        if (good) { for (const r of fresh) record({ ...r, trigger }); db.run("UPDATE speedtests SET trigger=? WHERE ext_id=?", trigger, good.ext_id); return good; }
      }
      const r = { ts: started, source: 'gateway', trigger, ok: 0, error: 'The console did not report a result within 200 s' };
      record(r); return r;
    });
  }

  async function librespeedPath() {
    const c = cfg().pi.binary;
    if (c) return c;
    if (fs.existsSync(`${TOOLS_DIR}/librespeed-cli`)) return `${TOOLS_DIR}/librespeed-cli`;
    return (await which('librespeed-cli')) || 'librespeed-cli';
  }
  function runPi(trigger = 'manual') {
    return exclusive('pi', async () => {
      const ts = Date.now();
      try {
        const args = ['--json', '--concurrent', '4'];
        if (cfg().pi.server) args.push('--server', String(cfg().pi.server));
        const r = { ts, source: 'pi', trigger, ...parseLibrespeed(await runJson(await librespeedPath(), args, 180000)) };
        record(r); return r;
      } catch (e) { const r = { ts, source: 'pi', trigger, ok: 0, error: e.message }; record(r); return r; }
    });
  }

  /** iperf3 to a LAN host: upload (Pi → host) then download (-R, host → Pi). */
  function runIperf(target, trigger = 'manual') {
    return exclusive('iperf', async () => {
      const ts = Date.now();
      const base = ['-c', target.host, '-p', String(target.port || 5201), '-J', '-t', '8', '-P', '4'];
      try {
        const up = parseIperf(await runJson('iperf3', base, 60000));
        const down = parseIperf(await runJson('iperf3', [...base, '-R'], 60000));
        const r = { ts, source: 'iperf', trigger, down_mbps: down.mbps, up_mbps: up.mbps, server: `${target.name || target.host}`, detail: { host: target.host, retransmits: [up.retransmits, down.retransmits] } };
        record(r); return r;
      } catch (e) { const r = { ts, source: 'iperf', trigger, ok: 0, error: e.message, server: target.name || target.host }; record(r); return r; }
    });
  }

  /** A browser measured itself against /speed/down and /speed/up and reports the numbers. */
  function recordBrowser(result, client) {
    const n = (x, max) => { const v = Number(x); return isFinite(v) && v >= 0 && v <= max ? round1(v) : null; };
    const r = { ts: Date.now(), source: 'browser', trigger: 'manual', down_mbps: n(result.down, 100000), up_mbps: n(result.up, 100000), ping_ms: n(result.ping, 60000), jitter_ms: n(result.jitter, 60000), client: String(client || '').slice(0, 200), server: 'Linewatch (this Pi)' };
    record(r); return r;
  }

  // ---- iperf3 server, restarted if it exits ------------------------------------------------
  let iperfProc = null, iperfWanted = false, iperfBackoff = 2000, iperfState = { running: false, error: null };
  function iperfServer(on) {
    iperfWanted = on;
    if (!on) { if (iperfProc) iperfProc.kill(); iperfProc = null; iperfState = { running: false, error: null }; return; }
    if (iperfProc || process.platform === 'win32') return;
    const port = String(cfg().iperf.port || 5201);
    iperfProc = spawn('iperf3', ['-s', '-p', port], { stdio: 'ignore' });
    iperfState = { running: true, error: null, port: Number(port) };
    iperfProc.on('error', e => { iperfState = { running: false, error: e.code === 'ENOENT' ? 'iperf3 is not installed' : e.message }; });
    iperfProc.on('close', () => {
      iperfProc = null; if (iperfState.running) iperfState = { running: false, error: 'iperf3 server stopped' };
      if (iperfWanted && iperfState.error !== 'iperf3 is not installed') { setTimeout(() => iperfServer(iperfWanted), iperfBackoff); iperfBackoff = Math.min(iperfBackoff * 2, 300000); }
    });
  }

  // ---- schedule ---------------------------------------------------------------------------
  async function tick(now = Date.now()) {
    const c = cfg();
    if (busy || inQuiet(now, c.quiet.from, c.quiet.to)) return;
    const due = (src, hours) => { if (!(Number(hours) > 0)) return false; const last = db.get("SELECT MAX(ts) t FROM speedtests WHERE source=? AND trigger='schedule'", src).t || 0; return now - last >= Number(hours) * 3600000; };
    try {
      if (c.gateway.enabled && due('gateway', c.gateway.everyHours)) await runGateway('schedule');
      else if (c.pi.enabled && due('pi', c.pi.everyHours)) await runPi('schedule');
    } catch (e) { log('speed schedule: ' + e.message); }
  }

  async function tools() {
    const lib = await librespeedPath();
    const has = async (p) => p.startsWith('/') ? fs.existsSync(p) : !!(await which(p));
    return { librespeed: (await has(lib)) ? lib : null, iperf3: await which('iperf3'), iperfServer: iperfState };
  }

  return { record, importGateway, runGateway, runPi, runIperf, recordBrowser, iperfServer, tick, tools, busy: () => busy };
}

module.exports = { createSpeedtest, parseLibrespeed, parseIperf, inQuiet };
