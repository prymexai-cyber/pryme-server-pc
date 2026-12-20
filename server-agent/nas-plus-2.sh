#!/usr/bin/env bash
# Pryme NAS+ — Phase 2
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

# (the Pryme-Storage pool was removed in phase 4 — one drive per disk is simpler)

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
