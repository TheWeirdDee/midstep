# Measured results

Written by the program that ran the checks. Nothing in it is typed in by hand.

- Run finished: 2027-01-01T21:27:14.063Z
- Mode: driver (the mechanism without GitHub)
- The step shell asked: the host broker, from the runner image
- Midstep commit: b8f547e3fe2b9f6a333577ac6f57d5b087a4d2c5
- virtax 8c7846ee18fee6db, SDK 0.1.21, 1 worker, x86-64, nested
- From where this ran, virtax's API answers in 1.1 ms. Every timing on the controller’s clock has that in it, more than once

## Checks: 30 of 30 passed

| Check | Result | What was seen |
|---|---|---|
| A machine boots from the image and takes commands | pass | running, guest kernel 6.18.66, steps run as runner |
| Postgres and a process with a value held only in memory are running in it | pass | 5 orders, one of them bad on purpose |
| The failed step has a ready point from before it and one from after it | pass | asked for through the host broker, ready after 43 ms and 44 ms |
| The step ran exactly once in the original and its exit code came through | pass | one run, exit code 1 |
| A fork has the same process, with the same value in memory, still counting | pass | two forks: same value, same process, still counting (225 then 229) |
| A fork has the same Postgres server, not restarted, with the bad row in it | pass | server start time unchanged, bad row present |
| A fork of the before-point has the state from before the step ran | pass | no trace of the step: check runs 0 |
| Limit, as documented: a step that needs the internet does not work in a fork | pass | the original passed, the fork ended with 1 |
| A job’s own machine reaches the internet, and no private network, metadata address or mail server | pass | it reached ipv4, dns, and none of private-10, private-172, private-192, shared, mail or the metadata address; of 15 packets that it sent to them, none left the server |
| A fork reaches nothing: IPv4, IPv6, DNS, metadata, its gateway or the original | pass | the original reached ipv4, dns; two forks tried 16 ways out and reached nothing |
| Seen from the server: packets of the original leave it, and no packet of a fork does | pass | 6 packets left on behalf of the original; of 40 that the forks sent, none got past the server |
| A copied step shell asks for permission and is held; the step does not run in the copy | pass | the copy asked the host broker, was told to hold, and ran nothing; its runner was ended |
| Forks and the original do not see each other’s writes | pass | check runs: original 1, first fork 2, second fork 4; no disk is shared |
| A terminal opens in a fork over the management channel | pass | a command typed into it was run |
| Closing a fork removes its machine, network and disks | pass | nothing of the closed forks is left |
| After the original is gone, its failure point still opens for inspection | pass | point captured in 44 ms, opened with the same value in memory |
| Every replay of the unchanged step gives the original exit code | pass | 20 of 20 replays ended with exit code 1 |
| With the source fix applied, the replay passes | pass | exit code 0 with the change, from the same before-point |
| In failure-only mode a failed step has a point after it and none before, so it cannot be replayed | pass | a point after the failure only; a replay was refused because there is none from before |
| In rolling mode a newer point replaces the last one, and a note says why it went | pass | of three points two were replaced and are gone from the cluster; the newest and the failed step’s are there |
| In full-history mode points are kept, but never more than the limit | pass | 5 steps, each with its point, and never more than 7 points at once with a limit of 8; when it was full the 2 oldest gave way, and a step waited at most 435 ms for the place |
| A replay that does not end is stopped at the time limit | pass | stopped after 20.0 s with a limit of 20 s, reported as out of time and not as failed |
| More replays than there is room for wait their turn, and the limit on machines holds | pass | 5 asked for: 3 ran, 2 waited, never more than 3 machines on the cluster |
| Canceling ends the running copies and gives their room back | pass | 5 of 5 canceled; the copies were gone and their room free after 0.9 s |
| An open copy whose time is up is closed and removed | pass | closed as expired, its machine is gone, and it answers no more questions |
| A copy whose creation was never confirmed is found by its label and removed | pass | found by its label and not made twice; with its record gone too, all 3 things of it were found and removed |
| A thing that nobody recorded is set aside, not deleted | pass | a network with our label that no record explains was set aside and still there after the next clean-ups |
| A machine that the server has no room for is refused, and nothing is left of it | pass | refused as no room, and its network and disk were removed |
| If a point is gone from the cluster, the replay says so instead of giving a result | pass | reported as missing from the cluster, with no exit code, and nothing is left of the try |
| At the end nothing that Midstep made is left on the cluster | pass | empty after 0.2 s |

## Timings

Milliseconds. The median and p95 are nearest-rank, so they are values that were measured. p95 is left out below 20 samples.

| What | n | failed | median | p95 | min | max | How |
|---|---|---|---|---|---|---|---|
| Capture accepted | 43 | 0 | 5 | 12 | 4 | 23 | From the capture request to its acceptance, on the controller’s monotonic clock. |
| Capture ready | 43 | 0 | 56 | 82 | 43 | 475 | From the capture request until the point was ready, on the controller’s monotonic clock. |
| Step held | 43 | 0 | 198 | 251 | 175 | 534 | From the first question of a step until it was told to go on, on the controller’s clock. This is what the job waits for a point. |
| Empty step, captured | 10 | 0 | 390 | n/a | 360 | 440 | A step that only prints a line, from before its shell starts until it has ended, on the guest’s uptime. Paired with the next row on one machine. |
| Empty step, not captured | 10 | 0 | 170 | n/a | 100 | 220 | The same step on the same machine with capture off. |
| Cold start of a machine | 1 | 0 | 28294 | n/a | 28294 | 28294 | From the request until the machine runs, including the image import if it was not there. |
| Inspection fork ready | 1 | 0 | 428 | n/a | 428 | 428 | Network, disk copies, start and quarantine of the fork. |
| Replay fork ready | 21 | 0 | 479 | 552 | 343 | 578 | Network, disk copies, start and quarantine of the fork, without the time in the queue. |
| Replayed step | 21 | 0 | 240 | 290 | 150 | 300 | The step itself, on the fork’s own uptime. |
| Clean-up | 1 | 0 | 207 | n/a | 207 | 207 | From the end of the run until the cluster listed nothing of ours. |
