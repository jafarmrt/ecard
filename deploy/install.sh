#!/usr/bin/env bash
# ==============================================================================
# Install and manage the Roya digital business card app on Ubuntu (no Docker)
#
# First install (on a server, or Ubuntu in WSL / a virtual machine):
#   git clone https://github.com/jafarmrt/ecard.git
#   sudo bash ecard/deploy/install.sh
#
# After install, the "roya-card" command is available:
#   sudo roya-card update      Get the latest version, back up, build and restart
#   sudo roya-card status      Service status and app health
#   sudo roya-card logs        Follow the live log
#   sudo roya-card restart     Restart the app
#   sudo roya-card backup      Back up the database and photos now
#   sudo roya-card password    Set a new admin panel password
#   sudo roya-card import DIR  Move data and photos from an older install (e.g. /var/www/roya-card)
#   sudo roya-card domain card.royaco.com [EMAIL]
#                              Install Nginx, get a free HTTPS certificate and set the public site address
#                              (first point the domain's DNS here and forward ports 80 and 443 on the router)
#
# Optional install settings (as environment variables, e.g. sudo env PORT=8080 bash install.sh):
#   PORT           App port                                  (default 3000)
#   BRANCH         Git branch                                (default main)
#   NODE_MIRROR    Node.js download mirror                   (default https://nodejs.org/dist)
#   NPM_REGISTRY   npm mirror, if registry.npmjs.org is not reachable
# ==============================================================================
set -euo pipefail
umask 027   # backups and settings readable only by root and the app user

APP_NAME="roya-card"
APP_USER="roya"
APP_DIR="/opt/roya-card"
STATE_DIR="/var/lib/roya-card"
DATA_DIR="$STATE_DIR/data"
UPLOADS_DIR="$STATE_DIR/uploads"
BACKUP_ROOT="/var/backups/roya-card"
ENV_FILE="/etc/roya-card.env"
CONF_FILE="/etc/roya-card.conf"
SERVICE_FILE="/etc/systemd/system/roya-card.service"
CLI_PATH="/usr/local/bin/roya-card"
REPO_URL_DEFAULT="https://github.com/jafarmrt/ecard.git"
NODE_MIN="22.13.0"

# Settings chosen at install time (also used by update)
# shellcheck disable=SC1090
[ -f "$CONF_FILE" ] && . "$CONF_FILE"
PORT="${PORT:-3000}"
BRANCH="${BRANCH:-main}"
REPO_URL="${REPO_URL:-$REPO_URL_DEFAULT}"
NODE_MIRROR="${NODE_MIRROR:-https://nodejs.org/dist}"
NPM_REGISTRY="${NPM_REGISTRY:-}"

green() { printf '\033[32m%s\033[0m\n' "$*"; }
yellow() { printf '\033[33m%s\033[0m\n' "$*"; }
red() { printf '\033[31m%s\033[0m\n' "$*" >&2; }
step() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
die() { red "Error: $*"; exit 1; }

need_root() { [ "$(id -u)" = "0" ] || die "Run this command with sudo."; }

as_app() { runuser -u "$APP_USER" -- env HOME="/home/$APP_USER" PATH="$PATH" "$@"; }

version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }

npm_flags() { [ -n "$NPM_REGISTRY" ] && echo "--registry=$NPM_REGISTRY" || true; }

