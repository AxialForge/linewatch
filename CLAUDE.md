# Linewatch — project guide for Claude Code

Linewatch is a self-hosted network logger for the owner's UniFi home network (UDM Pro, Network 10.6).
A dependency-free Node 22 web server polls the console's local API, stores everything in SQLite,
tracks every configuration change on the console, probes latency and DNS from the Pi itself, copies
the console's usage counters, runs speed tests (console, Pi, browser, iperf3), and writes daily files
plus backups to the NAS. It ships as a verified tarball that `server/install.sh` puts on the **same
Raspberry Pi 4 as MediaLedger** (192.168.1.203), on port 8081. It is web-only: there is no Electron
shell, even though the structure (core `service.js` + web shell + `bridge-shape.js`), the UI, the
themes, `cards.js` and the whole security model come from MediaLedger (`C:\Project Folder\MediaLedger`).
When something looks odd, check how MediaLedger does it first.

## Non-negotiables (don't regress these)

- **Zero dependencies.** No `npm install`: `node:http`, `node:sqlite`, `node:dgram`, `node:dns`,
  `child_process`. No native addons (see the owner's Node 24 / ClangCL trap). No CDN assets. The page
  is static files from `src/renderer`.
- **Read-only against UniFi.** The only write call is `cmd/devmgr {cmd:'speedtest'}`, which starts
  the console's own speed test. Never add a call that changes console configuration. The
  configuration tracker only reads.
- **Never store console secrets.** `config.js` strips every `x_*` field, passphrases, tokens and
  PSKs before an object is hashed or written (`VOLATILE`). Keep that regex in front of any new collection.
- **Never delete logged history in code.** Only the retention settings prune rows, and only in
  `samples`, `syslog`, `probes` and `dns_probes`. Events, clients, addresses, the change log,
  configuration objects, usage figures and speed tests are kept forever. Nothing on the NAS is
  deleted except backups beyond `keepBackups`.
- **Never write to an unmounted share.** `nasCheck()` refuses a NAS folder on the same filesystem
  as `/`, so a dropped CIFS mount can't fill the SD card. Keep that check in every NAS write path.
- **Secrets stay on the Pi.** The API key and SMTP password live in `settings.json` (mode 600).
  `server.js` redacts them to `••••` for every role, and `keepSecrets()` maps `••••` back when a
  form is saved. Guests never see client names, MACs, addresses, probe hosts or events (the
  `data:dashboard` and `speed:list` overrides strip them).
- **No paid services.** Speed tests use UniFi's own test, librespeed (LGPL, keyless) and iperf3.
- Author and commit rules from the global `~/.claude/CLAUDE.md` apply: AxialForge identity, no
  Claude attribution, imperative commit messages.

## Commands

```bash
npm test                         # core + changes + service contract + security + qr (plain node, no deps)
npm run dev                      # server on :8081 with data in ./.devdata (git-ignored)
node src/server/server.js --data=.devdata --set-password     # LINEWATCH_PASSWORD=… to skip the prompt
LINEWATCH_UNIFI_KEY=… node test/unifi.live.js                # read-only live check against the real UDM Pro
npm run pack:server              # dist/linewatch-server.tar.gz + .sha256 (what CI attaches)
npm run icons                    # regenerate every icon from tools/make-icon.js
bash -n server/install.sh        # CI runs this too
```

Node 22.5+ is required (`node:sqlite`). The Pi has Node 22 from MediaLedger's installer. This PC
runs Node 24, which also works. The dev admin password is in `.devdata/dev-password.txt`
(git-ignored); the Claude desktop browser preview uses `~/.claude/launch.json` → `linewatch-dev`.

## Architecture

```
browser ── POST /api/<channel> ──▶ server.js (roles, sessions, redaction, web-only handlers, /csv/<set>)
        ◀─ SSE /api/events ──────        │
        ── GET /speed/down, POST /speed/up (browser speed test)
                                         ▼
                              service.js  handlers Map + minute scheduler
   ┌──────────┬───────────┬──────────┬──────────┬───────────┬──────────┬─────────┬──────────┐
 poller.js  config.js  probes.js  dnsprobe.js traffic.js speedtest.js syslog.js  nas.js  notify.js
   │           │                                  │            │           │
 unifi.js ◀────┴──────────────────────────────────┴────────────┘       UDP 5514   /mnt/linewatch/<folder>
   │
 UDM Pro https://192.168.1.1/proxy/network/…  (X-API-KEY; classic /api/s/default, v2, reports)
```

Everything Linewatch itself notices (as opposed to the console's system log) goes into one table,
`change_log`, keyed by `source`: `config`, `port`, `wifi`, `probe`, `dns`, `console`. `timeline()`
merges it with the UniFi log, client, device, internet and speed events for the Events page.

### Directory map

| Path | Owns |
|---|---|
| `src/main/unifi.js` | HTTPS client (self-signed cert accepted for this host only): `classicList`, `v2List`, `report`, `sysinfo`, `allUsers`; pure parsers `parseHealth` (incl. leases, ISP gateway), `parseClients`, `parseDevices` (with `parsePorts`, `parseRadios`), `renderEvent`, `parseSpeedHistory` |
| `src/main/poller.js` | Poll loop → `samples`, client/device diffing (`diffClients` incl. roams, `diffDevices`), `addresses` upserts, `ports`/`radios` upserts + `diffPorts`/`diffRadios` → change log, leases, WAN events, system-log copy, hourly rollups, retention, one-time client seeding from `stat/alluser` |
| `src/main/config.js` | Configuration tracker: `COLLECTIONS` (what to read, how to name it, which keys to keep), `normalize`/`stable`/`hashOf`/`diffObjects`/`summarize`, the snapshot cycle → `config_objects`, `config_changes`, `change_log`; `networks()`, `staticRecords()`, `dnsInfo()` for other modules |
| `src/main/probes.js` | `parsePing` (Linux + Windows output), `tcpProbe`, `httpProbe`, the round with the two-strikes state machine (`down`/`up`/`slow`/`loss`), `summary`, `series` |
| `src/main/dnsprobe.js` | Lookups through each resolver (`node:dns` Resolver, injectable for tests), static-record checks, resolver down/up, `summary`, `series` |
| `src/main/traffic.js` | Copies `hourly.user`, `daily.user`, `hourly.site` reports → `client_hours`, `client_days`, `site_hours`; `top`, `site`, `client`, `summary` |
| `src/main/speedtest.js` | The four test sources, one at a time (`exclusive`), schedule + quiet hours, iperf3 server child, `parseLibrespeed` / `parseIperf` |
| `src/main/syslog.js` | UDP receiver, RFC 3164/5424 `parseSyslog`, batched inserts |
| `src/main/nas.js` | `nasCheck`, daily folders (`SETS` = the CSV definitions, also used by `/csv/<set>`), `catchUp`, backups (VACUUM INTO), range exports, `summary` |
| `src/main/service.js` | Wires everything; `handlers` Map; `minute()` runs daily jobs at HH:MM (remembered in `kv`); `timeline`, `dashboard`, `addressesList`, `RANGES`, `CHANGE_SOURCES` |
| `src/main/db.js` | Schema + `MIGRATIONS` (append-only; v1 = the 0.2 tables), `kv`, `jobs`, `logChange`, `copyTo` |
| `src/main/{settings,notify,zip,sysmon}.js` | From MediaLedger (settings defaults are Linewatch's own) |
| `src/server/server.js` | Web shell: roles (`GUEST`/`STANDARD`/`SENSITIVE`), redaction, web handlers, SSE, `/speed/*`, `/csv/<set>`, `/exports/*.zip`, `/api/status?key=` |
| `src/server/{security,totp}.js` | MediaLedger's, with the cookie renamed `lw_session`; `getPrefs`/`setPrefs` hold the dashboard layout per account |
| `src/renderer/app.js` | Hash router, helpers, one `views.<name>` per page (speed, internet, probes, clients, addresses, usage, devices, events, changes, syslog, nas, system, log, security, settings, about) |
| `src/renderer/dash.js` | The dashboard: `CATALOG` of cards, `DEFAULT` layout, edit mode (drag, ▲▼, sizes, options, add, reset), layout persistence via `prefs` + localStorage. Loads after app.js and uses its helpers |
| `src/renderer/cards.js` | number / bars / donut / trend / `series` (time lines) / `columns` (stacked daily bars) + the global `[data-tip]` tooltip |
| `src/renderer/{index,styles,bridge-shape,webbridge,speedclient,qr,theme}.*` | Shell, styles (MediaLedger's themes + Linewatch additions), the bridge |
| `server/install.sh` | Pi installer (see docs/RASPBERRY-PI.md): packages incl. `iputils-ping`, `ping_group_range` sysctl, NAS mount, seeds a NAS probe target |
| `tools/` | `make-icon.js`, `pack-server.js` |
| `test/` | `core.test.js` (parsers, diffs, one fake poll cycle), `changes.test.js` (ping parsing, port/radio/roam diffs, config normalise/diff, DNS + probe state machines with fakes, traffic import, timeline/addresses through the service), `service.test.js` (bridge ⇄ handlers contract), `security.test.js`, `qr.test.js`, `unifi.live.js` (manual) |

## The extension points

- **A new page or action.** Add the handler to `service.js` (or `webHandlers` in `server.js` if it
  needs the session). Add the channel to `bridge-shape.js`, then decide its role in
  `GUEST`/`STANDARD` (admins get everything). `test/service.test.js` fails if the bridge and the
  handlers disagree, or if a role list names a channel nobody serves. Any `send('x:y')` in the core
  needs a `'!x:y'` listener leaf in the bridge.
- **A new UniFi reading.** Parse it in `unifi.js` as a pure function with a fixture in
  `core.test.js`. Store it through `poller.js` and add a migration in `db.js` if it needs a column.
  Verify the field names with `test/unifi.live.js` (or a scratch probe) against the real console before
  trusting them.
- **A new tracked configuration collection.** Add an entry to `COLLECTIONS` in `config.js`: `fetch`,
  `name(o, names)`, optionally `id`, `pick` (whitelist) or `volatile` (extra keys to ignore). Order
  matters when names depend on another collection (zones before firewall policies). The Changes page,
  the inventory picker and `config.csv` pick it up automatically.
- **A new change source.** `db.logChange({ source, kind, severity, title, message, ref, detail })`,
  add the source to `CHANGE_SOURCES` in `service.js` and to `CHANGE_SRC` in `app.js` (labels, Events
  page checkbox, colours in `styles.css`).
- **A new dashboard card.** Add an entry to `CATALOG` in `dash.js`: `type`, `group`, `label`, `help`,
  `sizes`, `def`, optional `period` (gets a range), `rule` (colour thresholds the user can override),
  `list` (row count option), `guest` (visible to guests) and `render(ctx)` returning HTML (may be
  async; `ctx.d` is `data:dashboard`, `ctx.S(range)` a memoised `data:series`). Put whatever data it
  needs into `dashboard()` in `service.js` rather than adding per-card calls.
- **A new NAS file.** Add an entry to `SETS` in `nas.js`. The daily folder, the export picker, the
  `/csv/<set>` route and the NAS page all pick it up automatically.

## Gotchas / constraints

- **Cookies ignore the port.** MediaLedger (`:8080`) and Linewatch (`:8081`) share the Pi's
  hostname when opened by IP, so they share one cookie jar. Linewatch's session cookie is
  `lw_session`. With MediaLedger's `ml_session` name, signing in to one app would sign you out of
  the other. `service.test.js` guards the name. (Through Caddy the apps have different `.home`
  names, but the IP path still exists.)
- **Behind Caddy every socket is 127.0.0.1.** Since 2026-09-25 the Pi (`aether`) runs Caddy on
  80/443 with `tls internal` and proxies `linewatch.home` → 127.0.0.1:8081. `clientIp()` in
  server.js takes `X-Forwarded-For` / `X-Forwarded-Proto` only when the socket is loopback, so
  lockouts, the audit log and the LAN-only rule see real clients while nothing on the LAN can forge
  the headers. Never turn Linewatch's own HTTPS on behind the proxy (the handler refuses when it
  sees the proxy); MediaLedger had to move its TLS files aside for the same reason. The Caddy site
  block is in docs/RASPBERRY-PI.md; it needs `flush_interval -1` for SSE and the browser speed test.
- **The API key works on the classic and v2 endpoints, not only the integration API.** On UniFi OS
  (Network 10.6, UDM Pro) `X-API-KEY` is accepted on `/proxy/network/api/s/default/{stat,rest}/*`,
  `cmd/devmgr`, `stat/report/*` and `/proxy/network/v2/api/site/default/*`. That's where the useful
  data is. No username/password login is needed.
- **`stat/event` and `stat/alarm` return 404 on Network 10.x.** The event log moved to v2
  `system-log/all` (POST only; GET is 405) with `timestampFrom/To`, `pageSize`, `pageNumber`.
  Messages come as `message_raw` with `{CLIENT}`-style placeholders. `renderEvent` fills them from
  `parameters[KEY].name`, and the client MAC is `parameters.CLIENT.id`.
- **Where the configuration lives on Network 10.x.** Firewall: `v2 firewall-policies` (zone based;
  `rest/firewallrule` is the empty legacy list) and zones at `v2 firewall/zone` (singular; every
  other spelling is 404). Static DNS: `v2 static-dns`. Traffic rules/routes: `v2 trafficrules`,
  `v2 trafficroutes`. Fixed addresses and local DNS names: `rest/user` (`use_fixedip`, `fixed_ip`,
  `local_dns_record`). DHCP leases with expiry: the gateway's `ipv4_active_leases` in `stat/device`.
  The predefined firewall matrix is 64 policies all named "Allow All Traffic", one per zone pair,
  which is why the display name carries the zone names.
- **Config diffs must ignore counters.** `firewall-policies` carry `hits` and `last_hit`,
  `rest/user` carries `last_seen`; without `VOLATILE` every snapshot would be a change. The first
  snapshot of each collection is a silent baseline (`kv config.baseline.<collection>`), and a failed
  read skips the collection rather than marking everything removed.
- **node:sqlite binds JS numbers as REAL.** `(ts / ?) * ?` with a bucket parameter is not integer
  division, so bucket timestamps come back unaligned. Anything that aligns several series on one
  axis (`alignSeries` in app.js) needs `CAST(ts / ? AS INTEGER) * ?` in the SQL, and the aligner
  floors as well. The original throughput chart never noticed because `Cards.series` draws points
  wherever they are.
- **dash.js loads after app.js; a fast API reply can beat it.** The first `route()` used to run when
  `security:me` answered, which on localhost happened while `dash.js` was still downloading:
  "Cannot read properties of undefined (reading 'render')". The first route now also waits for
  `DOMContentLoaded`. Keep any new script that app.js calls into behind the same gate.
- **Every UDM Pro speed test is followed by a 0 / 0 / 0 row about a minute later.** That's the
  second WAN interface (eth9, nothing plugged in). `parseSpeedHistory` keeps those rows with
  `ok=0` so the history stays complete, and every chart and average filters on `ok=1`. Don't
  "fix" this by dropping the rows: an import can't tell a real failure from the eth9 row.
- **UniFi rates are bytes per second, and directions are the network's.** `rx_bytes-r` × 8 = bits.
  The database stores bits; the UI and CSVs show Mbit/s. On a client, `tx_bytes` is what the client
  receives (its download) and `rx_bytes` what it sends; `traffic.js` and the UI translate. For the
  site, `wan-rx_bytes` is download.
- **UniFi's report buckets are local midnight.** `daily.user` rows sit on the console's local day
  start (America/New_York), which matches the Pi's day as long as both share the timezone.
  `hourly.user` values are fractional averages; treat them as bytes. The console keeps 7 days of
  hourly and 90 days of daily figures; Linewatch keeps its copies forever.
- **The first poll sees every client as new, and after a gap every uplink looks changed.** The
  first poll (no `poll.last` in `kv`) records plain joins and marks everyone known. A poll more than
  5 minutes after the previous one (`quietLeave`) logs leaves as "noticed after Linewatch was
  offline" and suppresses roam events, because the stored uplinks are stale.
- **An empty client list is a bad read, not an evacuation.** If the console answers with no
  clients while 3 or more were online, the diff is skipped.
- **`aa:bb:cc:…` is a private MAC.** The second hex digit 2/6/A/E marks a locally administered
  address (`isPrivateMac`). Test fixtures use the real-looking `00:1b:21:…` prefix.
- **Two strikes before an outage.** Probes and DNS resolvers only log `down` after two consecutive
  failed rounds and `up` on the first good one; slow and lossy episodes are logged once. Public DNS
  names are never checked for answer changes (CDNs rotate addresses); only the console's static
  records are, and those are also compared with their configured value (`mismatch`).
- **`ping` under systemd hardening.** The service runs with `NoNewPrivileges=true`, which blocks the
  file capability on `/usr/bin/ping`. Modern iputils uses ICMP datagram sockets instead, which need
  `net.ipv4.ping_group_range` to include the service user; the installer writes
  `/etc/sysctl.d/90-linewatch.conf`. Windows `ping.exe` prints `time<1ms`, which `parsePing` counts
  as 0.5 ms, and counts "Destination host unreachable" as received, which it does not.
- **DNS checks fail on the dev PC when NordVPN is on.** Its DNS bypasses the LAN, so lookups through
  192.168.1.1 (and even 1.1.1.1) time out from this PC. That is the VPN, not the code; on the Pi they
  work. `changes.test.js` covers the DNS module with an injected fake resolver.
- **Two installers called `install.sh`.** MediaLedger's and Linewatch's have the same file name and
  both take `--share=`. On 2026-09-25 the owner ran the MediaLedger copy left in `~` on the Pi with
  Linewatch's share, and it rewrote the `/mnt/media` fstab line to the backup pool (the mount stayed
  up only because `umount` was refused while MediaLedger used it). The docs now download the
  Linewatch installer as `linewatch-install.sh`, and the installer announces itself first thing.
  The underlying MediaLedger bug (fstab rewritten before the mount is proven) is MediaLedger's to fix.
- **An unmounted CIFS folder is just a folder.** `/mnt/linewatch` exists whether or not the share
  is mounted, so `nasCheck` compares `st.dev` with `/`. `nas.allowLocal` exists for testing only.
- **Back up with `VACUUM INTO`, locally first.** Copying a WAL database file while the service
  writes can produce a torn copy, and SQLite on CIFS is slow with locking quirks.
- **A Pi 4 cannot measure a full gigabit.** Its NIC tops out near 940 Mbit/s. The UDM Pro test is
  the internet number; the Pi and browser tests are path checks, and the Speed page says so.
- **Writing JS through Bash heredocs or `node -e` mangles `\\` and backticks.** Write files with the
  Write tool or use Edit.

## Roadmap (unbuilt)

- MQTT discovery for Home Assistant (dependency-free MQTT 3.1.1 client, one HA device, sensors +
  binary sensors), shared with MediaLedger's planned tier 1. The REST status URL and webhook cover
  HA until then.
- A restore button (MediaLedger's `restore.js` staging flow) in place of the manual copy steps.
- Per-client signal history (RSSI per poll) and a Wi-Fi coverage view; today only the live signal
  is stored on the client row.
- Usage quotas: notify when a day or month passes a configured number of gigabytes.
- Dashboard layout presets (share a layout between accounts) and per-page card layouts.
- Port history charts (bytes per port per hour) if the poll-to-poll deltas turn out useful.

## Release

Bump `package.json` and add a `CHANGELOG.md` entry in one commit, then
`git tag vX.Y.Z && git push origin main --tags`. CI runs the tests, builds
`linewatch-server.tar.gz` (+ `.sha256`) and attaches both to the GitHub Release. On the Pi, run
`sudo linewatch-update`.
