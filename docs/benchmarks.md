# How results are measured

There are four recorded sets of numbers, all from one nested server with the controller on the same machine:

- [with a stock Postgres image](../results/README.md), which anybody with a cluster can repeat;
- [with the runner image and the host broker](../results/broker/README.md), which is the way a GitHub job goes;
- [of a real GitHub job](../results/github/README.md), which GitHub started and Midstep ran;
- [of whole GitHub jobs with and without points](../results/workflow/README.md).

The first two are the driver's, and have no GitHub in them. They are never mixed with the other two.

The records of [copies against their original](../results/cold/README.md), of [searches for a known moment](../results/onset/README.md) and of [copies on another worker](../results/portable/README.md) are separate again. Much of them is from a lab, a virtual machine inside that server, so their times are compared only with each other.

## Where numbers come from

`make judge`, `make test-live` and the controller write every timing to a database as it is taken. The report is made from that database by a program. Nobody types a number, and a timing that was not taken is missing from the report.

- **Median and p95** are nearest-rank, so each is a value that was measured. p95 is left out below 20 samples.
- **Failures** are counted next to the samples and are not part of the median.
- Each report names the virtax build, the SDK, the number of workers, the processor architecture and the commit of Midstep. It says whether the server is nested or bare metal only if the person who ran it said so in `MIDSTEP_HOST_VIRTUALIZATION`.
- Each report says how long virtax's API took to answer from where the controller ran. Our first run came through a tunnel from another continent, and a point took 865 ms instead of about 50. That was the tunnel, not virtax.
- A new run of the driver starts with an empty database, so timings of two servers are never mixed. The report of a real job has only that job's timings.
- The driver also makes things go wrong on purpose, such as a replay that never ends. Those are checks, and their timings are left out.

## What is timed

| Timing                          | From                           | To                              | Clock                |
| ------------------------------- | ------------------------------ | ------------------------------- | -------------------- |
| Capture accepted                | The capture request            | virtax's answer                 | Controller           |
| Capture ready                   | The capture request            | The point is ready              | Controller           |
| Step held                       | The step's first question      | It is told to go on             | Controller           |
| Empty step, captured and not    | Before the step's shell starts | The shell has ended             | The machine's uptime |
| Inspection or replay copy ready | The request for its network    | The copied runner is stopped    | Controller           |
| Replayed step                   | The step starts                | The step ends                   | The copy's uptime    |
| Cold start of a GitHub runner   | A runner is asked for          | The runner has its registration | Controller           |
| Clean-up                        | The end of the run             | virtax lists nothing of ours    | Controller           |

"Capture ready" is virtax's time and "Step held" is what the job waits. The second also has the way to the controller and back, any wait for room, and the time until the step asks again.

The empty step is measured in pairs on one machine, with capture on and off, in alternating order. The difference is what a point adds to a step.

## Whole jobs, with and without points

[midstep-compare.yml](../.github/workflows/midstep-compare.yml) runs the same job many times on GitHub. In each round one job uses Midstep's step shell and one uses GitHub's own `bash`. Everything else is the same: the runner image, the size of the machine, the commands. Which of the two goes first changes from round to round, and one job runs at a time.

The job starts Postgres and the keeper and then does the same small piece of work 1, 8 and 30 times, in three steps. The work is a mix of what a build does: processor time, many small files, and rows written to Postgres.

- **The whole job** is measured from the first to the last line of its log on GitHub, which has finer times than GitHub's own summary.
- **A step** is measured from its start to the start of the next, so the wait for a point is in it. The work also times itself, without the wait. If a point made the machine slower afterwards, that would show there.
- **The difference** is taken inside each round and then the median of those differences, because the server is not equally fast all the time.
- **What the server used** is sampled once a second while the jobs run.

```sh
npm run compare -- sample             # on the server, while the jobs run
npm run compare -- report --run ID    # afterwards; writes results/workflow
```

The time in which GitHub finds a runner for a job is not in these numbers. A machine that Midstep starts for a job needs a few seconds for that, with points or without. The report of the real job has it as "Cold start of a GitHub runner".

## The same code on a busy server

We ran the driver twice on 27 December with one commit (`4a0e682`). The first time, others kept the computer below our server busy. These are the medians of both, in milliseconds:

| Timing            | Stock image, busy | Stock image, quiet | Runner image and broker, busy | Runner image and broker, quiet |
| ----------------- | ----------------- | ------------------ | ----------------------------- | ------------------------------ |
| Capture ready     | 282               | 63                 | 270                           | 58                             |
| Step held         | 864               | 421                | 518                           | 194                            |
| Replay fork ready | 1122              | 486                | 1146                          | 447                            |
| Replayed step     | 540               | 270                | 530                           | 210                            |

All 29 checks that there were then passed all four times. The two runs in `results` are newer: the one with the stock image is of 30 December, with commit `7006934` and 30 checks, and the one with the runner image is of 1 January 2027, with commit `b8f547e` and 30 checks. Their timings are close to the quiet ones here. Older reports are in [results/history](../results/history).

## What the checks look at

The driver uses two values that are in no file. One is a random value held only in the memory of a process, which also counts upwards. The other is the start time of a Postgres server. A copy that gives back the same value from the same process, and the same start time, was made from memory and not started again.

Isolation is tested from inside a copy, and first from the original, where the same test has to reach something. A test that could not reach anything anywhere would prove nothing.

With `--packets` it is also seen from outside. The server's own network devices are watched while the original and its copies try to get out. Packets of the original have to appear on the way out, and none of a copy may. The recorded runs were made this way.

For a real job there is a third witness: GitHub. The job's first step prints a hash of the value in memory, the number and start time of the process, and the start time of Postgres into its log. The checks fetch that log from GitHub and compare it with what a copy says, long after the original is gone.

## What these results do not show

- Behaviour of larger jobs. The demo job takes about 10 seconds and the jobs of the comparison less than a minute, in machines with 4 GB of memory. A job that changes much more memory between two steps has larger points.
- Why copies of the real job take longer to be ready than the driver's. They also hold GitHub's runner, which has to be ended first, but that part was not timed on its own.
- Timings with many jobs at once. One job ran at a time while these were taken. That two jobs at once do not disturb each other is a [separate test](reliability.md).
- Other servers. A nested machine is slower than bare metal.
- A quiet server. Ours is a virtual machine on a computer that others use too. Linux counts the processor time that they take from it ("steal"). On the morning of 27 December that was over 1,100 processor seconds within 23 minutes, and then almost none. The comparison of whole jobs ended just before we began to count. Most of its later rounds took almost twice as long as the first ones, captured or not, which looks like the same thing. That is why each captured job is compared with the other one of its round. An [older record of the real job](../results/history/2026-12-27-2006-140223d-github/README.md) is of the end of that time, and its timings are higher than those of the present one.
