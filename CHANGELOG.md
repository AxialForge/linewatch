# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
