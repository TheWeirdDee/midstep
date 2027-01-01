# Operations

## Settings

The controller reads its settings from the environment or from `.env`. [.env.example](../.env.example) lists all of them with their defaults. A value that is missing or wrong stops the start, and the message names the variable but never its value.

| Limit                | Variable                                         | Default                |
| -------------------- | ------------------------------------------------ | ---------------------- |
| Machines at a time   | `MIDSTEP_MAX_MACHINES`                           | 3                      |
| Of these, runners    | `MIDSTEP_MAX_ORIGINALS`                          | 1                      |
| Processors           | `MIDSTEP_MAX_CPUS`                               | 6                      |
| Memory (MiB)         | `MIDSTEP_MAX_MEMORY_MIB`                         | 12288                  |
| Points               | `MIDSTEP_MAX_POINTS`                             | 8                      |
| Size of each machine | `MIDSTEP_GUEST_CPUS`, `MIDSTEP_GUEST_MEMORY_MIB` | 2 processors, 4096 MiB |
| Longest job          | `MIDSTEP_JOB_TTL_MINUTES`                        | 30                     |
| Longest standstill   | `MIDSTEP_QUEUE_TTL_MINUTES`                      | 30                     |
| Open copy            | `MIDSTEP_SESSION_TTL_MINUTES`                    | 10                     |
| One replay           | `MIDSTEP_REPLAY_TIMEOUT_SECONDS`                 | 120                    |
| Wait for one point   | `MIDSTEP_CAPTURE_DEADLINE_SECONDS`               | 45                     |

