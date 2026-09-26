#!/usr/bin/env node
'use strict';
// Linewatch web server: the core in src/main served over HTTP(S) on the LAN. Built for the same
// Raspberry Pi as MediaLedger (its own port, its own user, its own data folder); runs anywhere Node 22 does.
//
//   node src/server/server.js [--data=<dir>] [--port=8081] [--host=0.0.0.0]
//   node src/server/server.js --set-password        (create/reset the "admin" account; reads LINEWATCH_PASSWORD or prompts)
//
// Zero dependencies: node:http(s) serves src/renderer as static files, POST /api/<channel> calls a
// core handler with a JSON array of arguments, GET /api/events is a server-sent-events stream.
// /speed/down and /speed/up are the browser speed test's two ends.
//
// Access (security.js, shared with MediaLedger): accounts with admin / standard roles, optional
// guest mode, scrypt passwords, HttpOnly SameSite=Strict cookie sessions, per-IP lockout, LAN-only
// by default, TOTP for admins, re-authentication for security changes, strict CSP, audit log.
// HTTPS: put cert.pem + key.pem in <data>/tls/ (or use the Security page) and the server switches to TLS.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createService } = require('../main/service');
const { SETS, csv } = require('../main/nas');
const { createSecurity } = require('./security');
const pkg = require('../../package.json');

// ---- options -----------------------------------------------------------------------
const arg = (name, dflt) => { const a = process.argv.find(x => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : dflt; };
const dataDir = path.resolve(arg('data', process.env.LINEWATCH_DATA || (process.platform === 'win32' ? path.join(process.env.APPDATA || os.homedir(), 'Linewatch') : path.join(os.homedir(), '.local', 'share', 'linewatch'))));
const port = Number(arg('port', process.env.LINEWATCH_PORT || 8081));
const bindHost = arg('host', process.env.LINEWATCH_HOST || '0.0.0.0');
fs.mkdirSync(dataDir, { recursive: true });

const logFile = path.join(dataDir, 'linewatch.log');
const log = (...a) => { const line = `[${new Date().toISOString()}] ${a.join(' ')}\n`; try { fs.appendFileSync(logFile, line); } catch { /* ignore */ } process.stdout.write(line); };
const sec = createSecurity({ dataDir, log });

if (process.argv.includes('--set-password')) {
  const finish = (pw) => { try { sec.setPassword(pw); } catch (e) { console.error(e.message); process.exit(2); } console.log('Password for user "admin" saved; all sessions signed out.'); process.exit(0); };
  if (process.env.LINEWATCH_PASSWORD) finish(process.env.LINEWATCH_PASSWORD);
  else if (!process.stdin.isTTY) { let s = ''; process.stdin.on('data', d => { s += d; }).on('end', () => finish(s.trim())); }
  else { const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout }); rl.question('New password for user "admin": ', pw => { console.log(); rl.close(); finish(pw); }); rl._writeToOutput = s => { if (/password/i.test(s)) rl.output.write(s); }; }
  return;
}

// ---- TLS (optional) ------------------------------------------------------------------
const tlsDir = path.join(dataDir, 'tls');
let tls = null;
try { tls = { cert: fs.readFileSync(path.join(tlsDir, 'cert.pem')), key: fs.readFileSync(path.join(tlsDir, 'key.pem')) }; } catch { /* plain http */ }

// ---- core ------------------------------------------------------------------------------
const clients = new Set(); // SSE responses
const send = (channel, payload) => { const data = `data: ${JSON.stringify({ channel, payload })}\n\n`; for (const res of clients) { try { res.write(data); } catch { clients.delete(res); } } };
const svc = createService({ dataDir, log, send });

