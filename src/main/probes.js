'use strict';
// Reachability and latency probes from the Pi itself, independent of UniFi: the system `ping`, TCP
// connects and HTTP GETs against a list of targets every probes.everySeconds. Each round stores one
// row per target. A target that fails two rounds in a row is logged as down (and back up on the first
// good round), so one lost packet never becomes an outage. Slow and lossy rounds are logged once per
// episode. Targets may use `$isp` as the host: the ISP's first hop as the UDM Pro reports it.
const { spawn } = require('child_process');
const net = require('net');
const http = require('http');
const https = require('https');

const isWin = process.platform === 'win32';
const r1 = (x) => (x == null || isNaN(x) ? null : Math.round(Number(x) * 10) / 10);

/**
 * Parse `ping` output (iputils on Linux, ping.exe on Windows).
 * Returns { sent, received, lossPct, rtts, min, avg, max, jitter }. Jitter is the mean change between
 * consecutive replies. Windows prints "time<1ms" for sub-millisecond replies; that counts as 0.5 ms.
 */
function parsePing(text) {
  const s = String(text || '');
  const rtts = [];
  for (const m of s.matchAll(/time([=<])\s*([\d.]+)\s*ms/gi)) rtts.push(m[1] === '<' ? Number(m[2]) / 2 : Number(m[2]));
  let sent = null, received = null, m;
  if ((m = /(\d+) packets transmitted, (\d+) (?:packets )?received/.exec(s))) { sent = Number(m[1]); received = Number(m[2]); }
  else if ((m = /Sent = (\d+), Received = (\d+)/.exec(s))) { sent = Number(m[1]); received = Number(m[2]); }
  else { sent = Math.max(rtts.length, (s.match(/^(?:Request timed out|Reply from|\d+ bytes from|From )/gm) || []).length); received = rtts.length; }
  // ping.exe counts "Destination host unreachable" replies as received; only echo replies carry a time.
  if (received > rtts.length && /unreachable/i.test(s)) received = rtts.length;
  const lossPct = sent ? Math.round((1 - received / sent) * 1000) / 10 : 100;
  const out = { sent, received, lossPct, rtts, min: null, avg: null, max: null, jitter: null };
  if (rtts.length) {
    out.min = r1(Math.min(...rtts)); out.max = r1(Math.max(...rtts)); out.avg = r1(rtts.reduce((a, b) => a + b, 0) / rtts.length);
    out.jitter = rtts.length > 1 ? r1(rtts.slice(1).reduce((a, x, i) => a + Math.abs(x - rtts[i]), 0) / (rtts.length - 1)) : 0;
  } else if ((m = /min\/avg\/max(?:\/(?:mdev|stddev))? = ([\d.]+)\/([\d.]+)\/([\d.]+)/.exec(s))) { out.min = r1(m[1]); out.avg = r1(m[2]); out.max = r1(m[3]); }
  return out;
}

const pingArgs = (host, count) => (isWin ? ['-n', String(count), '-w', '2000', host] : ['-n', '-c', String(count), '-i', '0.2', '-W', '2', host]);

/** Run `ping` and resolve with its output whatever the exit code (a lost packet exits 1). */
function runPing(host, count, timeoutMs) {
  return new Promise((resolve, reject) => {
    let p;
    try { p = spawn(isWin ? 'ping' : 'ping', pingArgs(host, count), { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(e); }
    let out = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); resolve(out); }, timeoutMs);
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
    p.on('error', e => { clearTimeout(t); reject(e.code === 'ENOENT' ? new Error('ping is not installed') : e); });
    p.on('close', () => { clearTimeout(t); resolve(out); });
  });
}

/** TCP connect: ok when the port accepts within timeoutMs; rtt is the connect time. */
function tcpProbe(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const done = (ok, error) => { try { s.destroy(); } catch { /* ignore */ } resolve({ ok, ms: ok ? r1(Number(process.hrtime.bigint() - t0) / 1e6) : null, error: error || null }); };
    const s = net.connect({ host, port: Number(port) || 80 });
    s.setTimeout(timeoutMs, () => done(false, `no answer on port ${port} in ${timeoutMs / 1000} s`));
    s.once('connect', () => done(true));
    s.once('error', e => done(false, e.code === 'ECONNREFUSED' ? `port ${port} refused the connection` : e.message));
  });
}

