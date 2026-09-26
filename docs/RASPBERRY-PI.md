# Linewatch on a Raspberry Pi

Linewatch runs on the same Pi as MediaLedger. The two don't share anything: each has its own
system user, data folder, port and NAS mount.

| | MediaLedger | Linewatch |
|---|---|---|
| Web page | port 80 (`medialedger.home`) | port **8081** |
| Service user | `medialedger` | `linewatch` |
| Data | `/var/lib/medialedger` | `/var/lib/linewatch` |
| NAS mount | `/mnt/media` (read-mostly) | `/mnt/linewatch` (writable) |
| Commands | `medialedger`, `medialedger-update` | `linewatch`, `linewatch-update` |

## Before you start

1. **A UniFi API key.** In UniFi Network, go to Settings → Control Plane → Integrations → Create API key.
   Keep it for step 3 of the install.
2. **A writable folder on the NAS.** The installer asks for a share such as
   `//192.168.1.204/Backups` and a folder inside it (default `Linewatch`), then for the share
   username and password. The account has to be allowed to write there.
3. **A Pi 4 wired to the network.** Wi-Fi works, but then the Pi speed test measures your Wi-Fi.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/AxialForge/linewatch/main/server/install.sh -o linewatch-install.sh
sudo bash linewatch-install.sh --share=//192.168.1.204/Apocrypha_Main_Pool --folder=Backup_Pool/LineWatch_Backup
```

Save it as `linewatch-install.sh`, not `install.sh`: MediaLedger's installer has the same file name
and also accepts `--share=`. Run by mistake with Linewatch's share, it rewrites the `/mnt/media`
line in `/etc/fstab` (the mount itself stays up until the next reboot). If that happens, put the
line back and check it:

```bash
sudo sed -i 's#^//192.168.1.204/Apocrypha_Main_Pool /mnt/media #//192.168.1.204/Apocrypha_Media_Pool /mnt/media #' /etc/fstab
sudo systemctl daemon-reload
grep ' /mnt/media ' /etc/fstab
```

That's this network's NAS location (`\\192.168.1.204\Apocrypha_Main_Pool\Backup_Pool\LineWatch_Backup`).
The share is mounted at `/mnt/linewatch`, and Linewatch writes into
`/mnt/linewatch/Backup_Pool/LineWatch_Backup`. Leave the two flags off to be asked instead.

The installer:

- installs `cifs-utils`, `iperf3` and `openssl`. Node 22 is already there from MediaLedger.
- downloads `librespeed-cli` into `/opt/linewatch-tools` and verifies its checksum.
- downloads the Linewatch release package into `/opt/linewatch` and verifies its SHA-256.
- mounts the NAS share at `/mnt/linewatch` and checks that the folder is writable.
- sets up the `linewatch` service and a timer that re-mounts the share if it drops.
- asks for the admin password for the web page.

Then open `http://<pi-address>:8081`, sign in as `admin`, go to **Settings → UniFi**, paste the
API key and press **Test connection**.

Optional flags: `--domain=linewatch.home` (then add a DNS record in UniFi pointing at the Pi),
`--port=<n>`, `--auto-update` (updates every night at 04:45), and
`--share=//host/share --folder=Name` to skip the questions.

## Update

```bash
sudo linewatch-update
```

This installs the latest verified release and restarts the service. Your data in
`/var/lib/linewatch` isn't touched.

## Speed tests on a gigabit line

- **UDM Pro test.** This is the true internet number. It runs on the console, so the Pi is not in
  the path. UniFi already runs it once a day, and Linewatch imports every result.
- **Pi test.** A Pi 4's Ethernet port tops out around 940 Mbit/s, so this test reads slightly lower
  than the UDM Pro test. That's the Pi's limit, not your ISP.
- **Browser test.** Measures the link from any phone or PC to the Pi. Walk around the house with it.
- **iperf3.** Linewatch runs an iperf3 server on port 5201. From a PC, run
  `iperf3 -c <pi> -p 5201 -P 4`, adding `-R` to test the other direction.

A gigabit test saturates the Pi's network port. Under Settings → Speed tests, set quiet hours that
cover MediaLedger's nightly scan.

## Behind Caddy (this network's layout)

