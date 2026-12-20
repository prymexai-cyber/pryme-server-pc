#!/usr/bin/env bash
# Pryme NAS+ — Phase 4: three clear drives
#   Pryme-Vault (1st) · Pryme-Core (2nd) · Pryme-Backup (3rd = backup of the important folders of Vault + Core)
#   1) Removes the Pryme-Storage pool (one drive per disk is simpler and faster)
#   2) Nightly backup of the folders ticked in Pryme → Control Panel → Backup, kept as daily versions
#   3) Trash lives on the Backup disk: anything deleted on Vault/Core (Windows or Pryme) is moved there automatically
# Usage:  sudo bash server-agent/nas-plus-4.sh        (safe to run again)
set -Eeuo pipefail
trap 'echo; echo "!! Stopped (line $LINENO)."' ERR
[ "$EUID" -eq 0 ] || { echo "Please run:  sudo bash $0"; exit 1; }
ROOT=/srv/pryme; BK=$ROOT/Pryme-Backup
G='\033[1;32m'; Y='\033[1;33m'; B='\033[1m'; N='\033[0m'
ok()   { echo -e "   ${G}✓${N} $*"; }
warn() { echo -e "   ${Y}!${N} $*"; }
step() { echo; echo -e "${B}== $* ==${N}"; }
DONE=()

# ============================================================ 1) remove the pool
step "1) Remove the Pryme-Storage pool"
POOL=/srv/pool/Pryme-Storage
if grep -q "Pryme-Storage pool" /etc/fstab || mountpoint -q "$POOL" || [ -f /etc/samba/pryme-pool.conf ]; then
  rm -f /etc/samba/pryme-pool.conf
  sed -i '\#include = /etc/samba/pryme-pool.conf#d; /# Pryme-Storage pool share/d' /etc/samba/smb.conf
  systemctl reload smbd 2>/dev/null || true
  mountpoint -q "$POOL" && { umount "$POOL" 2>/dev/null || umount -l "$POOL"; }
  cp /etc/fstab "/etc/fstab.pryme-backup.$(date +%s)"; sed -i '/Pryme-Storage pool/d' /etc/fstab; systemctl daemon-reload
  rmdir "$POOL" /srv/pool 2>/dev/null || true
  ok "Pool removed — your files were never in it, they stay on Vault and Core"
else ok "No pool — nothing to remove"; fi
DONE+=("3 drives: Vault · Core · Backup")

# ============================================================ 2) nightly backup of chosen folders
step "2) Nightly backup (folders you choose in Pryme → Backup)"
mountpoint -q "$BK" || warn "$BK is not mounted right now — the backup will wait for it"
command -v rsync >/dev/null || apt-get install -y rsync >/dev/null
if [ ! -s /etc/pryme/backup.json ]; then
  # start with what was backed up before: Vault (without the big Games / softwares / Cloud Backup folders) + Core's important folder
  python3 - <<'PY'
import os, json
R = '/srv/pryme'; items = []
v = os.path.join(R, 'Pryme-Vault')
if os.path.isdir(v):
    for n in sorted(os.listdir(v)):
        if n.startswith('.') or n in ('Games', 'softwares', 'Cloud Backup', 'lost+found') or not os.path.isdir(os.path.join(v, n)): continue
        items.append('/Pryme-Vault/' + n)
c = os.path.join(R, 'Pryme-Core')
for n in ('Very import folder',):
    if os.path.isdir(os.path.join(c, n)): items.append('/Pryme-Core/' + n)
