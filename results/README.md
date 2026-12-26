# Measured results

Written by `make results` from a recorded run. Nothing in it is typed in by hand.

- Run finished: 2026-12-26T06:55:48.561Z
- Mode: driver (the mechanism without GitHub)
- The step shell asked: over the management channel, from a stock image
- Midstep commit: a6b74ef6c3933c4367fc674c92e203e74aed84cc
- virtax 8c7846ee18fee6db, SDK 0.1.21, 1 worker, x86-64, nested

## Checks: 17 of 17 passed

| Check | Result | What was seen |
|---|---|---|
| A machine boots from the image and takes commands | pass | running, guest kernel 6.18.66, steps run as postgres |
| Postgres and a process with a value held only in memory are running in it | pass | 5 orders, one of them bad on purpose |
| The failed step has a ready point from before it and one from after it | pass | ready after 955 ms and 915 ms |
| The step ran exactly once in the original and its exit code came through | pass | one run, exit code 1 |
| A fork has the same process, with the same value in memory, still counting | pass | two forks: same value, same process, still counting (1945 then 1958) |
| A fork has the same Postgres server, not restarted, with the bad row in it | pass | server start time unchanged, bad row present |
| A fork of the before-point has the state from before the step ran | pass | no trace of the step: check runs 0 |
| Limit, as documented: a step that needs the internet does not work in a fork | pass | the original passed, the fork ended with 1 |
| A fork reaches nothing: IPv4, IPv6, DNS, metadata, its gateway or the original | pass | the original reached ipv4, dns; the forks reached nothing. Seen from inside, not from a packet capture |
| A copied step shell asks for permission and is held; the step does not run in the copy | pass | the copy asked, was told to hold, and ran nothing |
| Forks and the original do not see each other’s writes | pass | check runs: original 1, first fork 2, second fork 4; no disk is shared |
| A terminal opens in a fork over the management channel | pass | a command typed into it was run |
| Closing a fork removes its machine, network and disks | pass | nothing of the closed forks is left |
| After the original is gone, its failure point still opens for inspection | pass | point captured in 915 ms, opened with the same value in memory |
| Every replay of the unchanged step gives the original exit code | pass | 3 of 3 replays ended with exit code 1 |
| With the source fix applied, the replay passes | pass | exit code 0 with the change, from the same before-point |
| At the end nothing that Midstep made is left on the cluster | pass | empty after 5.0 s |

## Timings

Milliseconds. The median and p95 are nearest-rank, so they are values that were measured. p95 is left out below 20 samples.

| What | n | failed | median | p95 | min | max | How |
|---|---|---|---|---|---|---|---|
| Capture accepted | 38 | 0 | 263 | 330 | 176 | 363 | From the capture request to its acceptance, on the controller’s monotonic clock. |
| Capture ready | 38 | 0 | 865 | 955 | 596 | 976 | From the capture request until the point was ready, on the controller’s monotonic clock. The step waits for this. |
| Empty step, captured | 5 | 0 | 3580 | n/a | 3400 | 4440 | A step that only prints a line, from before its shell starts until it has ended, on the guest’s uptime. Paired with the next row on one machine. |
| Empty step, not captured | 5 | 0 | 1660 | n/a | 1310 | 1940 | The same step on the same machine with capture off. |
| Cold start of a machine | 1 | 0 | 29143 | n/a | 29143 | 29143 | From the request until the machine runs, including the image import if it was not there. |
| Inspection fork ready | 1 | 0 | 2304 | n/a | 2304 | 2304 | Network, disk copies, start and quarantine of the fork. |
| Replay fork ready | 4 | 0 | 3244 | n/a | 3077 | 3497 | Network, disk copies, start and quarantine of the fork, without the time in the queue. |
| Replayed step | 4 | 0 | 210 | n/a | 170 | 240 | The step itself, on the fork’s own uptime. |
| Clean-up | 1 | 0 | 5023 | n/a | 5023 | 5023 | From the end of the run until the cluster listed nothing of ours. |
