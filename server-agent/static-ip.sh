#!/usr/bin/env bash
# Pryme Server PC — give the server a permanent (static) IP address, e.g. 192.168.1.11
# Keeps any extra address you added before (like 192.168.8.28). If the network stops working
# after the change, it puts the old settings back by itself.
# Usage:  sudo bash server-agent/static-ip.sh              (uses 192.168.1.11)
#         sudo bash server-agent/static-ip.sh 192.168.1.20
set -Eeuo pipefail
[ "$EUID" -eq 0 ] || { echo "Please run:  sudo bash $0"; exit 1; }
IP=${1:-192.168.1.11}
G='\033[1;32m'; Y='\033[1;33m'; R='\033[1;31m'; B='\033[1m'; N='\033[0m'
[[ "$IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo "Not an IP address: $IP"; exit 1; }
command -v nmcli >/dev/null || { echo "NetworkManager (nmcli) not found — this script needs it."; exit 1; }

DEV=$(ip -4 route show default | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}')
GW=$(ip -4 route show default | awk '{print $3; exit}')
[ -n "$DEV" ] && [ -n "$GW" ] || { echo -e "${R}No network connection right now.${N} Plug in the network cable and try again."; exit 1; }
CON=$(nmcli -g GENERAL.CONNECTION device show "$DEV")
[ -n "$CON" ] || { echo "The network card $DEV is not managed by NetworkManager."; exit 1; }
PFX=$(ip -4 -o addr show dev "$DEV" | awk -v gw="$GW" '{split($4,a,"/"); print a[2]; exit}')
PFX=${PFX:-24}
NOW=$(ip -4 -o addr show dev "$DEV" | awk '{print $4}' | tr '\n' ' ')
DNS=$(nmcli -g IP4.DNS device show "$DEV" | tr '|' ' ' | xargs)
DNS=${DNS:-$GW}

echo -e "${B}== Pryme: permanent IP ==${N}"
echo "   Network card : $DEV  (connection \"$CON\")"
echo "   Router       : $GW"
echo "   IP now       : $NOW"
echo "   New fixed IP : $IP/$PFX"

# same network as the router?
same() { local a b; IFS=. read -r a1 a2 a3 a4 <<<"$1"; IFS=. read -r b1 b2 b3 b4 <<<"$2"
  a=$(( (a1<<24)|(a2<<16)|(a3<<8)|a4 )); b=$(( (b1<<24)|(b2<<16)|(b3<<8)|b4 )); local m=$(( (0xFFFFFFFF << (32-$3)) & 0xFFFFFFFF ))
  [ $((a & m)) -eq $((b & m)) ]; }
same "$IP" "$GW" "$PFX" || { echo -e "${R}$IP is not on the same network as your router ($GW).${N} Use an address like ${GW%.*}.11"; exit 1; }
[ "$IP" != "$GW" ] || { echo "That is the router's own address."; exit 1; }

# is another device already using it?
if ! echo " $NOW" | grep -q " $IP/"; then
  if command -v arping >/dev/null && arping -D -q -c 2 -w 3 -I "$DEV" "$IP"; then :; elif command -v arping >/dev/null; then
    echo -e "${R}Another device is already using $IP.${N} Pick a different number."; exit 1
  elif ping -c 2 -W 1 "$IP" >/dev/null 2>&1; then
    echo -e "${R}Another device is already using $IP.${N} Pick a different number."; exit 1
  fi
fi

# keep extra addresses (e.g. 192.168.8.28) that were added earlier
EXTRA=$(nmcli -g ipv4.addresses connection show "$CON" | tr ',|' '\n\n' | sed 's/ //g' | grep . | grep -v "^$IP/" || true)
ADDRS="$IP/$PFX"; for a in $EXTRA; do ADDRS="$ADDRS,$a"; done

# remember the old settings so we can undo
OLD_M=$(nmcli -g ipv4.method connection show "$CON")
OLD_A=$(nmcli -g ipv4.addresses connection show "$CON" | tr '|' ',' | sed 's/ //g')
OLD_G=$(nmcli -g ipv4.gateway connection show "$CON")
OLD_D=$(nmcli -g ipv4.dns connection show "$CON" | sed 's/ //g')
OLD_I=$(nmcli -g ipv4.ignore-auto-dns connection show "$CON")
echo "$(date '+%F %T') $CON method=$OLD_M addresses=$OLD_A gateway=$OLD_G dns=$OLD_D" >> /etc/pryme/ip-history.log 2>/dev/null || true

undo() {
  echo -e "${Y}Network did not come back — putting the old settings back…${N}"
  nmcli connection modify "$CON" ipv4.method "$OLD_M" ipv4.addresses "$OLD_A" ipv4.gateway "$OLD_G" ipv4.dns "$OLD_D" ipv4.ignore-auto-dns "${OLD_I:-no}"
  nmcli connection up "$CON" >/dev/null 2>&1 || true
  echo "Old settings restored. Nothing changed."; exit 1
}

echo "Applying… (the network blinks for a few seconds)"
nmcli connection modify "$CON" ipv4.method manual ipv4.addresses "$ADDRS" ipv4.gateway "$GW" \
  ipv4.dns "$(echo "$DNS" | tr ' ' ',')" ipv4.ignore-auto-dns yes connection.autoconnect yes
nmcli connection up "$CON" >/dev/null 2>&1 || undo

ok=0; for i in $(seq 1 15); do ping -c 1 -W 1 "$GW" >/dev/null 2>&1 && { ok=1; break; }; sleep 1; done
[ $ok = 1 ] || undo
ip -4 -o addr show dev "$DEV" | grep -q " $IP/" || undo
inet=no; ping -c 1 -W 3 1.1.1.1 >/dev/null 2>&1 && inet=yes

systemctl restart pryme-agent 2>/dev/null || true
echo
echo -e "${G}Done! Your server's address is now always $IP${N}"
ip -4 -o addr show dev "$DEV" | awk '{print "   " $4}'
echo "   Router reachable: yes    Internet: $inet"
echo "   Open Pryme at:  http://$IP     Windows files:  \\\\$IP\\Pryme"
echo -e "${Y}Tip:${N} in your router's settings, reserve $IP for this PC (DHCP reservation) so no phone or TV ever gets it."