json.dump({'items': items, 'keepDays': 14}, open('/etc/pryme/backup.json', 'w'), indent=2)
print('   start list:', ', '.join(items) or '(empty)')
PY
fi
cat > /usr/local/sbin/pryme-backup <<'EOF'
#!/bin/bash
# Pryme nightly backup: copies the folders in /etc/pryme/backup.json to Pryme-Backup/snapshots/<date>/<drive>/<folder>
# Unchanged files are hard-linked to the day before, so every day is a full version but only changes use space.
set -uo pipefail
ROOT=/srv/pryme; BK=$ROOT/Pryme-Backup; SNAP=$BK/snapshots; CFG=/etc/pryme/backup.json
note() { command -v pryme-notify >/dev/null && pryme-notify "$1" >/dev/null 2>&1; echo "$1"; }
mountpoint -q "$BK" || { note "⚠️ Backup skipped — the Pryme-Backup disk is not connected."; exit 1; }
mapfile -t ITEMS < <(python3 -c "import json;[print(p) for p in json.load(open('$CFG')).get('items',[])]" 2>/dev/null)
KEEP=$(python3 -c "import json;print(int(json.load(open('$CFG')).get('keepDays',14)))" 2>/dev/null || echo 14)
[ ${#ITEMS[@]} -gt 0 ] || { echo "Nothing selected."; exit 0; }
mkdir -p "$SNAP"; TODAY=$(date +%F); DEST=$SNAP/$TODAY
PREV=$(ls -1d "$SNAP"/20??-??-?? 2>/dev/null | grep -v "/$TODAY\$" | sort | tail -1)
[ -d "$DEST" ] && mv "$DEST" "$DEST.partial"; mkdir -p "$DEST.partial"
fail=0; n=0
for v in "${ITEMS[@]}"; do
  rel=${v#/}; [ -e "$ROOT/$rel" ] || { echo "skip (missing): $v"; continue; }
  LD=(); [ -n "$PREV" ] && LD=(--link-dest="$PREV")
  rsync -aHR --delete --delete-excluded "${LD[@]}" \
    --exclude='.pryme-trash' --exclude='*.pryme-part' --exclude='*.lrdata' --exclude='lost+found' --exclude='$RECYCLE.BIN' --exclude='System Volume Information' \
    "$ROOT/./$rel" "$DEST.partial/"
  rc=$?; if [ $rc -ne 0 ] && [ $rc -ne 24 ]; then fail=$((fail+1)); echo "rsync $rc for $v"; else n=$((n+1)); fi
done
mv "$DEST.partial" "$DEST"
# keep the last $KEEP days (always at least 3 versions)
ls -1d "$SNAP"/20??-??-?? | sort | head -n -3 | while read -r d; do
  [ "$(basename "$d")" \< "$(date -d "-$KEEP days" +%F)" ] && rm -rf "$d"
done
# Previous Versions (Windows) read the snapshots from /srv/pryme/<drive>/...
grep -qs 'shadow:basedir = /srv/pryme/Pryme-Vault' /etc/samba/pryme-shares.conf && { sed -i 's#shadow:basedir = /srv/pryme/Pryme-Vault#shadow:basedir = /srv/pryme#' /etc/samba/pryme-shares.conf; systemctl reload smbd 2>/dev/null; }
FREE=$(df -B1 --output=avail "$BK" | tail -1); TOT=$(df -B1 --output=size "$BK" | tail -1)
[ "$FREE" -lt $((TOT / 10)) ] && note "⚠️ Backup disk almost full ($((FREE/1000000000)) GB free). Untick some folders in Pryme → Backup."
if [ $fail -gt 0 ]; then note "⚠️ Backup finished with problems: $fail of ${#ITEMS[@]} folder(s) failed. See Pryme → Log → Backup."; exit 1; fi
echo "Backup OK: $n folder(s) → $DEST"
EOF
chmod 755 /usr/local/sbin/pryme-backup
cat > /etc/systemd/system/pryme-backup.service <<'EOF'
[Unit]
Description=Pryme nightly backup (folders chosen in Pryme → Backup)
After=local-fs.target
RequiresMountsFor=/srv/pryme/Pryme-Backup

[Service]
Type=oneshot
Nice=10
IOSchedulingClass=idle
ExecStart=/usr/local/sbin/pryme-backup
EOF
rm -rf /etc/systemd/system/pryme-backup.service.d
if [ ! -f /etc/systemd/system/pryme-backup.timer ]; then
cat > /etc/systemd/system/pryme-backup.timer <<'EOF'
[Unit]
Description=Pryme nightly backup at 02:00 (or soon after start if the server was off)

[Timer]
OnCalendar=*-*-* 02:00
Persistent=true
RandomizedDelaySec=10min

[Install]
WantedBy=timers.target
EOF
fi
systemctl daemon-reload; systemctl enable --now pryme-backup.timer >/dev/null
ok "Nightly at 02:00. Choose folders any time in Pryme → Control Panel → Backup"
DONE+=("Nightly backup of chosen Vault + Core folders")

# ============================================================ 3) trash on the Backup disk
step "3) Trash on the Backup disk"
cat > /usr/local/sbin/pryme-trash-mover <<'EOF'
#!/bin/bash
# Moves deleted files from Vault/Core trash folders to Pryme-Backup/.pryme-trash, so they don't use space on the data drives.
ROOT=/srv/pryme; BK=$ROOT/Pryme-Backup; T=.pryme-trash
mountpoint -q "$BK" || exit 0
for d in "$ROOT"/*/; do
  drive=$(basename "$d"); [ "$drive" = Pryme-Backup ] && continue
  src=$d$T; [ -d "$src" ] || continue
  [ -n "$(ls -A "$src" 2>/dev/null)" ] || continue
  need=$(du -sB1 "$src" 2>/dev/null | cut -f1); free=$(df -B1 --output=avail "$BK" | tail -1)
  if [ "${need:-0}" -gt $((free - 2000000000)) ]; then
    [ -f /run/pryme-trash-full ] || { command -v pryme-notify >/dev/null && pryme-notify "⚠️ Backup disk too full to hold deleted files from $drive — empty the Trash in Pryme."; touch /run/pryme-trash-full; }
    continue
  fi
  rm -f /run/pryme-trash-full
  mkdir -p "$BK/$T"
  # files deleted from Windows: <drive>/.pryme-trash/windows/<user>/...  →  Pryme-Backup/.pryme-trash/windows-from/<drive>/<user>/...
  if [ -d "$src/windows" ]; then
    mkdir -p "$BK/$T/windows-from/$drive"
    rsync -a --remove-source-files "$src/windows/" "$BK/$T/windows-from/$drive/" && find "$src/windows" -mindepth 1 -depth -type d -empty -delete
  fi
  # files deleted in Pryme: <id>/ + <id>.json (the json remembers the original drive)
  for j in "$src"/*.json; do
    [ -f "$j" ] || continue; id=$(basename "$j" .json)
    [ -e "$src/$id" ] && rsync -a --remove-source-files "$src/$id" "$BK/$T/" && find "$src/$id" -depth -type d -empty -delete
    [ -e "$src/$id" ] || mv "$j" "$BK/$T/"
  done
done
exit 0
EOF
chmod 755 /usr/local/sbin/pryme-trash-mover
cat > /etc/systemd/system/pryme-trash-mover.service <<'EOF'
[Unit]
Description=Move deleted files to the Trash on the Backup disk
RequiresMountsFor=/srv/pryme/Pryme-Backup
[Service]
Type=oneshot
Nice=15
IOSchedulingClass=idle
ExecStart=/usr/local/sbin/pryme-trash-mover
EOF
cat > /etc/systemd/system/pryme-trash-mover.timer <<'EOF'
[Unit]
Description=Move deleted files to the Backup disk every 2 minutes
[Timer]
OnBootSec=3min
OnUnitInactiveSec=2min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload; systemctl enable --now pryme-trash-mover.timer >/dev/null
systemctl start --no-block pryme-trash-mover.service || true
ok "Deleted files are moved to Pryme-Backup/.pryme-trash within 2 minutes (restore from Pryme → Trash, kept 30 days)"
DONE+=("Trash on the Backup disk")

echo
echo -e "${G}Phase 4 done:${N}"; for d in "${DONE[@]}"; do echo "   • $d"; done
command -v pryme-notify >/dev/null && pryme-notify "✅ Pryme: 3 drives (Vault · Core · Backup), nightly backup of chosen folders, Trash on the Backup disk" >/dev/null 2>&1 || true
