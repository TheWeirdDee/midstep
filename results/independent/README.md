# A repository that is not Midstep's

[shop-example](https://github.com/TheWeirdDee/shop-example) is a small public repository with a service that keeps carts in its memory only, and tests that ask the running service. It has nothing of the demo in it. Its jobs ran on the live server, with commit `7006934` of Midstep.

| Commit | What it does | On GitHub |
|---|---|---|
| `a278905` | The service and its tests | [Passed](https://github.com/TheWeirdDee/shop-example/actions/runs/52856873715/job/163628313282) |
| `8974213` | Adds vouchers. A total is no longer a whole number of cents | [Failed at the test](https://github.com/TheWeirdDee/shop-example/actions/runs/52857043297/job/163628858622) |
| `1f74efc` | Rounds the total | [Passed](https://github.com/TheWeirdDee/shop-example/actions/runs/52857400384/job/163630059266) |

The rest of this page is about the run that failed.

- Looked at: 2026-12-30T22:58:39.966Z to 2026-12-30T22:59:06.594Z
- The job: https://github.com/TheWeirdDee/shop-example/actions/runs/52857043297/job/163628858622
- Its commit: 8974213f8536aebba2939c0dd2b583aef21b97a0
- The later commit for the replay: 1f74efc97abf8011dbccf4b7f1690a97c2fb7646

## Checks: 15 of 15 passed

| Check | Result | What was seen |
|---|---|---|
| GitHub says that the job failed at the test | pass | 6 Test |
| GitHub gave the job to the runner that Midstep registered for it | pass | midstep-606c941ca0e3 |
| There is a point from before the test and one from after it | pass | failure ready after 173 ms, pre ready after 218 ms |
| The original machine is gone | pass | virtax does not list it |
| No program of GitHub’s runner is alive in the copy | pass | 9 processes |
| The workspace is at the commit that GitHub ran | pass | 8974213f8536 |
| The service in the copy was not started again | pass | in the job’s log 2026-12-30T22:54:47.407Z, in the copy 2026-12-30T22:54:47.407Z |
| The cart that broke the test is still in its memory | pass | asked in a terminal, see below |
| The copy reaches nothing outside | pass | 6 ways out tried, 0 worked |
| Replays of the unchanged step fail as on GitHub | pass | 5 of 5 with exit code 1 and "c-1002 costs 942.3000000000001" |
| Midstep lists the later commit on GitHub | pass | 1 later commit |
| Its change may be replayed | pass | accepted: ["src/invoice.js"] [] |
| With that commit the step passes | pass | passed, exit code 0 |
| Nothing of the copies is left on the cluster | pass | 7 copies were made |
| GitHub’s record of the job is the same as before | pass | failure, attempt 1 |

## What was seen

### Processes in the copy

```
    PID USER            UP (s)  COMMAND
      1 root                31  midstep-entrypo
    351 runner               4  npm start
    374 runner               3  sh
    376 runner               3  MainThread
    465 root                 0  sleep
    469 root                 0  midstep-probe
    472 root                 0  midstep-probe
    473 root                 0  sort
    474 root                 0  head
```

### Typed into a terminal in the copy

```
curl -s 127.0.0.1:4100/health; echo
# {"ok":true,"started":"2026-12-30T22:54:47.407Z","carts":3}
# curl -s 127.0.0.1:4100/carts/c-1002; echo
{"id":"c-1002","items":[{"sku":"pen","cents":199,"quantity":3},{"sku":"pad","cents":450,"quantity":1}],"voucher":10}
#
```

### The unchanged step, first replay

```
> test
> node --test

✔ the service has carts (1.05302ms)
✔ a cart costs the sum of its items (0.623636ms)
✔ a voucher takes its part off (0.209835ms)
✖ every total is a whole number of cents (2.233221ms)
ℹ tests 4
ℹ suites 0
ℹ pass 3
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 641.372658

✖ failing tests:

test at test/invoice.test.js:15:1
✖ every total is a whole number of cents (2.233221ms)
  AssertionError [ERR_ASSERTION]: c-1002 costs 942.3000000000001
      at TestContext.<anonymous> (file:///opt/actions-runner/_work/shop-example/shop-example/test/invoice.test.js:16:36)
      at Test.runInAsyncScope (node:internal/test_runner/test:882:14)
      at Test.run (node:internal/test_runner/test:1432:25)
      at Test.processPendingSubtests (node:internal/test_runner/test:1004:18)
      at Test.postRun (node:internal/test_runner/test:1572:19)
      at Test.run (node:internal/test_runner/test:1497:12)
      at process.processTicksAndRejections (node:internal/process/task_queues:104:5)
      at async Test.processPendingSubtests (node:internal/test_runner/test:1004:7) {
    generatedMessage: false,
    code: 'ERR_ASSERTION',
    actual: false,
    expected: true,
    operator: '==',
    diff: 'simple'
  }
```

### The step with the later commit

```
> test
> node --test

✔ the service has carts (0.738137ms)
✔ a cart costs the sum of its items (0.390025ms)
✔ a voucher takes its part off (0.130506ms)
✔ every total is a whole number of cents (0.106049ms)
ℹ tests 4
ℹ suites 0
ℹ pass 4
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 389.594353
```

## How this was done

- **The App** was added to the repository on GitHub by its owner. The repository was then connected on the server, with `npm run enroll`, and not in the web app.
- **The copy and the replays** were asked for by [a program](examine.ts) next to the controller, in the way `make judge-full` does it: through the same code as the web app, and the running controller made them. The checks and the output above are what it printed. Nobody clicked through the web app for this.
- **The repository has the same owner as Midstep** and was made for this test. Somebody with another GitHub account has not connected a repository yet.
