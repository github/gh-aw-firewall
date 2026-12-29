# Node.js API proxy for credential management
# Routes through Squid to respect domain whitelisting
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f

ARG NPM_CONFIG_REGISTRY=https://packagefeedproxy.microsoft.io/npm/

# Install current Alpine security updates and curl for healthchecks. Alpine 3.24's
# stable repository still ships curl 8.22.0-r0, affected by CVE-2026-92392.
RUN apk upgrade --no-cache \
    && apk add --no-cache openssl ca-certificates \
    && apk add --no-cache \
        --repository=https://dl-cdn.alpinelinux.org/alpine/edge/main \
        "curl>=8.23.0-r0"

COPY trust/ /opt/awf/trust/
RUN sh /opt/awf/trust/install-system-trust.sh \
    && sh /opt/awf/trust/install-node-trust.sh

# Install pinned npm and its patched bundled dependencies in one layer so the
# vulnerable upstream copies are not retained in an earlier image layer.
RUN set -eux; \
    NPM_TGZ_URL="https://packagefeedproxy.microsoft.io/npm/npm/-/npm-12.2.1.tgz"; \
    NPM_TGZ_SHA256="228bd64aaef23270dbdbd2cf3d5ef5c467602ef38c4066246cef1984adab9a67"; \
    curl -fsSL --retry 3 --retry-all-errors --retry-max-time 120 --connect-timeout 15 --max-time 60 "$NPM_TGZ_URL" -o /tmp/npm-12.2.1.tgz; \
    echo "${NPM_TGZ_SHA256}  /tmp/npm-12.2.1.tgz" | sha256sum -c -; \
    rm -rf /usr/local/lib/node_modules/npm; \
    mkdir -p /usr/local/lib/node_modules/npm; \
    tar -xzf /tmp/npm-12.2.1.tgz -C /usr/local/lib/node_modules/npm --strip-components=1; \
    chmod +x /usr/local/lib/node_modules/npm/bin/npm-cli.js \
             /usr/local/lib/node_modules/npm/bin/npx-cli.js; \
    ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm; \
    ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx; \
    node --version | grep -qE '^v26\.15\.1$' || (echo "ERROR: expected Node.js v26.15.1" && exit 1); \
    npm --version | grep -qE '^12\.2\.1' || (echo "ERROR: expected npm 12.2.1" && exit 1); \
    npm_dir=/usr/local/lib/node_modules/npm/node_modules; \
    curl -fsSL --retry 3 --retry-all-errors --retry-max-time 120 --connect-timeout 15 --max-time 60 https://packagefeedproxy.microsoft.io/npm/undici/-/undici-6.29.1.tgz -o /tmp/undici-6.29.1.tgz; \
    echo "29c4b8e0b2d86cb8795571c1959012ce057a14ecfd34858335f47c31e770a04f  /tmp/undici-6.29.1.tgz" | sha256sum -c -; \
    curl -fsSL --retry 3 --retry-all-errors --retry-max-time 120 --connect-timeout 15 --max-time 60 https://packagefeedproxy.microsoft.io/npm/brace-expansion/-/brace-expansion-5.0.12.tgz -o /tmp/brace-expansion-5.0.12.tgz; \
    echo "ef8448ec78f20b692f04fa6d01f39b5ab34c66404bea3429f5a39c6c9e0be8b4  /tmp/brace-expansion-5.0.12.tgz" | sha256sum -c -; \
    curl -fsSL --retry 3 --retry-all-errors --retry-max-time 120 --connect-timeout 15 --max-time 60 https://packagefeedproxy.microsoft.io/npm/ip-address/-/ip-address-10.7.4.tgz -o /tmp/ip-address-10.7.4.tgz; \
    echo "f9e1d0dd369c002f43770c6ee35942c8078e76d080a1e18e89113eef865f26ff  /tmp/ip-address-10.7.4.tgz" | sha256sum -c -; \
    curl -fsSL --retry 3 --retry-all-errors --retry-max-time 120 --connect-timeout 15 --max-time 60 https://packagefeedproxy.microsoft.io/npm/postcss-selector-parser/-/postcss-selector-parser-7.1.6.tgz -o /tmp/postcss-selector-parser-7.1.6.tgz; \
    echo "48c903f98c5591d8d26f16f389d5cb3435459474c645209a79f6241bf4b657b6  /tmp/postcss-selector-parser-7.1.6.tgz" | sha256sum -c -; \
    rm -rf "$npm_dir/undici" "$npm_dir/brace-expansion" "$npm_dir/ip-address" "$npm_dir/postcss-selector-parser"; \
    mkdir -p "$npm_dir/undici" "$npm_dir/brace-expansion" "$npm_dir/ip-address" "$npm_dir/postcss-selector-parser"; \
    tar -xzf /tmp/undici-6.29.1.tgz -C "$npm_dir/undici" --strip-components=1; \
    tar -xzf /tmp/brace-expansion-5.0.12.tgz -C "$npm_dir/brace-expansion" --strip-components=1; \
    tar -xzf /tmp/ip-address-10.7.4.tgz -C "$npm_dir/ip-address" --strip-components=1; \
    tar -xzf /tmp/postcss-selector-parser-7.1.6.tgz -C "$npm_dir/postcss-selector-parser" --strip-components=1; \
    node -e 'const root="/usr/local/lib/node_modules/npm/node_modules"; const expected={undici:"6.29.1","brace-expansion":"5.0.12","ip-address":"10.7.4","postcss-selector-parser":"7.1.6"}; for (const [name, version] of Object.entries(expected)) { const actual=require(`${root}/${name}/package.json`).version; if (actual !== version) throw new Error(`${name}: expected ${version}, got ${actual}`); }'; \
    rm -f /tmp/npm-12.2.1.tgz /tmp/undici-6.29.1.tgz /tmp/brace-expansion-5.0.12.tgz /tmp/ip-address-10.7.4.tgz /tmp/postcss-selector-parser-7.1.6.tgz

