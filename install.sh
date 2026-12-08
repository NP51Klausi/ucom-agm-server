#!/usr/bin/env bash
# U.COM AGM-Server – Ersteinrichtung (Ubuntu 24.04, IONOS VPS)
# Aufruf als root:  curl -fsSL https://raw.githubusercontent.com/NP51Klausi/ucom-agm-server/main/install.sh | bash
# Enthält keine Passwörter. Kann gefahrlos erneut ausgeführt werden.
set -euo pipefail
REPO="https://raw.githubusercontent.com/NP51Klausi/ucom-agm-server/main"
BASE=/srv/agm
export DEBIAN_FRONTEND=noninteractive
say(){ printf '\n\033[1;35m== %s\033[0m\n' "$*"; }
[ "$(id -u)" = 0 ] || { echo "Bitte als root ausführen"; exit 1; }

say "Pakete"
apt-get update -q
apt-get install -yq curl ca-certificates gnupg ufw unattended-upgrades debian-keyring debian-archive-keyring apt-transport-https tar gzip jq

say "Node.js 22"
if ! node -v 2>/dev/null | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -yq nodejs
fi
node -v

say "Caddy (HTTPS)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -yq caddy
fi

say "Benutzer und Ordner"
id agm >/dev/null 2>&1 || useradd --system --home "$BASE" --shell /usr/sbin/nologin agm
mkdir -p "$BASE"/ops "$BASE"/backups "$BASE"/web/releases "$BASE"/web/data
chown -R agm:agm "$BASE"/web
chmod 700 "$BASE"/ops "$BASE"/backups

IP=$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')
HOST="${AGM_HOST:-${IP//./-}.sslip.io}"
echo "Adresse: https://$HOST"

say "Server-Verwaltung"
curl -fsSL "$REPO/agent.js" -o "$BASE/ops/agent.js"
node --check "$BASE/ops/agent.js"
[ -f "$BASE/ops/agent.json" ] || echo "{\"host\":\"$HOST\"}" > "$BASE/ops/agent.json"
cat > "$BASE/ops/apps.json" <<EOF
{ "website": { "dir": "$BASE/web", "data": "$BASE/web/data", "svc": "agm-web", "entry": "server.js", "user": "agm", "health": "http://127.0.0.1:8090/" } }
EOF
if [ ! -f "$BASE/ops/agent.json" ] || ! grep -q hash "$BASE/ops/agent.json"; then
  head -c 24 /dev/urandom | base64 | tr -d '/+=' | cut -c1-28 > "$BASE/ops/SETUP-KEY"
fi
chmod 600 "$BASE"/ops/*

cat > /etc/systemd/system/agm-ops.service <<EOF
[Unit]
Description=U.COM Server-Verwaltung
After=network.target
[Service]
ExecStart=/usr/bin/node $BASE/ops/agent.js
Environment=OPS_DIR=$BASE/ops
Restart=always
[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/agm-web.service <<EOF
[Unit]
Description=AGM Website
After=network.target
[Service]
User=agm
WorkingDirectory=$BASE/web/current
ExecStart=/usr/bin/node server.js
Environment=NODE_ENV=production PORT=8090 DATA_DIR=$BASE/web/data COOKIE_SECURE=1 SITE_URL=https://$HOST
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$BASE/web/data
PrivateTmp=true
[Install]
WantedBy=multi-user.target
EOF

say "Caddy-Konfiguration"
cat > /etc/caddy/Caddyfile <<EOF
$HOST {
  encode zstd gzip
  header X-Robots-Tag "noindex, nofollow"
  handle /_server* {
    reverse_proxy 127.0.0.1:8095
  }
  handle {
    reverse_proxy 127.0.0.1:8090
  }
}
EOF
caddy validate --config /etc/caddy/Caddyfile >/dev/null

say "Firewall"
ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw allow 443/udp >/dev/null
ufw --force enable

say "Automatische Sicherheitsupdates"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<EOF
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF

say "Nächtliche Sicherung (03:30, 14 Tage)"
cat > "$BASE/ops/backup.sh" <<'EOF'
#!/usr/bin/env bash
set -e
B=/srv/agm/backups; F="$B/web-data-$(date +%F).tar.gz"
tar -czf "$F" -C /srv/agm/web data
find "$B" -name 'web-data-*.tar.gz' -mtime +14 -delete
printf '{"time":"%s","file":"%s","size":"%s"}\n' "$(date -Is)" "$F" "$(du -h "$F" | cut -f1)" > /srv/agm/ops/backup-last.json
EOF
chmod 700 "$BASE/ops/backup.sh"
echo "30 3 * * * root $BASE/ops/backup.sh" > /etc/cron.d/agm-backup

systemctl daemon-reload
systemctl enable --now agm-ops >/dev/null
systemctl enable agm-web >/dev/null
systemctl restart caddy
sleep 2

say "FERTIG"
echo "Verwaltung:  https://$HOST/_server/"
if [ -f "$BASE/ops/SETUP-KEY" ]; then
  echo
  echo "  EINRICHTUNGSSCHLÜSSEL:  $(cat $BASE/ops/SETUP-KEY)"
  echo
  echo "  (nur einmal gültig – auf der Verwaltungsseite eingeben und eigenes Passwort setzen)"
fi
systemctl is-active agm-ops caddy
