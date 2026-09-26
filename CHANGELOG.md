# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.1] - 2026-09-25

### Added

- Reverse-proxy awareness for the Caddy layout on the Pi. When a connection arrives from loopback with `X-Forwarded-For`, the client address and scheme are taken from the proxy headers (never from a LAN connection), so LAN-only checks, sign-in lockouts, the audit log and the sessions list work per client again. The Security page reports HTTPS as handled by the proxy, hides the Turn-on-HTTPS button (turning it on would break the proxy), and the Home Assistant URL uses the proxy's scheme and name.
- docs/RASPBERRY-PI.md: the Caddy site block and the five steps for a new `.home` name on this network.

## [0.2.0] - 2026-09-25

### Added

- **Configuration tracking.** Every five minutes Linewatch reads the console's configuration objects (networks, Wi-Fi networks, firewall zones and policies, port forwards, static routes, traffic rules and routes, ACL rules, static DNS records, per-client settings such as fixed addresses and DNS names, site settings, device settings, the console itself), normalises them (secrets and volatile counters removed) and diffs them against the last copy. Each difference becomes an entry in the new change log with the fields that changed. The **Changes** page has the timeline and a **Configuration inventory** tab with every tracked object and its history.
- **Addresses page** (the IP table): every address a device has used, who has it now and who had it before, fixed versus DHCP, lease expiry, DHCP pool usage per network, conflicts, and the public address history.
- **Latency & DNS page.** Ping, TCP and HTTP probes from the Pi to configurable targets every minute (the ISP's first hop can be a target as `$isp`), with outages logged after two failed rounds, slow and lossy spells, 24-hour availability and charts. DNS lookups of public names through each configured resolver, the console's static DNS records checked against their expected answers, resolver outages, and a summary of how the console handles DNS (DoH, filtering, verification, per-network servers).
- **Data usage page.** UniFi's own hourly per-client and per-site byte counters are copied every hour and kept forever: data per day, today / yesterday / week / month totals, top devices for a period, and a 30-day usage chart on every client page.
- **Switch ports and Wi-Fi radios.** Every port of every switch is recorded each poll; link up and down, speed changes, lost duplex, PoE toggles and error bursts land in the change log. Access-point radios are recorded too (channel, width, power, utilisation, clients), with channel and power changes logged. The device modal shows a port map, the port table and the radios.
- **Roams**: a client moving between access points or switches is logged as a connection event.
- **Editable dashboard.** Cards come from a catalog (status tiles, charts, lists); edit mode adds, removes, resizes (small, medium, half, full width), reorders (drag, or ▲ ▼ on phones) and configures them (title, period, colour thresholds, row count). Layouts are saved per account; guests see the admin's.
- **CSV downloads** of any data set for a date range (`/csv/<set>?from=&to=`), linked from the NAS, Addresses, Data usage and Changes pages. The nightly NAS folder gains `changes.csv`, `config.csv`, `probes.csv`, `dns.csv`, `addresses.csv`, `traffic.csv` and `usage.csv`.
- The Home Assistant status URL now also carries every probe target, DNS health, changes in the last 24 hours, data usage today and this month, ports down and gateway load. A ready-made REST sensor package is in docs/RASPBERRY-PI.md.
- Notifications for configuration changes, probe targets going down and up, DNS failures and port problems.
- The clients table shows 7-day usage; the client page shows addresses held, lease expiry, signal and the console's per-client settings.
- Client history is seeded from the console's own list of every client it has ever seen, so "first seen" is UniFi's date.

### Changed

- The Events page includes the change log sources (configuration, ports, Wi-Fi, probes, DNS, console) alongside the UniFi system log.
- The daily `summary.json` on the NAS carries change counts, probe availability and data usage.
- Retention gained `probesDays` (default 90) for probe and DNS results; the change log is kept forever.
- Database schema version 1 (migration runs on first start; a safety copy is taken first).

## [0.1.0] - 2026-09-23

### Added

- A UniFi poller that reads the UDM Pro's health, clients and devices every 30 seconds through the local API, using an API key. Each poll records:
  - WAN state, throughput, latency, availability, and gateway CPU, memory and temperature
  - client joins, leaves, address changes and first sightings, with private Wi-Fi MACs flagged
  - network gear going offline or online, restarting, or being upgraded
  - internet outages and WAN address changes
- A copy of the console's own system log (v2 API), with placeholders filled in, polled every minute.
- Speed tests:
  - the UDM Pro's own test, which can be run on demand and whose history is imported
  - `librespeed-cli` on the Pi
  - a browser test against the Pi that any device can run
  - iperf3 to LAN targets, plus a built-in iperf3 server
  - quiet hours and a slow-internet threshold
- A UDP syslog receiver, off by default.
- A NAS writer:
  - daily folders with CSVs, a syslog text file and `summary.json`
  - nightly database backups (VACUUM INTO) with settings and accounts
  - date-range exports as a zip
  - refuses to write to an unmounted share
- Notifications by webhook and e-mail for new devices, outages, slow speed tests, NAS failures, blocked threats and a daily summary.
- A Home Assistant status URL.
- A web UI with MediaLedger's layout, cards and themes. Pages: Dashboard, Speed tests, Internet, Clients, Network gear, Events, Syslog, NAS & exports, System, Log, Security, Settings and About.
- MediaLedger's security model: admin, standard and guest roles, 2FA, lockout, LAN-only access, HTTPS and an audit log.
- A Raspberry Pi installer made to share the Pi with MediaLedger, a verified release package, and CI.
