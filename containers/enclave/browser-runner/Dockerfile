# Bounded Playwright/Chromium guest runner for AWF Cloud Hypervisor Browser Enclaves.
# Target platform: linux/amd64, read-only rootfs, no external NIC, no VOLUME declarations.
# Published as ghcr.io/github/gh-aw-firewall/browser-runner (linux/amd64 only).
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS browser-runner

ARG NPM_CONFIG_REGISTRY=https://packagefeedproxy.microsoft.io/npm/

# Chromium is taken from the digest-pinned base's Debian suites, including
# bookworm-security, and refreshed on every build so security fixes land; the
# exact installed versions are recorded in the release SBOM attestation.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends \
       chromium \
       ca-certificates \
       fonts-liberation \
       libnss3 \
       libgbm1 \
       libasound2 \
       libatk-bridge2.0-0 \
       libatk1.0-0 \
       libcups2 \
       libdrm2 \
       libxcomposite1 \
       libxdamage1 \
       libxfixes3 \
       libxkbcommon0 \
       libxrandr2 \
       libpango-1.0-0 \
       libcairo2 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10002 awf \
    && useradd -u 10001 -g 10002 -M -s /usr/sbin/nologin awf

WORKDIR /opt/awf/browser-runner
COPY package.json package-lock.json /opt/awf/browser-runner/
# Install from the lockfile, then remove npm so its bundled dependencies are
# not shipped in the runtime image.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    && chromium --version

COPY runner.js page-capture.js session.js steps.js /opt/awf/browser-runner/
RUN node --check runner.js \
    && node --check page-capture.js \
    && node --check session.js \
    && node --check steps.js \
    && chmod -R a+rX,a-w /opt/awf/browser-runner

ENV AWF_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium \
    AWF_BROWSER_CONTROL_PORT=9223 \
    AWF_BROWSER_USER_DATA_DIR=/tmp/chromium-profile

USER 10001:10002
ENTRYPOINT ["node", "/opt/awf/browser-runner/runner.js"]