// ---- roles ---------------------------------------------------------------------------------
// Guest (no account, only when guest access is on): the dashboard and the browser speed test.
const GUEST = new Set(['app:info', 'security:me', 'data:dashboard', 'data:series', 'live:status', 'prefs:get', 'speed:list', 'speed:record']);
// Standard: every page read-only, plus their own password and card preferences.
const STANDARD = new Set([...GUEST, 'clients:list', 'clients:get', 'devices:list', 'devices:events', 'devices:detail', 'events:list', 'events:categories', 'changes:list', 'changes:counts', 'config:status', 'config:changes', 'config:objects', 'config:object', 'addresses:list', 'addresses:history', 'addresses:wan', 'probes:summary', 'probes:series', 'dns:summary', 'dns:series', 'dns:info', 'traffic:top', 'traffic:site', 'traffic:client', 'traffic:summary', 'syslog:list', 'nas:status', 'nas:exports', 'speed:tools', 'settings:get', 'sys:stats', 'db:stats', 'security:changePassword', 'prefs:set']);
// Admins: everything. These also need the password again within the last 5 minutes.
const SENSITIVE = new Set(['security:tlsEnable', 'status:rotate', 'security:changePassword', 'security:totpSetup', 'security:totpEnable', 'security:totpDisable', 'security:setOptions', 'security:revokeOthers', 'security:addUser', 'security:setRole', 'security:resetPassword', 'security:deleteUser', 'settings:replace']);
const allowed = (role, ch) => role === 'admin' || (role === 'standard' ? STANDARD.has(ch) : GUEST.has(ch));
// Settings hold secrets: the UniFi API key and the SMTP password. Everyone but admins sees them blanked.
const redactSettings = (s) => ({ ...s, unifi: { ...s.unifi, apiKey: s.unifi.apiKey ? '••••' : '' }, notify: { ...s.notify, email: { ...s.notify.email, pass: s.notify.email.pass ? '••••' : '' } }, githubToken: s.githubToken ? '••••' : '' });
// The admin form sends '••••' back for a secret it never saw; keep the stored value then.
const keepSecrets = (patch) => {
  const cur = svc.settings.get();
  if (patch && patch.unifi && patch.unifi.apiKey === '••••') patch.unifi.apiKey = cur.unifi.apiKey;
  if (patch && patch.notify && patch.notify.email && patch.notify.email.pass === '••••') patch.notify.email.pass = cur.notify.email.pass;
  if (patch && patch.githubToken === '••••') patch.githubToken = cur.githubToken;
  return patch;
};

