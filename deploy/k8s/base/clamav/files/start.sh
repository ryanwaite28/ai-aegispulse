#!/bin/sh
# ClamAV start for Kubernetes (spec phase-09a, §5.4): replaces the image's /init, which needs root (chown, sed -i on
# /etc/clamav). Runs as the image's clamav user (1000) with a read-only root FS: configs are written to /tmp, the
# signature database lives on the PVC (/var/lib/clamav); clamd logs to stderr (no LogFile). freshclam keeps signatures current.
set -eu
conf=/tmp/clamav
mkdir -p "$conf"
# freshclam stages each update in /var/lib/clamav/tmp.*; a kill mid-update (e.g. OOM) leaves it behind (~165 MB each).
# 2026-12-06: dev had 9 OOM restarts and the k3d PVC held 205 such dirs (34 GB). Remove stale ones before starting.
find /var/lib/clamav -maxdepth 1 -type d -name 'tmp.*' -mmin +30 -exec rm -rf {} + 2>/dev/null || true
# clamd: image defaults minus root-only/file-logging settings, plus the FR-FILE-05/13 stream limits (512 MiB uploads).
# ConcurrentDatabaseReload no: a reload otherwise holds the old and the new database in memory at once, which exceeded
# the 1536Mi limit (§5.4) and OOM-killed clamd on every daily signature update. Scans wait during the ~1 min reload;
# file validation is asynchronous and retries (FR-FILE-05).
grep -vE '^(User|LogFile|PidFile|LocalSocket|Foreground|StreamMaxLength|MaxFileSize|MaxScanSize|ConcurrentDatabaseReload)[[:space:]]' \
  /etc/clamav/clamd.conf > "$conf/clamd.conf"
cat >> "$conf/clamd.conf" <<CONF
Foreground yes
PidFile /tmp/clamav/clamd.pid
LocalSocket /tmp/clamav/clamd.sock
StreamMaxLength 520M
MaxFileSize 520M
MaxScanSize 520M
ConcurrentDatabaseReload no
CONF
# TestDatabases no: freshclam otherwise loads each downloaded database into its own memory to test it, next to the
# one clamd already holds (~970Mi), in the same container. Dev 2026-12-08: OOM-killed at "Testing database" of the
# daily update, clamd down ~2 min, Files unready (pipeline 176). ClamAV's documentation recommends this setting when
# clamd runs during updates on limited memory. Downloads keep their signature check; clamd keeps the database it has
# loaded when a reload fails.
grep -vE '^(UpdateLogFile|DatabaseOwner|NotifyClamd|PidFile|Foreground|TestDatabases)[[:space:]]' \
  /etc/clamav/freshclam.conf > "$conf/freshclam.conf"
cat >> "$conf/freshclam.conf" <<CONF
NotifyClamd $conf/clamd.conf
PidFile /tmp/clamav/freshclam.pid
TestDatabases no
CONF
if [ ! -f /var/lib/clamav/main.cvd ] && [ ! -f /var/lib/clamav/main.cld ]; then
  echo "clamav: downloading the initial signature database"
  freshclam --foreground --stdout --config-file="$conf/freshclam.conf"
fi
freshclam --daemon --foreground --stdout --checks=12 --config-file="$conf/freshclam.conf" &
exec clamd --config-file="$conf/clamd.conf"