On this Pi (`aether`) Caddy owns ports 80 and 443 and routes by name, with `tls internal` so its own
CA issues certificates for every `.home` name. Linewatch stays on plain HTTP on 8081 and Caddy
proxies to it. Adding Linewatch is the usual five steps:

1. Install Linewatch on port 8081 (above). Leave its own HTTPS switch **off**: Caddy terminates
   TLS, and Linewatch would otherwise break the proxy connection (the Security page hides the
   switch when it sees the proxy).
2. Add a site block and reload Caddy. Both schemes are listed so phones without the Caddy root
   certificate can still open the guest speed test over plain http:

   ```bash
   sudo tee -a /etc/caddy/Caddyfile >/dev/null <<'EOF'

   http://linewatch.home, https://linewatch.home {
       tls internal
       encode zstd gzip
       reverse_proxy 127.0.0.1:8081 {
           flush_interval -1
           transport http {
               read_timeout 0
               write_timeout 0
           }
       }
   }
   EOF
   sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
   ```

   `flush_interval -1` keeps the live event stream and the browser speed test flowing instead of
   being buffered; the zero timeouts let a gigabyte speed test or a large export finish.
3. UniFi Network → Settings → Policy Table → DNS Records: Host (A) `linewatch.home` → `192.168.1.203`.
4. On a PC with NordVPN, add `192.168.1.203  linewatch.home` to
   `C:\Windows\System32\drivers\etc\hosts` (elevated editor). Phones use the router's DNS and need nothing.
5. Open `https://linewatch.home`. The browser trusts it once Caddy's root certificate is installed
   (already done on the PC; the file on the Pi is
   `/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt`).

Behind the proxy every connection reaches Linewatch from 127.0.0.1, so Linewatch reads the real
client address from `X-Forwarded-For` and the scheme from `X-Forwarded-Proto`, but only when the
connection itself comes from loopback. LAN-only checks, sign-in lockouts, the audit log and the
Home Assistant URL all use the forwarded values. The syslog receiver (UDP 5514) and the iperf3
server (5201) are reached directly by port, not through Caddy.

## What Linewatch watches without any setup

Once the API key is in, everything below runs on its own:

