# Reliability

What happens when something goes wrong in the middle of a job. Everything in the first table was tried on 26 and 27 December 2026 on the live server, with real jobs of GitHub Actions. The links lead to those jobs.

## Tried on the live server

| What was done                                                                            | What happened                                                                                                                                          | Job                                                                                                                                                            |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A workflow that is not enrolled asked for a Midstep runner                               | It was refused, twice, with an entry in the audit log each time. No machine was started, and GitHub kept the job in its queue until it was canceled    | [52008171128](https://github.com/TheWeirdDee/midstep/actions/runs/52008171128)                                                                                 |
| The controller was killed (`kill -9`) while the point after a failed step was being made | systemd started it again after 4 seconds. The step waited 15.8 seconds longer, there was one point and not two, and GitHub got the step's own result   | [52008481038](https://github.com/TheWeirdDee/midstep/actions/runs/52008481038)                                                                                 |
| GitHub was asked to deliver three events again                                           | Each was answered as a duplicate. No job was started twice                                                                                             | [52008481038](https://github.com/TheWeirdDee/midstep/actions/runs/52008481038)                                                                                 |
| Two jobs at once                                                                         | Each had a machine, points and copies of its own. All checks passed for both                                                                           | [52010531552](https://github.com/TheWeirdDee/midstep/actions/runs/52010531552), [52010527355](https://github.com/TheWeirdDee/midstep/actions/runs/52010527355) |
| A job was canceled on GitHub while a step ran                                            | It ended as canceled here too. Its machine and its three points were removed                                                                           | [52010834778](https://github.com/TheWeirdDee/midstep/actions/runs/52010834778)                                                                                 |
| The whole server was restarted while a job ran                                           | The job was ended here with the reason, within two minutes, and the next job got a machine. The job itself is lost, as with any runner that disappears | [52011845753](https://github.com/TheWeirdDee/midstep/actions/runs/52011845753)                                                                                 |
| The controller was killed while ten replays ran                                          | systemd started it again. Two replays had ended before, eight ended afterwards, each with the step's own exit code. No copy was left                   | [52081550574](https://github.com/TheWeirdDee/midstep/actions/runs/52081550574)                                                                                 |
| The points of a job were kept for one hour                                               | They were deleted at that time. A copy and a replay asked for afterwards were refused: "The retention period ended."                                   | [52010531552](https://github.com/TheWeirdDee/midstep/actions/runs/52010531552)                                                                                 |
| The controller was allowed two points, and earlier failed jobs already held more         | Each step went on after about 0.05 seconds without a point, and GitHub got the step's own result. The points of the earlier jobs stayed                | [52081447046](https://github.com/TheWeirdDee/midstep/actions/runs/52081447046)                                                                                 |
| 40 jobs came at once, for one machine at a time                                          | At first 28 ran and the last 12 were given up after 30 minutes in the queue. With a longer limit all 40 ran, and none failed                           | [52013065519](https://github.com/TheWeirdDee/midstep/actions/runs/52013065519), [52074465809](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809) |

## What these found

- **Something of the step shell stayed alive in one copy.** The program that ends the copied runner looked for it once. A process that was just being started could slip through. It now stops what it finds, looks again, and only then ends everything. The container test has a case that fails with the old program every time.
- **A job whose machine was gone kept its place for up to 30 minutes.** After a restart, virtax starts the machines again that were running, so Midstep took the job for one that still ran. A machine now knows that it was started before and stops, and the controller ends the job.
- **A step waited for the clean-up of other machines.** Our first [comparison of whole jobs](https://github.com/TheWeirdDee/midstep/actions/runs/52013065519) showed that the first step of a job stood still for 5.8 seconds on average, of which virtax needed about half a second. The controller started captures in the same round of work that also stopped the last job's machine, and stopping one takes seconds. The wait was not in our own numbers either, because the clock started with the capture. A capture now starts when the step asks, and machines are removed next to the rounds. In [the comparison after that](../results/workflow/README.md) a step was held for 1.6 seconds at most, and there is a line for this in every report.
- **Jobs of a long matrix were given up.** See the next section.

## The jobs that did not end as passed or failed

The controller's history on our server has 105 jobs up to version 0.1.0. We removed none of them. 68 passed, 18 failed, and 19 ended in another way:

| Jobs | State                | What it was                                                                                                                                                                                                                                                                                                                                          |
| ---- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 12   | Expired in the queue | Rounds 15 to 20 of [one run of 40 jobs](https://github.com/TheWeirdDee/midstep/actions/runs/52013065519) on 26 December. GitHub put all 40 into the queue within 11 seconds. One machine at a time worked through them, and these 12 had not had their turn after 30 minutes. No machine was started for them, and nothing was wrong with the server |
| 1    | Infrastructure error | [This job](https://github.com/TheWeirdDee/midstep/actions/runs/52011845753) ran while we restarted the whole server on purpose, to see what happens                                                                                                                                                                                                  |
| 6    | Canceled             | Canceled by us on GitHub, also on purpose                                                                                                                                                                                                                                                                                                            |

The 12 showed a mistake in Midstep, which we first only worked around with a longer limit. The time limit counted from the moment a job came, so a job could run out of time behind others that were doing well. It now counts only while no machine is at work. A test puts four jobs of 20 minutes behind each other with a limit of 30 minutes, and fails with the old code.

## Found by reading the code

After version 0.1.0 we looked for what a longer outage would do. These were real mistakes. Each has a test in [recovery.test.ts](../controller/test/recovery.test.ts) that failed before the change. None of them had happened on the live server.

- **A machine that could not be deleted kept its place for ever.** After eight tries the controller set it aside and never tried again, so an outage of the cluster of a few minutes could cost one of the three places until somebody stepped in.
- **One incomplete list from the cluster was enough to give points up.**
- **The controller could lose its lock while it waited for GitHub.** The lock was renewed only between rounds, and a round waited for each answer.
- **An event was dropped after a minute or two without GitHub.** The job then never got a machine.
- **The end of a job was written in two parts.** After a crash between them, the points of a failed step were deleted. They also were when a job's machine was lost after the step had failed.

## Only tried in tests

- **virtax has no room left for a point.** In the tests the step runs without a point and the timeline says why. We did not fill the disk of the live server.
- **The controller's own disk is full.** In the tests it answers GitHub with an error, so that GitHub shows the delivery as failed and it can be sent again.
- **virtax answers a request and the answer is lost.** `make judge` does this on a real cluster for a copy. For all other requests it is a test against the SDK's stand-in.
- **The host broker on more than one worker.** It runs on each and asks its own. Without the broker, and in a lab, [a machine that failed on one worker was opened on another](another-worker.md), 3 times after the power of the first had been cut.