// Handlers that only exist in the web shell. Those in CTX_HANDLERS receive { session, ip, role, req } first.
const webHandlers = new Map([
  ['app:info', async () => ({
    version: pkg.version, node: process.versions.node, web: true, https: !!tls,
    platform: `${os.type()} ${os.release()} (${os.arch()})`, hostname: os.hostname(), cpus: os.cpus().length, dataDir, logFile, dbFile: svc.db.file,
    repo: 'https://github.com/AxialForge/linewatch', db: svc.db.stats(), tools: await svc.speed.tools(),
  })],
  ['update:check', async () => {
    const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) > (y[i] || 0)) return true; if ((x[i] || 0) < (y[i] || 0)) return false; } return false; };
    try {
      const token = svc.settings.get().githubToken;
      const r = await fetch('https://api.github.com/repos/AxialForge/linewatch/releases/latest', { headers: { 'user-agent': 'linewatch-server', accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
      const latest = String((await r.json()).tag_name || '').replace(/^v/, '');
      return newer(latest, pkg.version) ? { state: 'available', version: latest, message: `Version ${latest} is available. On the Pi run: sudo linewatch-update` } : { state: 'current', version: latest, message: `You are on the latest version (${pkg.version}).` };
    } catch (e) { return { state: 'error', message: 'Could not reach GitHub: ' + e.message }; }
  }],
  ['settings:get', (ctx) => redactSettings(svc.settings.get())],
  ['settings:set', (ctx, patch) => redactSettings(svc.handlers.get('settings:set')(keepSecrets(patch)))],
  ['settings:replace', (ctx, next) => redactSettings(svc.handlers.get('settings:replace')(keepSecrets(next)))],
  // Guests see the dashboard without client names, addresses, probe targets or the event lists.
  ['data:dashboard', (ctx) => { const d = svc.handlers.get('data:dashboard')(); return ctx.role !== 'guest' ? d : { ...d, recent: [], recentChanges: [], topTalkers: [], health: d.health ? { ...d.health, wan_ip: null, wan_gateway: null, leases: [] } : null, last: d.last ? { ...d.last, wan_ip: null } : null, probes: d.probes.map(p => ({ name: p.name, status: p.status, availability24h: p.availability24h, avg24h: p.avg24h, last: p.last ? { ok: p.last.ok, rtt_ms: p.last.rtt_ms, loss_pct: p.last.loss_pct } : null })), dns: { ...d.dns, resolvers: d.dns.resolvers.map(r => ({ name: r.name, down: r.down, fails24h: r.fails24h, avg24h: r.avg24h })) }, usage: { ...d.usage, topToday: [] }, ports: { ...d.ports, downList: [] }, radios: [] }; }],
  ['speed:list', (ctx, opts) => { const r = svc.handlers.get('speed:list')(opts); return ctx.role !== 'guest' ? r : r.map(x => ({ ...x, client: null })); }],
  ['unifi:test', (ctx, cand) => svc.handlers.get('unifi:test')(cand && cand.apiKey === '••••' ? { ...cand, apiKey: svc.settings.get().unifi.apiKey } : cand)],
  ['speed:record', (ctx, result) => svc.speed.recordBrowser(result || {}, `${ctx.ip}${ctx.session ? ' · ' + ctx.session.user : ' · guest'} · ${uaShort(ctx.req.headers['user-agent'])}`)],
  // security
  ['security:me', (ctx) => ({ available: true, guest: ctx.role === 'guest', username: ctx.session ? ctx.session.user : null, role: ctx.role, guestEnabled: sec.guestEnabled(), hasUsers: sec.hasPassword() })],
  ['security:status', (ctx) => sec.status(ctx.session, { available: true, https: !!tls, proxy: proxied(ctx.req), proxyHttps: proxied(ctx.req) && requestProto(ctx.req) === 'https', port, bindHost, dataDir, checks: posture(ctx.req), opensslAvailable: hasOpenssl() })],
  // Creates a self-signed certificate for every name this Pi answers to, then exits so systemd restarts the service on HTTPS.
  ['security:tlsEnable', (ctx) => {
    if (tls) return { ok: true, already: true, port };
    if (proxied(ctx.req)) throw new Error('Requests reach Linewatch through a reverse proxy on this machine (Caddy). HTTPS belongs in the proxy; turning it on here would break the proxy connection.');
    if (!hasOpenssl()) throw new Error('openssl is not installed on this server (sudo apt install openssl)');
    fs.mkdirSync(tlsDir, { recursive: true, mode: 0o700 });
    const isIp = (h) => /^\d+(\.\d+){3}$/.test(h);
    const names = new Set(), ips = new Set();
    const hostHdr = String(ctx.req.headers.host || '').replace(/:\d+$/, '');
    for (const h of [hostHdr, os.hostname() + '.local', os.hostname()]) if (h) (isIp(h) ? ips : names).add(h.toLowerCase());
    try { const d = fs.readFileSync('/etc/linewatch-domain', 'utf8').trim(); if (d) names.add(d.toLowerCase()); } catch { /* no custom domain */ }
    for (const i of Object.values(os.networkInterfaces()).flat()) if (i && i.family === 'IPv4' && !i.internal) ips.add(i.address);
    const san = [...names].map(n => 'DNS:' + n).concat([...ips].map(i => 'IP:' + i)).join(',');
    const cn = [...names][0] || [...ips][0];
    const r = require('child_process').spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj', '/CN=' + cn, '-addext', 'subjectAltName=' + san, '-keyout', path.join(tlsDir, 'key.pem'), '-out', path.join(tlsDir, 'cert.pem')], { encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0) { try { fs.rmSync(path.join(tlsDir, 'key.pem'), { force: true }); fs.rmSync(path.join(tlsDir, 'cert.pem'), { force: true }); } catch { /* ignore */ } throw new Error('openssl failed: ' + ((r.stderr || '').trim().split('\n').pop() || (r.error && r.error.message) || 'unknown')); }
    try { fs.chmodSync(path.join(tlsDir, 'key.pem'), 0o600); fs.chmodSync(path.join(tlsDir, 'cert.pem'), 0o600); } catch { /* windows */ }
    sec.audit('tls_enabled', ctx.ip, san, ctx.session.user);
    log(`HTTPS certificate created for ${san}; restarting`);
    setTimeout(() => process.exit(0), 1500);
    return { ok: true, san, port };
  }],
  ['security:changePassword', (ctx, current, next) => { sec.changePassword(ctx.session, current, next, ctx.ip); return true; }],
  ['security:totpSetup', () => sec.totpSetup(`${os.hostname()} admin`)],
  ['security:totpEnable', (ctx, code) => sec.totpEnable(code, ctx.ip, ctx.session.user)],
  ['security:totpDisable', (ctx, password) => sec.totpDisable(ctx.session, password, ctx.ip)],
  ['security:setOptions', (ctx, opts) => { sec.setOptions(opts || {}, ctx.ip, ctx.session.user); return true; }],
  ['security:revoke', (ctx, id) => sec.revoke(id, ctx.session, ctx.ip)],
  ['security:revokeOthers', (ctx) => sec.revokeOthers(ctx.session, ctx.ip)],
  ['security:users', () => sec.listUsers()],
  ['security:addUser', (ctx, name, password, role) => sec.addUser(name, password, role, ctx.ip, ctx.session.user)],
  ['security:setRole', (ctx, name, role) => sec.setRole(name, role, ctx.ip, ctx.session.user)],
  ['security:resetPassword', (ctx, name, password) => sec.resetPassword(name, password, ctx.ip, ctx.session.user)],
  ['security:deleteUser', (ctx, name) => sec.deleteUser(name, ctx.ip, ctx.session.user)],
  ['prefs:get', (ctx) => sec.getPrefs(ctx.session ? ctx.session.user : null)],
  ['prefs:set', (ctx, patch) => { if (!ctx.session) throw new Error('Sign in to save preferences'); return sec.setPrefs(ctx.session.user, patch); }],
  ['status:info', (ctx) => { const key = sec.statusKey(false, ctx.ip, ctx.session && ctx.session.user); const host = ctx.req && ctx.req.headers.host ? ctx.req.headers.host : `${os.hostname()}.local:${port}`; return { available: true, url: `${requestProto(ctx.req)}://${host}/api/status?key=${key}` }; }],
]);
webHandlers.set('status:rotate', (ctx) => { sec.statusKey(true, ctx.ip, ctx.session.user); return webHandlers.get('status:info')(ctx); });
const CTX_HANDLERS = new Set(webHandlers.keys());
const handlers = new Map([...svc.handlers, ...webHandlers]);

