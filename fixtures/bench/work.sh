#!/usr/bin/env bash
# work.sh ROUNDS
# A fixed amount of work of the kinds that a test job does: it computes, writes files, and writes to the Postgres that
# fixtures/demo/setup.sh started. The last line says when it began and ended, in milliseconds.
set -euo pipefail
rounds=$1
dir=${MIDSTEP_FIXTURE_DIR:-/tmp/midstep-fixture}
psql=("$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)/psql" -X -q -A -t -v ON_ERROR_STOP=1 -h "$dir" -U midstep -d postgres)
key=000102030405060708090a0b0c0d0e0f

began=$(date +%s%3N)
"${psql[@]}" -c 'CREATE TABLE IF NOT EXISTS work (round integer, item integer, text text)'
for ((round = 1; round <= rounds; round++)); do
  # The same bytes every time, and not ones that pack well.
  head -c 24M /dev/zero | openssl enc -aes-128-ctr -K "$key" -iv "$key" | gzip -1 | dd of="$dir/work-$((round % 4)).gz" conv=fsync status=none
  sha256sum "$dir/work-$((round % 4)).gz" >"$dir/work.sum"
  "${psql[@]}" -c "INSERT INTO work SELECT $round, item, md5(item::text) FROM generate_series(1, 20000) AS item"
done
rows=$("${psql[@]}" -c 'SELECT count(*) FROM work')
echo "work rounds=$rounds rows=$rows began=$began ended=$(date +%s%3N)"
