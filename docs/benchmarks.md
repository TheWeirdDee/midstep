# How results are measured

There are two recorded runs, both on one nested server with the controller on the same machine: [with a stock Postgres image](../results/README.md), which anybody with a cluster can repeat, and [with the runner image and the host broker](../results/broker/README.md), which is the way a GitHub job goes.

## Where numbers come from

`make judge` and `make test-live` write every timing to a database as it is taken. The report is made from that database by a program. Nobody types a number, and a timing that was not taken is missing from the report.

- **Median and p95** are nearest-rank, so each is a value that was measured. p95 is left out below 20 samples.
- **Failures** are counted next to the samples and are not part of the median.
- Each report names the virtax build, the SDK, the number of workers, the processor architecture and the commit of Midstep. It says whether the server is nested or bare metal only if the person who ran it said so in `MIDSTEP_HOST_VIRTUALIZATION`.
- Each report says how long virtax's API took to answer from where the controller ran. Our first run came through a tunnel from another continent, and a point took 865 ms instead of about 50. That was the tunnel, not virtax.
- A new run starts with an empty database, so timings of two servers are never mixed.

## What is timed

| Timing                          | From                           | To                           | Clock                |
| ------------------------------- | ------------------------------ | ---------------------------- | -------------------- |
| Capture accepted                | The capture request            | virtax's answer              | Controller           |
| Capture ready                   | The capture request            | The point is ready           | Controller           |
| Empty step, captured and not    | Before the step's shell starts | The shell has ended          | The machine's uptime |
| Inspection or replay copy ready | The request for its network    | The copied runner is stopped | Controller           |
| Replayed step                   | The step starts                | The step ends                | The copy's uptime    |
| Clean-up                        | The end of the run             | virtax lists nothing of ours | Controller           |

The empty step is measured in pairs on one machine, with capture on and off, in alternating order. The difference is what a point adds to a step.

## What the checks look at

The driver uses two values that are in no file. One is a random value held only in the memory of a process, which also counts upwards. The other is the start time of a Postgres server. A copy that gives back the same value from the same process, and the same start time, was made from memory and not started again.

Isolation is tested from inside a copy, and first from the original, where the same test has to reach something. A test that could not reach anything anywhere would prove nothing.

## What these results do not show

- Behaviour of real, larger jobs. The demo job is small.
- Anything about GitHub. `make judge` runs without it, and its report says "driver".
- Other servers. A nested machine is slower than bare metal.
