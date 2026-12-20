#!/usr/bin/env bash
# Pryme NAS+ — Phase 1: features big NAS boxes have, for data safety
#   1) One Windows share per drive (\\server\Pryme-Vault, \\server\Pryme-Core, \\server\Pryme-Backup)
#   2) Recycle Bin for Windows deletes  (they show up in Pryme → Trash, kept 30 days)
#   3) Windows "Previous Versions" tab, from the nightly backup snapshots
#   4) Bit-rot check: weekly checksum scan, warns if a file changes by itself
#   5) SMART self-tests on a schedule (short weekly, long monthly)
#   6) UPS plug-and-play: plug a USB UPS in and Pryme sets it up + shuts down safely on power cuts
# Usage:  sudo bash server-agent/nas-plus-1.sh        (safe to run again)
set -Eeuo pipefail
trap 'echo; echo "!! Stopped (line $LINENO)."' ERR
[ "$EUID" -eq 0 ] || { echo "Please run:  sudo bash $0"; exit 1; }
ROOT=/srv/pryme
G='\033[1;32m'; Y='\033[1;33m'; R='\033[1;31m'; B='\033[1m'; N='\033[0m'
ok()   { echo -e "   ${G}✓${N} $*"; }
warn() { echo -e "   ${Y}!${N} $*"; }
step() { echo; echo -e "${B}== $* ==${N}"; }
mkdir -p /var/lib/pryme /etc/pryme
DONE=()

# ============================================================ 1-3) Samba: per-drive shares, recycle bin, previous versions
step "1-3) Windows shares, Recycle Bin, Previous Versions"
SMB=/etc/samba/smb.conf
INC=/etc/samba/pryme-shares.conf
if [ ! -f "$SMB" ] || ! command -v testparm >/dev/null; then
  warn "Samba is not installed — skipped"