# Create app directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies from lockfile (deterministic), then remove npm, which is
# only needed at build time, so its bundled dependencies are not in the runtime image.
RUN npm ci --omit=dev \
    && rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# Copy application files
COPY server.js logging.js metrics.js rate-limiter.js rate-limiter-window.js \
     token-tracker.js token-persistence.js token-parsers.js \
     token-tracker-http.js token-tracker-ws.js token-tracker-shared.js \
     websocket-frame-parser.js websocket-usage-accumulator.js \
     token-tracker-http-state.js token-usage-extraction.js token-tracker-http-finalize.js \
     enclave-json-usage.js enclave-json-stream-reader.js \
     model-alias-config.js model-policy.js model-parameters.js model-provider-filter.js \
     model-alias-pattern-expansion.js model-candidate-selection.js \
     model-resolver.js model-identity.js model-fallback-chain.js model-utils.js model-body-rewriter.js proxy-utils.js oidc-adapter-utils.js adapter-factory.js adapter-base.js adapter-standard.js adapter-oidc.js anthropic-transforms.js claude-hosted-web.js codex-hosted-web.js gemini-hosted-web.js hosted-web-policy.js \
     model-config.js model-body-transform.js model-recovery.js model-recovery-compatibility.js model-selector.js model-eligibility.js automatic-model-eligibility.js decision-model-endpoints.js model-reasoning.js harness-observation.js scoped-auto-model.js key-validation.js provider-discovery-state.js model-pagination.js server-factory.js startup.js startup-oidc.js startup-validation.js startup-shutdown.js \
     proxy-request.js proxy-request-context.js proxy-request-telemetry.js proxy-request-transform-error.js proxy-request-dispatch.js \
     request-headers.js trusted-service.js upstream-http.js upstream-dispatch.js upstream-dispatch-guards.js upstream-dispatch-transport.js upstream-attempt-recovery.js upstream-protocol-translation.js upstream-auth.js upstream-fallback.js upstream-request-utils.js proxy-guards.js proxy-error-handler.js http-client.js body-handler.js reasoning-effort-validation.js model-discovery.js management.js model-decision-diagnostics.js model-decision-diagnostics.schema.json model-decision-observation.js oidc-token-provider.js \
     upstream-dispatch-preflight.js upstream-local-fallback-error.js \
     upstream-dispatch-response.js upstream-dispatch-retry.js upstream-fallback-wire-api.js upstream-fallback-selection.js upstream-fallback-body.js fallback-origin.js fallback-candidate-selection.js recovery-state.js attempt-recovery-eligibility.js attempt-recovery-fallback.js \
     fallback-dispatch.js fallback-exhaustion.js \
     body-collection.js request-body-pipeline.js steering-injection.js \
     oidc-token-provider-base.js \
     github-oidc.js aws-oidc-token-provider.js aws-sigv4.js gcp-oidc-token-provider.js openai-oidc-token-provider.js \
     anthropic-oidc-token-provider.js databricks-oidc-token-provider.js \
     ai-credits-pricing.js model-pricing-catalog.js models-dev-catalog.js models.dev.catalog.json \
     model-information.pricing.generated.json model-information.fallback-pricing.generated.json model-information.retired.generated.json model-information.naming.generated.json model-information.eligibility.generated.json model-information.coding-tiers.generated.json \
     provider-pricing-overlays.js runtime-model-catalog.js catalogue-loader.js catalogue-source.js catalogue-cache.js catalogue-pricing.js \
     oidc-refresh-utils.js body-transform.js body-utils.js codex-compat.js wire-api-compat.js rate-limit.js websocket-proxy.js \
     anthropic-chat-compat.js cross-provider-fallback.js \
     websocket-guards.js websocket-tunnel.js websocket-connect.js websocket-upgrade-request.js \
     websocket-handshake.js websocket-frame-header.js \
     deprecated-header-tracker.js billing-headers.js upstream-response.js \
     upstream-response-auth.js upstream-response-buffering.js upstream-response-transforms.js \
     upstream-error-classification.js upstream-error-logging.js \
     upstream-log.js upstream-retry.js upstream-token.js copilot-auth-diagnostics.js credential-protection.js credential-websocket.js \
     anthropic-cache.js otel.js otel-exporters.js otel-serialization.js otel-workload-identity.js \
     token-budget-log.js enclave-model-budget.js blocked-request-diagnostics.js caller-header.js \
     provider-env-constants.js provider-env-constants.json provider-names.js \
     model-api-mapping.js model-api-mapping.json provider-error-fields.js \
     adaptive-select.js routing-candidates.js routing-catalogue.js routing-classifier.js routing-config.js \
     routing-choices.js routing-config-normalizers.js routing-constants.js \
     routing-contract.js routing-controller.js routing-controller-pipeline.js routing-errors.js routing-fallback-order.js routing-observation.js \
     routing-pipeline-stages.js routing-pipeline-receipts.js \
     routing-observation-telemetry.js routing-observation-sse.js routing-observation-response.js \
     routing-stages.js routing-classify.js routing-decision-classifier.js routing-observation-records.js \
     routing-classifier-attempts.js routing-fallback-policy.js routing-selection-receipts.js \
     routing-planner.js routing-provider-executor.js routing-router-client.js routing-runtime.js routing-persistence.js \
     routing-runtime-factories.js routing-runtime-io.js routing-model-list.js \
     routing-session-failure.js routing-session-reflect.js routing-session-subagents.js \
     routing-subagents.js routing-subagent-workers.js routing-subagent-budget.js \
     model-admission.js tier-model-selector.js tier-selector-discovery.js tier-selector-router.js \
     tier-selector-validation.js tier-selector-ranking.js tier-selector-proxy-auto.js ./
