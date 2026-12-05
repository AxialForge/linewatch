# Linewatch

<img src="docs/images/icon.png" width="96" align="right" alt="Linewatch icon">

Linewatch is **a self-hosted network logger for a UniFi home network**. It runs on a Raspberry Pi next to MediaLedger, polls a UDM Pro's local API every 30 seconds, and keeps a full record of your internet health, clients, network gear and every configuration change on the console.

**[Website](https://axialforge.github.io/linewatch/)** · **[Download the latest version](https://github.com/AxialForge/linewatch/releases/latest)** · [Releases](https://github.com/AxialForge/linewatch/releases) · [Setup guide](docs/RASPBERRY-PI.md)

It keeps a record of:

- internet health: up/down, throughput, latency, outages, the public address and the ISP gateway
- every client that joins, leaves, moves between access points or shows up for the first time
- every address a device has used, DHCP pool usage, fixed addresses and lease expiry
- the network gear, every switch port (link, speed, PoE, errors) and every Wi-Fi radio (channel, width, utilisation)
- **every configuration change on the console**: networks, Wi-Fi, firewall zones and policies, port forwards, routes, traffic rules, DNS records, fixed addresses, site and device settings, with the fields that changed
- latency and reachability from the Pi itself (ping, TCP, HTTP) and DNS lookups through each resolver, with the console's static records checked against their answers
- data usage per day and per client, copied from the console's own counters and kept forever
- the console's own system log

It also runs speed tests from four places (the UDM Pro, the Pi, any browser, and iperf3) so a
gigabit line can actually be measured, writes everything to the NAS every night, and offers CSV
downloads of any data set for any date range. The dashboard is a grid of cards you arrange yourself.

It isn't a replacement for the UniFi app. It never changes anything on the console, and
it doesn't talk to Ubiquiti's cloud. The only outside connections are the speed tests, the probe
targets you configure and the update check.

## Requirements

- A Raspberry Pi 4 (or any Debian-family Linux box) with Node 22.5 or newer. MediaLedger's
  installer has already put Node 22 on the Pi.
- A UniFi OS console (tested with a UDM Pro on Network 10.6) and an API key from
  Settings → Control Plane → Integrations.
- A NAS share the Pi can write to.
- `librespeed-cli` and `iperf3` for the Pi and LAN speed tests. The installer adds both. Without
  them only those two tests are unavailable.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/AxialForge/linewatch/main/server/install.sh -o linewatch-install.sh
sudo bash linewatch-install.sh
```

Save it as `linewatch-install.sh`: MediaLedger's installer is also called `install.sh`, and running that
one with Linewatch's `--share=` flag rewrites MediaLedger's NAS mount.

Then open `http://<pi>:8081`. The full guide is in [docs/RASPBERRY-PI.md](docs/RASPBERRY-PI.md),
including a Home Assistant sensor package.

## Run from source

```bash
npm start                 # node src/server/server.js, data in ~/.local/share/linewatch or %APPDATA%\Linewatch
npm run dev               # data in ./.devdata, port 8081
node src/server/server.js --data=.devdata --set-password
```

There's nothing to `npm install`. Linewatch has no dependencies.

## Build

```bash
npm test
npm run pack:server       # dist/linewatch-server.tar.gz + .sha256
```

## Download

Tagged releases attach the verified server package to the
[Releases page](https://github.com/AxialForge/linewatch/releases). The installer and
`linewatch-update` download it from there.

## Development

Architecture, the extension points and the gotchas are in [CLAUDE.md](CLAUDE.md).

## License

MIT. See [LICENSE](LICENSE).