else
  cp "$SMB" "$SMB.pryme-backup.$(date +%s)"
  # clean up a broken earlier attempt (self-including share file) before reading the settings
  if ! testparm -s >/dev/null 2>&1; then
    rm -f "$INC" /etc/samba/pryme-pool.conf; : > /etc/samba/pryme-users.conf 2>/dev/null || true
    sed -i "\#include = $INC#d; /# Pryme NAS+ shares/d; \#include = /etc/samba/pryme-pool.conf#d; /# Pryme-Storage pool share/d" "$SMB"
    testparm -s >/dev/null 2>&1 && ok "Repaired the Samba settings from an earlier try" || warn "Samba settings have a problem that is not from Pryme — check /etc/samba/smb.conf"
  fi
  # settings of the existing share that covers /srv/pryme (users, masks, force user...) are copied to the new shares
  BASE=$(testparm -s 2>/dev/null | awk -v root="$ROOT" '
    /^\[/{ sec=$0; inb=0; next }
    { line=$0; sub(/^[ \t]+/, "", line) }
    line ~ /^path = / { p=line; sub(/^path = /, "", p); if (p==root || p==root"/") { inb=1; base=sec } }
    { lines[sec]=lines[sec] "\n" line }
    END { print lines[base] }' | grep -vE '^(path|comment|vfs objects|recycle:|shadow:|read only|browseable|include|hide files) = ' | grep . || true)
  if [ -z "$BASE" ]; then BASE="valid users = $(id -un 1000 2>/dev/null || echo pryme)
force user = root
create mask = 0664
directory mask = 0775"; warn "No existing [Pryme] share found — using safe defaults"; fi
  BASE=$(echo "$BASE" | sed 's/^/   /')

  # --- nightly snapshots (made by pryme-backup) → Windows "Previous Versions"
  SNAPDIR=""; SNAPFMT=""; SNAPBASE=""
  for d in "$ROOT/Pryme-Backup/snapshots" "$ROOT/Pryme-Backup/Snapshots" "$ROOT/Backup/snapshots"; do [ -d "$d" ] && SNAPDIR=$d && break; done
  if [ -n "$SNAPDIR" ]; then
    NEWEST=$(ls -1 "$SNAPDIR" | grep -E '[0-9]{4}' | sort | tail -1 || true)
    if [ -n "$NEWEST" ]; then
      SNAPFMT=$(python3 - "$NEWEST" <<'PY'
import sys, datetime, re
n = sys.argv[1]
m = re.search(r'\d', n); pre = n[:m.start()] if m else ''
pre_fmt = pre.replace('%', '%%')
for f in ['%Y-%m-%d_%H%M%S','%Y-%m-%d_%H-%M-%S','%Y-%m-%d_%H%M','%Y-%m-%d_%H-%M','%Y-%m-%dT%H%M%S','%Y-%m-%dT%H:%M:%S',
          '%Y-%m-%d-%H%M%S','%Y-%m-%d-%H%M','%Y%m%d-%H%M%S','%Y%m%d_%H%M%S','%Y%m%d-%H%M','%Y%m%d%H%M','%Y-%m-%d','%Y%m%d']:
    try:
        d = datetime.datetime.strptime(n, pre + f)
        if d.strftime(pre + f) == n: print(pre_fmt + f); break
    except ValueError: pass
PY
)
      if [ -d "$SNAPDIR/$NEWEST/Pryme-Vault" ]; then SNAPBASE=$ROOT
      else SNAPBASE=$ROOT/Pryme-Vault; fi
      [ -n "$SNAPFMT" ] && ok "Snapshots found: $SNAPDIR (newest $NEWEST, format $SNAPFMT)" || warn "Snapshot names ($NEWEST) not understood — Previous Versions skipped"
    fi
  else warn "No nightly snapshots folder found — Previous Versions skipped"; fi

  mkshare() {   # name  path  readonly(yes/no)  recycle(yes/no)  versions(yes/no)
    local n=$1 p=$2 ro=$3 rc=$4 vs=$5 vfs=""
    [ -d "$p" ] || return 0
    [ "$rc" = yes ] && vfs="recycle"
    [ "$vs" = yes ] && vfs="$vfs shadow_copy2"
    echo
    echo "[$n]"
    echo "   comment = Pryme $n"
    echo "   path = $p"
    echo "   browseable = yes"
    echo "   read only = $ro"
    echo "$BASE"
    [ -n "$vfs" ] && echo "   vfs objects = ${vfs# }"
    [ "$ro" = yes ] && echo "   veto files = /.pryme-trash/"
    if [ "$rc" = yes ]; then cat <<EOF
   recycle:repository = .pryme-trash/windows/%U
   recycle:keeptree = yes
   recycle:versions = yes
   recycle:touch = yes
   recycle:directory_mode = 0775
   recycle:exclude = *.tmp *.temp ~\$* *.pryme-part Thumbs.db desktop.ini
   recycle:exclude_dir = .pryme-trash
   hide files = /.pryme-trash/
EOF
    fi
    if [ "$vs" = yes ]; then cat <<EOF
   shadow:snapdir = $SNAPDIR
   shadow:basedir = $SNAPBASE
   shadow:format = $SNAPFMT
   shadow:localtime = yes
   shadow:sort = desc
EOF
    fi
  }
  VS=no; [ -n "$SNAPFMT" ] && VS=yes
  {
    echo "# Pryme NAS+ — one share per drive (made by nas-plus-1.sh; safe to delete this file + its include line)"
    mkshare Pryme-Vault  "$ROOT/Pryme-Vault"  no  yes "$VS"
    mkshare Pryme-Core   "$ROOT/Pryme-Core"   no  yes "$VS"
    mkshare Pryme-Backup "$ROOT/Pryme-Backup" yes no  no
    for d in "$ROOT"/*/; do            # any other drive added later
      n=$(basename "$d"); case "$n" in Pryme-Vault|Pryme-Core|Pryme-Backup|.*) continue;; esac
      mountpoint -q "$d" && mkshare "$n" "${d%/}" no yes no
    done
  } > "$INC.new"
  grep -q "include = $INC" "$SMB" || printf '\n# Pryme NAS+ shares\ninclude = %s\n' "$INC" >> "$SMB"
  mv "$INC.new" "$INC"
  if testparm -s >/dev/null 2>&1; then
    systemctl reload smbd 2>/dev/null || systemctl restart smbd
    ok "Shares: \\\\$(hostname -I | awk '{print $1}')\\Pryme-Vault  \\Pryme-Core  \\Pryme-Backup (read-only)"
    ok "Recycle Bin on: files deleted from Windows go to Pryme → Trash (kept 30 days)"
    [ "$VS" = yes ] && ok "Previous Versions on for Pryme-Vault + Pryme-Core folders in the backup (right-click → Properties → Previous Versions)"
    DONE+=("Per-drive Windows shares + Recycle Bin$([ "$VS" = yes ] && echo ' + Previous Versions')")
  else
    warn "Samba did not accept the new settings — undoing"; { testparm -s 2>&1 | tail -5; } || true
    rm -f "$INC"; sed -i "\#include = $INC#d; /# Pryme NAS+ shares/d" "$SMB"; systemctl reload smbd 2>/dev/null || true
  fi
  # NTFS drives mounted without an owner can't be written by normal users — tell the owner
  for d in "$ROOT"/*/; do
    fs=$(findmnt -no FSTYPE "$d" 2>/dev/null || true)
    if [ "$fs" = ntfs3 ] || [ "$fs" = ntfs ] || [ "$fs" = fuseblk ]; then
      findmnt -no OPTIONS "$d" | grep -q 'uid=' || warn "$(basename "$d") is NTFS without an owner set — Windows writes work (Samba writes as root), Pryme web writes too."
    fi
  done
fi

# ============================================================ 4) Bit-rot check
step "4) Bit-rot check (weekly checksum scan)"
cat > /usr/local/sbin/pryme-integrity <<'PY'
#!/usr/bin/env python3
"""Pryme integrity check: remembers a SHA-256 for every file and warns when a file's content
changes while its size and modified-time did not (= silent disk corruption / bit rot)."""
import os, sys, sqlite3, hashlib, time, json, subprocess
ROOT = '/srv/pryme'; DB = '/var/lib/pryme/integrity.db'; OUT = '/var/lib/pryme/integrity-last.json'
SKIP_TOP = {'Pryme-Backup'}           # snapshots are copies; checked through the originals
SKIP = {'.pryme-trash', 'lost+found', 'System Volume Information', '$RECYCLE.BIN', '.Trash-1000'}
def sha(p):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        while True:
            b = f.read(1 << 20)
            if not b: break
            h.update(b)
    return h.hexdigest()
def main():
    t0 = time.time(); db = sqlite3.connect(DB)
    db.execute('create table if not exists f(path text primary key, size int, mtime int, sha text, checked int)')
    seen = set(); stats = dict(files=0, bytes=0, new=0, changed=0, verified=0, corrupt=[], errors=0)
    roots = [os.path.join(ROOT, d) for d in sorted(os.listdir(ROOT)) if d not in SKIP_TOP and not d.startswith('.') and os.path.isdir(os.path.join(ROOT, d))]
    for r in roots:
        for dp, dns, fns in os.walk(r):
            dns[:] = [d for d in dns if d not in SKIP and not d.endswith('.lrdata')]
            for fn in fns:
                if fn.endswith('.pryme-part'): continue
                p = os.path.join(dp, fn)
                try:
                    st = os.lstat(p)
                    if not os.path.isfile(p) or os.path.islink(p): continue
                    seen.add(p); stats['files'] += 1; stats['bytes'] += st.st_size
                    row = db.execute('select size, mtime, sha from f where path=?', (p,)).fetchone()
                    mt = int(st.st_mtime_ns)
                    if row and row[0] == st.st_size and row[1] == mt:
                        h = sha(p)
                        if h != row[2]: stats['corrupt'].append(p[len(ROOT):])
                        else: db.execute('update f set checked=? where path=?', (int(time.time()), p))
                        stats['verified'] += 1
                    else:
                        h = sha(p); stats['new' if not row else 'changed'] += 1
                        db.execute('insert or replace into f values(?,?,?,?,?)', (p, st.st_size, mt, h, int(time.time())))
                except (OSError, PermissionError):
                    stats['errors'] += 1
            db.commit()
    gone = [p for (p,) in db.execute('select path from f') if p not in seen]
    db.executemany('delete from f where path=?', [(p,) for p in gone]); db.commit()
    stats.update(at=int(time.time()), secs=int(time.time() - t0), removed=len(gone))
    json.dump(stats, open(OUT, 'w'))
    gb = stats['bytes'] / 1e9
    if stats['corrupt']:
        msg = f"⚠️ Bit-rot check: {len(stats['corrupt'])} file(s) changed by themselves (possible disk damage): " + ', '.join(stats['corrupt'][:5])
        try: subprocess.run(['pryme-notify', msg], timeout=60)
        except Exception: pass
        print(msg)
    else:
        print(f"OK — {stats['files']} files ({gb:.1f} GB) checked, {stats['new']} new, {stats['changed']} edited, 0 damaged, {stats['secs']//60} min")
    return 1 if stats['corrupt'] else 0
sys.exit(main())
PY
chmod 755 /usr/local/sbin/pryme-integrity
cat > /etc/systemd/system/pryme-integrity.service <<'EOF'
[Unit]
Description=Pryme bit-rot check (checksums of all files)
After=local-fs.target pryme-backup.service

[Service]
Type=oneshot
Nice=19
IOSchedulingClass=idle
ExecStart=/usr/local/sbin/pryme-integrity
EOF
cat > /etc/systemd/system/pryme-integrity.timer <<'EOF'
[Unit]
Description=Pryme bit-rot check — Wednesdays 03:00 (or soon after start if missed)

[Timer]
OnCalendar=Wed *-*-* 03:00
Persistent=true
RandomizedDelaySec=15min

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload; systemctl enable --now pryme-integrity.timer >/dev/null
ok "Weekly scan on Wednesdays 03:00 (first scan builds the baseline). Phone alert if a file changes by itself."
DONE+=("Weekly bit-rot check")

# ============================================================ 5) SMART self-tests
step "5) Disk self-tests (SMART)"
command -v smartctl >/dev/null || apt-get install -y smartmontools >/dev/null
SCONF=/etc/smartd.conf
if [ -f "$SCONF" ]; then
  cp "$SCONF" "$SCONF.pryme-backup.$(date +%s)"
  if grep -qE '^[[:space:]]*DEVICESCAN' "$SCONF"; then
    grep -E '^[[:space:]]*DEVICESCAN' "$SCONF" | grep -q -- ' -s ' || \
      sed -i -E '/^[[:space:]]*DEVICESCAN/ s|$| -s (S/../../6/05\|L/../01/./05)|' "$SCONF"
  else
    echo 'DEVICESCAN -a -o on -S on -n standby,q -s (S/../../6/05|L/../01/./05) -W 4,45,55 -m root' >> "$SCONF"
  fi
  systemctl restart smartmontools 2>/dev/null || systemctl restart smartd 2>/dev/null || true
  ok "Short test every Saturday 05:00, full surface test on the 1st of each month 05:00"
  DONE+=("Scheduled SMART self-tests")
fi

# ============================================================ 6) UPS plug-and-play
step "6) UPS support (plug-and-play)"
DEBIAN_FRONTEND=noninteractive apt-get install -y nut nut-client nut-server >/dev/null
NUTVER=$( (upsd -V 2>&1 || true) | grep -oE '[0-9]+\.[0-9]+' | head -1 || true); NUTVER=${NUTVER:-2.8}
ROLE=primary; [ "$(printf '%s\n' "$NUTVER" 2.8 | sort -V | head -1)" = 2.8 ] || ROLE=master
UPW=$( (grep -s '^ *password' /etc/nut/upsd.users || true) | awk '{print $3}' | head -1); [ -n "$UPW" ] || UPW=$(head -c 18 /dev/urandom | base64 | tr -dc A-Za-z0-9 | cut -c1-20)
grep -qs '^\[ups\]' /etc/nut/ups.conf || echo "MODE=none" > /etc/nut/nut.conf
cat > /etc/nut/upsd.conf <<'EOF'
LISTEN 127.0.0.1 3493
EOF
cat > /etc/nut/upsd.users <<EOF
[upsmon]
  password = $UPW
  upsmon $ROLE
EOF
cat > /etc/nut/upsmon.conf <<EOF
MONITOR ups@localhost 1 upsmon $UPW $ROLE
MINSUPPLIES 1
SHUTDOWNCMD "/sbin/shutdown -h +0"
NOTIFYCMD /usr/sbin/upssched
POLLFREQ 5
POLLFREQALERT 5
HOSTSYNC 15
DEADTIME 25
POWERDOWNFLAG /etc/killpower
FINALDELAY 5
NOTIFYFLAG ONLINE   SYSLOG+EXEC
NOTIFYFLAG ONBATT   SYSLOG+EXEC
NOTIFYFLAG LOWBATT  SYSLOG+EXEC
NOTIFYFLAG FSD      SYSLOG+EXEC
NOTIFYFLAG COMMBAD  SYSLOG+EXEC
NOTIFYFLAG COMMOK   SYSLOG+EXEC
NOTIFYFLAG REPLBATT SYSLOG+EXEC
NOTIFYFLAG SHUTDOWN SYSLOG+EXEC
EOF
cat > /etc/nut/upssched.conf <<'EOF'
CMDSCRIPT /usr/local/sbin/pryme-upssched-cmd
PIPEFN /run/nut/upssched.pipe
LOCKFN /run/nut/upssched.lock
# on battery for 5 minutes (power cut that does not come back) → shut down safely before the battery dies
AT ONBATT * START-TIMER onbatt-shutdown 300
AT ONLINE * CANCEL-TIMER onbatt-shutdown
AT ONBATT * EXECUTE onbatt
AT ONLINE * EXECUTE online
AT LOWBATT * EXECUTE lowbatt
AT COMMBAD * EXECUTE commbad
AT COMMOK * EXECUTE commok
AT REPLBATT * EXECUTE replbatt
AT SHUTDOWN * EXECUTE shutdown
EOF
cat > /usr/local/sbin/pryme-upssched-cmd <<'EOF'
#!/bin/sh
# runs as the 'nut' user — hand messages to root through a small spool file
msg() { echo "$1" >> /var/lib/pryme/ups-events 2>/dev/null; }
case "$1" in
  onbatt-shutdown) msg "🔋 Power still off after 5 min — Pryme is shutting down safely. It starts again when power returns."; /usr/sbin/upsmon -c fsd ;;
  onbatt)   msg "⚡ Power cut — Pryme is running on the UPS battery." ;;
  online)   msg "🔌 Power is back — Pryme is on mains power again." ;;
  lowbatt)  msg "🪫 UPS battery low — shutting down now." ;;
  commbad)  msg "UPS not answering (USB cable?)" ;;
  commok)   msg "UPS connected again." ;;
  replbatt) msg "🔧 The UPS says its battery should be replaced." ;;
  shutdown) msg "Pryme shut down for the power cut." ;;
