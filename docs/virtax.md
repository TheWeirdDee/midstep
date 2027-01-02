# How Midstep uses virtax

Midstep is not an application that happens to be deployed on a virtual machine. The machines are what it works on. It makes one for each CI job, stops time in it before each step, and makes new machines out of those moments. Take virtax away, and what remains is a list of job names.

This page goes through each part of virtax that Midstep needs: the call it makes, what it is for, what happens when the call goes wrong, and how we know that it works. All calls go through virtax's own TypeScript SDK, in one file, [sdk.ts](../controller/src/virtax/sdk.ts), and in the program of the [host broker](../services/host/src/main.ts). The snippets here are shortened from those two.

| Part of virtax                                            | Why Midstep needs it                                                                      |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [Points](#points)                                         | To keep a CI machine as it was before a step, and as it was when the step had failed      |
| [Memory in a point](#memory-in-a-point)                   | So that the database, the processes and what they held are still there, and not restarted |
| [Machines from a point](#machines-from-a-point)           | To look into the failure, or run the step again, without building the environment anew    |
| [Machines from an OCI image](#machines-from-an-oci-image) | To give every job a new GitHub runner that nothing else has used                          |
| [Host services](#host-services)                           | To know which machine is asking, from somebody who cannot be lied to                      |
| [Egress rules](#egress-rules)                             | To make copies that cannot send anything, and jobs that cannot reach private networks     |
| [The management channel](#the-management-channel)         | To look into machines that have no network                                                |
| [Labels](#labels)                                         | To find what was made when an answer was lost, and to delete only what is ours            |

## The hard part

Copying a virtual machine is one call. Copying a CI runner while it is working is a different matter, because the copy does not know that it is one. It wakes up in the middle of a job, with GitHub's session in its memory and the next line of a script to run. If it goes on, a step runs twice: a second deployment, a second migration, a second mail. And GitHub hears from two machines that are both the runner of this job.

It gets worse on closer look:

1. **The copy has everything that the original has.** Its memory, its files, its keys and its process numbers are the same. Only its host name and its address are new, and a program that does not look has no reason to.
2. **There is no moment "after the copy was made" in which to tell it.** Its first instruction is the one that the original was about to run.
3. **An accepted capture is not a point yet.** If the step begins before the point is ready, and the capture then fails, there is nothing to go back to.
4. **The step has already failed by the time it matters.** The second point has to be taken after the failure and before GitHub hears of it, because the job ends then and its machine is deleted.
5. **Every program in this can die at any moment**, and an answer from the cluster can be lost after the work was done.

What Midstep does about it:

1. **The step is captured while it asks for permission.** The [step shell](../shim/bin/midstep-shell) stops before the script and asks "may I start?", again and again. The point is taken in the middle of that. So both machines wake up in a state in which they do nothing without a new answer.
2. **The answer depends on which machine asks, and virtax says which one that is.** The question goes to a host service. That asks the virtax worker whose address the question came from. The machine's own opinion is never used. A copy is told to hold.
3. **The original is let go when the point is `ready`**, not when the capture was accepted.
4. **A second question after a failure** holds the shell once more, before it returns the exit code to GitHub's runner.
5. **A copy has no way out from its first instruction**, because the rule is a part of the request that makes it. Even one that ran on could reach nobody.
6. **If nobody answers for a minute**, the shell compares its host name and address with the ones it had before. virtax gives a copy new ones, so it stays where it is, and only the original goes on.

Each of these alone would leave a gap. [How it works](mechanism.md) has the whole sequence, and why we did not use [virtax's hooks](mechanism.md#why-a-host-broker-and-not-virtaxs-hooks) for this.

## Points

```ts
const point = await client.machine.capture(machine, { name, labels });
await client.waitForReady(await client.point.get(point.id), { signal });
```

A [point](https://docs.virtax.dev/concepts/points) is taken before each covered step, and one more when a step fails. The job's machine keeps running. [checkpoints.ts](../controller/src/checkpoint/checkpoints.ts) decides when, and lets the shell go on only when virtax reports the point as `ready`. The point counts from the moment when the original asks once more after that: this shows that its shell was still waiting when the memory was captured.

**When it goes wrong.** The step runs without a point, and the timeline says why. A capture that takes longer than 45 seconds is given up. One that virtax refuses because a disk is between two owners is asked for again. After a crash of the controller the capture is picked up where it was, with one point and not two. Capture never makes a step fail.

**How we know.** Live: "The failed step has a ready point from before it and one from after it", and "The step ran exactly once in the original and its exit code came through". On the live server the controller was [killed during a capture](reliability.md#tried-on-the-live-server). Tests: [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "is not released when the capture is accepted, only when the point is ready", [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "a restart in the middle of a capture resumes it, with one point".

## Memory in a point

There is no call for this. It is what a point is, and the reason why Midstep exists: a cache or a snapshot of files would bring back what was on the disk. The Postgres server that was running, its connections, and a value that a process kept in memory would be gone.

**How we know.** Both of our witnesses are values that are in no file. The job starts a process that makes a random value and keeps it in memory only, and it starts Postgres. It prints a hash of the value, the process's number and start time, and the start time of Postgres into its log on GitHub. Long after the job's machine was deleted, a copy still has that process, with that value, and that server, not restarted. The [report of the real job](../results/github/README.md) compares each with GitHub's own log.

**Its price.** A secret in a job's memory is a secret in every point, so Midstep is [not for jobs with secrets](security.md#limits-you-should-know). And what a copy cannot keep is listed under [What does not survive](mechanism.md#what-does-not-survive).

## Machines from a point

```ts
const point = await client.point.get(id);
await client.disk.copy(frozen, { name, labels }, { wait: true, signal }); // for each disk of the point
await client.machine.create({
  name,
  labels,
  from: await client.image.point(point, { disk: copyOfTheBootDisk }),
  devices: [client.machine.device.net({ name, network: aNewOne, egress: false }), ...copiesOfTheOtherDisks],
});
```

Every inspection and every attempt of a replay is a machine of its own, made from the point, with a network and disks that nothing else uses. [forks.ts](../controller/src/replay/forks.ts) makes it, reads it back from virtax, and compares. If its label, its networks, its rules or its disks are not exactly what was asked for, it is deleted before a command runs in it.

**When it goes wrong.** A network, the disks and the machine have to be made for one copy, and the controller can die between any two. Each is written down before it is asked for, and all are removed together. If the server has no room, the copy waits for its turn. If the point is gone from the cluster, the answer says so, instead of an exit code that nobody measured.

**On another worker.** A point that is `ready` is in the storage that all workers share, and `on` in the request names the worker for the copy. Midstep leaves that to the cluster. [In a lab with two workers](another-worker.md) a machine that failed on one of them opened on the other.

**How we know.** Live: "Forks and the original do not see each other’s writes", "Closing a fork removes its machine, network and disks", "After the original is gone, its failure point still opens for inspection", "If a point is gone from the cluster, the replay says so instead of giving a result". Tests: [virtax-sdk.test.ts](../controller/test/virtax-sdk.test.ts): "capture, then a fork on its own network with no egress and its own disk", [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "a fork that is not what was asked for is torn down before anything runs in it".

## Machines from an OCI image

```ts
const template = await client.disk.fromImage('ghcr.io/…/midstep-runner@sha256:…', { name, labels }, { wait: true, signal });
const disk = await client.disk.copy(template.id, { name, labels }, { wait: true, signal });
await client.machine.create({ name, labels, from: await client.image.oci(disk.id), cpus, memory, devices });
```

When GitHub asks for a runner, [jobs.ts](../controller/src/queue/jobs.ts) starts a new machine from a copy of the imported [runner image](../runner-image). The image is imported once. Each job gets a copy of that disk, and nobody after it. Then the controller registers one runner with GitHub, for one job, and writes the registration into the machine as a file, which the runner reads once and deletes.

**When it goes wrong.** Two first jobs share one import. If somebody removed the image from the cluster, it is imported again. If the machine does not get the network that was asked for, it is deleted before GitHub is asked for a runner. When GitHub gives the runner to another job than the one it was started for, the two swap machines. A machine that starts a second time, as after a power cut, sees that it has run before and never becomes a runner again.

**How we know.** Live: "The runner that GitHub gave the job to is the machine that Midstep started for it". Tests: [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "a restart in the middle of provisioning makes no second machine and leaves none", [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "two first jobs share one import", [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "when GitHub gives the runner to another job, the work follows the runner".

## Host services

```ts
const runtime = await hostServiceRuntime();
const machine = await runtime.whoIs(request.socket.remoteAddress); // asked anew for every request
if (machine?.labels['midstep.role'] !== 'original') return hold();
```

A [host service](https://docs.virtax.dev/setup/services) runs on each worker, beside the machines, at an address that they can reach. Ours is the [broker](../services/host/src/broker.ts). It is the only thing of Midstep's that a machine can talk to. It knows two questions, and for each it asks the worker which machine has the address that the question came from. The label `midstep.role` was written by the request that made the machine, and nothing in the machine can change it.

This is what makes the copy's question different from the original's, although both send the same bytes. For a copy the broker answers `hold`, and nothing that it said goes further.

**When it goes wrong.** Doubt means hold. A machine that the worker does not know, one of another installation, a controller that does not answer and an answer that is not understood never turn into permission. An original whose broker is gone finishes its job without points.

**How we know.** Live: "A copied step shell asks for permission and is held; the step does not run in the copy". For this the driver leaves the copied shell alive and watches it wake up, ask, and be refused. Tests: [broker.test.ts](../services/host/test/broker.test.ts): "a fork, a stranger and somebody else’s machine are held here, and nothing they say goes further", [broker.test.ts](../services/host/test/broker.test.ts): "a controller that fails or talks nonsense never turns into permission", [shell.test.ts](../shim/test/shell.test.ts): "when the broker is out of reach and the machine has another name and address".

## Egress rules

```ts
client.machine.device.net({ name, network, egress: false }); // a copy
client.machine.device.net({ name, network, egress: [{ action: 'deny', to: '10.0.0.0/8' } /* … */] }); // a job
```

A copy has `egress: false`. A job needs the internet, for its checkout and its packages, but not the networks behind the server. So [egress.ts](../controller/src/virtax/egress.ts) closes every private and special range to it, the metadata address of the clouds among them, and mail. virtax applies the rules before the machine runs its first instruction, and both kinds of machine are read back before use.

**When it goes wrong.** Rules that come back different, by even one line, count as other rules. The machine is removed and the job or the copy ends with that reason.

**How we know.** From inside a copy, [a set of scripts](../fixtures/negative) tries IPv4, IPv6, DNS, the metadata address, the gateway and the original. The same scripts run in the original first, where they have to get through, because a test that reaches nothing anywhere proves nothing. From outside, the server's own network devices are watched meanwhile. Live: "A fork reaches nothing: IPv4, IPv6, DNS, metadata, its gateway or the original", "Seen from the server: packets of the original leave it, and no packet of a fork does", "A job’s own machine reaches the internet, and no private network, metadata address or mail server". Tests: [virtax-sdk.test.ts](../controller/test/virtax-sdk.test.ts): "a machine for a job is created with every private network closed to it, and read back as that", [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "a machine whose network is not what was asked for never gets a runner".

## The management channel

```ts
const process = await client.machine.spawn(machine, ['/opt/midstep/bin/midstep-replay'], { user, signal });
const terminal = await client.machine.connect(machine, { terminal: { columns, rows } });
await client.machine.fs.write(machine, path, bytes, { mode: 0o600, user: 'runner' });
```

A copy has no network, and still can be used: virtax runs commands, opens terminals and writes files in a machine without one. Through this channel Midstep first ends the copied runner, then asks the fixed questions of an inspection, runs the replayed step, applies the source change, and connects the [terminal](../controller/src/api/terminal.ts) in the browser.

**When it goes wrong.** Each command has a time limit, and only the first part of its output is kept, so that a step that prints without end fills nothing. If the copied runner cannot be ended, the copy is deleted and nobody gets access.

**How we know.** Live: "A terminal opens in a fork over the management channel", "A replay that does not end is stopped at the time limit". Tests: [virtax-sdk.test.ts](../controller/test/virtax-sdk.test.ts): "exec keeps exit codes, maps signals and caps output", [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "a copied runner that cannot be stopped means no replay".

## Labels

```ts
labels: { 'midstep.ns': namespace, 'midstep.op': operationId, 'midstep.role': 'original' | 'fork', 'midstep.holder': holder }
await client.machine.list({ labels: { 'midstep.ns': namespace, 'midstep.op': operationId } });
```

Every machine, disk, network and point gets these four in the request that makes it, never afterwards. `op` is the number of a request that was [written to the database](../controller/src/domain/operations.ts) before it was sent. If the answer is lost, or the controller dies before it can write the answer down, the thing is found by that label and used. It is not made a second time, and not forgotten.

**When it goes wrong.** What virtax does not delete is tried again until it is gone, and keeps its place in the limits until then. Something with our namespace that no record explains is set aside for the owner to look at. Something without our namespace is never touched, whoever asks.

**How we know.** Live: "A copy whose creation was never confirmed is found by its label and removed", "A thing that nobody recorded is set aside, not deleted", "At the end nothing that Midstep made is left on the cluster". Tests: [lifecycle.test.ts](../controller/test/lifecycle.test.ts): "a machine whose answer was lost is found by its label and used, not made again", [virtax-sdk.test.ts](../controller/test/virtax-sdk.test.ts): "removal refuses anything outside the namespace, and treats an already-gone thing as removed".

## What we learned on the way

These are not in our code by plan. Each came out of a live run or a test, and each has a line there that deals with it.

- **A copy is slower than its original at first, and that can change what happens in it.** Its memory is fetched page by page when it is first touched. For looking into a failure, or for running a step again from the start, this is a few milliseconds that nobody notices. It decides a race that is open at the moment of the capture. [Copies that do not behave like the original](cold-copies.md) shows it, and an experimental change to virtax that removes it. virtax [confirmed it](https://github.com/boxd-sh/virtax/issues/3355) and [documents it](https://docs.virtax.dev/concepts/points).
- **The frozen disks of a point carry the labels of the disks they were taken from.** Who looks for a lost disk by its label can find a frozen one instead, or delete a point's disk as an orphan. Midstep leaves them out of its lists.
- **After a restart of the server, virtax starts the machines again that were running.** For a web server this is right. A CI runner would come back with a registration that is used up, and hold its place for half an hour.
- **A machine without egress can still ask virtax's name server.** We saw the questions arrive on the worker, get the answer "no such name", and go no further.
- **Host services stay reachable for a machine without egress.** Without that a copy could not ask, and would have to guess. It also means that the broker has to be the one that says no.
- **Stopping a machine takes seconds.** When it was done in the same round of work that starts captures, the first step of the next job stood still for it.

## What we do not use

- **Virtax's hooks** before a capture and after a start from a point. [The comparison](mechanism.md#why-a-host-broker-and-not-virtaxs-hooks) says why.
- **Hibernation and moves of a running machine.** A job lives for minutes. A copy on another worker is made from its point instead.
- **Public ports.** No machine of Midstep's can be reached from outside.
- **More than one worker, on the live site.** It has one. In a lab with two, [a failed machine was opened on the other one](another-worker.md), also after the virtual machine of the first had been killed. Both were on one server. The broker was not installed there.
