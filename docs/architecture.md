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

| Path                         | What is in it                                                                                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `contract/`                  | Types and checks shared by every part: the API, the broker's questions, and each state with the changes it allows |
| `controller/src/virtax/`     | The only code that uses the virtax SDK. Everything else sees a small interface of our own                         |
| `controller/src/checkpoint/` | Barriers and captures                                                                                             |
| `controller/src/queue/`      | Jobs from GitHub, and the ledger that decides what there is room for                                              |
| `controller/src/replay/`     | Copies, inspection, replays and the check of source changes                                                       |
| `controller/src/retention/`  | Which points are kept, and for how long                                                                           |
| `controller/src/github/`     | Webhooks, the App's API calls and the check on GitHub                                                             |
| `controller/src/domain/`     | Requests to virtax that survive a crash, ownership of resources, and which features are on                        |
| `controller/src/api/`        | The HTTP API, the views behind each page, and the terminal                                                        |
| `controller/src/auth/`       | Sign-in with GitHub, or with a link on your own computer                                                          |
| `controller/src/evidence/`   | Timings, and the runs that an owner put on the public page                                                        |
| `controller/src/db/`         | Opens the SQLite database and brings it up to date from `controller/migrations/`                                  |
| `services/host/`             | The host broker                                                                                                   |
| `shim/`                      | What runs inside a machine: the step shell, the replay helper, the fixed questions                                |
| `runner-image/`              | The machine image for GitHub jobs                                                                                 |
| `fixtures/`                  | The demo job, and tests that try to get out of a copy                                                             |
| `bench/`                     | The driver behind `make judge`, its checks and the report                                                         |
| `web/src/pages/`             | The public site. It shows recordings and never reaches a machine                                                  |
| `web/src/console/`           | The owner's console. Everything in it is live                                                                     |
| `results/`                   | What the live runs recorded. Only programs write there                                                            |
| `deploy/`                    | Examples for systemd, nginx and virtax's `cluster.toml`                                                           |
| `e2e/`                       | The browser tests                                                                                                 |
| `scripts/`                   | `npm run check` and its parts, and the tests that hold the documents to the code                                  |

## Choices worth knowing

- **One process and one SQLite file.** Work is done in rounds, twice a second. Each round reads the database, so a crash loses nothing but the time since the last round. What can take long does not hold a round up. A capture starts when the step asks for it. Questions to GitHub and the removal of machines go on next to the rounds, because either can take many seconds. The lock that keeps a second controller out is renewed by a timer of its own.
- **Write first, then call.** A request to virtax is stored, with an id that also becomes a label, before it is sent. If the answer is lost, the label finds what was made.
- **States are closed sets.** A change of state that is not in the table in `contract/src/states.ts` throws an error.
- **Evidence switches features on.** What was shown on a cluster is stored with the cluster's build. After an upgrade it has to be shown again.
- **The step shell is one bash script.** It needs nothing in the image but bash, coreutils and curl, and can be read in a few minutes.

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