- **Changes.** Every five minutes the console's configuration is read and compared with the last
  copy. Anything that changed (a firewall policy, a port forward, a DNS record, a fixed address, a
  Wi-Fi setting, a device's port profile, the console version) shows on the Changes page with the
  fields that changed, and in the nightly `changes.csv` and `config.csv`.
- **Addresses.** Which device has which address, who had it before, how full each DHCP pool is.
- **Latency & DNS.** A ping to the gateway, 1.1.1.1 and 8.8.8.8 every minute, and DNS lookups
  through the gateway and Cloudflare every five minutes. Add your own targets under Settings →
  Latency probes: the NAS on TCP 445, Home Assistant on HTTP 8123, or `$isp` for the ISP's first hop.
  The installer adds the NAS share host as a TCP target.
- **Data usage.** UniFi's hourly counters per client and for the whole site, copied every hour.
- **Ports and radios.** Every switch port and access-point radio, with link, speed, error and
  channel changes logged.

`ping` needs no special rights: the installer sets `net.ipv4.ping_group_range` so the unprivileged
service user can send ICMP.

## Downloading data

Any signed-in account can download a data set as CSV for a date range:

```
http://<pi>:8081/csv/<set>?from=2026-09-01&to=2026-09-30
```

Sets: `events`, `clients`, `devices`, `internet`, `speedtests`, `throughput`, `changes`, `config`,
`probes`, `dns`, `addresses`, `traffic`, `usage`, and `syslog` (a text file). The NAS, Addresses,
Data usage and Changes pages link to the same route.

## Home Assistant

Settings → Home Assistant shows a read-only status URL with a key. It answers JSON such as:

```json
{ "wan_up": 1, "download_mbps": 12.3, "upload_mbps": 1.1, "latency_ms": 13, "clients_online": 51,
  "probes": [ { "name": "Gateway", "ok": true, "rtt_ms": 0.5, "loss_pct": 0, "availability_24h": 100 } ],
  "probes_down": 0, "dns_failing": 0, "changes_24h": 2, "config_changes_24h": 0,
  "usage_today_gb": { "down": 12.4, "up": 2.3 }, "usage_month_gb": { "down": 513, "up": 29.8 },
  "ports_down": 46, "nas_ok": true, "last_speedtest": { "down": 903, "up": 969, "ping": 13 } }
```

A package for `configuration.yaml` (replace the address and key):

```yaml
rest:
  - resource: "http://192.168.1.203:8081/api/status?key=YOUR_KEY"
    scan_interval: 60
    sensor:
      - name: "Linewatch internet"
        value_template: "{{ 'up' if value_json.wan_up else 'down' }}"
      - name: "Linewatch download"
        unit_of_measurement: "Mbit/s"
        value_template: "{{ value_json.download_mbps }}"
      - name: "Linewatch upload"
        unit_of_measurement: "Mbit/s"
        value_template: "{{ value_json.upload_mbps }}"
      - name: "Linewatch latency"
        unit_of_measurement: "ms"
        value_template: "{{ value_json.latency_ms }}"
      - name: "Linewatch clients online"
        value_template: "{{ value_json.clients_online }}"
      - name: "Linewatch probes down"
        value_template: "{{ value_json.probes_down }}"
      - name: "Linewatch changes today"
        value_template: "{{ value_json.changes_24h }}"
      - name: "Linewatch data today"
        unit_of_measurement: "GB"
        value_template: "{{ value_json.usage_today_gb.down }}"
      - name: "Linewatch last speed test"
        unit_of_measurement: "Mbit/s"
        value_template: "{{ value_json.last_speedtest.down if value_json.last_speedtest else none }}"
    binary_sensor:
      - name: "Linewatch NAS"
        value_template: "{{ value_json.nas_ok }}"
```

Notifications (new device, outage, configuration change, probe down, port problem, DNS failure,
daily summary) can also be sent to a Home Assistant webhook: Settings → Notifications → Webhook URL
`http://homeassistant.local:8123/api/webhook/linewatch`, then an automation with the webhook trigger.

## Syslog (optional)

In **Settings → Syslog**, turn on the receiver (UDP 5514). Then, in UniFi Network, open
CyberSecure → Traffic Logging → **Activity Logging (SIEM Server)** and enter the Pi's address and
port 5514.

## Where things are

| What | Where |
|---|---|
| Database, settings, accounts | `/var/lib/linewatch/` (`linewatch.db`, `settings.json`, `web.json`) |
| Log | `/var/lib/linewatch/linewatch.log`, or `journalctl -u linewatch -f` |
| NAS daily files | `/mnt/linewatch/<folder>/daily/YYYY/YYYY-MM-DD/` |
| NAS backups | `/mnt/linewatch/<folder>/backups/` (newest 14 kept) |
| NAS exports | `/mnt/linewatch/<folder>/exports/` |

## Restore a backup

```bash
sudo systemctl stop linewatch
sudo cp /mnt/linewatch/Linewatch/backups/linewatch-<stamp>.db /var/lib/linewatch/linewatch.db
sudo cp /mnt/linewatch/Linewatch/backups/linewatch-<stamp>.settings.json /var/lib/linewatch/settings.json
sudo cp /mnt/linewatch/Linewatch/backups/linewatch-<stamp>.web.json /var/lib/linewatch/web.json
sudo rm -f /var/lib/linewatch/linewatch.db-wal /var/lib/linewatch/linewatch.db-shm
sudo chown linewatch:linewatch /var/lib/linewatch/*
sudo systemctl start linewatch
```

## Troubleshooting

- **The NAS page says "on the Pi's own disk, not the NAS".** The share isn't mounted. Run
  `sudo mount /mnt/linewatch` and read the error, or check `dmesg | tail`. Linewatch keeps
  everything in its database and writes the missing days once the share is back.
- **"The console refused the API key".** Keys are tied to the UniFi account that created them.
  Make a new key and paste it into Settings.
- **Pi test says librespeed-cli is not installed.** Run the installer again. It fetches the tool
  from librespeed's GitHub releases.
- **Forgot the password.** Run `sudo linewatch --set-password`.
- **Every probe says "no reply" but the network is fine.** The service user cannot send ICMP.
  Check `sysctl net.ipv4.ping_group_range` (it should read `0 2147483647`) and re-run the installer,
  which writes `/etc/sysctl.d/90-linewatch.conf`.
- **The Changes page is empty.** The first read of each collection is a silent baseline; changes
  appear from the second read on (five minutes later). "Check now" on the page forces a read.
