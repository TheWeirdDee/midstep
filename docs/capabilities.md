# Evidence

Midstep separates what it is built to do from what has been seen to work on a real virtax cluster.

The mechanism was shown live on one server on 26 December 2026, on virtax build `8c7846ee18fee6db`. The recorded runs are newer. [The real GitHub job](../results/github/README.md) and the driver [with a stock Postgres image](../results/README.md) are of 30 December, with commit `7006934`. The driver [with the runner image and the host broker](../results/broker/README.md) is of 1 January 2027, with commit `b8f547e`.

A job of [another repository](../results/independent/README.md), with a service of its own and none of the demo, was looked at on the same day: the failed machine was opened, and the step ran again unchanged and with a later commit. The table below does not count it, because it was not done by one of the two programs that write the evidence.

Three more things were shown on 2 January 2027 by commands of their own, and the table does not count them either: [that a copy is not always like its original](cold-copies.md), [the search for the moment](onset.md) at which a flaky step was lost, and [a failed machine that opens on another worker](another-worker.md). The last one, and the patch for the first, were shown in a lab and not on the live server.

## What each part has now

| Part                                                   | Without a cluster         | Shown live | What was seen, or what is missing                                                                                                                         | Needed for                   |
| ------------------------------------------------------ | ------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Boot a runner machine from an OCI image                | Tested against a stand-in | Yes        | It booted from both images and took commands                                                                                                              | Points, GitHub jobs          |
| Capture a point and wait until it is durable           | Tested against a stand-in | Yes        | A point before and after the failing step, and the step ran once                                                                                          | Points, GitHub jobs          |
| Process memory and Postgres survive in a fork          | Documented                | Yes        | The same process with a value that is in no file, and the same Postgres server, in two forks                                                              | Inspection, replay           |
| A fork can send nothing out from its first instruction | Tested against a stand-in | Yes        | Seen from inside: the original reached the internet, two forks reached nothing. Seen from the server: packets of the original left it, and none of a fork | Inspection, replay, terminal |
| A copied runner is held at the barrier                 | Tested against a stand-in | Yes        | A copied step shell woke up, asked the host broker, was told to hold and ran nothing. In copies of the real job, no program of GitHub's runner was alive  | Inspection, replay, terminal |
| Everything Midstep made can be found and removed       | Tested against a stand-in | Yes        | Closed forks left nothing, a copy whose record was lost was found by its label, and the cluster was empty after each run                                  | Inspection, replay           |
| Interactive terminal over the management channel       | Compiles                  | Yes        | A command typed into a fork was run                                                                                                                       | Terminal                     |
| The step shell keeps GitHub semantics                  | Tested against a stand-in | Yes        | In the real job the step ran once, and GitHub got its own exit code. Signals and the environment are tested with real processes outside a cluster         | –                            |
| Just-in-time runner registration                       | Documented                | Yes        | GitHub gave the job to the runner that was registered for it, and to no other                                                                             | –                            |
| Docker service containers inside a captured machine    | Not tried                 | No         | –                                                                                                                                                         | –                            |

"Without a cluster" says what our own tests establish:

| Level                     | What it means                                                              |
| ------------------------- | -------------------------------------------------------------------------- |
| Documented                | virtax's documentation says so                                             |
| Compiles                  | Our code compiles against the types of the real SDK                        |
| Tested against a stand-in | Our tests cover it, with a fake cluster or with real processes outside one |

A test holds this page to the code and to the recorded results: a part says "Yes" only if every check for it passed in both runs of the driver, or in the run of the real job if only that can show it.

## Evidence is a switch

This is not only a list. The controller keeps inspection, replay and the terminal off until each part they need has been shown live on the cluster it is connected to. `make judge` shows them. The evidence belongs to one virtax build, so an upgrade switches them off again. No setting overrides this.

`GET /api/status` gives the current state of a running controller, and its web app shows it under **Evidence**.
