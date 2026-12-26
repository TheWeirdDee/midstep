#!/usr/bin/env bash
# Starts what the demo needs and leaves it running: a Postgres of its own, filled with made-up orders, and a process
# that holds a random value in memory and nowhere else. Needs no root, no Docker and no network.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
dir=${MIDSTEP_FIXTURE_DIR:-/tmp/midstep-fixture}
bin=$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)

rm -rf "$dir"
mkdir -p "$dir"
chmod 0700 "$dir"
# Anybody who can reach the socket is trusted. Only the owner of this directory can.
"$bin/initdb" -D "$dir/data" -U midstep --auth=trust --locale=C --encoding=UTF8 >"$dir/initdb.log"
"$bin/pg_ctl" -D "$dir/data" -l "$dir/postgres.log" -w -o "-c listen_addresses='' -c unix_socket_directories='$dir' -c fsync=on" start >/dev/null
"$bin/psql" -X -q -v ON_ERROR_STOP=1 -h "$dir" -U midstep -d postgres -f "$here/seed.sql"

setsid "$here/keeper.sh" "$dir" </dev/null >"$dir/keeper.log" 2>&1 &
for ((i = 0; i < 50; i++)); do [[ -s $dir/keeper.pid ]] && break; sleep 0.1; done
[[ -s $dir/keeper.pid ]] || { echo 'the keeper did not start' >&2; exit 1; }
echo "postgres and the keeper are up"

# For the log of the job, so that a copy can be compared with the original after that is gone. The value in memory is
# only there as a hash: it still is in no file.
facts=$(bash "$here/nonce" && bash "$here/orders")
echo "memory_sha256=$(sed -n 's/^nonce=//p' <<<"$facts" | tr -d '\n' | sha256sum | cut -d' ' -f1)"
grep -E '^(keeper|postgres_started)=' <<<"$facts"
