# Connect GitHub

Midstep uses a GitHub App that you create and own. It registers one runner for each job and removes it afterwards.

## Create the App

On GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App**.

| Field                     | Value                                          |
| ------------------------- | ---------------------------------------------- |
| Homepage URL              | The controller's public address                |
| Callback URL              | `https://YOUR-CONTROLLER/auth/github/callback` |
| Webhook URL               | `https://YOUR-CONTROLLER/webhooks/github`      |
| Webhook secret            | At least 32 random characters                  |
| Where can it be installed | Only on this account                           |

Repository permissions, and what each is for:

| Permission     | Access         | For                                                       |
| -------------- | -------------- | --------------------------------------------------------- |
| Actions        | Read           | Looking up the run and job that asked for a runner        |
| Administration | Read and write | Registering a runner for one job, and removing it         |
| Checks         | Read and write | A neutral check on the commit with a link and two buttons |
| Contents       | Read           | Reading the difference between two commits for a replay   |
| Metadata       | Read           | Required by GitHub                                        |

Events: **Workflow job** and **Check run**.

`Administration` is a wide permission, and GitHub offers no narrower one for runners of a repository. Install the App on the one repository you want to use.

## Configure the controller

| Variable                                               | Value                                                                                   |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `GITHUB_APP_ID`                                        | The App's id                                                                            |
| `GITHUB_APP_PRIVATE_KEY_FILE`                          | Path of the downloaded `.pem` file, readable by the controller only                     |
| `GITHUB_WEBHOOK_SECRET`                                | The webhook secret                                                                      |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | From the same App, for signing in                                                       |
| `MIDSTEP_OWNER_GITHUB_IDS`                             | Numeric user ids of the owners, separated by commas. `gh api user --jq .id` shows yours |
| `MIDSTEP_RUNNER_IMAGE`                                 | The runner image, by digest                                                             |

## Enroll a repository

1. Install the App on the repository.
2. Sign in to Midstep, open **Settings**, and add the repository, its branch and its workflow file. The installation id is the number at the end of the installation's address on GitHub.
3. Change the workflow as shown in [What is covered](coverage.md).
4. Start the workflow by hand.

GitHub advises against self-hosted runners on public repositories. Midstep refuses pull requests and takes only the enrolled branch and workflow, but a private repository is the safer choice for a first try.

## The check on GitHub

When a covered step has failed and has a point, Midstep adds a check named **Midstep evidence** to the commit. Its result is always neutral, so it never changes whether the commit passes. **Replay step** runs the step once more, and **Replay step x5** runs it five times. The buttons only work for owners who have signed in to Midstep before.
