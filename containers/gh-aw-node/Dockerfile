# Minimal Node.js Alpine image for the gh-aw safeoutputs MCP server.
#
# This image is used by the gh-aw compiler as the safeoutputs container
# (ghcr.io/github/gh-aw-firewall/gh-aw-node). It provides the minimal
# Alpine + Node.js runtime required to execute the safeoutputs MCP server.
#
# Security patches applied in this build:
#
#   libcrypto3/libssl3 >= 3.5.7: resolved by using node:26.13.1-alpine3.24
#     and running `apk upgrade --no-cache` to pull in the latest Alpine 3.24
#     security-patched builds of openssl.
#
#   musl CVE-2026-40200: Alpine 3.24's musl APKBUILD explicitly lists
#     CVE-2026-40200 under the 1.2.6-r2 secfixes entry and applies its
#     backport patch; no additional steps are required.
#
#   npm and its bundled dependencies (including tar): removed below because
#     the image only runs `node`.
#
#   curl >= 8.23.0-r0: Alpine 3.24's stable repository still ships curl
#     8.22.0-r0, affected by CVE-2026-92392, so the fixed package is installed
#     from edge.
FROM node:26.14.0-alpine3.24@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f

# Install curl for healthchecks.
# Also run apk upgrade to pull in latest libcrypto3 >= 3.5.7 and libssl3 patches.
RUN apk upgrade --no-cache && \
    apk add --no-cache git && \
    apk add --no-cache \
        --repository=https://dl-cdn.alpinelinux.org/alpine/edge/main \
        "curl>=8.23.0-r0"

# Every gh-aw consumer runs `node` directly, so remove the base image's
# npm, npx, and corepack instead of shipping npm's bundled dependencies.
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    && node --version | grep -qE '^v26\.13\.1'

LABEL org.opencontainers.image.source="https://github.com/github/gh-aw-firewall"
LABEL org.opencontainers.image.description="Minimal Node.js Alpine image for gh-aw safeoutputs MCP server"

# AWF version baked into the image at release build time.
ARG AWF_VERSION=0.0.0-dev
ENV AWF_VERSION=${AWF_VERSION}

COPY trust/ /opt/awf/trust/
RUN apk add --no-cache openssl ca-certificates \
    && sh /opt/awf/trust/install-system-trust.sh \
    && sh /opt/awf/trust/install-node-trust.sh
