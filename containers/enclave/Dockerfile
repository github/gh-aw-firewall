# AWF enclave images. Build context: containers/.
# Supply the release's build-tools digest, or a locally built base via BuildKit context.
ARG BUILD_TOOLS_IMAGE=awf-build-tools

FROM python:3.15.2-alpine3.24@sha256:0f9552bb28711333da16915ec146f5e6bb44a7fdac9ced15dc17c2e0206346dd AS enclave-script
LABEL io.github.awf.enclave.role="script"

# Grype still flags the stable SQLite package. Require the fixed upstream
# release from Edge without pinning a rolling repository's package revision.
RUN apk upgrade --no-cache \
    && apk add --no-cache \
         --repository=https://dl-cdn.alpinelinux.org/alpine/edge/main \
         "sqlite-libs>=3.55.0" \
    && python3 -c 'import json, pathlib, sqlite3, sys; sys.exit(0 if sqlite3.sqlite_version_info >= (3, 55, 0) else f"SQLite {sqlite3.sqlite_version} is below 3.55.0")' \
    && test -x /usr/local/bin/python3 \
    && ln -s /usr/local/bin/python3 /usr/bin/python3 \
    && ! command -v sqlite3
COPY enclave/script-entrypoint.py /usr/local/bin/run-enclave-script
COPY enclave/public_debug_capture.py /usr/local/bin/public_debug_capture.py
RUN chmod 0555 /usr/local/bin/run-enclave-script \
    && mkdir -p /script /awf/seed
COPY trust/ /opt/awf/trust/
RUN apk add --no-cache openssl ca-certificates \
    && sh /opt/awf/trust/install-system-trust.sh \
    && rm -f /sbin/apk

FROM node:26.15.1-trixie-slim@sha256:733cc443cf6497f7bbaa3e522c0367f36a806b53713eae68cbc28bfbc5e8849b AS enclave-agent-build

COPY trust/ /opt/awf/trust/
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && sh /opt/awf/trust/install-system-trust.sh \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_OPTIONS="--require=/opt/awf/trust/node-trust.cjs"

ARG NPM_CONFIG_REGISTRY=https://packagefeedproxy.microsoft.io/npm/
ARG CODEX_VERSION=0.159.3
ARG CLAUDE_VERSION=2.1.280
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) codex_arch=x64 ;; \
      arm64) codex_arch=arm64 ;; \
      *) echo "Unsupported Codex architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && npm_config_ignore_scripts=false npm install --global --include=optional --install-strategy=nested \
      "@openai/codex@${CODEX_VERSION}" \
      "@openai/codex-linux-${codex_arch}@npm:@openai/codex@${CODEX_VERSION}-linux-${codex_arch}" \
      "@anthropic-ai/claude-code@${CLAUDE_VERSION}" \
    && for engine in codex claude; do \
         launcher="$(readlink -f "/usr/local/bin/$engine")"; \
         if head -n 1 "$launcher" | grep -q '^#!/usr/bin/env node'; then \
           sed -i '1c#!/usr/local/bin/node' "$launcher"; \
         fi; \
       done \
    && codex --version | grep -F "$CODEX_VERSION" \
    && claude --version | grep -F "$CLAUDE_VERSION" \
    && chown -R 0:0 /usr/local/lib/node_modules/@openai /usr/local/lib/node_modules/@anthropic-ai \
    && chmod -R a+rX,a-w /usr/local/lib/node_modules/@openai /usr/local/lib/node_modules/@anthropic-ai
COPY enclave/package*.json /tmp/copilot-cli/
RUN npm_config_ignore_scripts=false npm ci --prefix /tmp/copilot-cli --install-strategy=nested \
    && mkdir -p /usr/local/lib/node_modules/@github/copilot \
    && cp -a /tmp/copilot-cli/node_modules/@github/copilot/. /usr/local/lib/node_modules/@github/copilot/ \
    && mkdir -p /usr/local/lib/node_modules/@github/copilot/node_modules \
    && cp -a /tmp/copilot-cli/node_modules/. /usr/local/lib/node_modules/@github/copilot/node_modules/ \
    && rm -rf /usr/local/lib/node_modules/@github/copilot/node_modules/@github/copilot \
    && ln -s ../lib/node_modules/@github/copilot/npm-loader.js /usr/local/bin/copilot \
    && COPILOT_CLI_VERSION="$(node -p 'require("/usr/local/lib/node_modules/@github/copilot/package.json").version')" \
    && COPILOT_CACHE_HOME=/usr/local/lib/node_modules/@github/copilot/cache \
         copilot --no-auto-update --version | grep -q "GitHub Copilot CLI ${COPILOT_CLI_VERSION}" \
    && find /usr/local/lib/node_modules/@github/copilot \
         -path '*/foundry-local-sdk/node_modules/adm-zip' -prune -type d \
         -exec sh -c 'rm -rf "$1" && cp -a /usr/local/lib/node_modules/@github/copilot/node_modules/adm-zip "$1"' sh {} \; \
    && ln -s "cache/pkg/$(node -p 'process.platform + "-" + process.arch')/${COPILOT_CLI_VERSION}" \
         /usr/local/lib/node_modules/@github/copilot/runtime \
    && test -r /usr/local/lib/node_modules/@github/copilot/runtime/index.js \
    && sed -i '1c#!/usr/local/bin/node' /usr/local/lib/node_modules/@github/copilot/npm-loader.js \
    && chown -R 0:0 /usr/local/lib/node_modules/@github/copilot \
    && chmod -R a+rX,a-w /usr/local/lib/node_modules/@github/copilot

