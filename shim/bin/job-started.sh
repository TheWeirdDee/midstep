#!/bin/bash
# The runner runs this before the first step of its job, and gives the job up if it fails.
#
# GitHub hands a waiting runner to any queued job whose labels match. On a repository that takes pull requests, that
# can be a job somebody outside wrote. The controller only asks for a runner for a trusted run, but it cannot say which
# job will get it. So the runner looks for itself, before anything of the job has run.
home=${BASH_SOURCE[0]%/*}
events=''
while IFS='=' read -r key value; do [[ $key == events ]] && events=$value; done <"$home/../etc/shim.conf"
if [[ " $events " != *" ${GITHUB_EVENT_NAME:-none} "* ]]; then
  echo "Midstep does not run jobs started by '${GITHUB_EVENT_NAME:-an unknown event}'."
  exit 1
fi
"$home/midstep-job-event" job-started
exit 0
