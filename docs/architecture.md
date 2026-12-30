# Code map

```
GitHub ── webhook ──▶ controller ── SDK ──▶ virtax control API
                        ▲    │                    │
                        │    └── web app          ▼
                        │                  machine (runner)
                   signed HTTP                    │
                        │                         │ asks before each step
                   host broker ◀──────────────────┘
                 (on each worker, asks the worker who is calling)
```

| Path                              | What is in it                                                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `contract/`                       | Types and checks shared by every part: the API, the broker's questions, and each state with the changes it allows |
| `controller/src/virtax/`          | The only code that uses the virtax SDK. Everything else sees a small interface of our own                         |
| `controller/src/checkpoint/`      | Barriers and captures                                                                                             |
| `controller/src/queue/`           | Jobs from GitHub, and the ledger that decides what there is room for                                              |
| `controller/src/replay/`          | Copies, inspection, replays and the check of source changes                                                       |
| `controller/src/retention/`       | Which points are kept, and for how long                                                                           |
| `controller/src/github/`          | Webhooks, the App's API calls and the check on GitHub                                                             |
| `controller/src/domain/`          | Requests to virtax that survive a crash, ownership of resources, and which features are on                        |
| `controller/src/api/`             | The HTTP API, the views behind each page, and the terminal                                                        |
| `controller/src/auth/`            | Sign-in with GitHub, or with a link on your own computer                                                          |
| `controller/src/evidence/`        | Timings, and the runs that an owner put on the public page                                                        |
| `controller/src/db/`              | Opens the SQLite database and brings it up to date from `controller/migrations/`                                  |
| `services/host/`                  | The host broker                                                                                                   |
| `shim/`                           | What runs inside a machine: the step shell, the replay helper, the fixed questions                                |
| `runner-image/`                   | The machine image for GitHub jobs                                                                                 |
| `fixtures/`                       | The demo job, and tests that try to get out of a copy                                                             |
| `bench/`                          | The driver behind `make judge`, its checks and the report                                                         |
| `web/src/pages/`                  | The public site. It shows recordings and never reaches a machine                                                  |
| `web/src/home/`                   | The parts of the start page. What it says of the recorded job is taken from `results/` when the site is built     |
| `web/src/console/`                | The owner's console. Everything in it is live                                                                     |
| [web/DESIGN.md](../web/DESIGN.md) | What a line, a shape and a colour mean in the web app                                                             |
| `results/`                        | What the live runs recorded. Only programs write there                                                            |
| `deploy/`                         | Examples for systemd, nginx and virtax's `cluster.toml`                                                           |
| `e2e/`                            | The browser tests                                                                                                 |
| `scripts/`                        | `npm run check` and its parts, and the tests that hold the documents to the code                                  |

## Choices worth knowing

- **One process and one SQLite file.** Work is done in rounds, twice a second. Each round reads the database, so a crash loses nothing but the time since the last round. What can take long does not hold a round up. A capture starts when the step asks for it. Questions to GitHub and the removal of machines go on next to the rounds, because either can take many seconds. The lock that keeps a second controller out is renewed by a timer of its own.
- **Write first, then call.** A request to virtax is stored, with an id that also becomes a label, before it is sent. If the answer is lost, the label finds what was made.
- **States are closed sets.** A change of state that is not in the table in `contract/src/states.ts` throws an error.
- **Evidence switches features on.** What was shown on a cluster is stored with the cluster's build. After an upgrade it has to be shown again.
- **The step shell is one bash script.** It needs nothing in the image but bash, coreutils and curl, and can be read in a few minutes.

## What is promised, and where to check it

Each line names the code that keeps a promise and the tests that fail without it. We checked this by breaking that code, one promise at a time. All of them run with `npm test`.

