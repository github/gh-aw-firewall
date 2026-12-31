# Bounded Playwright/Chromium guest runner for AWF Cloud Hypervisor Browser Enclaves.
# Target platform: linux/amd64, read-only rootfs, no external NIC, no VOLUME declarations.
# Published as ghcr.io/github/gh-aw-firewall/browser-runner (linux/amd64 only).
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build

ARG NPM_CONFIG_REGISTRY=https://packagefeedproxy.microsoft.io/npm/

WORKDIR /opt/awf/browser-runner
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Install Google's stable headless shell without the system Chromium package's
# desktop and media stack. Update the version and checksum together.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl unzip \
    && curl --fail --silent --show-error --location --retry 3 \
       -o /tmp/chrome.zip \
       https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/linux64/chrome-headless-shell-linux64.zip \
    && echo '698e182d4e1144476a76e1453057a7cd8b4a5532270ff8813942df620b02a802  /tmp/chrome.zip' | sha256sum --check \
    && unzip -q /tmp/chrome.zip -d /opt/awf

FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd AS browser-runner

# The runner starts directly under Node and does not use Ubuntu's Pebble supervisor.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && apt-get install -y --no-install-recommends \
       ca-certificates \
       fonts-liberation \
       libasound2t64 \
       libatk-bridge2.0-0t64 \
       libatomic1 \
       libcairo2 \
       libcups2t64 \
       libgbm1 \
       libnss3 \
       libpango-1.0-0 \
       libxcomposite1 \
       libxdamage1 \
       libxfixes3 \
       libxkbcommon0 \
       libxrandr2 \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /usr/bin/pebble \
    && groupadd -g 10002 awf \
    && useradd -u 10001 -g 10002 -M -s /usr/sbin/nologin awf

WORKDIR /opt/awf/browser-runner
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /opt/awf/chrome-headless-shell-linux64 /opt/awf/chrome-headless-shell-linux64
COPY --from=build /opt/awf/browser-runner ./
COPY runner.js action-handlers.js http-transport.js page-capture.js session.js steps.js ./
RUN /opt/awf/chrome-headless-shell-linux64/chrome-headless-shell --version \
    && node --check runner.js \
    && node --check action-handlers.js \
    && node --check http-transport.js \
    && node --check page-capture.js \
    && node --check session.js \
    && node --check steps.js \
    && chmod -R a+rX,a-w /opt/awf/browser-runner

ENV AWF_BROWSER_EXECUTABLE_PATH=/opt/awf/chrome-headless-shell-linux64/chrome-headless-shell \
    AWF_BROWSER_CONTROL_PORT=9223 \
    AWF_BROWSER_USER_DATA_DIR=/tmp/chromium-profile

USER 10001:10002
ENTRYPOINT ["node", "/opt/awf/browser-runner/runner.js"]
