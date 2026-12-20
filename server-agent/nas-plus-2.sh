#!/usr/bin/env bash
# Pryme NAS+ — Phase 2
#   1) Pryme-Storage: Pryme-Vault + Pryme-Core (+ any other data drive) shown as ONE big drive in Windows.
#      Nothing is formatted or moved — each file stays on its own disk (mergerfs pool).
#   2) Jellyfin media server (optional): movies / music / photos on TV, phone, laptop
# Usage:  sudo bash server-agent/nas-plus-2.sh        (safe to run again)
set -Eeuo pipefail
trap 'echo; echo "!! Stopped (line $LINENO)."' ERR
[ "$EUID" -eq 0 ] || { echo "Please run:  sudo bash $0"; exit 1; }
ROOT=/srv/pryme
POOL=/srv/pool/Pryme-Storage
G='\033[1;32m'; Y='\033[1;33m'; B='\033[1m'; N='\033[0m'
ok()   { echo -e "   ${G}✓${N} $*"; }
warn() { echo -e "   ${Y}!${N} $*"; }
step() { echo; echo -e "${B}== $* ==${N}"; }
IP=$(hostname -I | awk '{print $1}')
DONE=()

# ============================================================ 1) Pryme-Storage pool
step "1) Pryme-Storage (Vault + Core as one drive)"
BR=()
for d in "$ROOT"/*/; do
  n=$(basename "$d"); case "$n" in Pryme-Backup|.*) continue;; esac   # never pool the backup disk
  { mountpoint -q "$d" || [ "$n" = Pryme-Vault ]; } && BR+=("${d%/}")
done
if [ ${#BR[@]} -lt 2 ]; then
  warn "Need at least two data drives — found: ${BR[*]:-none}. Skipped."
else
  command -v mergerfs >/dev/null || DEBIAN_FRONTEND=noninteractive apt-get install -y mergerfs >/dev/null
  SRC=$(IFS=:; echo "${BR[*]}")
  REQ=""; for b in "${BR[@]}"; do mountpoint -q "$b" && REQ="$REQ,x-systemd.requires-mounts-for=$b"; done
  # epmfs: new files go next to their folder (keeps folders together); brand-new folders go to the disk with most free space
  # ignorepponrename: Windows Recycle Bin moves stay on the same disk → they show up in Pryme → Trash
  OPTS="allow_other,cache.files=off,dropcacheonclose=true,category.create=epmfs,moveonenospc=true,ignorepponrename=true,minfreespace=30G,fsname=Pryme-Storage,nofail$REQ"
  mkdir -p "$POOL"
  cp /etc/fstab "/etc/fstab.pryme-backup.$(date +%s)"
  sed -i "\#[[:space:]]$POOL[[:space:]]#d" /etc/fstab
  echo "$SRC  $POOL  fuse.mergerfs  $OPTS  0  0   # Pryme-Storage pool" >> /etc/fstab
  systemctl daemon-reload
  mountpoint -q "$POOL" && umount "$POOL" 2>/dev/null || true
  mount "$POOL"
  ok "Pool mounted: $(df -h "$POOL" | awk 'NR==2{print $2" total, "$4" free"}')  (${BR[*]##*/})"

  # Windows share for the pool — same users/settings as the existing per-drive shares
  if [ -f /etc/samba/smb.conf ]; then
    BASE=$(testparm -s 2>/dev/null | awk -v root="$ROOT" '
      /^\[/{ sec=$0; next } { line=$0; sub(/^[ \t]+/, "", line) }
      line ~ /^path = / { p=line; sub(/^path = /, "", p); if (p==root || p==root"/") base=sec }
      { lines[sec]=lines[sec] "\n" line } END { print lines[base] }' \
      | grep -vE '^(path|comment|vfs objects|recycle:|shadow:|read only|browseable|include|hide files) = ' | grep . | sed 's/^/   /' || true)
    [ -n "$BASE" ] || BASE="   valid users = $(id -un 1000 2>/dev/null || echo pryme)
   force user = root"
    cat > /etc/samba/pryme-pool.conf <<EOF
# Pryme NAS+ — Pryme-Storage pool share (made by nas-plus-2.sh)
[Pryme-Storage]
   comment = Pryme-Storage (all data drives together)
   path = $POOL
   browseable = yes
   read only = no
$BASE
   vfs objects = recycle
   recycle:repository = .pryme-trash/windows/%U
   recycle:keeptree = yes
   recycle:versions = yes
   recycle:touch = yes
   recycle:directory_mode = 0775
   recycle:exclude = *.tmp *.temp ~\$* *.pryme-part Thumbs.db desktop.ini
   recycle:exclude_dir = .pryme-trash
   hide files = /.pryme-trash/
EOF
    grep -q 'include = /etc/samba/pryme-pool.conf' /etc/samba/smb.conf || printf '\n# Pryme-Storage pool share\ninclude = /etc/samba/pryme-pool.conf\n' >> /etc/samba/smb.conf
    if testparm -s >/dev/null 2>&1; then
      systemctl reload smbd 2>/dev/null || systemctl restart smbd
      ok "Windows share: \\\\$IP\\Pryme-Storage"
      DONE+=("Pryme-Storage pool ($(df -h "$POOL" | awk 'NR==2{print $2}'))")
    else
      warn "Samba did not accept the pool share — undoing"
      rm -f /etc/samba/pryme-pool.conf; sed -i '\#include = /etc/samba/pryme-pool.conf#d; /# Pryme-Storage pool share/d' /etc/samba/smb.conf
    fi
  fi
fi

# ============================================================ 2) Jellyfin (optional)
step "2) Jellyfin media server"
if systemctl cat jellyfin.service >/dev/null 2>&1; then
  systemctl enable --now jellyfin >/dev/null 2>&1 || true
  ok "Already installed: http://$IP:8096"
else
  if [ -n "${PRYME_AUTO:-}" ]; then J=${PRYME_JELLYFIN:-y}; else read -rp "   Install Jellyfin (watch your movies, music & photos on TV / phone)? [y/N]: " J < /dev/tty || J=n; fi
  if [ "$J" = y ] || [ "$J" = Y ]; then
    curl -fsSL https://repo.jellyfin.org/install-debuntu.sh -o /tmp/jellyfin-install.sh && yes '' | bash /tmp/jellyfin-install.sh || warn "Jellyfin installer failed — try later from Pryme → Package Center"
    # let Jellyfin read the Pryme drives (read-only access is enough)
    id jellyfin >/dev/null 2>&1 && for d in "$ROOT"/*/; do setfacl -R -m u:jellyfin:rX "$d" 2>/dev/null || true; done
    command -v ufw >/dev/null && ufw status | grep -q "Status: active" && ufw allow from 192.168.0.0/16 to any port 8096 proto tcp >/dev/null
    if systemctl cat jellyfin.service >/dev/null 2>&1; then ok "Open http://$IP:8096 , create your Jellyfin login, then add libraries from /srv/pryme/..."; DONE+=("Jellyfin media server (http://$IP:8096)"); fi
  else ok "Skipped (you can install it later from Pryme → Package Center)"; fi
fi

echo
echo -e "${G}Phase 2 done:${N}"; for d in "${DONE[@]}"; do echo "   • $d"; done
command -v pryme-notify >/dev/null && [ ${#DONE[@]} -gt 0 ] && pryme-notify "✅ Pryme NAS+ phase 2 ready: $(IFS=', '; echo "${DONE[*]}")" >/dev/null 2>&1 || true
echo
echo "Windows (Command Prompt) — one big drive for everything:"
echo "   net use S: \\\\$IP\\Pryme-Storage /persistent:yes"
