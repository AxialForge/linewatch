'use strict';
/* Renderer: hash-routed views over window.lw (webbridge.js). No frameworks; same structure as MediaLedger.
   The dashboard itself lives in dash.js (card catalog + editor); everything else is here. */
const L = window.lw;
const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');

// ---------- helpers -----------------------------------------------------------
const fmtBytes = b => { if (b == null) return ''; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let n = Number(b); while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`; };
const fmtGB = b => { if (b == null) return '—'; const n = Number(b); if (n >= 1e12) return `${(n / 1e12).toFixed(2)} TB`; if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)} GB`; if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`; return `${(n / 1e3).toFixed(0)} kB`; };
const fmtDate = ms => ms ? new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
const fmtTime = ms => ms ? new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
const fmtAgo = ms => { if (!ms) return 'never'; const d = (Date.now() - ms) / 1000; if (d < 60) return `${Math.max(0, Math.round(d))} s ago`; if (d < 5400) return Math.round(d / 60) + ' min ago'; if (d < 172800) return Math.round(d / 3600) + ' h ago'; return Math.round(d / 86400) + ' days ago'; };
const fmtIn = ms => { if (!ms) return ''; const d = (ms - Date.now()) / 1000; if (d < 0) return 'expired'; if (d < 3600) return `in ${Math.round(d / 60)} min`; if (d < 172800) return `in ${Math.round(d / 3600)} h`; return `in ${Math.round(d / 86400)} days`; };
const fmtUptime = (s) => { if (s == null) return ''; const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`; };
// Network rates are bits per second everywhere (UniFi's byte rates are converted by the server).
const mbps = (bps) => bps == null ? null : bps / 1e6;
const fmtMbps = (m, digits) => { if (m == null || isNaN(m)) return '—'; const d = digits != null ? digits : m >= 100 ? 0 : m >= 10 ? 1 : 2; return `${Number(m).toFixed(d)} Mbit/s`; };
const fmtBps = (bps) => bps == null ? '—' : bps >= 1e6 ? fmtMbps(bps / 1e6) : `${Math.round(bps / 1e3)} kbit/s`;
const fmtRate = (bps) => bps == null ? '—' : bps >= 1e6 ? (bps / 1e6).toFixed(1) + ' MB/s' : (bps / 1e3).toFixed(0) + ' kB/s'; // bytes, for the Pi's own interface
const fmtMs = (v) => v == null ? '—' : `${Math.round(Number(v) * 10) / 10} ms`;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const isAdmin = () => me.role === 'admin';
const SRC_LABEL = { gateway: 'UDM Pro', pi: 'Pi', browser: 'Browser', iperf: 'iperf3' };
const srcBadge = (s) => `<span class="srcbadge ${esc(s)}">${esc(SRC_LABEL[s] || s)}</span>`;
const store = { get: (k, d) => { try { const v = localStorage.getItem('linewatch.' + k); return v == null ? d : v; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem('linewatch.' + k, v); } catch { /* blocked */ } } };
const BAND = { ng: '2.4 GHz', na: '5 GHz', '6e': '6 GHz' };
const CHANGE_SRC = { config: 'Configuration', port: 'Switch ports', wifi: 'Wi-Fi radios', probe: 'Latency probes', dns: 'DNS', console: 'Console' };
const ipSort = (ip) => (ip || '').split('.').map(n => n.padStart(3, '0')).join('.');

