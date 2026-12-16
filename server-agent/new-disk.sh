#!/usr/bin/env bash
# Pryme Server PC — add a NEW hard drive: find it, prepare it (ext4), give it a name and mount it
# permanently under /srv/pryme/<Name> so it shows in Pryme (Disks, File Station) and Windows file sharing.
# Usage:  sudo bash server-agent/new-disk.sh            (name defaults to Pryme-Data)
#         sudo bash server-agent/new-disk.sh Pryme-Media
set -Eeuo pipefail
trap 'echo; echo "!! Stopped (line $LINENO). Nothing after this step was changed."' ERR
[ "$EUID" -eq 0 ] || { echo "Please run:  sudo bash $0"; exit 1; }

NAME=${1:-Pryme-Data}
NAME=$(echo "$NAME" | tr -cd 'A-Za-z0-9._-' | cut -c1-16)
ROOT=/srv/pryme
MP="$ROOT/$NAME"
OWNER=pryme; id "$OWNER" >/dev/null 2>&1 || OWNER=$(logname 2>/dev/null || echo root)
G='\033[1;32m'; Y='\033[1;33m'; R='\033[1;31m'; B='\033[1m'; N='\033[0m'

echo -e "${B}== Pryme: add a new hard drive as '$NAME' ==${N}"
if mountpoint -q "$MP"; then echo -e "${G}$MP is already mounted:${N}"; df -h "$MP"; exit 0; fi

# --- 1. find disks that are not in use (not the system disk, nothing mounted, not swap/RAID/LVM) -----
SYSDISK=$(lsblk -no PKNAME "$(findmnt -no SOURCE /)" 2>/dev/null | head -1)
cands=()
while read -r d type rm; do
  [ "$type" = disk ] || continue
  [ "$rm" = 1 ] && continue                                   # skip USB sticks / card readers
  [ "$d" = "$SYSDISK" ] && continue
  case "$d" in loop*|zram*|sr*|nbd*) continue;; esac
  lsblk -nro MOUNTPOINTS "/dev/$d" | grep -q . && continue    # something on it is mounted
  lsblk -nro FSTYPE "/dev/$d" | grep -qE 'swap|LVM2_member|linux_raid_member|crypto_LUKS' && continue
  inuse=0; for u in $(lsblk -nro UUID "/dev/$d"); do grep -q "$u" /etc/fstab && inuse=1; done
  [ "$inuse" = 1 ] && continue                                  # already set up in /etc/fstab
  cands+=("$d")
done < <(lsblk -dnro NAME,TYPE,RM)

