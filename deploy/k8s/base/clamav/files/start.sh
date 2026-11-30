#!/bin/sh
# ClamAV start for Kubernetes (spec phase-09a, §5.4): replaces the image's /init, which needs root (chown, sed -i on
# /etc/clamav). Runs as the image's clamav user (1000) with a read-only root FS: configs are written to /tmp, the
# signature database lives on the PVC (/var/lib/clamav); clamd logs to stderr (no LogFile). freshclam keeps signatures current.
set -eu
conf=/tmp/clamav
mkdir -p "$conf"
# clamd: image defaults minus root-only/file-logging settings, plus the FR-FILE-05/13 stream limits (512 MiB uploads)
grep -vE '^(User|LogFile|PidFile|LocalSocket|Foreground|StreamMaxLength|MaxFileSize|MaxScanSize)[[:space:]]' \
  /etc/clamav/clamd.conf > "$conf/clamd.conf"
cat >> "$conf/clamd.conf" <<CONF
Foreground yes
PidFile /tmp/clamav/clamd.pid
LocalSocket /tmp/clamav/clamd.sock
StreamMaxLength 520M
MaxFileSize 520M
MaxScanSize 520M
CONF
grep -vE '^(UpdateLogFile|DatabaseOwner|NotifyClamd|PidFile|Foreground)[[:space:]]' \
  /etc/clamav/freshclam.conf > "$conf/freshclam.conf"
cat >> "$conf/freshclam.conf" <<CONF
NotifyClamd $conf/clamd.conf
PidFile /tmp/clamav/freshclam.pid
CONF
if [ ! -f /var/lib/clamav/main.cvd ] && [ ! -f /var/lib/clamav/main.cld ]; then
  echo "clamav: downloading the initial signature database"
  freshclam --foreground --stdout --config-file="$conf/freshclam.conf"
fi
freshclam --daemon --foreground --stdout --checks=12 --config-file="$conf/freshclam.conf" &
exec clamd --config-file="$conf/clamd.conf"
