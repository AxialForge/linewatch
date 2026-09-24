'use strict';
/* Renderer: hash-routed views over window.lw (webbridge.js). No frameworks; same structure as MediaLedger. */
const L = window.lw;
const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');

// ---------- helpers -----------------------------------------------------------
const fmtBytes = b => { if (b == null) return ''; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let n = Number(b); while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; } return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`; };
const fmtDate = ms => ms ? new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
const fmtTime = ms => ms ? new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
const fmtAgo = ms => { if (!ms) return 'never'; const d = (Date.now() - ms) / 1000; if (d < 60) return `${Math.max(0, Math.round(d))} s ago`; if (d < 5400) return Math.round(d / 60) + ' min ago'; if (d < 172800) return Math.round(d / 3600) + ' h ago'; return Math.round(d / 86400) + ' days ago'; };
const fmtUptime = (s) => { if (s == null) return ''; const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`; };
// Network rates are bits per second everywhere (UniFi's byte rates are converted by the server).
const mbps = (bps) => bps == null ? null : bps / 1e6;
const fmtMbps = (m, digits) => { if (m == null || isNaN(m)) return '—'; const d = digits != null ? digits : m >= 100 ? 0 : m >= 10 ? 1 : 2; return `${Number(m).toFixed(d)} Mbit/s`; };
const fmtBps = (bps) => bps == null ? '—' : bps >= 1e6 ? fmtMbps(bps / 1e6) : `${Math.round(bps / 1e3)} kbit/s`;
const fmtRate = (bps) => bps == null ? '—' : bps >= 1e6 ? (bps / 1e6).toFixed(1) + ' MB/s' : (bps / 1e3).toFixed(0) + ' kB/s'; // bytes, for the Pi's own interface
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const isAdmin = () => me.role === 'admin';
const SRC_LABEL = { gateway: 'UDM Pro', pi: 'Pi', browser: 'Browser', iperf: 'iperf3' };
const srcBadge = (s) => `<span class="srcbadge ${esc(s)}">${esc(SRC_LABEL[s] || s)}</span>`;
const store = { get: (k, d) => { try { const v = localStorage.getItem('linewatch.' + k); return v == null ? d : v; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem('linewatch.' + k, v); } catch { /* blocked */ } } };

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
    const [clients, devices] = await Promise.all([L.clients.list(), L.devices.list()]);
    const unknown = clients.filter(c => !c.known).length; const p = $('#newCount'); p.textContent = unknown; p.hidden = !unknown;
    const off = devices.filter(d => d.state !== 1).length; const d = $('#devCount'); d.textContent = off; d.hidden = !off;
    const nas = await L.nas.status(); $('#nasPill').hidden = nas.ok || !nas.enabled;
  } catch { /* ignore */ }
}
setInterval(paintLive, 5000);

L.live.onTick(t => {
  liveState = { ...liveState, ok: true, error: null, lastPoll: t.ts }; paintLive();
  if (currentView === 'dashboard') paintLiveTiles(t);
});
L.live.onError(e => { liveState = { ...liveState, ok: false, error: e.error }; paintLive(); });
L.live.onEvents(() => { if (currentView === 'events' || currentView === 'dashboard') route(); });

// Speed-test progress in the sidebar (any page).
L.speed.onProgress(p => {
  const box = $('#speedProgress'); box.hidden = !p.running && !p.error && !p.message;
  $('#speedMsg').textContent = p.error ? `${SRC_LABEL[p.source] || p.source}: ${p.error}` : `${SRC_LABEL[p.source] || p.source}: ${p.message || ''}`;
  if (!p.running) { setTimeout(() => { box.hidden = true; }, 8000); if (currentView === 'speed' || currentView === 'dashboard') route(); if (p.error) toast(p.error, true); }
});

