#!/bin/bash
# keeper.sh DIR
# Holds a random value in this process and nowhere else, and counts up all the time. If a copy of the machine gives the
# same value, from a process with the same id and start time, then the memory was copied: there is no file to read it from.
set -u
cd "$1" || exit 1
rm -f ask answer
mkfifo -m 0600 ask answer
exec 3<>ask 4<>answer
read -r nonce < <(od -An -N16 -tx1 /dev/urandom | tr -d ' \n' && echo)
count=0
echo "$$" >keeper.pid
while :; do
  # The question is a token, sent back so that an old answer is not taken for a new one.
  if read -r -t 0.1 token <&3; then echo "$nonce $count $token" >&4; fi
  count=$((count + 1))
done
