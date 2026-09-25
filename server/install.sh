#!/usr/bin/env bash
# Linewatch installer for Raspberry Pi OS (64-bit) and other Debian-family systems.
# Built to sit next to MediaLedger on the same Pi: its own user, data folder, port and NAS mount.
#
#   sudo bash install.sh                       install or upgrade to the latest release
#   sudo bash install.sh --share=//192.168.1.204/Share --folder=Linewatch
#                                              where the NAS copies go (asked once if not given)
#   sudo bash install.sh --domain=linewatch.home   remember an internal name for the HTTPS certificate
#   sudo bash install.sh --port=8081           web port (MediaLedger keeps 80/8080)
#   sudo bash install.sh --branch=main         track a git branch instead of releases (development)
#   sudo bash install.sh --auto-update | --no-auto-update   nightly update timer on / off
#   sudo bash install.sh --update-only         used by linewatch-update
#
# What it does, idempotently:
#   1. installs Node 22 (only if missing), cifs-utils, curl, openssl, iperf3 (without its own daemon)
#   2. installs librespeed-cli (the Pi speed test) into /opt/linewatch-tools, checksum-verified
#   3. creates the `linewatch` system user and /var/lib/linewatch
#   4. downloads the verified server package into /opt/linewatch
#   5. mounts the NAS share at /mnt/linewatch via fstab (asks once for credentials) and creates the folder
#   6. installs a systemd service, a one-minute mount watchdog, and the `linewatch` / `linewatch-update` commands
#   7. asks for the admin password if none is set
set -euo pipefail

REPO="https://github.com/AxialForge/linewatch.git"
RAW="https://raw.githubusercontent.com/AxialForge/linewatch/main"
REL="https://github.com/AxialForge/linewatch/releases/latest/download"
APP_DIR="/opt/linewatch"
TOOLS_DIR="/opt/linewatch-tools"
DATA_DIR="/var/lib/linewatch"
SVC_USER="linewatch"
MOUNT="/mnt/linewatch"
CREDS="/etc/linewatch-cifs.cred"
PORT="${LINEWATCH_PORT:-8081}"
SHARE=""; FOLDER=""; BRANCH=""; DOMAIN=""
UPDATE_ONLY=0; AUTO_UPDATE=0; PORT_GIVEN=0
for a in "$@"; do case "$a" in
  --share=*) SHARE="${a#--share=}";; --folder=*) FOLDER="${a#--folder=}";; --port=*) PORT="${a#--port=}"; PORT_GIVEN=1;;
  --domain=*) DOMAIN="${a#--domain=}";; --branch=*) BRANCH="${a#--branch=}";; --update-only) UPDATE_ONLY=1;;
  --auto-update) AUTO_UPDATE=1;; --no-auto-update) AUTO_UPDATE=-1;;
esac; done

[[ $EUID -eq 0 ]] || { echo "Run with sudo."; exit 1; }
say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
# Say which app this is: MediaLedger's installer has the same file name and flags, and its mount is /mnt/media.
say "Linewatch installer (data $DATA_DIR, mount $MOUNT, port $PORT)"
[[ -n "$DOMAIN" ]] && echo "$DOMAIN" > /etc/linewatch-domain
[[ -f /etc/linewatch-port && -z "${LINEWATCH_PORT:-}" && $PORT_GIVEN -eq 0 ]] && PORT="$(cat /etc/linewatch-port)"
echo "$PORT" > /etc/linewatch-port

# ---- application ------------------------------------------------------------------------------
fetch_release() {
  local tmp; tmp="$(mktemp -d)"
  curl -fsSL "$REL/linewatch-server.tar.gz" -o "$tmp/pkg.tar.gz"
  curl -fsSL "$REL/linewatch-server.tar.gz.sha256" -o "$tmp/pkg.sha256"
  (cd "$tmp" && sed 's/linewatch-server.tar.gz/pkg.tar.gz/' pkg.sha256 | sha256sum -c --quiet -) || { echo "Checksum mismatch; refusing to install."; rm -rf "$tmp"; exit 1; }
  tar -xzf "$tmp/pkg.tar.gz" -C "$tmp"
  rm -rf "$APP_DIR.new"; mv "$tmp/linewatch-server" "$APP_DIR.new"; rm -rf "$tmp"
  rm -rf "$APP_DIR.old"; [[ -d "$APP_DIR" ]] && mv "$APP_DIR" "$APP_DIR.old"; mv "$APP_DIR.new" "$APP_DIR"; rm -rf "$APP_DIR.old"
}
install_app() {
  say "Application at $APP_DIR"
  if [[ -n "$BRANCH" ]]; then
    command -v git >/dev/null || apt-get install -y git >/dev/null
    if [[ ! -d "$APP_DIR/.git" ]]; then rm -rf "$APP_DIR"; git clone -q "$REPO" "$APP_DIR"; fi
    git -C "$APP_DIR" fetch -q origin && git -C "$APP_DIR" checkout -q "$BRANCH" && git -C "$APP_DIR" pull -q --ff-only origin "$BRANCH" || true
  else
    fetch_release
  fi
  chown -R root:root "$APP_DIR"
  echo "version $(node -p "require('$APP_DIR/package.json').version")${BRANCH:+ ($BRANCH)}"
}

