# API and commands

## Commands

| Command                           | What it does                                                                                                                                                                                      | Needs a cluster       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `make check`                      | Format, lint, types, build, tests and secret scan                                                                                                                                                 | No                    |
| `make capabilities`               | Shows the cluster's version and what has been shown on it. Reads only                                                                                                                             | Yes                   |
| `make judge`                      | Runs the whole mechanism without GitHub, then cleans up                                                                                                                                           | Yes                   |
| `npm run judge -- --broker`       | The same with the runner image and the host broker. Run it on the server, with the controller stopped                                                                                             | Yes                   |
| `npm run onset -- --fixture draw` | Looks for the moment from which a step could not pass any more, without GitHub. See [Find the moment](onset.md#without-github)                                                                    | Yes                   |
| `npm run cold-copies`             | Shows whether a race between two processes comes out in copies as it does in the machine they were taken of. Without GitHub, and without `make judge` before it. [Why it matters](cold-copies.md) | Yes                   |
| `npm run judge-portable`          | Lets a step fail on one worker and opens its machine on another one. It needs a cluster with two workers, no GitHub, and no `make judge` before it. [What it tests](another-worker.md)            | Yes, with two workers |
| `make demo`                       | The same as `make judge`, then the failed run stays open in the web app on this computer for up to 50 minutes. Ctrl+C removes everything                                                          | Yes                   |
| `make test-live`                  | `make judge` with 30 captures and 5 pairs for the timings                                                                                                                                         | Yes                   |
| `npm run github-app`              | Makes your GitHub App in the browser and stores its keys. See [Connect GitHub](github-app.md)                                                                                                     | No                    |
| `npm run enroll`                  | Connects a repository for all owners. Run it where the controller runs                                                                                                                            | No                    |
| `make judge-full`                 | Looks at the newest failed GitHub job of the controller running here: at its record on GitHub, at copies of its machine, and at replays of its last step                                          | Yes, and GitHub       |
| `make results`                    | Writes `results/` again from the recorded run. What was there before is kept in `results/history`                                                                                                 | No                    |
| `make cleanup-plan`               | Lists what this installation has on the cluster. Reads only                                                                                                                                       | Yes                   |
| `make cleanup-owned CONFIRM=yes`  | Deletes exactly that list                                                                                                                                                                         | Yes                   |

On the server that runs virtax, `--packets` makes `judge` and `judge-full` also watch the network devices from outside the machines, for packets of a copy that leave the server. It needs `tcpdump` and the right to use it.

Every command also exists as an npm script, for example `npm run judge -- --replays 5`. Exit codes: `0` all right, `1` a check failed, `2` wrong usage, `3` something is missing or not approved.

## HTTP

The web app uses this API and nothing else. The types are in [contract/src/api.ts](../contract/src/api.ts).

Public:

| Request                                                                                                | Answer                                                                                                          |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `GET /healthz`                                                                                         | Whether the database works and a cluster is connected                                                           |
| `GET /api/status`                                                                                      | What is switched on, what is off and why, and the evidence for each part                                        |
| `GET /api/public/results`                                                                              | The report, every recorded run of the checks, and the published runs                                            |
| `GET /api/live`                                                                                        | The [one failed job](security.md#one-failed-job-for-everybody) that is open to everybody, or that there is none |
| `POST /api/live/copies`, then `GET /api/live/copies/ID` and `POST /api/live/copies/ID/ask` or `/close` | Opens a copy of it, asks a fixed question, deletes the copy                                                     |
| `POST /api/live/replays`, then `GET /api/live/replays/ID`                                              | Runs its failed step again, unchanged or with the checked change                                                |

For somebody who is signed in, about their own repositories only:

| Request                                                                          | Does                                                                             |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `GET /api/me`, `POST /api/logout`                                                | The session                                                                      |
| `GET /api/overview`                                                              | What is in use, the last failures that can still be opened, and the newest runs  |
| `GET /api/runs?q=…&outcome=…&page=…`, `GET /api/runs/KEY/jobs`                   | Workflow runs, 20 on a page, and the jobs of one                                 |
| `GET /api/jobs/ID`                                                               | One job with its steps, points and copies                                        |
| `GET /api/points`                                                                | Every point that is kept                                                         |
| `GET /api/cluster`                                                               | Machines, limits, and what could not be deleted yet                              |
| `POST /api/jobs/ID/steps/STEP/inspect`                                           | Opens a copy of the failed machine                                               |
| `GET /api/sessions/ID`, `POST …/probe`, `POST …/terminal-ticket`, `POST …/close` | Uses and ends that copy                                                          |
| `GET /api/jobs/ID/commits`                                                       | The commits of the branch since the job's own, from GitHub                       |
| `POST /api/jobs/ID/patches`, `GET /api/jobs/ID/patches/PATCH`                    | Checks a source change, and shows it again                                       |
| `POST /api/jobs/ID/steps/STEP/replays`                                           | Runs a step again, 1 to 20 times                                                 |
| `GET /api/replays/ID`, `POST …/cancel`                                           | Follows and cancels the attempts                                                 |
| `POST /api/jobs/ID/steps/STEP/onsets`                                            | Looks for the [moment](onset.md) from which a flaky step could not pass any more |
| `GET /api/onsets/ID`, `POST …/cancel`                                            | Follows and cancels that search                                                  |
| `POST` or `DELETE /api/jobs/ID/publish`                                          | Puts a run on the public page, or takes it off. Owners only                      |
| `GET /api/github`, `GET /api/github/repositories/ID/workflows?branch=…`          | The App, the repositories that can be connected, and their workflow files        |
| `GET` or `POST /api/repos`, `PATCH /api/repos/ID`                                | Connects a repository, and changes what is trusted and kept                      |
| `GET /api/repos/ID/setup`, `POST …/check`                                        | What is missing for its jobs to be taken, and asks GitHub again                  |

Every change needs the session cookie, the header `X-Midstep-CSRF` with the token from `/api/me`, and an `Origin` that is the controller's own. Opening a copy, asking for replays and looking for a moment also need an `Idempotency-Key`; repeating a request with the same key returns the first result, and using the key for something else is refused.

Errors have one form:

```json
{ "error": { "code": "point_evicted", "message": "The retention period ended.", "correlationId": "…", "retryable": false } }
```

The correlation id is also in the controller's log.
