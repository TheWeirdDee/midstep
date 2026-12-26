# Measured results

Written by the program that ran the checks. Nothing in it is typed in by hand.

- Run finished: 2026-12-26T11:32:23.357Z
- Mode: github (a real GitHub job)
- The job: https://github.com/TheWeirdDee/midstep/actions/runs/51941316669/job/160592335554 (attempt 1, commit 4b5450032370a8ca78ee99f080c5513d6e4f03f6)
- The step shell asked: the host broker, from the runner image
- Midstep commit: 4b5450032370a8ca78ee99f080c5513d6e4f03f6
- virtax 8c7846ee18fee6db, SDK 0.1.21, 1 worker, x86-64, nested
- From where this ran, virtax's API answers in 1.1 ms. Every timing on the controller’s clock has that in it, more than once

## Checks: 16 of 16 passed

| Check | Result | What was seen |
|---|---|---|
| GitHub says that the job failed, at one step, after the others succeeded | pass | failure at step 5, after 4 steps that succeeded |
| The runner that GitHub gave the job to is the machine that Midstep started for it | pass | the same runner name and number on both sides; it was registered for this one job |
| The failed step has a ready point from before it and one from after it | pass | ready after 121 ms and 66 ms |
| The step ran once, and GitHub got its own exit code | pass | the database counted one run; exit code 1 in GitHub’s log and in Midstep’s record |
| With the original gone, a copy has the process that the job started, with the same value in memory | pass | the original is gone; same process number and start time as in the job’s log, the value has the hash printed there, and it counts on |
| The copy has the job’s Postgres server, not restarted, with the bad row in it | pass | server start time as in the job’s log, bad row present |
| The copy’s workspace is at the commit that GitHub ran | pass | at 4b5450032370 |
| A database query typed into a terminal in the copy is answered, and the ticket for it works once | pass | the bad order came back; the second use of the ticket was refused |
| No program of GitHub’s runner is alive in the copy, and no step shell | pass | none among 14 processes; what the job started is there: Postgres and the keeper |
| The original reached GitHub, and a copy reaches nothing | pass | the original fetched the commit from GitHub; two copies tried 12 ways out and reached nothing |
| Seen from the server: no packet of a copy leaves it | pass | of 68 packets that the copies sent, none got past the server |
| Two copies share no machine, network or disk, and do not see each other’s writes | pass | after a write in one: 2 runs there, 1 in the other, and 1 in a third made afterwards from the same point |
| Every replay of the unchanged step ends as the step did on GitHub | pass | 20 of 20 ended with exit code 1 and named the same order |
| With the source fix applied, the replay passes | pass | exit code 0 with the change, from the same before-point; the job on GitHub stays failed |
| Nothing of the copies is left on the cluster | pass | 24 copies were made, and no machine, network or disk of them is there |
| GitHub’s record of the job is the same as before all of this | pass | conclusion, attempt, runner and all 8 steps are the same, as are the 3 checks on the commit that had ended; the one that Midstep adds is neutral |

## Timings

Milliseconds. The median and p95 are nearest-rank, so they are values that were measured. p95 is left out below 20 samples.

| What | n | failed | median | p95 | min | max | How |
|---|---|---|---|---|---|---|---|
| Capture accepted | 3 | 0 | 10 | n/a | 7 | 10 | From the capture request to its acceptance, on the controller’s monotonic clock. |
| Capture ready | 3 | 0 | 121 | n/a | 66 | 450 | From the capture request until the point was ready, on the controller’s monotonic clock. The step waits for this. |
| Cold start of a GitHub runner | 1 | 0 | 4627 | n/a | 4627 | 4627 | From the request until the runner had its registration. |
| Inspection fork ready | 6 | 0 | 429 | n/a | 416 | 663 | Network, disk copies, start and quarantine of the fork. |
| Replay fork ready | 27 | 0 | 790 | 1066 | 398 | 1081 | Network, disk copies, start and quarantine of the fork, without the time in the queue. |
| Replayed step | 27 | 0 | 260 | 390 | 140 | 420 | The step itself, on the fork’s own uptime. |
| The whole job, for comparison | 1 | 0 | 11000 | n/a | 11000 | 11000 | From the start of its first step to the end of its last, by GitHub’s clock, which counts whole seconds. |