COPY management/ ./management/
COPY guards/ ./guards/
COPY providers/ ./providers/
COPY transforms/ ./transforms/
COPY catalogue-contract/ ./catalogue-contract/
COPY protocol-compatibility/ ./protocol-compatibility/
COPY wire-api/ ./wire-api/
COPY upstream-retry/ ./upstream-retry/

# Create non-root user
RUN addgroup -S apiproxy && adduser -S apiproxy -G apiproxy

# Switch to non-root user
USER apiproxy

# AWF version baked into the image at release build time.
# The release workflow passes --build-arg AWF_VERSION=<tag> so that
# token-usage.jsonl records carry the exact api-proxy image version.
# Falls back to "0.0.0-dev" for local/un-versioned builds.
ARG AWF_VERSION=0.0.0-dev
ENV AWF_VERSION=${AWF_VERSION}

# Expose ports
# 10000 - OpenAI API proxy (also serves as health check endpoint)
# 10001 - Anthropic API proxy
# 10002 - GitHub Copilot API proxy
# 10003 - Google Gemini API proxy
# 10004 - Google Vertex AI API proxy
EXPOSE 10000 10001 10002 10003 10004 10005

# Use exec form so node is PID 1 and receives SIGTERM directly
CMD ["node", "--require=/opt/awf/trust/node-trust.cjs", "server.js"]