/** HTTP(S) GET: ok when any status arrives (a 401 or 500 still proves the server is up). Self-signed certificates are fine. */
function httpProbe(url, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    let u; try { u = new URL(/^https?:/.test(url) ? url : 'http://' + url); } catch { return resolve({ ok: false, ms: null, error: 'bad URL' }); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method: 'GET', timeout: timeoutMs, rejectUnauthorized: false, headers: { 'user-agent': 'Linewatch probe' } }, (res) => {
      const ms = r1(Number(process.hrtime.bigint() - t0) / 1e6);
      res.resume(); req.destroy();
      resolve({ ok: true, ms, status: res.statusCode, error: null });
    });
    req.on('timeout', () => req.destroy(new Error(`no answer in ${timeoutMs / 1000} s`)));
    req.on('error', e => resolve({ ok: false, ms: null, error: e.message }));
    req.end();
  });
}

/** One target → one probes row (without ts). kind: icmp | tcp | http. */
async function probeTarget(t, host, count) {
  const kind = t.kind || 'icmp';
  try {
    if (kind === 'tcp') { const r = await tcpProbe(host, t.port || 80); return { target: host, kind, ok: r.ok ? 1 : 0, rtt_ms: r.ms, rtt_min: r.ms, rtt_max: r.ms, jitter_ms: null, loss_pct: r.ok ? 0 : 100, error: r.error }; }
    if (kind === 'http') { const r = await httpProbe(t.url || (t.port ? `http://${host}:${t.port}/` : `http://${host}/`)); return { target: host, kind, ok: r.ok ? 1 : 0, rtt_ms: r.ms, rtt_min: r.ms, rtt_max: r.ms, jitter_ms: null, loss_pct: r.ok ? 0 : 100, error: r.error }; }
    const p = parsePing(await runPing(host, count, count * 2500 + 4000));
    return { target: host, kind: 'icmp', ok: p.received > 0 ? 1 : 0, rtt_ms: p.avg, rtt_min: p.min, rtt_max: p.max, jitter_ms: p.jitter, loss_pct: p.lossPct, error: p.received > 0 ? null : (p.sent ? 'no reply' : 'ping produced no output') };
  } catch (e) { return { target: host, kind, ok: 0, rtt_ms: null, rtt_min: null, rtt_max: null, jitter_ms: null, loss_pct: 100, error: e.message }; }
}

/**
 * createProbes({ db, settings, log, send, notify, resolveHost })
 *   resolveHost(host) turns `$isp` into the ISP gateway address (null when unknown yet).
 */
