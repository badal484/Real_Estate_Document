#!/usr/bin/env bash
# Prove that a backup can be restored: restore it into a scratch database and
# check that nothing is missing. Prints PASS or FAIL.
#
# Usage:
#   backend/scripts/db-restore-check.sh <backup-file.dump> [--keep] [--scratch-url <url>]
#
#   <backup-file.dump>  A file made by db-backup.sh, or the folder you get after unpacking
#                       a Render export (.dir.tar.gz), or any pg_dump custom/directory backup.
#   --keep              Keep the scratch database afterwards for inspection
#                       (default: delete it, since it holds personal data).
#   --scratch-url <url> Where to restore. Default: postgresql://localhost:5432/eigen_restore_check
#                       The database name MUST end in _restore_check; it is deleted and
#                       re-created, so this can never overwrite a real database.
#
# Optional environment:
#   PG_BIN   Folder holding pg_restore / psql of the right version.
#
# What is checked (all must hold for PASS):
#   1. pg_restore completes with no errors.
#   2. The restored database has exactly the same tables as the backup.
#   3. Every table has exactly the same number of rows as in the backup file.
#   4. The migration history (_prisma_migrations) is identical to the backup's.
# The expected numbers are read from the backup file itself, not from a live database.

set -euo pipefail

say()    { printf '%s\n' "$*"; }
refuse() { printf '\n[restore-check] REFUSED: %s\n\n' "$*" >&2; exit 2; }
mask()   { printf '%s' "$1" | sed -E 's#(://[^:/@]*):[^@]*@#\1:***@#'; }

DUMP=""
KEEP=0
SCRATCH_URL="postgresql://localhost:5432/eigen_restore_check"
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1; shift ;;
    --scratch-url) [ $# -ge 2 ] || refuse "--scratch-url needs a value"; SCRATCH_URL="$2"; shift 2 ;;
    -*) refuse "unknown option $1" ;;
    *) [ -z "$DUMP" ] || refuse "only one backup file at a time"; DUMP="$1"; shift ;;
  esac
done

[ -n "$DUMP" ] || refuse "no backup file given.
  Usage: backend/scripts/db-restore-check.sh <backup-file.dump> [--keep] [--scratch-url <url>]"
[ -f "$DUMP" ] || [ -d "$DUMP" ] || refuse "backup file not found: $DUMP"

case "$SCRATCH_URL" in
  postgres://*|postgresql://*) ;;
  *) refuse "--scratch-url must start with postgres:// or postgresql://" ;;
esac
# Database name = path part of the URL, without query string.
SCRATCH_DB="$(printf '%s' "$SCRATCH_URL" | sed -E 's#^[a-z]+://[^/]*/##; s#\?.*$##')"
case "$SCRATCH_DB" in
  *_restore_check) ;;
  *) refuse "scratch database name must end in _restore_check (got \"$SCRATCH_DB\"). It is deleted and re-created, so real databases are never allowed." ;;
esac
case "$SCRATCH_DB" in
  *[!A-Za-z0-9_]*) refuse "scratch database name may contain only letters, digits and _ (got \"$SCRATCH_DB\")" ;;
esac
# Connect to the server's "postgres" database to drop/create the scratch one.
ADMIN_URL="$(printf '%s' "$SCRATCH_URL" | sed -E "s#^([a-z]+://[^/]*/)$SCRATCH_DB#\1postgres#")"

BIN_PREFIX=""
if [ -n "${PG_BIN:-}" ]; then BIN_PREFIX="${PG_BIN%/}/"; fi
PG_RESTORE="${BIN_PREFIX}pg_restore"
PSQL="${BIN_PREFIX}psql"
for tool in "$PG_RESTORE" "$PSQL"; do
  command -v "$tool" >/dev/null 2>&1 || refuse "$tool not found. Install PostgreSQL client tools or set PG_BIN."
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/restore-check.XXXXXX")"
chmod 700 "$WORK"

drop_scratch() {
  "$PSQL" "$ADMIN_URL" -X -q -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS \"$SCRATCH_DB\" WITH (FORCE)" >/dev/null 2>&1 || true
}
cleanup() {
  rm -rf "$WORK"
  if [ "$KEEP" -eq 0 ]; then drop_scratch; fi
}
trap cleanup EXIT