// ---------- dashboard -----------------------------------------------------------
const views = {};
let dashRange = store.get('range', '24h');
function paintLiveTiles(t) {
  const set = (id, v) => { const n = document.querySelector(`#${id} .value`); if (n) n.innerHTML = v; };
  set('tDown', fmtMbps(mbps(t.rx_bps))); set('tUp', fmtMbps(mbps(t.tx_bps))); set('tLat', t.latency_ms == null ? '—' : `${t.latency_ms} ms`); set('tClients', t.clients ?? '—');
  const w = document.querySelector('#tWan .value'); if (w) w.innerHTML = t.wan_up ? '<span class="ok">Up</span>' : '<span class="bad">Down</span>';
}
views.dashboard = async () => {
  const [d, s] = await Promise.all([L.data.dashboard(), L.data.series(dashRange)]);
  const h = d.health || {};
  liveState = d.poll; paintLive();
  const setup = !d.poll.hasKey ? `<div class="card warnbox" style="margin-bottom:14px"><b>Connect Linewatch to your UDM Pro.</b> ${isAdmin() ? 'Open <a href="#settings">Settings → UniFi</a>, paste an API key (UniFi Network → Settings → Control Plane → Integrations → Create API key) and press Test.' : 'An admin has to add the UniFi API key under Settings.'}</div>` : (!d.poll.ok && d.poll.error ? `<div class="card warnbox" style="margin-bottom:14px"><b>UniFi is not answering:</b> ${esc(d.poll.error)}</div>` : '');
  const gw = d.speed.gateway, g30 = d.speed.gateway30 || {};
  const pts = s.points;
  view.innerHTML = `<h1>Dashboard</h1>
    <div class="livebar"><span class="dot ${d.poll.ok ? 'ok' : d.poll.error ? 'bad' : ''}"></span>${d.poll.ok ? `Live from the UDM Pro · updates every poll` : 'Waiting for data'}${h.gw && h.gw.version ? ` · UniFi OS gateway ${esc(h.gw.version)}` : ''}${h.wan_speed ? ` · WAN port ${esc(h.wan_speed.port || '')} linked at ${h.wan_speed.linkMbps} Mbit/s` : ''}</div>
    ${setup}
    <div class="tiles">
      ${tile(h.wan_up === 0 ? 'badt' : h.wan_up ? 'okt' : '', 'Internet', h.wan_up == null ? '—' : h.wan_up ? '<span class="ok">Up</span>' : '<span class="bad">Down</span>', `${esc(h.isp || '')}${d.availability7d != null ? ` · ${d.availability7d}% up (7 d)` : ''}`, 'tWan')}
      ${tile('', 'Download now', fmtMbps(mbps(h.rx_bps)), `peak ${fmtMbps(mbps(Math.max(0, ...pts.map(p => p.rx_max || 0))))} (${RANGE_LABEL[dashRange]})`, 'tDown')}
      ${tile('', 'Upload now', fmtMbps(mbps(h.tx_bps)), `peak ${fmtMbps(mbps(Math.max(0, ...pts.map(p => p.tx_max || 0))))}`, 'tUp')}
      ${tile(h.latency_ms > 80 ? 'warnt' : '', 'Latency', h.latency_ms == null ? '—' : `${h.latency_ms} ms`, h.monitors && h.monitors.length ? esc(h.monitors.map(m => `${m.target} ${m.latency} ms`).join(' · ')) : 'UniFi WAN monitor', 'tLat')}
      ${linkTile('#clients', tile('', 'Clients online', h.clients ?? (d.clients.online || 0), `${h.wired ?? '—'} wired · ${h.wireless ?? '—'} Wi-Fi${d.clients.newToday ? ` · <b>${d.clients.newToday} new today</b>` : ''}`, 'tClients'))}
      ${linkTile('#devices', tile(d.devices.total && d.devices.online < d.devices.total ? 'badt' : '', 'Network gear', `${d.devices.online || 0} / ${d.devices.total || 0}`, 'online'))}
      ${linkTile('#speed', tile(gw && gw.down_mbps < 500 ? 'warnt' : '', 'Last speed test', gw ? `${Math.round(gw.down_mbps)} / ${Math.round(gw.up_mbps)}` : '—', gw ? `Mbit/s down / up · ${gw.ping_ms} ms · ${fmtAgo(gw.ts)}` : 'none yet'))}
      ${me.role !== 'guest' ? linkTile('#nas', tile(d.nas.ok ? 'okt' : 'badt', 'NAS', d.nas.ok ? 'Saving' : 'Not saving', d.nas.ok ? `${d.nas.free != null ? fmtBytes(d.nas.free) + ' free · ' : ''}last write ${fmtAgo(d.nas.lastOk)}` : esc(d.nas.reason || ''))) : ''}
    </div>
    <div class="toolbar" style="margin-top:6px"><span class="muted small">Charts</span>${rangePicker(dashRange)}</div>
    <div class="grid2">
      ${Cards.series([{ name: 'Download', color: COLORS.down, points: pts.map(p => ({ t: p.t, y: mbps(p.rx) })) }, { name: 'Upload', color: COLORS.up, points: pts.map(p => ({ t: p.t, y: mbps(p.tx) })) }], 'WAN throughput', { fmt: v => fmtMbps(v), from: s.from, to: s.to, note: 'average per bucket', marks: pts.filter(p => p.down > 0).map(p => ({ t: p.t, t2: p.t + s.bucket, tip: 'WAN down' })) })}
      ${Cards.series([{ name: 'Latency', color: COLORS.lat, points: pts.map(p => ({ t: p.t, y: p.lat })) }, { name: 'Worst', color: 'var(--bad)', points: pts.map(p => ({ t: p.t, y: p.lat_max })) }], 'Internet latency', { fmt: v => `${Math.round(v)} ms`, from: s.from, to: s.to })}
      ${Cards.series([{ name: 'Clients', color: COLORS.clients, points: pts.map(p => ({ t: p.t, y: p.clients })) }], 'Clients online', { fmt: v => Math.round(v), from: s.from, to: s.to })}
      ${Cards.series([{ name: 'Download', color: COLORS.down, points: d.speedHistory.map(p => ({ t: p.ts, y: p.down_mbps })) }, { name: 'Upload', color: COLORS.up, points: d.speedHistory.map(p => ({ t: p.ts, y: p.up_mbps })) }], 'UDM Pro speed tests (30 days)', { fmt: v => fmtMbps(v, 0), empty: 'No gateway speed tests yet', note: g30.n ? `avg ${Math.round(g30.down)} / ${Math.round(g30.up)} · lowest ${Math.round(g30.down_min)} down` : '' })}
    </div>
    <div class="grid2" style="margin-top:14px">
      <div class="card"><h3>Recent events ${me.role !== 'guest' ? '<a class="right" href="#events">all events →</a>' : ''}</h3><table>${d.recent.map(e => `<tr><td class="muted nowrap">${fmtAgo(e.ts)}</td><td class="wrap"><span class="evsrc">${esc(e.source)}</span> <span class="sev-${esc(e.severity)}">${esc(e.title)}</span><div class="muted tiny wrap">${esc(e.message)}</div></td></tr>`).join('') || '<tr><td class="muted">Nothing in the last two days.</td></tr>'}</table></div>
      <div class="card"><h3>Busiest clients right now</h3><table>${d.topTalkers.map(c => `<tr><td class="wrap">${me.role !== 'guest' ? `<a href="#clients/${encodeURIComponent(c.mac)}">${esc(c.name || c.hostname || c.mac)}</a>` : esc(c.name || c.hostname || c.vendor || 'device')}<div class="muted tiny">${c.is_wired ? 'wired' : 'Wi-Fi'}${c.uplink ? ' · ' + esc(c.uplink) : ''}</div></td><td class="num">↓ ${fmtBps(c.tx_bps)}<br>↑ ${fmtBps(c.rx_bps)}</td></tr>`).join('') || '<tr><td class="muted">Nobody is moving much data.</td></tr>'}</table><p class="muted tiny" style="margin:6px 0 0">Down is what the client receives. Rates are the console's last few seconds.</p></div>
    </div>`;
  $('#rangeSel').onchange = (e) => { dashRange = e.target.value; store.set('range', dashRange); views.dashboard(); };
};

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
  view.innerHTML = `<h1>Internet</h1>
    <div class="tiles">
      ${tile(h.wan_up === 0 ? 'badt' : 'okt', 'WAN', h.wan_up == null ? '—' : h.wan_up ? 'Up' : 'Down', esc(h.isp || ''))}
      ${tile('', 'Availability (7 days)', d.availability7d == null ? '—' : `${d.availability7d}%`, `${d.outages7d} outage${d.outages7d === 1 ? '' : 's'} logged`)}
      ${tile('', 'Latency', h.latency_ms == null ? '—' : `${h.latency_ms} ms`, `${h.drops ?? 0} drop(s) reported by UniFi`)}
      ${tile('', 'WAN link', h.wan_speed ? `${h.wan_speed.linkMbps} Mbit/s` : '—', h.wan_speed ? `port ${esc(h.wan_speed.port || '')}${h.wan_speed.fullDuplex ? ', full duplex' : ''}` : '')}
      ${me.role !== 'guest' ? tile('', 'Public address', h.wan_ip ? `<span class="mono" style="font-size:16px">${esc(h.wan_ip)}</span>` : '—', 'as the UDM Pro sees it') : ''}
      ${tile('', 'Gateway', h.gw ? esc(h.gw.model || 'UDM Pro') : '—', h.gw ? `up ${fmtUptime(h.gw.uptime)} · ${esc(h.gw.version || '')}` : '')}
    </div>
    <div class="grid2">
      ${Cards.series([{ name: 'Average', color: COLORS.lat, points: s.points.map(p => ({ t: p.t, y: p.lat })) }, { name: 'Worst', color: 'var(--bad)', points: s.points.map(p => ({ t: p.t, y: p.lat_max })) }], 'Latency, 7 days', { fmt: v => `${Math.round(v)} ms`, from: s.from, to: s.to, marks: s.points.filter(p => p.down > 0).map(p => ({ t: p.t, t2: p.t + s.bucket, tip: 'WAN down' })) })}
      <div class="card"><h3>UniFi WAN monitors</h3><table>${(h.monitors || []).map(m => `<tr><td>${esc(m.target)} <span class="muted tiny">${esc(m.type)}</span></td><td class="num">${m.latency ?? '—'} ms</td><td class="num">${m.availability ?? '—'}%</td></tr>`).join('') || '<tr><td class="muted">No monitors reported.</td></tr>'}</table><p class="muted tiny" style="margin:6px 0 0">The console pings these targets continuously; availability is its own figure.</p></div>
    </div>
    ${me.role !== 'guest' ? `<h2>Outages and changes (12 months)</h2><div class="card"><table><thead><tr><th>When</th><th>What</th><th>Detail</th></tr></thead><tbody>${ev.map(e => `<tr><td class="nowrap">${fmtDate(e.ts)}</td><td class="${e.key === 'down' ? 'bad' : e.key === 'up' ? 'ok' : ''}">${esc(e.title)}</td><td class="muted">${esc(e.message)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">No outages recorded. Linewatch logs one whenever the UDM Pro reports the WAN down.</td></tr>'}</tbody></table><p class="muted tiny" style="margin:6px 0 0">${downs.length} outage(s) in this list. Outages shorter than the poll interval can slip between two polls; the UniFi system log on the Events page has the console's own record.</p></div>` : ''}`;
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
    <p class="lead">Every device the UDM Pro has seen since Linewatch started, keyed by MAC address. Phones use a private Wi-Fi address per network (shown as <i>private MAC</i>); if a phone forgets the network it comes back as a new device. Mark devices you recognise as known and the Clients badge only counts strangers.</p>
    <div class="tiles compact">${tile('', 'Online', list.filter(c => c.online).length, `${list.filter(c => c.online && c.is_wired).length} wired`)}${tile(unknown ? 'warnt' : 'okt', 'Not yet known', unknown, 'never marked as known')}${tile('', 'Ever seen', list.length, '')}</div>
    <div class="toolbar">${Object.entries(F).map(([k, [lab]]) => `<button class="small ${k === filter ? 'primary' : ''} cf" data-f="${k}">${lab}</button>`).join('')}<span class="grow"></span>${isAdmin() && unknown ? `<button class="small" id="allKnown">Mark all ${unknown} as known</button>` : ''}</div>
    <div id="clTable"></div>`;
  const cols = [
    { key: 'online', label: '', render: c => `<span class="dot ${c.online ? 'ok' : ''}" title="${c.online ? 'online' : 'offline'}"></span>`, sortVal: c => c.online ? 0 : 1 },
    { key: 'name', label: 'Name', cls: 'wrap', render: c => `<b>${esc(c.name || c.hostname || '(no name)')}</b>${c.known ? '' : ' <span class="badge warn">new</span>'}${/^[0-9a-f][26ae]/i.test(c.mac) ? ' <span class="badge" title="locally administered address">private MAC</span>' : ''}<span class="sub mono">${esc(c.mac)}</span>`, sortVal: c => (c.name || c.hostname || 'zzz').toLowerCase() },
    { key: 'vendor', label: 'Vendor' },
    { key: 'ip', label: 'Address', cls: 'mono', sortVal: c => (c.ip || '').split('.').map(n => n.padStart(3, '0')).join('.') },
    { key: 'uplink', label: 'Connection', cls: 'wrap', render: c => `${c.is_wired ? 'wired' : 'Wi-Fi'}${c.uplink ? `<span class="sub">${esc(c.uplink)}</span>` : ''}` },
    { key: 'rate', label: 'Now ↓ / ↑', num: true, render: c => c.live ? `${fmtBps(c.live.tx_bps)}<span class="sub">${fmtBps(c.live.rx_bps)}</span>` : '', sortVal: c => c.live ? (c.live.tx_bps || 0) + (c.live.rx_bps || 0) : -1 },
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
  const KIND = { new: ['warn', 'First seen'], join: ['ok', 'Connected'], leave: ['', 'Disconnected'], ip: ['', 'Address changed'] };
  view.innerHTML = `<div class="detail-head"><span class="back" onclick="history.back()">← Clients</span><h1>${esc(c.name || c.hostname || c.mac)}</h1>${c.online ? '<span class="badge ok">online</span>' : `<span class="badge">offline · ${fmtAgo(c.last_seen)}</span>`}${c.known ? '' : '<span class="badge warn">not yet known</span>'}</div>
    <div class="grid2">
      <div class="card"><table class="kv">
        <tr><td>MAC</td><td class="mono">${esc(c.mac)}${/^[0-9a-f][26ae]/i.test(c.mac) ? ' <span class="muted">(private address)</span>' : ''}</td></tr>
        <tr><td>Hostname</td><td>${esc(c.hostname || '—')}</td></tr><tr><td>Vendor</td><td>${esc(c.vendor || '—')}</td></tr>
        <tr><td>Address</td><td class="mono">${esc(c.ip || '—')}</td></tr><tr><td>Network</td><td>${esc(c.network || '—')}</td></tr>
        <tr><td>Connection</td><td>${c.is_wired ? 'wired' : 'Wi-Fi'}${c.uplink ? ' · ' + esc(c.uplink) : ''}</td></tr>
        <tr><td>First seen</td><td>${fmtDate(c.first_seen)}</td></tr><tr><td>Last seen</td><td>${c.online ? 'now' : fmtDate(c.last_seen)}</td></tr>
        ${c.live ? `<tr><td>Right now</td><td>↓ ${fmtBps(lv.tx_bps)} · ↑ ${fmtBps(lv.rx_bps)}${lv.signal != null ? ` · signal ${lv.signal} dBm` : ''}${lv.rate_mbps ? ` · link ${lv.rate_mbps} Mbit/s` : ''}${lv.satisfaction != null ? ` · UniFi experience ${lv.satisfaction}%` : ''}${lv.uptime ? ` · connected ${fmtUptime(lv.uptime)}` : ''}</td></tr>` : ''}
      </table>
      ${isAdmin() ? `<div class="field" style="margin-top:10px"><label>Note</label><input type="text" id="clNote" value="${esc(c.note || '')}" placeholder="whose it is, where it lives"></div><div class="inline"><button id="clSave">Save note</button><label class="inline"><input type="checkbox" id="clKnown" ${c.known ? 'checked' : ''}> Known device</label></div>` : c.note ? `<p class="muted">${esc(c.note)}</p>` : ''}</div>
      <div class="card"><h3>Connections</h3><div class="table-wrap short" style="border:0"><table>${c.events.map(e => `<tr><td class="nowrap muted">${fmtTime(e.ts)}</td><td class="${(KIND[e.kind] || [''])[0]}">${(KIND[e.kind] || ['', e.kind])[1]}</td><td class="muted tiny">${esc(e.detail || '')}</td></tr>`).join('') || '<tr><td class="muted">None yet.</td></tr>'}</table></div></div>
    </div>
    <h2>UniFi system log for this device</h2>
    <div class="card"><table>${c.unifi.map(e => `<tr><td class="nowrap muted">${fmtTime(e.ts)}</td><td class="wrap">${esc(e.title)}<div class="muted tiny wrap">${esc(e.message)}</div></td></tr>`).join('') || '<tr><td class="muted">No entries.</td></tr>'}</table></div>`;
  if ($('#clSave')) $('#clSave').onclick = async () => { await L.clients.setNote(c.mac, $('#clNote').value); toast('Note saved'); };
  if ($('#clKnown')) $('#clKnown').onchange = async (e) => { await L.clients.setKnown(c.mac, e.target.checked); refreshBadges(); };
}

// ---------- network gear --------------------------------------------------------------
views.devices = async () => {
  const list = await L.devices.list();
  const TYPE = { udm: 'Gateway', ugw: 'Gateway', uxg: 'Gateway', usw: 'Switch', uap: 'Access point' };
  view.innerHTML = `<h1>Network gear</h1><p class="lead">Every UniFi device the console manages. Linewatch logs when one goes offline, comes back, restarts or is upgraded.</p><div id="dvTable"></div>`;
  const cols = [
    { key: 'state', label: '', render: d => `<span class="dot ${d.state === 1 ? 'ok' : 'bad'}" title="${d.state === 1 ? 'connected' : 'not connected'}"></span>` },
    { key: 'name', label: 'Name', render: d => `<b>${esc(d.name)}</b><span class="sub mono">${esc(d.mac)}</span>` },
    { key: 'type', label: 'Type', render: d => esc(TYPE[d.type] || d.type) },
    { key: 'model', label: 'Model' }, { key: 'version', label: 'Firmware', cls: 'mono' }, { key: 'ip', label: 'Address', cls: 'mono' },
    { key: 'clients', label: 'Clients', num: true },
    { key: 'cpu', label: 'CPU', num: true, render: d => d.cpu == null ? '' : `${d.cpu}%` }, { key: 'mem', label: 'Memory', num: true, render: d => d.mem == null ? '' : `${d.mem}%` },
    { key: 'temp', label: 'Temp', num: true, render: d => d.temp == null ? '' : `${Math.round(d.temp)} °C` },
    { key: 'uptime', label: 'Up', num: true, render: d => fmtUptime(d.uptime) },
  ];
  const t = makeTable(list, cols, { defaultSort: { key: 'type', asc: true }, search: d => `${d.name} ${d.model} ${d.ip} ${d.mac}`, onRow: async d => {
    const ev = await L.devices.events(d.mac);
    const card = openModal(`<h2>${esc(d.name)}</h2><div class="path">${esc(d.model || '')} · ${esc(d.mac)} · first seen ${fmtDate(d.first_seen)}</div><div class="preview" style="max-height:360px;overflow:auto"><table>${ev.map(e => `<tr><td class="nowrap muted">${fmtTime(e.ts)}</td><td class="${e.kind === 'offline' ? 'bad' : e.kind === 'online' ? 'ok' : ''}">${esc(e.kind)}</td><td class="muted tiny">${esc(e.detail || '')}</td></tr>`).join('') || '<tr><td class="muted">No events yet.</td></tr>'}</table></div><div class="actions"><span class="grow"></span><button id="dvClose">Close</button></div>`);
    $('#dvClose', card).onclick = closeModal;
  } });
  $('#dvTable').append(searchToolbar(t, list.length), t.node);
};

// ---------- events ----------------------------------------------------------------------
views.events = async () => {
  const days = Number(store.get('evDays', '2')), cat = store.get('evCat', ''), srcs = store.get('evSrc', 'unifi,client,device,internet').split(',').filter(Boolean);
  const [rows, cats] = await Promise.all([L.events.list({ from: Date.now() - days * 86400000, sources: srcs, category: cat || null, limit: 3000 }), L.events.categories()]);
  const SRC = { unifi: 'UniFi system log', client: 'Client joins / leaves', device: 'Network gear', internet: 'Internet', speed: 'Speed tests' };
  view.innerHTML = `<h1>Events</h1>
    <p class="lead">One timeline: the UDM Pro's own system log (connections, roams, blocked threats, admin sign-ins) plus what Linewatch noticed between polls. Everything here is also written to the NAS every night.</p>
    <div class="toolbar"><select id="evDays" class="small">${[[1, '24 hours'], [2, '2 days'], [7, '7 days'], [30, '30 days'], [365, '12 months']].map(([n, l]) => `<option value="${n}" ${n === days ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select id="evCat" class="small"><option value="">every UniFi category</option>${cats.map(c => `<option value="${esc(c.category)}" ${c.category === cat ? 'selected' : ''}>${esc(c.category)} (${c.n.toLocaleString()})</option>`).join('')}</select>
      ${Object.entries(SRC).map(([k, v]) => `<label class="inline small"><input type="checkbox" class="evSrc" value="${k}" ${srcs.includes(k) ? 'checked' : ''}> ${v}</label>`).join('')}</div>
    <div id="evTable"></div>`;
  const cols = [
    { key: 'ts', label: 'When', render: e => fmtTime(e.ts), sortVal: e => e.ts, cls: 'nowrap' },
    { key: 'source', label: 'From', render: e => `<span class="evsrc">${esc(e.source === 'unifi' ? e.category || 'unifi' : e.source)}</span>` },
    { key: 'title', label: 'Event', render: e => `<span class="sev-${esc(e.severity)}">${esc(e.title)}</span>` },
    { key: 'message', label: 'Detail', cls: 'wrap', render: e => e.mac && me.role !== 'guest' ? `<a href="#clients/${encodeURIComponent(e.mac)}">${esc(e.message)}</a>` : esc(e.message) },
  ];
  const t = makeTable(rows, cols, { defaultSort: { key: 'ts', asc: false }, search: e => `${e.title} ${e.message} ${e.category || ''} ${e.key || ''} ${e.mac || ''}` });
  $('#evTable').append(searchToolbar(t, rows.length, rows.length >= 3000 ? '<span class="muted tiny">showing the newest 3,000; narrow the period or category</span>' : ''), t.node);
  $('#evDays').onchange = e => { store.set('evDays', e.target.value); views.events(); };
  $('#evCat').onchange = e => { store.set('evCat', e.target.value); views.events(); };
  document.querySelectorAll('.evSrc').forEach(x => { x.onchange = () => { store.set('evSrc', [...document.querySelectorAll('.evSrc:checked')].map(i => i.value).join(',')); views.events(); }; });
};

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
        <table class="kv small">${st.sets.map(s => `<tr><td>${esc(s.key === 'syslog' ? 'syslog.txt' : s.key + '.csv')}</td><td>${esc(s.label)}</td></tr>`).join('')}<tr><td>summary.json</td><td>The day in numbers (averages, outages, new devices, speed tests)</td></tr></table>
        <p class="small">and a database backup into <span class="mono">backups/</span>. Nothing on the NAS is deleted except backups beyond the keep count. If the share is offline, Linewatch keeps everything in its own database and writes the missing days once the share is back.</p>
        ${isAdmin() ? '<div class="inline"><button class="primary" id="nasWrite">Write missing days now</button><button id="nasBackup">Back up now</button></div>' : ''}
        ${isAdmin() ? `<div class="inline" style="margin-top:8px"><input type="date" id="nasDay" value="${day(Date.now() - 86400000)}"><button id="nasDayBtn">Rewrite this day</button></div>` : ''}
      </div>
      <div class="card"><h3>Export a date range</h3>
        <div class="inline"><label class="muted">From</label><input type="date" id="exFrom" value="${day(Date.now() - 7 * 86400000)}"><label class="muted">to</label><input type="date" id="exTo" value="${day(Date.now())}"></div>
        <div style="margin:8px 0">${st.sets.map(s => `<label class="inline small"><input type="checkbox" class="exSet" value="${s.key}" checked> ${esc(s.label)}</label>`).join('')}</div>
        ${isAdmin() ? '<button class="primary" id="exGo">Export</button>' : '<p class="muted small">Exports are made by an admin; downloads below are open to every account.</p>'}
        <p class="muted tiny">A .zip of CSV files, saved to <span class="mono">exports/</span> on the NAS and offered for download here.</p>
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
        <p class="muted tiny" style="margin:6px 0 0"><b>admin</b>: everything. <b>standard</b>: every page read-only and the browser speed test; no settings, no UDM Pro or Pi tests, no exports, no security.</p>
      </div>
      <div class="card"><h3>Two-factor codes ${st.totpEnabled ? '<span class="right ok">on</span>' : '<span class="right muted">off</span>'}</h3>
        ${st.totpEnabled
          ? `<p>Sign-in requires your password and a 6-digit code from your authenticator app.</p><div class="field"><label>Password</label><input type="password" id="totpPw"></div><div class="inline"><button class="danger" id="totpOff">Turn off 2FA</button></div>`
          : `<p class="muted">Adds a code from Google Authenticator, Aegis, Bitwarden, 1Password or any TOTP app. Even a leaked password then cannot sign in.</p><div id="totpBox"><button class="primary" id="totpStart">Set up 2FA</button></div>`}
        <h3 style="margin-top:16px">HTTPS ${st.https ? '<span class="right ok">on</span>' : '<span class="right muted">off</span>'}</h3>
        ${st.https
          ? `<p class="muted">Traffic between browsers and this server is encrypted with a self-signed certificate. Each device warns once until the certificate is installed on it.</p><div class="inline"><a href="tls/linewatch-cert.crt" download="linewatch-cert.crt"><button>Download certificate</button></a></div>`
          : `<p class="muted">Encrypts the traffic between browsers and this server with a self-signed certificate made here, for every name and address the server answers to. The service restarts on the same port; sign-in sessions are kept.</p><div class="inline"><button class="primary" id="tlsOn" ${st.opensslAvailable ? '' : 'disabled title="openssl is not installed on the server"'}>Turn on HTTPS</button></div>`}
        <details style="margin-top:8px"><summary class="muted tiny" style="cursor:pointer">Removing the browser warning: install the certificate once per device</summary><div class="tiny" style="margin-top:6px;line-height:1.6">
          <b>Windows</b>: download it, double-click the .crt → Install Certificate → Local Machine → Place all certificates in the following store → <i>Trusted Root Certification Authorities</i>. Restart the browser.<br>
          <b>Android</b>: Settings → Security → Encryption &amp; credentials → Install a certificate → <i>CA certificate</i> → pick the file.<br>
          <b>iPhone / iPad</b>: open the download in Safari, allow the profile, install it under Settings → General → VPN &amp; Device Management, then switch it on under General → About → Certificate Trust Settings.</div></details>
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
  const u = s.unifi, sp = s.speed, n = s.notify, nas = s.nas;
  const chk = (id, on) => `<input type="checkbox" id="${id}" ${on ? 'checked' : ''}>`;
  const EVENTS = { newDevice: 'A device joins that was never seen before', wanDown: 'Internet or a network device goes down / comes back', slowSpeed: 'A UDM Pro speed test is below the threshold', nasFailed: 'Writing to the NAS or the backup fails', threat: 'UniFi blocks a threat (can be chatty)', dailySummary: 'A summary of yesterday every morning' };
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
      <div class="field"><label>Keep in the database</label><div class="inline"><input type="number" id="retS" min="1" max="3650" value="${s.retention.samplesDays}" style="width:80px"> days of 30-second samples (hourly figures forever) · <input type="number" id="retL" min="1" max="3650" value="${s.retention.syslogDays}" style="width:80px"> days of syslog</div><div class="hint">Events, clients and speed tests are never deleted. The NAS keeps its daily copies forever.</div></div>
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
    <div class="card"><p class="small">Read-only status JSON (WAN up, current throughput, latency, clients, last speed test) for a REST sensor:</p><div class="inline"><span class="mono small" id="haUrl">…</span><button class="small" id="haRotate">New key</button></div></div>

    <div class="section-head"><h2>Appearance</h2></div>
    <div class="card"><div class="field"><label>Colour theme</label><select id="theme">${THEMES.map(([k, v]) => `<option value="${k}" ${k === currentTheme() ? 'selected' : ''}>${v}</option>`).join('')}</select><div class="hint">The same palettes as MediaLedger; saved in this browser.</div></div></div>
    </div>`;
  const save = async (patch, msg = 'Saved') => { try { await L.settings.set(patch); toast(msg); } catch (e) { toast(e.message, true); } };
  const unifiPatch = () => ({ host: $('#uHost').value.trim(), apiKey: $('#uKey').value.trim(), site: $('#uSite').value.trim() || 'default', pollSeconds: Number($('#uPoll').value), eventSeconds: Number($('#uEv').value) });
  $('#uSave').onclick = async () => { await save({ unifi: unifiPatch() }, 'UniFi settings saved; polling restarted'); setTimeout(refreshBadges, 4000); };
  $('#uTest').onclick = async () => { $('#uResult').textContent = 'Testing…'; const r = await L.unifi.test(unifiPatch()); $('#uResult').innerHTML = r.ok ? `<span class="ok">Connected: Network ${esc(r.version || '')}, ${esc(r.gateway && r.gateway.model || '')}, ${r.clients} clients, ${r.devices} devices${r.wanSpeed ? `, WAN link ${r.wanSpeed.linkMbps} Mbit/s` : ''}</span>` : `<span class="bad">${esc(r.error)}</span>`; };
  $('#spSave').onclick = () => save({ speed: {
    gateway: { enabled: $('#gwOn').checked, importHistory: $('#gwImport').checked, everyHours: Number($('#gwEvery').value) },
    pi: { enabled: $('#piOn').checked, everyHours: Number($('#piEvery').value), binary: $('#piBin').value.trim(), server: $('#piServer').value.trim() },
    iperf: { serverEnabled: $('#ipOn').checked, port: Number($('#ipPort').value) || 5201, targets: $('#ipTargets').value.split('\n').map(l => l.split(',').map(x => x.trim())).filter(p => p[1]).map(([name, host, port]) => ({ name, host, port: Number(port) || 5201 })) },
    quiet: { from: $('#qFrom').value, to: $('#qTo').value }, slowMbps: Number($('#slow').value) || 0,
  } });
  $('#nasSave').onclick = () => save({ nas: { enabled: $('#nasOn').checked, dir: $('#nasDir').value.trim(), dailyTime: $('#nasDaily').value, backupTime: $('#nasBk').value, keepBackups: Number($('#nasKeep').value) }, retention: { samplesDays: Number($('#retS').value), syslogDays: Number($('#retL').value) } });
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
        <p class="muted" style="margin:12px 0 0">Logs what your UDM Pro sees (internet health, throughput, clients, network gear and its system log), runs speed tests from the console, the Pi and your own devices, and writes everything to the NAS every night. Runs on your Pi; the only outside calls are speed tests and the update check.</p>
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
          <tr><td>Database</td><td>${fmtBytes(info.db.size)} · ${info.db.samples.toLocaleString()} samples · ${info.db.events.toLocaleString()} events · ${info.db.clients.toLocaleString()} clients · ${info.db.speedtests.toLocaleString()} speed tests</td></tr>
        </table>
      </div>
    </div>
    <h2>Credits</h2>
    <div class="card"><table class="kv">
      <tr><td>SQLite</td><td>Storage via Node's built-in module · public domain</td></tr>
      <tr><td>librespeed-cli</td><td>Pi speed test · LGPL-3.0, installed separately</td></tr>
      <tr><td>iperf3</td><td>LAN throughput · BSD, from the Debian package</td></tr>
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
  if (me.role === 'guest' && !['dashboard', 'speed', 'internet', 'about'].includes(name)) name = 'dashboard';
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
// Re-draw the dashboard every two minutes so charts move without a reload.
setInterval(() => { if (currentView === 'dashboard' && document.visibilityState === 'visible') route(); }, 120000);
loadMe().then(() => { route(); refreshBadges(); });
L.appInfo().then(i => { $('#versionLine').textContent = `v${i.version}`; }).catch(() => {});