function createProbes({ db, settings, log, send, notify, resolveHost = (h) => h }) {
  const cfg = () => settings.get().probes || {};
  const state = new Map(); // host → { fails, status: ok|down|slow|loss, since, last }
  let timer = null, running = false, lastRound = null;

  function seed(host) {
    if (state.has(host)) return state.get(host);
    const last = db.get('SELECT * FROM probes WHERE target=? ORDER BY ts DESC LIMIT 1', host);
    const s = { fails: last && !last.ok ? 2 : 0, status: last ? (last.ok ? 'ok' : 'down') : 'ok', since: last ? last.ts : null, last: last || null };
    state.set(host, s);
    return s;
  }

  function targets() {
    const c = cfg();
    return (c.targets || []).filter(t => t && t.host && t.enabled !== false).map(t => ({ ...t, resolved: resolveHost(String(t.host).trim()) })).filter(t => t.resolved);
  }

  async function round(now = Date.now()) {
    const c = cfg();
    if (!c.enabled || running) return null;
    running = true;
    try {
      const list = targets();
      const results = await Promise.all(list.map(t => probeTarget(t, t.resolved, Math.max(1, Number(c.count) || 5))));
      const events = [];
      db.transaction(() => {
        list.forEach((t, i) => {
          const r = results[i];
          db.run('INSERT INTO probes(ts, target, kind, ok, rtt_ms, rtt_min, rtt_max, jitter_ms, loss_pct, error) VALUES(?,?,?,?,?,?,?,?,?,?)', now, r.target, r.kind, r.ok, r.rtt_ms, r.rtt_min, r.rtt_max, r.jitter_ms, r.loss_pct, r.error);
          const s = seed(r.target); const name = t.name || r.target;
          const ref = r.target;
          if (!r.ok) {
            s.fails++;
            if (s.fails >= 2 && s.status !== 'down') { s.status = 'down'; s.since = now; events.push({ source: 'probe', kind: 'down', severity: 'HIGH', title: `${name} is unreachable`, message: `${r.kind === 'icmp' ? 'ping' : r.kind.toUpperCase()} ${r.target}${t.port ? ':' + t.port : ''}: ${r.error || 'no answer'} (two rounds in a row)`, ref, detail: { name, host: r.target, kind: r.kind } }); }
          } else {
            if (s.status === 'down') { const mins = s.since ? Math.round((now - s.since) / 60000) : null; events.push({ source: 'probe', kind: 'up', severity: 'MEDIUM', title: `${name} is reachable again`, message: `${mins != null ? `unreachable for ${mins} min · ` : ''}${r.rtt_ms != null ? r.rtt_ms + ' ms' : ''}`, ref, detail: { name, host: r.target, downMinutes: mins } }); s.status = 'ok'; s.since = now; }
            s.fails = 0;
            const slow = r.rtt_ms != null && r.rtt_ms > (Number(c.rttWarnMs) || 100), lossy = r.loss_pct != null && r.loss_pct > (Number(c.lossWarnPct) || 20);
            if (slow && s.status !== 'slow') { s.status = 'slow'; events.push({ source: 'probe', kind: 'slow', severity: 'MEDIUM', title: `${name} is slow: ${r.rtt_ms} ms`, message: `round trip ${r.rtt_min}–${r.rtt_max} ms, threshold ${c.rttWarnMs} ms`, ref, detail: { name, rtt: r.rtt_ms } }); }
            else if (lossy && s.status !== 'loss') { s.status = 'loss'; events.push({ source: 'probe', kind: 'loss', severity: 'MEDIUM', title: `${name} is losing packets: ${r.loss_pct}%`, message: `${r.rtt_ms != null ? r.rtt_ms + ' ms · ' : ''}threshold ${c.lossWarnPct}%`, ref, detail: { name, loss: r.loss_pct } }); }
            else if (!slow && !lossy) s.status = 'ok';
          }
          s.last = { ...r, ts: now };
        });
        for (const e of events) db.logChange({ ts: now, ...e });
      });
      lastRound = now;
      send('probes:round', { ts: now, results: results.map((r, i) => ({ name: list[i].name || r.target, host: r.target, ok: r.ok, rtt_ms: r.rtt_ms, loss_pct: r.loss_pct })) });
      if (events.length) send('changes:new', { added: events.length, source: 'probe' });
      for (const e of events) if (e.kind === 'down' || e.kind === 'up') notify('probeDown', e.title, e.message, { host: e.ref, kind: e.kind });
      return { ts: now, results };
    } catch (e) { log('probes: ' + e.message); return null; } finally { running = false; }
  }

  /** Per target: state, the last round, 24-hour figures and the last outage. */
  function summary(now = Date.now()) {
    const day = now - 86400000;
    return targets().map(t => {
      const s = seed(t.resolved);
      const d = db.get('SELECT COUNT(*) n, SUM(ok) okn, AVG(CASE WHEN ok=1 THEN rtt_ms END) avg, MAX(rtt_max) max, AVG(loss_pct) loss, MIN(CASE WHEN ok=1 THEN rtt_min END) min FROM probes WHERE target=? AND ts >= ?', t.resolved, day) || {};
      const lastDown = db.get("SELECT ts, title, message FROM change_log WHERE source='probe' AND kind='down' AND ref=? ORDER BY ts DESC LIMIT 1", t.resolved) || null;
      return { name: t.name || t.host, host: t.host, resolved: t.resolved, kind: t.kind || 'icmp', port: t.port || null, status: s.status, since: s.since, last: s.last, availability24h: d.n ? Math.round(d.okn / d.n * 1000) / 10 : null, rounds24h: d.n || 0, avg24h: r1(d.avg), max24h: r1(d.max), min24h: r1(d.min), loss24h: r1(d.loss), lastDown };
    });
  }

  /** Bucketed history for one target: [{ t, rtt, max, loss, down }]. */
  function series(host, span, bucket, now = Date.now()) {
    // CAST: node:sqlite binds numbers as REAL, so ts / bucket would not be integer division and t would not sit on the bucket grid.
    return db.all('SELECT CAST(ts / ? AS INTEGER) * ? AS t, AVG(CASE WHEN ok=1 THEN rtt_ms END) rtt, MAX(rtt_max) max, AVG(loss_pct) loss, SUM(CASE WHEN ok=0 THEN 1 ELSE 0 END) down FROM probes WHERE target=? AND ts >= ? GROUP BY t ORDER BY t', bucket, bucket, host, now - span);
  }

  function start() { stop(); const c = cfg(); if (!c.enabled) return; setTimeout(() => round().catch(() => {}), 5000); timer = setInterval(() => round().catch(() => {}), Math.max(15, Number(c.everySeconds) || 60) * 1000); }
  function stop() { clearInterval(timer); timer = null; }

  return { round, summary, series, start, stop, targets, state: () => ({ running, lastRound, enabled: !!cfg().enabled }) };
}

module.exports = { createProbes, parsePing, tcpProbe, httpProbe, probeTarget, pingArgs };
