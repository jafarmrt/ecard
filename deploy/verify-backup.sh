#!/bin/bash
# ==============================================================================
# Restore test: opens the latest backup file and, without touching the live server,
# checks that the database is intact and how many cards it holds. Run it monthly.
#
#   npm run verify-backup                         # latest file in /var/backups/roya-card
#   npm run verify-backup -- /path/to/file.tar.gz
# ==============================================================================
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/var/backups/roya-card}"
FILE="${1:-$(ls -1t "$BACKUP_DIR"/roya_backup_*.tar.gz 2>/dev/null | head -n1 || true)}"
if [ -z "$FILE" ] || [ ! -f "$FILE" ]; then
  echo "No backup file found." >&2
  exit 1
fi

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
tar -xzf "$FILE" -C "$WORK"

node --no-warnings -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const ok = db.prepare("PRAGMA integrity_check").get();
if (Object.values(ok)[0] !== "ok") { console.error("The database is damaged:", ok); process.exit(1); }
const count = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
console.log(`OK. Cards: ${count("profiles")}, branches: ${count("branches")}, requests: ${count("leads")}, analytics events: ${count("events")}`);
' "$WORK/roya.db"

IMAGES=$(find "$WORK/uploads" -type f 2>/dev/null | wc -l)
echo "Photos and files: $IMAGES"
echo "Checked file: $FILE"
