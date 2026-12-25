# Evidence

Midstep separates what it is built to do from what has been seen to work on a real virtax cluster.

**Nothing below has been shown on a real cluster yet.** This page is changed when that happens. The [report](../results/README.md) is made from recorded runs and never by hand.

| Level                     | What it means                                                              |
| ------------------------- | -------------------------------------------------------------------------- |
| Documented                | virtax's documentation says so. We have not tried it                       |
| Compiles                  | Our code compiles against the types of the real SDK                        |
| Tested against a stand-in | Our tests cover it, with a fake cluster or with real processes outside one |
| Shown live                | A run on a real cluster showed it, on the virtax build named with it       |

## What each part has now

| Part                                                   | Level                     | How we know                                                                         | Needed for                   |
| ------------------------------------------------------ | ------------------------- | ----------------------------------------------------------------------------------- | ---------------------------- |
| Boot a runner machine from an OCI image                | Tested against a stand-in | The fake control plane of the virtax SDK                                            | Points, GitHub jobs          |
| Capture a point and wait until it is durable           | Tested against a stand-in | The same. A step waits for _ready_, never for _accepted_                            | Points, GitHub jobs          |
| Process memory and Postgres survive in a fork          | Documented                | Only a real cluster can show it                                                     | Inspection, replay           |
| A fork can send nothing out from its first instruction | Tested against a stand-in | The create request itself turns the network off. Packets need a real cluster        | Inspection, replay, terminal |
| A copied runner is held at the barrier                 | Tested against a stand-in | The real step shell, broker and controller, with a stand-in for the worker's answer | Inspection, replay, terminal |
| Everything Midstep made can be found and removed       | Tested against a stand-in | Labels, order of removal, and recovery after a crash                                | Inspection, replay           |
| Interactive terminal over the management channel       | Compiles                  | The tickets and the origin check are tested, the channel is not                     | Terminal                     |
| The step shell keeps GitHub semantics                  | Tested against a stand-in | Real processes: exit codes, signals, environment, and one execution for each step   | –                            |
| Just-in-time runner registration                       | Documented                | Needs a real GitHub App                                                             | –                            |
| Pinned warm runner template                            | Compiles                  | Not used yet                                                                        | –                            |
| Docker service containers inside a captured machine    | Not tried                 | –                                                                                   | –                            |

## Evidence is a switch

This is not only a list. The controller keeps inspection, replay and the terminal off until each part they need has been shown live on the cluster it is connected to. `make judge` shows them. The evidence belongs to one virtax build, so an upgrade switches them off again. No setting overrides this.

`GET /api/status` gives the current state of a running controller, and its web app shows it under **Report**.
