# Midstep

**Open the machine of a failed CI job as it was when the step failed, and run that step again without starting the job over.**

[**Watch the video**](https://github.com/TheWeirdDee/midstep/releases/download/v0.2.0/midstep-demo.mp4) (2 minutes 25 seconds, with captions and no sound) · [See inside a failed job](https://midstep.midstep-host.boxd.sh/walkthrough) · [For judges](#for-judges)

Midstep runs a GitHub Actions job in a [virtax](https://docs.virtax.dev) microVM and captures the machine, with its memory, before each step and when a step fails. From a capture it starts a copy with no network. In the copy you can look at the processes, the database and the files, or run the step again up to 20 times. The original job is not touched, and GitHub gets the step's own result.

<img src="docs/images/failed-machine.png" width="720" alt="The page of an opened copy. It lists the running processes, with Postgres and the keeper still up. In the terminal a query shows five orders, one of them a refund of -1250.">

_A copy of the machine in which the demo's step failed, opened from `make demo` on the virtax server. Its Postgres is the one that the job started._

Built for the Virtax Holiday Hackathon, December 2026.

## For judges

| Time   | What to do                                                                                                                                                                                                                                                                                |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2 min  | **Look inside a failed job.** The [walkthrough](https://midstep.midstep-host.boxd.sh/walkthrough) shows what was in the machine of a real GitHub job after it had failed, and what the failed step did when it ran again. No sign-in. It is a recording                                   |
| 1 min  | **Compare it with GitHub.** [This job](https://github.com/TheWeirdDee/midstep/actions/runs/52164123811/job/161303676624) failed on purpose. The hash, the process and the start time in its log are the ones in the walkthrough. GitHub shows logs only to people who are signed in there |
| 3 min  | **Read what was checked.** The [report of that job](results/github/README.md), and [Reliability](docs/reliability.md) for crashes, reboots and repeated events                                                                                                                            |
| 5 min  | **Run the same pages yourself**, from the evidence in this repository and [without a cluster](#look-at-it-without-a-cluster). This also works when the live site is off                                                                                                                   |
| 10 min | **Repeat it on your own virtax server** with [`make judge`](#run-it-on-a-cluster)                                                                                                                                                                                                         |

The live site has no guest account and no public terminal, because a copy holds everything that the job's machine held.

## State of this project

| Part                                        | State                                                                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A real GitHub Actions job from start to end | **Shown** on 27 December 2026 with [this job](https://github.com/TheWeirdDee/midstep/actions/runs/52164123811/job/161303676624): 17 of 17 checks. [Report](results/github/README.md) |
| The mechanism on a real virtax cluster      | **Shown** again on 29 December 2026 with commit `2c5fca1`: 29 of 29 checks, with a stock Postgres image and with our runner image and host broker                                    |
| Timings                                     | **Measured** on the same server. See [Results](#results)                                                                                                                             |
| Web app on that cluster                     | Tried by hand: open a failed run, look at its processes, use the terminal, replay the step                                                                                           |
| Live site                                   | [midstep.midstep-host.boxd.sh](https://midstep.midstep-host.boxd.sh), read-only for visitors. Its server is not kept on for ever. All that the site shows is in this repository too  |

The real job is the [demo workflow](.github/workflows/midstep-demo.yml), which fails on purpose. GitHub gave it to a runner that Midstep had started in a virtax machine. Afterwards, with that machine gone:

- a copy still had the same process with the same value in its memory, and the same Postgres server with the bad row in it;
- 20 of 20 replays of the failed step ended with exit code 1, as on GitHub, and with the source fix applied the replay passed;
- of 67 packets that copies sent, none left the server;
- GitHub's record of the job was the same as before.

[Evidence](docs/capabilities.md) lists each part and how we know that it works. The controller uses the same list: inspection and replay stay off until they have been shown on the cluster it is connected to.

## How it works

```mermaid
flowchart LR
    GH[GitHub Actions] -- signed events --> C[Controller<br/>one process, SQLite]
    O[Owner's browser] -- GitHub sign-in --> C
    C -- one machine per job, points, copies --> V[virtax]
    subgraph server [Server with virtax]
        V --> M[Runner machine<br/>step shell in it]
        V --> K[Copies<br/>no network]
        M -- waits before each step --> B[Host broker]
        K -. told to hold .-> B
    end
    B -- signed questions --> C
```

What happens around one step:

```mermaid
sequenceDiagram
    participant G as GitHub runner
    participant S as Step shell
    participant B as Host broker
    participant C as Controller
    participant V as virtax
    G->>S: run the step
    S->>B: I am ready, and wait
    B->>V: which machine is calling?
    B->>C: this machine waits
    C->>V: capture it
    V-->>C: the point is ready
    C-->>S: go on
    S->>S: run the script once
    Note over S,V: if it fails, a second capture is taken here
    S-->>G: the step's own exit code
    C->>V: later: start a copy, with no way out
    Note over S,V: the copy wakes up waiting, and is never told to go on
```

The hard part is the last line. A capture holds a runner in the middle of its job, so a copy wakes up believing that it is that runner. If it went on, the step would run twice and GitHub would hear from two machines. [How it works](docs/mechanism.md) explains what stops it, and [a test](fixtures/negative) tries to get past that.

## What is new

Everything in this repository was written during the hackathon, from 25 December 2026 on.

The new part is the pause around a step. It makes it safe to capture a CI runner in the middle of its job: the original goes on exactly once, and a copy never does. Around it are the runner machines that GitHub's jobs run in, copies to look into, replays, limits, clean-up after a crash, and two programs that check all of this on a real cluster.

## How it uses virtax

| Part of virtax                                            | What Midstep does with it                                                                                                                                    |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Points of a running machine                               | Takes one before each step and one after a failure, memory included, and lets the step go on only when the point is ready                                    |
| Machines from a point                                     | Starts each copy with disks and a network of its own, and denies egress in the same request, so that no instruction runs with a way out                      |
| Host services                                             | Runs the broker next to the machines. It asks the worker which machine is calling, so a copy cannot pass for the original                                    |
| Machines from OCI images                                  | Boots GitHub's runner, one new machine for each job, from a copy of the imported image                                                                       |
| Commands, files and terminals over the management channel | Looks into copies that have no network                                                                                                                       |
| Labels                                                    | Marks each thing with the request that made it. If an answer is lost or the controller dies, the thing is found by its label, and nothing foreign is deleted |

## Look at it without a cluster

You need Node.js 24.

```sh
git clone https://github.com/TheWeirdDee/midstep.git
cd midstep
npm ci
npm run build
npm start          # http://127.0.0.1:8787
```

This contacts nothing outside your computer. `npm run check` runs the checks that need neither a cluster nor a browser: secret scan, format, lint, types, build and tests. The browser tests are `npm run test:e2e`, after `npx playwright install chromium`. The CI of this repository runs both, looks for vulnerable packages, and builds and tests the two images when they change. It has no access to a cluster, so the live runs were started by hand.

## Run it on a cluster

You need a server with virtax: x86-64 Linux with `/dev/kvm` and a kernel of 6.17 or later. Everything here was run with virtax 0.1.21 (build `8c7846ee18fee6db`) on Ubuntu 24.04, and the SDK is pinned to `0.1.21`. Keys stay in your own `.env`. [Install](docs/install.md) has every step.

Your own computer only needs Node.js 24. On Windows the commands run in PowerShell or in WSL, because they only talk to virtax's API: use `npm run judge` where this page says `make judge`. virtax itself does not run on Windows, and we have not tried it inside WSL.

**Without GitHub.** This is the quickest way to judge the mechanism. It needs four values in `.env` and no image of ours.

```sh
cp .env.example .env
make judge
```

It starts Postgres and a process that keeps a random value in memory only, captures the machine before and after a failing step, opens a copy, and checks that the value, the process and the database are the same ones. It then replays the step, tries to reach the network from a copy, and removes everything it made. It prints its limits first and ends with an error if a check fails.

To see it for yourself, run `make demo`. It does the same, and then keeps the failed run open in the web app on your computer. Open the copy, use its terminal and replay the step. In the terminal, `psql -h /tmp/midstep-fixture -U midstep postgres` opens the job's database. Ctrl+C removes everything.

**With GitHub.** This needs a GitHub App of your own, the runner image and the host broker. See [Connect GitHub](docs/github-app.md). Start the [demo workflow](.github/workflows/midstep-demo.yml), wait until it fails, and then:

```sh
make judge-full
```

It compares copies of the job's machine with what the job printed into its log on GitHub, replays the failed step, and checks that GitHub's record has not changed.

`make cleanup-plan` lists what is left on the cluster, and `make cleanup-owned CONFIRM=yes` deletes exactly that. No command here buys or sets up a server.

## Results

One nested virtax server (a virtual machine with 8 CPUs), with the controller on the same server. Medians, in milliseconds:

| Timing                   | [Stock Postgres image](results/README.md) | [Runner image and host broker](results/broker/README.md) | [Real GitHub job](results/github/README.md) |
| ------------------------ | ----------------------------------------- | -------------------------------------------------------- | ------------------------------------------- |
| Capture ready            | 75                                        | 57                                                       | 296                                         |
| Step held                | 423                                       | 196                                                      | 477                                         |
| Empty step, captured     | 810                                       | 390                                                      | –                                           |
| Empty step, not captured | 360                                       | 170                                                      | –                                           |
| Inspection fork ready    | 496                                       | 419                                                      | 660                                         |
| Replay fork ready        | 438                                       | 453                                                      | 835                                         |
| Replayed step            | 260                                       | 200                                                      | 270                                         |

"Capture ready" is virtax's time and "Step held" is how long the job stands still for it. For "Capture ready", the p95 of 43 was 114 ms and 86 ms, and none failed. The real job has only 3 captures and ran while others kept the computer below our server busy, which makes everything slower. [How results are measured](docs/benchmarks.md) has the driver's numbers from such a time too, and says what each timing means.

`make test-live` takes them again on your own cluster.

### What capture costs a whole job

GitHub ran [the same job](.github/workflows/midstep-compare.yml) 20 times with points and 20 times without, in turns and one at a time ([the run](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809)). 0 and 0 of them failed. Medians, in milliseconds:

| Part                          | With points | Without | Difference in each round |
| ----------------------------- | ----------- | ------- | ------------------------ |
| The whole job                 | 78,348      | 66,644  | 7,766                    |
| Start Postgres and the keeper | 5,434       | 2,547   | 2,743                    |
| Short work                    | 3,843       | 1,762   | 1,962                    |
| Medium work                   | 15,448      | 13,330  | 1,697                    |
| Long work                     | 46,744      | 43,099  | 2,083                    |

So four points made a job of about a minute about 8 seconds longer. Some of that is the step standing still for its point, 692 ms in the median and 1,644 ms at most. In the rest, the machine is slower for a while after a capture, and the step shell does its own work. A captured job also wrote about 1.3 GB to the server's disk instead of 0.2 GB.

Our server is a virtual machine on a computer that it shares with others. Most of the later rounds were slower for both kinds of job, and single rounds differ by −16,402 to 22,920 ms. The [report](results/workflow/README.md) has all 40 jobs, so you can judge that for yourself.

## Security

A capture holds everything the job's machine held, so treat it as a secret.

- Use Midstep for your own trusted branch, never for pull requests from strangers. Midstep refuses all pull requests.
- Do not use it for a job with secrets.
- A copy is created without a network, checked before use, and held by the broker.
- Nothing is contacted until the owner has approved one cluster by its address.

[Security](docs/security.md) has the limits and the reasons.

## What is supported

| State                   | What                                                                                                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shown on a real cluster | `run:` steps on Linux x86-64, every capture mode, inspection, the terminal, replays, replays with a source change, several jobs at once, recovery after a crash or a restart of the server         |
| Built, but tried less   | Two things that a person does: the buttons on GitHub's check, and naming a commit of the branch as the source change. The change in our live runs is a patch from this repository. Both have tests |
| Not supported           | Steps that use an action, container jobs, service containers, Windows, macOS and arm64 runners, more than one server                                                                               |
| Refused on purpose      | Pull requests, forks, branches and workflows that were not enrolled, and jobs with secrets, as far as the owner says so: Midstep cannot see whether a workflow uses one                            |

Two things opt a job in, the runner and the shell:

```yaml
runs-on: [self-hosted, midstep]
defaults:
  run:
    shell: /opt/midstep/bin/midstep-shell {0}
```

Steps that use an action, container jobs, service containers and `run:` inside composite actions still run, but are not captured. [What is covered](docs/coverage.md) has the full table.

## Where to look in the code

| Question                                          | Where                                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| How is a step held while its machine is captured? | [shim/bin/midstep-shell](shim/bin/midstep-shell), [controller/src/checkpoint](controller/src/checkpoint)                       |
| What stops a copy from going on?                  | [services/host/src/broker.ts](services/host/src/broker.ts), [shim/bin/midstep-quarantine](shim/bin/midstep-quarantine)         |
| How are virtax calls made safe against a crash?   | [controller/src/domain/operations.ts](controller/src/domain/operations.ts), [resources.ts](controller/src/domain/resources.ts) |
| Where is virtax used?                             | Only in [controller/src/virtax](controller/src/virtax) and the broker                                                          |
| What does `make judge` check?                     | [bench/src/driver.ts](bench/src/driver.ts), [bench/src/checks.ts](bench/src/checks.ts)                                         |
| What does `make judge-full` check?                | [bench/src/github.ts](bench/src/github.ts)                                                                                     |
| Do the judges notice when something is wrong?     | [bench/test/driver.test.ts](bench/test/driver.test.ts), [bench/test/github.test.ts](bench/test/github.test.ts)                 |

The [code map](docs/architecture.md) covers the rest, and [Operations](docs/operations.md) has settings, recovery and troubleshooting.

## Licence

[Apache-2.0](LICENSE). virtax has a licence of its own, and whoever runs a cluster has to accept it. See [NOTICE](NOTICE).
