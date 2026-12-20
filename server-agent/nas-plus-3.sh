#!/usr/bin/env bash
# Pryme NAS+ — Phase 3: accounts & secure access
#   1) Windows logins for every Pryme user: each user opens \\server\<their name> with their Pryme password
#   2) HTTPS: https://<server-ip>  (encrypted on the home network too)
#   3) Tailscale VPN: your server from anywhere, full speed, encrypted
#   4) NFS shares for Linux / TVs / media players (optional, read-only)
#   5) Time Machine backups for a Mac (optional)
# Two-step login (authenticator app) and per-user space limits come with the Pryme update (Settings / User & Group).
# Usage:  sudo bash server-agent/nas-plus-3.sh        (safe to run again)
set -Eeuo pipefail
trap 'echo; echo "!! Stopped (line $LINENO)."' ERR
[ "$EUID" -eq 0 ] || { echo "Please run:  sudo bash $0"; exit 1; }
ROOT=/srv/pryme
G='\033[1;32m'; Y='\033[1;33m'; B='\033[1m'; N='\033[0m'
ok()   { echo -e "   ${G}✓${N} $*"; }
warn() { echo -e "   ${Y}!${N} $*"; }
step() { echo; echo -e "${B}== $* ==${N}"; }
ask()  { local a; [ -n "${PRYME_AUTO:-}" ] && { echo "   $1 → no (run this script in a terminal to turn it on)"; return 1; }; read -rp "   $1 [y/N]: " a < /dev/tty || a=n; [ "$a" = y ] || [ "$a" = Y ]; }
IP=$(hostname -I | awk '{print $1}'); HOST=$(hostname)
DONE=()

# ============================================================ 1) Windows logins for Pryme users
step "1) Windows logins for Pryme users"
cat > /usr/local/sbin/pryme-smbuser <<'EOF'
#!/bin/bash
# pryme-smbuser set <name>   (password on stdin) | delete <name> | regen
# Keeps a Windows (Samba) login + a private share \\server\<name> for each Pryme user. Called by Pryme.
CFG=/etc/pryme/config.json; OUT=/etc/samba/pryme-users.conf; MARK="Pryme user"
act=$1; name=$2; lname=$(printf '%s' "$name" | tr 'A-Z' 'a-z')
owner=$(python3 -c "import json;print(json.load(open('$CFG')).get('username',''))" 2>/dev/null | tr 'A-Z' 'a-z')
mine() { getent passwd "$1" | cut -d: -f5 | grep -qx "$MARK"; }
if [ -n "$name" ] && [ "$lname" != "$owner" ]; then
  case "$act" in
    set)
      IFS= read -r pw
      if ! getent passwd "$lname" >/dev/null; then
        useradd -M -N -s /usr/sbin/nologin -c "$MARK" "$lname" 2>/dev/null || useradd -M -N -s /usr/sbin/nologin -c "$MARK" --badname "$lname"
      fi
      mine "$lname" || { echo "$lname is a system account — skipped" >&2; exit 0; }   # never touch real Linux logins
      printf '%s\n%s\n' "$pw" "$pw" | smbpasswd -s -a "$lname" >/dev/null && smbpasswd -e "$lname" >/dev/null ;;
    delete)
      mine "$lname" && { smbpasswd -x "$lname" >/dev/null 2>&1; userdel "$lname" 2>/dev/null; } ;;
  esac
fi
# rebuild the per-user shares from Pryme's user list
python3 - "$CFG" "$OUT" "$owner" <<'PY'
import json, sys, pwd, subprocess
cfg, out, owner = json.load(open(sys.argv[1])), sys.argv[2], sys.argv[3]
lines = ['# Pryme users — one private Windows share each (made by pryme-smbuser; rebuilt automatically)']
for u in cfg.get('users', []):
    n = str(u.get('name', '')); ln = n.lower(); home = u.get('home')
    if not home or ln == owner: continue
    try:
        if pwd.getpwnam(ln).pw_gecos != 'Pryme user': continue
    except KeyError: continue
    if u.get('disabled'):
        subprocess.run(['smbpasswd', '-d', ln], capture_output=True); continue
    drive, rest = home.strip('/').split('/', 1) if '/' in home.strip('/') else (home.strip('/'), '')
    lines += ['', f'[{n}]', f'   comment = {n} — private Pryme folder', f'   path = /srv/pryme{home}', '   browseable = yes',
              '   access based share enum = yes', '   read only = no', f'   valid users = {ln}', '   force user = root',
              '   create mask = 0664', '   directory mask = 0775', '   veto files = /*.pryme-part/', '   vfs objects = recycle',
              f'   recycle:repository = /srv/pryme/{drive}/.pryme-trash/windows/%U/{rest}', '   recycle:keeptree = yes',
              '   recycle:versions = yes', '   recycle:touch = yes', '   recycle:exclude = *.tmp *.temp ~$* Thumbs.db desktop.ini']
open(out, 'w').write('\n'.join(lines) + '\n')
PY
grep -q "include = $OUT" /etc/samba/smb.conf || printf '\n# Pryme users\ninclude = %s\n' "$OUT" >> /etc/samba/smb.conf
testparm -s >/dev/null 2>&1 && { systemctl reload smbd 2>/dev/null || true; } || { : > "$OUT"; echo "samba rejected the user shares" >&2; }
exit 0
EOF
chmod 700 /usr/local/sbin/pryme-smbuser
/usr/local/sbin/pryme-smbuser regen
ok "Ready. New users (and users who get a new password) can open \\\\$IP\\<their name> in Windows."
ok "Existing users: give them a new password once in User & Group so their Windows login is made."
DONE+=("Windows logins for Pryme users")

