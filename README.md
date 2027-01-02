# Midstep

**Inspect a failed GitHub Actions step where it failed, then replay it in an isolated copy.**

[**Open a failed machine, live**](https://midstep.midstep-host.boxd.sh/live) · [Video](https://youtu.be/fa7IMMt1otQ) · [Recorded walkthrough](https://midstep.midstep-host.boxd.sh/walkthrough) · [The problem](#the-problem) · [How to run it](#self-hosting) · [What is new](#what-was-built-during-the-hackathon) · [What we found](#what-we-found-a-copy-keeps-the-state-and-not-the-timing) · [On another worker](#the-worker-may-be-gone-too) · [Why virtax](#why-virtax) · [Evidence](#real-verification-results)

Built for the Virtax Holiday Hackathon, December 2026. On the way we found that [a copy of a virtax machine can fail where the original passes](#what-we-found-a-copy-keeps-the-state-and-not-the-timing), 0 of 24 against 24 of 24. virtax confirmed it and now says so in its documentation.

<a href="https://youtu.be/fa7IMMt1otQ"><img src="docs/images/demo-video.png" width="760" alt="Watch the demo video, 2 minutes 59 seconds. The picture says: Midstep. Debug the failure. Not the entire pipeline."></a>

## What it does

Midstep runs a GitHub Actions job in a [virtax](https://docs.virtax.dev) microVM. It captures the machine, with its memory, before each step and again when a step fails. From a capture it starts a copy with no network. There you can look at the processes, the database and the files as the failure left them, or run only that step again, up to 20 times, also with a source change. The original job is not touched, and GitHub gets the step's own result.

It has three parts: a **virtax host service** that knows which machine is asking, a **controller** that captures, copies and cleans up through virtax's SDK, and a small **shell** that a job's steps run in.

<img src="docs/images/recorded-run.png" width="760" alt="The recorded job as a line. Start Postgres ended with exit 0. A point was taken in 202 ms. Check the orders ended with exit 1. A second point was taken in 69 ms, and GitHub got exit 1. From the point before, the step ran again: 20 of 20 ended with exit 1 unchanged, and 1 of 1 with exit 0 after one file was changed. From the point after, a copy shows Postgres up since 15:25:21, order 4 as a refund of -1250, and no network.">

_The recorded job, as the start page of the web app shows it. Every value in the picture is read from [results/github](results/github/README.md)._

## The problem

**The test failed. The machine that knew why is gone.**

The row that was wrong, the process that hung, the value that was only ever in memory: [GitHub removes its machine when the job ends](https://docs.github.com/en/actions/how-tos/manage-runners/github-hosted-runners/use-github-hosted-runners), and all of that goes with it. You are left with a log, and a log has only what somebody thought of printing before anything was wrong. Everybody who uses CI knows what comes next:

1. You read the log. It says what failed. It does not say why.
2. You run the test on your computer. It passes. Your computer is not that machine.
3. You print more, push, and wait for the whole job again: a new machine, built from nothing, to ask one question.
4. This time it passes. The bug did not go away. The chance to look at it did.
5. You press "Re-run" until it is green, and merge. The bug ships.

This is not a rare case. At Google, [84% of the changes from pass to fail in CI involved a flaky test, and almost 16% of all tests were flaky to some degree](https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html). The same article says where that ends: "It is quite common to ignore legitimate failures in flaky tests."

A re-run is another machine. So is your laptop. A cache brings back files, and a core dump one process. To know why, you need **that machine, at that moment, as often as you like**. That is what Midstep keeps.

### One refund, still there

The [demo job](.github/workflows/midstep-demo.yml) shows it with one refund. It starts Postgres with five orders, and a check that expects no negative amount finds one:

```
These orders are not valid (id|kind|amount_cents):
4|refund|-1250
Error: Process completed with exit code 1.
```

This is all that GitHub keeps of the failed step.

<img src="docs/images/opened-copy.png" width="760" alt="The walkthrough, at the step called The failed machine is opened. The rows in Postgres are chosen. The answer says when Postgres started, that the check ran once, and lists five orders. Order 4 is a refund of -1250.">

_The same database afterwards, in a copy of the failed machine. From the [recorded walkthrough](results/github/walkthrough.json)._

After the machine of the recorded job was deleted, a copy of it still had the same Postgres server, not restarted, with all five orders in it. The failed step ran again 20 times in copies from before it and failed each time. With a change to one file it passed. A refund may be negative, and the check was wrong.

## What we found: a copy keeps the state and not the timing

A race between two processes passes **24 of 24** times in the original machine and **0 of 24** times in copies of it. The program is the same and so is its memory. What differs is that virtax fetches a copy's memory page by page, when something first touches it. That makes half a millisecond of work take tens of milliseconds, and the wrong process wins. The copy fails with a real exit code, and nothing says that the original would have passed.

**virtax confirmed it.** We reported this in [issue 3355](https://github.com/boxd-sh/virtax/issues/3355). The answer came on the same day: it is by design, because taking the memory at its first touch is what makes a start take milliseconds. "The copy's state is the point's, exactly; its timing is not the original's." Since then [virtax's page on points](https://docs.virtax.dev/concepts/points) says that a race or a timeout can come out differently. So this is the price of a fast start, and not a bug. Whoever asks a copy "what would have happened next?" has to know it.

As an experiment we [changed virtax](patches/virtax-settle/README.md) so that the memory is there before the copy's first instruction. Then copies pass 24 of 24 times too, and take much longer to start. The patch is ours and not a part of virtax. A choice like it stays open there as a request, with no promise and no date.

| In our lab, virtax 0.1.30                                           | Original | Copy, virtax as released | Copy, with our patch |
| ------------------------------------------------------------------- | -------- | ------------------------ | -------------------- |
| The race is won                                                     | 24 of 24 | **0 of 24**              | **24 of 24**         |
| First process done, in the median                                   | 0.7 ms   | 76 ms                    | 0.6 ms               |
| A [search](docs/onset.md) finds the known moment of a flaky failure | –        | **0 of 5**               | **5 of 5**           |
| What it costs: time to make a copy                                  | –        | 15 ms                    | 2.4 s                |
| What it costs: memory that copies no longer share                   | –        | None                     | 168 MiB for each     |

<img src="docs/images/cold-copies.png" width="760" alt="Each run is one mark. On the live server the original passed 24 of 24 and copies of it 0 of 24. In the lab the original passed 24 of 24, copies with virtax as released 0 of 24, and copies with our patch 24 of 24.">

virtax has a hidden processor in every machine that never runs. On a server that is a virtual machine itself, only a touch from inside puts the last part of the memory in place, so the patch lets that processor run once, while the copy's clock stands still.

**What is shown where.** The difference also shows on our live server, which runs virtax 0.1.21 as released: 24 of 24, and 0 of 24 in copies. The patch has run only in our lab, a virtual machine inside that server. This is one kind of race on servers that are virtual machines themselves. It was not measured on bare metal, and it is no promise about every program.

**Check it.** `npm run cold-copies` runs the original and the copies on your own [approved cluster](#prove-the-mechanism-on-your-own-cluster) in about six minutes.

| To check                         | Where                                                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| The patch, and how to build it   | [patches/virtax-settle](patches/virtax-settle/README.md), for virtax [v0.1.30](https://github.com/boxd-sh/virtax/releases/tag/v0.1.30) |
| Every race, as JSON              | [live](results/cold/live.json), [lab as released](results/cold/released.json), [lab with the patch](results/cold/patched.json)         |
| Every search, the wrong ones too | [results/onset](results/onset/README.md)                                                                                               |
| The whole story                  | [docs/cold-copies.md](docs/cold-copies.md)                                                                                             |

## The worker may be gone too

A failure should not be tied to the virtax worker on which it happened. virtax keeps a point in storage that its workers share, so we let a step fail on one worker and opened its machine on **another one**: 40 of 40 copies had the same value in memory, the same processes, the same kernel and the same Postgres, not restarted, and the step failed in them with the same exit code and the same output. Then we **killed the virtual machine** of the worker where a step had just failed, without a shutdown and before anything was copied. The failed machine opened on the other worker 3 of 3 times.

| It failed on | Opened on | Like the original | Running after | The same on its own worker | Like the original |
| ------------ | --------- | ----------------- | ------------- | -------------------------- | ----------------- |
| Worker A     | Worker B  | **20 of 20**      | 3.3 s         | 1.7 s                      | 20 of 20          |
| Worker B     | Worker A  | **20 of 20**      | 1.7 s         | 1.6 s                      | 20 of 20          |

virtax is told where each copy goes, and asked where it is. A copy on the wrong worker ends the test as failed. Both workers were virtual machines on **one server**, and the shared storage was on the worker that stayed. So this shows the loss of a worker, and not the loss of a server or of its storage. The live site has one worker. `npm run judge-portable` does it on your own cluster. [How it was tested, and what it does not show](docs/another-worker.md) · [records](results/portable/README.md)

## Why virtax

A cache brings back files. Midstep has to bring back a machine that was running, as often as it is asked, and make sure that no copy acts as if it were the original. Each of these is a part of virtax, and without it there would be nothing to show:

| Midstep has to                                | virtax has                                                             | Without it                                                              |
| --------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Keep a running machine as it is at one moment | Points, which hold the disk and the memory while the machine goes on   | The database and the processes are gone with the runner                 |
| Run a step again from that moment, many times | Machines from a point, each with disks and a network of its own        | Every attempt builds the environment anew, and may not get the same one |
| Tell the original from its copies             | Host services, which ask the worker and not the machine who is calling | A copied runner goes on, and the step runs twice                        |
| Keep a copy from reaching anybody             | Egress rules that are part of the request that makes the machine       | A copy can act before a rule is in place                                |
| Open a failure when its worker is gone        | Points in storage that all workers share                               | The state is on one worker, and is lost with it                         |
| Look into a machine that has no network       | A management channel for commands and terminals                        | The copy needs a way in, and then has a way out                         |

### How Midstep uses virtax

Midstep works on the machines themselves, through virtax's SDK 0.1.21. [Call by call](docs/virtax.md), with what happens when one fails and the check that shows it:

| Part of virtax                                                        | What Midstep does with it                                                                                                 | Where                                                      |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| [Points of a running machine](docs/virtax.md#points)                  | Takes one before each step and one after a failure, and lets the step go on only when the point is ready                  | [checkpoints.ts](controller/src/checkpoint/checkpoints.ts) |
| [Memory in a point](docs/virtax.md#memory-in-a-point)                 | Has the same Postgres server and the same processes in the copy, not restarted                                            | [driver.ts](bench/src/driver.ts) checks it                 |
| [Machines from a point](docs/virtax.md#machines-from-a-point)         | Starts each copy with disks and a network of its own                                                                      | [forks.ts](controller/src/replay/forks.ts)                 |
| [Machines from OCI images](docs/virtax.md#machines-from-an-oci-image) | Boots GitHub's runner, one new machine for each job, from a copy of the imported image                                    | [jobs.ts](controller/src/queue/jobs.ts)                    |
| [Host services](docs/virtax.md#host-services)                         | Runs the broker next to the machines. It asks the worker which machine is calling, so a copy cannot pass for the original | [broker.ts](services/host/src/broker.ts)                   |
| [Egress rules](docs/virtax.md#egress-rules)                           | Gives a copy no way out from its first instruction, and keeps a job out of private networks                               | [egress.ts](controller/src/virtax/egress.ts)               |
| [The management channel](docs/virtax.md#the-management-channel)       | Runs commands and terminals in copies that have no network                                                                | [inspect.ts](controller/src/replay/inspect.ts)             |
| [Labels](docs/virtax.md#labels)                                       | Marks each thing with the request that made it, so that it is found after a crash, and nothing foreign is deleted         | [operations.ts](controller/src/domain/operations.ts)       |

## Product demonstration

| Time   | What to do                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2 min  | **Open a failed machine yourself**, [live and without an account](https://midstep.midstep-host.boxd.sh/live). Start a copy of the machine of [a real failed job](https://github.com/TheWeirdDee/shop-example/actions/runs/52857043297), ask the service that still runs in it, run the failed step again, and then with the fix                                                                                                           |
| 2 min  | **Look inside a failed job.** The [walkthrough](https://midstep.midstep-host.boxd.sh/walkthrough) shows what was in the machine of a real GitHub job after it had failed, and what the failed step did when it ran again. No sign-in. It is a recording. The live site sleeps when nobody uses it, and wakes in a few seconds. If it does not open, [start the same pages on your computer](#look-at-it-without-a-cluster)                |
| 1 min  | **Compare it with GitHub.** [This job](https://github.com/TheWeirdDee/midstep/actions/runs/52780285988/job/163367164075) failed on purpose. The hash, the process and the start time in its log are the ones in the walkthrough. GitHub shows logs only to people who are signed in there                                                                                                                                                 |
| 3 min  | **Watch the [video](https://youtu.be/fa7IMMt1otQ)**: 2 minutes 59 seconds, with a voice. A real job of [another repository](https://github.com/TheWeirdDee/shop-example) on the live server, from the failure to a replay with the fix. Then the race that copies lose and our patch, and the failed machine on another worker, in our lab. [Subtitles](https://github.com/TheWeirdDee/midstep/releases/download/v0.4.1/midstep-demo.srt) |
| 1 min  | **See a search for a flaky moment**, [on the start page](https://midstep.midstep-host.boxd.sh/#flaky), and [every search that we recorded](https://midstep.midstep-host.boxd.sh/report#searches), the five wrong answers too                                                                                                                                                                                                              |
| 5 min  | **Read [what we found](docs/cold-copies.md)**: why a copy can fail where the original passes, what virtax says about it, and the patch that changes it                                                                                                                                                                                                                                                                                    |
| 5 min  | **Read [how it uses virtax](docs/virtax.md)**: each call, what it is for, what happens when it fails, and the check that shows it                                                                                                                                                                                                                                                                                                         |
| 5 min  | **Run the same pages yourself**, from the evidence in this repository and [without a cluster](#look-at-it-without-a-cluster). This also works when the live site is off                                                                                                                                                                                                                                                                   |
| 10 min | **Repeat it on your own virtax server** with [`make judge`](#prove-the-mechanism-on-your-own-cluster), `npm run cold-copies` for the finding, and `npm run judge-portable` if it has two workers                                                                                                                                                                                                                                          |

## How it works

```mermaid
sequenceDiagram
    participant G as GitHub runner
    participant S as Step shell
    participant B as Host broker
    participant C as Controller
    participant V as virtax
    G->>S: run the step
    S->>B: may I start?
    B->>V: which machine is asking?
    B->>C: this original waits
    C->>V: capture it
    V-->>C: the point before is ready
    C-->>S: go on
    S->>S: run the script once
    Note over S,V: if it fails, the point after is taken in the same way
    S-->>G: the step's own exit code
    C->>V: later: start a copy of a point, with no way out
    Note over S,B: the copy wakes up asking, and is told to hold
    C->>V: look into the copy, or run the step in it
```

- **The point before a step** is for running the step again. The step has not run in it yet.
- **The point after a failure** is for looking into the machine. It is taken before GitHub hears of the failure.
- **The original** goes on once and ends as it would have. Its machine is deleted with the job.
- **A copy** has disks and a network of its own, no way out, and a time limit. One is for one inspection or one attempt.

[How it works](docs/mechanism.md) has all of it, with what happens when something fails on the way.

## Technical difficulty and novelty

A capture holds a CI runner in the middle of its job. So a copy wakes up believing that it is that runner, with its session on GitHub and the next line of a script to run. If it went on, the step would run twice, and GitHub would hear from two machines. Nothing in the copy's memory tells it that it is one.

The new part is the pause around a step that rules this out:

- **The step's shell asks for permission, and its machine is captured while it asks.** Every machine that is later made from that point wakes up asking, not running.
- **The answer depends on which machine asks, and the virtax worker says which one that is.** The broker is a host service. It never takes the machine's word for it. A copy is told to hold.
- **The original goes on only when the point is ready**, not when the capture was accepted, so there is never a step without a way back that claims to have one.
- **A copy is created with every way out denied, in the same request**, is read back and compared before use, and has the copied runner ended before anybody gets in.
- **If nobody answers**, a machine whose name or address has changed stays where it is.
- **Every request to virtax is written down before it is sent**, and its number travels as a label. After a lost answer or a crash the controller finds what it made, and does not make it twice.

[A set of scripts](fixtures/negative) tries to get past the network limits from inside a copy, and [tests](docs/architecture.md#what-is-promised-and-where-to-check-it) stand behind each promise. [The hard part](docs/virtax.md#the-hard-part) has the reasons one by one.

## Architecture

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

The controller is one Node.js process with one SQLite file. It is the only part that talks to virtax's API and to GitHub.

| Question                                          | Where                                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| How is a step held while its machine is captured? | [shim/bin/midstep-shell](shim/bin/midstep-shell), [controller/src/checkpoint](controller/src/checkpoint)                       |
| What stops a copy from going on?                  | [services/host/src/broker.ts](services/host/src/broker.ts), [shim/bin/midstep-quarantine](shim/bin/midstep-quarantine)         |
| How are virtax calls made safe against a crash?   | [controller/src/domain/operations.ts](controller/src/domain/operations.ts), [resources.ts](controller/src/domain/resources.ts) |
| Where is virtax used?                             | Only in [controller/src/virtax](controller/src/virtax) and the broker                                                          |
| What does `make judge` check?                     | [bench/src/driver.ts](bench/src/driver.ts), [bench/src/checks.ts](bench/src/checks.ts)                                         |
| What does `make judge-full` check?                | [bench/src/github.ts](bench/src/github.ts)                                                                                     |
| Do the judges notice when something is wrong?     | [bench/test/driver.test.ts](bench/test/driver.test.ts), [bench/test/github.test.ts](bench/test/github.test.ts)                 |

The [code map](docs/architecture.md) covers the rest.

## Hosted access and its limits

The live site at [midstep.midstep-host.boxd.sh](https://midstep.midstep-host.boxd.sh) shows recordings to everybody, and [one failed machine that anybody can open](https://midstep.midstep-host.boxd.sh/live). A visitor chooses from fixed questions, has no terminal, and shares two open copies with all other visitors ([why this is safe enough](docs/security.md#one-failed-job-for-everybody)). Its console, with all other machines, is for people whom its owner has named, because whoever connects a repository there runs code on that server.

- **It is one small server**, with room for three machines and 24 points at a time. Jobs of several repositories take turns.
- **A named guest** can connect up to three repositories of their own, and sees and uses nothing else. They have one open copy at a time and half of the places for points. The owner adds them by hand.
- **It is not a hosting service**, and it sleeps when nobody uses it. All that the site shows is in this repository too, and you can run all of it yourself.

## Self-hosting

### Look at it without a cluster

You need Node.js 24, on Linux, macOS or Windows.

```sh
git clone https://github.com/TheWeirdDee/midstep.git
cd midstep
npm ci
npm run build
npm start          # http://127.0.0.1:8787
```

This contacts nothing outside your computer. You get the start page, the recorded walkthrough under `/walkthrough`, all evidence under `/report` and the documents. The console stays closed, because there is no cluster to connect it to.

### Prove the mechanism on your own cluster

You need a server with virtax: x86-64 Linux with `/dev/kvm` and a kernel of 6.17 or later. The live server and every recorded run of `make judge` have virtax 0.1.21 (build `8c7846ee18fee6db`) on Ubuntu 24.04, with 8 processors and 32 GB of memory. Our lab had 0.1.30: there we ran `npm run cold-copies`, the ten searches and `npm run judge-portable`, and no `make judge`. Your own computer only needs Node.js 24. On Windows, use `npm run judge` where this page says `make judge`.

This is the quickest way to judge the mechanism. It needs four values in `.env`, no GitHub App and no image of ours:

```sh
cp .env.example .env
make judge
```

It starts Postgres and a process that keeps a random value in memory only, captures the machine before and after a failing step, opens a copy, and checks that the value, the process and the database are the same ones. It then replays the step, tries to reach the network from a copy, and removes everything it made. It prints its limits first and ends with an error if a check fails.

`make demo` does the same, and then keeps the failed run open in the web app on your computer. Open the copy, use its terminal and replay the step. Ctrl+C removes everything.

### Run it for real jobs

This adds the runner image, the host broker, a controller with a public address, and a GitHub App of your own. [Install](docs/install.md) has every step. [Operations](docs/operations.md) has the settings, how to stop the server and start it again, how to back it up, and what to do when something does not work.

`make cleanup-plan` lists what Midstep has on the cluster, and `make cleanup-owned CONFIRM=yes` deletes exactly that. No command here buys, starts or deletes a server.

## Connecting a GitHub repository

1. Make the GitHub App once: `npm run github-app -- --origin https://YOUR-CONTROLLER`.
2. Sign in to the console and open **Repositories → Connect a repository**.
3. Install the App on the repository, choose it from the list that GitHub gives, and choose the branch and the workflow file that Midstep may take jobs of.
4. The page of the repository says what is still missing, with the line in the file, and later why each job was taken or refused.

[Connect GitHub](docs/github-app.md) has the whole way, with the App's permissions, what to do when a job does not come, and how to let somebody else in.

## Configuring GitHub Actions

Two things opt a job in, the runner and the shell:

```yaml
runs-on: [self-hosted, midstep]
defaults:
  run:
    shell: /opt/midstep/bin/midstep-shell {0}
```

If the repository has no workflow yet, the console writes one that meets every condition and opens it as a new file on GitHub's own page. The [demo workflow](.github/workflows/midstep-demo.yml) is a full example. [What is covered](docs/coverage.md) has the rules.

## Inspection and replay

- **Open the failed machine** starts a copy from the point after the failure. Fixed questions show the processes, the script and directory of the step, the changed files and the open ports, and a terminal in the browser is there for the rest. Closing the terminal leaves the copy running. Deleting the copy removes the machine, and another one can be opened as long as the point is kept.
- **Run this step again** starts a new copy for each attempt, from the point before the step. Run it unchanged to see whether the failure comes back, or choose a later commit of the same branch to see whether it fixes the step.
- **What it says about the outcome:** "Failure reproduced" is a good result of a replay, and not an error of Midstep. An attempt that Midstep could not carry out is counted apart from one that failed. A replayed step that passes is not a passed workflow, so the page leads to the full workflow on GitHub.
- **What ends when:** a copy after ten minutes, the points of a failed job after 24 hours unless you set another time. The run then stays as history. To look into it again, start the workflow again.

## Security model

A capture holds everything the job's machine held, so treat it as a secret.

- Use Midstep for branches that you control, never for pull requests from strangers. Midstep refuses all pull requests.
- Do not use it for a job with secrets.
- A copy is created without a network, checked before use, and held by the broker.
- A job's own machine reaches the internet, and no private network, metadata address or mail server.
- Only people named by whoever runs the server can sign in. Each sees the repositories that they connected, and only GitHub's list of what they administer decides which those can be.
- Nothing is contacted until the owner has approved one cluster by its address.
- Whoever runs the server can read everything on it, and a fault in the hypervisor is outside what Midstep can catch.

[Security](docs/security.md) has the limits and the reasons.

## Real verification results

Real runs and tests against a stand-in are different things, so they are listed apart.

| What                                                                       | Where it ran                                                                                                                                                | Result                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A real GitHub Actions job from start to end                                | The live server, 30 December 2026, commit `7006934`                                                                                                         | **Shown** with [this job](https://github.com/TheWeirdDee/midstep/actions/runs/52780285988/job/163367164075): 17 of 17 checks. [Report](results/github/README.md). Two earlier versions passed the same checks: [27 December](results/history/2026-12-27-2006-140223d-github/README.md) and [the morning of 30 December](results/history/2026-12-30-0903-fc13421-github/README.md)                                              |
| The mechanism, without GitHub, on a stock image                            | The live server, 30 December 2026, commit `7006934`                                                                                                         | **Shown**: 30 of 30 checks, with a stock Postgres image. [Report](results/README.md)                                                                                                                                                                                                                                                                                                                                           |
| The same with our runner image and host broker                             | The live server, 1 January 2027, commit `b8f547e`                                                                                                           | **Shown**: 30 of 30 checks, with our runner image and the broker. [Report](results/broker/README.md). An earlier version passed on [29 December](results/history/2026-12-29-1753-2c5fca1-broker/README.md)                                                                                                                                                                                                                     |
| What points cost a whole job                                               | The live server, 27 December 2026, 40 real jobs                                                                                                             | **Measured**. See [below](#what-capture-costs-a-whole-job)                                                                                                                                                                                                                                                                                                                                                                     |
| Crashes, a reboot, full limits, repeated events                            | The live server, 26 and 27 December 2026                                                                                                                    | **Tried** with real jobs, most of it once. See [Reliability](docs/reliability.md)                                                                                                                                                                                                                                                                                                                                              |
| The console, signed in with GitHub                                         | The live server, 30 December 2026, commit `b67e38a`, with [this job](https://github.com/TheWeirdDee/shop-example/actions/runs/52857043297/job/163653813647) | **Tried**, as [our first video](https://youtu.be/t3sHB9mVunk) shows it: a copy opened 2.5 seconds after the click, its terminal answered, 5 of 5 replays failed as on GitHub, and one with the later commit passed. A script pressed the buttons. By hand it was tried on 29 December, with [an earlier job](https://github.com/TheWeirdDee/midstep/actions/runs/52576613444/job/162682358848)                                 |
| A job of another repository, from the failure to a replay with the fix     | The live server, 30 December 2026, commit `7006934`                                                                                                         | **Shown** with [shop-example](https://github.com/TheWeirdDee/shop-example), which has a service of its own and nothing of the demo: 15 of 15 checks on [its failed run](https://github.com/TheWeirdDee/shop-example/actions/runs/52857043297/job/163628858622). The service was still up in the copy, 5 of 5 replays failed as on GitHub, and the replay with the later commit passed. [Report](results/independent/README.md) |
| One failed machine for everybody, without signing in                       | The live server, 1 January 2027, commit `60c1cb0`, by a script in a browser with no cookies                                                                 | **Shown** on [the live page](https://midstep.midstep-host.boxd.sh/live): the copy was open 1.9 seconds after the press, its service gave the start time of the original and the cart that broke the test, 3 of 3 replays failed, and one with the fix passed                                                                                                                                                                   |
| Whether copies behave like the machine they were taken of                  | The live server, and a lab with virtax 0.1.30 as released and with [our patch](patches/virtax-settle/README.md), 2 January 2027                             | **Shown**: as released they do not, and with the patch they do, for the races we tried. 24 of 24 runs passed in the original, 0 of 24 in copies, and 24 of 24 in copies with the patch. [Cold copies](docs/cold-copies.md), [records](results/cold)                                                                                                                                                                            |
| Opening a failed machine on another worker                                 | The lab with two workers, virtax 0.1.30 as released, 2 January 2027, commit `bcba0bc`                                                                       | **Shown** in the lab: 40 of 40 copies on the other worker were like the original and their step failed in the same way, and 3 of 3 after the virtual machine of the first worker was killed. Both workers were on one server. Not tried on two servers. [Another worker](docs/another-worker.md), [records](results/portable/README.md)                                                                                        |
| The moment at which a flaky step was lost                                  | The live server, and the same lab, 2 January 2027                                                                                                           | **Shown** for steps whose moment we planted. Live, with virtax as released: 7 of 7 answers right. In the lab, for a race between two processes: 0 of 5 right as released, and 5 of 5 with our patch. Not tried on somebody else's flaky test. [Find the moment](docs/onset.md), [records](results/onset/README.md)                                                                                                             |
| A job that runs for a quarter of an hour                                   | The live server, 1 January 2027, commit `60c1cb0`, with [this job](https://github.com/TheWeirdDee/midstep/actions/runs/53209907617/job/164776117146)        | **Shown** once: a process from its first step was still running in the copy, 903 seconds old and with the same number, and 5 of 5 replays of the last step failed as on GitHub                                                                                                                                                                                                                                                 |
| Connecting a repository in the web app, guests, turns between repositories | Tests only                                                                                                                                                  | **Not shown live yet**. shop-example has the same owner as Midstep and was connected on the server, with `npm run enroll`                                                                                                                                                                                                                                                                                                      |
| Keeping a job out of private networks                                      | The live server, 30 December 2026, commit `7006934`                                                                                                         | **Shown** with the stock image, and on 1 January 2027 with our runner image: the machine reached the internet, and of 15 packets that it sent to private networks, the metadata address and a mail server, none left the server                                                                                                                                                                                                |
| Controller, step shell, broker, web app                                    | `npm test` and `npm run test:e2e`, on every push                                                                                                            | **Tested** against a stand-in for the cluster. This shows our side only, and nothing about virtax                                                                                                                                                                                                                                                                                                                              |

The demo job fails on purpose. Its red cross on GitHub is the failure that Midstep is shown with, and not a failed check of this repository, which has a workflow of its own named CI.

In the real job, with its machine gone:

- a copy still had the same process with the same value in its memory, and the same Postgres server with the bad row in it;
- 20 of 20 replays of the failed step ended with exit code 1, as on GitHub, and with the source fix applied the replay passed;
- of 59 packets that copies sent, none left the server;
- GitHub's record of the job was the same as before.

A new record never replaces an old one. Earlier ones are kept in [results/history](results/history). [Evidence](docs/capabilities.md) lists each part and how we know that it works. The controller uses the same list: inspection and replay stay off until they have been shown on the cluster it is connected to.

## Performance benchmarks

One nested virtax server (a virtual machine with 8 CPUs), with the controller on the same server. Medians, in milliseconds:

| Timing                   | [Stock Postgres image](results/README.md) | [Runner image and host broker](results/broker/README.md) | [Real GitHub job](results/github/README.md) |
| ------------------------ | ----------------------------------------- | -------------------------------------------------------- | ------------------------------------------- |
| Capture ready            | 78                                        | 56                                                       | 202                                         |
| Step held                | 445                                       | 198                                                      | 266                                         |
| Empty step, captured     | 880                                       | 390                                                      | –                                           |
| Empty step, not captured | 340                                       | 170                                                      | –                                           |
| Inspection fork ready    | 431                                       | 428                                                      | 612                                         |
| Replay fork ready        | 521                                       | 479                                                      | 765                                         |
| Replayed step            | 260                                       | 240                                                      | 230                                         |

"Capture ready" is virtax's time and "Step held" is how long the job stands still for it. For "Capture ready", the p95 of 43 was 111 ms and 82 ms, and none failed. The real job has only 3 captures, between 69 and 576 ms, so its median says little. Everything is slower while others keep the computer below our server busy. [How results are measured](docs/benchmarks.md) has numbers from such a time, and says what each timing means.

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

## Reproduce it

| To repeat                                                                          | Run                                                                                                        | Needs                             |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------- |
| The checks that need no cluster: secret scan, format, lint, types, build and tests | `npm run check`                                                                                            | Node.js 24                        |
| The browser tests, at three sizes, with accessibility checks                       | `npx playwright install chromium`, then `npm run test:e2e`                                                 | Node.js 24                        |
| The mechanism, with a stock Postgres image                                         | `make judge`                                                                                               | A virtax cluster                  |
| The timings                                                                        | `make test-live`                                                                                           | A virtax cluster                  |
| The same with the runner image and the host broker                                 | `npm run judge -- --broker`, on the server                                                                 | The two images                    |
| Whether copies behave like the original                                            | `npm run cold-copies`                                                                                      | A virtax cluster                  |
| Opening a failed machine on another worker                                         | `npm run judge-portable`                                                                                   | A virtax cluster with two workers |
| The search for a planted moment                                                    | `MIDSTEP_MAX_POINTS=24 npm run onset -- --fixture draw`                                                    | A virtax cluster                  |
| The checks of a real GitHub job                                                    | Start the [demo workflow](.github/workflows/midstep-demo.yml), wait until it fails, then `make judge-full` | A GitHub App                      |

`make judge-full` compares copies of the job's machine with what the job printed into its log on GitHub, replays the failed step, and checks that GitHub's record has not changed. The CI of this repository runs the first two rows on every push. It has no access to a cluster, so the live runs were started by hand.

Every report under `results/` is written by the command that ran, and names the commit, the virtax build, the server and the date. [How results are measured](docs/benchmarks.md) explains each number.

## Known limitations

|                           |                                                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Works                     | `run:` steps on Linux x86-64, every capture mode, inspection, the terminal, replays, replays with a source change, several jobs at once, recovery after a crash or a restart of the server |
| Runs, but is not captured | Steps that use an action, `run:` with another shell or inside a composite action                                                                                                           |
| Does not work             | Container jobs and service containers, steps that need `sudo` or Docker, Windows, macOS and arm64 runners                                                                                  |
| Refused on purpose        | Pull requests, forks, and branches and workflows that were not connected                                                                                                                   |
| Not tried                 | Two servers with a network between them, the loss of a server or of the shared storage, bare metal, jobs that run for longer than a quarter of an hour                                     |

A replayed step has no network, so a step that needs one fails in a copy. Two copies of one point share a machine id, and the random number generators that programs had seeded before. [What does not survive](docs/mechanism.md#what-does-not-survive) has the rest.

## What was built during the hackathon

Everything in this repository. The first commit is of 25 December 2026, and no earlier code was used:

- the pause around a step, and the step shell that waits in it;
- the host broker, which is a virtax host service;
- the controller: runner machines, points, copies, replays, source changes, limits, retention, and the clean-up after a crash;
- the GitHub App, the reading of workflow files, and the way to connect a repository;
- the web app, with the public pages and the console;
- the search for the moment at which a run was lost;
- a [change to virtax's virtual machine monitor](patches/virtax-settle/README.md), with its tests, and the program that shows what it is for;
- the test that opens a failed machine on another worker, also after the virtual machine of the first one was killed;
- the programs that check all of this on a real cluster, and the records that they wrote.

It stands on work of others: virtax and its SDK, GitHub's own runner, Postgres in the demo, and the npm packages in [package.json](package.json).

## License

[Apache-2.0](LICENSE), except for [patches/virtax-settle](patches/virtax-settle/README.md), which is a change to virtax and has virtax's licence. virtax has a licence of its own, and whoever runs a cluster has to accept it. See [NOTICE](NOTICE).
