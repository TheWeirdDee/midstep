# Operations

## Settings

The controller reads its settings from the environment or from `.env`. [.env.example](../.env.example) lists all of them with their defaults. A value that is missing or wrong stops the start, and the message names the variable but never its value.

| Limit                 | Variable                                         | Default                |
| --------------------- | ------------------------------------------------ | ---------------------- |
| Machines at a time    | `MIDSTEP_MAX_MACHINES`                           | 3                      |
| Of these, runners     | `MIDSTEP_MAX_ORIGINALS`                          | 1                      |
| Processors            | `MIDSTEP_MAX_CPUS`                               | 6                      |
| Memory (MiB)          | `MIDSTEP_MAX_MEMORY_MIB`                         | 12288                  |
| Points                | `MIDSTEP_MAX_POINTS`                             | 8                      |
| Size of each machine  | `MIDSTEP_GUEST_CPUS`, `MIDSTEP_GUEST_MEMORY_MIB` | 2 processors, 4096 MiB |
| Longest job           | `MIDSTEP_JOB_TTL_MINUTES`                        | 30                     |
| Longest wait for room | `MIDSTEP_QUEUE_TTL_MINUTES`                      | 30                     |
| Open copy             | `MIDSTEP_SESSION_TTL_MINUTES`                    | 10                     |
| One replay            | `MIDSTEP_REPLAY_TIMEOUT_SECONDS`                 | 120                    |
| Wait for one point    | `MIDSTEP_CAPTURE_DEADLINE_SECONDS`               | 45                     |

These defaults are cautious guesses for a server with 32 GB of memory. Runners go before copies when there is not enough room for both.

## After a restart

Everything the controller does is written to its SQLite database before it does it. After a restart it:

- looks up, by label, every request to virtax that never got an answer, so nothing is made twice or lost;
- ends jobs and copies that were being started, and removes their machines;
- keeps running jobs and waits for their barriers again;
- asks GitHub about jobs whose events it may have missed;
- ends a job whose machine is gone, as after a restart of the whole server.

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

| What you see                                              | Why                                                                                                                                                | What to do                                                                                                              |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| "Infrastructure not connected"                            | The lock is on, or a value is missing                                                                                                              | Read the sentence below it, then check the four values under "Cluster" in `.env`                                        |
| "Not yet shown on this cluster"                           | `make judge` has not run, a check failed, or virtax was upgraded                                                                                   | Run `make judge` again                                                                                                  |
| Jobs stay queued on GitHub                                | The event did not arrive, or the job was refused                                                                                                   | See the App's **Advanced** page for deliveries, then the controller's log                                               |
| A job failed here, but GitHub still shows it as queued    | It got no machine, and GitHub keeps waiting for a runner                                                                                           | Cancel it on GitHub and start it again. If you leave it, it takes the runner of the next job, and that job gets another |
| "It waited too long for room"                             | The job waited longer than `MIDSTEP_QUEUE_TTL_MINUTES`. GitHub queues all jobs of a long matrix at once, also those that `max-parallel` holds back | Set the limit to the time the whole matrix takes, and start the run again                                               |
| "no room for a point"                                     | `MIDSTEP_MAX_POINTS` is reached by points of failed steps, which are never given up                                                                | Shorten the retention time, or raise the limit if the server has room                                                   |
| Steps run without points                                  | No point became ready in time, or the broker did not answer                                                                                        | Read `/run/midstep/shim.log` in the machine and the host service's log on the worker                                    |
| "The copy was not isolated as asked"                      | virtax returned a machine with a network or a disk that Midstep had not asked for                                                                  | The copy was removed. Do not use copies until `make judge` passes                                                       |
| "The machine of the job stopped before the job had ended" | The server restarted, or virtax ended the machine                                                                                                  | Start the job again. GitHub shows it as lost after a while                                                              |
| "The copied runner could not be ended"                    | A program of the runner was still alive in the copy                                                                                                | The copy was removed. Run `make judge`, which has the same check                                                        |
