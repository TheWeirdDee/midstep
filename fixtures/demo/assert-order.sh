#!/usr/bin/env bash
# The step that fails. It records that it ran, checks the orders, and fails if check-orders.sql finds any.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
dir=${MIDSTEP_FIXTURE_DIR:-/tmp/midstep-fixture}
psql=("$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)/psql" -X -q -A -t -v ON_ERROR_STOP=1 -h "$dir" -U midstep -d postgres)

"${psql[@]}" -c 'INSERT INTO check_runs DEFAULT VALUES'
bad=$("${psql[@]}" -f "$here/check-orders.sql")
if [[ -n $bad ]]; then
  echo 'These orders are not valid (id|kind|amount_cents):'
  echo "$bad"
  exit 1
fi
echo 'All orders are valid.'
