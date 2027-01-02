# Open a failed machine on another worker

A failed machine is worth keeping only if it can still be opened. Until now everything in this repository ran on one server. So one question was open: is a failure tied to the worker on which it happened?

**It is not.** In our lab a step failed on one worker, and copies of that machine ran on another one, with the same memory, the same processes and the same database. It also worked after we had killed the virtual machine of the first worker. Both workers were virtual machines on one server, and the shared storage was on the worker that stayed. So this shows the loss of a worker, and not the loss of a server or of its storage.

virtax makes this possible: a point that is `ready` is kept whole in the storage that the workers share, and a machine can be made from it on each of them. The test shows that what Midstep needs from a copy is still true there.

## What is tested

`npm run judge-portable` needs a cluster with two workers, and no GitHub. It uses the same classes as the product for points, copies and clean-up.

1. **A step fails on worker A.** The machine has Postgres with five orders, and a process with a random value that is in its memory and in no file. The step finds a bad order and ends with exit code 1. Midstep has a point from before the step and one from after it.
2. **Copies are started on worker B**, one after the other, and as many on worker A to compare with. virtax is told where each one goes, in the request that makes it.
3. **Where the copy is, is read back from virtax** before anything runs in it. If it is not on the worker that was asked for, the copy is removed and the whole test ends with an error. A copy that landed on A would look like a success and show nothing.
4. **In a copy of the failure** the value in memory, the number and start time of its process, the kernel's own id for this start, the start time of Postgres and every row are compared with the original. The process has to be running: its counter has to go up.
5. **In a copy from before the step** that step runs again. It has to end with the same exit code and the same output, byte for byte.
6. **One more copy on B** tries to get out, on ways that the original can use, and writes rows. It must reach nothing, and the original must not see the rows.
7. Then all of it again, **from B to A**.

With `--lose-with` and `--back-with` it goes one step further. The step fails once more on worker B. Before anything is copied, a command takes that worker away. Then the failure has to open on worker A.

## What came out

Two workers in our lab, virtax 0.1.30 as released, SDK 0.1.21, on 2 January 2027, with commit `bcba0bc`:

| It failed on | Opened on | Like the original | Running after | The same on its own worker | Like the original |
| ------------ | --------- | ----------------- | ------------- | -------------------------- | ----------------- |
| Worker A     | Worker B  | **20 of 20**      | 3.3 s         | 1.7 s                      | 20 of 20          |
| Worker B     | Worker A  | **20 of 20**      | 1.7 s         | 1.6 s                      | 20 of 20          |

Times are medians, from asking for the copy until it ran, with its own network and disks made first. Each count is a copy of the failure that had everything of step 4, and a second copy in which the step ended as in step 5. The 16 ways out that were tried all stayed closed, and the original saw none of the rows that a copy wrote.

**With worker B killed** it held 3 of 3 times. We ended its virtual machine at once, without a shutdown. The cluster noticed after 27 to 28 seconds. Then the failure opened on worker A, 1.1 s to 1.7 s after it was asked for, and its step failed there in the same way.

**An earlier run did not hold.** All 40 copies on the other worker were like the original, but two of the 40 on the same worker were refused. Our own script in the copy, which ends what is left of the original's step shell, said that it had not managed to. Such a copy is thrown away, as it should be. It did not come up again in 700 more copies, so we do not know what was left. The script now ends what it finds again and again for up to eight seconds, has [a test of its own](../shim/test/quarantine.sh), and the numbers above are from after that. [That run is kept](../results/portable/earlier/two-copies-refused.json).

[All records](../results/portable/README.md), as JSON.

## When it does not hold

The test has to be able to fail, or it shows nothing. It is run against virtax's own stand-in for a cluster (`virtax/testing`) with faults put in, and [these tests](../bench/test/portable.test.ts) check that each one is noticed: a copy on the wrong worker, an original on the wrong worker, lost memory, a Postgres that was started again, a copy with a network, and a database that two machines share.

On the lab cluster with one of its two workers taken out of placement, it refuses to start: "This needs two workers of the same architecture that take machines". It made nothing.

The first run in the lab failed too, twice over, and both faults were ours. We had read the kernel's id only after the capture, and Linux makes that up when somebody first asks for it, so each copy had another one. And a worker with 8 GB had no room for two machines of 4 GB, which was reported as what it is: a copy that could not be used.

## What this does not show

- **It was a lab.** Both workers were virtual machines on one server, with processors of the same kind. The server itself never failed. Two servers with a network between them were not tried, and the times say nothing about virtax on real hardware.
- **The shared storage was on worker A**, as an NVMe disk over TCP. When we killed worker B, the storage stayed. If the storage is lost, so are the points.
- **No GitHub job was in it.** The host broker was not installed in this cluster, so the questions of the step shell went over the management channel, as they do in `make judge`.
- **Our live site has one worker.** Nothing was moved there.
- **The finding about [cold memory](cold-copies.md) holds here as well**, and more so: what a copy touches first may have to come from the other machine. The step here has no race in it.

## Try it

On a cluster with two workers that is yours to use:

```bash
npm run judge-portable -- --json portable.json
```

It needs the same [approval in the environment](install.md) as every command that makes machines. `--copies` sets how many, and `--from` and `--to` name the workers. Exit code 0 means that everything held, 1 that something did not, and 3 that there is no second worker. `MIDSTEP_GUEST_MEMORY_MIB` makes the machines smaller, if two of them do not fit on one worker.