let toastTimer;
function toast(msg, bad = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}
function openModal(html) { $('#modalCard').innerHTML = html; $('#modal').hidden = false; return $('#modalCard'); }
function closeModal() { $('#modal').hidden = true; }
$('#modal').addEventListener('click', e => { if (e.target === $('#modal')) closeModal(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });

// Sortable, filterable table. cols: [{key, label, num, render, sortVal, cls}]
function makeTable(rows, cols, { onRow, search, defaultSort, short } = {}) {
  let sortKey = defaultSort ? defaultSort.key : null, asc = defaultSort ? defaultSort.asc !== false : true, q = '';
  const wrap = el(`<div class="table-wrap ${short ? 'short' : ''}"></div>`);
  const render = () => {
    let data = rows;
    if (q && search) { const lq = q.toLowerCase(); data = rows.filter(r => search(r).toLowerCase().includes(lq)); }
    if (sortKey) {
      const c = cols.find(x => x.key === sortKey);
      const val = r => c.sortVal ? c.sortVal(r) : r[sortKey];
      data = [...data].sort((a, b) => { const va = val(a), vb = val(b); if (va == null && vb == null) return 0; if (va == null) return 1; if (vb == null) return -1; const r = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' }); return asc ? r : -r; });
    }
    const head = cols.map(c => `<th class="${c.num ? 'num' : ''} ${c.key === sortKey ? 'sorted' + (asc ? ' asc' : '') : ''}" data-key="${c.key}">${esc(c.label)}</th>`).join('');
    const body = data.length ? data.map((r, i) => `<tr class="${onRow ? 'clickable' : ''}" data-i="${i}">${cols.map(c => `<td class="${c.num ? 'num' : ''} ${c.cls || ''}">${c.render ? c.render(r) : esc(r[c.key])}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${cols.length}" class="empty">Nothing here.</td></tr>`;
    wrap.innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
    wrap.querySelectorAll('th').forEach(th => th.onclick = () => { const k = th.dataset.key; if (sortKey === k) asc = !asc; else { sortKey = k; asc = true; } render(); });
    if (onRow) wrap.querySelectorAll('tbody tr').forEach(tr => tr.onclick = (ev) => { if (ev.target.closest('button,a,input,select')) return; onRow(data[Number(tr.dataset.i)]); });
    wrap.dispatchEvent(new CustomEvent('count', { detail: data.length }));
  };
  render();
  return { node: wrap, setQuery: v => { q = v; render(); }, rerender: render };
}
function searchToolbar(table, total, extra = '') {
  const tb = el(`<div class="toolbar"><input type="search" placeholder="Filter…"><span class="muted small count"></span><span class="grow"></span>${extra}</div>`);
  const cnt = $('.count', tb);
  const upd = n => cnt.textContent = `${n.toLocaleString()} of ${total.toLocaleString()}`;
  upd(total);
  table.node.addEventListener('count', e => upd(e.detail));
  $('input', tb).oninput = e => table.setQuery(e.target.value);
  return tb;
}
const tile = (cls, label, value, sub = '', id = '') => `<div class="tile ${cls}" ${id ? `id="${id}"` : ''}><div class="label">${label}</div><div class="value" title="${esc(String(value).replace(/<[^>]+>/g, ''))}">${value}</div><div class="sub">${sub}</div></div>`;
const linkTile = (href, html) => `<a href="${href}" class="tilelink">${html}</a>`;
function sparkline(values, { max = null, min = 0 } = {}) {
  const v = values.filter(x => x != null);
  if (v.length < 2) return '<svg class="spark" viewBox="0 0 100 44" preserveAspectRatio="none"></svg>';
  const hi = max != null ? max : Math.max(...v) * 1.05 || 1, lo = min;
  const pts = values.map((x, i) => x == null ? null : [i / (values.length - 1) * 100, 42 - (Math.min(Math.max(x, lo), hi) - lo) / (hi - lo) * 40]).filter(Boolean);
  const d = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
  return `<svg class="spark" viewBox="0 0 100 44" preserveAspectRatio="none"><path class="fill" d="${d} L${pts[pts.length - 1][0].toFixed(1)} 44 L${pts[0][0].toFixed(1)} 44 Z"></path><path d="${d}"></path></svg>`;
}
const meter = (pct, warn = 80, bad = 92) => `<div class="meter ${pct >= bad ? 'bad' : pct >= warn ? 'warn' : ''}"><div style="width:${Math.min(100, pct || 0)}%"></div></div>`;
const RANGE_LABEL = { '6h': '6 hours', '24h': '24 hours', '7d': '7 days', '30d': '30 days', '1y': '1 year' };
const rangePicker = (cur, id = 'rangeSel') => `<select id="${id}" class="small">${Object.entries(RANGE_LABEL).map(([k, v]) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${v}</option>`).join('')}</select>`;
const COLORS = { down: 'var(--accent)', up: 'var(--accent2)', lat: 'var(--warn)', clients: 'var(--anime)', pi: 'var(--accent2)', browser: 'var(--anime)', iperf: 'var(--movie)' };
const PALETTE = ['var(--accent)', 'var(--accent2)', 'var(--warn)', 'var(--anime)', 'var(--movie)', 'var(--bad)', 'var(--tv)', 'var(--muted)'];
const sevClass = (s) => (s === 'HIGH' || s === 'CRITICAL' ? 'bad' : s === 'MEDIUM' ? 'warn' : '');
const changeBadge = (src) => `<span class="evsrc src-${esc(src)}">${esc(CHANGE_SRC[src] || src)}</span>`;
/** Align several bucketed series on one time axis so Cards.series can hover across them. */
function alignSeries(from, to, bucket, sets) {
  const t0 = Math.floor(from / bucket) * bucket;
  const ts = []; for (let t = t0; t <= to; t += bucket) ts.push(t);
  return sets.map(s => { const m = new Map(s.points.map(p => [Math.floor(p.t / bucket) * bucket, p.y])); return { name: s.name, color: s.color, points: ts.map(t => ({ t, y: m.has(t) ? m.get(t) : null })) }; });
}

// ---------- theme, account, badges ---------------------------------------------
const THEMES = [['', 'Graphite (default)'], ['midnight', 'Midnight blue'], ['obsidian', 'Obsidian'], ['forest', 'Forest'], ['rose', 'Rose quartz'], ['lavender', 'Lavender'], ['gunmetal', 'Gunmetal'], ['crimson', 'Crimson steel']];
function applyTheme(name) {
  if (name) document.documentElement.dataset.theme = name; else delete document.documentElement.dataset.theme;
  try { if (name) localStorage.setItem('linewatch.theme', name); else localStorage.removeItem('linewatch.theme'); } catch { /* storage blocked */ }
  const meta = document.querySelector('meta[name=theme-color]'); if (meta) meta.content = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#0f1115';
}
const currentTheme = () => { try { return localStorage.getItem('linewatch.theme') || ''; } catch { return ''; } };

let me = { role: 'guest', guest: true, username: null };
async function loadMe() {
  try { me = await L.security.me(); } catch { /* pre-login */ }
  document.body.classList.remove('role-admin', 'role-standard', 'role-guest');
  document.body.classList.add('role-' + (me.role || 'guest'));
  const line = $('#accountLine');
  line.innerHTML = me.guest ? `Viewing as guest · <a href="#" id="signInLink">Sign in</a>` : `Signed in as <b>${esc(me.username || '')}</b> (${me.role}) · <a href="#" id="signOutLink">Sign out</a>`;
  if ($('#signInLink')) $('#signInLink').onclick = e => { e.preventDefault(); L.signIn(); };
  if ($('#signOutLink')) $('#signOutLink').onclick = e => { e.preventDefault(); L.logout(); };
}

let liveState = { ok: null, error: null, lastPoll: null };
function paintLive() {
  const dot = $('#liveDot'), txt = $('#liveText');
  if (liveState.ok) { dot.className = 'dot ok'; txt.textContent = `UDM Pro · polled ${fmtAgo(liveState.lastPoll)}`; }
  else if (liveState.error) { dot.className = 'dot bad'; txt.textContent = 'UniFi: ' + liveState.error.slice(0, 80); }
  else { dot.className = 'dot'; txt.textContent = 'waiting for the first poll…'; }
  $('#keyPill').hidden = liveState.ok !== false;
}
async function refreshBadges() {
  try {
    const s = await L.live.status(); liveState = s.poll; paintLive();
    if (me.role === 'guest') return;
    const [clients, devices, counts] = await Promise.all([L.clients.list(), L.devices.list(), L.changes.counts()]);
    const unknown = clients.filter(c => !c.known).length; const p = $('#newCount'); p.textContent = unknown; p.hidden = !unknown;
    const off = devices.filter(d => d.state !== 1).length; const d = $('#devCount'); d.textContent = off; d.hidden = !off;
    const ch = Object.values(counts.day || {}).reduce((a, b) => a + b, 0); const cp = $('#changePill'); cp.textContent = ch; cp.hidden = !ch;
    const nas = await L.nas.status(); $('#nasPill').hidden = nas.ok || !nas.enabled;
  } catch { /* ignore */ }
}
setInterval(paintLive, 5000);

L.live.onTick(t => {
  liveState = { ...liveState, ok: true, error: null, lastPoll: t.ts }; paintLive();
  if (currentView === 'dashboard') paintLiveTiles(t);
});
L.live.onError(e => { liveState = { ...liveState, ok: false, error: e.error }; paintLive(); });
L.live.onEvents(() => { if (currentView === 'events') route(); });
L.live.onChanges(() => { if (currentView === 'changes') route(); refreshBadges(); });
L.live.onProbes(p => { if (currentView === 'probes') paintProbeTiles(p); });
L.live.onDns(() => { if (currentView === 'probes') route(); });

// Speed-test progress in the sidebar (any page).
L.speed.onProgress(p => {
  const box = $('#speedProgress'); box.hidden = !p.running && !p.error && !p.message;
  $('#speedMsg').textContent = p.error ? `${SRC_LABEL[p.source] || p.source}: ${p.error}` : `${SRC_LABEL[p.source] || p.source}: ${p.message || ''}`;
  if (!p.running) { setTimeout(() => { box.hidden = true; }, 8000); if (currentView === 'speed' || currentView === 'dashboard') route(); if (p.error) toast(p.error, true); }
});

// ---------- dashboard (dash.js) -----------------------------------------------------------
const views = {};
let dashRange = store.get('range', '24h');
function paintLiveTiles(t) {
  const set = (id, v) => { const n = document.querySelector(`#${id} .value`); if (n) n.innerHTML = v; };
  set('tDown', fmtMbps(mbps(t.rx_bps))); set('tUp', fmtMbps(mbps(t.tx_bps))); set('tLat', t.latency_ms == null ? '—' : `${t.latency_ms} ms`); set('tClients', t.clients ?? '—');
  const w = document.querySelector('#tWan .value'); if (w) w.innerHTML = t.wan_up ? '<span class="ok">Up</span>' : '<span class="bad">Down</span>';
}
views.dashboard = async () => window.Dash.render();

// ---------- speed tests ---------------------------------------------------------
let speedRunning = null;
views.speed = async () => {
  const days = Number(store.get('speedDays', '30'));
  const [list, tools, dash, settings] = await Promise.all([L.speed.list({ days }), me.role !== 'guest' ? L.speed.tools() : null, L.data.dashboard(), me.role !== 'guest' ? L.settings.get() : null]);
  const ok = list.filter(r => r.ok);
  const bySrc = (s) => ok.filter(r => r.source === s).slice().reverse();
  const last = (s) => ok.find(r => r.source === s);
  const avg = (rows, k) => rows.length ? rows.reduce((a, r) => a + (r[k] || 0), 0) / rows.length : null;
  const h = dash.health || {};
  const brLast = last('browser');
  const card = (src, title, blurb, runBtn) => { const l = last(src); const rows = bySrc(src); return `<div class="card"><h3>${title} ${l ? `<span class="right muted">${fmtAgo(l.ts)}</span>` : ''}</h3><div class="speedgauge"><div><b>${l && l.down_mbps != null ? Math.round(l.down_mbps) : '—'}</b><span>Mbit/s down</span></div><div><b>${l && l.up_mbps != null ? Math.round(l.up_mbps) : '—'}</b><span>Mbit/s up</span></div><div><b>${l && l.ping_ms != null ? l.ping_ms : '—'}</b><span>ms latency</span></div></div><p class="muted tiny" style="margin:4px 0 8px">${blurb}${rows.length > 1 ? ` · ${days}-day average ${Math.round(avg(rows, 'down_mbps'))} / ${Math.round(avg(rows, 'up_mbps'))}` : ''}</p>${runBtn}</div>`; };
  const iperfTargets = settings ? settings.speed.iperf.targets : [];
  view.innerHTML = `<h1>Speed tests</h1>
    <p class="lead">Four tests, because each one measures a different stretch of wire. The <b>UDM Pro</b> test is the one that tells you what your ISP delivers: it runs on the console, so nothing on your LAN limits it${h.wan_speed ? ` (the WAN port is linked at ${h.wan_speed.linkMbps} Mbit/s)` : ''}. The <b>Pi</b> test goes through your switches to the Pi; a Raspberry Pi 4's Ethernet tops out around 940 Mbit/s, so on a gigabit plan it reads a little lower. <b>This device</b> measures your phone or PC's own link to the Pi, Wi-Fi included. <b>iperf3</b> checks LAN wiring between the Pi and another machine.</p>
    <div class="grid2">
      ${card('gateway', 'UDM Pro (internet)', 'UniFi\'s own speed test, run on the console. Its daily scheduled run is imported automatically.', isAdmin() ? '<button class="primary" id="runGw">Run on the UDM Pro</button>' : '')}
      ${card('pi', 'Raspberry Pi (internet)', tools ? (tools.librespeed ? 'librespeed-cli on the Pi, 4 streams.' : '<span class="warn">librespeed-cli is not installed on the Pi; re-run the installer.</span>') : 'librespeed-cli on the Pi.', isAdmin() ? '<button id="runPi">Run on the Pi</button>' : '')}
      <div class="card"><h3>A device ↔ Pi ${brLast ? `<span class="right muted">last: ${fmtAgo(brLast.ts)}</span>` : ''}</h3><div class="speedgauge" id="brGauge"><div><b id="brDown">${brLast ? Math.round(brLast.down_mbps) : '—'}</b><span>Mbit/s down</span></div><div><b id="brUp">${brLast ? Math.round(brLast.up_mbps) : '—'}</b><span>Mbit/s up</span></div><div><b id="brPing">${brLast && brLast.ping_ms != null ? brLast.ping_ms : '—'}</b><span>ms latency</span></div></div><p class="muted tiny" style="margin:4px 0 8px" id="brNote">${brLast && brLast.client ? `Last run from ${esc(brLast.client)}. ` : ''}Press the button to test the device you are holding: 10 seconds each way, 4 streams. Run it on Wi-Fi in different rooms to map coverage.</p><button class="primary" id="runBr">Test this device</button></div>
      <div class="card"><h3>iperf3 (LAN)</h3>
        ${tools && tools.iperfServer ? `<p class="small">${tools.iperfServer.running ? `<span class="ok">●</span> The Pi runs an iperf3 server on port ${tools.iperfServer.port}. From any PC: <span class="mono">iperf3 -c ${esc(location.hostname)} -p ${tools.iperfServer.port} -P 4</span> (add <span class="mono">-R</span> for the other direction).` : `<span class="muted">iperf3 server: ${esc(tools.iperfServer.error || 'off (Settings → Speed tests)')}</span>`}</p>` : ''}
        ${iperfTargets.length ? `<table>${iperfTargets.map((t, i) => { const l = ok.find(r => r.source === 'iperf' && r.server === (t.name || t.host)); return `<tr><td><b>${esc(t.name || t.host)}</b><div class="muted tiny mono">${esc(t.host)}:${t.port || 5201}</div></td><td class="num">${l ? `${Math.round(l.down_mbps)} / ${Math.round(l.up_mbps)}<div class="muted tiny">${fmtAgo(l.ts)}</div>` : '—'}</td><td>${isAdmin() ? `<button class="small runIperf" data-i="${i}">Run</button>` : ''}</td></tr>`; }).join('')}</table>` : `<p class="muted small">Add machines that run <span class="mono">iperf3 -s</span> under Settings → Speed tests to test the Pi against them.</p>`}
      </div>
    </div>
    <div class="toolbar" style="margin-top:14px"><span class="muted small">History</span><select id="spDays" class="small">${[7, 30, 90, 365].map(n => `<option value="${n}" ${n === days ? 'selected' : ''}>${n} days</option>`).join('')}</select>${isAdmin() ? '<span class="grow"></span><button class="small" id="spImport">Import the UDM Pro\'s history</button>' : ''}</div>
    ${Cards.series([{ name: 'UDM Pro down', color: COLORS.down, points: bySrc('gateway').map(r => ({ t: r.ts, y: r.down_mbps })) }, { name: 'UDM Pro up', color: COLORS.up, points: bySrc('gateway').map(r => ({ t: r.ts, y: r.up_mbps })) }], 'Internet speed (UDM Pro)', { fmt: v => fmtMbps(v, 0), empty: 'No gateway tests in this period' })}
    <div id="spTable" style="margin-top:12px"></div>`;
  const cols = [
    { key: 'ts', label: 'When', render: r => fmtDate(r.ts), sortVal: r => r.ts },
    { key: 'source', label: 'Test', render: r => srcBadge(r.source) + (r.trigger === 'schedule' ? ' <span class="muted tiny">scheduled</span>' : r.trigger === 'unifi' ? ' <span class="muted tiny">UniFi schedule</span>' : '') },
    { key: 'down_mbps', label: 'Down', num: true, render: r => r.ok ? fmtMbps(r.down_mbps, 0) : '' },
    { key: 'up_mbps', label: 'Up', num: true, render: r => r.ok ? fmtMbps(r.up_mbps, 0) : '' },
    { key: 'ping_ms', label: 'Latency', num: true, render: r => r.ping_ms != null ? `${r.ping_ms} ms` : '' },
    { key: 'server', label: 'Server / device', cls: 'wrap', render: r => r.ok ? esc(r.client || r.server || '') : `<span class="bad">${esc(r.error || 'failed')}</span>` },
  ];
  const t = makeTable(list.filter(r => r.ok || r.source !== 'gateway' || r.trigger !== 'unifi'), cols, { defaultSort: { key: 'ts', asc: false }, search: r => `${r.source} ${r.server || ''} ${r.client || ''} ${r.error || ''}` });
  $('#spTable').append(searchToolbar(t, list.length), t.node);
  $('#spDays').onchange = e => { store.set('speedDays', e.target.value); views.speed(); };
  const run = (btn, fn, label) => async () => { btn.disabled = true; btn.textContent = 'Running…'; try { const r = await fn(); if (r && r.ok === 0) toast(`${label}: ${r.error}`, true); else if (r) toast(`${label}: ${Math.round(r.down_mbps)} down / ${Math.round(r.up_mbps)} up Mbit/s`); } catch (e) { toast(e.message, true); } views.speed(); };
  if ($('#runGw')) $('#runGw').onclick = run($('#runGw'), () => L.speed.runGateway(), 'UDM Pro');
  if ($('#runPi')) $('#runPi').onclick = run($('#runPi'), () => L.speed.runPi(), 'Pi');
  document.querySelectorAll('.runIperf').forEach(b => { b.onclick = run(b, () => L.speed.runIperf(Number(b.dataset.i)), 'iperf3'); });
  if ($('#spImport')) $('#spImport').onclick = async () => { try { const n = await L.speed.import(); toast(`${n} new test(s) imported`); views.speed(); } catch (e) { toast(e.message, true); } };
  $('#runBr').onclick = () => runBrowserTest($('#runBr'));
};
async function runBrowserTest(btn) {
  if (speedRunning) return;
  speedRunning = true; btn.disabled = true; btn.textContent = 'Testing…';
  const setv = (id, v) => { const n = $('#' + id); if (n) n.textContent = v; };
  try {
    const r = await window.SpeedClient.run(p => {
      if (p.ping != null) setv('brPing', Math.round(p.ping));
      if (p.phase === 'download' && p.mbps != null) setv('brDown', Math.round(p.mbps));
      if (p.phase === 'upload') { if (p.down != null) setv('brDown', Math.round(p.down)); if (p.mbps != null) setv('brUp', Math.round(p.mbps)); }
      setv('brNote', p.phase === 'ping' ? 'Measuring latency…' : p.phase === 'download' ? 'Measuring download…' : 'Measuring upload…');
    });
    await L.speed.record(r);
    toast(`This device: ${Math.round(r.down)} down / ${Math.round(r.up)} up Mbit/s, ${r.ping} ms`);
    views.speed();
  } catch (e) { toast('Browser test failed: ' + e.message, true); btn.disabled = false; btn.textContent = 'Test this device'; }
  finally { speedRunning = null; }
}
$('#topSpeed').onclick = () => { location.hash = '#speed'; };

// ---------- internet --------------------------------------------------------------
views.internet = async () => {
  const [d, s, ev] = await Promise.all([L.data.dashboard(), L.data.series('7d'), me.role !== 'guest' ? L.events.list({ sources: ['internet'], from: Date.now() - 365 * 86400000, limit: 300 }) : []]);
  const h = d.health || {};
  const downs = ev.filter(e => e.key === 'down');
  const u = d.usage || {};
  view.innerHTML = `<h1>Internet</h1>
    <div class="tiles">
      ${tile(h.wan_up === 0 ? 'badt' : 'okt', 'WAN', h.wan_up == null ? '—' : h.wan_up ? 'Up' : 'Down', esc(h.isp || ''))}
      ${tile('', 'Availability (7 days)', d.availability7d == null ? '—' : `${d.availability7d}%`, `${d.outages7d} outage${d.outages7d === 1 ? '' : 's'} logged`)}
      ${tile('', 'Latency', h.latency_ms == null ? '—' : `${h.latency_ms} ms`, `${h.drops ?? 0} drop(s) reported by UniFi`)}
      ${tile('', 'WAN link', h.wan_speed ? `${h.wan_speed.linkMbps} Mbit/s` : '—', h.wan_speed ? `port ${esc(h.wan_speed.port || '')}${h.wan_speed.fullDuplex ? ', full duplex' : ''}` : '')}
      ${me.role !== 'guest' ? tile('', 'Public address', h.wan_ip ? `<span class="mono" style="font-size:16px">${esc(h.wan_ip)}</span>` : '—', h.wan_gateway ? `ISP gateway ${esc(h.wan_gateway)}` : 'as the UDM Pro sees it') : ''}
      ${tile('', 'Gateway', h.gw ? esc(h.gw.model || 'UDM Pro') : '—', h.gw ? `up ${fmtUptime(h.gw.uptime)} · ${esc(h.gw.version || '')}` : '')}
      ${u.today ? linkTile('#usage', tile('', 'Data today', `↓ ${fmtGB(u.today.down)}`, `↑ ${fmtGB(u.today.up)} · this month ↓ ${fmtGB(u.month && u.month.down)}`)) : ''}
    </div>
    <div class="grid2">
      ${Cards.series([{ name: 'Average', color: COLORS.lat, points: s.points.map(p => ({ t: p.t, y: p.lat })) }, { name: 'Worst', color: 'var(--bad)', points: s.points.map(p => ({ t: p.t, y: p.lat_max })) }], 'Latency, 7 days', { fmt: v => `${Math.round(v)} ms`, from: s.from, to: s.to, marks: s.points.filter(p => p.down > 0).map(p => ({ t: p.t, t2: p.t + s.bucket, tip: 'WAN down' })) })}
      <div class="card"><h3>UniFi WAN monitors</h3><table>${(h.monitors || []).map(m => `<tr><td>${esc(m.target)} <span class="muted tiny">${esc(m.type)}</span></td><td class="num">${m.latency ?? '—'} ms</td><td class="num">${m.availability ?? '—'}%</td></tr>`).join('') || '<tr><td class="muted">No monitors reported.</td></tr>'}</table><p class="muted tiny" style="margin:6px 0 0">The console pings these targets continuously; availability is its own figure. Linewatch's own probes from the Pi are on the <a href="#probes">Latency &amp; DNS</a> page.</p></div>
    </div>
    ${me.role !== 'guest' ? `<h2>Outages and changes (12 months)</h2><div class="card"><table><thead><tr><th>When</th><th>What</th><th>Detail</th></tr></thead><tbody>${ev.map(e => `<tr><td class="nowrap">${fmtDate(e.ts)}</td><td class="${e.key === 'down' ? 'bad' : e.key === 'up' ? 'ok' : ''}">${esc(e.title)}</td><td class="muted">${esc(e.message)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">No outages recorded. Linewatch logs one whenever the UDM Pro reports the WAN down.</td></tr>'}</tbody></table><p class="muted tiny" style="margin:6px 0 0">${downs.length} outage(s) in this list. Outages shorter than the poll interval can slip between two polls; the UniFi system log on the Events page has the console's own record.</p></div>` : ''}`;
};

// ---------- latency & DNS ----------------------------------------------------------------
let probeRange = store.get('probeRange', '24h');
function paintProbeTiles(p) {
  for (const r of p.results || []) { const n = document.querySelector(`[data-probe="${CSS.escape(r.host)}"] .value`); if (n) n.innerHTML = r.ok ? fmtMs(r.rtt_ms) : '<span class="bad">no answer</span>'; }
}
views.probes = async () => {
  const [sum, dnsSum, info] = await Promise.all([L.probes.summary(), L.dns.summary(), me.role !== 'guest' ? L.dns.info() : null]);
  const series = await Promise.all(sum.map(t => L.probes.series(t.resolved, probeRange)));
  const from = series[0] ? series[0].from : Date.now() - 86400000, to = series[0] ? series[0].to : Date.now(), bucket = series[0] ? series[0].bucket : 300000;
  const sets = alignSeries(from, to, bucket, series.map((s, i) => ({ name: sum[i].name, color: PALETTE[i % PALETTE.length], points: s.points.map(p => ({ t: p.t, y: p.rtt })) })));
  const lossSets = alignSeries(from, to, bucket, series.map((s, i) => ({ name: sum[i].name, color: PALETTE[i % PALETTE.length], points: s.points.map(p => ({ t: p.t, y: p.loss })) })));
  const outages = me.role !== 'guest' ? await L.changes.list({ sources: ['probe'], from: Date.now() - 30 * 86400000, limit: 200 }) : [];
  const stCls = (t) => t.status === 'down' ? 'badt' : t.status === 'slow' || t.status === 'loss' ? 'warnt' : 'okt';
  view.innerHTML = `<h1>Latency &amp; DNS</h1>
    <p class="lead">Linewatch's own checks from the Pi, independent of what the UDM Pro reports: a ping (or a TCP or HTTP connection) to each target every minute, and DNS lookups through each resolver every few minutes. A target has to fail two rounds in a row before it counts as unreachable.</p>
    <div class="tiles">${sum.map(t => `<div class="tile ${stCls(t)}" data-probe="${esc(t.resolved)}"><div class="label">${esc(t.name)} <span class="muted">· ${esc(t.kind === 'icmp' ? 'ping' : t.kind.toUpperCase())}${t.port ? ':' + t.port : ''}</span></div><div class="value">${t.last ? (t.last.ok ? fmtMs(t.last.rtt_ms) : '<span class="bad">no answer</span>') : '—'}</div><div class="sub">${t.availability24h != null ? `${t.availability24h}% up (24 h)` : 'no rounds yet'}${t.avg24h != null ? ` · avg ${fmtMs(t.avg24h)} · max ${fmtMs(t.max24h)}` : ''}${t.loss24h ? ` · loss ${Math.round(t.loss24h)}%` : ''}${t.status === 'down' && t.since ? ` · down since ${fmtTime(t.since)}` : ''}</div></div>`).join('') || '<div class="card muted">No probe targets. Add some under Settings → Latency probes.</div>'}</div>
    <div class="toolbar" style="margin-top:6px"><span class="muted small">History</span>${rangePicker(probeRange, 'prRange')}${isAdmin() ? '<span class="grow"></span><button class="small" id="prRun">Run a round now</button>' : ''}</div>
    <div class="grid2">
      ${Cards.series(sets, 'Round trip time', { fmt: v => fmtMs(v), from, to, empty: 'No probe results yet' })}
      ${Cards.series(lossSets, 'Packet loss', { fmt: v => `${Math.round(v)}%`, from, to, yMax: 100, empty: 'No probe results yet' })}
    </div>
    ${me.role !== 'guest' ? `<h2>Outages and slow spells (30 days)</h2><div class="card"><table><thead><tr><th>When</th><th>What</th><th>Detail</th></tr></thead><tbody>${outages.map(e => `<tr><td class="nowrap muted">${fmtTime(e.ts)}</td><td class="${sevClass(e.severity)}">${esc(e.title)}</td><td class="muted wrap">${esc((e.message || '').split('\n')[0])}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">Nothing logged: every target answered every round.</td></tr>'}</tbody></table></div>` : ''}

    <h2>DNS</h2>
    <div class="tiles">${dnsSum.resolvers.map(r => tile(r.down ? 'badt' : r.fails24h ? 'warnt' : 'okt', `${esc(r.name)} <span class="muted mono">${esc(r.ip || '')}</span>`, r.down ? '<span class="bad">not answering</span>' : fmtMs(r.avg24h), `${r.lookups24h} lookups in 24 h · ${r.fails24h} failed`)).join('') || '<div class="card muted">No resolvers configured.</div>'}</div>
    <div class="grid2">
      <div class="card"><h3>Lookups <span class="right muted">${dnsSum.lastRound ? 'last round ' + fmtAgo(dnsSum.lastRound) : ''}</span></h3>
        <table><thead><tr><th>Name</th>${dnsSum.resolvers.map(r => `<th>${esc(r.name)}</th>`).join('')}</tr></thead><tbody>
        ${[...new Set(dnsSum.cells.map(c => c.name))].map(name => { const cells = dnsSum.cells.filter(c => c.name === name); const st = cells[0]; return `<tr><td>${esc(name)}${st.kind === 'static' ? ` <span class="badge" title="one of the console's own DNS records">static</span>` : ''}${st.expect ? `<div class="muted tiny">should be ${esc(st.expect)}</div>` : ''}</td>${dnsSum.resolvers.map(r => { const c = cells.find(x => x.resolver === r.ip); if (!c) return '<td class="muted">—</td>'; const l = c.last; return `<td class="${c.mismatch ? 'bad' : l && !l.ok ? 'bad' : ''}" data-tip="${esc(l ? (l.ok ? `${l.answers} · ${fmtAgo(l.ts)}` : `${l.error} · ${fmtAgo(l.ts)}`) : 'no lookup yet')}">${l ? (l.ok ? fmtMs(l.ms) : esc(l.error || 'failed')) : '—'}${c.mismatch ? ' <span class="badge bad">wrong</span>' : ''}${c.fails24h ? `<div class="muted tiny">${c.fails24h} failed / 24 h</div>` : ''}</td>`; }).join('')}</tr>`; }).join('') || '<tr><td class="muted">Nothing yet.</td></tr>'}
        </tbody></table><p class="muted tiny" style="margin:6px 0 0">Hover a cell for the answer. Public names change their answers all the time, so only the static records are checked against an expected value.</p></div>
      ${info ? `<div class="card"><h3>How the console handles DNS</h3><table class="kv">
        <tr><td>DNS over HTTPS</td><td>${esc(info.doh.state)}${info.doh.servers.length ? ' · ' + esc(info.doh.servers.join(', ')) : ''}${info.doh.custom.length ? ' · custom: ' + esc(info.doh.custom.map(c => c.server_name || c.url || c).join(', ')) : ''}</td></tr>
        <tr><td>Ad blocking</td><td>${info.adBlocking ? 'on' : 'off'}</td></tr>
        <tr><td>DNS filtering</td><td>${info.dnsFiltering ? esc(String(info.dnsFiltering)) : 'off'}${info.dnsFilters ? ` · ${info.dnsFilters} filter(s)` : ''}</td></tr>
        <tr><td>Verification server</td><td>${info.verification && info.verification.primary_dns_server ? esc(info.verification.primary_dns_server) : '—'}</td></tr>
        ${info.networks.filter(n => n.purpose === 'wan').map(n => `<tr><td>${esc(n.name)} DNS</td><td>${n.wanDns && n.wanDns.servers.length ? esc(n.wanDns.servers.join(', ')) : `from the ISP (${esc(n.wanDns ? n.wanDns.preference : 'auto')})`}</td></tr>`).join('')}
        ${info.networks.filter(n => n.purpose !== 'wan' && n.dhcp).map(n => `<tr><td>${esc(n.name)} clients use</td><td>${n.dnsFromGateway ? 'the gateway' : esc(n.dns.join(', ') || '—')}${n.domain ? ` · domain ${esc(n.domain)}` : ''}</td></tr>`).join('')}
        <tr><td>Static records</td><td>${info.records.length ? info.records.map(r => `<div class="mono">${esc(r.key)} → ${esc(r.value)}${r.enabled === false ? ' <span class="muted">(off)</span>' : ''}</div>`).join('') : 'none'}</td></tr>
      </table><p class="muted tiny" style="margin:6px 0 0">From the console's configuration, refreshed by the configuration tracker. Changes to any of it show up on the <a href="#changes">Changes</a> page.</p></div>` : ''}
    </div>
    ${dnsSum.changes.length ? `<h2>Recent DNS events</h2><div class="card"><table>${dnsSum.changes.slice(0, 30).map(e => `<tr><td class="nowrap muted">${fmtTime(e.ts)}</td><td class="${sevClass(e.severity)} wrap">${esc(e.title)}<div class="muted tiny">${esc(e.message || '')}</div></td></tr>`).join('')}</table></div>` : ''}`;
  $('#prRange').onchange = e => { probeRange = e.target.value; store.set('probeRange', probeRange); views.probes(); };
  if ($('#prRun')) $('#prRun').onclick = async () => { $('#prRun').disabled = true; try { await Promise.all([L.probes.run(), L.dns.run()]); toast('Round finished'); views.probes(); } catch (e) { toast(e.message, true); } };
};

// ---------- clients ---------------------------------------------------------------
views.clients = async (mac) => {
  if (mac) return clientView(mac);
  const list = await L.clients.list();
  const filter = store.get('clientFilter', 'online');
  const F = { online: ['Online', c => c.online], new: ['Not yet known', c => !c.known], wired: ['Wired', c => c.online && c.is_wired], wifi: ['Wi-Fi', c => c.online && !c.is_wired], all: ['Everything ever seen', () => true] };
  const rows = list.filter(F[filter] ? F[filter][1] : F.online[1]);
  const unknown = list.filter(c => !c.known).length;
  view.innerHTML = `<h1>Clients</h1>
    <p class="lead">Every device the UDM Pro has seen, keyed by MAC address. Phones use a private Wi-Fi address per network (shown as <i>private MAC</i>); if a phone forgets the network it comes back as a new device. Mark devices you recognise as known and the Clients badge only counts strangers.</p>
    <div class="tiles compact">${tile('', 'Online', list.filter(c => c.online).length, `${list.filter(c => c.online && c.is_wired).length} wired`)}${tile(unknown ? 'warnt' : 'okt', 'Not yet known', unknown, 'never marked as known')}${tile('', 'Ever seen', list.length, '')}</div>
    <div class="toolbar">${Object.entries(F).map(([k, [lab]]) => `<button class="small ${k === filter ? 'primary' : ''} cf" data-f="${k}">${lab}</button>`).join('')}<span class="grow"></span>${isAdmin() && unknown ? `<button class="small" id="allKnown">Mark all ${unknown} as known</button>` : ''}</div>
    <div id="clTable"></div>`;
  const cols = [
    { key: 'online', label: '', render: c => `<span class="dot ${c.online ? 'ok' : ''}" title="${c.online ? 'online' : 'offline'}"></span>`, sortVal: c => c.online ? 0 : 1 },
    { key: 'name', label: 'Name', cls: 'wrap', render: c => `<b>${esc(c.name || c.hostname || '(no name)')}</b>${c.known ? '' : ' <span class="badge warn">new</span>'}${/^[0-9a-f][26ae]/i.test(c.mac) ? ' <span class="badge" title="locally administered address">private MAC</span>' : ''}<span class="sub mono">${esc(c.mac)}</span>`, sortVal: c => (c.name || c.hostname || 'zzz').toLowerCase() },
    { key: 'vendor', label: 'Vendor' },
    { key: 'ip', label: 'Address', cls: 'mono', render: c => `${esc(c.ip || '')}${c.fixed_ip ? ' <span class="badge" title="fixed address">fixed</span>' : ''}`, sortVal: c => ipSort(c.ip) },
    { key: 'uplink', label: 'Connection', cls: 'wrap', render: c => `${c.is_wired ? 'wired' : 'Wi-Fi'}${c.uplink ? `<span class="sub">${esc(c.uplink)}${c.is_wired && c.sw_port ? ' port ' + c.sw_port : ''}${!c.is_wired && c.signal != null && c.online ? ` · ${c.signal} dBm` : ''}</span>` : ''}` },
    { key: 'rate', label: 'Now ↓ / ↑', num: true, render: c => c.live ? `${fmtBps(c.live.tx_bps)}<span class="sub">${fmtBps(c.live.rx_bps)}</span>` : '', sortVal: c => c.live ? (c.live.tx_bps || 0) + (c.live.rx_bps || 0) : -1 },
    { key: 'usage', label: '7 days ↓ / ↑', num: true, render: c => c.usage7d ? `${fmtGB(c.usage7d.down)}<span class="sub">${fmtGB(c.usage7d.up)}</span>` : '', sortVal: c => c.usage7d ? (c.usage7d.down || 0) + (c.usage7d.up || 0) : -1 },
    { key: 'joins7d', label: 'Joins 7 d', num: true },
    { key: 'first_seen', label: 'First seen', render: c => fmtDate(c.first_seen), sortVal: c => c.first_seen },
    { key: 'last_seen', label: 'Last seen', render: c => c.online ? '<span class="ok">now</span>' : fmtAgo(c.last_seen), sortVal: c => c.last_seen },
  ];
  const t = makeTable(rows, cols, { defaultSort: { key: 'name', asc: true }, search: c => `${c.name || ''} ${c.hostname || ''} ${c.vendor || ''} ${c.ip || ''} ${c.mac} ${c.uplink || ''} ${c.note || ''}`, onRow: c => { location.hash = '#clients/' + encodeURIComponent(c.mac); } });
  $('#clTable').append(searchToolbar(t, rows.length), t.node);
  document.querySelectorAll('.cf').forEach(b => { b.onclick = () => { store.set('clientFilter', b.dataset.f); views.clients(); }; });
  if ($('#allKnown')) $('#allKnown').onclick = async () => { if (!confirm(`Mark all ${unknown} devices as known?`)) return; await L.clients.markAllKnown(); toast('All marked as known'); refreshBadges(); views.clients(); };
};
async function clientView(mac) {
  const c = await L.clients.get(mac);
  if (!c) { view.innerHTML = '<div class="empty">No such client.</div>'; return; }
  const lv = c.live || {};
  const KIND = { new: ['warn', 'First seen'], join: ['ok', 'Connected'], leave: ['', 'Disconnected'], ip: ['', 'Address changed'], roam: ['', 'Moved'] };
  const tr = c.traffic || { days: [], hours: [], total30: {} };
  const dayLabel = (ms) => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
  view.innerHTML = `<div class="detail-head"><span class="back" onclick="history.back()">← Clients</span><h1>${esc(c.name || c.hostname || c.mac)}</h1>${c.online ? '<span class="badge ok">online</span>' : `<span class="badge">offline · ${fmtAgo(c.last_seen)}</span>`}${c.known ? '' : '<span class="badge warn">not yet known</span>'}${c.fixed_ip ? '<span class="badge">fixed address</span>' : ''}</div>
    <div class="grid2">
      <div class="card"><table class="kv">
        <tr><td>MAC</td><td class="mono">${esc(c.mac)}${/^[0-9a-f][26ae]/i.test(c.mac) ? ' <span class="muted">(private address)</span>' : ''}</td></tr>
        <tr><td>Hostname</td><td>${esc(c.hostname || '—')}</td></tr><tr><td>Vendor</td><td>${esc(c.vendor || '—')}${c.os_name ? ` · ${esc(c.os_name)}` : ''}</td></tr>
        <tr><td>Address</td><td class="mono">${esc(c.ip || '—')}${c.lease_end && !c.fixed_ip ? ` <span class="muted">(lease ends ${fmtIn(c.lease_end)})</span>` : ''}</td></tr><tr><td>Network</td><td>${esc(c.network || '—')}</td></tr>
        <tr><td>Connection</td><td>${c.is_wired ? 'wired' : 'Wi-Fi'}${c.uplink ? ' · ' + esc(c.uplink) : ''}${c.is_wired && c.sw_port ? ` port ${c.sw_port}` : ''}${!c.is_wired && c.signal != null ? ` · ${c.signal} dBm` : ''}</td></tr>
        <tr><td>First seen</td><td>${fmtDate(c.first_seen)}</td></tr><tr><td>Last seen</td><td>${c.online ? 'now' : fmtDate(c.last_seen)}</td></tr>
        ${c.live ? `<tr><td>Right now</td><td>↓ ${fmtBps(lv.tx_bps)} · ↑ ${fmtBps(lv.rx_bps)}${lv.signal != null ? ` · signal ${lv.signal} dBm` : ''}${lv.channel ? ` · channel ${lv.channel}` : ''}${lv.rate_mbps ? ` · link ${lv.rate_mbps} Mbit/s` : ''}${lv.satisfaction != null ? ` · UniFi experience ${lv.satisfaction}%` : ''}${lv.uptime ? ` · connected ${fmtUptime(lv.uptime)}` : ''}</td></tr>` : ''}
        ${c.config && c.config.json ? `<tr><td>Console settings</td><td>${c.config.json.use_fixedip ? `fixed address ${esc(c.config.json.fixed_ip)}` : ''}${c.config.json.local_dns_record_enabled ? ` · DNS name ${esc(c.config.json.local_dns_record)}` : ''}${c.config.json.blocked ? ' · <span class="bad">blocked</span>' : ''}</td></tr>` : ''}
      </table>
      ${isAdmin() ? `<div class="field" style="margin-top:10px"><label>Note</label><input type="text" id="clNote" value="${esc(c.note || '')}" placeholder="whose it is, where it lives"></div><div class="inline"><button id="clSave">Save note</button><label class="inline"><input type="checkbox" id="clKnown" ${c.known ? 'checked' : ''}> Known device</label></div>` : c.note ? `<p class="muted">${esc(c.note)}</p>` : ''}</div>
      <div class="card"><h3>Connections</h3><div class="table-wrap short" style="border:0"><table>${c.events.map(e => `<tr><td class="nowrap muted">${fmtTime(e.ts)}</td><td class="${(KIND[e.kind] || [''])[0]}">${(KIND[e.kind] || ['', e.kind])[1]}</td><td class="muted tiny">${esc(e.detail || '')}</td></tr>`).join('') || '<tr><td class="muted">None yet.</td></tr>'}</table></div></div>
    </div>
    <div class="grid2" style="margin-top:14px">
      ${Cards.columns(tr.days.map(d => ({ x: dayLabel(d.day), values: [d.down, d.up] })), 'Data usage, 30 days', { sets: [{ name: 'Download', color: COLORS.down }, { name: 'Upload', color: COLORS.up }], fmt: fmtGB, note: tr.total30 && tr.total30.down != null ? `30 days: ↓ ${fmtGB(tr.total30.down)} · ↑ ${fmtGB(tr.total30.up)}` : '', empty: 'No usage figures yet (they arrive hourly from the console)' })}
      <div class="card"><h3>Addresses held</h3><table><thead><tr><th>Address</th><th>First</th><th>Last</th></tr></thead><tbody>${(c.addresses || []).map(a => `<tr><td class="mono">${esc(a.ip)}${a.ip === c.ip && c.online ? ' <span class="badge ok">now</span>' : ''}</td><td class="muted">${fmtDate(a.first_seen)}</td><td class="muted">${fmtDate(a.last_seen)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">None recorded yet.</td></tr>'}</tbody></table></div>
    </div>
    <h2>UniFi system log for this device</h2>
    <div class="card"><table>${c.unifi.map(e => `<tr><td class="nowrap muted">${fmtTime(e.ts)}</td><td class="wrap">${esc(e.title)}<div class="muted tiny wrap">${esc(e.message)}</div></td></tr>`).join('') || '<tr><td class="muted">No entries.</td></tr>'}</table></div>`;
  if ($('#clSave')) $('#clSave').onclick = async () => { await L.clients.setNote(c.mac, $('#clNote').value); toast('Note saved'); };
  if ($('#clKnown')) $('#clKnown').onchange = async (e) => { await L.clients.setKnown(c.mac, e.target.checked); refreshBadges(); };
}

// ---------- addresses (the IP table) --------------------------------------------------------
views.addresses = async () => {
  const [a, wan] = await Promise.all([L.addresses.list(), L.addresses.wan()]);
  const filter = store.get('addrFilter', 'all');
  const F = { all: ['Everything', () => true], online: ['In use now', r => r.online], fixed: ['Fixed', r => r.fixed], conflicts: ['Conflicts', r => r.conflict], offline: ['Not in use', r => !r.online] };
  const rows = a.list.filter(F[filter] ? F[filter][1] : F.all[1]);
  view.innerHTML = `<h1>Addresses</h1>
    <p class="lead">Every address Linewatch has seen a device use, who has it now, who had it before, and how full each DHCP pool is. Fixed addresses come from the console's client settings; the rest are DHCP leases.</p>
    <div class="tiles">
      ${a.pools.map(p => tile(p.size && p.used / p.size >= 0.9 ? 'badt' : p.size && p.used / p.size >= 0.75 ? 'warnt' : '', `${esc(p.name)} pool`, `${p.used} / ${p.size}`, `${esc(p.start)} – ${esc(p.stop)}${p.leaseSeconds ? ` · ${Math.round(p.leaseSeconds / 3600)} h leases` : ''}${p.seen > p.used ? ` · ${p.seen} addresses seen` : ''}`)).join('')}
      ${tile('', 'In use now', a.counts.online, `${a.counts.total} addresses seen in total`)}
      ${tile('', 'Fixed addresses', a.counts.fixed, 'reserved on the console')}
      ${tile(a.counts.conflicts ? 'badt' : 'okt', 'Conflicts', a.counts.conflicts, 'same address, two devices online')}
      ${tile('', 'Public address', wan.current ? `<span class="mono" style="font-size:16px">${esc(wan.current)}</span>` : '—', `${esc(wan.isp || '')}${wan.gateway ? ` · via ${esc(wan.gateway)}` : ''}${wan.since ? ` · since ${fmtDate(wan.since)}` : ''}`)}
    </div>
    <div class="toolbar">${Object.entries(F).map(([k, [lab]]) => `<button class="small ${k === filter ? 'primary' : ''} af" data-f="${k}">${lab}</button>`).join('')}<span class="grow"></span><a class="small" href="csv/addresses?from=${new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}" download>Download CSV</a></div>
    <div id="adTable"></div>
    ${wan.history.length ? `<h2>Public address history</h2><div class="card"><table>${wan.history.map(e => `<tr><td class="nowrap muted">${fmtDate(e.ts)}</td><td>${esc({ ip: 'Address', isp: 'ISP', gateway: 'ISP gateway' }[e.kind] || e.kind)}</td><td class="mono">${esc(e.detail || '')}</td></tr>`).join('')}</table></div>` : ''}`;
  const cols = [
    { key: 'ip', label: 'Address', cls: 'mono', render: r => `${esc(r.ip)}${r.conflict ? ' <span class="badge bad">conflict</span>' : ''}`, sortVal: r => r.n ?? 1e12 },
    { key: 'name', label: 'Device', cls: 'wrap', render: r => r.mac ? `<a href="#clients/${encodeURIComponent(r.mac)}">${esc(r.name || r.vendor || r.mac)}</a><span class="sub mono">${esc(r.mac)}</span>` : '', sortVal: r => (r.name || 'zzz').toLowerCase() },
    { key: 'online', label: 'Status', render: r => r.reservedOnly ? '<span class="muted">reserved, never seen</span>' : r.online ? '<span class="dot ok"></span> in use' : r.current ? `<span class="muted">offline · ${fmtAgo(r.last_seen)}</span>` : `<span class="muted">moved on · ${fmtAgo(r.last_seen)}</span>`, sortVal: r => r.online ? 0 : 1 },
    { key: 'fixed', label: 'Type', render: r => r.fixed ? 'Fixed' : 'DHCP', sortVal: r => r.fixed ? 0 : 1 },
    { key: 'lease_end', label: 'Lease ends', render: r => r.fixed || !r.lease_end ? '' : fmtIn(r.lease_end), sortVal: r => r.lease_end },
    { key: 'network', label: 'Network' },
    { key: 'first_seen', label: 'First seen', render: r => fmtDate(r.first_seen), sortVal: r => r.first_seen },
    { key: 'last_seen', label: 'Last seen', render: r => r.online ? '<span class="ok">now</span>' : fmtAgo(r.last_seen), sortVal: r => r.last_seen },
    { key: 'holders', label: 'Held by', num: true, render: r => r.holders > 1 ? `<a href="#" class="adHist" data-ip="${esc(r.ip)}">${r.holders} devices</a>` : '1 device' },
  ];
  const t = makeTable(rows, cols, { defaultSort: { key: 'ip', asc: true }, search: r => `${r.ip} ${r.name || ''} ${r.vendor || ''} ${r.mac || ''} ${r.network || ''}` });
  $('#adTable').append(searchToolbar(t, rows.length), t.node);
  document.querySelectorAll('.af').forEach(b => { b.onclick = () => { store.set('addrFilter', b.dataset.f); views.addresses(); }; });
  $('#adTable').addEventListener('click', async (e) => {
    const a = e.target.closest('.adHist'); if (!a) return; e.preventDefault();
    const h = await L.addresses.history(a.dataset.ip);
    const card = openModal(`<h2>${esc(a.dataset.ip)}</h2><div class="path">Every device that has used this address</div><table><thead><tr><th>Device</th><th>First</th><th>Last</th></tr></thead><tbody>${h.map(r => `<tr><td><a href="#clients/${encodeURIComponent(r.mac)}">${esc(r.name || r.hostname || r.vendor || r.mac)}</a><span class="sub mono">${esc(r.mac)}</span></td><td class="muted">${fmtDate(r.first_seen)}</td><td class="muted">${r.online && r.cur_ip === a.dataset.ip ? '<span class="ok">now</span>' : fmtDate(r.last_seen)}</td></tr>`).join('')}</tbody></table><div class="actions"><span class="grow"></span><button id="adClose">Close</button></div>`);
    $('#adClose', card).onclick = closeModal;
  });
};

// ---------- usage -----------------------------------------------------------------------------
views.usage = async () => {
  const days = Number(store.get('usageDays', '7'));
  const [sum, top] = await Promise.all([L.traffic.summary(), L.traffic.top({ days, limit: 60 })]);
  const dayLabel = (ms) => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
  const pair = (u) => u && u.down != null ? `↓ ${fmtGB(u.down)}` : '—';
  const sub = (u) => u && u.up != null ? `↑ ${fmtGB(u.up)}` : '';
  view.innerHTML = `<h1>Data usage</h1>
    <p class="lead">How much data crosses the internet connection, and which devices use it. The figures are the console's own hourly counters, copied every hour: UniFi keeps them for a week, Linewatch keeps them forever.</p>
    <div class="tiles">
      ${tile('', 'Today', pair(sum.today), sub(sum.today))}
      ${tile('', 'Yesterday', pair(sum.yesterday), sub(sum.yesterday))}
      ${tile('', 'Last 7 days', pair(sum.week), sub(sum.week))}
      ${tile('', 'This month', pair(sum.month), sub(sum.month))}
      ${tile('', 'Average per day (30 d)', pair(sum.avgDay30), sub(sum.avgDay30))}
    </div>
    ${Cards.columns(sum.days.map(d => ({ x: dayLabel(d.day), values: [d.down, d.up], tip: `${d.key}: ↓ ${fmtGB(d.down)} · ↑ ${fmtGB(d.up)}${d.clientsMax != null ? ` · up to ${d.clientsMax} clients` : ''}` })), 'Internet data per day, 30 days', { sets: [{ name: 'Download', color: COLORS.down }, { name: 'Upload', color: COLORS.up }], fmt: fmtGB, empty: 'No usage figures yet. They arrive within an hour of the first poll.', note: sum.lastImport ? `updated ${fmtAgo(sum.lastImport)}` : '' })}
    <div class="toolbar" style="margin-top:14px"><span class="muted small">Top devices</span><select id="usDays" class="small">${[[1, 'today'], [7, '7 days'], [30, '30 days'], [90, '90 days']].map(([n, l]) => `<option value="${n}" ${n === days ? 'selected' : ''}>${l}</option>`).join('')}</select><span class="muted small">${fmtGB(top.total)} in total</span><span class="grow"></span><a class="small" href="csv/traffic?from=${new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}" download>Download CSV</a>${isAdmin() ? '<button class="small" id="usImport">Import again</button>' : ''}</div>
    <div id="usTable"></div>`;
  const cols = [
    { key: 'name', label: 'Device', cls: 'wrap', render: r => `<a href="#clients/${encodeURIComponent(r.mac)}">${esc(r.name || r.hostname || r.vendor || r.mac)}</a><span class="sub mono">${esc(r.mac)}${r.is_wired ? ' · wired' : r.is_wired === 0 ? ' · Wi-Fi' : ''}</span>`, sortVal: r => (r.name || r.hostname || 'zzz').toLowerCase() },
    { key: 'down', label: 'Download', num: true, render: r => fmtGB(r.down) },
    { key: 'up', label: 'Upload', num: true, render: r => fmtGB(r.up) },
    { key: 'total', label: 'Total', num: true, render: r => fmtGB(r.down + r.up), sortVal: r => r.down + r.up },
    { key: 'share', label: 'Share', render: r => `<div class="inline" style="gap:6px;flex-wrap:nowrap"><div class="meter" style="width:90px;margin:0"><div style="width:${Math.min(100, r.share)}%"></div></div><span class="muted small">${r.share}%</span></div>`, sortVal: r => r.share },
  ];
  const t = makeTable(top.rows, cols, { defaultSort: { key: 'total', asc: false }, search: r => `${r.name || ''} ${r.hostname || ''} ${r.vendor || ''} ${r.mac}` });
  $('#usTable').append(searchToolbar(t, top.rows.length), t.node);
  $('#usDays').onchange = e => { store.set('usageDays', e.target.value); views.usage(); };
  if ($('#usImport')) $('#usImport').onclick = async () => { $('#usImport').disabled = true; try { const r = await L.traffic.import(); toast(`Imported ${r.hours} client-hours, ${r.days} client-days, ${r.siteHours} site hours`); views.usage(); } catch (e) { toast(e.message, true); $('#usImport').disabled = false; } };
};

// ---------- network gear --------------------------------------------------------------
views.devices = async () => {
  const list = await L.devices.list();
  const TYPE = { udm: 'Gateway', ugw: 'Gateway', uxg: 'Gateway', usw: 'Switch', uap: 'Access point' };
  view.innerHTML = `<h1>Network gear</h1><p class="lead">Every UniFi device the console manages. Linewatch logs when one goes offline, comes back, restarts or is upgraded, and watches every switch port and Wi-Fi radio: link up and down, speed changes, error bursts, channel changes. Click a device for its ports.</p><div id="dvTable"></div>`;
  const cols = [
    { key: 'state', label: '', render: d => `<span class="dot ${d.state === 1 ? 'ok' : 'bad'}" title="${d.state === 1 ? 'connected' : 'not connected'}"></span>` },
    { key: 'name', label: 'Name', render: d => `<b>${esc(d.name)}</b><span class="sub mono">${esc(d.mac)}</span>` },
    { key: 'type', label: 'Type', render: d => esc(TYPE[d.type] || d.type) },
    { key: 'model', label: 'Model' }, { key: 'version', label: 'Firmware', cls: 'mono' }, { key: 'ip', label: 'Address', cls: 'mono' },
    { key: 'uplink', label: 'Uplink', cls: 'wrap', render: d => esc(d.uplink || '') },
    { key: 'clients', label: 'Clients', num: true },
    { key: 'ports', label: 'Ports', render: d => d.ports ? `${d.ports.up} up${d.ports.down ? ` · <span class="muted">${d.ports.down} down</span>` : ''}${d.ports.poe ? ` · ${Math.round(d.ports.poe)} W PoE` : ''}` : (d.radios && d.radios.length ? d.radios.map(r => `<span class="muted">${BAND[r.radio] || r.radio}</span> ch ${r.channel}${r.util != null ? ` · ${r.util}% busy` : ''}`).join('<br>') : ''), sortVal: d => d.ports ? d.ports.up : -1 },
    { key: 'cpu', label: 'CPU', num: true, render: d => d.cpu == null ? '' : `${d.cpu}%` }, { key: 'mem', label: 'Memory', num: true, render: d => d.mem == null ? '' : `${d.mem}%` },
    { key: 'temp', label: 'Temp', num: true, render: d => d.temp == null ? '' : `${Math.round(d.temp)} °C` },
    { key: 'uptime', label: 'Up', num: true, render: d => fmtUptime(d.uptime) },
  ];
  const t = makeTable(list, cols, { defaultSort: { key: 'type', asc: true }, search: d => `${d.name} ${d.model} ${d.ip} ${d.mac}`, onRow: d => deviceModal(d.mac) });
  $('#dvTable').append(searchToolbar(t, list.length), t.node);
};
async function deviceModal(mac) {
  const d = await L.devices.detail(mac);
  if (!d) return;
  const KIND = { offline: 'bad', online: 'ok' };
  const ports = d.ports || [];
  const card = openModal(`<h2>${esc(d.name)} ${d.state === 1 ? '<span class="badge ok">online</span>' : '<span class="badge bad">offline</span>'}</h2>
    <div class="path">${esc(d.model || '')} · ${esc(d.mac)} · ${esc(d.ip || '')} · firmware ${esc(d.version || '')} · up ${fmtUptime(d.uptime)}${d.uplink ? ' · uplink ' + esc(d.uplink) : ''}</div>
    ${ports.length ? `<h3 style="margin:8px 0 6px">Ports</h3><div class="portgrid">${ports.map(p => `<div class="port ${p.up ? 'up' : p.enabled ? 'down' : 'off'} ${p.is_uplink ? 'uplink' : ''}" data-tip="${esc(`${p.name} · ${p.up ? `${p.speed} Mbit/s${p.full_duplex ? '' : ' half duplex'}` : p.enabled ? 'no link' : 'disabled'}${p.poe_power ? ` · PoE ${p.poe_power} W` : ''}${p.client ? ` · ${p.client.name || p.client.hostname || p.client.mac}` : p.device ? ` · ${p.device}` : ''}${(p.rx_errors || 0) + (p.tx_errors || 0) ? ` · ${(p.rx_errors || 0) + (p.tx_errors || 0)} errors` : ''}`)}"><b>${p.port_idx}</b><span>${p.up ? (p.speed >= 1000 ? (p.speed / 1000) + 'G' : p.speed + 'M') : ''}</span></div>`).join('')}</div>
    <div class="preview" style="max-height:300px;overflow:auto"><table><thead><tr><th>Port</th><th>Link</th><th>PoE</th><th>Connected</th><th class="num">Errors</th><th class="num">Drops</th><th class="num">Link downs</th></tr></thead><tbody>${ports.map(p => `<tr><td><b>${p.port_idx}</b> <span class="muted">${esc(p.name)}</span>${p.is_uplink ? ' <span class="badge">uplink</span>' : ''}</td><td class="${p.up ? (p.speed && p.speed < 1000 ? 'warn' : 'ok') : p.enabled ? 'muted' : 'muted'}">${p.up ? `${p.speed} Mbit/s${p.full_duplex ? '' : ' <span class="bad">half</span>'}` : p.enabled ? 'down' : 'disabled'}</td><td>${p.poe_power ? `${p.poe_power} W` : p.poe_enable ? 'on' : ''}</td><td class="wrap">${p.client ? `<a href="#clients/${encodeURIComponent(p.client.mac)}">${esc(p.client.name || p.client.hostname || p.client.mac)}</a>` : p.device ? esc(p.device) : (p.mac_count > 1 ? `<span class="muted">${p.mac_count} addresses</span>` : '')}</td><td class="num ${(p.rx_errors || 0) + (p.tx_errors || 0) ? 'warn' : ''}">${(p.rx_errors || 0) + (p.tx_errors || 0) || ''}</td><td class="num">${p.rx_dropped || ''}</td><td class="num">${p.link_down_count || ''}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${d.radios && d.radios.length ? `<h3 style="margin:10px 0 6px">Radios</h3><table><thead><tr><th>Band</th><th>Channel</th><th>Width</th><th>Power</th><th>Busy</th><th>Clients</th><th>Experience</th></tr></thead><tbody>${d.radios.map(r => `<tr><td>${esc(BAND[r.radio] || r.radio)}</td><td>${r.channel ?? '—'}</td><td>${r.width ? r.width + ' MHz' : ''}</td><td>${r.tx_power != null ? r.tx_power + ' dBm' : ''}</td><td class="${r.util >= 70 ? 'bad' : r.util >= 40 ? 'warn' : ''}">${r.util != null ? r.util + '%' : ''}</td><td>${r.clients ?? ''}</td><td>${r.satisfaction != null ? r.satisfaction + '%' : ''}</td></tr>`).join('')}</tbody></table>
    ${d.wifiClients.length ? `<div class="preview" style="max-height:200px;overflow:auto"><table>${d.wifiClients.map(c => `<tr><td><a href="#clients/${encodeURIComponent(c.mac)}">${esc(c.name || c.hostname || c.mac)}</a></td><td class="muted">${esc(c.essid || '')}</td><td class="num ${c.signal != null && c.signal < -75 ? 'warn' : ''}">${c.signal != null ? c.signal + ' dBm' : ''}</td></tr>`).join('')}</table></div>` : ''}` : ''}
    <h3 style="margin:10px 0 6px">History</h3>
    <div class="preview" style="max-height:260px;overflow:auto"><table>${[...d.changes.map(e => ({ ts: e.ts, cls: sevClass(e.severity), text: e.title, sub: (e.message || '').split('\n')[0] })), ...d.events.map(e => ({ ts: e.ts, cls: KIND[e.kind] || '', text: e.kind, sub: e.detail || '' }))].sort((a, b) => b.ts - a.ts).slice(0, 150).map(e => `<tr><td class="nowrap muted">${fmtTime(e.ts)}</td><td class="${e.cls} wrap">${esc(e.text)}<div class="muted tiny">${esc(e.sub)}</div></td></tr>`).join('') || '<tr><td class="muted">No events yet.</td></tr>'}</table></div>
    <div class="actions"><span class="grow"></span><button id="dvClose">Close</button></div>`);
  $('#dvClose', card).onclick = closeModal;
}

// ---------- events ----------------------------------------------------------------------
views.events = async () => {
  const days = Number(store.get('evDays', '2')), cat = store.get('evCat', ''), srcs = store.get('evSrc', 'unifi,client,device,internet,config,port,wifi,probe,dns,console').split(',').filter(Boolean);
  const [rows, cats] = await Promise.all([L.events.list({ from: Date.now() - days * 86400000, sources: srcs, category: cat || null, limit: 3000 }), L.events.categories()]);
  const SRC = { unifi: 'UniFi system log', client: 'Client joins / leaves', device: 'Network gear', internet: 'Internet', speed: 'Speed tests', config: 'Configuration', port: 'Switch ports', wifi: 'Wi-Fi radios', probe: 'Probes', dns: 'DNS', console: 'Console' };
  view.innerHTML = `<h1>Events</h1>
    <p class="lead">One timeline: the UDM Pro's own system log (connections, roams, blocked threats, admin sign-ins), what Linewatch noticed between polls, and the change log (configuration, ports, Wi-Fi, probes, DNS). Everything here is also written to the NAS every night.</p>
    <div class="toolbar"><select id="evDays" class="small">${[[1, '24 hours'], [2, '2 days'], [7, '7 days'], [30, '30 days'], [365, '12 months']].map(([n, l]) => `<option value="${n}" ${n === days ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select id="evCat" class="small"><option value="">every UniFi category</option>${cats.map(c => `<option value="${esc(c.category)}" ${c.category === cat ? 'selected' : ''}>${esc(c.category)} (${c.n.toLocaleString()})</option>`).join('')}</select>
      ${Object.entries(SRC).map(([k, v]) => `<label class="inline small"><input type="checkbox" class="evSrc" value="${k}" ${srcs.includes(k) ? 'checked' : ''}> ${v}</label>`).join('')}</div>
    <div id="evTable"></div>`;
  const cols = [
    { key: 'ts', label: 'When', render: e => fmtTime(e.ts), sortVal: e => e.ts, cls: 'nowrap' },
    { key: 'source', label: 'From', render: e => `<span class="evsrc src-${esc(e.source)}">${esc(e.source === 'unifi' ? e.category || 'unifi' : SRC[e.source] || e.source)}</span>` },
    { key: 'title', label: 'Event', cls: 'wrap', render: e => `<span class="sev-${esc(e.severity)}">${esc(e.title)}</span>` },
    { key: 'message', label: 'Detail', cls: 'wrap', render: e => e.mac && me.role !== 'guest' ? `<a href="#clients/${encodeURIComponent(e.mac)}">${esc(e.message)}</a>` : esc(e.message) },
  ];
  const t = makeTable(rows, cols, { defaultSort: { key: 'ts', asc: false }, search: e => `${e.title} ${e.message} ${e.category || ''} ${e.key || ''} ${e.mac || ''} ${e.source}` });
  $('#evTable').append(searchToolbar(t, rows.length, rows.length >= 3000 ? '<span class="muted tiny">showing the newest 3,000; narrow the period or category</span>' : ''), t.node);
  $('#evDays').onchange = e => { store.set('evDays', e.target.value); views.events(); };
  $('#evCat').onchange = e => { store.set('evCat', e.target.value); views.events(); };
  document.querySelectorAll('.evSrc').forEach(x => { x.onchange = () => { store.set('evSrc', [...document.querySelectorAll('.evSrc:checked')].map(i => i.value).join(',')); views.events(); }; });
};

// ---------- changes (the change log and the configuration inventory) ----------------------------
const OBJ_FIELDS = ['enabled', 'action', 'purpose', 'vlan', 'ip_subnet', 'dhcpd_start', 'dhcpd_stop', 'key', 'value', 'record_type', 'fixed_ip', 'use_fixedip', 'local_dns_record', 'blocked', 'dst_port', 'fwd', 'fwd_port', 'proto', 'protocol', 'index', 'predefined', 'description', 'version', 'update_available', 'ip', 'security', 'wpa_mode', 'hide_ssid', 'is_guest', 'state', 'mode'];
const shortVal = (v) => v == null ? '' : typeof v === 'boolean' ? (v ? 'on' : 'off') : typeof v === 'object' ? (Array.isArray(v) ? `[${v.length}]` : '{…}') : String(v).length > 40 ? String(v).slice(0, 37) + '…' : String(v);
views.changes = async (tab) => {
  tab = tab || store.get('chTab', 'timeline');
  const st = await L.config.status();
  const tabs = `<div class="toolbar tabs"><button class="small ${tab === 'timeline' ? 'primary' : ''}" data-tab="timeline">Timeline</button><button class="small ${tab === 'inventory' ? 'primary' : ''}" data-tab="inventory">Configuration inventory</button><span class="grow"></span><span class="muted small">${st.enabled ? `configuration checked every ${st.everyMinutes} min · last ${st.last ? fmtAgo(st.last) : 'never'}` : 'configuration tracking is off'}</span>${isAdmin() ? '<button class="small" id="chSnap">Check now</button>' : ''}</div>`;
  if (tab === 'inventory') {
    const col = store.get('chCol', 'firewall');
    const objs = await L.config.objects(col);
    const sample = objs.find(o => !o.removed_at) || objs[0];
    const fields = sample ? OBJ_FIELDS.filter(f => f in sample.json).slice(0, 7) : [];
    view.innerHTML = `<h1>Changes</h1>${tabs}
      <p class="lead">What the console is configured to do, as Linewatch last read it. Pick a collection; click an object for its full record and every change Linewatch has seen to it.</p>
      <div class="toolbar"><select id="chCol" class="small">${st.collections.map(c => `<option value="${c.key}" ${c.key === col ? 'selected' : ''}>${esc(c.label)} (${c.objects})${c.changes ? ` · ${c.changes} change${c.changes === 1 ? '' : 's'}` : ''}</option>`).join('')}</select>${(st.collections.find(c => c.key === col) || {}).error ? `<span class="bad small">${esc(st.collections.find(c => c.key === col).error)}</span>` : ''}</div>
      <div id="chObjs"></div>`;
    const cols = [
      { key: 'name', label: 'Name', cls: 'wrap', render: o => `<b>${esc(o.name || o.id)}</b>${o.removed_at ? ' <span class="badge bad">removed</span>' : ''}<span class="sub mono">${esc(o.id)}</span>` },
      ...fields.map(f => ({ key: f, label: f.replace(/_/g, ' '), render: o => esc(shortVal(o.json[f])), sortVal: o => shortVal(o.json[f]) })),
      { key: 'lastChange', label: 'Last change', render: o => o.lastChange ? fmtDate(o.lastChange) : '<span class="muted">none seen</span>', sortVal: o => o.lastChange },
      { key: 'first_seen', label: 'Tracked since', render: o => fmtDate(o.first_seen), sortVal: o => o.first_seen },
    ];
    const t = makeTable(objs, cols, { defaultSort: { key: 'name', asc: true }, search: o => `${o.name || ''} ${o.id} ${JSON.stringify(o.json)}`, onRow: o => objectModal(col, o.id) });
    $('#chObjs').append(searchToolbar(t, objs.length), t.node);
    $('#chCol').onchange = e => { store.set('chCol', e.target.value); views.changes('inventory'); };
  } else {
    const days = store.get('chDays', '7'), srcs = store.get('chSrc', Object.keys(CHANGE_SRC).join(',')).split(',').filter(Boolean), q = store.get('chQ', '');
    const rows = await L.changes.list({ from: days === 'all' ? 0 : Date.now() - Number(days) * 86400000, sources: srcs, q, limit: 2000 });
    view.innerHTML = `<h1>Changes</h1>${tabs}
      <p class="lead">Everything that changed: configuration objects on the console (with the fields that changed), switch ports, Wi-Fi radios, probe targets going down and up, DNS answers, and the console itself. Kept forever, and written to the NAS every night.</p>
      <div class="toolbar"><select id="chDays" class="small">${[['1', '24 hours'], ['7', '7 days'], ['30', '30 days'], ['365', '12 months'], ['all', 'everything']].map(([n, l]) => `<option value="${n}" ${n === days ? 'selected' : ''}>${l}</option>`).join('')}</select>
        ${Object.entries(CHANGE_SRC).map(([k, v]) => `<label class="inline small"><input type="checkbox" class="chSrc" value="${k}" ${srcs.includes(k) ? 'checked' : ''}> ${v}</label>`).join('')}<input type="search" id="chQ" placeholder="Search…" value="${esc(q)}" style="min-width:160px"><span class="muted small">${rows.length.toLocaleString()} row(s)</span><span class="grow"></span><a class="small" href="csv/changes?from=${new Date(Date.now() - (days === 'all' ? 3650 : Number(days)) * 86400000).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}" download>Download CSV</a></div>
      <div class="card changelist">${rows.map(r => `<details class="chrow"><summary><span class="muted nowrap">${fmtTime(r.ts)}</span> ${changeBadge(r.source)} <span class="${sevClass(r.severity)}">${esc(r.title)}</span></summary><div class="chbody">${r.message ? `<div class="mono small chmsg">${esc(r.message)}</div>` : ''}${r.ref && r.source === 'config' ? `<a href="#" class="small chObj" data-ref="${esc(r.ref)}">Open this object</a>` : ''}${r.ref && (r.source === 'port' || r.source === 'wifi') ? `<a href="#" class="small chDev" data-mac="${esc(r.ref.split(':').slice(0, 6).join(':'))}">Open this device</a>` : ''}</div></details>`).join('') || '<div class="empty">Nothing changed in this period.</div>'}</div>`;
    $('#chDays').onchange = e => { store.set('chDays', e.target.value); views.changes('timeline'); };
    let tmr; $('#chQ').oninput = e => { clearTimeout(tmr); tmr = setTimeout(() => { store.set('chQ', e.target.value); views.changes('timeline'); }, 400); };
    document.querySelectorAll('.chSrc').forEach(x => { x.onchange = () => { store.set('chSrc', [...document.querySelectorAll('.chSrc:checked')].map(i => i.value).join(',')); views.changes('timeline'); }; });
    view.querySelectorAll('.chObj').forEach(a => { a.onclick = (e) => { e.preventDefault(); const [col, ...id] = a.dataset.ref.split('/'); objectModal(col, id.join('/')); }; });
    view.querySelectorAll('.chDev').forEach(a => { a.onclick = (e) => { e.preventDefault(); deviceModal(a.dataset.mac); }; });
  }
  document.querySelectorAll('.tabs [data-tab]').forEach(b => { b.onclick = () => { store.set('chTab', b.dataset.tab); views.changes(b.dataset.tab); }; });
  if ($('#chSnap')) $('#chSnap').onclick = async () => { $('#chSnap').disabled = true; try { const r = await L.config.snapshot(); toast(r ? `Checked ${r.collections} collections: ${r.changes} change(s)` : 'Already running'); views.changes(tab); } catch (e) { toast(e.message, true); } };
};
async function objectModal(collection, id) {
  const o = await L.config.object(collection, id);
  if (!o) return toast('Object not found', true);
  const card = openModal(`<h2>${esc(o.label || collection)}: ${esc(o.name || o.id)}${o.removed_at ? ' <span class="badge bad">removed ' + fmtDate(o.removed_at) + '</span>' : ''}</h2><div class="path">${esc(collection)}/${esc(o.id)} · tracked since ${fmtDate(o.first_seen)}</div>
    <div class="grid2"><div><h3>Current record</h3><div class="preview mono" style="max-height:340px;overflow:auto;white-space:pre-wrap">${esc(JSON.stringify(o.json, null, 2))}</div></div>
    <div><h3>Changes seen</h3><div class="preview" style="max-height:340px;overflow:auto">${o.changes.map(c => `<div style="margin-bottom:8px"><div class="muted tiny">${fmtDate(c.ts)} · ${esc(c.kind)}</div>${c.diff.length ? `<table class="difftable">${c.diff.map(d => `<tr><td class="mono">${esc(d.key)}</td><td class="bad mono">${esc(shortVal(d.from))}</td><td class="ok mono">${esc(shortVal(d.to))}</td></tr>`).join('')}</table>` : `<div class="small">${esc(c.summary)}</div>`}</div>`).join('') || '<div class="muted">No changes since Linewatch started tracking it.</div>'}</div></div></div>
    <div class="actions"><span class="grow"></span><button id="obClose">Close</button></div>`);
  $('#obClose', card).onclick = closeModal;
}

// ---------- syslog ---------------------------------------------------------------------
views.syslog = async () => {
  const q = store.get('slQ', ''), host = store.get('slHost', ''), sev = store.get('slSev', '');
  const r = await L.syslog.list({ from: Date.now() - Number(store.get('slHours', '24')) * 3600000, host: host || null, maxSeverity: sev, q, limit: 2000 });
  const st = r.state;
  const SEV = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
  view.innerHTML = `<h1>Syslog</h1>
    <div class="card" style="margin-bottom:12px">${st.running ? `<span class="ok">●</span> Listening on UDP port <b>${st.port}</b> · ${st.received.toLocaleString()} line(s) since start · last ${fmtAgo(st.lastAt)}` : `<span class="muted">●</span> The receiver is ${st.error ? `<span class="bad">stopped: ${esc(st.error)}</span>` : 'off'}. ${isAdmin() ? 'Turn it on under <a href="#settings">Settings → Syslog</a>.' : ''}`}
      <p class="muted tiny" style="margin:6px 0 0">In UniFi Network: Settings → CyberSecure → Traffic Logging (or Control Plane → Integrations on some versions) → <b>Activity Logging (SIEM Server)</b>: server <span class="mono">${esc(location.hostname)}</span>, port <span class="mono">${st.port || 5514}</span>. The console then sends its firewall, DHCP and system messages here. Lines are kept for the retention period; the NAS copy is kept forever.</p></div>
    <div class="toolbar"><input type="search" id="slQ" placeholder="Search messages…" value="${esc(q)}"><select id="slHost" class="small"><option value="">every host</option>${r.hosts.map(h => `<option ${h.host === host ? 'selected' : ''}>${esc(h.host)}</option>`).join('')}</select><select id="slSev" class="small"><option value="">any severity</option>${SEV.map((s, i) => `<option value="${i}" ${String(i) === sev ? 'selected' : ''}>${s} or worse</option>`).join('')}</select><select id="slHours" class="small">${[[1, '1 hour'], [24, '24 hours'], [168, '7 days'], [720, '30 days']].map(([n, l]) => `<option value="${n}" ${String(n) === store.get('slHours', '24') ? 'selected' : ''}>${l}</option>`).join('')}</select><span class="muted small">${r.rows.length.toLocaleString()} line(s)</span></div>
    <div class="table-wrap syslog"><table><thead><tr><th>When</th><th>Host</th><th>App</th><th>Sev</th><th>Message</th></tr></thead><tbody>${r.rows.map(x => `<tr><td class="nowrap muted">${fmtTime(x.ts)}</td><td>${esc(x.host || '')}</td><td>${esc(x.app || '')}</td><td class="${x.severity != null && x.severity <= 3 ? 'bad' : x.severity === 4 ? 'warn' : 'muted'}">${x.severity != null ? SEV[x.severity] : ''}</td><td class="msg">${esc(x.msg)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No lines.</td></tr>'}</tbody></table></div>`;
  let tmr; $('#slQ').oninput = e => { clearTimeout(tmr); tmr = setTimeout(() => { store.set('slQ', e.target.value); views.syslog(); }, 400); };
  $('#slHost').onchange = e => { store.set('slHost', e.target.value); views.syslog(); };
  $('#slSev').onchange = e => { store.set('slSev', e.target.value); views.syslog(); };
  $('#slHours').onchange = e => { store.set('slHours', e.target.value); views.syslog(); };
};

// ---------- NAS & exports --------------------------------------------------------------------
views.nas = async () => {
  const [st, exps] = await Promise.all([L.nas.status(), L.nas.exports()]);
  const job = (n) => st.jobs.find(j => j.name === n) || {};
  const daily = job('nas:daily'), bk = job('nas:backup');
  const day = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  view.innerHTML = `<h1>NAS &amp; exports</h1>
    <div class="tiles">
      ${tile(st.ok ? 'okt' : 'badt', 'NAS folder', st.ok ? 'Writable' : 'Not available', st.ok ? `${esc(st.dir)}${st.free != null ? ` · ${fmtBytes(st.free)} free` : ''}` : esc(st.reason || ''))}
      ${tile(daily.last_error ? 'warnt' : '', 'Daily files', daily.last_ok ? fmtAgo(daily.last_ok) : 'not yet', daily.last_error ? `last try failed: ${esc(daily.last_error)}` : `next day to write: ${esc(st.nextDay)}`)}
      ${tile(bk.last_error ? 'warnt' : '', 'Database backup', bk.last_ok ? fmtAgo(bk.last_ok) : 'not yet', bk.last_error ? esc(bk.last_error) : `${st.backups.length} kept on the NAS`)}
    </div>
    <div class="grid2">
      <div class="card"><h3>What goes to the NAS</h3>
        <p class="small">Every night Linewatch writes the finished day into <span class="mono">${esc(st.dir || '<NAS folder>')}/daily/YYYY/YYYY-MM-DD/</span>:</p>
        <table class="kv small">${st.sets.map(s => `<tr><td>${esc(s.key === 'syslog' ? 'syslog.txt' : s.key + '.csv')}</td><td>${esc(s.label)}</td></tr>`).join('')}<tr><td>summary.json</td><td>The day in numbers (averages, outages, new devices, speed tests, changes, usage)</td></tr></table>
        <p class="small">and a database backup into <span class="mono">backups/</span>. Nothing on the NAS is deleted except backups beyond the keep count. If the share is offline, Linewatch keeps everything in its own database and writes the missing days once the share is back.</p>
        ${isAdmin() ? '<div class="inline"><button class="primary" id="nasWrite">Write missing days now</button><button id="nasBackup">Back up now</button></div>' : ''}
        ${isAdmin() ? `<div class="inline" style="margin-top:8px"><input type="date" id="nasDay" value="${day(Date.now() - 86400000)}"><button id="nasDayBtn">Rewrite this day</button></div>` : ''}
      </div>
      <div class="card"><h3>Export a date range</h3>
        <div class="inline"><label class="muted">From</label><input type="date" id="exFrom" value="${day(Date.now() - 7 * 86400000)}"><label class="muted">to</label><input type="date" id="exTo" value="${day(Date.now())}"></div>
        <div style="margin:8px 0" class="exsets">${st.sets.map(s => `<label class="inline small"><input type="checkbox" class="exSet" value="${s.key}" checked> ${esc(s.label)} <a class="tiny csvlink" data-set="${s.key}" href="#" title="download just this file for the range">CSV</a></label>`).join('')}</div>
        ${isAdmin() ? '<button class="primary" id="exGo">Export as zip</button>' : '<p class="muted small">Zip exports are made by an admin; the CSV links and the downloads below are open to every account.</p>'}
        <p class="muted tiny">The zip is saved to <span class="mono">exports/</span> on the NAS and offered for download here. The CSV links download one file straight from the database.</p>
        <h3 style="margin-top:12px">Recent exports</h3>
        <table>${exps.map(x => `<tr><td><a href="exports/${encodeURIComponent(x.name)}" download>${esc(x.name)}</a></td><td class="num muted">${fmtBytes(x.bytes)}</td></tr>`).join('') || '<tr><td class="muted">None yet.</td></tr>'}</table>
      </div>
    </div>
    <h2>Backups on the NAS</h2>
    <div class="card"><table>${st.backups.map(b => `<tr><td class="mono">${esc(b.stamp.replace('T', ' ').replace(/-(\d\d)-(\d\d)$/, ':$1:$2'))}</td><td class="muted">${b.files.length} file(s)</td><td class="num">${fmtBytes(b.bytes)}</td></tr>`).join('') || '<tr><td class="muted">None yet.</td></tr>'}</table><p class="muted tiny" style="margin:6px 0 0">Each set is the database, settings.json and web.json (accounts). To restore on the Pi: stop the service, copy the three files into /var/lib/linewatch as linewatch.db, settings.json and web.json, start it again.</p></div>`;
  const act = async (fn, msg) => { try { const r = await fn(); toast(typeof msg === 'function' ? msg(r) : msg); views.nas(); } catch (e) { toast(e.message, true); } };
  if ($('#nasWrite')) $('#nasWrite').onclick = () => act(() => L.nas.writeNow(), r => r.length ? `Wrote ${r.length} day(s)` : 'Nothing missing');
  if ($('#nasBackup')) $('#nasBackup').onclick = () => act(() => L.nas.backup(), 'Backup written');
  if ($('#nasDayBtn')) $('#nasDayBtn').onclick = () => act(() => L.nas.writeDay($('#nasDay').value), r => `Wrote ${r.files} files for ${r.day}`);
  if ($('#exGo')) $('#exGo').onclick = () => act(() => L.nas.export({ from: new Date($('#exFrom').value + 'T00:00:00').getTime(), to: new Date($('#exTo').value + 'T00:00:00').getTime() + 86400000, sets: [...document.querySelectorAll('.exSet:checked')].map(x => x.value) }), r => `Exported ${r.files} file(s)${r.nasPath ? ' to the NAS' : ` (NAS: ${r.nasError})`}`);
  document.querySelectorAll('.csvlink').forEach(a => { a.onclick = (e) => { e.preventDefault(); const u = `csv/${encodeURIComponent(a.dataset.set)}?from=${$('#exFrom').value}&to=${$('#exTo').value}`; const link = document.createElement('a'); link.href = u; link.download = ''; document.body.append(link); link.click(); link.remove(); }; });
};

// ---------- system -------------------------------------------------------------------------
let sysTimer = null;
views.system = async () => {
  const s = await L.sys.stats();
  const h = s.history, last = (k) => h.map(x => x[k]);
  const health = s.health || { level: 'ok', reasons: [] };
  const pill = $('#sysPill'); pill.hidden = health.level === 'ok'; pill.textContent = health.level === 'bad' ? '!' : '•'; pill.className = 'pill ' + (health.level === 'bad' ? 'bad' : 'warn');
  const pi = s.pi;
  const tempTile = pi && pi.tempC != null ? tile(pi.tempC >= 80 ? 'bad' : pi.tempC >= 70 ? 'warn' : '', 'SoC temperature', `${pi.tempC.toFixed(1)} °C`, `${pi.clockMHz ? pi.clockMHz + ' MHz' : ''}${pi.voltage ? ' · ' + pi.voltage.toFixed(2) + ' V' : ''}`) : '';
  const thr = pi && pi.throttled;
  const thrTile = thr ? tile(thr.now ? 'bad' : thr.ever ? 'warn' : 'ok', 'Power & throttling', thr.now ? 'Throttled now' : thr.ever ? 'Throttled earlier' : 'Healthy', thr.flags.length ? esc(thr.flags.join(' · ')) : 'no under-voltage or frequency capping since boot') : '';
  const dataDisk = s.disks[0];
  view.innerHTML = `<h1>System</h1>
    <p class="muted">${esc(s.host.hostname)} · ${esc(pi ? pi.model : s.host.platform)} · up ${fmtUptime(s.host.uptimeS)} · Linewatch service up ${fmtUptime(s.service.uptimeS)} · refreshes every ${Math.round(s.sampleMs / 1000)} s</p>
    <div class="tiles">
      ${tile(health.level === 'ok' ? 'ok' : health.level, 'Health', `<span class="health-${health.level}">${health.level === 'ok' ? 'All good' : health.level === 'warn' ? 'Attention' : 'Problem'}</span>`, health.reasons.length ? esc(health.reasons.join(' · ')) : 'no rule triggered')}
      ${tempTile}${thrTile}
      ${tile('', 'CPU', s.cpu.pct == null ? '…' : `${s.cpu.pct}%`, `${s.cpu.cores} cores · load ${s.cpu.load.join(' / ')}`)}
      ${tile('', 'Memory', `${s.memory.pct}%`, `${fmtBytes(s.memory.used)} of ${fmtBytes(s.memory.total)}${s.memory.swap ? ` · swap ${fmtBytes(s.memory.swap.used)}` : ''}`)}
      ${tile(dataDisk.ok ? (dataDisk.pct >= 92 ? 'bad' : dataDisk.pct >= 80 ? 'warn' : '') : 'bad', 'Data disk', dataDisk.ok ? `${dataDisk.pct}%` : 'unreadable', dataDisk.ok ? `${fmtBytes(dataDisk.free)} free · database ${fmtBytes(s.service.dbBytes || 0)}` : esc(dataDisk.error || ''))}
      ${tile('', 'Pi network', s.network.rate ? `↓ ${fmtRate(s.network.rate.rxBps)}` : (s.network.interfaces[0] ? esc(s.network.interfaces[0].address) : '—'), s.network.rate ? `↑ ${fmtRate(s.network.rate.txBps)} · ${esc(s.network.interfaces.map(i => `${i.name} ${i.address}`).join(', '))}` : esc(s.network.interfaces.map(i => i.name).join(', ')))}
    </div>
    <div class="grid2">
      <div class="card"><h3>CPU <span class="right">${s.cpu.pct == null ? '' : s.cpu.pct + '%'}</span></h3>${sparkline(last('cpu'), { max: 100 })}<div class="cores">${(s.cpu.perCore || []).map(p => `<div title="${p}%"><div style="height:${p}%"></div></div>`).join('')}</div><div class="muted tiny" style="margin-top:6px">${esc(s.cpu.model || '')}</div></div>
      <div class="card"><h3>Memory <span class="right">${s.memory.pct}%</span></h3>${sparkline(last('mem'), { max: 100 })}${meter(s.memory.pct)}<div class="muted tiny" style="margin-top:6px">Linewatch process ${fmtBytes(s.service.rss)} · Node ${esc(s.service.node)} · pid ${s.service.pid}${s.service.scanRunning ? ' · <b>speed test running</b>' : ''}</div></div>
      ${pi && pi.tempC != null ? `<div class="card"><h3>Temperature <span class="right">${pi.tempC.toFixed(1)} °C</span></h3>${sparkline(last('temp'), { min: 30, max: 90 })}${meter(pi.tempC, 70, 80)}<div class="muted tiny" style="margin-top:6px">Pi firmware soft-limits at 80 °C and throttles at 85 °C</div></div>` : ''}
      ${s.network.rate ? `<div class="card"><h3>Pi network <span class="right">↓ ${fmtRate(s.network.rate.rxBps)} · ↑ ${fmtRate(s.network.rate.txBps)}</span></h3>${sparkline(last('rx'))}<div class="muted tiny">The Pi's own interface; speed tests and MediaLedger scans show here</div></div>` : ''}
    </div>
    <h2>Storage</h2>
    <div class="card"><table class="kv">${s.disks.map(d => `<tr><td>${esc(d.label)}</td><td>${d.ok ? `${fmtBytes(d.free)} free of ${fmtBytes(d.total)} (${d.pct}% used)${meter(d.pct, 90, 97)}` : `<span class="bad">not reachable: ${esc(d.error || '')}</span>`}<div class="muted tiny mono">${esc(d.path)}</div></td></tr>`).join('')}</table></div>`;
  clearInterval(sysTimer);
  sysTimer = setInterval(() => { if (currentView === 'system') views.system(); else clearInterval(sysTimer); }, s.sampleMs);
};

views.log = async () => {
  const lines = await L.logTail(500);
  view.innerHTML = `<h1>Log</h1><div class="toolbar"><button id="logRefresh">Refresh</button><span class="muted small">Newest at the bottom · ${lines.length} line(s) · on the Pi also: journalctl -u linewatch -f</span></div><div class="card logview mono" style="white-space:pre-wrap;max-height:70vh;overflow:auto" id="logBox">${lines.map(l => `<div class="${/fail|error|cannot|refused|could not/i.test(l) ? 'bad' : ''}">${esc(l)}</div>`).join('')}</div>`;
  const box = $('#logBox'); box.scrollTop = box.scrollHeight;
  $('#logRefresh').onclick = () => views.log();
};

// ---------- security (same page as MediaLedger's) ----------------------------------------------
views.security = async () => {
  if (me.role !== 'admin') { view.innerHTML = '<h1>Security</h1><div class="card"><p>Only admins manage security. You can change your own password here.</p><div class="field"><label>Current</label><input type="password" id="pwCur"></div><div class="field"><label>New (8+ chars)</label><input type="password" id="pwNew"></div><div class="inline"><button class="primary" id="pwChange">Change password</button></div></div>'; $('#pwChange').onclick = async () => { try { await L.security.changePassword($('#pwCur').value, $('#pwNew').value); toast('Password changed'); } catch (e) { toast(e.message, true); } }; return; }
  const st = await L.security.status();
  const pill = $('#secPill');
  const bad = st.checks.filter(c => !c.ok && c.level === 'bad').length;
  pill.hidden = !bad; pill.textContent = bad; pill.className = 'pill bad';
  const ago = (ms) => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };
  const EVENT_TEXT = { login: 'Signed in', login_failed: 'Failed sign-in', login_blocked: 'Blocked (locked out)', ip_locked: 'Address locked out', logout: 'Signed out', reauth: 'Password re-entered', reauth_failed: 'Re-entry failed', sensitive_action: 'Sensitive action', password_changed: 'Password changed', password_change_failed: 'Password change refused', '2fa_enabled': '2FA turned on', '2fa_disabled': '2FA turned off', options_changed: 'Options changed', session_revoked: 'Session revoked', sessions_revoked: 'Other sessions revoked', tls_enabled: 'HTTPS turned on', refused_non_lan: 'Refused: outside LAN', cross_origin_refused: 'Refused: cross-origin', user_added: 'User added', user_deleted: 'User deleted', role_changed: 'Role changed', password_reset: 'Password reset', forbidden: 'Refused: not allowed', status_key: 'Status key', status_refused: 'Refused: bad status key' };
  const evClass = (e) => /failed|blocked|locked|refused|forbidden/.test(e) ? 'bad' : /sensitive|changed|revoked|disabled|reset|deleted/.test(e) ? 'warn' : '';
  view.innerHTML = `<h1>Security</h1>
    <p class="muted">Web server on ${st.https ? 'HTTPS' : 'HTTP'} port ${st.port} · ${st.sessions.length} active session${st.sessions.length === 1 ? '' : 's'} · ${st.failedLogins24h} failed sign-in${st.failedLogins24h === 1 ? '' : 's'} in 24 h · ${st.banned.length} address${st.banned.length === 1 ? '' : 'es'} locked out</p>
    <div class="checks">${st.checks.map(c => `<div class="check ${c.ok ? '' : c.level}"><div class="dot"></div><div><b>${esc(c.name)}</b><span>${esc(c.detail)}</span></div></div>`).join('')}</div>
    <div class="grid2" style="margin-top:14px">
      <div class="card"><h3>Password</h3>
        <div class="field"><label>Current</label><input type="password" id="pwCur" autocomplete="current-password"></div>
        <div class="field"><label>New (${st.limits.minPassword}+ chars)</label><input type="password" id="pwNew" autocomplete="new-password"></div>
        <div class="field"><label>Repeat</label><input type="password" id="pwNew2" autocomplete="new-password"></div>
        <div class="inline"><button class="primary" id="pwChange">Change password</button><span class="muted tiny">Signs out every other session.</span></div>
        <h3 style="margin-top:16px">Options</h3>
        <div class="field"><label>LAN only</label><input type="checkbox" id="optLan" ${st.lanOnly ? 'checked' : ''}><div class="hint">Refuse connections from outside private address ranges. Leave on unless you know why.</div></div>
        <div class="field"><label>Idle sign-out</label><div class="inline"><input type="number" id="optIdle" min="0" max="10080" value="${st.idleMinutes}" style="width:90px"> <span class="muted">minutes (0 = off)</span><button class="small" id="optIdleSave">Save</button></div></div>
        <div class="field"><label>Guest access</label><input type="checkbox" id="optGuest" ${st.guestEnabled ? 'checked' : ''}><div class="hint">Anyone on the LAN can open the dashboard without signing in and run the browser speed test from their phone. Guests never see client names, addresses, events or settings.</div></div>
        ${st.guestEnabled ? `<div class="field"><label>Guest link</label><div class="inline" style="align-items:flex-start;gap:14px"><div class="qrbox">${qrSvg(location.origin + '/#speed', { size: 132, label: 'Guest speed test link' })}</div><div class="muted tiny">Scan to open the speed test on a phone: <span class="mono">${esc(location.origin)}/#speed</span>. Handy for checking Wi-Fi room by room.</div></div></div>` : ''}
        <div class="inline"><button id="optSave">Save options</button></div>
        <h3 style="margin-top:16px">Users</h3>
        <table><thead><tr><th>User</th><th>Role</th><th>Last sign-in</th><th>Sessions</th><th></th></tr></thead><tbody>${st.users.map(u => `<tr><td><b>${esc(u.username)}</b>${st.me && u.username === st.me.username ? ' <span class="badge ok">you</span>' : ''}</td><td><select class="small uRole" data-u="${esc(u.username)}"><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>admin</option><option value="standard" ${u.role === 'standard' ? 'selected' : ''}>standard</option></select></td><td class="muted">${u.lastLogin ? ago(u.lastLogin) : 'never'}</td><td>${u.sessions}</td><td class="nowrap"><button class="small uReset" data-u="${esc(u.username)}">Reset password</button> <button class="small uDel" data-u="${esc(u.username)}">✕</button></td></tr>`).join('')}</tbody></table>
        <div class="inline" style="margin-top:8px"><input type="text" id="nuName" placeholder="username" style="width:130px" autocomplete="off"><input type="password" id="nuPw" placeholder="password (8+)" style="width:150px" autocomplete="new-password"><select id="nuRole"><option value="standard">standard</option><option value="admin">admin</option></select><button class="primary" id="nuAdd">Add user</button></div>
        <p class="muted tiny" style="margin:6px 0 0"><b>admin</b>: everything. <b>standard</b>: every page read-only, their own dashboard layout and the browser speed test; no settings, no UDM Pro or Pi tests, no exports, no security.</p>
      </div>
      <div class="card"><h3>Two-factor codes ${st.totpEnabled ? '<span class="right ok">on</span>' : '<span class="right muted">off</span>'}</h3>
        ${st.totpEnabled
          ? `<p>Sign-in requires your password and a 6-digit code from your authenticator app.</p><div class="field"><label>Password</label><input type="password" id="totpPw"></div><div class="inline"><button class="danger" id="totpOff">Turn off 2FA</button></div>`
          : `<p class="muted">Adds a code from Google Authenticator, Aegis, Bitwarden, 1Password or any TOTP app. Even a leaked password then cannot sign in.</p><div id="totpBox"><button class="primary" id="totpStart">Set up 2FA</button></div>`}
        <h3 style="margin-top:16px">HTTPS ${st.https || st.proxyHttps ? '<span class="right ok">on</span>' : '<span class="right muted">off</span>'}</h3>
        ${st.https
          ? `<p class="muted">Traffic between browsers and this server is encrypted with a self-signed certificate. Each device warns once until the certificate is installed on it.</p><div class="inline"><a href="tls/linewatch-cert.crt" download="linewatch-cert.crt"><button>Download certificate</button></a></div>`
          : st.proxy
            ? `<p class="muted">Linewatch sits behind a reverse proxy on this machine (Caddy). ${st.proxyHttps ? 'The proxy terminates HTTPS with its own certificate; there is nothing to turn on here.' : 'The proxy is passing plain HTTP: add a <span class="mono">tls internal</span> line to its site block instead of turning HTTPS on here.'}</p>`
            : `<p class="muted">Encrypts the traffic between browsers and this server with a self-signed certificate made here, for every name and address the server answers to. The service restarts on the same port; sign-in sessions are kept.</p><div class="inline"><button class="primary" id="tlsOn" ${st.opensslAvailable ? '' : 'disabled title="openssl is not installed on the server"'}>Turn on HTTPS</button></div>`}
        ${st.proxy ? '' : `<details style="margin-top:8px"><summary class="muted tiny" style="cursor:pointer">Removing the browser warning: install the certificate once per device</summary><div class="tiny" style="margin-top:6px;line-height:1.6">
          <b>Windows</b>: download it, double-click the .crt → Install Certificate → Local Machine → Place all certificates in the following store → <i>Trusted Root Certification Authorities</i>. Restart the browser.<br>
          <b>Android</b>: Settings → Security → Encryption &amp; credentials → Install a certificate → <i>CA certificate</i> → pick the file.<br>
          <b>iPhone / iPad</b>: open the download in Safari, allow the profile, install it under Settings → General → VPN &amp; Device Management, then switch it on under General → About → Certificate Trust Settings.</div></details>`}
        <h3 style="margin-top:16px">Sessions</h3>
        <table><thead><tr><th>User</th><th>Where</th><th>Browser</th><th>Last seen</th><th></th></tr></thead><tbody>${st.sessions.map(s => `<tr><td>${esc(s.user || '')} <span class="muted tiny">${esc(s.role || '')}</span></td><td>${esc(s.ip || '')}${s.current ? ' <span class="badge ok">this</span>' : ''}</td><td class="muted tiny" title="${esc(s.ua)}">${esc((s.ua || '').replace(/^Mozilla\/5\.0 /, '').slice(0, 48))}</td><td>${ago(s.lastSeen)}</td><td>${s.current ? '' : `<button class="small revoke" data-id="${s.id}">Sign out</button>`}</td></tr>`).join('')}</tbody></table>
        <div class="inline" style="margin-top:8px"><button id="revokeOthers" ${st.sessions.length > 1 ? '' : 'disabled'}>Sign out other sessions</button><button id="logoutBtn">Sign out here</button></div>
      </div>
    </div>
    <h2>Audit log</h2>
    <div class="card"><table><thead><tr><th>When</th><th>Event</th><th>Address</th><th>Detail</th></tr></thead><tbody>${st.events.map(e => `<tr><td class="muted">${fmtDate(Date.parse(e.ts))}</td><td class="${evClass(e.event)}">${esc(EVENT_TEXT[e.event] || e.event)}</td><td>${esc(e.ip || '')}</td><td class="muted">${esc(e.detail || '')}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No events yet.</td></tr>'}</tbody></table>
    <p class="muted tiny">Lockout after ${st.limits.lockFails} failures in ${st.limits.lockMinutes} min · security changes ask for the password again after ${st.limits.reauthMinutes} min · sessions last ${st.limits.sessionDays} days · full log in ${esc(st.dataDir)}/security.log</p></div>`;
  const act = async (fn, okMsg) => { try { await fn(); if (okMsg) toast(okMsg); views.security(); } catch (e) { toast(e.message, true); } };
  $('#pwChange').onclick = () => { if ($('#pwNew').value !== $('#pwNew2').value) return toast('New passwords differ', true); act(() => L.security.changePassword($('#pwCur').value, $('#pwNew').value), 'Password changed'); };
  const saveOptions = () => act(() => L.security.setOptions({ lanOnly: $('#optLan').checked, idleMinutes: Number($('#optIdle').value), guestEnabled: $('#optGuest').checked }), 'Options saved');
  $('#optSave').onclick = saveOptions; $('#optIdleSave').onclick = saveOptions;
  if ($('#tlsOn')) $('#tlsOn').onclick = () => { if (!confirm('Create a certificate and restart on HTTPS? Every browser will warn once until the certificate is installed on it.')) return; act(async () => {
    const r = await L.security.tlsEnable();
    const target = `https://${location.hostname}:${r.port}/#security`;
    toast(`Certificate created. Restarting on HTTPS; this page will open ${target} in a few seconds.`);
    setTimeout(() => { location.href = target; }, 7000);
  }); };
  $('#nuAdd').onclick = () => act(() => L.security.addUser($('#nuName').value, $('#nuPw').value, $('#nuRole').value), 'User added');
  document.querySelectorAll('.uRole').forEach(s => { s.onchange = () => act(() => L.security.setRole(s.dataset.u, s.value), 'Role changed'); });
  document.querySelectorAll('.uReset').forEach(b => { b.onclick = () => { const pw = prompt(`New password for ${b.dataset.u} (8+ characters). They will be signed out everywhere.`); if (pw) act(() => L.security.resetPassword(b.dataset.u, pw), 'Password reset'); }; });
  document.querySelectorAll('.uDel').forEach(b => { b.onclick = () => { if (confirm(`Delete user ${b.dataset.u}?`)) act(() => L.security.deleteUser(b.dataset.u), 'User deleted'); }; });
  $('#revokeOthers').onclick = () => act(() => L.security.revokeOthers(), 'Other sessions signed out');
  $('#logoutBtn').onclick = () => L.logout();
  document.querySelectorAll('.revoke').forEach(b => { b.onclick = () => act(() => L.security.revoke(b.dataset.id), 'Session signed out'); });
  if ($('#totpStart')) $('#totpStart').onclick = async () => { try {
    const r = await L.security.totpSetup();
    $('#totpBox').innerHTML = `<p>1. In your authenticator app tap <b>+</b> → <b>Scan a QR code</b>:</p><div class="qrbox">${qrSvg(r.url, { size: 184, label: 'Two-factor setup code' })}</div><p class="muted tiny" style="margin-top:8px">No camera? Enter this setup key (time-based, 6 digits):</p><div class="secret">${esc(r.secret.replace(/(.{4})/g, '$1 ').trim())}</div><p>2. Enter the 6-digit code it shows:</p><div class="inline"><input type="text" id="totpCode" inputmode="numeric" placeholder="000000" style="width:120px"><button class="primary" id="totpConfirm">Turn on 2FA</button></div>`;
    $('#totpConfirm').onclick = () => act(() => L.security.totpEnable($('#totpCode').value), 'Two-factor codes are on');
  } catch (e) { toast(e.message, true); } };
  if ($('#totpOff')) $('#totpOff').onclick = () => act(() => L.security.totpDisable($('#totpPw').value), 'Two-factor codes are off');
};

// ---------- settings ---------------------------------------------------------------------------
views.settings = async () => {
  const s = await L.settings.get();
  const u = s.unifi, sp = s.speed, n = s.notify, nas = s.nas, pr = s.probes || {}, dn = s.dns || {}, cf = s.config || {}, tr = s.traffic || {};
  const chk = (id, on) => `<input type="checkbox" id="${id}" ${on ? 'checked' : ''}>`;
  const EVENTS = { newDevice: 'A device joins that was never seen before', wanDown: 'Internet or a network device goes down / comes back', slowSpeed: 'A UDM Pro speed test is below the threshold', configChange: 'The console\'s configuration changes', probeDown: 'A probe target stops answering / answers again', portChange: 'A switch port drops speed, loses duplex or shows errors', dnsFail: 'A resolver stops answering or a static record answers wrongly', nasFailed: 'Writing to the NAS or the backup fails', threat: 'UniFi blocks a threat (can be chatty)', dailySummary: 'A summary of yesterday every morning' };
  view.innerHTML = `<h1>Settings</h1>
    <div class="form">
    <div class="section-head"><h2>UniFi</h2></div>
    <div class="card">
      <div class="field"><label>Console address</label><input type="text" id="uHost" value="${esc(u.host)}"><div class="hint">The UDM Pro, usually https://192.168.1.1. Its certificate is self-signed; Linewatch accepts it for this address only.</div></div>
      <div class="field"><label>API key</label><input type="password" id="uKey" value="${esc(u.apiKey)}" placeholder="paste the key" autocomplete="off"><div class="hint">UniFi Network → Settings → Control Plane → Integrations → Create API key. Stored on the Pi only (settings.json, mode 600) and never sent to a browser.</div></div>
      <div class="field"><label>Site</label><input type="text" id="uSite" value="${esc(u.site)}" style="width:160px"></div>
      <div class="field"><label>Poll every</label><div class="inline"><input type="number" id="uPoll" min="10" max="600" value="${u.pollSeconds}" style="width:90px"> seconds · system log every <input type="number" id="uEv" min="30" max="3600" value="${u.eventSeconds}" style="width:90px"> seconds</div></div>
      <div class="inline"><button class="primary" id="uSave">Save</button><button id="uTest">Test connection</button><span id="uResult" class="small"></span></div>
    </div>

    <div class="section-head"><h2>Configuration tracking &amp; data usage</h2></div>
    <div class="card">
      <div class="field"><label>Track configuration</label><div class="inline">${chk('cfOn', cf.enabled !== false)} read the console's configuration every <input type="number" id="cfEvery" min="1" max="1440" value="${cf.everyMinutes || 5}" style="width:80px"> minutes</div><div class="hint">Networks, Wi-Fi networks, firewall policies, port forwards, routes, traffic rules, DNS records, fixed addresses, site settings, device settings and the console itself. Every difference lands on the Changes page with the fields that changed. Read-only; secrets are never stored.</div></div>
      <div class="field"><label>Copy usage figures</label><div class="inline">${chk('trOn', tr.importHourly !== false)} copy UniFi's hourly per-client and per-site byte counters every hour</div><div class="hint">The console keeps a week of hourly figures; Linewatch keeps them forever for the Usage page and the client pages.</div></div>
      <div class="inline"><button class="primary" id="cfSave">Save</button></div>
    </div>

    <div class="section-head"><h2>Latency probes</h2></div>
    <div class="card">
      <div class="field"><label>Probe</label><div class="inline">${chk('prOn', pr.enabled !== false)} every <input type="number" id="prEvery" min="15" max="3600" value="${pr.everySeconds || 60}" style="width:80px"> seconds · <input type="number" id="prCount" min="1" max="20" value="${pr.count || 5}" style="width:70px"> pings per round</div></div>
      <div class="field"><label>Targets</label><textarea id="prTargets" rows="5" placeholder="Gateway, 192.168.1.1, icmp&#10;NAS, 192.168.1.204, tcp, 445&#10;Home Assistant, homeassistant.local, http, 8123&#10;ISP gateway, $isp, icmp">${esc((pr.targets || []).map(t => [t.name, t.host, t.kind || 'icmp', t.port].filter(x => x != null && x !== '').join(', ')).join('\n'))}</textarea><div class="hint">One per line: name, host, kind, port. Kinds: <b>icmp</b> (ping), <b>tcp</b> (connect to a port), <b>http</b> (a GET; any answer counts). The host <span class="mono">$isp</span> means the ISP's first hop as the UDM Pro reports it, <span class="mono">$gateway</span> the console.</div></div>
      <div class="field"><label>Call it slow above</label><div class="inline"><input type="number" id="prRtt" min="1" value="${pr.rttWarnMs || 100}" style="width:90px"> ms · lossy above <input type="number" id="prLoss" min="1" max="100" value="${pr.lossWarnPct || 20}" style="width:70px"> % loss</div></div>
      <div class="inline"><button class="primary" id="prSave">Save</button></div>
    </div>

    <div class="section-head"><h2>DNS checks</h2></div>
    <div class="card">
      <div class="field"><label>Check DNS</label><div class="inline">${chk('dnOn', dn.enabled !== false)} every <input type="number" id="dnEvery" min="1" max="1440" value="${dn.everyMinutes || 5}" style="width:80px"> minutes</div></div>
      <div class="field"><label>Resolvers</label><textarea id="dnResolvers" rows="3" placeholder="Gateway, 192.168.1.1&#10;Cloudflare, 1.1.1.1">${esc((dn.resolvers || []).map(r => [r.name, r.ip].join(', ')).join('\n'))}</textarea><div class="hint">One per line: name, address. Put the console first so local names are checked through it.</div></div>
      <div class="field"><label>Names to resolve</label><textarea id="dnNames" rows="3">${esc((dn.names || []).join('\n'))}</textarea><div class="hint">Public names, one per line, resolved through every resolver. Only latency and failures are tracked for these; their answers change all the time.</div></div>
      <div class="field"><label>Static records</label><div class="inline">${chk('dnStatic', dn.includeStatic !== false)} also resolve the console's own DNS records and check the answers against them</div></div>
      <div class="inline"><button class="primary" id="dnSave">Save</button></div>
    </div>

    <div class="section-head"><h2>Speed tests</h2></div>
    <div class="card">
      <div class="field"><label>UDM Pro test</label><div class="inline">${chk('gwOn', sp.gateway.enabled)} allowed · ${chk('gwImport', sp.gateway.importHistory)} import UniFi's own daily results · run every <input type="number" id="gwEvery" min="0" max="168" value="${sp.gateway.everyHours}" style="width:70px"> hours (0 = only UniFi's schedule)</div><div class="hint">Each run moves about a gigabyte in each direction through your WAN. UniFi already runs one a day; Linewatch imports it.</div></div>
      <div class="field"><label>Pi test</label><div class="inline">${chk('piOn', sp.pi.enabled)} allowed · every <input type="number" id="piEvery" min="0" max="168" value="${sp.pi.everyHours}" style="width:70px"> hours (0 = manual only)</div></div>
      <div class="field"><label>librespeed-cli</label><input type="text" id="piBin" value="${esc(sp.pi.binary)}" placeholder="auto: /opt/linewatch-tools/librespeed-cli"><div class="hint">Leave empty unless you installed it elsewhere. Server id (optional): <input type="text" id="piServer" value="${esc(sp.pi.server)}" style="width:80px"></div></div>
      <div class="field"><label>iperf3 server</label><div class="inline">${chk('ipOn', sp.iperf.serverEnabled)} run on the Pi, port <input type="number" id="ipPort" value="${sp.iperf.port}" style="width:90px"></div></div>
      <div class="field"><label>iperf3 targets</label><textarea id="ipTargets" rows="3" placeholder="Desktop PC, 192.168.1.50, 5201">${esc(sp.iperf.targets.map(t => [t.name, t.host, t.port || 5201].join(', ')).join('\n'))}</textarea><div class="hint">One per line: name, address, port. Each machine must be running <span class="mono">iperf3 -s</span>.</div></div>
      <div class="field"><label>Quiet hours</label><div class="inline"><input type="time" id="qFrom" value="${esc(sp.quiet.from)}"> to <input type="time" id="qTo" value="${esc(sp.quiet.to)}"><span class="muted small">no scheduled tests (for example while MediaLedger scans)</span></div></div>
      <div class="field"><label>Slow internet below</label><div class="inline"><input type="number" id="slow" value="${sp.slowMbps}" style="width:90px"> Mbit/s download (UDM Pro test)</div></div>
      <div class="inline"><button class="primary" id="spSave">Save</button></div>
    </div>

    <div class="section-head"><h2>NAS</h2></div>
    <div class="card">
      <div class="field"><label>Save to the NAS</label>${chk('nasOn', nas.enabled)}</div>
      <div class="field"><label>Folder</label><input type="text" id="nasDir" value="${esc(nas.dir)}"><div class="hint">Where the installer mounted the share (default /mnt/linewatch). Linewatch refuses to write when it is not mounted, so the SD card never fills up by accident.</div></div>
      <div class="field"><label>Daily files at</label><div class="inline"><input type="time" id="nasDaily" value="${esc(nas.dailyTime)}"> · backup at <input type="time" id="nasBk" value="${esc(nas.backupTime)}"> · keep <input type="number" id="nasKeep" min="1" max="365" value="${nas.keepBackups}" style="width:70px"> backups</div></div>
      <div class="field"><label>Keep in the database</label><div class="inline"><input type="number" id="retS" min="1" max="3650" value="${s.retention.samplesDays}" style="width:80px"> days of 30-second samples (hourly figures forever) · <input type="number" id="retL" min="1" max="3650" value="${s.retention.syslogDays}" style="width:80px"> days of syslog · <input type="number" id="retP" min="1" max="3650" value="${s.retention.probesDays || 90}" style="width:80px"> days of probe results</div><div class="hint">Events, clients, addresses, the change log, usage figures and speed tests are never deleted. The NAS keeps its daily copies forever.</div></div>
      <div class="inline"><button class="primary" id="nasSave">Save</button></div>
    </div>

    <div class="section-head"><h2>Syslog</h2></div>
    <div class="card">
      <div class="field"><label>Receive syslog</label><div class="inline">${chk('slOn', s.syslog.enabled)} on UDP port <input type="number" id="slPort" value="${s.syslog.port}" style="width:90px"></div><div class="hint">Ports below 1024 need extra privileges; keep 5514. See the Syslog page for the UniFi side.</div></div>
      <div class="inline"><button class="primary" id="slSave">Save</button></div>
    </div>

    <div class="section-head"><h2>Notifications</h2></div>
    <div class="card">
      <div class="field"><label>Webhook URL</label><input type="text" id="nWeb" value="${esc(n.webhookUrl)}" placeholder="http://homeassistant.local:8123/api/webhook/linewatch"><div class="hint">Gets a JSON POST: { app, event, title, message, at }. Works with Home Assistant, ntfy, Discord and the like.</div></div>
      <div class="field"><label>E-mail</label><div class="inline">${chk('mOn', n.email.enabled)} <input type="text" id="mHost" value="${esc(n.email.host)}" placeholder="smtp.gmail.com" style="width:170px"> port <input type="number" id="mPort" value="${n.email.port}" style="width:70px"> <label class="inline small">${chk('mSecure', n.email.secure)} TLS on connect (465)</label></div></div>
      <div class="field"><label></label><div class="inline"><input type="text" id="mUser" value="${esc(n.email.user)}" placeholder="user" style="width:170px"><input type="password" id="mPass" value="${esc(n.email.pass)}" placeholder="app password" style="width:150px"><input type="text" id="mTo" value="${esc(n.email.to)}" placeholder="to" style="width:190px"></div></div>
      <div class="field"><label>Tell me when</label><div>${Object.entries(EVENTS).map(([k, v]) => `<label class="inline small" style="display:flex"><input type="checkbox" class="nEv" value="${k}" ${n.events[k] ? 'checked' : ''}> ${v}</label>`).join('')}</div></div>
      <div class="field"><label>Summary at</label><input type="time" id="nDaily" value="${esc(n.dailyTime)}" style="width:120px"></div>
      <div class="inline"><button class="primary" id="nSave">Save</button><button id="nTest">Send a test</button></div>
    </div>

    <div class="section-head"><h2>Home Assistant</h2></div>
    <div class="card"><p class="small">Read-only status JSON (WAN up, throughput, latency, clients, last speed test, every probe target, DNS, changes in the last 24 hours, data usage today and this month, ports down) for REST sensors:</p><div class="inline"><span class="mono small" id="haUrl">…</span><button class="small" id="haRotate">New key</button></div><p class="muted tiny" style="margin:6px 0 0">A ready-made sensor package is in docs/RASPBERRY-PI.md. The webhook above also delivers every notification as a JSON POST.</p></div>

    <div class="section-head"><h2>Appearance</h2></div>
    <div class="card"><div class="field"><label>Colour theme</label><select id="theme">${THEMES.map(([k, v]) => `<option value="${k}" ${k === currentTheme() ? 'selected' : ''}>${v}</option>`).join('')}</select><div class="hint">The same palettes as MediaLedger; saved in this browser. The dashboard layout is edited on the dashboard itself and saved per account.</div></div></div>
    </div>`;
  const save = async (patch, msg = 'Saved') => { try { await L.settings.set(patch); toast(msg); } catch (e) { toast(e.message, true); } };
  const lines = (id) => $('#' + id).value.split('\n').map(l => l.split(',').map(x => x.trim())).filter(p => p[0] || p[1]);
  const unifiPatch = () => ({ host: $('#uHost').value.trim(), apiKey: $('#uKey').value.trim(), site: $('#uSite').value.trim() || 'default', pollSeconds: Number($('#uPoll').value), eventSeconds: Number($('#uEv').value) });
  $('#uSave').onclick = async () => { await save({ unifi: unifiPatch() }, 'UniFi settings saved; polling restarted'); setTimeout(refreshBadges, 4000); };
  $('#uTest').onclick = async () => { $('#uResult').textContent = 'Testing…'; const r = await L.unifi.test(unifiPatch()); $('#uResult').innerHTML = r.ok ? `<span class="ok">Connected: Network ${esc(r.version || '')}, ${esc(r.gateway && r.gateway.model || '')}, ${r.clients} clients, ${r.devices} devices${r.wanSpeed ? `, WAN link ${r.wanSpeed.linkMbps} Mbit/s` : ''}</span>` : `<span class="bad">${esc(r.error)}</span>`; };
  $('#cfSave').onclick = () => save({ config: { enabled: $('#cfOn').checked, everyMinutes: Number($('#cfEvery').value) || 5 }, traffic: { importHourly: $('#trOn').checked } });
  $('#prSave').onclick = () => save({ probes: { enabled: $('#prOn').checked, everySeconds: Number($('#prEvery').value) || 60, count: Number($('#prCount').value) || 5, rttWarnMs: Number($('#prRtt').value) || 100, lossWarnPct: Number($('#prLoss').value) || 20, targets: lines('prTargets').filter(p => p[1]).map(([name, host, kind, port]) => ({ name: name || host, host, kind: ['icmp', 'tcp', 'http'].includes((kind || '').toLowerCase()) ? kind.toLowerCase() : 'icmp', ...(port ? { port: Number(port) } : {}) })) } }, 'Probes saved; a new round starts shortly');
  $('#dnSave').onclick = () => save({ dns: { enabled: $('#dnOn').checked, everyMinutes: Number($('#dnEvery').value) || 5, includeStatic: $('#dnStatic').checked, resolvers: lines('dnResolvers').filter(p => p[1] || /^\d/.test(p[0])).map(([name, ip]) => (ip ? { name, ip } : { name: name, ip: name })), names: $('#dnNames').value.split('\n').map(x => x.trim().toLowerCase()).filter(Boolean) } }, 'DNS checks saved');
  $('#spSave').onclick = () => save({ speed: {
    gateway: { enabled: $('#gwOn').checked, importHistory: $('#gwImport').checked, everyHours: Number($('#gwEvery').value) },
    pi: { enabled: $('#piOn').checked, everyHours: Number($('#piEvery').value), binary: $('#piBin').value.trim(), server: $('#piServer').value.trim() },
    iperf: { serverEnabled: $('#ipOn').checked, port: Number($('#ipPort').value) || 5201, targets: lines('ipTargets').filter(p => p[1]).map(([name, host, port]) => ({ name, host, port: Number(port) || 5201 })) },
    quiet: { from: $('#qFrom').value, to: $('#qTo').value }, slowMbps: Number($('#slow').value) || 0,
  } });
  $('#nasSave').onclick = () => save({ nas: { enabled: $('#nasOn').checked, dir: $('#nasDir').value.trim(), dailyTime: $('#nasDaily').value, backupTime: $('#nasBk').value, keepBackups: Number($('#nasKeep').value) }, retention: { samplesDays: Number($('#retS').value), syslogDays: Number($('#retL').value), probesDays: Number($('#retP').value) || 90 } });
  $('#slSave').onclick = () => save({ syslog: { enabled: $('#slOn').checked, port: Number($('#slPort').value) || 5514 } });
  $('#nSave').onclick = () => save({ notify: { webhookUrl: $('#nWeb').value.trim(), dailyTime: $('#nDaily').value, email: { enabled: $('#mOn').checked, host: $('#mHost').value.trim(), port: Number($('#mPort').value), secure: $('#mSecure').checked, user: $('#mUser').value.trim(), pass: $('#mPass').value, from: $('#mUser').value.trim(), to: $('#mTo').value.trim() }, events: Object.fromEntries([...document.querySelectorAll('.nEv')].map(x => [x.value, x.checked])) } });
  $('#nTest').onclick = async () => { try { const r = await L.notifyTest(); const parts = [r.webhook ? `webhook ${r.webhook.ok ? 'ok' : 'failed: ' + (r.webhook.error || r.webhook.status)}` : null, r.email ? `e-mail ${r.email.ok ? 'sent' : 'failed: ' + r.email.error}` : null].filter(Boolean); toast(parts.length ? parts.join(' · ') : 'Nothing configured yet', !parts.length || parts.some(p => /failed/.test(p))); } catch (e) { toast(e.message, true); } };
  $('#theme').onchange = e => applyTheme(e.target.value);
  L.status.info().then(r => { $('#haUrl').textContent = r.url; }).catch(() => {});
  $('#haRotate').onclick = async () => { if (!confirm('Make a new key? The old URL stops working.')) return; try { const r = await L.status.rotate(); $('#haUrl').textContent = r.url; } catch (e) { toast(e.message, true); } };
};

// ---------- about --------------------------------------------------------------------------------
views.about = async () => {
  const info = await L.appInfo();
  view.innerHTML = `<h1>About</h1>
    <div class="grid2">
      <div class="card">
        <div class="inline"><img src="logo.svg" alt="" style="width:56px;height:56px"><div><div style="font-size:20px;font-weight:700">Linewatch <span class="muted">v${esc(info.version)}</span></div><div class="muted">Network logger for a UniFi home network</div></div></div>
        <p class="muted" style="margin:12px 0 0">Logs what your UDM Pro sees (internet health, throughput, clients, network gear, switch ports, Wi-Fi radios and its system log), tracks every configuration change on the console, probes latency and DNS from the Pi, copies the console's usage counters, runs speed tests from the console, the Pi and your own devices, and writes everything to the NAS every night. Runs on your Pi; the only outside calls are speed tests, the probes you configure and the update check.</p>
        <table class="kv" style="margin-top:12px">
          <tr><td>Author</td><td>AxialForge (Joseph Costarella)</td></tr><tr><td>License</td><td>MIT</td></tr>
          <tr><td>Source &amp; releases</td><td><a href="${esc(info.repo)}" target="_blank" rel="noopener">${esc(info.repo)}</a></td></tr>
          <tr><td>Sibling app</td><td>MediaLedger (same Pi, same look)</td></tr>
        </table>
      </div>
      <div class="card">
        <h3>Updates</h3>
        <div class="status-line" id="updLine">Press Check for updates. Installing on the Pi is one command: sudo linewatch-update.</div>
        <div class="inline" style="margin-top:10px"><button class="primary" id="chkUpd">Check for updates</button></div>
        <h3 style="margin-top:16px">Runtime</h3>
        <table class="kv">
          <tr><td>Node</td><td>${esc(info.node)}</td></tr><tr><td>Host</td><td>${esc(info.hostname)} · ${esc(info.platform)} · ${info.cpus} cores</td></tr>
          <tr><td>librespeed-cli</td><td>${info.tools.librespeed ? `<span class="mono">${esc(info.tools.librespeed)}</span>` : '<span class="warn">not found</span>'}</td></tr>
          <tr><td>iperf3</td><td>${info.tools.iperf3 ? `<span class="mono">${esc(info.tools.iperf3)}</span>` : '<span class="warn">not found</span>'}</td></tr>
          <tr><td>Data folder</td><td class="mono">${esc(info.dataDir)}</td></tr>
          <tr><td>Database</td><td>${fmtBytes(info.db.size)} · ${info.db.samples.toLocaleString()} samples · ${info.db.events.toLocaleString()} events · ${info.db.clients.toLocaleString()} clients · ${info.db.speedtests.toLocaleString()} speed tests · ${(info.db.changes || 0).toLocaleString()} changes · ${(info.db.configObjects || 0).toLocaleString()} configuration objects</td></tr>
        </table>
      </div>
    </div>
    <h2>Credits</h2>
    <div class="card"><table class="kv">
      <tr><td>SQLite</td><td>Storage via Node's built-in module · public domain</td></tr>
      <tr><td>librespeed-cli</td><td>Pi speed test · LGPL-3.0, installed separately</td></tr>
      <tr><td>iperf3</td><td>LAN throughput · BSD, from the Debian package</td></tr>
      <tr><td>ping</td><td>Latency probes · iputils, part of the OS</td></tr>
      <tr><td>UniFi</td><td>Data comes from your own console's local API; Linewatch is not affiliated with Ubiquiti</td></tr>
    </table></div>`;
  $('#chkUpd').onclick = async () => { $('#updLine').textContent = 'Checking…'; const r = await L.update.check(); $('#updLine').textContent = r.message; const p = $('#updatePill'); p.hidden = r.state !== 'available'; p.textContent = 'update'; };
};

// ---------- router -----------------------------------------------------------
let currentView = 'dashboard';
async function route() {
  const hash = location.hash.slice(1) || 'dashboard';
  let [name, arg] = hash.split('/');
  if (!views[name]) name = 'dashboard';
  if (me.role === 'guest' && !['dashboard', 'speed', 'internet', 'probes', 'about'].includes(name)) name = 'dashboard';
  currentView = name;
  document.querySelectorAll('.sidebar a').forEach(a => a.classList.toggle('active', a.dataset.view === name));
  if (!view.children.length || view.dataset.view !== name) view.innerHTML = '<div class="empty">Loading…</div>';
  view.dataset.view = name;
  try { await views[name](arg ? decodeURIComponent(arg) : undefined); }
  catch (e) { view.innerHTML = `<div class="empty">Error: ${esc(e.message)}</div>`; }
}
window.addEventListener('hashchange', route);
const closeNav = () => document.body.classList.remove('nav-open');
$('#navToggle').onclick = () => document.body.classList.toggle('nav-open');
$('#navShade').onclick = closeNav;
document.querySelectorAll('.sidebar a').forEach(a => a.addEventListener('click', closeNav));
// Re-draw the dashboard every two minutes so charts move without a reload (not while it is being edited).
setInterval(() => { if (currentView === 'dashboard' && document.visibilityState === 'visible' && !(window.Dash && window.Dash.editing())) route(); }, 120000);
// dash.js loads after this file; a fast /api reply can arrive before it has run, so wait for the
// document (every classic script executed) before the first route.
const scriptsReady = document.readyState === 'loading' ? new Promise(r => document.addEventListener('DOMContentLoaded', r, { once: true })) : Promise.resolve();
Promise.all([loadMe(), scriptsReady]).then(() => { route(); refreshBadges(); });
L.appInfo().then(i => { $('#versionLine').textContent = `v${i.version}`; }).catch(() => {});
