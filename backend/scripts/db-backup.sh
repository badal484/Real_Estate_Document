#!/usr/bin/env bash
# Take a compressed, timestamped backup of a PostgreSQL database.
#
# Usage:
#   backend/scripts/db-backup.sh <database-url> [output-folder]
#
#   <database-url>   postgres:// or postgresql:// address of the database to back up.
#                    Never hard-code it; paste it from the Render dashboard
#                    ("External Database URL") or read it from your password manager.
#   [output-folder]  Where to save the backup. Default: ~/eigen-backups
#                    Must be outside this git repository: backups contain personal data.
#
# Optional environment:
#   PG_BIN   Folder holding pg_dump / pg_restore / psql of the right version,
#            e.g. /opt/homebrew/opt/postgresql@17/bin
#
# Output: <folder>/eigen_<database>_<UTC time>.dump (pg_dump custom format, compressed),
#         plus a .sha256 checksum file next to it. Both are readable only by you.
#
# The backup is read-only for the database: pg_dump never changes data.

set -euo pipefail

say()  { printf '%s\n' "$*"; }
fail() { printf '\n[db-backup] REFUSED: %s\n\n' "$*" >&2; exit 2; }

# Hide the password in anything we print.
mask() { printf '%s' "$1" | sed -E 's#(://[^:/@]*):[^@]*@#\1:***@#'; }

DB_URL="${1:-}"
OUT_DIR="${2:-$HOME/eigen-backups}"

if [ -z "$DB_URL" ]; then
  fail "no database URL given.
  Usage: backend/scripts/db-backup.sh <database-url> [output-folder]
  The URL is never stored in this script; pass it each time."
fi
case "$DB_URL" in
  postgres://*|postgresql://*) ;;
  *) fail "the database URL must start with postgres:// or postgresql:// (got: $(mask "$DB_URL" | cut -c1-30)...)" ;;
esac

BIN_PREFIX=""
if [ -n "${PG_BIN:-}" ]; then BIN_PREFIX="${PG_BIN%/}/"; fi
PG_DUMP="${BIN_PREFIX}pg_dump"
PG_RESTORE="${BIN_PREFIX}pg_restore"
PSQL="${BIN_PREFIX}psql"
for tool in "$PG_DUMP" "$PG_RESTORE" "$PSQL"; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool not found. Install PostgreSQL client tools (brew install postgresql@16) or set PG_BIN."
done

# Refuse to write backups inside the git repository (they must never be committed).
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
inside_repo() {
  [ -n "$REPO_ROOT" ] || return 1
  case "$1/" in "$REPO_ROOT"/*) return 0 ;; esac
  return 1
}
case "$OUT_DIR" in /*) ;; *) OUT_DIR="$PWD/$OUT_DIR" ;; esac
# Check before creating anything, then again on the real path (symlinks, "..").
inside_repo "$OUT_DIR" && fail "output folder $OUT_DIR is inside the git repository. Choose a folder outside it (default: ~/eigen-backups)."
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd -P)"
inside_repo "$OUT_DIR" && fail "output folder $OUT_DIR is inside the git repository. Choose a folder outside it (default: ~/eigen-backups)."
chmod 700 "$OUT_DIR"

say "[db-backup] Database: $(mask "$DB_URL")"

# Check the connection and that pg_dump is at least as new as the server.
SERVER_NUM="$("$PSQL" "$DB_URL" -X -A -t -v ON_ERROR_STOP=1 -c 'show server_version_num' 2>/dev/null)" \
  || fail "could not connect to the database. Check the URL, your internet connection, and (on Render) that your IP is allowed."
SERVER_MAJOR=$(( SERVER_NUM / 10000 ))
DUMP_MAJOR="$("$PG_DUMP" --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')"
if [ "$DUMP_MAJOR" -lt "$SERVER_MAJOR" ]; then
  fail "pg_dump is version $DUMP_MAJOR but the server is version $SERVER_MAJOR.
  Install a matching version (brew install postgresql@$SERVER_MAJOR) and run again with
  PG_BIN=/opt/homebrew/opt/postgresql@$SERVER_MAJOR/bin"
fi

DB_NAME="$("$PSQL" "$DB_URL" -X -A -t -c 'select current_database()')"
SAFE_NAME="$(printf '%s' "$DB_NAME" | tr -c 'A-Za-z0-9_-' '_')"
STAMP="$(date -u +%Y-%m-%dT%H%M%SZ)"
FILE="$OUT_DIR/eigen_${SAFE_NAME}_${STAMP}.dump"
PARTIAL="$FILE.partial"

umask 077
trap 'rm -f "$PARTIAL"' EXIT

say "[db-backup] Server version $SERVER_MAJOR, pg_dump version $DUMP_MAJOR. Writing backup..."
# Custom format (-Fc) is compressed and lets pg_restore restore any part of it.
"$PG_DUMP" --format=custom --compress=6 --no-password --file="$PARTIAL" "$DB_URL" \
  || fail "pg_dump failed (see the message above). No backup was written."

# Make sure the file is a readable backup before calling it done.
TABLES="$("$PG_RESTORE" --list "$PARTIAL" | grep -c ' TABLE DATA ' || true)"
mv "$PARTIAL" "$FILE"
trap - EXIT

if command -v shasum >/dev/null 2>&1; then
  (cd "$OUT_DIR" && shasum -a 256 "$(basename "$FILE")" > "$(basename "$FILE").sha256")
else
  (cd "$OUT_DIR" && sha256sum "$(basename "$FILE")" > "$(basename "$FILE").sha256")
fi
chmod 600 "$FILE" "$FILE.sha256"

SIZE="$(du -h "$FILE" | cut -f1 | tr -d ' ')"
say "[db-backup] DONE: $FILE ($SIZE, $TABLES tables)"
say "[db-backup] Checksum: $FILE.sha256"
say "[db-backup] Next: prove it restores with backend/scripts/db-restore-check.sh \"$FILE\""