# ------------------------------------------------------------------------------
ensure_packages() {
  local missing=()
  for p in git curl ca-certificates xz-utils; do
    dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p")
  done
  if [ ${#missing[@]} -gt 0 ]; then
    step "Installing prerequisites: ${missing[*]}"
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}"
  fi
}

ensure_node() {
  local current=""
  command -v node >/dev/null 2>&1 && current="$(node -v | sed 's/^v//')"
  if [ -n "$current" ] && version_ge "$current" "$NODE_MIN"; then
    green "Node.js $current is installed."
    return
  fi
  step "Installing Node.js 22 from $NODE_MIRROR"
  local arch
  case "$(uname -m)" in
    x86_64) arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) die "Architecture $(uname -m) is not supported." ;;
  esac
  local tmp sums file
  tmp="$(mktemp -d)"
  sums="$(curl -fsSL "$NODE_MIRROR/latest-v22.x/SHASUMS256.txt")" || die "Cannot reach $NODE_MIRROR. Set NODE_MIRROR to another mirror."
  file="$(echo "$sums" | awk '{print $2}' | grep -E "^node-v22\.[0-9]+\.[0-9]+-linux-$arch\.tar\.xz$" | head -n1)"
  [ -n "$file" ] || die "No Node.js download found for linux-$arch."
  curl -fSL --progress-bar "$NODE_MIRROR/latest-v22.x/$file" -o "$tmp/$file"
  (cd "$tmp" && echo "$sums" | grep " $file\$" | sha256sum -c - >/dev/null) || die "The Node.js download failed its checksum."
  rm -rf /opt/nodejs && mkdir -p /opt/nodejs
  tar -xJf "$tmp/$file" -C /opt/nodejs --strip-components=1 --no-same-permissions
  chmod -R a+rX /opt/nodejs   # the app user must be able to run node and npm
  for bin in node npm npx; do ln -sf "/opt/nodejs/bin/$bin" "/usr/local/bin/$bin"; done
  rm -rf "$tmp"
  hash -r
  green "Node.js $(node -v) installed."
}

ensure_user_and_dirs() {
  id "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --home-dir "/home/$APP_USER" --shell /usr/sbin/nologin "$APP_USER"
  mkdir -p "$APP_DIR" "$DATA_DIR" "$UPLOADS_DIR" "$BACKUP_ROOT"
  chown -R "$APP_USER:$APP_USER" "$APP_DIR" "$STATE_DIR"
  chmod 750 "$STATE_DIR" "$DATA_DIR" "$UPLOADS_DIR"
}

write_conf() {
  cat > "$CONF_FILE" <<EOF
# Roya card install settings (written by install.sh)
PORT="$PORT"
BRANCH="$BRANCH"
REPO_URL="$REPO_URL"
NODE_MIRROR="$NODE_MIRROR"
NPM_REGISTRY="$NPM_REGISTRY"
EOF
}

write_env_if_missing() {
  if [ -f "$ENV_FILE" ]; then
    # The port may have changed
    if grep -q '^PORT=' "$ENV_FILE"; then sed -i "s/^PORT=.*/PORT=$PORT/" "$ENV_FILE"; else echo "PORT=$PORT" >> "$ENV_FILE"; fi
    return
  fi
  step "Creating settings file $ENV_FILE"
  ADMIN_PASSWORD_GENERATED="$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 14)"
  local secret
  secret="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  cat > "$ENV_FILE" <<EOF
# Roya card settings. After a change:  sudo roya-card restart
NODE_ENV=production
PORT=$PORT
DATA_DIR=$DATA_DIR
UPLOADS_DIR=$UPLOADS_DIR

# First admin panel password (change it later in the panel or with "sudo roya-card password")
ADMIN_PASSWORD=$ADMIN_PASSWORD_GENERATED
SESSION_SECRET=$secret

# Public site address for vCard and link-preview links. Leave empty for testing.
# PUBLIC_ORIGIN=https://card.royaco.com
EOF
  chown root:"$APP_USER" "$ENV_FILE"
  chmod 640 "$ENV_FILE"
}

write_service() {
  cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=Roya digital business card
After=network.target

[Service]
Type=simple
User=$APP_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$(command -v node) dist/server.cjs
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable "$APP_NAME" >/dev/null 2>&1
}

install_cli() {
  install -m 755 "$APP_DIR/deploy/install.sh" "$CLI_PATH"
}

