# Security

A point holds everything the job's machine held: files, environment, process memory and the runner's own short-lived credentials. Midstep treats every point as a secret.

## Who may do what

| Who     | Can                                                                                                           | Cannot                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Anybody | Read the documentation, the report, the recorded walkthrough of the demo job, and runs an owner has published | See a step name or a log of any other job, or reach a point or a machine                       |
| Owner   | Everything about the repositories they enrolled                                                               | Use another owner's repositories, or run a command outside the fixed list without the terminal |
| Job     | Ask the broker about its own steps                                                                            | Name another machine, read an answer meant for one, or call the controller                     |
| Copy    | Run one recorded step, or answer an owner's questions                                                         | Reach a network, the broker's permission to go on, or GitHub                                   |

Owners are listed by numeric GitHub user id in the controller's configuration. Being a collaborator on a repository gives no access.

## Limits you should know

- **Use it for trusted code only.** Midstep is made for an owner's own branch. It is not a sandbox for code from strangers.
- **Do not use it for jobs with secrets.** A secret in the job is a secret in every point.
- **A copy can hold a runner's credentials in its memory.** The registration is for one job, and GitHub deletes it when that job ends. The files that the runner keeps its key in are removed from a copy before an owner gets access, and a copy has no network to use one over. `make judge-full` asks GitHub whether it still knows the runner, and looks for the files.
- **Whoever runs the server can read everything on it.** Points are not encrypted by Midstep.
- **virtax decides what isolation means.** Midstep asks for `egress: false` and checks from inside a copy that nothing answers. A fault in the hypervisor is outside what it can catch.
- **A copy can still talk to the server it runs on, in two ways.** One is the host broker, which tells it to hold. The other is virtax's own name server: we saw a copy's questions arrive there, get the answer "no such name", and go no further.

## What stops a copy from getting out

1. The deny rule is part of the request that creates the machine.
2. The machine is read back and compared before use.
3. The host broker, which a copy can still reach, answers `hold` to every machine that is not labelled as an original.
4. Every program of the copied runner is ended before an owner gets access, and so is the step shell that was waiting in it. If one is still alive after that, the copy is removed.
5. Inspection and replay stay off until `make judge` has tried IPv4, IPv6, DNS, the metadata address, the gateway and the original from inside a copy on this cluster's build, and all of them failed. No setting turns this off.

A machine that is started a second time, as after a power cut, never becomes a runner again: it finds the mark of its first start and stops.

In the recorded runs the server's network devices were watched as well. Packets of the original left the server, and of all packets that copies sent, none did. See the [report of the real job](../results/github/README.md).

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
