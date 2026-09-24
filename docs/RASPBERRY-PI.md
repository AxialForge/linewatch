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
curl -fsSL https://raw.githubusercontent.com/AxialForge/linewatch/main/server/install.sh -o install.sh
sudo bash install.sh --share=//192.168.1.204/Apocrypha_Main_Pool --folder=Backup_Pool/LineWatch_Backup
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