const uaShort = (ua) => { const s = String(ua || ''); const b = /(Edg|Firefox|Chrome|Safari)\/[\d.]+/.exec(s); const o = /(Windows NT [\d.]+|Android [\d.]+|iPhone OS [\d_]+|Mac OS X [\d_]+|Linux)/.exec(s); return [b ? b[1].replace('Edg', 'Edge') : null, o ? o[1].replace(/_/g, '.') : null].filter(Boolean).join(' on ') || 'browser'; };
const hasOpenssl = () => { try { return require('child_process').spawnSync('openssl', ['version'], { encoding: 'utf8', timeout: 5000 }).status === 0; } catch { return false; } };

// Security posture checklist shown at the top of the Security tab.
function posture(req) {
  const st = sec.state;
  const checks = [];
  const add = (ok, name, detail, level = 'warn') => checks.push({ ok, name, detail, level: ok ? 'ok' : level });
  const viaProxy = proxied(req), proxyHttps = viaProxy && requestProto(req) === 'https';
  const admins = Object.values(st.users).filter(u => u.role === 'admin').length;
  add(admins > 0, 'Admin account', admins ? `${admins} admin, ${Object.keys(st.users).length - admins} standard user(s); scrypt-hashed in web.json` : 'Run: sudo linewatch --set-password', 'bad');
  add(st.totp.enabled, 'Two-factor codes for admins', st.totp.enabled ? 'a phone code is required at admin sign-in' : 'optional: turn on below so a leaked admin password alone is not enough');
  add(st.lanOnly, 'LAN-only access', st.lanOnly ? 'connections from outside private address ranges are refused' : 'off: any address that can reach the port may try to sign in');
  add(!st.guestEnabled, 'Guest access', st.guestEnabled ? 'on: anyone on the LAN sees the dashboard and can run the browser speed test' : 'off: every page needs an account');
  add(!!tls || proxyHttps, 'HTTPS', tls ? `serving TLS on port ${port} from <data>/tls` : proxyHttps ? 'terminated by the reverse proxy in front of Linewatch (Caddy); leave the switch below off' : viaProxy ? 'the reverse proxy passes plain HTTP; give its site block a tls directive rather than turning HTTPS on here' : 'plain HTTP: fine on a trusted LAN; turn it on below');
  if (viaProxy) add(true, 'Reverse proxy', 'requests arrive through a proxy on this machine; client addresses are read from X-Forwarded-For (trusted from loopback only)');
  add(process.getuid ? process.getuid() !== 0 : true, 'Not running as root', process.getuid && process.getuid() === 0 ? 'the service runs as root; use the installer\'s linewatch user' : 'service user has no shell and no sudo', 'bad');
  try { const m = fs.statSync(path.join(dataDir, 'web.json')).mode & 0o777; add(process.platform === 'win32' || m === 0o600, 'Secrets file permissions', `web.json mode ${m.toString(8)}`); } catch { /* none */ }
  try { const m = fs.statSync(path.join(dataDir, 'settings.json')).mode & 0o777; add(process.platform === 'win32' || m === 0o600, 'Settings file permissions', `settings.json holds the UniFi API key; mode ${m.toString(8)}`); } catch { /* none */ }
  try { const m = fs.statSync('/etc/linewatch-cifs.cred').mode & 0o777; add(m === 0o600, 'Share credentials file', `/etc/linewatch-cifs.cred mode ${m.toString(8)}, root only`); } catch { /* not the Pi install */ }
  add(st.idleMinutes > 0, 'Idle sign-out', st.idleMinutes ? `sessions end after ${st.idleMinutes} idle minutes` : 'optional: sessions last 30 days unless signed out');
  return checks;
}

