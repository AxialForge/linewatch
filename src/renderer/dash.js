'use strict';
/* The dashboard: a grid of cards picked from a catalog, arranged and sized per account.
   Sizes are grid columns out of six: S = 1 (a tile), M = 2, L = 3 (half width), XL = 6 (full width).
   Edit mode adds a handle to every card (drag to move, ▲ ▼ for phones, size buttons, options, remove)
   and an "Add card" picker. Layouts are saved through prefs:set (per account on the server; guests
   see the admin's) with a copy in this browser so the page paints before the server answers.
   Uses the helpers of app.js (tile, fmt*, Cards, L, me, store, toast, openModal…), so it loads after it. */
(function () {
  const SIZES = ['s', 'm', 'l', 'xl'];
  const SIZE_LABEL = { s: 'Small', m: 'Medium', l: 'Half width', xl: 'Full width' };
  const uid = () => 'c' + Math.random().toString(36).slice(2, 8);
  const G = () => me.role === 'guest';
  const DAY = 86400000;
  let layout = null, editing = false, layoutSource = 'default';

  // A number tile with a colour rule. num is the value the rule judges.
  const ntile = (id, label, value, num, sub, rule, href) => { const cls = rule ? Cards.colorFor(num, rule) : ''; const t = tile(cls, label, value, sub, id); return href && !(G() && /#(clients|devices|addresses|usage|changes)/.test(href)) ? linkTile(href, t) : t; };
  const ruleOf = (def, o) => (def.rule ? { higher: !!def.rule.higher, warn: o.warn != null && o.warn !== '' ? Number(o.warn) : def.rule.warn, bad: o.bad != null && o.bad !== '' ? Number(o.bad) : def.rule.bad } : null);
  const bySrc = (obj) => Object.entries(obj || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${CHANGE_SRC[k] ? CHANGE_SRC[k].toLowerCase() : k}`).join(' · ');
  const sumObj = (obj) => Object.values(obj || {}).reduce((a, b) => a + b, 0);
  const evRow = (e) => `<tr><td class="muted nowrap">${fmtAgo(e.ts)}</td><td class="wrap"><span class="evsrc src-${esc(e.source)}">${esc(CHANGE_SRC[e.source] || e.source)}</span> <span class="sev-${esc(e.severity)}">${esc(e.title)}</span><div class="muted tiny wrap">${esc(e.message)}</div></td></tr>`;
  const listCard = (title, rows, empty, right = '') => `<div class="card"><h3>${esc(title)}${right}</h3><table>${rows.join('') || `<tr><td class="muted">${esc(empty)}</td></tr>`}</table></div>`;

  // ---- the catalog --------------------------------------------------------------------------
  // { type, label, group, help, sizes, def, period?, rule?, list?, guest?, render(ctx) → html | null }
  // ctx: { d (data:dashboard), S(range) → data:series, P(host, range) → probes:series, range, o (options), rule }
  const CATALOG = [
    { type: 'wan', group: 'Status', label: 'Internet', help: 'Up or down, the ISP and 7-day availability', sizes: ['s', 'm'], def: 's', guest: true, render: ({ d }) => { const h = d.health || {}; return tile(h.wan_up === 0 ? 'badt' : h.wan_up ? 'okt' : '', 'Internet', h.wan_up == null ? '—' : h.wan_up ? '<span class="ok">Up</span>' : '<span class="bad">Down</span>', `${esc(h.isp || '')}${d.availability7d != null ? ` · ${d.availability7d}% up (7 d)` : ''}`, 'tWan'); } },
    { type: 'down', group: 'Status', label: 'Download now', help: 'Live WAN download with the peak over the chart period', sizes: ['s', 'm'], def: 's', period: true, guest: true, render: async ({ d, S, range }) => { const pts = (await S(range)).points; const h = d.health || {}; return tile('', 'Download now', fmtMbps(mbps(h.rx_bps)), `peak ${fmtMbps(mbps(Math.max(0, ...pts.map(p => p.rx_max || 0))))} (${RANGE_LABEL[range]})`, 'tDown'); } },
    { type: 'up', group: 'Status', label: 'Upload now', help: 'Live WAN upload with the peak over the chart period', sizes: ['s', 'm'], def: 's', period: true, guest: true, render: async ({ d, S, range }) => { const pts = (await S(range)).points; const h = d.health || {}; return tile('', 'Upload now', fmtMbps(mbps(h.tx_bps)), `peak ${fmtMbps(mbps(Math.max(0, ...pts.map(p => p.tx_max || 0))))}`, 'tUp'); } },
    { type: 'latency', group: 'Status', label: 'Latency', help: "The console's WAN latency, coloured by your thresholds", sizes: ['s', 'm'], def: 's', rule: { warn: 80, bad: 150 }, guest: true, render: ({ d, rule }) => { const h = d.health || {}; return ntile('tLat', 'Latency', h.latency_ms == null ? '—' : `${h.latency_ms} ms`, h.latency_ms, h.monitors && h.monitors.length ? esc(h.monitors.map(m => `${m.target} ${m.latency} ms`).join(' · ')) : 'UniFi WAN monitor', rule); } },
    { type: 'clients', group: 'Status', label: 'Clients online', help: 'Wired and Wi-Fi counts and new devices today', sizes: ['s', 'm'], def: 's', guest: true, render: ({ d }) => { const h = d.health || {}; return ntile('tClients', 'Clients online', h.clients ?? (d.clients.online || 0), null, `${h.wired ?? '—'} wired · ${h.wireless ?? '—'} Wi-Fi${d.clients.newToday ? ` · <b>${d.clients.newToday} new today</b>` : ''}`, null, '#clients'); } },
    { type: 'gear', group: 'Status', label: 'Network gear', help: 'UniFi devices online out of all known', sizes: ['s', 'm'], def: 's', guest: true, render: ({ d }) => ntile('', 'Network gear', `${d.devices.online || 0} / ${d.devices.total || 0}`, d.devices.total ? d.devices.total - d.devices.online : 0, 'online', { warn: 1, bad: 2 }, '#devices') },
    { type: 'lastspeed', group: 'Status', label: 'Last speed test', help: 'The newest UDM Pro test, coloured by your download threshold', sizes: ['s', 'm'], def: 's', rule: { higher: true, warn: 500, bad: 200 }, guest: true, render: ({ d, rule }) => { const gw = d.speed.gateway; return ntile('', 'Last speed test', gw ? `${Math.round(gw.down_mbps)} / ${Math.round(gw.up_mbps)}` : '—', gw ? gw.down_mbps : null, gw ? `Mbit/s down / up · ${gw.ping_ms} ms · ${fmtAgo(gw.ts)}` : 'none yet', rule, '#speed'); } },
    { type: 'availability', group: 'Status', label: 'Availability (7 days)', help: 'Share of polls that saw the WAN up', sizes: ['s', 'm'], def: 's', rule: { higher: true, warn: 99.5, bad: 98 }, guest: true, render: ({ d, rule }) => ntile('', 'Availability (7 days)', d.availability7d == null ? '—' : `${d.availability7d}%`, d.availability7d, `${d.outages7d} outage${d.outages7d === 1 ? '' : 's'}`, rule, '#internet') },
    { type: 'outages', group: 'Status', label: 'Outages (7 days)', help: 'Times the console reported the WAN down', sizes: ['s', 'm'], def: 's', rule: { warn: 1, bad: 3 }, guest: true, render: ({ d, rule }) => ntile('', 'Outages (7 days)', d.outages7d, d.outages7d, d.availability7d != null ? `${d.availability7d}% available` : '', rule, '#internet') },
    { type: 'nas', group: 'Status', label: 'NAS', help: 'Whether the nightly files are being written', sizes: ['s', 'm'], def: 's', render: ({ d }) => ntile('', 'NAS', d.nas.ok ? 'Saving' : 'Not saving', d.nas.ok ? 0 : 1, d.nas.ok ? `${d.nas.free != null ? fmtBytes(d.nas.free) + ' free · ' : ''}last write ${fmtAgo(d.nas.lastOk)}` : esc(d.nas.reason || ''), { warn: 1, bad: 1 }, '#nas') },
    { type: 'newdevices', group: 'Status', label: 'New devices', help: 'Devices first seen today and this week', sizes: ['s', 'm'], def: 's', rule: { warn: 1, bad: 5 }, render: ({ d, rule }) => ntile('', 'New devices today', d.clients.newToday, d.clients.newToday, `${d.clients.new7d} this week`, rule, '#clients') },
    { type: 'unknown', group: 'Status', label: 'Not yet known', help: 'Devices nobody has marked as known', sizes: ['s', 'm'], def: 's', rule: { warn: 1, bad: 5 }, render: ({ d, rule }) => ntile('', 'Not yet known', d.clients.unknown || 0, d.clients.unknown || 0, 'devices to look at', rule, '#clients') },
    { type: 'wanip', group: 'Status', label: 'Public address', help: 'The WAN address and the ISP gateway', sizes: ['s', 'm'], def: 'm', render: ({ d }) => { const h = d.health || {}; return ntile('', 'Public address', h.wan_ip ? `<span class="mono" style="font-size:16px">${esc(h.wan_ip)}</span>` : '—', null, `${esc(h.isp || '')}${h.wan_gateway ? ` · via ${esc(h.wan_gateway)}` : ''}`, null, '#addresses'); } },
    { type: 'gateway', group: 'Status', label: 'Gateway load', help: 'UDM Pro CPU, memory and temperature', sizes: ['s', 'm'], def: 's', rule: { warn: 70, bad: 90 }, guest: true, render: ({ d, rule }) => { const h = d.health || {}; return ntile('', 'Gateway CPU', h.gw_cpu == null ? '—' : `${Math.round(h.gw_cpu)}%`, h.gw_cpu, `${h.gw_mem != null ? `memory ${Math.round(h.gw_mem)}%` : ''}${h.gw_temp != null ? ` · ${Math.round(h.gw_temp)} °C` : ''}${h.gw && h.gw.uptime ? ` · up ${fmtUptime(h.gw.uptime)}` : ''}`, rule, '#internet'); } },
    { type: 'probes', group: 'Status', label: 'Probes', help: 'How many probe targets answer right now', sizes: ['s', 'm'], def: 's', guest: true, render: ({ d }) => { const p = d.probes || []; const down = p.filter(x => x.status === 'down').length, warn = p.filter(x => x.status === 'slow' || x.status === 'loss').length; return ntile('', 'Reachability', p.length ? `${p.length - down} / ${p.length}` : '—', down ? 2 : warn ? 1 : 0, p.length ? (down ? `<span class="bad">${p.filter(x => x.status === 'down').map(x => x.name).join(', ')} down</span>` : warn ? `${p.filter(x => x.status !== 'ok').map(x => x.name).join(', ')} slow or lossy` : 'every target answers') : 'no targets', { warn: 1, bad: 2 }, '#probes'); } },
    { type: 'dns', group: 'Status', label: 'DNS', help: 'Resolver health and static-record checks', sizes: ['s', 'm'], def: 's', guest: true, render: ({ d }) => { const x = d.dns || {}; const down = (x.resolvers || []).filter(r => r.down).length; return ntile('', 'DNS', !x.enabled ? 'off' : down ? `<span class="bad">${down} resolver${down === 1 ? '' : 's'} down</span>` : x.mismatches ? `<span class="warn">${x.mismatches} wrong</span>` : x.failing ? `${x.failing} failing` : 'OK', down ? 2 : (x.mismatches || x.failing) ? 1 : 0, x.enabled ? `${(x.resolvers || []).map(r => `${r.name} ${r.avg24h != null ? fmtMs(r.avg24h) : '—'}`).join(' · ')}` : 'turn on under Settings', { warn: 1, bad: 2 }, '#probes'); } },
    { type: 'changes24', group: 'Status', label: 'Changes (24 h)', help: 'Everything the change log picked up in the last day', sizes: ['s', 'm'], def: 's', rule: { warn: 5, bad: 20 }, guest: true, render: ({ d, rule }) => ntile('', 'Changes (24 h)', sumObj(d.changes.day), sumObj(d.changes.day), bySrc(d.changes.day) || 'nothing changed', rule, '#changes') },
    { type: 'confchanges', group: 'Status', label: 'Configuration changes', help: 'Console configuration objects that changed in the last day', sizes: ['s', 'm'], def: 's', rule: { warn: 1, bad: 10 }, guest: true, render: ({ d, rule }) => ntile('', 'Configuration changes (24 h)', d.changes.day.config || 0, d.changes.day.config || 0, d.changes.lastSnapshot ? `checked ${fmtAgo(d.changes.lastSnapshot)}` : 'not checked yet', rule, '#changes') },
    { type: 'usage_today', group: 'Status', label: 'Data today', help: 'Internet data since midnight', sizes: ['s', 'm'], def: 's', guest: true, render: ({ d }) => { const u = d.usage || {}; return ntile('', 'Data today', u.today && u.today.down != null ? `↓ ${fmtGB(u.today.down)}` : '—', null, u.today && u.today.up != null ? `↑ ${fmtGB(u.today.up)}${u.yesterday && u.yesterday.down != null ? ` · yesterday ↓ ${fmtGB(u.yesterday.down)}` : ''}` : 'figures arrive hourly', null, '#usage'); } },
    { type: 'usage_month', group: 'Status', label: 'Data this month', help: 'Internet data since the 1st', sizes: ['s', 'm'], def: 's', guest: true, render: ({ d }) => { const u = d.usage || {}; return ntile('', 'Data this month', u.month && u.month.down != null ? `↓ ${fmtGB(u.month.down)}` : '—', null, u.month && u.month.up != null ? `↑ ${fmtGB(u.month.up)}${u.avgDay30 ? ` · ${fmtGB(u.avgDay30.down)}/day` : ''}` : '', null, '#usage'); } },
    { type: 'ports', group: 'Status', label: 'Switch ports', help: 'Ports up, ports down, ports linked below a gigabit', sizes: ['s', 'm'], def: 's', guest: true, render: ({ d }) => { const p = d.ports || {}; return ntile('', 'Switch ports', `${p.up || 0} up`, p.slow ? 1 : 0, `${p.down || 0} without link${p.slow ? ` · <span class="warn">${p.slow} below 1 Gbit/s</span>` : ''}`, { warn: 1, bad: 2 }, '#devices'); } },
    { type: 'wifibusy', group: 'Status', label: 'Busiest Wi-Fi radio', help: 'The access-point radio with the highest channel utilisation', sizes: ['s', 'm'], def: 's', rule: { warn: 40, bad: 70 }, render: ({ d, rule }) => { const r = (d.radios || []).filter(x => x.util != null).sort((a, b) => b.util - a.util)[0]; return r ? ntile('', 'Busiest Wi-Fi radio', `${r.util}%`, r.util, `${esc(r.device || r.device_mac)} ${BAND[r.radio] || r.radio} · channel ${r.channel} · ${r.clients ?? 0} clients`, rule, '#devices') : ntile('', 'Busiest Wi-Fi radio', '—', null, 'no access points seen', null); } },

    { type: 'chart_throughput', group: 'Charts', label: 'WAN throughput', help: 'Download and upload over the period, outages shaded', sizes: ['m', 'l', 'xl'], def: 'l', period: true, guest: true, render: async ({ S, range }) => { const s = await S(range); const pts = s.points; return Cards.series([{ name: 'Download', color: COLORS.down, points: pts.map(p => ({ t: p.t, y: mbps(p.rx) })) }, { name: 'Upload', color: COLORS.up, points: pts.map(p => ({ t: p.t, y: mbps(p.tx) })) }], `WAN throughput (${RANGE_LABEL[range]})`, { fmt: v => fmtMbps(v), from: s.from, to: s.to, note: 'average per bucket', marks: pts.filter(p => p.down > 0).map(p => ({ t: p.t, t2: p.t + s.bucket, tip: 'WAN down' })) }); } },
    { type: 'chart_latency', group: 'Charts', label: 'Internet latency', help: 'Average and worst latency per bucket', sizes: ['m', 'l', 'xl'], def: 'l', period: true, guest: true, render: async ({ S, range }) => { const s = await S(range); return Cards.series([{ name: 'Latency', color: COLORS.lat, points: s.points.map(p => ({ t: p.t, y: p.lat })) }, { name: 'Worst', color: 'var(--bad)', points: s.points.map(p => ({ t: p.t, y: p.lat_max })) }], `Internet latency (${RANGE_LABEL[range]})`, { fmt: v => `${Math.round(v)} ms`, from: s.from, to: s.to }); } },
    { type: 'chart_clients', group: 'Charts', label: 'Clients online', help: 'How many devices were connected', sizes: ['m', 'l', 'xl'], def: 'l', period: true, guest: true, render: async ({ S, range }) => { const s = await S(range); return Cards.series([{ name: 'Clients', color: COLORS.clients, points: s.points.map(p => ({ t: p.t, y: p.clients })) }], `Clients online (${RANGE_LABEL[range]})`, { fmt: v => Math.round(v), from: s.from, to: s.to }); } },
    { type: 'chart_gateway', group: 'Charts', label: 'Gateway CPU & temperature', help: 'UDM Pro load (periods up to 7 days)', sizes: ['m', 'l', 'xl'], def: 'l', period: true, guest: true, render: async ({ S, range }) => { const s = await S(range); return Cards.series([{ name: 'CPU %', color: COLORS.lat, points: s.points.map(p => ({ t: p.t, y: p.cpu })) }, { name: '°C', color: 'var(--bad)', points: s.points.map(p => ({ t: p.t, y: p.temp })) }], `Gateway CPU and temperature (${RANGE_LABEL[range]})`, { fmt: v => Math.round(v), from: s.from, to: s.to, yMax: 100, empty: range === '30d' || range === '1y' ? 'Only kept for 7 days; pick a shorter period' : undefined }); } },
    { type: 'chart_speed', group: 'Charts', label: 'Speed tests (30 days)', help: 'UDM Pro speed-test results', sizes: ['m', 'l', 'xl'], def: 'l', guest: true, render: ({ d }) => { const g30 = d.speed.gateway30 || {}; return Cards.series([{ name: 'Download', color: COLORS.down, points: d.speedHistory.map(p => ({ t: p.ts, y: p.down_mbps })) }, { name: 'Upload', color: COLORS.up, points: d.speedHistory.map(p => ({ t: p.ts, y: p.up_mbps })) }], 'UDM Pro speed tests (30 days)', { fmt: v => fmtMbps(v, 0), empty: 'No gateway speed tests yet', note: g30.n ? `avg ${Math.round(g30.down)} / ${Math.round(g30.up)} · lowest ${Math.round(g30.down_min)} down` : '' }); } },
    { type: 'chart_usage', group: 'Charts', label: 'Data per day (30 days)', help: 'Internet data per calendar day', sizes: ['m', 'l', 'xl'], def: 'l', guest: true, render: ({ d }) => { const days = (d.usage && d.usage.days) || []; const lab = (ms) => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' }); return Cards.columns(days.map(x => ({ x: lab(x.day), values: [x.down, x.up], tip: `${x.key}: ↓ ${fmtGB(x.down)} · ↑ ${fmtGB(x.up)}` })), 'Internet data per day (30 days)', { sets: [{ name: 'Download', color: COLORS.down }, { name: 'Upload', color: COLORS.up }], fmt: fmtGB, empty: 'No usage figures yet; they arrive hourly from the console' }); } },
    { type: 'chart_probes', group: 'Charts', label: 'Probe round trips', help: 'Latency to every probe target from the Pi', sizes: ['m', 'l', 'xl'], def: 'l', period: true, render: async ({ d, P, range }) => { const t = d.probes || []; if (!t.length) return Cards.series([], 'Probe round trips', { empty: 'No probe targets configured' }); const ser = await Promise.all(t.map(x => P(x.resolved, range))); const s0 = ser[0]; const sets = alignSeries(s0.from, s0.to, s0.bucket, ser.map((s, i) => ({ name: t[i].name, color: PALETTE[i % PALETTE.length], points: s.points.map(p => ({ t: p.t, y: p.rtt })) }))); return Cards.series(sets, `Probe round trips (${RANGE_LABEL[range]})`, { fmt: v => fmtMs(v), from: s0.from, to: s0.to, empty: 'No probe results yet' }); } },
    { type: 'chart_dns', group: 'Charts', label: 'DNS lookup time', help: 'Average lookup time per resolver', sizes: ['m', 'l', 'xl'], def: 'l', period: true, render: async ({ d, range }) => { const rs = (d.dns && d.dns.resolvers) || []; if (!rs.length) return Cards.series([], 'DNS lookup time', { empty: 'No resolvers configured' }); const ser = await Promise.all(rs.map(r => L.dns.series(r.ip, range))); const s0 = ser[0]; const sets = alignSeries(s0.from, s0.to, s0.bucket, ser.map((s, i) => ({ name: rs[i].name, color: PALETTE[i % PALETTE.length], points: s.points.map(p => ({ t: p.t, y: p.ms })) }))); return Cards.series(sets, `DNS lookup time (${RANGE_LABEL[range]})`, { fmt: v => fmtMs(v), from: s0.from, to: s0.to, empty: 'No DNS results yet' }); } },

    { type: 'recent_events', group: 'Lists', label: 'Recent events', help: 'The newest system-log, client, gear and internet events', sizes: ['l', 'xl'], def: 'l', list: true, render: ({ d, o }) => listCard('Recent events', d.recent.slice(0, o.limit || 12).map(e => `<tr><td class="muted nowrap">${fmtAgo(e.ts)}</td><td class="wrap"><span class="evsrc">${esc(e.source)}</span> <span class="sev-${esc(e.severity)}">${esc(e.title)}</span><div class="muted tiny wrap">${esc(e.message)}</div></td></tr>`), 'Nothing in the last two days.', '<a class="right" href="#events">all events →</a>') },
    { type: 'recent_changes', group: 'Lists', label: 'Recent changes', help: 'Configuration, port, Wi-Fi, probe and DNS changes from the last week', sizes: ['l', 'xl'], def: 'l', list: true, render: ({ d, o }) => listCard('Recent changes', d.recentChanges.slice(0, o.limit || 12).map(evRow), 'Nothing changed in the last week.', '<a class="right" href="#changes">all changes →</a>') },
    { type: 'top_talkers', group: 'Lists', label: 'Busiest clients now', help: "Who is moving data right now (the console's last few seconds)", sizes: ['l', 'xl'], def: 'l', list: true, render: ({ d, o }) => `<div class="card"><h3>Busiest clients right now</h3><table>${d.topTalkers.slice(0, o.limit || 8).map(c => `<tr><td class="wrap"><a href="#clients/${encodeURIComponent(c.mac)}">${esc(c.name || c.hostname || c.mac)}</a><div class="muted tiny">${c.is_wired ? 'wired' : 'Wi-Fi'}${c.uplink ? ' · ' + esc(c.uplink) : ''}</div></td><td class="num">↓ ${fmtBps(c.tx_bps)}<br>↑ ${fmtBps(c.rx_bps)}</td></tr>`).join('') || '<tr><td class="muted">Nobody is moving much data.</td></tr>'}</table><p class="muted tiny" style="margin:6px 0 0">Down is what the client receives.</p></div>` },
    { type: 'top_usage', group: 'Lists', label: 'Top data users today', help: 'Clients by data used since midnight', sizes: ['l', 'xl'], def: 'l', list: true, render: ({ d, o }) => listCard('Top data users today', ((d.usage && d.usage.topToday) || []).slice(0, o.limit || 8).map(c => `<tr><td class="wrap"><a href="#clients/${encodeURIComponent(c.mac)}">${esc(c.name || c.hostname || c.vendor || c.mac)}</a></td><td class="num">↓ ${fmtGB(c.down)}<br>↑ ${fmtGB(c.up)}</td></tr>`), 'No usage figures yet today.', '<a class="right" href="#usage">usage →</a>') },
    { type: 'probe_table', group: 'Lists', label: 'Probe targets', help: 'Every probe target with its latest round and 24-hour availability', sizes: ['l', 'xl'], def: 'l', guest: true, render: ({ d }) => listCard('Probe targets', (d.probes || []).map(p => `<tr><td><span class="dot ${p.status === 'down' ? 'bad' : p.status === 'ok' ? 'ok' : 'warn'}"></span> ${esc(p.name)}</td><td class="num">${p.last ? (p.last.ok ? fmtMs(p.last.rtt_ms) : '<span class="bad">no answer</span>') : '—'}</td><td class="num muted">${p.availability24h != null ? p.availability24h + '%' : ''}</td><td class="num muted">${p.avg24h != null ? 'avg ' + fmtMs(p.avg24h) : ''}</td></tr>`), 'No probe targets configured.', G() ? '' : '<a class="right" href="#probes">details →</a>') },
    { type: 'dns_table', group: 'Lists', label: 'DNS resolvers', help: 'Each resolver with its average lookup time and failures', sizes: ['l', 'xl'], def: 'l', guest: true, render: ({ d }) => listCard('DNS resolvers', ((d.dns && d.dns.resolvers) || []).map(r => `<tr><td><span class="dot ${r.down ? 'bad' : r.fails24h ? 'warn' : 'ok'}"></span> ${esc(r.name)}</td><td class="num">${r.down ? '<span class="bad">not answering</span>' : fmtMs(r.avg24h)}</td><td class="num muted">${r.fails24h ? r.fails24h + ' failed / 24 h' : ''}</td></tr>`), 'No resolvers configured.', G() ? '' : '<a class="right" href="#probes">details →</a>') },
    { type: 'wan_monitors', group: 'Lists', label: 'UniFi WAN monitors', help: "The console's own ping targets", sizes: ['l', 'xl'], def: 'l', guest: true, render: ({ d }) => listCard('UniFi WAN monitors', ((d.health && d.health.monitors) || []).map(m => `<tr><td>${esc(m.target)} <span class="muted tiny">${esc(m.type)}</span></td><td class="num">${m.latency ?? '—'} ms</td><td class="num">${m.availability ?? '—'}%</td></tr>`), 'No monitors reported.') },
    { type: 'ports_down', group: 'Lists', label: 'Ports without link', help: 'Enabled switch ports that have nothing connected', sizes: ['l', 'xl'], def: 'l', render: ({ d }) => listCard('Ports without link', ((d.ports && d.ports.downList) || []).map(p => `<tr><td>${esc(p.device || p.device_mac)}</td><td class="muted">port ${p.port_idx}${p.name && !/^Port \d+$/.test(p.name) ? ` · ${esc(p.name)}` : ''}</td></tr>`), 'Every enabled port has a link.', '<a class="right" href="#devices">gear →</a>') },
    { type: 'radios_table', group: 'Lists', label: 'Wi-Fi radios', help: 'Every access-point radio: channel, width, utilisation, clients', sizes: ['l', 'xl'], def: 'l', render: ({ d }) => listCard('Wi-Fi radios', (d.radios || []).map(r => `<tr><td>${esc(r.device || r.device_mac)} <span class="muted">${esc(BAND[r.radio] || r.radio)}</span></td><td class="num">ch ${r.channel ?? '—'}${r.width ? ` / ${r.width}` : ''}</td><td class="num ${r.util >= 70 ? 'bad' : r.util >= 40 ? 'warn' : ''}">${r.util != null ? r.util + '% busy' : ''}</td><td class="num muted">${r.clients ?? 0} clients</td></tr>`), 'No access points seen.', '<a class="right" href="#devices">gear →</a>') },
    { type: 'devices_status', group: 'Lists', label: 'Network gear status', help: 'Every UniFi device with its state, load and uptime', sizes: ['l', 'xl'], def: 'l', render: async () => { const list = await L.devices.list(); return listCard('Network gear', list.map(x => `<tr><td><span class="dot ${x.state === 1 ? 'ok' : 'bad'}"></span> ${esc(x.name)} <span class="muted tiny">${esc(x.model || '')}</span></td><td class="num muted">${x.cpu != null ? x.cpu + '%' : ''}</td><td class="num muted">${x.temp != null ? Math.round(x.temp) + ' °C' : ''}</td><td class="num muted">${fmtUptime(x.uptime)}</td></tr>`), 'No devices yet.', '<a class="right" href="#devices">gear →</a>'); } },
  ];
  const byType = Object.fromEntries(CATALOG.map(c => [c.type, c]));
  const DEFAULT = ['wan', 'down', 'up', 'latency', 'clients', 'gear', 'lastspeed', 'probes', 'changes24', 'usage_today', 'dns', 'nas', 'chart_throughput', 'chart_latency', 'chart_clients', 'chart_speed', 'chart_usage', 'chart_probes', 'recent_events', 'recent_changes', 'top_talkers', 'probe_table'].map(type => ({ type }));

  // ---- layout persistence ---------------------------------------------------------------------
  const normalise = (cards) => (Array.isArray(cards) ? cards : []).filter(c => c && byType[c.type]).map(c => ({ id: c.id || uid(), type: c.type, size: SIZES.includes(c.size) ? c.size : null, o: c.o && typeof c.o === 'object' ? c.o : {} }));
  async function loadLayout() {
    let cards = null;
    try { const p = await L.prefs.get(); if (p && p.dashboard && Array.isArray(p.dashboard.cards)) { cards = p.dashboard.cards; layoutSource = 'account'; } } catch { /* offline or not allowed */ }
    if (!cards) { try { const c = JSON.parse(store.get('dash', 'null')); if (Array.isArray(c) && !G()) { cards = c; layoutSource = 'browser'; } } catch { /* ignore */ } }
    layout = normalise(cards);
    if (!layout.length) { layout = normalise(DEFAULT); layoutSource = 'default'; }
  }
  function saveLayout() {
    const cards = layout.map(c => ({ id: c.id, type: c.type, size: c.size, o: c.o }));
    store.set('dash', JSON.stringify(cards));
    if (!G()) L.prefs.set({ dashboard: { v: 1, cards } }).then(() => { layoutSource = 'account'; }).catch(e => toast('Layout not saved: ' + e.message, true));
  }

  // ---- rendering --------------------------------------------------------------------------------
  const handle = (item, def, size) => `<div class="dhandle" title="drag to move"><span class="grip">⋮⋮</span><b>${esc(item.o.title || def.label)}</b><span class="grow"></span>${def.sizes.map(s => `<button class="tiny ${s === size ? 'on' : ''}" data-act="size" data-size="${s}" title="${SIZE_LABEL[s]}">${s.toUpperCase()}</button>`).join('')}<button class="tiny" data-act="up" title="move up">▲</button><button class="tiny" data-act="down" title="move down">▼</button><button class="tiny" data-act="opts" title="options">⚙</button><button class="tiny" data-act="remove" title="remove">✕</button></div>`;
  async function render() {
    const d = await L.data.dashboard();
    liveState = d.poll; paintLive();
    if (!layout) await loadLayout();
    const sc = new Map(); const S = (r) => { if (!sc.has(r)) sc.set(r, L.data.series(r)); return sc.get(r); };
    const pc = new Map(); const P = (host, r) => { const k = host + '|' + r; if (!pc.has(k)) pc.set(k, L.probes.series(host, r)); return pc.get(k); };
    const h = d.health || {};
    const setup = !d.poll.hasKey ? `<div class="card warnbox" style="margin-bottom:14px"><b>Connect Linewatch to your UDM Pro.</b> ${isAdmin() ? 'Open <a href="#settings">Settings → UniFi</a>, paste an API key (UniFi Network → Settings → Control Plane → Integrations → Create API key) and press Test.' : 'An admin has to add the UniFi API key under Settings.'}</div>` : (!d.poll.ok && d.poll.error ? `<div class="card warnbox" style="margin-bottom:14px"><b>UniFi is not answering:</b> ${esc(d.poll.error)}</div>` : '');
    const cards = await Promise.all(layout.map(async (item) => {
      const def = byType[item.type];
      if (!def || (G() && !def.guest)) return '';
      const size = def.sizes.includes(item.size) ? item.size : def.def;
      const o = item.o || {};
      const range = def.period && RANGE_LABEL[o.range] ? o.range : dashRange;
      let inner;
      try { inner = await def.render({ d, S, P, range, o, rule: ruleOf(def, o), item, def }); }
      catch (e) { inner = `<div class="card"><h3>${esc(def.label)}</h3><div class="empty">${esc(e.message)}</div></div>`; }
      if (inner == null) return '';
      if (o.title) inner = inner.replace(/(<div class="label">)[^<]*|(<h3>)[^<]*/, (m, a, b) => (a || b) + esc(o.title));
      return `<div class="dcard sz-${size}" data-id="${item.id}" ${editing ? 'draggable="true"' : ''}>${editing ? handle(item, def, size) : ''}${inner}</div>`;
    }));
    const bar = editing
      ? `<button class="small primary" id="dashAdd">+ Add card</button><button class="small" id="dashReset">Reset to default</button><span class="muted small">${layout.length} cards · drag by the handle, or use ▲ ▼</span><span class="grow"></span><button class="small primary" id="dashDone">Done</button>`
      : `<span class="muted small">Charts</span>${rangePicker(dashRange)}<span class="grow"></span>${G() ? '' : '<button class="small" id="dashEdit">Edit dashboard</button>'}`;
    view.innerHTML = `<h1>Dashboard</h1>
      <div class="livebar"><span class="dot ${d.poll.ok ? 'ok' : d.poll.error ? 'bad' : ''}"></span>${d.poll.ok ? 'Live from the UDM Pro · updates every poll' : 'Waiting for data'}${h.gw && h.gw.version ? ` · UniFi OS gateway ${esc(h.gw.version)}` : ''}${h.wan_speed ? ` · WAN port ${esc(h.wan_speed.port || '')} linked at ${h.wan_speed.linkMbps} Mbit/s` : ''}${layoutSource === 'account' && !G() ? ' · your layout' : ''}</div>
      ${setup}
      <div class="toolbar dashbar">${bar}</div>
      <div class="dash ${editing ? 'editing' : ''}" id="dashGrid">${cards.join('') || '<div class="empty" style="grid-column:span 6">No cards. Press Edit dashboard → Add card.</div>'}</div>`;
    wire();
  }

  function wire() {
    const sel = $('#rangeSel'); if (sel) sel.onchange = (e) => { dashRange = e.target.value; store.set('range', dashRange); render(); };
    if ($('#dashEdit')) $('#dashEdit').onclick = () => { editing = true; render(); };
    if ($('#dashDone')) $('#dashDone').onclick = () => { editing = false; saveLayout(); render(); };
    if ($('#dashReset')) $('#dashReset').onclick = () => { if (!confirm('Put the default cards back? Your arrangement is replaced.')) return; layout = normalise(DEFAULT); saveLayout(); render(); };
    if ($('#dashAdd')) $('#dashAdd').onclick = openAdd;
    const grid = $('#dashGrid'); if (!grid) return;
    grid.onclick = (e) => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      const card = b.closest('.dcard'); const i = layout.findIndex(c => c.id === card.dataset.id); if (i < 0) return;
      const act = b.dataset.act;
      if (act === 'size') layout[i].size = b.dataset.size;
      else if (act === 'up' && i > 0) [layout[i - 1], layout[i]] = [layout[i], layout[i - 1]];
      else if (act === 'down' && i < layout.length - 1) [layout[i + 1], layout[i]] = [layout[i], layout[i + 1]];
      else if (act === 'remove') layout.splice(i, 1);
      else if (act === 'opts') return openOptions(layout[i]);
      saveLayout(); render();
    };
    if (!editing) return;
    let dragId = null;
    grid.querySelectorAll('.dcard').forEach(c => {
      c.addEventListener('dragstart', (e) => { dragId = c.dataset.id; c.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', dragId); } catch { /* ignore */ } });
      c.addEventListener('dragend', () => { dragId = null; grid.querySelectorAll('.dcard').forEach(x => x.classList.remove('dragging', 'drop-before', 'drop-after')); });
      c.addEventListener('dragover', (e) => { if (!dragId || c.dataset.id === dragId) return; e.preventDefault(); e.dataTransfer.dropEffect = 'move'; const r = c.getBoundingClientRect(); const before = (e.clientX - r.left) < r.width / 2; c.classList.toggle('drop-before', before); c.classList.toggle('drop-after', !before); });
      c.addEventListener('dragleave', () => c.classList.remove('drop-before', 'drop-after'));
      c.addEventListener('drop', (e) => {
        e.preventDefault(); if (!dragId || c.dataset.id === dragId) return;
        const before = c.classList.contains('drop-before');
        const from = layout.findIndex(x => x.id === dragId); const item = layout.splice(from, 1)[0];
        let to = layout.findIndex(x => x.id === c.dataset.id); if (!before) to++;
        layout.splice(to, 0, item);
        dragId = null; saveLayout(); render();
      });
    });
  }

  function openOptions(item) {
    const def = byType[item.type]; const o = item.o || {};
    const card = openModal(`<h2>${esc(def.label)}</h2><div class="path">${esc(def.help || '')}</div>
      <div class="field"><label>Title</label><input type="text" id="coTitle" value="${esc(o.title || '')}" placeholder="${esc(def.label)}"></div>
      <div class="field"><label>Size</label><select id="coSize">${def.sizes.map(s => `<option value="${s}" ${(item.size || def.def) === s ? 'selected' : ''}>${SIZE_LABEL[s]}</option>`).join('')}</select></div>
      ${def.period ? `<div class="field"><label>Period</label><select id="coRange"><option value="">follow the dashboard (${RANGE_LABEL[dashRange]})</option>${Object.entries(RANGE_LABEL).map(([k, v]) => `<option value="${k}" ${o.range === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>` : ''}
      ${def.rule ? `<div class="field"><label>Colour thresholds</label><div class="inline">amber ${def.rule.higher ? 'at or below' : 'at or above'} <input type="number" id="coWarn" value="${o.warn ?? def.rule.warn}" style="width:90px"> · red ${def.rule.higher ? 'at or below' : 'at or above'} <input type="number" id="coBad" value="${o.bad ?? def.rule.bad}" style="width:90px"></div><div class="hint">Defaults: ${def.rule.warn} / ${def.rule.bad}. Leave a box empty to use the default.</div></div>` : ''}
      ${def.list ? `<div class="field"><label>Rows</label><input type="number" id="coLimit" min="3" max="40" value="${o.limit || ''}" placeholder="default" style="width:90px"></div>` : ''}
      <div class="actions"><span class="grow"></span><button id="coCancel">Cancel</button><button class="primary" id="coSave">Save</button></div>`);
    $('#coCancel', card).onclick = closeModal;
    $('#coSave', card).onclick = () => {
      const next = { ...o };
      const title = $('#coTitle', card).value.trim(); if (title) next.title = title; else delete next.title;
      item.size = $('#coSize', card).value;
      if (def.period) { const r = $('#coRange', card).value; if (r) next.range = r; else delete next.range; }
      if (def.rule) { const w = $('#coWarn', card).value, b = $('#coBad', card).value; if (w !== '') next.warn = Number(w); else delete next.warn; if (b !== '') next.bad = Number(b); else delete next.bad; }
      if (def.list) { const l = Number($('#coLimit', card).value); if (l) next.limit = l; else delete next.limit; }
      item.o = next; closeModal(); saveLayout(); render();
    };
  }

  function openAdd() {
    const groups = [...new Set(CATALOG.map(c => c.group))];
    const counts = layout.reduce((m, c) => { m[c.type] = (m[c.type] || 0) + 1; return m; }, {});
    const card = openModal(`<h2>Add a card</h2><div class="path">Cards can be added more than once, for example the same chart with two periods.</div><div class="catalog">${groups.map(g => `<h3>${esc(g)}</h3><div class="catgrid">${CATALOG.filter(c => c.group === g && !(G() && !c.guest)).map(c => `<div class="catcard"><b>${esc(c.label)}${counts[c.type] ? ` <span class="muted tiny">× ${counts[c.type]}</span>` : ''}</b><span class="muted tiny">${esc(c.help || '')}</span><button class="small" data-add="${c.type}">Add</button></div>`).join('')}</div>`).join('')}</div><div class="actions"><span class="grow"></span><button id="caClose">Close</button></div>`);
    $('#caClose', card).onclick = closeModal;
    card.querySelectorAll('[data-add]').forEach(b => { b.onclick = () => { const def = byType[b.dataset.add]; layout.push({ id: uid(), type: def.type, size: def.def, o: {} }); saveLayout(); closeModal(); render().then(() => { const n = $('#dashGrid').lastElementChild; if (n) n.scrollIntoView({ behavior: 'smooth', block: 'center' }); }); }; });
  }

  window.Dash = { render, editing: () => editing, CATALOG, reset: () => { layout = null; } };
})();
