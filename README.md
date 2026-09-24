<p align="center"><img src="docs/logo.png" width="96" alt="Linewatch logo"></p>

# Linewatch

A self-hosted network logger for a UniFi home network. It runs on a Raspberry Pi next to MediaLedger.

Linewatch polls a UDM Pro's local API every 30 seconds and keeps a record of:

- internet health: up/down, throughput, latency and outages
- every client that joins, leaves or shows up for the first time
- the network gear
- the console's own system log

It also runs speed tests from four places (the UDM Pro, the Pi, any browser, and iperf3) so a
gigabit line can actually be measured, and it writes everything to the NAS every night.

It isn't a replacement for the UniFi app. It never changes anything on the console, and
it doesn't talk to Ubiquiti's cloud. The only outside connections are the speed tests
and the update check.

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
curl -fsSL https://raw.githubusercontent.com/AxialForge/linewatch/main/server/install.sh -o install.sh
sudo bash install.sh
```

Then open `http://<pi>:8081`. The full guide is in [docs/RASPBERRY-PI.md](docs/RASPBERRY-PI.md).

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
