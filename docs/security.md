# Security

A point holds everything the job's machine held: files, environment, process memory and the runner's own short-lived credentials. Midstep treats every point as a secret.

## Who may do what

| Who     | Can                                                                                                                                                                                                       | Cannot                                                                                                                   |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Anybody | Read the documentation, the report, the recorded walkthrough of the demo job, and runs an owner has published. Open copies of [one failed job](#one-failed-job-for-everybody), if an owner has chosen one | See a step name or a log of any other job, or reach a point or a machine                                                 |
| Guest   | Connect up to three repositories that they administer on GitHub, and open, replay and delete what those left behind                                                                                       | See or use anything of somebody else's, see what is on the cluster, publish a run, or use more than their share          |
| Owner   | The same for the repositories they connected, without a share. See and clean up the cluster, and publish runs                                                                                             | Open the runs of a repository that somebody else connected, or run a command outside the fixed list without the terminal |
| Job     | Ask the broker about its own steps, and reach public addresses on the internet                                                                                                                            | Name another machine, read an answer meant for one, call the controller, or reach a private network                      |
| Copy    | Run one recorded step, or answer questions of the person who opened it                                                                                                                                    | Reach a network, the broker's permission to go on, or GitHub                                                             |

Owners and guests are listed by numeric GitHub user id in the controller's configuration, and nobody else can sign in. Being a collaborator on a repository gives no access here.

A repository can only be connected by somebody whom GitHub names as its administrator. The list comes from GitHub when they sign in, and neither a name nor an installation is taken from the browser. Something of another person's looks exactly like something that does not exist.

## One failed job for everybody

An owner can put the id of one failed job into `MIDSTEP_LIVE_JOB` and restart the controller. The page `/live` then lets anybody open copies of its machine and run its failed step again, without signing in. It is off unless you set it. **Whatever the job's machine held is then within reach of the public**, so choose a job of a public repository that had nothing secret.

What keeps this small, in [visitors.ts](../controller/src/replay/visitors.ts):

- **No terminal and no free text.** A visitor names a question from a fixed list. Each is one fixed command, and nothing that the visitor writes reaches a machine.
- **No change of their own.** The step runs unchanged, or with a later commit that an owner had checked before.
- **No way out.** These are copies like all others: no network from their first instruction, and a machine of their own.
- **One job.** Other jobs, and the copies and replays of owners and guests, answer as if they did not exist.
- **Limits for all visitors together:** two open copies, six waiting attempts and 90 starts an hour. A copy is deleted after five minutes. An address can start 12 in ten minutes, but a limit for each address alone would not hold, because addresses are easy to change.

Somebody who wants to can use these limits up, and then others read "try again in a minute". The recorded walkthrough does not depend on them. The points of this job are kept for as long as the setting names it, and for up to 72 hours after that.

## Limits you should know

- **Use it for trusted code only.** Midstep is made for branches that you and your guests control. It is not a sandbox for code from strangers, and a guest is somebody whose code you let run on your server.
- **Do not use it for jobs with secrets.** A secret in the job is a secret in every point. The checker reads the workflow file and says so when it sees one. It cannot see a secret that a script fetches.
- **A copy can hold a runner's credentials in its memory.** The registration is for one job, and GitHub deletes it when that job ends. The files that the runner keeps its key in are removed from a copy before an owner gets access, and a copy has no network to use one over. `make judge-full` asks GitHub whether it still knows the runner, and looks for the files.
- **Whoever runs the server can read everything on it.** Points are not encrypted by Midstep.
- **virtax decides what isolation means.** Midstep asks for `egress: false` and checks from inside a copy that nothing answers. A fault in the hypervisor is outside what it can catch.
- **A copy can still talk to the server it runs on, in two ways.** One is the host broker, which tells it to hold. The other is virtax's own name server: we saw a copy's questions arrive there, get the answer "no such name", and go no further.

## What stops a copy from getting out

1. The deny rule is part of the request that creates the machine.
2. The machine is read back and compared before use.
3. The host broker, which a copy can still reach, answers `hold` to every machine that is not labelled as an original.
4. Every program of the copied runner is ended before an owner gets access, and so is the step shell that was waiting in it. If one is still alive after that, the copy is removed. In a [search for a moment](onset.md) the recorded step does go on in a copy. That is a copy of a copy: the runner was ended in the first one before the step began there, and each further one is checked for that, and for its network, before its result counts.
5. Inspection and replay stay off until `make judge` has tried IPv4, IPv6, DNS, the metadata address, the gateway and the original from inside a copy on this cluster's build, and all of them failed. No setting turns this off.

A machine that is started a second time, as after a power cut, never becomes a runner again: it finds the mark of its first start and stops.

In the recorded runs the server's network devices were watched as well. Packets of the original left the server, and of all packets that copies sent, none did. See the [report of the real job](../results/github/README.md).

## What a job's own machine can reach

A job needs the internet, for its checkout and its packages. It does not need the network that the server stands in. So the request that makes its machine closes every private and special range of addresses, the metadata address `169.254.169.254` that clouds use among them, and mail on port 25. The machine is read back before GitHub is asked for a runner. If its rules are not exactly these, it is deleted, and the job ends with that reason.

`MIDSTEP_JOB_NETWORK=all` opens the private networks again, for jobs that need something there. This holds for all jobs of the installation, so do not set it when you let guests in.

virtax gives each machine one IPv4 address, and the rules are about those. The machines of different jobs are on networks of their own and cannot reach each other. The server's own addresses are closed by [virtax itself](https://docs.virtax.dev/internals/node-guard).

## When several people share a server

- Repositories take turns. Each one's first job comes before anybody's second, and the same holds for replays and copies.
- A guest's repository holds at most half of the places for points. When it needs room for a new one, only its own older points make way.
- A guest has one open copy at a time.
- Forty replays can wait for each repository, so that one full queue does not close the others.

These limits are for getting along. They do not make it safe to let in somebody you do not trust.

## Between the parts

- **Browser to controller:** a session cookie that scripts cannot read, a token against cross-site requests, a check of the `Origin` header, and an idempotency key for requests that create something. The page's policy allows no script, style, font or connection from anywhere else.
- **GitHub to controller:** the webhook signature is checked over the exact bytes. The event is stored before it is answered. A delivery that comes again is ignored, unless the first one could not be handled.
- **Broker to controller:** each request is signed with a shared secret and carries a time and a value that is used once.
- **Controller to virtax:** the API key stays in the controller. Error messages from virtax are not shown, because they can hold ids and addresses.
- **Terminal:** a ticket that works once, for 30 seconds, for one person and one session. The controller checks it before it accepts the connection.

Output from a job is untrusted. Control characters are removed before it is shown, and the page never treats it as HTML.

## The infrastructure lock

The controller does not contact a cluster because it finds credentials. The owner must set `LIVE_INFRA_APPROVED=true` and repeat the approved address in `LIVE_INFRA_TARGET`. If that differs from `VIRTAX_API`, everything stays off.

## Reporting a problem

Use GitHub's private vulnerability reporting on this repository, if it is on, or open an issue without details and ask for a private channel.