if [[ $UPDATE_ONLY -eq 1 ]]; then install_app; systemctl restart linewatch; echo "Linewatch updated to $(node -p "require('$APP_DIR/package.json').version")"; exit 0; fi

# ---- packages ---------------------------------------------------------------------------------
say "Packages"
if ! command -v node >/dev/null || [[ "$(node -v | cut -d. -f1)" != "v22" ]]; then
  # MediaLedger's installer puts Node 22 on this Pi already; this only runs on a fresh machine.
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs >/dev/null
fi
# iperf3's package offers to start its own daemon on 5201; Linewatch runs the server itself, so say no.
echo "iperf3 iperf3/start_daemon boolean false" | debconf-set-selections
DEBIAN_FRONTEND=noninteractive apt-get install -y cifs-utils curl openssl iperf3 iputils-ping >/dev/null
echo "node $(node -v), $(iperf3 --version | head -1 | cut -d' ' -f1-2)"
# The latency probes use `ping` from an unprivileged service with NoNewPrivileges, so file capabilities do
# not apply; iputils falls back to ICMP datagram sockets, which need the service user's group in this range.
echo "net.ipv4.ping_group_range = 0 2147483647" > /etc/sysctl.d/90-linewatch.conf
sysctl -q -p /etc/sysctl.d/90-linewatch.conf || true

say "librespeed-cli (Pi speed test)"
case "$(uname -m)" in aarch64|arm64) LS_ARCH=arm64;; armv7l) LS_ARCH=armv7;; x86_64) LS_ARCH=amd64;; *) LS_ARCH="";; esac
install -d "$TOOLS_DIR"
if [[ -n "$LS_ARCH" ]]; then
  LS_JSON="$(curl -fsSL https://api.github.com/repos/librespeed/speedtest-cli/releases/latest || true)"
  LS_URL="$(printf '%s' "$LS_JSON" | grep -o "https://[^\"]*linux_${LS_ARCH}\.tar\.gz" | head -1 || true)"
  LS_SUMS="$(printf '%s' "$LS_JSON" | grep -o 'https://[^"]*checksums\.txt' | head -1 || true)"
  if [[ -n "$LS_URL" ]]; then
    tmp="$(mktemp -d)"; curl -fsSL "$LS_URL" -o "$tmp/$(basename "$LS_URL")"
    if [[ -n "$LS_SUMS" ]]; then curl -fsSL "$LS_SUMS" -o "$tmp/sums.txt"; (cd "$tmp" && grep " $(basename "$LS_URL")\$" sums.txt | sha256sum -c --quiet -) || { echo "librespeed-cli checksum mismatch; skipping (Pi tests stay off)"; rm -rf "$tmp"; LS_URL=""; }; fi
    if [[ -n "$LS_URL" ]]; then tar -xzf "$tmp/$(basename "$LS_URL")" -C "$tmp" && install -m 0755 "$tmp/librespeed-cli" "$TOOLS_DIR/librespeed-cli"; rm -rf "$tmp"; echo "$("$TOOLS_DIR/librespeed-cli" --version 2>/dev/null | head -1)"; fi
  else echo "Could not find a librespeed-cli release for $LS_ARCH; Pi speed tests stay unavailable (the others work)."; fi
else echo "No librespeed-cli build for $(uname -m); Pi speed tests stay unavailable."; fi

# ---- user, app --------------------------------------------------------------------------------
say "Service user and data folder"
id -u "$SVC_USER" >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SVC_USER"
install -d -o "$SVC_USER" -g "$SVC_USER" -m 0750 "$DATA_DIR"
getent group video >/dev/null && usermod -aG video "$SVC_USER"   # vcgencmd: throttling flags on the System page
install_app