fetch_code() {
  # Code comes from the git repository. When run from inside a clone and the install folder is empty, that clone is copied
  # (for a server that cannot reach GitHub).
  if [ ! -d "$APP_DIR/.git" ]; then
    local src_dir
    src_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
    if [ -d "$src_dir/.git" ] && [ "$src_dir" != "$APP_DIR" ]; then
      step "Copying code from $src_dir"
      rm -rf "$APP_DIR" && mkdir -p "$APP_DIR"
      git -c safe.directory='*' clone -q --branch "$BRANCH" "$src_dir" "$APP_DIR"
      local origin_url
      origin_url="$(git -c safe.directory='*' -C "$src_dir" remote get-url origin 2>/dev/null || echo "$REPO_URL")"
      git -C "$APP_DIR" remote set-url origin "$origin_url"
    else
      step "Downloading code from $REPO_URL"
      rm -rf "$APP_DIR"
      git clone -q --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
    fi
    chown -R "$APP_USER:$APP_USER" "$APP_DIR"
  fi
}

build_app() {
  step "Installing dependencies and building (a few minutes)"
  # shellcheck disable=SC2046
  as_app bash -c "cd '$APP_DIR' && npm ci --no-audit --no-fund $(npm_flags) && npm run build && npm prune --omit=dev --no-audit --no-fund $(npm_flags)"
}

