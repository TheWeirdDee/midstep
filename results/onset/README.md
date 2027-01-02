# Searches whose answer is known

What `npm run onset` wrote down in the night to 2 January 2027. Each step here notes for itself when it was decided. The search does not see that note: another program reads it, and compares it with the answer when that is there. [Find the moment](../../docs/onset.md) explains the search, and [Copies that do not behave like the original](../../docs/cold-copies.md) the difference between the first two tables.

## In the lab, virtax 0.1.30 as released

`--fixture race --settle none`, in a virtual machine with 6 processors on our server.

| Record | Answer | Noted by the step | Right? | Copies that passed, on either side | Passed without a capture |
| --- | --- | --- | --- | --- | --- |
| [race-released-1](race-released-1.json) | Lost between 2.59 s and 4.07 s | 7.57 s | **no** | 1 of 30, then 0 of 30 | 8 of 12 |
| [race-released-2](race-released-2.json) | Lost between 2.74 s and 4.48 s | 7.15 s | **no** | 1 of 30, then 0 of 30 | 6 of 12 |
| [race-released-3](race-released-3.json) | Lost between 3.13 s and 4.76 s | 7.67 s | **no** | 5 of 30, then 0 of 30 | 7 of 12 |
| [race-released-4](race-released-4.json) | Lost between 1.56 s and 3.55 s | 7.45 s | **no** | 7 of 12, then 0 of 12 | 6 of 12 |
| [race-released-5](race-released-5.json) | Lost between 1.53 s and 3.31 s | 7.25 s | **no** | 6 of 18, then 0 of 18 | 5 of 12 |

## In the lab, virtax 0.1.30 with our patch

The same command on the same machine, with [the patch](../../patches/virtax-settle/README.md) and `VIRTAX_SETTLE=writes`. The two kinds took turns.

| Record | Answer | Noted by the step | Right? | Copies that passed, on either side | Passed without a capture |
| --- | --- | --- | --- | --- | --- |
| [race-patched-1](race-patched-1.json) | Lost between 5.52 s and 7.22 s | 6.38 s | yes | 8 of 12, then 0 of 12 | 2 of 12 |
| [race-patched-2](race-patched-2.json) | Lost between 6.20 s and 7.95 s | 6.89 s | yes | 10 of 12, then 0 of 12 | 8 of 12 |
| [race-patched-3](race-patched-3.json) | Lost between 5.39 s and 7.40 s | 6.81 s | yes | 7 of 12, then 0 of 12 | 5 of 12 |
| [race-patched-4](race-patched-4.json) | Lost between 6.44 s and 8.17 s | 6.97 s | yes | 10 of 24, then 0 of 24 | 9 of 12 |
| [race-patched-5](race-patched-5.json) | Lost between 6.38 s and 8.20 s | 6.80 s | yes | 9 of 18, then 0 of 18 | 4 of 12 |

## On the live server, virtax 0.1.21 as released

| Record | Answer | Noted by the step | Right? | Copies that passed, on either side | Passed without a capture |
| --- | --- | --- | --- | --- | --- |
| [draw](draw.json) | Lost between 5.31 s and 6.29 s | 5.51 s | yes | 9 of 12, then 0 of 12 | 6 of 12 |
| [draw-first](draw-first.json) | Lost between 5.79 s and its end at 8.95 s | 5.88 s | yes | 2 of 12, the last capture | 5 of 12 |
| [race](race.json) | Lost between 4.92 s and 5.57 s | 5.18 s | yes | 1 of 12, then 0 of 12 | 6 of 12 |
| [race-guest](race-guest.json) | Lost between 4.91 s and 5.54 s | 5.20 s | yes | 1 of 12, then 0 of 12 | 7 of 12 |
| [lock](lock.json) | Lost between 4.15 s and 5.12 s | 4.27 s | yes | 2 of 30, then 0 of 30 | 2 of 12 |
| [always-fails](always-fails.json) | No copy passed, from any moment | 0.15 s | yes | - | 0 of 12 |
| [always-passes](always-passes.json) | The failure did not come back | - | yes | - | 12 of 12 |

`draw` and `race` ran here twice, and `race-guest` is the run in which Midstep touched the step's memory from inside each copy.

In `always-fails` the step notes its very start, as nothing is open after that. The first capture was taken around that same moment, so "from any moment" is the right answer. In `lock` few copies pass on either side, and the command says so: these two captures alone do not settle it, and all copies together would come up by chance in 3 of 100 cases.

## About the files

`truth.atMs` is what the step noted, `verdict` is the answer, `recordings` holds the captures and `runs` every single copy. `words` is what the command printed. The commit is missing in the files because the code was copied to the server without its history: it was `f763e69`, and `8ee274a` for `draw-first`, `race` and `race-guest`. `virtaxBuild` names the control program, which the patch does not change, so it is the same in both lab tables.