// ---- http --------------------------------------------------------------------------------
const rendererDir = path.join(__dirname, '..', 'renderer');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };
const SEC_HEADERS = {
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=(), microphone=(), geolocation=()', 'cross-origin-opener-policy': 'same-origin',
  ...(tls ? { 'strict-transport-security': 'max-age=15552000' } : {}),
};
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve, reject) => { let s = ''; req.on('data', d => { s += d; if (s.length > 4 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } }); req.on('end', () => resolve(s)); req.on('error', reject); });
// Behind a reverse proxy on this machine (Caddy on the Pi), every socket is loopback; the real address
// and scheme arrive in X-Forwarded-For / X-Forwarded-Proto. Those headers are trusted only when the
// connection itself comes from loopback, so nothing on the LAN can forge them.
const socketIp = (req) => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
const isLoopback = (ip) => ip === '127.0.0.1' || ip === '::1';
const proxied = (req) => !!req && isLoopback(socketIp(req)) && !!req.headers['x-forwarded-for'];
const clientIp = (req) => { const s = socketIp(req); if (!isLoopback(s)) return s; const f = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim().replace(/^::ffff:/, ''); return f || s; };
const requestProto = (req) => (tls ? 'https' : proxied(req) && /^https$/i.test(String(req.headers['x-forwarded-proto'] || '')) ? 'https' : 'http');
const roleOf = (req) => { const session = sec.sessionOf(req.headers.cookie); return { session, role: session ? session.role : (sec.guestEnabled() ? 'guest' : null) }; };