RESULT_LINES=""
FAILED=0
ok()  { RESULT_LINES="${RESULT_LINES}  [ok]   $*
"; }
bad() { RESULT_LINES="${RESULT_LINES}  [FAIL] $*
"; FAILED=1; }
finish() {
  say ""
  say "[restore-check] Backup:  $DUMP"
  say "[restore-check] Scratch: $(mask "$SCRATCH_URL")$( [ "$KEEP" -eq 1 ] && printf ' (kept)' || printf ' (deleted afterwards)')"
  printf '%s' "$RESULT_LINES"
  if [ "$FAILED" -eq 0 ]; then say ""; say "PASS"; exit 0; else say ""; say "FAIL"; exit 1; fi
}

say "[restore-check] Checking $DUMP"

# 0. Checksum, when the .sha256 file from db-backup.sh is present.
if [ -f "$DUMP.sha256" ]; then
  if (cd "$(dirname "$DUMP")" && { shasum -a 256 -c "$(basename "$DUMP").sha256" 2>/dev/null || sha256sum -c "$(basename "$DUMP").sha256" 2>/dev/null; } | grep -q ': OK$'); then
    ok "checksum matches (file not damaged since backup)"
  else
    bad "checksum does NOT match: the backup file was changed or damaged after it was made"
  fi
else
  ok "no .sha256 file next to the backup; checksum not checked"
fi

# 1. Read what the backup contains: tables and row counts, straight from the file.
if ! "$PG_RESTORE" --list "$DUMP" > "$WORK/toc.txt" 2> "$WORK/toc.err"; then
  bad "the file is not a readable backup: $(head -1 "$WORK/toc.err")"
  finish
fi
# COPY blocks in the data section: one line per row (newlines inside values are escaped).
if ! "$PG_RESTORE" --data-only --file=- "$DUMP" 2> "$WORK/data.err" | awk '
    /^COPY / && !in_copy { name=$0; sub(/^COPY /, "", name); sub(/ \(.*\) FROM stdin;$/, "", name); n=0; in_copy=1; next }
    in_copy && $0 == "\\." { print name "\t" n; in_copy=0; next }
    in_copy { n++ }
  ' | LC_ALL=C sort > "$WORK/expected_counts.tsv"; then
  bad "could not read the data in the backup: $(head -1 "$WORK/data.err")"
  finish
fi
EXPECTED_TABLES="$(wc -l < "$WORK/expected_counts.tsv" | tr -d ' ')"
[ "$EXPECTED_TABLES" -gt 0 ] || { bad "the backup contains no table data"; finish; }

# Migration history rows exactly as stored in the backup (read to the end, no early exit).
MIG_TABLE="$(cut -f1 "$WORK/expected_counts.tsv" | grep -E '(^|\.)"?_prisma_migrations"?$' || true)"
MIG_TABLE="$(printf '%s' "$MIG_TABLE" | head -1)"
MIG_COLS=""
if [ -n "$MIG_TABLE" ]; then
  "$PG_RESTORE" --data-only --file=- "$DUMP" 2>/dev/null | awk -v t="$MIG_TABLE" -v colsfile="$WORK/mig_cols.txt" '
      /^COPY / && !in_copy {
        name=$0; sub(/^COPY /, "", name); sub(/ \(.*\) FROM stdin;$/, "", name)
        if (name == t && !done) { c=$0; sub(/^COPY [^(]* /, "", c); sub(/ FROM stdin;$/, "", c); print c > colsfile; mine=1 }
        in_copy=1; next
      }
      in_copy && $0 == "\\." { if (mine) done=1; in_copy=0; mine=0; next }
      in_copy && mine { print }
    ' | LC_ALL=C sort > "$WORK/expected_migrations.txt"
  MIG_COLS="$(cat "$WORK/mig_cols.txt" 2>/dev/null || true)"
fi

# 2. Restore into a fresh scratch database.
say "[restore-check] Restoring into $SCRATCH_DB (dropped and re-created)..."
"$PSQL" "$ADMIN_URL" -X -q -v ON_ERROR_STOP=1 -c "SELECT 1" >/dev/null 2>&1 \
  || refuse "cannot connect to the scratch server $(mask "$ADMIN_URL"). Is PostgreSQL running?"
drop_scratch
"$PSQL" "$ADMIN_URL" -X -q -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$SCRATCH_DB\"" >/dev/null \
  || refuse "could not create the scratch database $SCRATCH_DB"

if "$PG_RESTORE" --no-owner --no-acl --exit-on-error --dbname="$SCRATCH_URL" "$DUMP" 2> "$WORK/restore.err"; then
  ok "restore completed with no errors"
else
  bad "restore stopped with an error: $(grep -m1 -i 'error' "$WORK/restore.err" || head -1 "$WORK/restore.err")"
  finish
fi

# 3. Same tables on both sides.
"$PSQL" "$SCRATCH_URL" -X -A -t -v ON_ERROR_STOP=1 -c "
  SELECT format('%I.%I', schemaname, tablename) FROM pg_tables
  WHERE schemaname NOT IN ('pg_catalog', 'information_schema')" | LC_ALL=C sort > "$WORK/restored_tables.txt"
cut -f1 "$WORK/expected_counts.tsv" > "$WORK/expected_tables.txt"
MISSING="$(LC_ALL=C comm -23 "$WORK/expected_tables.txt" "$WORK/restored_tables.txt" | tr '\n' ' ')"
EXTRA="$(LC_ALL=C comm -13 "$WORK/expected_tables.txt" "$WORK/restored_tables.txt" | tr '\n' ' ')"
if [ -z "$MISSING" ] && [ -z "$EXTRA" ]; then
  ok "same $EXPECTED_TABLES tables as in the backup"
else
  [ -z "$MISSING" ] || bad "tables in the backup but missing after restore: $MISSING"
  [ -z "$EXTRA" ]   || bad "tables after restore that have no data in the backup: $EXTRA"
fi

# 4. Row count of every table.
: > "$WORK/restored_counts.tsv"
while IFS="$(printf '\t')" read -r table _; do
  n="$("$PSQL" "$SCRATCH_URL" -X -A -t -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM $table" 2>/dev/null || echo "ERROR")"
  printf '%s\t%s\n' "$table" "$n" >> "$WORK/restored_counts.tsv"
done < "$WORK/expected_counts.tsv"
LC_ALL=C sort -o "$WORK/restored_counts.tsv" "$WORK/restored_counts.tsv"
TOTAL_ROWS="$(awk -F'\t' '{ s += $2 } END { print s + 0 }' "$WORK/expected_counts.tsv")"
if diff -q "$WORK/expected_counts.tsv" "$WORK/restored_counts.tsv" >/dev/null; then
  ok "row counts match for every table ($TOTAL_ROWS rows in total)"
else
  while IFS= read -r line; do bad "row count differs: $line"; done < <(
    LC_ALL=C join -t "$(printf '\t')" "$WORK/expected_counts.tsv" "$WORK/restored_counts.tsv" |
      awk -F'\t' '$2 != $3 { print $1 ": backup " $2 ", restored " $3 }')
fi

# 5. Migration history.
if [ -z "$MIG_TABLE" ]; then
  bad "the backup has no _prisma_migrations table (no migration history)"
else
  "$PSQL" "$SCRATCH_URL" -X -q -v ON_ERROR_STOP=1 -c "COPY $MIG_TABLE $MIG_COLS TO STDOUT" \
    | LC_ALL=C sort > "$WORK/restored_migrations.txt"
  APPLIED="$(wc -l < "$WORK/expected_migrations.txt" | tr -d ' ')"
  LAST="$("$PSQL" "$SCRATCH_URL" -X -A -t -c "SELECT migration_name FROM $MIG_TABLE WHERE finished_at IS NOT NULL ORDER BY migration_name DESC LIMIT 1" 2>/dev/null || true)"
  if [ "$APPLIED" -gt 0 ] && diff -q "$WORK/expected_migrations.txt" "$WORK/restored_migrations.txt" >/dev/null; then
    ok "migration history identical ($APPLIED entries, latest: ${LAST:-none})"
  elif [ "$APPLIED" -eq 0 ]; then
    bad "migration history in the backup is empty"
  else
    bad "migration history differs between backup and restored database"
  fi
fi

finish
