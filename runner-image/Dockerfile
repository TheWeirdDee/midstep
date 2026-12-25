# The machine a GitHub job runs in. Build it from the repository root:
#   docker build -f runner-image/Dockerfile -t midstep-runner .
# It holds no credential and no registration. Those arrive after boot, for one job, and are deleted as they are read.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09

ARG RUNNER_VERSION=2.339.1
ARG RUNNER_SHA256=54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8
# Postgres is for the demo. It is the plain server, with no cluster made and nothing started.
RUN mkdir -p /etc/postgresql-common \
 && echo 'create_main_cluster = false' >/etc/postgresql-common/createcluster.conf \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git iproute2 jq libicu74 libssl3t64 openssh-client postgresql-16 procps unzip xz-utils zstd \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 1001 --shell /bin/bash runner \
 && mkdir -p /opt/actions-runner \
 && curl -fsSL --proto '=https' -o /tmp/runner.tar.gz \
      "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz" \
 && echo "${RUNNER_SHA256}  /tmp/runner.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/runner.tar.gz -C /opt/actions-runner \
 && rm /tmp/runner.tar.gz \
 && chown -R runner:runner /opt/actions-runner

# Owned by root, so that a job cannot change the shell it runs in.
COPY shim/bin/ /opt/midstep/bin/
COPY shim/etc/ /opt/midstep/etc/
COPY fixtures/demo/nonce fixtures/demo/orders /opt/midstep/fixture/
RUN chmod -R a=rX,u+w /opt/midstep && chmod 0755 /opt/midstep/bin/* /opt/midstep/fixture/* \
 && install -d -m 0700 -o runner -g runner /run/midstep

ENTRYPOINT ["/opt/midstep/bin/midstep-entrypoint"]
