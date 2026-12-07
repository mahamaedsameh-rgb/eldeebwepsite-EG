#!/usr/bin/env bash
# Deep Web Site EG - one-shot VPS setup (Ubuntu 22.04 / 24.04). Run as root from the project folder:
#   DOMAIN=example.com EMAIL=you@mail.com bash deploy/setup-vps.sh
# Optional: ADMIN_PASSWORD=... (otherwise a random one is generated and printed at the end).
# Safe to re-run to deploy updates: it keeps your env file and database.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run as root (sudo)"; exit 1; }
DOMAIN="${DOMAIN:-}"; EMAIL="${EMAIL:-}"
APP=/var/www/deep-web-site-eg; DATA=/var/lib/deep-web; ENVF=/etc/deep-web.env
SRC="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$SRC/server.js" ] || { echo "server.js not found in $SRC"; exit 1; }

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y nginx sqlite3 ufw curl rsync openssl certbot python3-certbot-nginx
node_ok() { command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)'; }
if ! node_ok; then curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; apt-get install -y nodejs; fi
node_ok || { echo "Node 22.13+ is required"; exit 1; }

mkdir -p "$APP" "$DATA"
rsync -a --delete --exclude 'data.db*' --exclude node_modules --exclude .git "$SRC/" "$APP/"
chown -R www-data:www-data "$DATA"

NEWPASS=""
if [ ! -f "$ENVF" ]; then
  NEWPASS="${ADMIN_PASSWORD:-$(openssl rand -base64 18 | tr -d '/+=')}"
  cat > "$ENVF" <<EOF
NODE_ENV=production
PORT=3000
ADMIN_PASSWORD=$NEWPASS
SECRET=$(openssl rand -hex 32)
DATA_DIR=$DATA
TRUST_PROXY=1
EOF
  chmod 600 "$ENVF"
fi

cat > /etc/systemd/system/deep-web.service <<EOF
[Unit]
Description=Deep Web Site EG
After=network.target

[Service]
WorkingDirectory=$APP
EnvironmentFile=$ENVF
ExecStart=$(command -v node) server.js
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/nginx/sites-available/deep-web <<EOF
server {
  listen 80;
  server_name ${DOMAIN:-_};
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Forwarded-Proto \$scheme;
  }
}
EOF
ln -sf /etc/nginx/sites-available/deep-web /etc/nginx/sites-enabled/deep-web
rm -f /etc/nginx/sites-enabled/default
nginx -t

cat > /etc/cron.d/deep-web-backup <<'EOF'
0 3 * * * root mkdir -p /var/backups/deep-web && sqlite3 /var/lib/deep-web/data.db ".backup /var/backups/deep-web/data-$(date +\%F).db" && find /var/backups/deep-web -name 'data-*.db' -mtime +14 -delete
EOF

ufw allow OpenSSH >/dev/null; ufw allow 'Nginx Full' >/dev/null; ufw --force enable >/dev/null

systemctl daemon-reload
systemctl enable deep-web >/dev/null 2>&1
systemctl restart deep-web
systemctl reload nginx || systemctl restart nginx
sleep 2
curl -fs -o /dev/null http://127.0.0.1:3000/ && echo "App is running." || { echo "App failed, see: journalctl -u deep-web -n 50"; exit 1; }

if [ -n "$DOMAIN" ]; then
  if [ -n "$EMAIL" ]; then M="-m $EMAIL"; else M="--register-unsafely-without-email"; fi
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos $M --redirect \
    || echo "HTTPS failed: make sure the DNS A record of $DOMAIN points to this server, then re-run this script."
else
  echo "No DOMAIN given: the site is on http only. Admin login needs HTTPS (NODE_ENV=production), so set DOMAIN and re-run."
fi

echo
echo "Done. Site: ${DOMAIN:+https://$DOMAIN}${DOMAIN:-http://SERVER_IP}   Admin: /admin"
[ -n "$NEWPASS" ] && echo "Admin password (save it now): $NEWPASS" || echo "Admin password unchanged (see $ENVF)."
