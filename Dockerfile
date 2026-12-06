# syntax=docker/dockerfile:1
# Paqvilo in one container: the toolkit from this checkout, Node, Git and (by default) a headless Chromium.
# Build:   docker build -t paqvilo .        (--build-arg VARIANT=slim without a browser, =msedge with Edge, amd64 only)
# Run:     docker run --rm -it --sysctl net.ipv4.ip_local_port_range="8800 8899" \
#            -p 127.0.0.1:8787:8787 -p 127.0.0.1:8800-8899:8800-8899 paqvilo
# Guide:   docs/docker.md
#
# Debian 13 Node base, pinned by tag and index digest so every build starts from the same layers.
ARG NODE_IMAGE=node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
ARG NPM_VERSION=12.2.2
ARG VARIANT=browser

FROM ${NODE_IMAGE} AS base
ARG NPM_VERSION
# package.json devEngines pins npm; the Node image ships an older one. Git reads the mounted checkouts for Lense
# baselines and scaffold checks, which belong to the host user, hence safe.directory. tini is PID 1.
RUN npm install --global --no-audit --no-fund "npm@${NPM_VERSION}" \
  && npm cache clean --force \
  && apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git tini \
  && rm -rf /var/lib/apt/lists/* \
  && git config --system --add safe.directory '*'

# The locked production dependencies. Only the manifests enter this stage, so toolkit edits reuse it.
FROM base AS dependencies
WORKDIR /build
COPY package.json package-lock.json paqvilo-lock.json .npmrc ./
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# The distributable package exactly as npm publishes it (the package.json files allowlist).
FROM base AS toolkit
WORKDIR /build
COPY . .
RUN npm pack --ignore-scripts --silent --pack-destination /tmp \
  && mkdir -p /out/paqvilo \
  && tar -xzf /tmp/paqvilo-*.tgz --strip-components=1 --no-same-owner -C /out/paqvilo \
  && chmod 0755 /out/paqvilo/bin/paqvilo.mjs

# System layers of each variant. They depend on the base image and the locked Playwright only, so they are rebuilt
# when those change, not on every toolkit change.
FROM base AS system-slim

FROM base AS system-browser
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# Chromium and its headless shell, with the system libraries they need.
RUN --mount=type=bind,from=dependencies,source=/build/node_modules/playwright-core,target=/opt/playwright-core \
  node /opt/playwright-core/cli.js install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* \
  && chmod -R a+rX /opt/ms-playwright
# Selects the bundled Chromium for Paqvilo and for project tests that pass this variable to Playwright as a channel.
ENV PAQVILO_BROWSER=chromium

# Adds Microsoft Edge for project tests that launch the msedge channel themselves. Edge for Linux is amd64 only.
FROM system-browser AS system-msedge
RUN --mount=type=bind,from=dependencies,source=/build/node_modules/playwright-core,target=/opt/playwright-core \
  node /opt/playwright-core/cli.js install --with-deps msedge \
  && rm -rf /var/lib/apt/lists/*

FROM system-${VARIANT}
# The toolkit lives in /workspace/node_modules: a project mounted below /workspace, such as /workspace/project,
# imports paqvilo/... from it. The files belong to root and cannot be changed by the user the container runs as.
COPY --from=dependencies /build/node_modules /workspace/node_modules
COPY --from=toolkit /out/paqvilo /workspace/node_modules/paqvilo
COPY docker/entrypoint.mjs docker/loopback-relay.mjs docker/healthcheck.mjs /opt/paqvilo-container/
# Writable by any --user, like /tmp: a volume mounted over the project's node_modules starts with this mode (a tmpfs
# takes mode=1777), so the entrypoint can link the toolkit there; the demo copy; and the home of npm, Git and Playwright, which Docker would
# otherwise set to / for a user without an account in the image, also in `docker exec`.
RUN ln -s /workspace/node_modules/paqvilo/bin/paqvilo.mjs /usr/local/bin/paqvilo \
  && mkdir -p /workspace/project/node_modules /workspace/demo \
  && chown node:node /workspace/project \
  && mkdir /opt/paqvilo-container/run \
  && chmod 1777 /workspace/project/node_modules /workspace/demo /home/node /opt/paqvilo-container/run
ENV HOME=/home/node
# What the image is, for the runtime's identity (GET /.well-known/paqvilo; mirage/docs/runtime-identity.md). CI passes
# the commit; this layer is the last one the revision changes.
ARG VARIANT
ARG REVISION=""
RUN if [ -n "$REVISION" ] && ! printf '%s' "$REVISION" | grep -Eqx '[0-9a-f]{7,64}'; then \
    echo "REVISION must be empty or a commit of 7 to 64 hexadecimal characters" >&2; exit 1; fi \
  && printf '{"name":"paqvilo","variant":"%s","revision":"%s"}\n' "$VARIANT" "$REVISION" \
    > /opt/paqvilo-container/image.json
LABEL org.opencontainers.image.title="Paqvilo" \
  org.opencontainers.image.description="Local Power Pages and Dataverse development: Mirage and Lense in one container" \
  org.opencontainers.image.url="https://paqvilo.dev/" \
  org.opencontainers.image.source="https://github.com/maksii/paqvilo" \
  org.opencontainers.image.documentation="https://github.com/maksii/paqvilo/blob/main/docs/docker.md" \
  org.opencontainers.image.licenses="AGPL-3.0-only"
USER node
WORKDIR /workspace/project
EXPOSE 8787
# Healthy once every loopback listener of a serving container answers HTTP; other commands report healthy.
HEALTHCHECK --interval=30s --timeout=15s --start-period=3m --start-interval=2s --retries=3 \
  CMD ["node", "/opt/paqvilo-container/healthcheck.mjs"]
ENTRYPOINT ["tini", "--", "node", "/opt/paqvilo-container/entrypoint.mjs"]
CMD ["demo"]