// ---- browser speed test ----------------------------------------------------------------------
// One 4 MiB block of random bytes, written repeatedly: incompressible, and no per-request crypto cost.
const SPEED_BLOCK = crypto.randomBytes(4 * 1024 * 1024);
const SPEED_MAX = 1024 * 1024 * 1024;
function speedDown(req, res, url) {
  const total = Math.min(Math.max(Number(url.searchParams.get('bytes')) || 25e6, 1), SPEED_MAX);
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': total, 'cache-control': 'no-store', 'content-encoding': 'identity' });
  let left = total;
  const pump = () => {
    while (left > 0) {
      const n = Math.min(left, SPEED_BLOCK.length); left -= n;
      if (!res.write(n === SPEED_BLOCK.length ? SPEED_BLOCK : SPEED_BLOCK.subarray(0, n))) { res.once('drain', pump); return; }
    }
    res.end();
  };
  req.on('close', () => { left = 0; });
  pump();
}
function speedUp(req, res) {
  let n = 0; const t0 = process.hrtime.bigint();
  req.on('data', d => { n += d.length; if (n > SPEED_MAX) req.destroy(); });
  req.on('end', () => json(res, 200, { ok: true, bytes: n, serverMs: Number(process.hrtime.bigint() - t0) / 1e6 }));
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const ip = clientIp(req);
  for (const [k, v] of Object.entries(SEC_HEADERS)) res.setHeader(k, v);
  try {
    if (!sec.isAllowedIp(ip)) { sec.audit('refused_non_lan', ip, url.pathname); res.writeHead(403); return res.end('LAN only'); }
    // Read-only status JSON for Home Assistant: GET /api/status?key=<status key>. No session, LAN-only still applies.
    if (url.pathname === '/api/status') {
      if (!sec.statusOk(url.searchParams.get('key') || '')) { sec.audit('status_refused', ip, 'bad key'); return json(res, 401, { ok: false, error: 'bad key' }); }
      return json(res, 200, handlers.get('data:status')());
    }
    if (url.pathname.startsWith('/speed/')) {
      if (!roleOf(req).role) return json(res, 401, { ok: false, reason: 'login', error: 'sign in required' });
      if (url.pathname === '/speed/ping') { res.writeHead(204, { 'cache-control': 'no-store' }); return res.end(); }
      if (url.pathname === '/speed/down' && req.method === 'GET') return speedDown(req, res, url);
      if (url.pathname === '/speed/up' && req.method === 'POST') return speedUp(req, res);
      res.writeHead(404); return res.end();
    }
    if (url.pathname.startsWith('/api/')) {
      const ch = decodeURIComponent(url.pathname.slice(5));
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) { sec.audit('cross_origin_refused', ip, origin); return json(res, 403, { ok: false, error: 'cross-origin request refused' }); }
      if (req.method !== 'GET' && !/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 415, { ok: false, error: 'JSON body required' });

      if (ch === 'login' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req) || '{}');
        const r = sec.login(ip, req.headers['user-agent'], body);
        if (r.ok) { res.setHeader('Set-Cookie', sec.cookieFor(r.id, !!tls)); return json(res, 200, { ok: true, username: r.username, role: r.role }); }
        const status = { locked: 429, nopassword: 503, totp: 401, totp_bad: 401, password: 401 }[r.reason] || 401;
        return json(res, status, { ok: false, reason: r.reason, error: { locked: 'Too many failed attempts; this address is locked for 15 minutes', nopassword: 'No account exists yet. On the server run: sudo linewatch --set-password', totp: 'Enter the code from your authenticator app', totp_bad: 'Wrong code', password: 'Wrong username or password' }[r.reason] });
      }
      const { session, role } = roleOf(req);
      if (!role) return json(res, 401, { ok: false, reason: 'login', error: 'sign in required' });
      if (ch === 'logout') { if (session) { sec.logout(session, ip); res.setHeader('Set-Cookie', sec.clearCookie); } return json(res, 200, { ok: true }); }
      if (ch === 'reauth' && req.method === 'POST') { if (!session) return json(res, 401, { ok: false, reason: 'login', error: 'sign in required' }); const { password } = JSON.parse(await readBody(req) || '{}'); return sec.reauth(session, password, ip) ? json(res, 200, { ok: true }) : json(res, 401, { ok: false, reason: 'reauth_bad', error: 'Wrong password' }); }
      if (ch === 'events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.write(': connected\n\n'); clients.add(res);
        const ka = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closing */ } }, 25000);
        req.on('close', () => { clearInterval(ka); clients.delete(res); });
        return;
      }
      const fn = handlers.get(ch);
      if (!fn || req.method !== 'POST') return json(res, 404, { ok: false, error: `unknown channel ${ch}` });
      if (!allowed(role, ch)) { if (!session) return json(res, 401, { ok: false, reason: 'login', error: 'sign in required' }); sec.audit('forbidden', ip, ch, session.user); return json(res, 403, { ok: false, reason: 'forbidden', error: 'Your account is not allowed to do that' }); }
      const args = JSON.parse(await readBody(req) || '[]');
      if (!Array.isArray(args)) return json(res, 400, { ok: false, error: 'arguments must be an array' });
      if (SENSITIVE.has(ch)) { if (sec.needsReauth(session)) return json(res, 401, { ok: false, reason: 'reauth', error: 'Please re-enter your password for this action' }); sec.audit('sensitive_action', ip, ch, session.user); }
      const ctx = { session, ip, role, req };
      const result = CTX_HANDLERS.has(ch) ? await fn(ctx, ...args) : await fn(...args);
      return json(res, 200, { ok: true, result: result === undefined ? null : result });
    }

    // The public half of the self-signed certificate, for installing on phones and PCs (any signed-in session).
    if (url.pathname === '/tls/linewatch-cert.crt') {
      if (!tls || !sec.sessionOf(req.headers.cookie)) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="linewatch-cert.crt"', 'cache-control': 'no-store' });
      return fs.createReadStream(path.join(tlsDir, 'cert.pem')).pipe(res);
    }
    // Direct CSV download of one data set for a date range (any signed-in session):
    //   /csv/<set>?from=YYYY-MM-DD&to=YYYY-MM-DD   (sets: the keys of nas.SETS, plus syslog)
    if (url.pathname.startsWith('/csv/')) {
      const session = sec.sessionOf(req.headers.cookie);
      if (!session) return json(res, 401, { ok: false, reason: 'login', error: 'sign in required' });
      const key = decodeURIComponent(url.pathname.slice(5)).replace(/\.csv$/, '');
      const set = SETS[key];
      if (!set && key !== 'syslog') return json(res, 404, { ok: false, error: 'unknown data set' });
      const day = (s, dflt) => { const t = Date.parse(String(s || '') + 'T00:00:00'); return isNaN(t) ? dflt : t; };
      const to = day(url.searchParams.get('to'), Date.now()) + 86400000, from = Math.max(day(url.searchParams.get('from'), to - 8 * 86400000), to - 366 * 86400000);
      const body = key === 'syslog'
        ? svc.db.all('SELECT * FROM syslog WHERE ts >= ? AND ts < ? ORDER BY ts', from, to).map(r => `${new Date(r.ts).toISOString()} ${r.host || '-'} ${r.app || '-'}: ${r.msg}`).join('\n')
        : csv(set.rows(svc.db, from, to), set.cols);
      const name = `linewatch-${key}-${new Date(from).toISOString().slice(0, 10)}-to-${new Date(to - 1).toISOString().slice(0, 10)}.${key === 'syslog' ? 'txt' : 'csv'}`;
      res.writeHead(200, { 'content-type': key === 'syslog' ? 'text/plain; charset=utf-8' : 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' });
      return res.end(body);
    }
    // Export downloads (admin or standard session): /exports/<file.zip> from <data>/exports.
    if (url.pathname.startsWith('/exports/')) {
      const session = sec.sessionOf(req.headers.cookie);
      if (!session) { res.writeHead(401); return res.end('sign in first'); }
      const base = path.resolve(dataDir, 'exports');
      const target = path.resolve(base, decodeURIComponent(url.pathname.slice('/exports/'.length)));
      if (!target.startsWith(base + path.sep) || !target.endsWith('.zip') || !fs.existsSync(target)) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${path.basename(target)}"`, 'cache-control': 'no-store' });
      return fs.createReadStream(target).pipe(res);
    }

    // Static renderer files.
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
    const abs = path.join(rendererDir, file);
    if (!abs.startsWith(rendererDir) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(abs)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(abs).pipe(res);
  } catch (e) {
    log(`${req.method} ${url.pathname}: ${e.message}`);
    if (!res.headersSent) json(res, 500, { ok: false, error: e.message });
    else res.end();
  }
}

const server = tls ? https.createServer(tls, handle) : http.createServer(handle);
server.requestTimeout = 0;       // speed tests and exports legitimately run for minutes
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

server.listen(port, bindHost, () => {
  log(`Linewatch ${pkg.version} on ${tls ? 'https' : 'http'}://${bindHost}:${port} (data: ${dataDir}, LAN-only: ${sec.state.lanOnly}, guest: ${sec.guestEnabled()})`);
  if (!sec.hasPassword()) log('No account yet: run with --set-password to create "admin" before anyone can sign in.');
  svc.start();
});
server.on('error', (e) => { log(`cannot listen on ${bindHost}:${port}: ${e.message}`); process.exit(1); });

const stop = (sig) => { log(`${sig}: shutting down`); server.close(); for (const c of clients) { try { c.end(); } catch { /* ignore */ } } svc.shutdown(); process.exit(0); };
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