health_check() {
  local i
  for i in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

snapshot_db() {
  # Consistent copy of the SQLite database (even while the app runs) + photos
  local stamp dest
  stamp="$(date +%Y%m%d_%H%M%S)"
  dest="$BACKUP_ROOT/$stamp"
  mkdir -p "$dest"
  if [ -f "$DATA_DIR/roya.db" ]; then
    node --no-warnings -e "new (require('node:sqlite').DatabaseSync)(process.argv[1]).exec(\"VACUUM INTO '\" + process.argv[2].replace(/'/g, \"''\") + \"'\")" \
      "$DATA_DIR/roya.db" "$dest/roya.db"
  fi
  [ -f "$DATA_DIR/database.json" ] && cp -a "$DATA_DIR/database.json" "$dest/"
  tar -czf "$dest/uploads.tar.gz" -C "$UPLOADS_DIR" . 2>/dev/null || true
  ls -1dt "$BACKUP_ROOT"/*/ 2>/dev/null | tail -n +31 | xargs -r rm -rf   # keep the last 30 only
  echo "$dest"
}

lan_ip() { hostname -I 2>/dev/null | awk '{print $1}'; }

# ------------------------------------------------------------------------------
cmd_install() {
  need_root
  grep -qi ubuntu /etc/os-release 2>/dev/null || yellow "Warning: this script is written for Ubuntu."
  command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] || die "systemd is not running. In WSL, turn systemd on (see deploy/LOCAL_TEST.md)."
  ensure_packages
  ensure_node
  ensure_user_and_dirs
  fetch_code
  write_conf
  write_env_if_missing
  build_app
  write_service
  install_cli
  step "Starting the service"
  systemctl restart "$APP_NAME"
  if health_check; then
    green ""
    green "Install complete."
    green "  Site:            http://$(lan_ip):$PORT"
    green "  Admin panel:     http://$(lan_ip):$PORT/admin"
    if [ -n "${ADMIN_PASSWORD_GENERATED:-}" ]; then
      green "  Panel password:  $ADMIN_PASSWORD_GENERATED"
      yellow "  Write this password down. It is also saved in $ENV_FILE."
    fi
    green "  To update later:  sudo roya-card update"
  else
    die "The app did not start. See the log:  journalctl -u $APP_NAME -n 50"
  fi
}

cmd_update() {
  need_root
  [ -d "$APP_DIR/.git" ] || die "The app is not installed. Run install.sh first."
  local force="${1:-}"
  step "Checking for a new version ($BRANCH)"
  as_app git -C "$APP_DIR" fetch -q origin "$BRANCH"
  local old new
  old="$(as_app git -C "$APP_DIR" rev-parse HEAD)"
  new="$(as_app git -C "$APP_DIR" rev-parse "origin/$BRANCH")"
  if [ "$old" = "$new" ] && [ "$force" != "--force" ]; then
    green "Already up to date ($(as_app git -C "$APP_DIR" log -1 --format='%h %s'))."
    return
  fi
  as_app git -C "$APP_DIR" log --oneline "$old..$new" | head -n 20 || true
  step "Backing up before the update"
  local backup
  backup="$(snapshot_db)"
  green "Backup: $backup"
  as_app git -C "$APP_DIR" reset -q --hard "$new"
  ensure_node
  if ! build_app; then
    red "Building the new version failed; going back to the previous version."
    as_app git -C "$APP_DIR" reset -q --hard "$old"
    build_app
    systemctl restart "$APP_NAME"
    die "Update not applied. The app is still running the previous version."
  fi
  install_cli
  write_service
  systemctl restart "$APP_NAME"
  if health_check; then
    green "Update complete: $(as_app git -C "$APP_DIR" log -1 --format='%h %s')"
  else
    red "The new version did not start; going back to the previous version and the backed-up database."
    systemctl stop "$APP_NAME"
    as_app git -C "$APP_DIR" reset -q --hard "$old"
    build_app
    if [ -f "$backup/roya.db" ]; then
      rm -f "$DATA_DIR/roya.db-wal" "$DATA_DIR/roya.db-shm"
      install -o "$APP_USER" -g "$APP_USER" -m 640 "$backup/roya.db" "$DATA_DIR/roya.db"
    fi
    systemctl start "$APP_NAME"
    health_check && yellow "The app is back on the previous version." || red "The app did not start. Log: journalctl -u $APP_NAME -n 50"
    exit 1
  fi
}

cmd_status() {
  systemctl --no-pager status "$APP_NAME" | head -n 5 || true
  [ -d "$APP_DIR/.git" ] && echo "Version: $(git -c safe.directory='*' -C "$APP_DIR" log -1 --format='%h %s (%cr)')"
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    green "Health: OK   Site: http://$(lan_ip):$PORT"
  else
    red "Health: not responding"
  fi
}

cmd_password() {
  need_root
  local pw="${1:-}"
  if [ -z "$pw" ]; then
    read -r -s -p "New password (at least 10 characters): " pw; echo
  fi
  as_app bash -c "cd '$APP_DIR' && set -a && . '$ENV_FILE' && set +a && node dist/admin-password.cjs \"\$0\"" "$pw"
}

cmd_import() {
  # Move data from an older install (the folder that holds its data/ and public/uploads/)
  need_root
  local src="${1:-}"
  [ -n "$src" ] && [ -d "$src" ] || die "Give the path of the older install, e.g.:  sudo roya-card import /var/www/roya-card"
  local db_src=""
  if [ -f "$src/data/roya.db" ]; then db_src="$src/data/roya.db"
  elif [ -f "$src/data/database.json" ]; then db_src="$src/data/database.json"
  elif [ -f "$src/roya.db" ]; then db_src="$src/roya.db"
  elif [ -f "$src/database.json" ]; then db_src="$src/database.json"
  else die "No roya.db or database.json found in $src."; fi
  step "Backing up the current data"
  green "Backup: $(snapshot_db)"
  systemctl stop "$APP_NAME"
  rm -f "$DATA_DIR"/roya.db "$DATA_DIR"/roya.db-wal "$DATA_DIR"/roya.db-shm "$DATA_DIR"/database.json
  if [[ "$db_src" == *.db ]]; then
    node --no-warnings -e "new (require('node:sqlite').DatabaseSync)(process.argv[1]).exec(\"VACUUM INTO '\" + process.argv[2].replace(/'/g, \"''\") + \"'\")" "$db_src" "$DATA_DIR/roya.db"
  else
    cp "$db_src" "$DATA_DIR/database.json"   # moved into SQLite automatically on first start
  fi
  local up_src=""
  for d in "$src/public/uploads" "$src/uploads"; do [ -d "$d" ] && up_src="$d" && break; done
  [ -n "$up_src" ] && cp -a "$up_src/." "$UPLOADS_DIR/"
  chown -R "$APP_USER:$APP_USER" "$DATA_DIR" "$UPLOADS_DIR"
  systemctl start "$APP_NAME"
  health_check && green "Data imported from $db_src${up_src:+ (photos from $up_src)}." || die "The app did not start. Log: journalctl -u $APP_NAME -n 50"
}

cmd_domain() {
  # Nginx in front of the app + Let's Encrypt certificate + PUBLIC_ORIGIN, so customers can reach it from the internet
  need_root
  local domain="${1:-}" email="${2:-}"
  [ -n "$domain" ] || die "Give the domain name, e.g.:  sudo roya-card domain card.royaco.com"
  [[ "$domain" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || die "Not a valid domain: $domain"
  [ -f "$APP_DIR/deploy/nginx.conf" ] || die "The app is not installed. Run install.sh first."

  step "Installing Nginx and Certbot"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx certbot python3-certbot-nginx >/dev/null

  step "Configuring Nginx for $domain"
  local conf="/etc/nginx/sites-available/$APP_NAME.conf"
  sed -e "s/__DOMAIN__/$domain/g" -e "s/__PORT__/$PORT/g" "$APP_DIR/deploy/nginx.conf" > "$conf"
  ln -sf "$conf" "/etc/nginx/sites-enabled/$APP_NAME.conf"
  rm -f /etc/nginx/sites-enabled/default
  nginx -t >/dev/null 2>&1 || { nginx -t; die "The Nginx configuration has an error."; }
  systemctl reload nginx

  step "Getting an HTTPS certificate from Let's Encrypt"
  local mail_args=(--register-unsafely-without-email)
  [ -n "$email" ] && mail_args=(-m "$email")
  if ! certbot --nginx -d "$domain" --redirect --agree-tos --non-interactive "${mail_args[@]}"; then
    red "No certificate was issued. This usually means the domain does not reach this server from the internet yet."
    red "Check that the domain's DNS record points to the public IP, and that ports 80 and 443 on the router are forwarded to this server ($(lan_ip))."
    die "After fixing it, run this command again."
  fi

  step "Setting the public site address"
  if grep -qE '^#? *PUBLIC_ORIGIN=' "$ENV_FILE"; then
    sed -i -E "s|^#? *PUBLIC_ORIGIN=.*|PUBLIC_ORIGIN=https://$domain|" "$ENV_FILE"
  else
    echo "PUBLIC_ORIGIN=https://$domain" >> "$ENV_FILE"
  fi
  systemctl restart "$APP_NAME"
  if health_check && curl -fsS "https://$domain/api/health" >/dev/null 2>&1; then
    green "The site is ready at https://$domain  Admin panel: https://$domain/admin"
  else
    yellow "Setup is done, but this server could not open https://$domain itself."
    yellow "If it opens on mobile data but not from inside the office network, that is the router (hairpin NAT), not the app."
  fi
  green "The certificate renews automatically every 90 days."
}

usage() {
  awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "$0" | grep -v '^====' 
}

case "${1:-install}" in
  install) cmd_install ;;
  update) cmd_update "${2:-}" ;;
  status) cmd_status ;;
  logs) journalctl -u "$APP_NAME" -f -n 100 ;;
  restart) need_root; systemctl restart "$APP_NAME"; health_check && green "OK" || die "The app did not start." ;;
  backup) need_root; green "Backup: $(snapshot_db)" ;;
  password) cmd_password "${2:-}" ;;
  import) cmd_import "${2:-}" ;;
  domain) cmd_domain "${2:-}" "${3:-}" ;;
  -h|--help|help) usage ;;
  *) usage; exit 1 ;;
esac
