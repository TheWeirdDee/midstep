# What the points cost a whole job

Written by `npm run compare -- report`, from the logs that GitHub keeps, the controller’s database and samples of the server. Nothing in it is typed in by hand. This is GitHub Actions from start to end. The driver’s timings are in [another report](../README.md).

- The run on GitHub: https://github.com/TheWeirdDee/midstep/actions/runs/52074465809 (commit 4a0e682e77e4926a9307ed237d58fe3c9f4c4d3f)
- Report made: 2026-12-27T08:21:40.748Z, by Midstep commit 4a0e682e77e4926a9307ed237d58fe3c9f4c4d3f
- virtax 8c7846ee18fee6db, SDK 0.1.21, nested, a server with 8 processors
- 20 rounds. In each, one job had Midstep’s step shell and one had GitHub’s bash. Workflow, runner image and machine size were the same, who went first changed from round to round, and one job ran at a time
- Capture mode: rolling
- Failed: 0 of 20 captured jobs, 0 of 20 others

## Time

Milliseconds. The median and p95 are nearest-rank, so they are values that were measured. p95 is left out below 20 samples.

| What | n | failed | median | p95 | min | max |
|---|---|---|---|---|---|---|
| The whole job, captured | 20 | 0 | 78348 | 86935 | 45382 | 91932 |
| The whole job, not captured | 20 | 0 | 66644 | 78212 | 37781 | 78823 |
| The whole job, difference | 20 | 0 | 7766 | 16642 | -16402 | 22920 |
| Start Postgres and the keeper, captured | 20 | 0 | 5434 | 5984 | 3006 | 6222 |
| Start Postgres and the keeper, not captured | 20 | 0 | 2547 | 2818 | 1630 | 2911 |
| Start Postgres and the keeper, difference | 20 | 0 | 2743 | 3642 | 467 | 3648 |
| Short work, captured | 20 | 0 | 3843 | 4225 | 2042 | 4290 |
| Short work, not captured | 20 | 0 | 1762 | 2077 | 905 | 2115 |
| Short work, difference | 20 | 0 | 1962 | 2444 | 455 | 3204 |
| Medium work, captured | 20 | 0 | 15448 | 17657 | 8724 | 17918 |
| Medium work, not captured | 20 | 0 | 13330 | 15970 | 7105 | 16772 |
| Medium work, difference | 20 | 0 | 1697 | 4232 | -4606 | 4675 |
| Long work, captured | 20 | 0 | 46744 | 52702 | 26595 | 57084 |
| Long work, not captured | 20 | 0 | 43099 | 51020 | 23826 | 51538 |
| Long work, difference | 20 | 0 | 2083 | 6521 | -10848 | 11189 |
| Short work, only the work, captured | 20 | 0 | 2476 | 2788 | 1371 | 2804 |
| Short work, only the work, not captured | 20 | 0 | 1695 | 1997 | 865 | 2028 |
| Short work, only the work, difference | 20 | 0 | 688 | 1029 | -172 | 1879 |
| Medium work, only the work, captured | 20 | 0 | 14131 | 16513 | 8187 | 16578 |
| Medium work, only the work, not captured | 20 | 0 | 13282 | 15934 | 7068 | 16716 |
| Medium work, only the work, difference | 20 | 0 | 997 | 3233 | -5043 | 3692 |
| Long work, only the work, captured | 20 | 0 | 45451 | 51466 | 26060 | 55811 |
| Long work, only the work, not captured | 20 | 0 | 43037 | 50965 | 23804 | 51477 |
| Long work, only the work, difference | 20 | 0 | 1531 | 5442 | -11331 | 9960 |
| Point ready | 80 | 0 | 459 | 1299 | 98 | 1465 |
| Step held | 80 | 0 | 692 | 1465 | 192 | 1644 |

A difference is taken inside each round, so its median need not be the difference of the two medians.

## What the server used during a job

Sampled once a second, from the first to the last line of the job’s log: median (lowest to highest).

| What | captured | not captured |
|---|---|---|
| Processor time of the server (s) | 107.8 (70.1 to 118.3, n=20) | 86.0 (54.5 to 95.9, n=20) |
| Written to its disk (MiB) | 1265 (1252 to 1297, n=20) | 174 (167 to 176, n=20) |
| Most disk in use, over the start (MiB) | 156 (155 to 156, n=20) | 155 (154 to 156, n=20) |
| Most memory in use, over the start (MiB) | 1041 (974 to 1111, n=20) | 608 (576 to 626, n=20) |

## Every job

| Round | Capture | Conclusion | Whole job (ms) | Points | Without a point |
|---|---|---|---|---|---|
| [1](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556915) | on | success | 45872 | 4 | 0 |
| [1](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556966) | off | success | 39429 | 0 | 0 |
| [2](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016557025) | off | success | 40091 | 0 | 0 |
| [2](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556946) | on | success | 45382 | 4 | 0 |
| [3](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556953) | on | success | 46250 | 4 | 0 |
| [3](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556937) | off | success | 38484 | 0 | 0 |
| [4](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556958) | off | success | 37781 | 0 | 0 |
| [4](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556935) | on | success | 45519 | 4 | 0 |
| [5](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556998) | on | success | 47524 | 4 | 0 |
| [5](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556984) | off | success | 63926 | 0 | 0 |
| [6](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016556944) | off | success | 38631 | 0 | 0 |
| [6](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558483) | on | success | 55273 | 4 | 0 |
| [7](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558638) | on | success | 71203 | 4 | 0 |
| [7](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558623) | off | success | 71179 | 0 | 0 |
| [8](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558680) | off | success | 69012 | 0 | 0 |
| [8](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558661) | on | success | 91932 | 4 | 0 |
| [9](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558651) | on | success | 78348 | 4 | 0 |
| [9](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558682) | off | success | 71191 | 0 | 0 |
| [10](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558642) | off | success | 68275 | 0 | 0 |
| [10](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558763) | on | success | 81754 | 4 | 0 |
| [11](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016558770) | on | success | 80886 | 4 | 0 |
| [11](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016559987) | off | success | 65020 | 0 | 0 |
| [12](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016560171) | off | success | 66612 | 0 | 0 |
| [12](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016560175) | on | success | 76173 | 4 | 0 |
| [13](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016560117) | on | success | 76671 | 4 | 0 |
| [13](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016560149) | off | success | 66619 | 0 | 0 |
| [14](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016560389) | off | success | 66644 | 0 | 0 |
| [14](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016560349) | on | success | 81935 | 4 | 0 |
| [15](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016560314) | on | success | 86935 | 4 | 0 |
| [15](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016560282) | off | success | 73034 | 0 | 0 |
| [16](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016560485) | off | success | 78212 | 0 | 0 |
| [16](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016561478) | on | success | 82456 | 4 | 0 |
| [17](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016561673) | on | success | 82723 | 4 | 0 |
| [17](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016561801) | off | success | 74062 | 0 | 0 |
| [18](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016561835) | off | success | 78823 | 0 | 0 |
| [18](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016561851) | on | success | 84030 | 4 | 0 |
| [19](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016561844) | on | success | 82594 | 4 | 0 |
| [19](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016561779) | off | success | 70701 | 0 | 0 |
| [20](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016562044) | off | success | 75646 | 0 | 0 |
| [20](https://github.com/TheWeirdDee/midstep/actions/runs/52074465809/job/161016561986) | on | success | 79429 | 4 | 0 |
