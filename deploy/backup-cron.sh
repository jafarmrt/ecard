#!/bin/bash
# ==============================================================================
# Daily backup of the Roya card app: SQLite database + photos and files
#
# The app itself writes a daily database copy to data/backups. This script packs
# that copy with the photos into one archive and, if BACKUP_REMOTE is set, also
# sends it off the server (rclone or rsync).
#
# Example crontab (every night at 3:00):
#   0 3 * * * /var/www/roya-card/deploy/backup-cron.sh >> /var/log/roya-backup.log 2>&1
#
# Variables (optional):
#   APP_DIR        App folder                     (default /var/www/roya-card)
#   BACKUP_DIR     Where archives are kept        (default /var/backups/roya-card)
#   BACKUP_REMOTE  Off-server destination, e.g.
#                  rclone:   arvan:roya-backups
#                  rsync:    backup@10.0.0.5:/backups/roya
#   KEEP_DAYS      Days to keep                   (default 30)
# ==============================================================================
set -euo pipefail

APP_DIR="${APP_DIR:-/var/www/roya-card}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/roya-card}"
KEEP_DAYS="${KEEP_DAYS:-30}"
DATA_DIR="${DATA_DIR:-$APP_DIR/data}"
UPLOADS_DIR="${UPLOADS_DIR:-$APP_DIR/public/uploads}"
TIMESTAMP=$(date +"%Y%m%d_%H%M%S")
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$BACKUP_DIR"
echo "[$(date)] Starting backup..."

# Consistent database copy: with sqlite3 installed, take a safe copy now;
# otherwise use the latest copy the app wrote to data/backups.
if command -v sqlite3 >/dev/null 2>&1 && [ -f "$DATA_DIR/roya.db" ]; then
  sqlite3 "$DATA_DIR/roya.db" ".backup '$WORK/roya.db'"
else
  LATEST=$(ls -1t "$DATA_DIR"/backups/roya-*.db 2>/dev/null | head -n1 || true)
  if [ -z "$LATEST" ]; then
    echo "[$(date)] Error: no database copy found (sqlite3 is not installed and data/backups is empty)." >&2
    exit 1
  fi
  cp "$LATEST" "$WORK/roya.db"
fi

mkdir -p "$WORK/uploads"
[ -d "$UPLOADS_DIR" ] && cp -a "$UPLOADS_DIR/." "$WORK/uploads/"

ARCHIVE="$BACKUP_DIR/roya_backup_${TIMESTAMP}.tar.gz"
tar -czf "$ARCHIVE" -C "$WORK" roya.db uploads
echo "[$(date)] Backup file: $ARCHIVE ($(du -h "$ARCHIVE" | cut -f1))"

# Send off the server
if [ -n "${BACKUP_REMOTE:-}" ]; then
  if command -v rclone >/dev/null 2>&1 && [[ "$BACKUP_REMOTE" != *@* ]]; then
    rclone copy "$ARCHIVE" "$BACKUP_REMOTE"
  else
    rsync -az "$ARCHIVE" "$BACKUP_REMOTE/"
  fi
  echo "[$(date)] Sent to $BACKUP_REMOTE."
else
  echo "[$(date)] Warning: BACKUP_REMOTE is not set; the backup exists on this server only."
fi

find "$BACKUP_DIR" -type f -name "roya_backup_*.tar.gz" -mtime +"$KEEP_DAYS" -delete
echo "[$(date)] Done. Backups older than $KEEP_DAYS days were removed."