When several repositories wait, they take turns. A repository that only guests have connected has at most half of the places for points, and at least two. `MIDSTEP_JOB_NETWORK` says what a job can reach, see [Security](security.md#what-a-jobs-own-machine-can-reach).

These defaults suit a server with 8 processors and 32 GB of memory, which is what all our live runs used. Runners go before copies when there is not enough room for both.

An open copy has its time from when it opens. Before that it waits for room for as long at most.

The longest standstill is how long a job or a replay stays in the queue while no machine is at work. As long as machines run within their own time limits the queue moves, and nobody in it runs out of time. So the last job of a long matrix does not end only because the ones before it are still working.

## After a restart

Everything the controller does is written to its SQLite database before it does it. After a restart it:

- looks up, by label, every request to virtax that never got an answer, so nothing is made twice or lost;
- ends jobs and copies that were being started, and removes their machines;
- keeps running jobs and waits for their barriers again;
- asks GitHub about jobs whose events it may have missed;
- ends a job whose machine is gone, as after a restart of the whole server.

## Stop the server and start it again

There are two kinds of machines here, and Midstep looks after one of them. It starts and deletes the machines, copies and points **on** your server. The server itself is yours: Midstep never starts, stops or deletes it.

Before you stop the server, let running jobs end, because a job that runs at that moment is lost. Then stop it the way your provider does it, and keep its disk. The disk holds the database, the imported image, and the points.

After the start, virtax and the controller come up by themselves if their systemd units are enabled. Look at **Cluster** in the web app: it says whether the cluster answers. We tried this on 26 December 2026. The server was ready after about a minute, with the points from before, and the next real job passed all checks.

**Then open one copy.** That the cluster answers does not mean that it can start machines. virtax keeps the memory of machines in a kernel module that is built for one kernel, and a provider can start your server with a newer one. This happened to us on 30 December 2026: the server came back with kernel `6.18.0-boxd7` instead of `6.18.0-boxd6`, and without the headers of it. The control plane answered, so the console said that the cluster is connected, but no copy opened. `systemctl status virtax-worker` had the reason: `Module virtax_host not found`. With the headers of the new kernel, the module is built again:

```sh
sudo apt-get update && sudo apt-get install linux-headers-$(uname -r)
sudo modprobe virtax_host
sudo systemctl restart virtax-worker
```

After that, the points from before the stop opened as they had before.

If your provider can put a server to sleep with its memory, and wakes it when somebody calls, that is quicker than a stop. We tried it on 31 December 2026: the site answered 1.6 seconds after the first request, and a failed machine opened from its point. While the server sleeps, points past their date are not deleted. That happens after it wakes.

What does not wait for you is time (except for the one job that you [open to everybody](security.md#one-failed-job-for-everybody)). A point has a date on which it is deleted, and it passes while the server is off too. The default is 24 hours, and you can set 1 to 72 for each repository. After that date the run stays in the console as history, the way it was recorded, but no copy can be started from it. To look into it again, start the workflow again on GitHub. That is a new job with new points, and not the old failure.

If you delete the server or its disk, the points are gone for good, and with them every way to open those runs. Recorded evidence under `results/` does not depend on it.

## While something else is away

- **virtax does not answer, or refuses to delete something.** The controller tries again after 2, 4, 8 seconds and so on, and then every five minutes for as long as it takes. A machine keeps its place until it is really gone, so there are never more machines than the limits say. After eight tries the log has a warning, and the thing is listed under **Cluster** in the web app as stuck. When virtax is back, everything is removed and the places are free again.
- **One list from virtax lacks a point.** A point is only given up when it is missing for at least 30 seconds, in two lists.
- **GitHub does not answer.** Its events wait in the database and are tried for an hour. Captures, copies, replays and clean-up go on in the meantime, because the controller asks GitHub next to its rounds of work and not in them.
- **Two controllers on one database.** Only the one with the lock works. The lock lasts 15 seconds and is renewed every five by a timer of its own. A controller that stood still and lost it stops what it was doing, and starts as after a restart when it gets the lock again.

Every machine, network, disk and point carries the labels `midstep.ns` and `midstep.op`. Midstep only removes things that carry its own namespace. A thing it cannot explain is set aside, not deleted.

[Reliability](reliability.md) has the tests of this on a real cluster.

## Clean up by hand

```sh
make cleanup-plan                # lists what belongs to this installation
make cleanup-owned CONFIRM=yes   # deletes exactly that list; stop the controller first
```

## Back up

Copy the database with `sqlite3 var/midstep.db ".backup FILE"`. It holds webhook payloads, logs of replays, and hashes of session tokens, so keep the copy private. It holds no API key, private key or runner registration. Points live in virtax and are not part of the copy.

## When something does not work

| What you see                                               | Why                                                                                                                  | What to do                                                                                                                                           |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Infrastructure not connected"                             | The lock is on, or a value is missing                                                                                | Read the sentence below it, then check the four values under "Cluster" in `.env`                                                                     |
| "Not yet shown on this cluster"                            | `make judge` has not run, a check failed, or virtax was upgraded                                                     | Run `make judge` again                                                                                                                               |
| Jobs stay queued on GitHub                                 | The event did not arrive, or the job was refused                                                                     | Open the repository under **Repositories**: it lists what GitHub reported, and why a job was refused. [More](github-app.md#when-a-job-does-not-come) |
| A job failed here, but GitHub still shows it as queued     | It got no machine, and GitHub keeps waiting for a runner                                                             | Cancel it on GitHub and start it again. If you leave it, it takes the runner of the next job, and that job gets another                              |
| "No machine could be started for it within the time limit" | For `MIDSTEP_QUEUE_TTL_MINUTES` nothing was at work, and still no machine could be started                           | Look under **Cluster**: it is not connected, capture has not been shown on it, or machines that ended cannot be deleted. Then start the run again    |
| Something under **Cluster** is stuck                       | virtax does not delete it. The reason is next to it                                                                  | Put right what the reason names. The controller removes it by itself within five minutes                                                             |
| Something under **Cluster** is "not ours"                  | It has this installation's label, but no record explains it. Another controller may use the same `MIDSTEP_NAMESPACE` | Give each controller its own namespace. If you know that it can go, use `make cleanup-owned`                                                         |
| "no room for a point"                                      | `MIDSTEP_MAX_POINTS` is reached by points of failed steps, which are never given up                                  | Shorten the retention time, or raise the limit if the server has room                                                                                |
| Steps run without points                                   | No point became ready in time, or the broker did not answer                                                          | Read `/run/midstep/shim.log` in the machine and the host service's log on the worker                                                                 |
| "Its machine did not have the network that was asked for"  | virtax returned a machine with another network, rule or disk than Midstep had asked for                              | The machine was removed before anything ran in it. Start no jobs and open no copies until `make judge` passes                                        |
| "The machine of the job stopped before the job had ended"  | The server restarted, or virtax ended the machine                                                                    | Start the job again. GitHub shows it as lost after a while                                                                                           |
| "The copied runner could not be ended"                     | A program of the runner was still alive in the copy                                                                  | The copy was removed. Run `make judge`, which has the same check                                                                                     |
