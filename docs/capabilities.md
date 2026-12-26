# Evidence

Midstep separates what it is built to do from what has been seen to work on a real virtax cluster.

The mechanism was shown live on one server on 26 December 2026, on virtax build `8c7846ee18fee6db`. The recorded runs are in [results/](../results/README.md): one with a stock Postgres image, and [one with the runner image and the host broker](../results/broker/README.md). **No real GitHub job has run on it yet.**

## What each part has now

| Part                                                   | Without a cluster         | Shown live | What was seen, or what is missing                                                                                      | Needed for                   |
| ------------------------------------------------------ | ------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Boot a runner machine from an OCI image                | Tested against a stand-in | Yes        | It booted from both images and took commands                                                                           | Points, GitHub jobs          |
| Capture a point and wait until it is durable           | Tested against a stand-in | Yes        | A point before and after the failing step, and the step ran once                                                       | Points, GitHub jobs          |
| Process memory and Postgres survive in a fork          | Documented                | Yes        | The same process with a value that is in no file, and the same Postgres server, in two forks                           | Inspection, replay           |
| A fork can send nothing out from its first instruction | Tested against a stand-in | Yes        | Seen from inside: the original reached the internet, two forks reached nothing. No packets were captured outside       | Inspection, replay, terminal |
| A copied runner is held at the barrier                 | Tested against a stand-in | Yes        | A copied step shell woke up, asked the host broker, was told to hold and ran nothing. The GitHub runner was not in it  | Inspection, replay, terminal |
| Everything Midstep made can be found and removed       | Tested against a stand-in | Yes        | Closed forks left nothing, and the cluster was empty after each run                                                    | Inspection, replay           |
| Interactive terminal over the management channel       | Compiles                  | Yes        | A command typed into a fork was run                                                                                    | Terminal                     |
| The step shell keeps GitHub semantics                  | Tested against a stand-in | No         | Tested with real processes: exit codes, signals, environment, and one execution for each step. Needs a real GitHub job | –                            |
| Just-in-time runner registration                       | Documented                | No         | Needs a real GitHub App                                                                                                | –                            |
| Pinned warm runner template                            | Compiles                  | No         | Not used yet                                                                                                           | –                            |
| Docker service containers inside a captured machine    | Not tried                 | No         | –                                                                                                                      | –                            |

"Without a cluster" says what our own tests establish:

| Level                     | What it means                                                              |
| ------------------------- | -------------------------------------------------------------------------- |
| Documented                | virtax's documentation says so                                             |
| Compiles                  | Our code compiles against the types of the real SDK                        |
| Tested against a stand-in | Our tests cover it, with a fake cluster or with real processes outside one |

A test holds this page to the code and to the recorded results: a part says "Yes" only if every check for it passed in both runs.

## Evidence is a switch

This is not only a list. The controller keeps inspection, replay and the terminal off until each part they need has been shown live on the cluster it is connected to. `make judge` shows them. The evidence belongs to one virtax build, so an upgrade switches them off again. No setting overrides this.

`GET /api/status` gives the current state of a running controller, and its web app shows it under **Report**.