FROM ${BUILD_TOOLS_IMAGE} AS enclave-agent

ARG BUILD_TOOLS_IMAGE
LABEL org.opencontainers.image.base.name="${BUILD_TOOLS_IMAGE}"

RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 python3 ripgrep libgcc-s1 libstdc++6 \
    && /usr/bin/ip -Version \
    && gcc --version && make --version && cmake --version && gh --version \
    && test -r /etc/ssl/certs/ca-certificates.crt \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /usr/bin/apt /usr/bin/apt-get /usr/bin/apt-cache
COPY --from=enclave-agent-build /usr/local/bin/node /usr/local/bin/node
COPY trust/ /opt/awf/trust/
RUN sh /opt/awf/trust/install-system-trust.sh \
    && sh /opt/awf/trust/install-node-trust.sh
COPY --from=enclave-agent-build /usr/local/lib/node_modules/@github/copilot/ /usr/local/lib/node_modules/@github/copilot/
COPY --from=enclave-agent-build /usr/local/lib/node_modules/@openai/ /usr/local/lib/node_modules/@openai/
COPY --from=enclave-agent-build /usr/local/lib/node_modules/@anthropic-ai/ /usr/local/lib/node_modules/@anthropic-ai/
# The pinned SEA loader supports this fixed distribution path. Never extract
# native addons into the invocation's writable, noexec HOME.
ENV COPILOT_CLI_DIST_DIR=/usr/local/lib/node_modules/@github/copilot/runtime
# The runtime is sealed in the build stage before it is copied into this image.
RUN ln -s ../lib/node_modules/@github/copilot/npm-loader.js /usr/local/bin/copilot \
    && ln -s "../lib/node_modules/@openai/codex/$(node -p 'const p=require("/usr/local/lib/node_modules/@openai/codex/package.json"); typeof p.bin === "string" ? p.bin : p.bin.codex')" /usr/local/bin/codex \
    && ln -s "../lib/node_modules/@anthropic-ai/claude-code/$(node -p 'const p=require("/usr/local/lib/node_modules/@anthropic-ai/claude-code/package.json"); typeof p.bin === "string" ? p.bin : p.bin.claude')" /usr/local/bin/claude \
    && node --version | grep -qE '^v26\.' \
    && COPILOT_CLI_VERSION="$(node -p 'require("/usr/local/lib/node_modules/@github/copilot/package.json").version')" \
    && copilot --version | grep -q "GitHub Copilot CLI ${COPILOT_CLI_VERSION}" \
    && codex --version && claude --version \
    && rm -f /usr/bin/pebble \
    && rm -rf /root/.cache/copilot
COPY enclave/agent-entrypoint.py /usr/local/bin/run-enclave-agent
COPY enclave/public_debug_capture.py /usr/local/bin/public_debug_capture.py
RUN chmod 0555 /usr/local/bin/run-enclave-agent \
    && python3 -m py_compile /usr/local/bin/run-enclave-agent \
    && rm -rf /usr/local/bin/__pycache__ \
    && mkdir -p /agent /awf/seed /run/awf-enclave-github

# Alpine 3.24's docker-cli is built with an affected Go standard library.
FROM docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 AS enclave-docker-cli

FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS enclave-mcp-server

COPY --from=enclave-docker-cli /usr/local/bin/docker /usr/bin/docker
COPY trust/ /opt/awf/trust/
RUN apk add --no-cache openssl ca-certificates \
    && apk upgrade --no-cache \
    && sh /opt/awf/trust/install-system-trust.sh \
    && sh /opt/awf/trust/install-node-trust.sh \
    && /usr/bin/docker --version \
    && rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

ARG AWF_SOURCE_REVISION=unavailable
WORKDIR /opt/awf/enclave/mcp-server
LABEL org.opencontainers.image.revision="${AWF_SOURCE_REVISION}"
COPY bounded-execution/ /opt/awf/bounded-execution/
COPY enclave/script-executor/ /opt/awf/enclave/script-executor/
COPY enclave/agent-executor/ /opt/awf/enclave/agent-executor/
COPY enclave/mcp-server/ /opt/awf/enclave/mcp-server/
COPY enclave/seccomp.json /opt/awf/script-seccomp.json
COPY enclave/seccomp.json /opt/awf/enclave-seccomp.json

RUN chmod -R a-w /opt/awf \
    && find /opt/awf -name '*.js' -type f -exec node --check {} \; \
    && node -e "require('/opt/awf/enclave/mcp-server/agent-executor.js')"

RUN mkdir -p /srv/awf/seeds /srv/awf/work \
      /run/awf-enclave-mcp /run/awf-enclave-mcp-control /var/log/awf-enclave
USER root
ENTRYPOINT ["node", "/opt/awf/enclave/mcp-server/server.js"]
