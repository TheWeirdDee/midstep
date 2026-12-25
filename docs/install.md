# Install

Midstep needs a virtax cluster that you run. Your own computer only needs Node.js, and can run Windows, macOS or Linux.

> These steps have not yet been carried out on a live server. The parts that are tested, and how, are listed in [Evidence](capabilities.md).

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

Follow [Try Virtax on one server](https://docs.virtax.dev/setup/install/one-server) and keep `.virtax-state/` private: it holds the operator key.

## 2. Prove the mechanism

This needs no GitHub App, no host broker and no image of ours.

```sh
cp .env.example .env    # then fill in the four values under "Cluster"
make capabilities       # reads only
make judge              # makes machines, checks everything, and removes them
```

`make judge` prints its limits before it starts. It ends with an error if any check fails. Its results are written to `results/`, and the controller takes over what was shown about this cluster. Inspection and replay stay off without it.

## 3. Add the host broker

1. Build and publish the two images. Run the workflow **Publish the images** by hand, or build them yourself:

   ```sh
   docker build -f runner-image/Dockerfile -t REGISTRY/midstep-runner:1 .
   docker build -f services/host/Dockerfile -t REGISTRY/midstep-broker:1 .
   ```

2. Make a secret of at least 32 characters. Store it in a virtax secret store, and set the same value as `MIDSTEP_BROKER_SECRET` for the controller.
3. Copy the host service from [the example](../deploy/cluster.example.toml) into your `cluster.toml` and run `virtax-install up` again. This restarts the worker, so stop the machines first.

The broker needs an address of the controller that the worker can reach. It must be `https`, or `http` on a private address.

## 4. Run the controller

Run it on the server or anywhere that reaches the virtax API. [deploy/midstep.service](../deploy/midstep.service) is an example unit for systemd. Put a proxy with TLS in front of it, set `MIDSTEP_PUBLIC_ORIGIN` to the public address, and set `MIDSTEP_TRUST_PROXY=true`. Do not pass `/internal/` through the proxy.

Run one controller for each database. A second one on the same database waits until the first has stopped.

## 5. Connect GitHub

Continue with [Connect GitHub](github-app.md).
