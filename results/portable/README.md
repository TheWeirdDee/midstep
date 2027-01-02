# A failed machine on another worker

What `npm run judge-portable` wrote down on 2 January 2027 in our lab. [Open a failed machine on another worker](../../docs/another-worker.md) explains it.

| File | What was run |
| --- | --- |
| [cross-worker.json](cross-worker.json) | A failure on worker A opened on B, and one on B opened on A. Then the virtual machine of worker B killed: `--copies 20 --lose-with /root/power-off --back-with /root/power-on` |
| [loss-2.json](loss-2.json), [loss-3.json](loss-3.json) | Worker B killed twice more: `--copies 1 --from worker-b --to worker-a --one-way`, with the same two commands. They end and start the virtual machine, and not a server |
| [earlier/two-copies-refused.json](earlier/two-copies-refused.json) | The same as the first, one commit earlier. It did **not** hold, see below |

Each file names its commit, the two workers, every copy with what was wrong with it (an empty list means nothing), the times, and what the copy that tried to get out could reach.

**The lab.** Two virtual machines inside our one server, which is a virtual machine itself. Worker A had 5 processors and 8 GB, worker B had 4 and 7 GB. Both ran virtax 0.1.30 as released (build `dba406df9d07b3d9`), with SDK 0.1.21. Our [patch for cold memory](../../patches/virtax-settle/README.md) was not in it. The storage that both share is a disk of worker A, over NVMe and TCP. The machines had 2 GiB each (`MIDSTEP_GUEST_MEMORY_MIB=2048`), and Postgres 17 from the image in the file.

**The run that did not hold.** All 40 copies on the other worker were like the original. Of the 40 on the same worker, two were refused: `quarantine_failed`. That is our own script in the copy, which ends what is left of the original's step shell before anybody may use the copy. It said that it had not managed to, so the copy was thrown away, as it should be. We could not bring it about again in 700 more copies, so we do not know what was left. The script used to end everything once and then wait two seconds. It now ends whatever it still finds, again and again for up to eight seconds, and names what is left if it gives up. [A test](../../shim/test/quarantine.sh) ends 150 such shells on a real kernel in every CI run. The files above are from after that change.