# ---- NAS ----------------------------------------------------------------------------------------
say "NAS share at $MOUNT"
if [[ -z "$SHARE" ]] && grep -qF " $MOUNT cifs " /etc/fstab; then SHARE="$(awk -v m="$MOUNT" '$2==m{print $1}' /etc/fstab)"; fi
if [[ -z "$SHARE" ]]; then read -r -p "NAS share for Linewatch files (for example //192.168.1.204/Backups): " SHARE; fi
[[ -n "$FOLDER" ]] || FOLDER="$(node -e "try{const s=require('$DATA_DIR/settings.json');const d=(s.nas||{}).dir||'';process.stdout.write(d.startsWith('$MOUNT/')?d.slice('$MOUNT/'.length):'')}catch{}" 2>/dev/null || true)"
if [[ -z "$FOLDER" ]]; then read -r -p "Folder inside that share [Linewatch]: " FOLDER; FOLDER="${FOLDER:-Linewatch}"; fi
install -d "$MOUNT"
if [[ ! -f "$CREDS" ]]; then
  read -r -p "Share username for $SHARE: " SU
  read -r -s -p "Share password: " SP; echo
  ( umask 077; printf 'username=%s\npassword=%s\n' "$SU" "$SP" > "$CREDS" ); chmod 600 "$CREDS"
fi
UID_N="$(id -u "$SVC_USER")"; GID_N="$(id -g "$SVC_USER")"
FSTAB_LINE="$SHARE $MOUNT cifs credentials=$CREDS,uid=$UID_N,gid=$GID_N,file_mode=0660,dir_mode=0770,vers=3.0,iocharset=utf8,_netdev,nofail,x-systemd.automount 0 0"
if grep -qF " $MOUNT cifs " /etc/fstab; then sed -i "\| $MOUNT cifs |c\\$FSTAB_LINE" /etc/fstab; else echo "$FSTAB_LINE" >> /etc/fstab; fi
systemctl daemon-reload
mountpoint -q "$MOUNT" && umount "$MOUNT" || true
mount "$MOUNT" || { echo "Mount failed. Check $CREDS and: dmesg | tail"; exit 1; }
sudo -u "$SVC_USER" mkdir -p "$MOUNT/$FOLDER" && sudo -u "$SVC_USER" touch "$MOUNT/$FOLDER/.linewatch-write-test" && rm -f "$MOUNT/$FOLDER/.linewatch-write-test" \
  && echo "writable: $SHARE/$FOLDER" || { echo "The share mounted but $FOLDER is not writable with those credentials."; exit 1; }
