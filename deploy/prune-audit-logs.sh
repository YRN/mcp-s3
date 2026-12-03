#!/bin/sh
# Delete daily audit log files older than DAYS days.
# Usage: prune-audit-logs.sh DIR DAYS
#   DIR   folder holding audit-YYYY-MM-DD.txt files (MCP_S3_AUDIT_LOG_DIR); not empty, not "/"
#   DAYS  integer 1-3650 (see MCP_S3_AUDIT_RETENTION_DAYS, default 30)
# Only touches files directly in DIR whose name matches audit-????-??-??.txt. Prints the number
# of deleted files.
set -eu

if [ "$#" -ne 2 ]; then
  echo "usage: $0 DIR DAYS" >&2
  exit 2
fi
DIR=$1
DAYS=$2

if [ -z "$DIR" ] || [ "$DIR" = "/" ]; then
  echo "error: DIR must not be empty or /" >&2
  exit 2
fi
if [ ! -d "$DIR" ]; then
  echo "error: DIR is not a directory" >&2
  exit 2
fi
case $DAYS in
  ''|*[!0-9]*)
    echo "error: DAYS must be an integer between 1 and 3650" >&2
    exit 2
    ;;
esac
# Strip leading zeros so that "08" is not read as octal and the length check is meaningful.
DAYS=$(printf '%s' "$DAYS" | sed 's/^0*//')
if [ -z "$DAYS" ] || [ "${#DAYS}" -gt 4 ] || [ "$DAYS" -lt 1 ] || [ "$DAYS" -gt 3650 ]; then
  echo "error: DAYS must be an integer between 1 and 3650" >&2
  exit 2
fi

COUNT=$(find "$DIR" -maxdepth 1 -type f -name 'audit-????-??-??.txt' -mtime +"$DAYS" -print -delete | wc -l)
echo "$COUNT"
