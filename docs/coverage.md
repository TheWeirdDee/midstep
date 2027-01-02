# What is covered

A step is covered when it is a `run:` step in a job on a Midstep runner that uses the Midstep shell.

```yaml
jobs:
  test:
    runs-on: [self-hosted, midstep]
    defaults:
      run:
        shell: /opt/midstep/bin/midstep-shell {0}
    steps:
      - uses: actions/checkout@v7 # not covered
      - run: ./test.sh # covered
```

The full example is [the demo workflow](../.github/workflows/midstep-demo.yml).

## By kind of step

| Step                                | Covered | Notes                                                                              |
| ----------------------------------- | ------- | ---------------------------------------------------------------------------------- |
| `run:` with the Midstep shell       | Yes     | Runs as `bash --noprofile --norc -e -o pipefail`, which is what `shell: bash` does |
| `run:` with another shell           | No      | Listed in the timeline as not covered                                              |
| `uses:` JavaScript or Docker action | No      | The runner starts these itself                                                     |
| `run:` inside a composite action    | No      | Composite actions name their own shell                                             |
| Container jobs (`container:`)       | No      | The shell and the broker are outside the container                                 |
| Service containers (`services:`)    | No      | They need Docker in the runner image, which has none                               |
| Set-up, post and clean-up steps     | No      | Part of the runner                                                                 |
| Windows, macOS, arm64               | No      | The runner image is Linux x86-64                                                   |

A step that is not covered still runs. The timeline shows it, with the reason.

GitHub's step names are matched to covered steps by time after the job has ended. If a match is not certain, the timeline says that instead of guessing.

## By kind of job

Only jobs that meet all of these are taken:

- The repository, branch and workflow file are the ones that were [connected](github-app.md#connect-a-repository).
- The run was started by `workflow_dispatch`, `push` or `schedule`. Pull requests are refused, from forks and from the same repository.
- The job uses no secrets. Whoever connects the repository confirms this. Midstep warns if the workflow file names one, and cannot see one that a script fetches.

GitHub gives a waiting runner to any queued job with the same labels. The runner therefore checks the event itself before the first step and gives up a job started in any other way. The controller also removes the machine when it hears of such a job.

## For a search for the moment

A [search for the moment](onset.md) at which a flaky step was lost takes more than a replay does:

| Step                                                              | Can be searched                                                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A covered step that failed, and can run again without a network   | Yes                                                                                        |
| One that decides by chance, or by which of two processes is first | Yes. A very narrow race can be decided by [the memory of the copy](cold-copies.md) instead |
| One that fails every time                                         | Yes, and the answer says that no copy passed                                               |
| One that failed because of the network, or of the time of day     | No. A copy has no network, and each runs at a time of its own                              |

It has been tried on a cluster with steps that were made for it. A search for a step of a real GitHub job has not been recorded.

## Differences from `shell: bash`

- Each covered step waits for its point.
- The job runs as the user `runner`, without `sudo` and without Docker, and reaches [no private network](security.md#what-a-jobs-own-machine-can-reach).
- When a run is canceled, no point is taken after the step.
