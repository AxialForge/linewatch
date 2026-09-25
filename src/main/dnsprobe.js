'use strict';
// DNS checks: every dns.everyMinutes, resolve a few public names through each configured resolver (the
// gateway, a public one) and record how long each answer took, or why it failed. The console's own
// static DNS records are resolved through the gateway and compared with what they are supposed to say.
//
// Public names change their answers all the time (CDNs rotate addresses), so answer changes are only
// logged for the static records; public names are watched for latency and failures. A resolver whose
// every lookup fails two rounds in a row is logged as down, and back up on the first good round.
const { Resolver } = require('dns').promises;

const r1 = (x) => (x == null || isNaN(x) ? null : Math.round(Number(x) * 10) / 10);
const validName = (n) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.?$/i.test(String(n || ''));

/** Resolve `name` through the server at `ip`. Returns { ok, ms, answers (sorted), error }. */
async function lookup(ip, name, { timeoutMs = 4000, resolverFactory = null } = {}) {
  const t0 = process.hrtime.bigint();
  try {
    const r = resolverFactory ? resolverFactory(ip) : new Resolver({ timeout: timeoutMs, tries: 1 });
    if (!resolverFactory) r.setServers([ip]);
    let answers;
    try { answers = await r.resolve4(name); }
    catch (e) { if (e.code === 'ENODATA') answers = await r.resolve6(name); else throw e; }
    return { ok: 1, ms: r1(Number(process.hrtime.bigint() - t0) / 1e6), answers: [...new Set(answers)].sort().join(','), error: null };
  } catch (e) {
    const code = e.code || e.message;
    const text = { ETIMEOUT: 'no answer', ENOTFOUND: 'name not found', ENODATA: 'no address record', ESERVFAIL: 'server failure', EREFUSED: 'refused', ECONNREFUSED: 'connection refused' }[code] || String(code);
    return { ok: 0, ms: null, answers: null, error: text };
  }
}

/**
 * createDns({ db, settings, log, send, notify, staticRecords, gatewayIp, resolverFactory })
 *   staticRecords(): [{ key, value, record_type, enabled }] from the configuration tracker (may be empty)
 *   gatewayIp(): the console's address, to pick the resolver that answers for local names
 */