# Tell Linewatch where to write (merged into settings.json; nothing else in it changes).
sudo -u "$SVC_USER" node -e "
const fs=require('fs');const f='$DATA_DIR/settings.json';let s={};try{s=JSON.parse(fs.readFileSync(f,'utf8'))}catch{}
s.nas=Object.assign({},s.nas,{dir:'$MOUNT/$FOLDER'});
// Probe the NAS (SMB port) from the Latency page unless a target for it already exists.
const host='$SHARE'.replace(/^\/\//,'').split('/')[0];
if(host){s.probes=s.probes||{};const t=Array.isArray(s.probes.targets)?s.probes.targets:null;
if(t&&!t.some(x=>x&&x.host===host)){t.push({name:'NAS',host,kind:'tcp',port:445});}
else if(!t){s.probes.targets=[{name:'Gateway',host:'192.168.1.1',kind:'icmp'},{name:'ISP gateway',host:'\$isp',kind:'icmp'},{name:'Cloudflare DNS',host:'1.1.1.1',kind:'icmp'},{name:'Google DNS',host:'8.8.8.8',kind:'icmp'},{name:'NAS',host,kind:'tcp',port:445}];}}
fs.writeFileSync(f,JSON.stringify(s,null,2),{mode:0o600});"

# ---- commands, service, timers ------------------------------------------------------------------
say "Commands and service"
cat > /usr/local/bin/linewatch <<EOF
#!/usr/bin/env bash
# linewatch --set-password   (or any server flag); runs as the service user against its data folder
exec sudo -u $SVC_USER LINEWATCH_PASSWORD="\${LINEWATCH_PASSWORD:-}" NODE_OPTIONS=--disable-warning=ExperimentalWarning /usr/bin/node $APP_DIR/src/server/server.js --data=$DATA_DIR --port=\$(cat /etc/linewatch-port) "\$@"
EOF
cat > /usr/local/bin/linewatch-update <<EOF
#!/usr/bin/env bash
# Install the latest release package (verified) and restart the service. Data in $DATA_DIR is untouched.
set -e
if [[ -d $APP_DIR/.git ]]; then git -C $APP_DIR pull -q --ff-only; systemctl restart linewatch; else
  curl -fsSL $RAW/server/install.sh -o /tmp/lw-install.sh && bash /tmp/lw-install.sh --update-only
fi
echo "Linewatch now at \$(node -p "require('$APP_DIR/package.json').version")"
EOF
chmod 755 /usr/local/bin/linewatch /usr/local/bin/linewatch-update

cat > /etc/systemd/system/linewatch.service <<EOF
[Unit]
Description=Linewatch network logger
After=network-online.target remote-fs.target
Wants=network-online.target

[Service]
User=$SVC_USER
Group=$SVC_USER
WorkingDirectory=$APP_DIR
ExecStart=/usr/bin/node $APP_DIR/src/server/server.js --data=$DATA_DIR --port=$PORT
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--disable-warning=ExperimentalWarning
Environment=PATH=$TOOLS_DIR:/usr/local/bin:/usr/bin:/bin
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
# Mount watchdog: the service is unprivileged, so a root timer re-mounts the share if it drops.
cat > /usr/local/sbin/linewatch-mount-check <<EOF
#!/usr/bin/env bash
mountpoint -q "$MOUNT" && exit 0
HOST="\$(awk '\$2=="$MOUNT"{print \$1}' /etc/fstab | sed -E 's#^//([^/]+)/.*#\\1#')"
if [[ -n "\$HOST" ]] && ! timeout 3 bash -c "exec 3<>/dev/tcp/\$HOST/445" 2>/dev/null; then exit 0; fi
mount "$MOUNT" && logger -t linewatch "re-mounted $MOUNT"
EOF
chmod 755 /usr/local/sbin/linewatch-mount-check
cat > /etc/systemd/system/linewatch-mount.service <<EOF
[Unit]
Description=Re-mount the Linewatch NAS share if it dropped
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/linewatch-mount-check
EOF
cat > /etc/systemd/system/linewatch-mount.timer <<EOF
[Unit]
Description=Check the Linewatch NAS mount every minute
[Timer]
OnBootSec=50s
OnUnitActiveSec=60s
AccuracySec=10s
[Install]
WantedBy=timers.target
EOF
if [[ $AUTO_UPDATE -eq 1 ]]; then
cat > /etc/systemd/system/linewatch-update.service <<EOF
[Unit]
Description=Update Linewatch to the latest release
[Service]
Type=oneshot
ExecStart=/usr/local/bin/linewatch-update
EOF
cat > /etc/systemd/system/linewatch-update.timer <<EOF
[Unit]
Description=Nightly Linewatch update
[Timer]
OnCalendar=*-*-* 04:45:00
RandomizedDelaySec=900
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload; systemctl enable -q --now linewatch-update.timer; echo "Nightly auto-update enabled (04:45)."
elif [[ $AUTO_UPDATE -eq -1 ]]; then
systemctl disable --now linewatch-update.timer >/dev/null 2>&1 || true; rm -f /etc/systemd/system/linewatch-update.{timer,service}; echo "Nightly auto-update removed."
fi
systemctl daemon-reload
systemctl enable -q linewatch
systemctl enable -q --now linewatch-mount.timer

has_admin() { node -e "const s=require(process.argv[1]);process.exit(Object.values(s.users||{}).some(u=>u.role==='admin')?0:1)" "$DATA_DIR/web.json" 2>/dev/null; }
if ! has_admin; then say "Admin password for the Linewatch web page"; /usr/local/bin/linewatch --set-password; fi

systemctl restart linewatch
sleep 2
systemctl --no-pager --lines=3 status linewatch || true
IP="$(hostname -I | awk '{print $1}')"
PROTO=http; [[ -f "$DATA_DIR/tls/cert.pem" ]] && PROTO=https
[[ -z "$DOMAIN" && -f /etc/linewatch-domain ]] && DOMAIN="$(cat /etc/linewatch-domain)"
say "Done. Open ${DOMAIN:+$PROTO://$DOMAIN:$PORT  or  }$PROTO://$IP:$PORT"
[[ -n "$DOMAIN" ]] && echo "Remember: $DOMAIN must point at $IP in UniFi (Settings → Policy Table → DNS Records, or Routing → DNS)."
echo "Then: Settings → UniFi → paste an API key (UniFi Network → Settings → Control Plane → Integrations)."
echo "Logs: journalctl -u linewatch -f     Update: sudo linewatch-update     Password: sudo linewatch --set-password"