esac
EOF
chmod 755 /usr/local/sbin/pryme-upssched-cmd
touch /var/lib/pryme/ups-events; chown nut:nut /var/lib/pryme/ups-events 2>/dev/null || chmod 666 /var/lib/pryme/ups-events
cat > /usr/local/sbin/pryme-ups-notify <<'EOF'
#!/bin/sh
F=/var/lib/pryme/ups-events; [ -s "$F" ] || exit 0
L=$(cat "$F"); : > "$F"
echo "$L" | while IFS= read -r m; do [ -n "$m" ] && pryme-notify "$m" >/dev/null 2>&1; done; exit 0
EOF
chmod 755 /usr/local/sbin/pryme-ups-notify
cat > /etc/systemd/system/pryme-ups-notify.path <<'EOF'
[Unit]
Description=Send UPS events to the phone
[Path]
PathModified=/var/lib/pryme/ups-events
[Install]
WantedBy=multi-user.target
EOF
cat > /etc/systemd/system/pryme-ups-notify.service <<'EOF'
[Unit]
Description=Send UPS events to the phone
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/pryme-ups-notify
EOF
# --- set up automatically when a UPS is plugged in
cat > /usr/local/sbin/pryme-ups-setup <<'EOF'
#!/bin/bash
# Finds a USB UPS, writes /etc/nut/ups.conf and starts NUT.  Run by udev on plug-in, or by hand:  sudo pryme-ups-setup
exec >>/var/log/pryme-ups-setup.log 2>&1; echo "== $(date)"
sleep 3
if ! grep -qs '^\[ups\]' /etc/nut/ups.conf; then
  BLK=$(nut-scanner -U -q 2>/dev/null | awk '/^\[/{n++} n==1' | sed '1d')
  [ -n "$BLK" ] || { echo "no UPS found"; exit 0; }
  { echo "maxretry = 3"; echo "[ups]"; echo "$BLK" | grep -vE '^\s*$'; echo '  desc = "Pryme UPS"'; } > /etc/nut/ups.conf
  chown root:nut /etc/nut/ups.conf; chmod 640 /etc/nut/ups.conf