echo; echo "All disks in this PC:"
lsblk -o NAME,SIZE,TYPE,FSTYPE,LABEL,MODEL,MOUNTPOINTS | sed 's/^/   /'
echo
if [ ${#cands[@]} -eq 0 ]; then
  echo -e "${R}No unused disk found.${N} Check the SATA data + power cables, then run this again."; exit 1
fi
if [ ${#cands[@]} -eq 1 ]; then DISK=${cands[0]}
else
  echo "Unused disks:"; i=1; for d in "${cands[@]}"; do echo "   $i) /dev/$d  $(lsblk -dno SIZE,MODEL /dev/$d)"; i=$((i+1)); done
  read -rp "Which one is the new drive? [1-${#cands[@]}]: " n < /dev/tty
  [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -ge 1 ] && [ "$n" -le ${#cands[@]} ] || { echo "Cancelled."; exit 1; }
  DISK=${cands[$((n-1))]}
fi
DEV=/dev/$DISK
SIZE=$(lsblk -dno SIZE "$DEV" | xargs); MODEL=$(lsblk -dno MODEL "$DEV" | xargs)
echo -e "New drive: ${B}$DEV  —  $SIZE  $MODEL${N}"

# --- 2. keep what is on it, or prepare it fresh --------------------------------------------------------
PART=""; FS=""
EXIST=""
while read -r p; do
  f=$(blkid -s TYPE -o value "$p" 2>/dev/null || true)
  [ -n "$f" ] && EXIST+="$p $f $(lsblk -dno SIZE "$p" | xargs) $(lsblk -dno LABEL "$p" | xargs)"$'\n'
done < <(lsblk -nlpo NAME "$DEV")
EXIST=${EXIST%$'\n'}
if [ -n "$EXIST" ]; then
  echo -e "${Y}This drive already has data on it:${N}"; echo "$EXIST" | sed 's/^/   /'
  echo "   1) Keep the data and just mount it"
  echo "   2) ERASE everything and prepare it fresh for Pryme (recommended for a new drive)"
  read -rp "Choose 1 or 2: " ch < /dev/tty
  if [ "$ch" = 1 ]; then
    PART=$(echo "$EXIST" | sort -k3 -h | tail -1 | awk '{print $1}'); FS=$(blkid -s TYPE -o value "$PART")
  elif [ "$ch" != 2 ]; then echo "Cancelled."; exit 1; fi
fi
if [ -z "$PART" ]; then
  echo -e "${R}Everything on $DEV ($SIZE $MODEL) will be erased.${N}"
  read -rp "Type ERASE to continue: " ok < /dev/tty
  [ "$ok" = ERASE ] || { echo "Cancelled — nothing was changed."; exit 1; }
  echo "Preparing the drive…"
  wipefs -a "$DEV" >/dev/null
  command -v sfdisk >/dev/null || apt-get install -y fdisk >/dev/null
  printf 'label: gpt\n,,L\n' | sfdisk -q --wipe always "$DEV" >/dev/null   # one partition, whole disk
  partprobe "$DEV" 2>/dev/null || true; udevadm settle; sleep 2
  PART=$(lsblk -nrpo NAME,TYPE "$DEV" | awk '$2=="part"{print $1; exit}')
  [ -n "$PART" ] || { echo "Could not find the new partition."; exit 1; }
  # ext4 with journal = survives power cuts; -m 1 keeps only 1% reserved so you get more space
  mkfs.ext4 -F -q -L "$NAME" -m 1 -E lazy_itable_init=1,lazy_journal_init=1 "$PART"
  FS=ext4
else
  [ "$FS" = ext4 ] && e2label "$PART" "$NAME" 2>/dev/null || true
fi

# --- 3. mount permanently (by UUID, so it never mixes up drives; nofail = server still boots without it)
UUID=$(blkid -s UUID -o value "$PART")
[ -n "$UUID" ] || { echo "Could not read the drive ID."; exit 1; }
mkdir -p "$MP"
cp /etc/fstab "/etc/fstab.pryme-backup.$(date +%s)"
sed -i "\#[[:space:]]$MP[[:space:]]#d" /etc/fstab
case "$FS" in
  ntfs)  T=ntfs3; O="defaults,nofail,noatime,uid=$(id -u "$OWNER"),gid=$(id -g "$OWNER"),x-systemd.device-timeout=10s"; P=0;;
  exfat) T=exfat; O="defaults,nofail,noatime,uid=$(id -u "$OWNER"),gid=$(id -g "$OWNER"),x-systemd.device-timeout=10s"; P=0;;
  vfat)  T=vfat;  O="defaults,nofail,noatime,utf8,uid=$(id -u "$OWNER"),gid=$(id -g "$OWNER"),x-systemd.device-timeout=10s"; P=0;;
  ext4)  T=ext4;  O="defaults,nofail,noatime,x-systemd.device-timeout=10s"; P=2;;   # 2 = auto check & repair after a power cut
  *)     T=$FS;   O="defaults,nofail,noatime,x-systemd.device-timeout=10s"; P=0;;
esac
echo "UUID=$UUID  $MP  $T  $O  0  $P   # Pryme: $NAME ($MODEL $SIZE)" >> /etc/fstab
systemctl daemon-reload 2>/dev/null || true
findmnt --verify --tab-file /etc/fstab >/dev/null 2>&1 || true
mount "$MP"
if [ "$FS" = ext4 ] || [ "$FS" = xfs ] || [ "$FS" = btrfs ]; then
  chown "$OWNER:$OWNER" "$MP"; chmod 2775 "$MP"
  rm -rf "$MP/lost+found" 2>/dev/null || true
fi

# --- 4. let Pryme, Windows sharing and the disk-health alerts see it ----------------------------------
systemctl restart pryme-agent 2>/dev/null || true
systemctl reload smbd 2>/dev/null || true
command -v pryme-notify >/dev/null && pryme-notify "💽 New drive ready: $NAME ($SIZE)" >/dev/null 2>&1 || true

echo
echo -e "${G}Done! '$NAME' is ready.${N}"
df -h "$MP" | sed 's/^/   /'
echo "   • Pryme:   Disks and File Station now show '$NAME'"
echo "   • Windows: \\\\$(hostname -I | awk '{print $1}')\\Pryme\\$NAME"
echo "   • It mounts by itself after every restart (by drive ID, safe after power cuts)."
