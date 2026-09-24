'use strict';
// A small UDP syslog receiver. UniFi → Settings → CyberSecure (or Control Plane) → Integrations →
// Activity Logging (SIEM Server): server = the Pi's address, port = syslog.port (5514 by default,
// above 1024 so the unprivileged service can bind it without extra capabilities).
//
// Accepts RFC 3164 ("<13>Sep 23 10:09:48 host app[12]: text") and RFC 5424
// ("<13>1 2026-09-23T10:09:48Z host app 12 - - text"). Lines are batched into the database once a
// second so a chatty firewall rule cannot turn every packet into a disk write.
const dgram = require('dgram');

const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/** Parse one syslog datagram. `now` fills in what the sender left out (3164 has no year or zone). */
function parseSyslog(text, now = Date.now(), fromIp = null) {
  let s = String(text).replace(/[\r\n]+$/, '');
  let facility = null, severity = null;
  const pri = /^<(\d{1,3})>/.exec(s);
  if (pri) { const p = Number(pri[1]); facility = p >> 3; severity = p & 7; s = s.slice(pri[0].length); }
  // RFC 5424
  let m = /^1 (\S+) (\S+) (\S+) (\S+) (\S+) (-|\[.*?\])\s?(.*)$/s.exec(s);
  if (m) {
    const t = Date.parse(m[1]);
    return { ts: isNaN(t) ? now : t, host: m[2] === '-' ? fromIp : m[2], facility, severity, app: m[3] === '-' ? null : m[3], msg: m[7].replace(/^﻿/, '') };
  }
  // RFC 3164
  m = /^([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\S+) (.*)$/s.exec(s);
  if (m && MONTHS[m[1]] != null) {
    const n = new Date(now);
    let d = new Date(n.getFullYear(), MONTHS[m[1]], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
    if (d.getTime() - now > 86400000) d = new Date(n.getFullYear() - 1, MONTHS[m[1]], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])); // December line read in January
    let rest = m[7], app = null;
    const a = /^([^\s:[\]]+)(?:\[\d+\])?:\s?(.*)$/s.exec(rest);
    if (a) { app = a[1]; rest = a[2]; }
    return { ts: d.getTime(), host: m[6], facility, severity, app, msg: rest };
  }
  return { ts: now, host: fromIp, facility, severity, app: null, msg: s };
}

function createSyslog({ db, settings, log }) {
  let sock = null, queue = [], flushTimer = null;
  const state = { running: false, port: null, error: null, received: 0, lastAt: null };

  function flush() {
    if (!queue.length) return;
    const batch = queue; queue = [];
    try {
      db.transaction(() => { for (const r of batch) db.run('INSERT INTO syslog(ts, host, facility, severity, app, msg) VALUES(?,?,?,?,?,?)', r.ts, r.host, r.facility, r.severity, r.app, r.msg.slice(0, 4000)); });
    } catch (e) { log('syslog flush: ' + e.message); }
  }

  function start() {
    stop();
    const c = settings.get().syslog;
    if (!c.enabled) return;
    const port = Number(c.port) || 5514;
    sock = dgram.createSocket('udp4');
    sock.on('message', (buf, rinfo) => {
      state.received++; state.lastAt = Date.now();
      if (queue.length < 20000) queue.push(parseSyslog(buf.toString('utf8'), Date.now(), rinfo.address));
    });
    sock.on('error', (e) => { state.error = e.code === 'EACCES' ? `port ${port} needs privileges; use a port above 1024` : e.code === 'EADDRINUSE' ? `port ${port} is already in use` : e.message; state.running = false; log('syslog: ' + state.error); try { sock.close(); } catch { /* ignore */ } sock = null; });
    sock.bind(port, () => { state.running = true; state.port = port; state.error = null; log(`syslog: listening on udp/${port}`); });
    flushTimer = setInterval(flush, 1000);
  }
  function stop() { clearInterval(flushTimer); flushTimer = null; flush(); if (sock) { try { sock.close(); } catch { /* ignore */ } } sock = null; state.running = false; }

  return { start, stop, state };
}

module.exports = { createSyslog, parseSyslog };
