// The one description of the `window.lw` API the renderer uses.
//
// Leaves are channel names. A leaf starting with "!" is an event stream the UI subscribes to;
// everything else is a request. webbridge.js turns it into fetch + EventSource.
// test/service.test.js checks that every request channel here is served by the core or the web
// shell, and that nothing is served without being listed here.
(function (root, shape) {
  if (typeof module !== 'undefined' && module.exports) module.exports = shape;
  else root.LW_SHAPE = shape;
})(typeof self !== 'undefined' ? self : this, {
  appInfo: 'app:info',
  settings: { get: 'settings:get', set: 'settings:set', replace: 'settings:replace' },
  update: { check: 'update:check' },
  unifi: { test: 'unifi:test' },
  live: { status: 'live:status', pollNow: 'poll:now', onTick: '!poll:tick', onError: '!poll:error', onEvents: '!events:new', onProbes: '!probes:round', onDns: '!dns:round', onChanges: '!changes:new' },
  data: { dashboard: 'data:dashboard', series: 'data:series', status: 'data:status' },
  clients: { list: 'clients:list', get: 'clients:get', setKnown: 'clients:setKnown', markAllKnown: 'clients:markAllKnown', setNote: 'clients:setNote' },
  devices: { list: 'devices:list', events: 'devices:events', detail: 'devices:detail' },
  events: { list: 'events:list', categories: 'events:categories' },
  changes: { list: 'changes:list', counts: 'changes:counts' },
  config: { status: 'config:status', changes: 'config:changes', objects: 'config:objects', object: 'config:object', snapshot: 'config:snapshot' },
  addresses: { list: 'addresses:list', history: 'addresses:history', wan: 'addresses:wan' },
  probes: { summary: 'probes:summary', series: 'probes:series', run: 'probes:run' },
  dns: { summary: 'dns:summary', series: 'dns:series', run: 'dns:run', info: 'dns:info' },
  traffic: { top: 'traffic:top', site: 'traffic:site', client: 'traffic:client', summary: 'traffic:summary', import: 'traffic:import' },
  speed: { list: 'speed:list', runGateway: 'speed:runGateway', runPi: 'speed:runPi', runIperf: 'speed:runIperf', record: 'speed:record', import: 'speed:import', tools: 'speed:tools', onProgress: '!speed:progress' },
  syslog: { list: 'syslog:list' },
  nas: { status: 'nas:status', writeNow: 'nas:writeNow', writeDay: 'nas:writeDay', backup: 'nas:backup', export: 'nas:export', exports: 'nas:exports' },
  notifyTest: 'notify:test',
  sys: { stats: 'sys:stats' },
  db: { stats: 'db:stats' },
  logTail: 'log:tail',
  security: { me: 'security:me', status: 'security:status', changePassword: 'security:changePassword', totpSetup: 'security:totpSetup', totpEnable: 'security:totpEnable', totpDisable: 'security:totpDisable', setOptions: 'security:setOptions', revoke: 'security:revoke', revokeOthers: 'security:revokeOthers', users: 'security:users', addUser: 'security:addUser', setRole: 'security:setRole', resetPassword: 'security:resetPassword', deleteUser: 'security:deleteUser', tlsEnable: 'security:tlsEnable' },
  status: { info: 'status:info', rotate: 'status:rotate' },
  prefs: { get: 'prefs:get', set: 'prefs:set' },
});
