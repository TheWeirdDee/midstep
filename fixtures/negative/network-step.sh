#!/bin/bash
# A step that Midstep cannot replay, on purpose. It needs the internet. The original has it, a fork does not, so a
# replay of this step fails even though the step was fine. The report lists it as a limit and not as a failure.
set -euo pipefail
exec 9<>/dev/tcp/example.com/80
printf 'HEAD / HTTP/1.0\r\nHost: example.com\r\n\r\n' >&9
read -r -t 10 status <&9
echo "$status"
[[ $status == HTTP/* ]]
