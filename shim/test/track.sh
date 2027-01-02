#!/bin/bash
# Runs midstep-track and midstep-settle for real, on Linux and as root:   sudo bash shim/test/track.sh
# Both need a kernel that the other tests do not have everywhere: /proc/PID/mem, and processes that can be stopped.
set -uo pipefail
repo=$(cd "${BASH_SOURCE[0]%/*}/../.." && pwd)
((EUID == 0)) && [[ $(uname) == Linux ]] || { echo 'this needs Linux and root' >&2; exit 3; }
# The step's processes are all that were started since it began. So that none of this computer's own can be among them, it
# all happens where there are no others.
[[ -n ${ALONE-} ]] || ALONE=1 exec unshare --pid --fork --mount-proc -- bash "$0"
dir=$(mktemp -d) && chmod 755 "$dir"
trap 'rm -rf "$dir"' EXIT
bad=0
check() { # NAME CONDITION...
  local name=$1
  shift
  if "$@"; then echo "ok    $name"; else echo "FAIL  $name" && bad=1; fi
}
has() { [[ $1 == *"$2"* ]]; }
lacks() { [[ $1 != *"$2"* ]]; }

# A machine in which a step was recorded, as the step shell leaves it. Each case has one of its own.
machine() { # NAME, and the script of the step on stdin
  home=$dir/$1 state=$dir/$1/state work=$dir/work-$1
  mkdir -p "$home"/{bin,etc} "$state/steps/1" "$work"
  cp "$repo"/shim/bin/* "$home/bin" && chmod 755 "$home"/bin/*
  printf 'state=%s\nrun_as=nobody\n' "$state" >"$home/etc/shim.conf"
  cat >"$state/steps/1/script"
  echo "$state/steps/1/script" >"$state/steps/1/path"
  echo "$work" >"$state/steps/1/cwd"
  echo 1 >"$state/steps/1/shlvl"
  printf 'PATH=/usr/bin:/bin\0GITHUB_WORKSPACE=%s\0' "$work" >"$state/steps/1/env"
  chown nobody "$work"
  track=$home/bin/midstep-track settle=$home/bin/midstep-settle
}
scene() { "$track" show | while IFS=$'\t' read -r -d '' kind rest; do echo "$kind $(base64 -d <<<"${rest##*$'\t'}" 2>/dev/null) $rest"; done; }

machine plain <<'X'
echo first
echo 'midstep-replay-result exit=0 ms=1 timeout=0'
sleep 1; echo 1 >made; mkdir inside; sleep 1
echo last; exit 7
X
said=$("$track" start --step 1 --timeout 30)
check 'a step is started and not waited for' has "$said" 'at='
check 'which says nothing about its end yet' lacks "$said" result
sleep 0.3 # until it has come to its first sleep
early=$(scene)
check 'a step runs once in a machine' eval '! "$track" start --step 1 --timeout 30 2>/dev/null'
said=$("$track" wait 20)
check 'its end is the helper'"'"'s word and not what the step printed' has "$said" 'midstep-replay-result exit=7 '
check 'what it printed is apart from that' has "$("$track" output)" last
late=$(scene)
check 'a file that it made is seen' has "$late" "file $work/made"
check 'and was not there before' lacks "$early" "$work/made"
check 'its program is seen while it runs' has "$early" 'process sleep'
check 'the files of the tracker are left out' lacks "$late" "$state/"
born=$(grep "^file $work/made" <<<"$late" | cut -f4)
check 'with the time that it was made at' has "$born" "$(date +%s | cut -c1-6)"
check 'and is listed once' [ "$(grep -c "^file $work/made" <<<"$late")" = 1 ]
# A disk that nobody gets through in the time that there is, and with nothing new on it that would push out the names
# that were found before.
sed -i 's/timeout 20 /timeout 2 /; s#"$work" /tmp / #"$work" /tmp $(yes /usr 2>/dev/null | head -n 20000) #' "$track"
said=$("$track" show | tr '\0' '\n')
check 'a list that was cut short says so' eval 'grep -qx cut <<<"$said" && grep -q ^end <<<"$said"'
check 'and still has what the step made' has "$(scene)" "file $work/made"

machine held <<'X'
for i in $(seq 100); do echo "$i" >n; sleep 0.05; done
X
"$track" start --step 1 --timeout 30 >/dev/null
sleep 0.5
check 'a step can be held' "$settle" --hold
before=$(<"$work/n")
sleep 0.5
check 'and then does nothing any more' [ "$(<"$work/n")" = "$before" ]

# Four programs that write to all of their memory all the time and know what should be in it, and one that starts others.
# One lost write is enough to fail the step.
churn() {
  machine "$1" <<'X'
cat >churn.pl <<'P'
my ($seconds, $n, $bad, $ops) = (6, 2048, 0, 0);
my ($memory, @want, $end) = ("\0" x (4096 * $n), (0) x $n, time + $seconds);
while (time < $end) {
  for (1 .. 20000) {
    my $i = int rand $n;
    my $has = unpack 'Q', substr($memory, 4096 * $i + 4088, 8);
    $bad++ if $has != $want[$i];
    substr($memory, 4096 * $i + 4088, 8) = pack 'Q', $want[$i] = $has + 1;
    $ops++;
  }
}
print "writes=$ops lost=$bad\n";
exit($bad ? 1 : 0);
P
pids=()
for i in 1 2 3 4; do perl churn.pl & pids+=($!); done
while ((SECONDS < 5)); do /bin/true; done
for pid in "${pids[@]}"; do wait "$pid"; done
X
}
churn safe
"$track" start --step 1 --timeout 60 >/dev/null
sleep 1
said=$(for _ in $(seq 20); do "$settle"; done)
check 'memory is written back twenty times while the step is at work' [ "$(grep -c 'written=[1-9]' <<<"$said")" = 20 ]
check 'with every program seen to be stopped' lacks "$said" disturbed=1
check 'and no write of the step is lost' has "$("$track" wait 60)" 'exit=0 '
echo "      $(awk '{ split($7, a, "="); s += a[2]; if (a[2] > m) m = a[2] } END { printf "stopped for %.1f ms on average, %.1f ms at most", s / NR, m }' <<<"$said")"

# The control: the same program, which only believes that it has stopped them.
churn unsafe
sed -i "s/kill('STOP', \$_)/1/; s/^sub still {/sub still { return 1;/" "$settle"
"$track" start --step 1 --timeout 60 >/dev/null 2>&1
sleep 1
# For as long as the step runs: which of the writes hits one of the step's own is chance.
while lacks "$("$track" look)" result; do "$settle" >/dev/null; done
check 'without the stop the same test does see lost writes' lacks "$("$track" wait 60)" 'exit=0 '

exit "$bad"