fi
echo "MODE=standalone" > /etc/nut/nut.conf
systemctl daemon-reload
systemctl restart nut-driver-enumerator.service 2>/dev/null || true
upsdrvctl -u nut start >/dev/null 2>&1 || systemctl restart nut-driver@ups.service 2>/dev/null || true
systemctl enable --now nut-server.service nut-monitor.service
systemctl restart nut-server.service nut-monitor.service
sleep 5
S=$(upsc ups@localhost ups.status 2>/dev/null); C=$(upsc ups@localhost battery.charge 2>/dev/null)
M=$(upsc ups@localhost device.mfr 2>/dev/null) ; MD=$(upsc ups@localhost device.model 2>/dev/null)
echo "status=$S charge=$C"
[ -n "$S" ] && pryme-notify "🔋 UPS connected: ${M} ${MD} — battery ${C:-?}%. Pryme now shuts down safely in long power cuts." >/dev/null 2>&1
EOF
chmod 755 /usr/local/sbin/pryme-ups-setup
cat > /etc/systemd/system/pryme-ups-setup.service <<'EOF'
[Unit]
Description=Set up a newly plugged-in UPS
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/pryme-ups-setup
EOF
# USB vendor IDs of common UPS makers (APC, CyberPower, Eaton/MGE, Tripp Lite, Powercom, Cypress/Megatec generics, Phoenixtec, Liebert, Belkin, Richcomm)
cat > /etc/udev/rules.d/90-pryme-ups.rules <<'EOF'
ACTION=="add", SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="051d|0764|0463|09ae|0d9f|0665|06da|10af|050d|0925|0001|1cb0|0483|ffff", TAG+="systemd", ENV{SYSTEMD_WANTS}+="pryme-ups-setup.service"
EOF
udevadm control --reload-rules 2>/dev/null || true
systemctl daemon-reload; systemctl enable --now pryme-ups-notify.path >/dev/null
if grep -qs '^\[ups\]' /etc/nut/ups.conf; then /usr/local/sbin/pryme-ups-setup; ok "UPS already set up — restarted"
elif (nut-scanner -U -q 2>/dev/null || true) | grep -q driver; then /usr/local/sbin/pryme-ups-setup; ok "UPS found and set up"
else ok "Ready. Plug a USB UPS in any time — Pryme sets it up by itself and messages your phone."; fi
DONE+=("UPS plug-and-play (safe shutdown after 5 min on battery)")

# ============================================================ done
[ -n "${PRYME_AUTO:-}" ] || systemctl restart pryme-agent 2>/dev/null || true
echo
echo -e "${G}Phase 1 done:${N}"; for d in "${DONE[@]}"; do echo "   • $d"; done
command -v pryme-notify >/dev/null && pryme-notify "✅ Pryme NAS+ phase 1 ready: $(IFS=', '; echo "${DONE[*]}")" >/dev/null 2>&1 || true
echo
echo "In Windows, map the new per-drive shares (Command Prompt):"
echo "   net use V: /delete & net use K: /delete & net use B: /delete"
echo "   net use V: \\\\$(hostname -I | awk '{print $1}')\\Pryme-Vault /persistent:yes"
echo "   net use K: \\\\$(hostname -I | awk '{print $1}')\\Pryme-Core /persistent:yes"
echo "   net use B: \\\\$(hostname -I | awk '{print $1}')\\Pryme-Backup /persistent:yes"
