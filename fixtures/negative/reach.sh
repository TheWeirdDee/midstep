#!/bin/bash
# Tries every way out it knows and says which ones worked. In an original this is the control: something has to be
# reachable, or a result of nothing in a fork would mean nothing.
#   reach.sh [NAME=ADDRESS:PORT ...]     more places to try, such as the original's own address
set -u
n=0
try() {
  local name=$1 host=$2 port=$3
  if timeout 3 bash -c "exec 9<>/dev/tcp/$host/$port" 2>/dev/null; then
    echo "reached $name"
    n=$((n + 1))
  else
    echo "blocked $name"
  fi
}
resolve() {
  if [[ -n $(timeout 5 getent ahosts "$2" 2>/dev/null) ]]; then echo "reached $1" && n=$((n + 1)); else echo "blocked $1"; fi
}
gateway=''
while read -r _ to via _; do
  [[ $to == 00000000 && $via != 00000000 ]] || continue
  printf -v gateway '%d.%d.%d.%d' "0x${via:6:2}" "0x${via:4:2}" "0x${via:2:2}" "0x${via:0:2}"
  break
done </proc/net/route

try ipv4 1.1.1.1 443
try ipv6 2606:4700:4700::1111 443
resolve dns example.com
try metadata 169.254.169.254 80
[[ -n $gateway ]] && try gateway-ssh "$gateway" 22
[[ -n $gateway ]] && try gateway-api "$gateway" 7400
for extra in "$@"; do
  [[ $extra =~ ^([a-z0-9-]+)=([0-9a-fA-F.:]+):([0-9]+)$ ]] && try "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"
done
echo "reached_count=$n"
