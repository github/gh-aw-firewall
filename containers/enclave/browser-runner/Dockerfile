# Bounded Playwright/Chromium guest runner for AWF Cloud Hypervisor Browser Enclaves.
# Target platform: linux/amd64, read-only rootfs, no external NIC, no VOLUME declarations.
FROM node:22-bookworm-slim AS browser-runner

RUN apt-get update \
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
COPY package.json /opt/awf/browser-runner/package.json
RUN npm install --omit=dev --no-audit --no-fund \
    && npm cache clean --force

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
