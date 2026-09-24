# Linewatch — project guide for Claude Code

Linewatch is a self-hosted network logger for the owner's UniFi home network (UDM Pro, Network 10.6).
A dependency-free Node 22 web server polls the console's local API, stores everything in SQLite,
runs speed tests (console, Pi, browser, iperf3), and writes daily files plus backups to the NAS.
It ships as a verified tarball that `server/install.sh` puts on the **same Raspberry Pi 4 as
MediaLedger** (192.168.1.203), on port 8081. It is web-only: there is no Electron shell, even though
the structure (core `service.js` + web shell + `bridge-shape.js`), the UI, the themes, `cards.js` and
the whole security model come from MediaLedger (`C:\Project Folder\MediaLedger`). When something
looks odd, check how MediaLedger does it first.

## Non-negotiables (don't regress these)

- **Zero dependencies.** No `npm install`: `node:http`, `node:sqlite`, `node:dgram`, `child_process`.
  No native addons (see the owner's Node 24 / ClangCL trap). No CDN assets. The page is static
  files from `src/renderer`.
- **Read-only against UniFi.** The only write call is `cmd/devmgr {cmd:'speedtest'}`, which starts
  the console's own speed test. Never add a call that changes console configuration.
- **Never delete logged history in code.** Only the retention settings prune rows, and only in
  `samples` and `syslog`. Events, clients, device events, WAN events and speed tests are kept
  forever. Nothing on the NAS is deleted except backups beyond `keepBackups`.
- **Never write to an unmounted share.** `nasCheck()` refuses a NAS folder on the same filesystem
  as `/`, so a dropped CIFS mount can't fill the SD card. Keep that check in every NAS write path.
- **Secrets stay on the Pi.** The API key and SMTP password live in `settings.json` (mode 600).
  `server.js` redacts them to `••••` for every role, and `keepSecrets()` maps `••••` back when a
  form is saved. Guests never see client names, MACs, addresses or events (the `data:dashboard`
  and `speed:list` overrides strip them).
- **No paid services.** Speed tests use UniFi's own test, librespeed (LGPL, keyless) and iperf3.
- Author and commit rules from the global `~/.claude/CLAUDE.md` apply: AxialForge identity, no
  Claude attribution, imperative commit messages.

## Commands

```bash
npm test                         # core + service contract + security + qr (plain node, no deps)
npm run dev                      # server on :8081 with data in ./.devdata (git-ignored)
node src/server/server.js --data=.devdata --set-password     # LINEWATCH_PASSWORD=… to skip the prompt
LINEWATCH_UNIFI_KEY=… node test/unifi.live.js                # read-only live check against the real UDM Pro
npm run pack:server              # dist/linewatch-server.tar.gz + .sha256 (what CI attaches)
npm run icons                    # regenerate every icon from tools/make-icon.js
bash -n server/install.sh        # CI runs this too
```

Node 22.5+ is required (`node:sqlite`). The Pi has Node 22 from MediaLedger's installer. This PC
runs Node 24, which also works.

## Architecture

```
browser ── POST /api/<channel> ──▶ server.js (roles, sessions, redaction, web-only handlers)
        ◀─ SSE /api/events ──────        │
        ── GET /speed/down, POST /speed/up (browser speed test)
                                         ▼
                              service.js  handlers Map + minute scheduler
             ┌────────────┬──────────┬──────────┬──────────┬─────────┐
          poller.js  speedtest.js  syslog.js   nas.js    notify.js  sysmon.js
             │            │            │          │
          unifi.js ◀──────┘        UDP 5514   /mnt/linewatch/<folder>
             │
     UDM Pro https://192.168.1.1/proxy/network/…  (X-API-KEY)
```

### Directory map

| Path | Owns |
|---|---|
| `src/main/unifi.js` | HTTPS client (self-signed cert accepted for this host only) + pure parsers: `parseHealth`, `parseClients`, `parseDevices`, `renderEvent`, `parseSpeedHistory` |
| `src/main/poller.js` | Poll loop → `samples`, client/device/WAN diffing (`diffClients`, `diffDevices` are pure), system-log copy, hourly rollups, retention |
| `src/main/speedtest.js` | The four test sources, one at a time (`exclusive`), schedule + quiet hours, iperf3 server child, `parseLibrespeed` / `parseIperf` |
| `src/main/syslog.js` | UDP receiver, RFC 3164/5424 `parseSyslog`, batched inserts |
| `src/main/nas.js` | `nasCheck`, daily folders (`SETS` = the CSV definitions), `catchUp`, backups (VACUUM INTO), range exports |
| `src/main/service.js` | Wires everything; `handlers` Map; `minute()` runs daily jobs at HH:MM (remembered in `kv`) |
| `src/main/db.js` | Schema + `MIGRATIONS` (append-only), `kv` table, `jobs` table, `copyTo` |
| `src/main/{settings,notify,zip,sysmon}.js` | From MediaLedger (settings defaults are Linewatch's own) |
| `src/server/server.js` | Web shell: roles (`GUEST`/`STANDARD`/`SENSITIVE`), redaction, web handlers, SSE, `/speed/*`, `/exports/*.zip`, `/api/status?key=` |
| `src/server/{security,totp}.js` | MediaLedger's, with the cookie renamed `lw_session` |
| `src/renderer/` | `index.html`, `app.js` (hash router, one `views.<name>` per page), `cards.js` (+ `series()` time chart), `speedclient.js`, `webbridge.js`, `bridge-shape.js`, `styles.css` (MediaLedger's themes + Linewatch additions) |
| `server/install.sh` | Pi installer (see docs/RASPBERRY-PI.md) |
| `tools/` | `make-icon.js`, `pack-server.js` |
| `test/` | `core.test.js` (parsers, diffs, one fake poll cycle), `service.test.js` (bridge ⇄ handlers contract), `security.test.js`, `qr.test.js`, `unifi.live.js` (manual) |

## The extension points

- **A new page or action.** Add the handler to `service.js` (or `webHandlers` in `server.js` if it
  needs the session). Add the channel to `bridge-shape.js`, then decide its role in
  `GUEST`/`STANDARD` (admins get everything). `test/service.test.js` fails if the bridge and the
  handlers disagree, or if a role list names a channel nobody serves.
- **A new UniFi reading.** Parse it in `unifi.js` as a pure function with a fixture in
  `core.test.js`. Store it through `poller.js` and add a migration in `db.js` if it needs a column.
  Verify the field names with `test/unifi.live.js` against the real console before trusting them.
- **A new NAS file.** Add an entry to `SETS` in `nas.js`. The daily folder, the export picker and
  the NAS page all pick it up automatically.

## Gotchas / constraints

- **Cookies ignore the port.** MediaLedger (`:80`) and Linewatch (`:8081`) share the Pi's
  hostname, so they share one cookie jar. Linewatch's session cookie is `lw_session`. With
  MediaLedger's `ml_session` name, signing in to one app would sign you out of the other.
  `service.test.js` guards the name.
- **The API key works on the classic and v2 endpoints, not only the integration API.** On UniFi OS
  (Network 10.6, UDM Pro) `X-API-KEY` is accepted on `/proxy/network/api/s/default/stat/*`,
  `cmd/devmgr` and `/proxy/network/v2/api/site/default/system-log/all`. That's where the useful
  data is (WAN byte rates, latency, client detail, the event log). No username/password login is
  needed.
- **`stat/event` and `stat/alarm` return 404 on Network 10.x.** The event log moved to v2
  `system-log/all` (POST with `timestampFrom/To`, `pageSize`, `pageNumber`). Messages come as
  `message_raw` with `{CLIENT}`-style placeholders. `renderEvent` fills them from
  `parameters[KEY].name`, and the client MAC is `parameters.CLIENT.id`.
- **Every UDM Pro speed test is followed by a 0 / 0 / 0 row about a minute later.** That's the
  second WAN interface (eth9, nothing plugged in). `parseSpeedHistory` keeps those rows with
  `ok=0` so the history stays complete, and every chart and average filters on `ok=1`. Don't
  "fix" this by dropping the rows: an import can't tell a real failure from the eth9 row.
- **UniFi rates are bytes per second.** `rx_bytes-r` × 8 = bits. The database stores bits; the UI
  and CSVs show Mbit/s. On a client, `tx_bytes-r` is what the client receives (the AP's transmit),
  so the Clients page shows `tx` as ↓.
- **The first poll sees every client as new.** Without special handling it logged 50 "new device"
  events and would have sent 50 notifications. The first poll (no `poll.last` in `kv`) records
  plain joins and marks everyone known.
- **An empty client list is a bad read, not an evacuation.** If the console answers with no
  clients while 3 or more were online, the diff is skipped. Otherwise one hiccup logs a leave for
  every device and a join a minute later.
- **`aa:bb:cc:…` is a private MAC.** The second hex digit 2/6/A/E marks a locally administered
  address (`isPrivateMac`). Test fixtures use the real-looking `00:1b:21:…` prefix. The first
  version of the tests used `aa:bb:cc` and the "not private" assertion failed.
- **An unmounted CIFS folder is just a folder.** `/mnt/linewatch` exists whether or not the share
  is mounted. Comparing `st.dev` with the parent folder breaks when `nas.dir` is a subfolder of the
  mount, so `nasCheck` compares with `/` instead. `nas.allowLocal` exists for testing only.
- **Back up with `VACUUM INTO`, locally first.** Copying a WAL database file while the service
  writes can produce a torn copy. SQLite on a CIFS mount is also slow and has locking quirks, so
  `backup()` vacuums into the data folder and then copies the finished file to the NAS.
- **A Pi 4 cannot measure a full gigabit.** Its NIC tops out near 940 Mbit/s. The WAN port on the
  UDM Pro links at 1000 and the ISP delivers about 900 down / 970 up (Sept 2026). The UDM Pro test
  is the internet number. The Pi and browser tests are path checks, and the Speed page says so.
- **Writing JS through Bash heredocs or `node -e` mangles `\\` and backticks.** Patches that
  contain template literals broke the shell quoting. Write a patch script with the Write tool and
  run it with node, or use Edit.

## Roadmap (unbuilt)

- A restore button (MediaLedger's `restore.js` staging flow) in place of the manual copy steps.
- MQTT discovery for Home Assistant, shared with MediaLedger's planned tier 1.
- Per-client traffic history. It needs a table keyed by MAC and hour; today only live rates are shown.
- A dashboard editor, once MediaLedger 2.0's card builder exists.

## Release

Bump `package.json` and add a `CHANGELOG.md` entry in one commit, then
`git tag vX.Y.Z && git push origin main --tags`. CI runs the tests, builds
`linewatch-server.tar.gz` (+ `.sha256`) and attaches both to the GitHub Release. On the Pi, run
`sudo linewatch-update`.
