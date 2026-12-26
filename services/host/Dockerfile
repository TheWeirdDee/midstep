# The host broker, for `[[cluster.host_services]]` in virtax's cluster.toml. Build it from the repository root:
#   docker build -f services/host/Dockerfile -t midstep-broker .
# A worker takes the files out of this image and runs the program on its own system, so there is nothing else in it.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY contract/package.json contract/
COPY controller/package.json controller/
COPY services/host/package.json services/host/
COPY bench/package.json bench/
COPY web/package.json web/
RUN npm ci --ignore-scripts --no-audit --no-fund --workspace services/host --include=dev
COPY contract contract
COPY services/host services/host
RUN npm run build -w services/host

FROM scratch
COPY --from=build /src/services/host/dist/app /app
COPY LICENSE NOTICE /app/
COPY --from=build /usr/local/LICENSE /app/LICENSE.node
# virtax gives the broker a user of its own. This is for anybody who runs the image in another way.
USER 65534:65534
ENTRYPOINT ["/app/dist/internal/midstep-host"]
