#!/bin/bash
# Runs midstep-quarantine for real, on Linux and as root:   sudo bash shim/test/quarantine.sh [TIMES]
# A copy wakes up at any point of what its step shell is doing, and that shell starts programs all the time. However that
# falls, nothing of it may be left, and the job's own programs have to live on.
set -uo pipefail
repo=$(cd "${BASH_SOURCE[0]%/*}/../.." && pwd)
((EUID == 0)) && [[ $(uname) == Linux ]] || { echo 'this needs Linux and root' >&2; exit 3; }
# It ends programs by their names, so it must not see any of this computer's own, and what it writes must not stay.
[[ -n ${ALONE-} ]] || ALONE=1 exec unshare --pid --mount --fork --mount-proc -- bash "$0" "$@"
times=${1:-150}
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
cp /etc/machine-id "$dir/machine-id" 2>/dev/null || : >"$dir/machine-id"
mkdir -p /run/midstep
mount -t tmpfs none /run/midstep && mount --bind "$dir/machine-id" /etc/machine-id || { echo 'no mounts here' >&2; exit 3; }

# The step shell while it waits: a question in a shell of its own, with programs below that, again and again.
cat >"$dir/midstep-shell" <<'X'
#!/bin/bash
ask() { answer=$(: | (sleep 0.0"$((RANDOM % 9))"; cat; sleep 30 & wait "$!") & sleep 0.00"$((RANDOM % 9))"; echo wait); }
while :; do ask; done
X
printf '#!/bin/bash\nwhile :; do sleep 0.0%s; done\n' 1 >"$dir/database"
cp /bin/sleep "$dir/Runner.Worker"
chmod +x "$dir"/*
living() { local n=0 s; for s in /proc/[0-9]*/stat; do s=$(<"$s") 2>/dev/null && [[ $s == *"($1) "[!ZX]* ]] && n=$((n + 1)); done; echo "$n"; }

"$dir/database" & database=$!
bad=0
for ((i = 1; i <= times; i++)); do
  "$dir/midstep-shell" >/dev/null 2>&1 & echo "$!" >/run/midstep/shim.pid
  "$dir/Runner.Worker" infinity &
  sleep 0."$((RANDOM % 900 + 100))"e-1
  "$repo/shim/bin/midstep-quarantine" || { bad=$((bad + 1)); pkill -KILL midstep-shell; }
  [[ $(living midstep-shell) == 0 && $(living Runner.Worker) == 0 ]] || { echo "try $i: something lives on" >&2; bad=$((bad + 1)); pkill -KILL midstep-shell; }
done 2>"$dir/said"
kill -0 "$database" 2>/dev/null || { echo 'FAIL  the program of the job was ended too'; bad=$((bad + 1)); }
[[ -e /run/midstep/quarantined ]] || { echo 'FAIL  no mark was left'; bad=$((bad + 1)); }
if ((bad == 0)); then echo "ok    of $times copied shells nothing was left, and the job's own program lives on"; else
  grep -v Killed "$dir/said" | sort | uniq -c | sort -rn | head -5
  echo "FAIL  $bad of $times times"
fi
exit "$((bad > 0))"
