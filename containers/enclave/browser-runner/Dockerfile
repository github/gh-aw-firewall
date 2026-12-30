# Bounded Playwright/Chromium guest runner for AWF Cloud Hypervisor Browser Enclaves.
# Target platform: linux/amd64, read-only rootfs, no external NIC, no VOLUME declarations.
# Published as ghcr.io/github/gh-aw-firewall/browser-runner (linux/amd64 only).
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS browser-runner

ARG NPM_CONFIG_REGISTRY=https://packagefeedproxy.microsoft.io/npm/

# Use Alpine's headless shell to stay within the default guest image size
# limit. The installed package versions are recorded in the release SBOM.
RUN apk upgrade --no-cache \
    && apk add --no-cache \
       chromium-headless-shell \
       ca-certificates \
       font-liberation \
    && addgroup -S -g 10002 awf \
    && adduser -S -D -H -u 10001 -G awf -s /sbin/nologin awf

WORKDIR /opt/awf/browser-runner
COPY package.json package-lock.json /opt/awf/browser-runner/
# Install from the lockfile, then remove npm so its bundled dependencies are
# not shipped in the runtime image.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    && chromium-headless-shell --version

COPY runner.js page-capture.js session.js steps.js /opt/awf/browser-runner/
RUN node --check runner.js \
    && node --check page-capture.js \
    && node --check session.js \
    && node --check steps.js \
    && chmod -R a+rX,a-w /opt/awf/browser-runner

ENV AWF_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium-headless-shell \
    AWF_BROWSER_CONTROL_PORT=9223 \
    AWF_BROWSER_USER_DATA_DIR=/tmp/chromium-profile

USER 10001:10002
ENTRYPOINT ["node", "/opt/awf/browser-runner/runner.js"]
