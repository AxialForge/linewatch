'use strict';
// Guards the core / shell / bridge contract (same rule as MediaLedger):
//   every request channel in renderer/bridge-shape.js is served by the core or the web shell,
//   everything the web shell adds is either web-only or an override of a core channel,
//   and nothing is served that the bridge never calls.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..', 'src');
const { createService } = require('../src/main/service');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-svc-'));
const svc = createService({ dataDir: dir, log: () => {}, send: () => {} });
assert.ok(svc.handlers.size > 30, 'core exposes its handlers without starting');

const shape = require('../src/renderer/bridge-shape.js');
const leaves = []; (function walk(n) { for (const v of Object.values(n)) typeof v === 'string' ? leaves.push(v) : walk(v); })(shape);
const events = new Set(leaves.filter(l => l.startsWith('!')).map(l => l.slice(1)));
const requests = new Set(leaves.filter(l => !l.startsWith('!')));
const serverSrc = fs.readFileSync(path.join(root, 'server', 'server.js'), 'utf8');
const web = new Set([...serverSrc.matchAll(/(?:^\s*\[|webHandlers\.set\()'([a-zA-Z]+:[a-zA-Z]+)', /gm)].map(m => m[1]));
const served = new Set([...svc.handlers.keys(), ...web]);
for (const ch of requests) assert.ok(served.has(ch), `bridge calls ${ch} but nothing serves it`);
for (const ch of served) assert.ok(requests.has(ch), `${ch} is served but the bridge never calls it`);

// Every channel a guest or standard user may call exists.
for (const set of ['GUEST', 'STANDARD', 'SENSITIVE']) {
  const m = new RegExp(`const ${set} = new Set\\(\\[(.*?)\\]\\);`).exec(serverSrc);
  assert.ok(m, `${set} list found`);
  for (const ch of [...m[1].matchAll(/'([a-zA-Z]+:[a-zA-Z]+)'/g)].map(x => x[1])) assert.ok(served.has(ch), `${set} lists ${ch}, which nothing serves`);
}
// Events the core sends are listened for.
const coreSrc = fs.readdirSync(path.join(root, 'main')).map(f => fs.readFileSync(path.join(root, 'main', f), 'utf8')).join('\n');
for (const m of coreSrc.matchAll(/send\('([a-z]+:[a-zA-Z]+)'/g)) assert.ok(events.has(m[1]), `core sends ${m[1]} but the bridge has no listener for it`);

// The session cookie must not collide with MediaLedger's on the same host (cookies ignore the port).
assert.ok(/lw_session=/.test(fs.readFileSync(path.join(root, 'server', 'security.js'), 'utf8')) && !/ml_session/.test(fs.readFileSync(path.join(root, 'server', 'security.js'), 'utf8')), 'cookie is lw_session');

// A fresh core answers the read handlers with no UniFi key and no data.
(async () => {
  const d = svc.handlers.get('data:dashboard')();
  assert.strictEqual(d.poll.hasKey, false);
  assert.deepStrictEqual(svc.handlers.get('data:series')('24h').points, []);
  assert.deepStrictEqual(svc.handlers.get('clients:list')(), []);
  const t = await svc.handlers.get('unifi:test')({});
  assert.strictEqual(t.ok, false); assert.ok(/API key/.test(t.error));
  svc.shutdown();
  console.log(`service tests passed (${svc.handlers.size} core handlers, ${web.size} web handlers, ${events.size} events)`);
})().catch(e => { console.error(e); process.exit(1); });