| Promise                                                           | Code                                                                                                       | Test                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A step runs once, and GitHub gets its own exit code               | [midstep-shell](../shim/bin/midstep-shell)                                                                 | [shell.test.ts](../shim/test/shell.test.ts): "a passing step asks before and reports after, and runs once"<br>[shell.test.ts](../shim/test/shell.test.ts): "a failing step asks again after it failed, and still returns its own exit code"                                                      |
| It does not start before its point is ready                       | [checkpoints.ts](../controller/src/checkpoint/checkpoints.ts)                                              | [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "is not released when the capture is accepted, only when the point is ready"                                                                                                                                                          |
| A copy is never given permission to go on                         | [broker.ts](../services/host/src/broker.ts)                                                                | [broker.test.ts](../services/host/test/broker.test.ts): "a fork, a stranger and somebody else’s machine are held here, and nothing they say goes further"<br>[lifecycle.test.ts](../controller/test/lifecycle.test.ts): "holds a fork that repeats the original’s own question"                  |
| It also stays where it is when nobody answers                     | [midstep-shell](../shim/bin/midstep-shell)                                                                 | [shell.test.ts](../shim/test/shell.test.ts): "when the broker is out of reach and the machine has another name and address"                                                                                                                                                                      |
| A copy is created without a network, and read back before use     | [forks.ts](../controller/src/replay/forks.ts)                                                              | [virtax-sdk.test.ts](../controller/test/virtax-sdk.test.ts): "capture, then a fork on its own network with no egress and its own disk"<br>[lifecycle.test.ts](../controller/test/lifecycle.test.ts): "a fork that is not what was asked for is torn down before anything runs in it"             |
| Nothing is opened or replayed before it was shown on this cluster | [capabilities.ts](../controller/src/domain/capabilities.ts)                                                | [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "without live evidence nothing is captured, inspected or replayed"                                                                                                                                                                    |
| An event from GitHub counts once, and only with its signature     | [webhook.ts](../controller/src/github/webhook.ts), [deliveries.ts](../controller/src/github/deliveries.ts) | [api.test.ts](../controller/test/api.test.ts): "are refused without a genuine signature over the exact bytes"<br>[api.test.ts](../controller/test/api.test.ts): "sent twice are handled once, and one id with two bodies is refused"                                                             |
| Only trusted runs get a machine                                   | [jobs.ts](../controller/src/queue/jobs.ts)                                                                 | [api.test.ts](../controller/test/api.test.ts): "ask for a machine only when GitHub itself says the run is trusted"                                                                                                                                                                               |
| Only an owner gets in, and only to their own runs                 | [auth.ts](../controller/src/auth/auth.ts), [server.ts](../controller/src/api/server.ts)                    | [api.test.ts](../controller/test/api.test.ts): "every private route refuses somebody who is not signed in"<br>[api.test.ts](../controller/test/api.test.ts): "another owner’s run looks exactly like one that does not exist"                                                                    |
| A terminal needs a ticket that works once                         | [terminal.ts](../controller/src/api/terminal.ts)                                                           | [api.test.ts](../controller/test/api.test.ts): "opens once for a ticket, from our page, with the cookie"                                                                                                                                                                                         |
| A lost answer makes no second machine                             | [operations.ts](../controller/src/domain/operations.ts)                                                    | [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "a machine whose answer was lost is found by its label and used, not made again"                                                                                                                                                      |
| What could not be deleted is tried again until it is gone         | [resources.ts](../controller/src/domain/resources.ts)                                                      | [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "a delete that fails is tried again, and the place is not free until it worked"<br>[recovery.test.ts](../controller/test/recovery.test.ts): "the place of a machine that could not be removed (%s) comes back"                        |
| What is not ours is never deleted                                 | [sdk.ts](../controller/src/virtax/sdk.ts)                                                                  | [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "something with our label that we never made is set aside, not deleted"<br>[virtax-sdk.test.ts](../controller/test/virtax-sdk.test.ts): "removal refuses anything outside the namespace, and treats an already-gone thing as removed" |
| A source change can only touch what the step reads afresh         | [patch.ts](../controller/src/replay/patch.ts)                                                              | [units.test.ts](../controller/test/units.test.ts): "that touches %s is refused: %s"<br>[units.test.ts](../controller/test/units.test.ts): "that does more than change text is refused"                                                                                                           |
| What everybody can see has no names, logs or ids                  | [evidence.ts](../controller/src/evidence/evidence.ts)                                                      | [api.test.ts](../controller/test/api.test.ts): "shows a run only after its owner publishes it, without names, logs or ids"                                                                                                                                                                       |

## Tests

| What                                               | How it is tested                                                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Controller, retention, recovery                    | Against the fake control plane that comes with the virtax SDK                                                    |
| Step shell                                         | Real processes, with signals, exit codes and a broker that disappears                                            |
| Shell, broker and controller together              | Real programs over real sockets, with a fake cluster                                                             |
| Scripts inside a machine, and the broker's program | On Linux, in the images they run from                                                                            |
| The driver's own judgement                         | Against pretend machines that lose memory, restart Postgres or leak a connection, each of which it has to notice |
| Web app                                            | In a browser, against a real controller with a fake cluster                                                      |

None of these is evidence about a real cluster. That comes from `make judge` only.
