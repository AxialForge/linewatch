'use strict';
// Settings live in <data>/settings.json: defaults deep-merged with whatever was saved.
// Secrets (the UniFi API key, SMTP password) are in here too; server.js redacts them for non-admins.
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  unifi: {
    host: 'https://192.168.1.1', // the UDM Pro; self-signed certificate, so TLS verification is off for this one host
    apiKey: '',                  // UniFi Network → Settings → Control Plane → Integrations → Create API key
    site: 'default',
    pollSeconds: 30,             // health, clients, devices
    eventSeconds: 60,            // the v2 system log (connects, roams, threats, admin access)
  },
  retention: {
    samplesDays: 30,             // raw poll samples; hourly rollups are kept forever
    syslogDays: 30,              // syslog lines in the database (the NAS copy is kept forever)
    probesDays: 90,              // ping / TCP / HTTP and DNS probe results (the change log they produce is kept forever)
  },
  probes: {                      // see probes.js: reachability and latency from the Pi, independent of UniFi
    enabled: true,
    everySeconds: 60,
    count: 5,                    // pings per round
    targets: [                   // kind: icmp (ping) | tcp (connect to port) | http (GET, any answer counts)
      { name: 'Gateway', host: '192.168.1.1', kind: 'icmp' },
      { name: 'Cloudflare DNS', host: '1.1.1.1', kind: 'icmp' },
      { name: 'Google DNS', host: '8.8.8.8', kind: 'icmp' },
    ],
    rttWarnMs: 100,              // a round slower than this is marked slow
    lossWarnPct: 20,             // a round losing more than this is marked lossy
  },
  dns: {                         // see dnsprobe.js: resolves names through each resolver and logs answer changes
    enabled: true,
    everyMinutes: 5,
    resolvers: [{ name: 'Gateway', ip: '192.168.1.1' }, { name: 'Cloudflare', ip: '1.1.1.1' }],
    names: ['google.com', 'github.com', 'ui.com'],
    includeStatic: true,         // also resolve the console's own static DNS records through the gateway and check the answer
    slowMs: 500,
  },
  config: { enabled: true, everyMinutes: 5 },   // see config.js: snapshots of the console's configuration, diffed into the change log
  traffic: { importHourly: true },              // see traffic.js: copy UniFi's per-client and per-site hourly byte counts
  speed: {
    gateway: { enabled: true, importHistory: true, everyHours: 0 },   // the UDM Pro's own test: the only one that can see the full WAN. 0 = rely on UniFi's own daily schedule
    pi: { enabled: true, everyHours: 6, binary: '', server: '' },     // librespeed-cli on the Pi; empty binary = look in PATH and /opt/linewatch-tools
    iperf: { serverEnabled: true, port: 5201, targets: [] },          // iperf3 server so PCs can test against the Pi; targets = [{ name, host, port }]
    quiet: { from: '', to: '' },  // HH:MM window when scheduled tests do not run (for example during a MediaLedger scan)
    slowMbps: 500,                // a gateway download below this raises the slowSpeed notification
  },
  syslog: { enabled: false, port: 5514 }, // UDP receiver; point UniFi's "Activity Logging (SIEM Server)" at <pi>:5514
  nas: {
    enabled: true,
    dir: process.platform === 'win32' ? '' : '/mnt/linewatch/Linewatch', // the installer mounts the share at /mnt/linewatch and creates this folder
    allowLocal: false,            // true = allow a folder on the Pi's own disk (testing only; the SD card fills up)
    dailyTime: '00:20',           // write yesterday's files
    backupTime: '03:40',          // nightly database backup
    keepBackups: 14,
  },
  notify: {                       // see notify.js: a JSON webhook (Home Assistant, ntfy, Discord…) and/or plain e-mail
    webhookUrl: '',
    email: { enabled: false, host: '', port: 587, secure: false, user: '', pass: '', from: '', to: '' },
    events: { newDevice: true, wanDown: true, slowSpeed: true, nasFailed: true, threat: false, dailySummary: false, configChange: true, probeDown: true, dnsFail: false, portChange: false },
    dailyTime: '08:00',
  },
  githubToken: '',
  ui: { prefs: {} },
};

class Settings {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'settings.json');
    this.data = this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return deepMerge(structuredClone(DEFAULTS), raw);
    } catch {
      return structuredClone(DEFAULTS);
    }
  }

  get() { return this.data; }

  set(patch) {
    this.data = deepMerge(this.data, patch);
    this.save();
    return this.data;
  }

  replace(next) {
    this.data = deepMerge(structuredClone(DEFAULTS), next);
    this.save();
    return this.data;
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    try { fs.chmodSync(this.file, 0o600); } catch { /* windows */ }
  }
}

function deepMerge(base, patch) {
  if (Array.isArray(patch)) return patch.slice();
  if (patch && typeof patch === 'object') {
    const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
    for (const k of Object.keys(patch)) out[k] = deepMerge(out[k], patch[k]);
    return out;
  }
  return patch === undefined ? base : patch;
}

module.exports = { Settings, DEFAULTS, deepMerge };
