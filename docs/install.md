# Install

Midstep needs a virtax cluster that you run. Your own computer only needs Node.js, and can run Windows, macOS or Linux.

> All five steps were carried out on 26 December 2026, on one nested server with Ubuntu 24.04 and kernel 6.18. [Evidence](capabilities.md) lists what was seen.

## Look at it without a cluster

```sh
git clone https://github.com/TheWeirdDee/midstep.git
cd midstep
npm ci
npm run build
npm start
```

Open `http://127.0.0.1:8787`. The public pages work. The owner's pages say that no cluster is connected. Nothing outside your computer is contacted.

To sign in on your own computer without GitHub, set `MIDSTEP_LOCAL_LOGIN=true` in `.env`, restart, and run `npm run owner-link`. The link works once, for five minutes.

## What you need

| Part                 | Requirement                                                                                                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------- |
| Server               | x86-64 Linux with `/dev/kvm`, kernel 6.17 or later with its headers, systemd, and SSH with passwordless `sudo` |
| virtax               | 0.1.21 is the version the SDK is pinned to                                                                     |
| Your computer        | Node.js 24, and Git                                                                                            |
| For real GitHub jobs | A GitHub App of your own, and an HTTPS address for the controller that GitHub can reach                        |

virtax has a licence of its own. See [virtax's licence page](https://docs.virtax.dev/setup/licenses).

## 1. Install virtax

Follow [Try Virtax on one server](https://docs.virtax.dev/setup/install/one-server) and keep `.virtax-state/` private: it holds the operator key. Three things are easy to miss:

- **Kernel headers.** The installer builds a kernel module and stops if the headers of the running kernel are missing. On Ubuntu: `sudo apt-get update && sudo apt-get install linux-headers-$(uname -r)`.
- **Docker on the same server.** Docker drops forwarded packets, and with them everything the machines send. Allow virtax's addresses, again after each restart of the server:

  ```sh
  sudo iptables -I DOCKER-USER -s 10.64.0.0/10 -j ACCEPT
  sudo iptables -I DOCKER-USER -d 10.64.0.0/10 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  ```

- **An API on a private address.** From your own computer, open a tunnel and leave it running. `VIRTAX_API` and `LIVE_INFRA_TARGET` are then `127.0.0.1`. An address in these two never has a port.

  ```sh
  ssh -N -L 7400:ADDRESS-OF-THE-SERVER:7400 USER@SERVER
  ```

## 2. Prove the mechanism

This needs no GitHub App, no host broker and no image of ours.

```sh
cp .env.example .env    # then fill in the four values under "Cluster"
make capabilities       # reads only
make judge              # makes machines, checks everything, and removes them
```

`make judge` prints its limits before it starts. It ends with an error if any check fails. Its results are written to `results/`, and the controller takes over what was shown about this cluster. Inspection and replay stay off without it.

`make demo` does the same and then keeps the failed run open in the web app on your computer, so that you can try the copy, its terminal and a replay yourself. It leaves `results/` as it is.

Through a tunnel the timings are mostly those of the tunnel. For real ones, run it on the server.

## 3. Add the host broker

1. Get the two images. Ours are public, and are the ones that the workflow **Publish the images** made and tested on 27 December 2026:

   ```
   ghcr.io/theweirddee/midstep-runner@sha256:f99c3220f6884009aaad922e02249acb69551eb4648c828612bf06868dfff782
   ghcr.io/theweirddee/midstep-broker@sha256:10ea2a22c88c94635dfe3bbd91f0e9416a18b410f77cdea7258defd41667c3ed
   ```

   Our own server uses images that it built itself from the same files. For images of your own, run that workflow in your copy of this repository, or build them:

   ```sh
   docker build -f runner-image/Dockerfile -t REGISTRY/midstep-runner:1 .
   docker build -f services/host/Dockerfile -t REGISTRY/midstep-broker:1 .
   ```

2. Make a secret of at least 32 characters. Store it in a virtax secret store, and set the same value as `MIDSTEP_BROKER_SECRET` for the controller.
3. Copy the host service from [the example](../deploy/cluster.example.toml) into your `cluster.toml` and run `virtax-install up` again. This restarts the worker, so stop the machines first.
4. Check it before GitHub is involved. This runs the same checks as `make judge`, but with the runner image, whose step shell asks through the broker. It takes the controller's place, so run it on the server, with the controller stopped and `MIDSTEP_HOST` set to the address that the broker knows:

   ```sh
   npm run judge -- --broker
   ```

The broker needs an address of the controller that the worker can reach. It must be `https`, or `http` on a private address.

virtax takes images from a private address only if it has a sign-in saved for that registry, even one that the registry ignores. The registry needs a certificate that the server trusts.

## 4. Run the controller

Run it on the server or anywhere that reaches the virtax API. [deploy/midstep.service](../deploy/midstep.service) is an example unit for systemd. Put a proxy with TLS in front of it, such as [nginx](../deploy/nginx.example.conf), set `MIDSTEP_PUBLIC_ORIGIN` to the public address, and set `MIDSTEP_TRUST_PROXY=true`. Do not pass `/internal/` through the proxy.

Run one controller for each database. A second one on the same database waits until the first has stopped.

## 5. Connect GitHub

Continue with [Connect GitHub](github-app.md). It ends with a first job of your own repository.