function createDns({ db, settings, log, send, notify, staticRecords = () => [], gatewayIp = () => null, resolverFactory = null }) {
  const cfg = () => settings.get().dns || {};
  const lastAnswers = new Map();   // "resolver|name" → answers of the last good lookup
  const mismatched = new Set();    // "resolver|name" currently answering something other than the record says
  const resolverState = new Map(); // ip → { fails, down }
  let timer = null, running = false, lastRound = null;

  function jobs() {
    const c = cfg();
    const resolvers = (c.resolvers || []).filter(r => r && r.ip);
    const out = [];
    for (const r of resolvers) for (const n of (c.names || [])) if (validName(n)) out.push({ resolver: r, name: String(n).toLowerCase(), expect: null, kind: 'public' });
    if (c.includeStatic !== false && resolvers.length) {
      const gw = gatewayIp();
      const local = resolvers.find(r => r.ip === gw) || resolvers[0];
      for (const rec of staticRecords()) {
        if (!rec || rec.enabled === false || !validName(rec.key)) continue;
        if (!['A', 'AAAA', 'CNAME'].includes(String(rec.record_type || 'A').toUpperCase())) continue;
        out.push({ resolver: local, name: String(rec.key).toLowerCase(), expect: rec.record_type === 'CNAME' ? null : rec.value, kind: 'static' });
      }
    }
    return out;
  }

  function seedAnswers(job) {
    const k = `${job.resolver.ip}|${job.name}`;
    if (lastAnswers.has(k)) return;
    const row = db.get('SELECT answers FROM dns_probes WHERE resolver=? AND name=? AND ok=1 ORDER BY ts DESC LIMIT 1', job.resolver.ip, job.name);
    lastAnswers.set(k, row ? row.answers : null);
  }

  async function round(now = Date.now()) {
    const c = cfg();
    if (!c.enabled || running) return null;
    running = true;
    try {
      const list = jobs();
      const results = await Promise.all(list.map(j => lookup(j.resolver.ip, j.name, { resolverFactory })));
      const events = [];
      const perResolver = new Map();
      db.transaction(() => {
        list.forEach((j, i) => {
          const r = results[i];
          db.run('INSERT INTO dns_probes(ts, resolver, name, ok, ms, answers, error) VALUES(?,?,?,?,?,?,?)', now, j.resolver.ip, j.name, r.ok, r.ms, r.answers, r.error);
          const pr = perResolver.get(j.resolver.ip) || { ok: 0, fail: 0, r: j.resolver }; if (r.ok) pr.ok++; else pr.fail++; perResolver.set(j.resolver.ip, pr);
          const k = `${j.resolver.ip}|${j.name}`;
          seedAnswers(j);
          if (r.ok) {
            const prev = lastAnswers.get(k);
            if (j.kind === 'static' && prev && prev !== r.answers) events.push({ source: 'dns', kind: 'answer', severity: 'MEDIUM', title: `${j.name} now resolves to ${r.answers}`, message: `was ${prev} · via ${j.resolver.name || j.resolver.ip}`, ref: k, detail: { name: j.name, resolver: j.resolver.ip, from: prev, to: r.answers } });
            lastAnswers.set(k, r.answers);
            if (j.expect) {
              const bad = !r.answers.split(',').includes(String(j.expect));
              if (bad && !mismatched.has(k)) { mismatched.add(k); events.push({ source: 'dns', kind: 'mismatch', severity: 'HIGH', title: `${j.name} answers ${r.answers}, the console's record says ${j.expect}`, message: `via ${j.resolver.name || j.resolver.ip}`, ref: k, detail: { name: j.name, expected: j.expect, got: r.answers } }); }
              else if (!bad) mismatched.delete(k);
            }
          }
        });
        for (const [ip, pr] of perResolver) {
          const s = resolverState.get(ip) || { fails: 0, down: false };
          if (pr.ok === 0 && pr.fail > 0) { s.fails++; if (s.fails >= 2 && !s.down) { s.down = true; s.since = now; events.push({ source: 'dns', kind: 'down', severity: 'HIGH', title: `DNS ${pr.r.name || ip} is not answering`, message: `${pr.fail} lookup(s) failed via ${ip}, two rounds in a row`, ref: ip, detail: { resolver: ip } }); } }
          else { if (s.down) { events.push({ source: 'dns', kind: 'up', severity: 'MEDIUM', title: `DNS ${pr.r.name || ip} answers again`, message: s.since ? `silent for ${Math.round((now - s.since) / 60000)} min` : null, ref: ip, detail: { resolver: ip } }); s.down = false; } s.fails = 0; }
          resolverState.set(ip, s);
        }
        for (const e of events) db.logChange({ ts: now, ...e });
      });
      lastRound = now;
      send('dns:round', { ts: now, ok: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length });
      if (events.length) send('changes:new', { added: events.length, source: 'dns' });
      for (const e of events) if (e.kind !== 'answer') notify('dnsFail', e.title, e.message || '', { kind: e.kind, ref: e.ref });
      return { ts: now, results: list.map((j, i) => ({ resolver: j.resolver.ip, name: j.name, ...results[i] })) };
    } catch (e) { log('dns: ' + e.message); return null; } finally { running = false; }
  }

  /** The matrix for the page: every resolver × name with the last result, plus 24-hour figures per resolver. */
  function summary(now = Date.now()) {
    const list = jobs();
    const day = now - 86400000;
    const cells = list.map(j => {
      const last = db.get('SELECT ts, ok, ms, answers, error FROM dns_probes WHERE resolver=? AND name=? ORDER BY ts DESC LIMIT 1', j.resolver.ip, j.name) || null;
      const d = db.get('SELECT COUNT(*) n, SUM(ok) okn, AVG(CASE WHEN ok=1 THEN ms END) avg, MAX(ms) max FROM dns_probes WHERE resolver=? AND name=? AND ts >= ?', j.resolver.ip, j.name, day) || {};
      return { resolver: j.resolver.ip, resolverName: j.resolver.name || j.resolver.ip, name: j.name, kind: j.kind, expect: j.expect, last, fails24h: (d.n || 0) - (d.okn || 0), avg24h: r1(d.avg), max24h: r1(d.max), mismatch: mismatched.has(`${j.resolver.ip}|${j.name}`) };
    });
    const resolvers = [...new Map(list.map(j => [j.resolver.ip, j.resolver])).values()].map(r => {
      const s = resolverState.get(r.ip) || { down: false };
      const d = db.get('SELECT COUNT(*) n, SUM(ok) okn, AVG(CASE WHEN ok=1 THEN ms END) avg FROM dns_probes WHERE resolver=? AND ts >= ?', r.ip, day) || {};
      return { ip: r.ip, name: r.name || r.ip, down: !!s.down, lookups24h: d.n || 0, fails24h: (d.n || 0) - (d.okn || 0), avg24h: r1(d.avg) };
    });
    return { enabled: !!cfg().enabled, lastRound, resolvers, cells, changes: db.all("SELECT ts, kind, severity, title, message FROM change_log WHERE source='dns' ORDER BY ts DESC LIMIT 50") };
  }

  function series(resolver, span, bucket, now = Date.now()) {
    return db.all('SELECT CAST(ts / ? AS INTEGER) * ? AS t, AVG(CASE WHEN ok=1 THEN ms END) ms, MAX(ms) max, SUM(CASE WHEN ok=0 THEN 1 ELSE 0 END) fails, COUNT(*) n FROM dns_probes WHERE resolver=? AND ts >= ? GROUP BY t ORDER BY t', bucket, bucket, resolver, now - span);
  }

  function start() { stop(); const c = cfg(); if (!c.enabled) return; setTimeout(() => round().catch(() => {}), 15000); timer = setInterval(() => round().catch(() => {}), Math.max(1, Number(c.everyMinutes) || 5) * 60000); }
  function stop() { clearInterval(timer); timer = null; }

  return { round, summary, series, start, stop, jobs, state: () => ({ running, lastRound, enabled: !!cfg().enabled }) };
}

module.exports = { createDns, lookup, validName };
