# How it works

Midstep runs a GitHub Actions job in a virtax microVM. Before each covered step it asks virtax for a **point**: a capture of the machine's memory, processors, devices and disks. If the step fails, it takes a second point before GitHub hears of the failure. A **copy** is a new machine started from one of these points.

## One step, from start to end

1. The runner starts the step with Midstep's shell instead of `bash`. The shell keeps a copy of the script, the environment and the working directory inside the machine.
2. The shell registers with the **host broker**, a small program that runs beside the machines on the same server. The broker asks the virtax worker which machine is calling. The machine cannot name itself.
3. The controller answers with a barrier. The shell says that it is ready (`arm`) and from then on does nothing but ask whether it may go on.
4. The controller captures the machine and waits until the point is `ready`. An accepted capture is not enough, because it can still fail.
5. The controller lets the shell go on. The step runs once, with the same options as `shell: bash`.
6. If the step fails, steps 2 to 4 happen again with a second barrier. The shell then returns the step's own exit code to GitHub.

If no point can be taken in time, the step runs without one, and the timeline says so. Capture never makes a step fail.

## Why a copy does not run the job a second time

A point contains the shell at the moment it was waiting. A copy therefore wakes up believing that it is the original. Four things stop it from acting on that:

- **The barrier.** From `arm` on, the shell only goes on after an explicit answer. The broker sees another machine, with the label `midstep.role=fork`, and answers `hold`.
- **The network.** The request that creates the copy says `egress: false`, so no instruction ever runs in it with a way out.
- **The check before use.** Midstep reads the new machine back. If its label, network or disks are not exactly what was asked for, the machine is removed before any command runs in it.
- **Quarantine.** The first command in a copy ends the copied runner and shell. The services the job started stay up.

If the broker cannot be reached for a long time, the shell compares its host name and address with the ones it had before. virtax gives both anew to a copy, so a copy stops there as well.

## Why a host broker, and not virtax's hooks

virtax can tell a program in a machine that something is about to happen to it, or has happened. A [guest service](https://docs.virtax.dev/setup/services) can ask for three such hooks: `before-capture`, `after-start-from-point` and `after-wake`. The second one sounds like what a copied step shell needs. We chose a host service instead, for these reasons:

| Question                                              | Hooks in the machine                                                                                                                    | Host broker                                                                                                                              |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| What happens when nobody answers?                     | virtax goes on after 10 seconds. "A hook that fails or runs long holds nothing up"                                                      | The shell waits for about a minute. Then it goes on only if its host name and address are the ones from before, which a copy's never are |
| When may the step start?                              | There is a hook before a capture and none for when the point is ready, and a capture can still fail after it was accepted               | When the controller has seen that the point is `ready`                                                                                   |
| Can the copied shell run before it hears of the copy? | The documentation does not say whether copied processes wait for `after-start-from-point`. It says that a copy starts with them running | No. It was already waiting when the point was taken, so it needs a new answer to go on                                                   |
| Who says which machine this is?                       | A program in the machine, next to the job's own code                                                                                    | The virtax worker, from the address the question came from. Nothing in the machine can change that                                       |

The choice has a price:

- Each server needs one more program, with a secret that it shares with the controller.
- A copy can reach that program, although it has no network. It is the only thing of ours that a copy can talk to, and it answers `hold`.
- The shell asks again and again while it waits: every 0.05 seconds at first, and every half second when it takes longer. A step can start that much later than it could.
- If the broker is down, steps run without points.

Hooks would do some things better. A copy would learn at once that it is one, and could give itself a new machine id, which copies now share. That would be a good addition to the broker. It could not replace it, because of the first row. We compared the two from virtax's documentation in December 2026 and have not tried the hooks on a cluster.

## Opening the failed machine

The copy starts from the point after the step. Each of its disks is copied first, because the disks of a point are read-only and belong to it. The process list, Postgres and open files are as they were at the failure. The copy ends when you end it or after ten minutes, counted from when it opened. If there is no room for it, it waits for up to ten minutes first.

The copy does not have to run on the worker where the job ran. A point that is ready is in the storage that virtax's workers share, and virtax picks a worker for the copy. [In a lab with two workers](another-worker.md), both on one server, the failed machine also opened after the virtual machine of the first worker had been killed. If the shared storage is lost, so are the points.

## Running a step again

Each attempt gets a copy of its own, from the point before the step. A helper runs the recorded script with the recorded environment and directory, once. When it ends, the copy is removed. Attempts do not see each other or the original.

You can add a source change between the job's commit and another commit of the same branch. Midstep refuses changes to dependencies, migrations, build files, workflows and generated files, because what they affect had already happened when the point was taken.

Midstep reports what it saw: how many attempts were asked for, how many ended, and how. It does not call a step flaky, and an attempt that passes is not a passed workflow.

## Which points are kept

| Mode                | Points                                                                                             | Can be opened   | Can be run again   |
| ------------------- | -------------------------------------------------------------------------------------------------- | --------------- | ------------------ |
| `rolling` (default) | One before each step, where a new one replaces the last. The failed step keeps both of its points. | The failed step | The failed step    |
| `full-history`      | One before each step, all kept if the job fails                                                    | The failed step | Every covered step |
| `failure-only`      | One after the failed step                                                                          | The failed step | No                 |
| `disabled`          | None                                                                                               | No              | No                 |

If the job does not fail, all its points are removed. If it does, they are deleted after the repository's retention time. When there is no room, the oldest point of a step that passed goes first, and the next step waits until its place is free, for at most ten seconds. The two points of a failed step are never given up for another one, and a point before a step never takes the last place, because the step may fail and need it. A step that gets no point runs without one.

## What does not survive

- Connections to anything outside the machine.
- The clock, which jumps to the present.
- The host name and IP address. The machine id is the same in every copy. So is a random number generator that a program had seeded before. The kernel's own random numbers differ: copies of one point that drew from `/dev/urandom` [drew different ones](onset.md).