# ============================================================ 2) HTTPS
step "2) HTTPS (encrypted web access on the home network)"
TLS=/etc/pryme/tls; mkdir -p "$TLS"; chmod 700 "$TLS"
if [ ! -s "$TLS/cert.pem" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout "$TLS/key.pem" -out "$TLS/cert.pem" \
    -subj "/CN=$HOST" -addext "subjectAltName=IP:$IP,IP:192.168.1.11,DNS:$HOST,DNS:$HOST.local,DNS:pryme-server.local" >/dev/null 2>&1
  chmod 600 "$TLS/key.pem"
fi
command -v ufw >/dev/null && ufw status | grep -q "Status: active" && ufw allow from 192.168.0.0/16 to any port 443 proto tcp >/dev/null || true
if [ -n "${PRYME_AUTO:-}" ]; then ok "Certificate ready — https://$IP starts when Pryme restarts at the end"; DONE+=("HTTPS (https://$IP)")
else
systemctl restart pryme-agent 2>/dev/null || true
sleep 2
if curl -sk -o /dev/null -w '%{http_code}' "https://127.0.0.1/" | grep -qE '^(200|302|401)$'; then
  ok "https://$IP works (first time the browser warns 'not private' — it's your own certificate: Advanced → Continue)"
  DONE+=("HTTPS (https://$IP)")
else warn "HTTPS did not answer yet — it starts after the Pryme update (agent.js 3.3)"; fi
fi

# ============================================================ 3) Tailscale
step "3) Tailscale VPN (full speed from anywhere)"
command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh
systemctl enable --now tailscaled >/dev/null 2>&1 || true
if tailscale status >/dev/null 2>&1; then
  ok "Connected: $(tailscale ip -4 2>/dev/null | head -1)  — install Tailscale on your phone/laptop with the same account"
else
  echo "   Open the link below on your phone or PC and sign in (Google / Microsoft / Apple):"
  if [ -n "${PRYME_AUTO:-}" ]; then timeout 45 tailscale up --ssh=false || warn "Open the link above to finish — Tailscale connects as soon as you sign in"
  else timeout 600 tailscale up --ssh=false || warn "Not finished — run 'sudo tailscale up' later"; fi
  tailscale status >/dev/null 2>&1 && ok "Connected: $(tailscale ip -4 | head -1)"
fi
tailscale status >/dev/null 2>&1 && DONE+=("Tailscale VPN ($(tailscale ip -4 | head -1))")

# ============================================================ 4) NFS (optional)
step "4) NFS shares (for Linux PCs, smart TVs, Kodi)"
if ask "Turn on read-only NFS shares on the home network?"; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y nfs-kernel-server >/dev/null
  : > /etc/exports.d/pryme.exports 2>/dev/null || { mkdir -p /etc/exports.d; : > /etc/exports.d/pryme.exports; }
  fsid=10
  for d in "$ROOT"/*/; do n=$(basename "$d"); [ "$n" = Pryme-Backup ] && continue
    echo "${d%/}  192.168.0.0/16(ro,sync,no_subtree_check,all_squash,fsid=$fsid)" >> /etc/exports.d/pryme.exports; fsid=$((fsid+1)); done
  exportfs -ra; systemctl enable --now nfs-server >/dev/null 2>&1 || true
  command -v ufw >/dev/null && ufw status | grep -q "Status: active" && ufw allow from 192.168.0.0/16 to any port nfs >/dev/null || true
  ok "NFS: $IP:/srv/pryme/<drive>  (read-only)"; DONE+=("NFS (read-only)")
else ok "Skipped"; fi

# ============================================================ 5) Time Machine (optional)
step "5) Time Machine (Mac backups)"
if ask "Do you have a Mac to back up with Time Machine?"; then
  TM=$ROOT/Pryme-Vault/TimeMachine; mkdir -p "$TM"
  read -rp "   Max size for Mac backups in GB [200]: " TMG < /dev/tty || TMG=200; TMG=${TMG:-200}
  BASEUSER=$(id -un 1000 2>/dev/null || echo pryme)
  cat > /etc/samba/pryme-timemachine.conf <<EOF
[TimeMachine]
   comment = Mac Time Machine backups
   path = $TM
   browseable = yes
   read only = no
   valid users = $BASEUSER
   force user = root
   vfs objects = catia fruit streams_xattr
   fruit:time machine = yes
   fruit:time machine max size = ${TMG}G
   fruit:metadata = stream
EOF
  grep -q 'include = /etc/samba/pryme-timemachine.conf' /etc/samba/smb.conf || printf '\ninclude = /etc/samba/pryme-timemachine.conf\n' >> /etc/samba/smb.conf
  if testparm -s >/dev/null 2>&1; then systemctl reload smbd; ok "On the Mac: System Settings → General → Time Machine → Add Backup Disk → TimeMachine on $HOST"; DONE+=("Time Machine (${TMG} GB)")
  else rm -f /etc/samba/pryme-timemachine.conf; sed -i '\#include = /etc/samba/pryme-timemachine.conf#d' /etc/samba/smb.conf; warn "Samba refused — skipped"; fi
else ok "Skipped"; fi

echo
echo -e "${G}Phase 3 done:${N}"; for d in "${DONE[@]}"; do echo "   • $d"; done
command -v pryme-notify >/dev/null && [ ${#DONE[@]} -gt 0 ] && pryme-notify "✅ Pryme NAS+ phase 3 ready: $(IFS=', '; echo "${DONE[*]}")" >/dev/null 2>&1 || true
echo "   • Two-step login: Pryme → Settings → 🔐 Two-step login → Turn on"
echo "   • Space limits:   Pryme → User & Group → a user → Space limit"
