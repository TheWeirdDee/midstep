# Connect GitHub

Midstep uses a GitHub App that you create and own. It registers one runner for each job and removes it afterwards. The way from a new repository to a captured job is:

1. Whoever runs Midstep [makes the App](#create-the-app), once.
2. You [install it and connect a repository](#connect-a-repository) in the web app.
3. You [change the workflow file](#change-the-workflow), or add the one that Midstep offers.
4. You [start the workflow](#start-a-job) on GitHub and follow it here.

## Create the App

Decide first at which public address the controller will be. Then run this on a computer with a browser:

```sh
npm run github-app -- --origin https://YOUR-CONTROLLER
```

It prints a link to a page on your own computer. From there GitHub shows what the App may do, and makes it when you agree. The settings go into `.env` and the private key into `github-app.pem`, both of which Git ignores. Nothing is printed, and settings that are there already are not replaced. If the controller runs on another computer, copy the six settings and the key there.

What is left to set is `MIDSTEP_RUNNER_IMAGE` and the controller's own address (see [Install](install.md)).

### By hand

On GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App**.

| Field                     | Value                                                    |
| ------------------------- | -------------------------------------------------------- |
| Homepage URL              | The controller's public address                          |
| Callback URL              | `https://YOUR-CONTROLLER/auth/github/callback`           |
| Setup URL                 | `https://YOUR-CONTROLLER/auth/github/start?to=connect`   |
| Redirect on update        | On. GitHub then leads back to Midstep after each install |
| Webhook URL               | `https://YOUR-CONTROLLER/webhooks/github`                |
| Webhook secret            | At least 32 random characters                            |
| Where can it be installed | Only on this account                                     |

Repository permissions, and what each is for:

| Permission     | Access         | For                                                                                  |
| -------------- | -------------- | ------------------------------------------------------------------------------------ |
| Actions        | Read           | Looking up the run and job that asked for a runner                                   |
| Administration | Read and write | Registering a runner for one job, and removing it                                    |
| Checks         | Read and write | A neutral check on the commit with a link and two buttons                            |
| Contents       | Read           | Reading the workflow file, the later commits, and the difference between two commits |
| Metadata       | Read           | Required by GitHub                                                                   |

Events: **Workflow job** and **Check run**.

`Administration` is a wide permission, and GitHub offers no narrower one for runners of a repository. Choose **Only select repositories** when you install the App. It cannot change your code.

## Configure the controller

| Variable                                               | Value                                                                                   |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `GITHUB_APP_ID`                                        | The App's id                                                                            |
| `GITHUB_APP_PRIVATE_KEY_FILE`                          | Path of the downloaded `.pem` file, readable by the controller only                     |
| `GITHUB_WEBHOOK_SECRET`                                | The webhook secret                                                                      |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | From the same App, for signing in                                                       |
| `MIDSTEP_OWNER_GITHUB_IDS`                             | Numeric user ids of the owners, separated by commas. `gh api user --jq .id` shows yours |
| `MIDSTEP_GUEST_GITHUB_IDS`                             | The same for [guests](#let-somebody-else-in), who may connect repositories of their own |
| `MIDSTEP_RUNNER_IMAGE`                                 | The runner image, by digest                                                             |
| `MIDSTEP_JOB_NETWORK`                                  | `internet`, unless your jobs need something in your private network. Then it is `all`   |

## Connect a repository

Sign in to the web app and open **Repositories → Connect a repository**.

1. **Install the App** on the repository. The button leads to GitHub, and GitHub leads back.
2. **Choose the repository.** The list has only repositories that you administer and that have the App. GitHub gives Midstep this list when you sign in. A name is never taken from what somebody types, so nobody can connect the repository of somebody else.
3. **Choose the branch and the workflow file.** Midstep takes jobs of this file on this branch, and refuses all others. If there is no file yet, it writes one, and opens it as a new file on GitHub's own page. Nothing changes in your repository until you commit it there.
4. **Connect it.** You say that its jobs use no secrets, because Midstep cannot see that, and a point keeps everything in the machine's memory.

The page of the repository then shows what is still missing: whether the App has what it needs, what in the workflow file has to change, with the line, and the last job. **What GitHub reported last** lists each event about a Midstep job, whether it was taken, and if not, why.

### On the server instead

Whoever runs the server can do the same with its settings, for all owners at once:

```sh
npm run enroll -- --repo OWNER/NAME --workflow .github/workflows/FILE.yml --no-secrets
```

Running it again for the same repository changes its settings.

## Change the workflow

Two things opt a job in, the runner and the shell:

```yaml
name: Midstep
# Started by hand. push and schedule work too, a pull request does not.
on: workflow_dispatch
permissions:
  contents: read

jobs:
  test:
    if: github.ref == 'refs/heads/main'
    runs-on: [self-hosted, midstep]
    timeout-minutes: 15
    defaults:
      run:
        # This opts the job in. Steps with "run" are covered.
        shell: /opt/midstep/bin/midstep-shell {0}
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - name: Test
        run: ./test.sh
```

The machine has what the [runner image](../runner-image/Dockerfile) installs, which is less than GitHub's own runners have: Git, curl, jq, Postgres 16 and little else. Steps run as the user `runner`, without `sudo` and without Docker. For anything more, build an image of your own from ours and set `MIDSTEP_RUNNER_IMAGE`.

When Midstep reads your file, it looks for these:

| It says **To fix** when                                          | Because                                        |
| ---------------------------------------------------------------- | ---------------------------------------------- |
| No job asks for both labels, or one asks for others as well      | GitHub would never give it to a Midstep runner |
| Nothing starts it but pull requests, or a push to other branches | Midstep refuses such runs                      |
| No `run:` step uses the step shell                               | There would be no points                       |
| It uses `container`, `services` or a `docker://` action          | The runner image has no Docker                 |
| It uses a secret                                                 | Every point would hold it                      |

A **Note** is something that works and is worth changing, such as a checkout that leaves GitHub's token in the working copy. [What is covered](coverage.md) has the rules in full.

GitHub advises against self-hosted runners on public repositories. Midstep refuses pull requests and takes only the connected branch and workflow, but a private repository is the safer choice for a first try.

## Start a job

Start the workflow on GitHub, with **Run workflow** or a push. In the web app the job appears under **Runs**, with its steps as they come. If a step fails, the points before and after it are kept for the time you chose, 24 hours at first. **Open the failed machine** starts a copy of it to look into. **Run this step again** repeats the step, as it was or with a later commit of the same branch.

To see it work before you try your own tests, let the last step be one that fails:

```yaml
- name: Fail on purpose
  run: |
    echo "left behind" > /tmp/evidence
    exit 1
```

GitHub shows the job as failed, which is right. The copy has the file.

## When a job does not come

| What you see                                                            | What it is, and what to do                                                                                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| The repository is not in the list                                       | You do not administer it, or the App is not installed on it. Install it, then **Read the list again**                                            |
| "Connected by somebody else"                                            | One repository is connected once. Ask whoever runs this server                                                                                   |
| GitHub says "Waiting for a runner", and Midstep has no job              | Look at **What GitHub reported last**. If it is empty, no event came: check `runs-on`, then the App's **Advanced → Recent deliveries** on GitHub |
| "It ran on another branch." or "It belongs to another workflow file."   | The branch or the file is not the connected one. Change it on the repository's page                                                              |
| "It was started in a way that is not taken, such as by a pull request." | A pull request, or another event than `workflow_dispatch`, `push` and `schedule`                                                                 |
| "The App was installed again since the repository was connected."       | It has a new installation number. **Check again** takes it over                                                                                  |
| The job waits in Midstep's queue                                        | The server's places are taken. Repositories take turns                                                                                           |
| The job ran, but its steps have no points                               | They do not use the step shell, capture is off, or there was no room. The timeline says which                                                    |

## Let somebody else in

Nobody can sign in but the people you name. There are two kinds:

- **Owners** run the installation. They see the cluster and what is on it, decide what is on the public pages, and use the repositories that they connected.
- **Guests** connect repositories of their own, up to three, and see and use nothing else. They have one open copy at a time and at most half of the places for points, and their jobs take turns with everybody else's.

To let somebody in as a guest:

1. Put their numeric GitHub user id into `MIDSTEP_GUEST_GITHUB_IDS` and restart the controller. `gh api users/NAME --jq .id` shows it.
2. An App that belongs to your account can only be installed by you as long as it is private. Open the App's settings on GitHub, then **Advanced → Make public**. This lets others install it. It does not let them sign in: Midstep turns away everybody who is not named, and refuses the jobs of every repository that is not connected.

Read [Security](security.md) first. Whoever you let in runs code on your server.

## The check on GitHub

When a covered step has failed and has a point, Midstep adds a check named **Midstep evidence** to the commit. Its result is always neutral, so it never changes whether the commit passes. **Replay step** runs the step once more, and **Replay step x5** runs it five times. The buttons work only for the people who connected the repository.
