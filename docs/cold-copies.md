# Copies that do not behave like the original

A virtax point holds the whole memory of a machine, and a copy that starts from it has all of it. We built [the search for the moment a step was lost](onset.md) on that: if a copy of a capture can still pass, the run was not lost yet.

Then the search gave a wrong answer. We planted a race between two processes that passes about half of the time. **Of the copies that we took of it before it was decided, none passed.**

This page says why, how we changed virtax so that copies do pass, and how to check all of it on your own cluster.

**virtax has confirmed it.** We described it in [issue 3355](https://github.com/boxd-sh/virtax/issues/3355) on 2 January 2027, and got an answer on the same day: it is as described, and it is by design. In the words of the answer, "the copy's state is the point's, exactly; its timing is not the original's". [virtax's page on points](https://docs.virtax.dev/concepts/points) now says that a race or a timeout can come out differently in a copy, and that nothing a caller can set today changes it. Our wish for a choice, a machine whose memory is ready before it runs, is open there as a request, with no promise and no date. The patch below is our own experiment.

## What we saw

Two processes wait for the same moment. Then each reads a number, works for less than a millisecond, and writes the number back less 10. If the second one reads before the first has written, one update is lost, and the run fails. The second one starts a little later than the first. With a gap of 3 ms the first should always be done by then.

We ran this in a machine that was never captured. Then we captured one run of it about 2.8 seconds before the two processes wake up, and started 24 copies of that one point.

<img src="images/cold-copies.png" width="920" alt="Each run is one mark. Live server, virtax as released: the original passed 24 of 24, the first process was done after 0.5 ms. Copies of it passed 0 of 24, after 14 ms. Lab, virtax 0.1.30: the original passed 24 of 24, after 0.7 ms. Copies with virtax as released passed 0 of 24, after 76 ms. Copies with our patch passed 24 of 24, after 0.6 ms.">

| Where                                               | Gap    | Never captured | Copies       | First process done, never captured | First process done, copies |
| --------------------------------------------------- | ------ | -------------- | ------------ | ---------------------------------- | -------------------------- |
| [Live server](../results/cold/live.json), 0.1.21    | 3 ms   | 24 of 24       | **0 of 24**  | 0.5 ms                             | 14 ms                      |
|                                                     | 0.2 ms | 20 of 24       | **0 of 24**  | 0.5 ms                             | 12 ms                      |
| [Lab](../results/cold/released.json), 0.1.30        | 3 ms   | 24 of 24       | **0 of 24**  | 0.7 ms                             | 76 ms                      |
|                                                     | 0.2 ms | 5 of 24        | **0 of 24**  | 0.8 ms                             | 74 ms                      |
| [Lab, with our patch](../results/cold/patched.json) | 3 ms   | 24 of 24       | **24 of 24** | 0.7 ms                             | 0.6 ms                     |
|                                                     | 0.2 ms | 13 of 24       | **8 of 24**  | 0.8 ms                             | 0.7 ms                     |

One copy ran at a time. Times are medians. With a gap of 0.2 ms the race is close to a coin toss, and how often it passes differs from one hour to the next, so each row only compares with its own first number. 13 and 8 of 24 differ by no more than chance would explain (p = 0.24). On virtax as released, 24 and 0 of 24 do not (p < 0.001).

In a stock copy, work that takes one millisecond takes 12 to 14 on our server, and about 75 in the lab, which is a virtual machine deeper. So the first process is not done when the second one starts, and the update is lost. **The program did not decide this race. The memory of the copy did.**

Nothing in the copy says so. The exit code, the output and the failed assertion are the ones of a real failure.

## What that does to a search

We then let the search for the moment run ten times in the lab, five times on each virtax. The step notes for itself when its race is decided. The search does not see that note.

<img src="images/ten-searches.png" width="920" alt="Ten searches, each drawn as the answer it gave, against the moment at which the race was decided. Virtax as released: all five answers end 2.7 to 3.9 seconds too early. With our patch: all five answers hold the true moment.">

**On virtax as released, all five answers were wrong, by 2.7 to 3.9 seconds. With our patch, all five were right.** A difference like this comes up by chance in less than 1 of 100 cases. Each search also ran the step 12 times without a capture, and it passed about as often on both: 32 and 28 of 60.

The wrong answers do not look wrong. Each one names two moments next to each other, with copies that passed on one side and up to 30 that did not on the other.

They are not all at the same place either. In copies from the first second or two of a run, the race still passed now and then. We think that the two processes had done less by then, so more of what they needed was touched in the copy before it mattered. We did not test that.

On the live server, where a copy loses 14 ms and not 76, we ran this search once on virtax as released, and its answer was right. So whether a search is led astray depends on how narrow the race is, and on the server. [All records](../results/onset/README.md).

## Why

virtax starts a copy in a few milliseconds because it copies nothing. Each page of memory is fetched when something in the machine touches it for the first time, and copied when something first writes to it. virtax's source says so, as a remark on speed:

> After a start from a point, a wake or an arrival the vmm's mapping of the machine's memory is new, has no page in it until the machine touches one, and nothing is put back: each page costs its first touch a fault

([refill.rs](https://github.com/boxd-sh/virtax/blob/v0.1.30/worker/vmm/src/vm/refill.rs), release 0.1.30)

We measured what such a first touch costs, one page after another, in a small virtual machine with memory mapped as virtax maps it. This was on our server, which is a virtual machine itself:

| What was done before the page was touched                | First read  | First write after that |
| -------------------------------------------------------- | ----------- | ---------------------- |
| Nothing, as in a copy today                              | 37.7 us     | 114.1 us               |
| Mapped and copied in the monitor                         | 36.5 us     | 0.03 us                |
| The same, and mapped in KVM                              | 3.3 us      | 0.03 us                |
| The same, and touched once by a processor of the machine | **0.03 us** | **0.03 us**            |

A process that wakes up touches a few hundred pages: its code, its stack, its heap, and the kernel's own. At 40 to 110 us each that is tens of milliseconds, in which the original needed less than one. Both processes pay it, at the same time and for some of the same pages. After that the two go on together, whatever the gap between them was.

It does not wear off while the copy waits. What nobody touched is still cold when it is needed.

Who should care? A copy for a shell, or for running a whole test again from the start, hardly notices. But whoever starts copies to ask **what would this program have done next?** gets an answer that is wrong and does not look wrong: a search for a flaky test, a fuzzer, a race detector, or an agent that tries several ways on from one state.

## What we changed in virtax

[patches/virtax-settle](../patches/virtax-settle/README.md) is a change to virtax's virtual machine monitor, release 0.1.30. Before a copy runs its first instruction, and while its clock still stands at the point, it does the three things in the table above, in this order, for every page that the point has.

The last one is the unusual one. On a server that is itself a virtual machine, the hypervisor below keeps page tables of its own, and nothing but a touch from inside the copy fills them. virtax gives each machine a hidden processor, which only lends its name to a call of KVM and never runs. **We let it run.** It gets a program of 32 bytes that touches every page, in a few pages borrowed from the machine itself, and their contents are put back before anything of the machine runs.

Two things went wrong on the way, and both are in the patch:

- **virtax's own refill undid the work.** As soon as a copy runs, a thread maps every page again. When the page tables are written again, the hypervisor below drops what it had. One page in eight then cost about 33 us again. The refill is now skipped for a copy that is complete.
- **The borrowed pages were not ours alone.** Our first version did this after the devices were set up, and a disk request that was still open in the point could have written into a page that we then put back. Nothing of the kind was seen. It is now done before any device exists for the copy.

## What it costs

- **Memory.** Every page that the point has belongs to the copy from the start, where copies of one point would otherwise share it. In our races that was 168 MiB for each copy, of a machine with 1.5 GiB.
- **Time.** In the lab, virtax made a copy in 15 ms as released, and in 2.4 seconds with the patch. 1.8 of those seconds are the walk of the hidden processor, through two hypervisors. On the server itself, one level less deep, the three steps together took 0.16 seconds for 96 MiB in our measurement of single pages.

So this is a choice, and not a better default. Most copies are better off with the fast start. A copy that is asked about time is not. In virtax it should be an option of the one machine that is started.

## Check it yourself

```sh
npm run cold-copies
```

It needs a [cluster that you approved](install.md) and about six minutes. It runs the race without a capture and in copies, compares the two, times the first touch of memory in both, and says in one sentence whether copies behave like the original. It removes everything that it made. `--at-once 1` runs one copy at a time, so that copies cannot slow each other down. All figures in the first table were taken like that.

The records behind this page are in [results/cold](../results/cold).

## What we did not show

- **Bare metal.** Both our server and our lab are virtual machines, and the lab is one inside the other. A first touch costs less on bare metal, because there is one layer less to fill. We do not know how much less, and a race that is a hundred times narrower may be decided in the same way. `npm run cold-copies` answers this in six minutes.
- **The patch on our server.** We ran the changed virtax in a lab only, in a virtual machine on the same server. The public Midstep server runs the release.
- **The machine that was captured.** A capture makes the running machine slow for a while too, and the patch does not change that. In our six captured runs the first process was done after 10 to 106 ms. Two of the three with a gap of 3 ms lost a race that the same machine had won 24 of 24 times before. So a capture can change how a flaky run ends. What the copies then say is still true of that run, but the run is not one that you would have had without the capture.
- **Other timing.** A copy also has other neighbours, another processor and cold processor caches. In the races above this did not show.
