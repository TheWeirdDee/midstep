# Find the moment

Some steps fail only sometimes. Running such a step again says how often. It does not say when in the run it was decided, and that can be long before the step reports it: a lost update, a lock that two processes took, a wrong answer that is only checked at the end.

Midstep can look for that moment. It runs the step in a copy, captures the copy again and again while the step is running, and asks of each capture: **can this still pass?**

## How it works

1. **Record.** A copy of the [point before the step](mechanism.md#one-step-from-start-to-end) runs the step. Midstep captures it up to 16 times, spread over the time that the step took in the job, and never more often than every 100 ms. If the run passes, its captures are deleted and another one is recorded, 12 times at most. If it takes longer than the job did and all its captures are used, every second one is deleted, never the first or the newest, and it goes on at twice the interval.
2. **Search.** Once a run has failed, copies are started from its captures. The step goes on in each of them from where it was, and runs to its end. If one copy of a capture passes, the run was not lost yet at that capture. If none of them does, it was. Halving the run each time, a few captures are enough to find two next to each other, one on each side.
3. **Count.** Those two get all their copies, 12 unless you ask for another number. So does the capture behind them, because a small chance that is still there would show in it. While the two differ by no more than chance would explain, both get more: 6 at a time, up to 30.
4. **Compare.** The same number of copies runs the step from the start, with no capture while it runs. That is a plain replay. If it passes much more often than the first capture does, being copied changed the step, and the answer is worth less.
5. **Look.** One copy of each side is stopped where it is, and Midstep lists what is different: processes, files and what the step printed. Left out are Midstep's own programs and `runuser`, and the three files in `/etc` that name the machine are only counted. The step's own directory and `/tmp` are looked through first. If the disk is too large to get through all of it in 20 seconds, the console says that there is more, and no file is said to be gone.

A capture lies between two looks at the machine's own clock, just before and just after it. The answer goes from the earlier look of the one to the later look of the other, so it is a little too wide rather than too narrow.

The cluster does not say how long a machine was held still for a capture. What is shown is the time from asking for it until it was ready, which is more than that.

## What the answers mean

| Answer                            | What was seen                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| The pass was lost between A and B | Some copies of the capture at A passed, and none from B                                                                        |
| There is no one moment            | A later capture passed after an earlier one had not. Something after the captures still decides, or something outside the step |
| No copy passed, from any moment   | Not even the first capture. Either the step always fails from here on, or it was lost before that                              |
| The failure did not come back     | No recorded run failed, or every copy of the one that did passed                                                               |
| Too little was seen               | The cluster could not run enough copies. What was lost to the cluster is never counted for or against the step                 |

"None of 12" does not mean never. A step that still passes in 22 of 100 cases fails 12 times in a row in 5 of 100 cases. So the answer names the chance that it rules out, at 95%. It also says how often chance alone would show what was seen, in two ways:

- **The two captures alone.** This is about the place: whether the pass was lost between these two. After 12 copies each, and after every 6 more, they are compared again, and whoever looks several times is fooled more often. So the figure is multiplied by the number of looks that were planned.
- **All copies together**, those up to the earlier capture against those from the later one on. This uses everything that was seen, and is about whether the chance to pass went down during the run at all. It says less about where.

Neither allows for the search having chosen its captures by what it saw, so read both as a guide and not as proof. If the first figure stays high, the true moment can lie further back or further on than the answer.

It says **between which moments** a pass was lost. It does not say why. What changed in between is a list to read, and the reason may be something that is not on it, such as a value in memory.

## The memory of a copy

A new copy has all of its memory, but each page is only fetched when something touches it, and a page is copied when something writes to it. Inside the copy that is time which passes at places where none passed before. Who wins a race between two processes can depend on nothing else. **So a copy whose memory is left as it was can give a false answer for such a race:** it fails, although the run was not lost yet.

There are two places where this can be dealt with, and the result says what was done in the copy:

| Where             | How                                                                                 | Setting          |
| ----------------- | ----------------------------------------------------------------------------------- | ---------------- |
| Inside the copy   | Midstep touches the memory of the step before it counts. For a cluster as it comes  | `--settle guest` |
| Below the machine | The cluster has the memory in place before the copy runs. Stock virtax does not yet | `--settle none`  |

The second is the better one where it is there: nothing in the copy is stopped or touched, and it covers the kernel and every other process too. Midstep cannot tell whether a cluster does this, so you have to choose it.

The first is a remedy, and not shown to be enough. The step already goes on in the copy while its memory is being touched, so a race that is decided in the first moments is decided cold. Compare the first capture with the plain replays: if it passes much less often, the copies are not like the original, and the answer is not to be relied on.

We ran the same search ten times in our lab, five times on virtax 0.1.30 as released and five times with [our patch](../patches/virtax-settle/README.md), which does the second. The step was `race`, which notes for itself when it was decided:

<img src="images/ten-searches.png" width="920" alt="Ten searches, each drawn as the answer it gave, against the moment at which the race was decided. Virtax as released: all five answers end 2.7 to 3.9 seconds too early. With our patch: all five answers hold the true moment.">

|                    | Answers that hold the true moment | Passed without a capture | Passed in copies from before that moment | Passed in copies from after it |
| ------------------ | --------------------------------- | ------------------------ | ---------------------------------------- | ------------------------------ |
| Virtax as released | **0 of 5**                        | 32 of 60                 | 33 of 402                                | None was started               |
| With our patch     | **5 of 5**                        | 28 of 60                 | 20 of 30                                 | 0 of 126                       |

The first capture of each run is left out of the third column, and so are 66 copies with our patch whose capture cannot be put clearly before or after the moment: the two looks at the clock around it lie on either side. On our live server, which runs virtax as released and is one virtual machine less deep, the two searches that we ran for this step were both right, one with and one without the touching from inside. [The records](../results/onset/README.md) have every copy.

From inside, [midstep-settle](../shim/bin/midstep-settle) touches every page of the step's processes:

- It reads them while the step goes on.
- It then stops the step for a moment, and writes each page that is the process's own back as it was. It only does that while every thread is seen to be stopped. Writing to the memory of a program that runs would undo what the program wrote in between.
- It leaves out memory that is shared or belongs to a file, and processes that have asked the kernel to fill their memory for them.

How long the step stood still is measured in each copy, and is part of the result. If something lets the step go on in the middle of this, the copy does not count.

A stop is not free. The clock goes on, so a timer that runs out meanwhile fires as soon as the step goes on, and a program that waits with `epoll_wait` or `nanosleep` can see its call end early. A step that measures its own time may notice. You can turn this off, and the result says which way it was done. The page cache and the kernel's own memory are not made ready in either case.

## What it cannot say

- **Whether it is the same failure.** The recorded run may fail in another way than the job did. Both exit codes are shown.
- **Anything about the network.** A copy has none, and neither has the run that is recorded.
- **Anything about a decision outside the machine**, such as the time of day.
- **When numbers were drawn, if they were drawn before.** A program that takes its random numbers from a seed it chose at the start has decided everything at that moment, and so has every copy of it. The answer is then the moment of the seed. Numbers that the kernel gives out can differ from copy to copy.
- **Anything finer than the captures.** A machine stands still while it is captured. More captures in the same time would make it another run.
- **Something a service did.** Only processes that were started after the step began are made ready and stopped. A database that the job started before is in every copy, but it is not stopped.

## What it takes

A search starts many copies, one or two at a time. It only takes a machine when no job, replay or open copy is waiting for one, and it leaves one free as long as no job runs. The captures count toward the [limit on points](operations.md#settings), and three places are kept for each job that may run. With little room there are fewer captures, and with room for fewer than three the search waits. There is one search at a time.

Captures are deleted as soon as nothing will be started from them any more. When a search ends, is canceled or gives up, its machines and captures go with it. After a restart of the controller the copies that were running are started again, and the search goes on.

## Without GitHub

```sh
npm run judge
MIDSTEP_MAX_POINTS=24 npm run onset -- --fixture draw
npm run onset -- --script ./my-test.sh --copies 20 --json var/my-test.json
```

The second and third command boot a stock Postgres image on a [cluster that you approved](install.md), run the script once as a step, and search. They need `npm run judge` first, because copies stay switched off until it has shown that they are isolated on this cluster. `--help` lists the rest. The limits are those of the driver and not shared with a controller that is running, so use it while no job is.

[fixtures/onset](../fixtures/onset) has steps that note the true moment for themselves:

| Name            | What happens in it                                                       |
| --------------- | ------------------------------------------------------------------------ |
| `draw`          | Decides by a random number, at a moment that is different in every run   |
| `race`          | Two processes add to one counter, and one of the two updates can be lost |
| `lock`          | Two processes look for a lock and then take it, so that both can get it  |
| `always-fails`  | Nothing is left to chance                                                |
| `always-passes` | The failure does not come back                                           |

The search does not know that there is such a note. It is read by another program and compared when the answer is there.

On our live server, 2 January 2027, all five answers were right:

| Name            | Answer                          | Noted by the step |
| --------------- | ------------------------------- | ----------------- |
| `draw`          | Lost between 5.31 s and 6.29 s  | 5.51 s            |
| `race`          | Lost between 4.92 s and 5.57 s  | 5.18 s            |
| `lock`          | Lost between 4.15 s and 5.12 s  | 4.27 s            |
| `always-fails`  | No copy passed, from any moment | 0.15 s            |
| `always-passes` | The failure did not come back   | -                 |

`always-fails` notes its start, as nothing is open after that. For `lock` the answer came with a warning: few copies pass at all, so it is less sure than the others. [All records](../results/onset/README.md).

## How we know

- The search and its words: [onset-search.test.ts](../controller/test/onset-search.test.ts) plays it against hundreds of pretend steps whose moment is known.
- The machines, points, limits, restarts and clean-up: [onset.test.ts](../controller/test/onset.test.ts), against the fake control plane of the virtax SDK with a pretend step in its machines.
- The two programs in the machine: [track.sh](../shim/test/track.sh) runs them on a real Linux kernel. Four programs write to all of their memory while it is written back, and check every write. The same test without the stop has to find lost writes, and does.
- On a cluster: seven searches on the live server and ten in a lab, for steps whose moment is known. [results/onset](../results/onset/README.md) has every one of them, also the five that were wrong.
