---
title: API Proxy Sidecar
description: Secure LLM API credential management using an isolated proxy sidecar container.
---

The AWF firewall includes a Node.js-based API proxy sidecar that securely holds LLM API credentials, automatically injects authentication headers, and routes outbound HTTP/HTTPS through Squid. The sidecar is a trusted component and is explicitly exempt from Squid's domain allowlist.

:::note
For a deep dive into how AWF handles authentication tokens and credential isolation, see the [Authentication Architecture](./authentication-architecture.md) guide.
:::

## Overview

The API proxy sidecar is **always enabled**. It:
- **Isolates credentials**: API keys are never exposed to the agent container
- **Auto-authentication**: Automatically injects Bearer tokens and API keys
- **Multi-provider support**: Supports OpenAI, Anthropic, Copilot, Gemini, and Google Vertex AI
- **Transparent proxying**: Agent code uses standard SDK environment variables
- **Squid routing**: Outbound HTTP/HTTPS routes through Squid, with the trusted sidecar exempt from domain ACLs

### OTLP workload identity federation

For Google Cloud OTLP collectors, gh-aw can supply
`GH_AW_OTLP_WORKLOAD_IDENTITY` as a JSON object with `provider: gcp` (or
`google`), the Workload Identity Provider resource in `audience`, and an
optional `service-account`. The required `endpoint` field binds the exchanged
credential to one exact HTTPS collector endpoint. In fan-out mode, other
collectors retain their endpoint-specific headers and never receive the Google
access token. AWF forwards the GitHub Actions OIDC runtime credentials only to
the api-proxy sidecar. The sidecar exchanges the JWT via `sts.googleapis.com`,
optionally impersonates the service account, and injects the short-lived bearer
token into OTLP export requests for that endpoint. The sidecar is trusted and
already exempt from the agent egress allowlist, so its STS calls are not blocked.

This authenticates only spans exported by the api-proxy sidecar. It does not
configure cloud-token exchange for separate gh-aw jobs such as activation,
conclusion, or safe outputs; gh-aw must implement that per-job exchange.

:::note[Implementation vs. provider documentation]
The `--enable-api-proxy` CLI flag is deprecated and ignored — it is kept only so existing command lines and workflows continue to work. `--no-enable-api-proxy` is rejected as a runtime error; the API proxy cannot be disabled. Do not add the deprecated flag to new commands.
:::

## Directed translator compatibility contracts

The dependency-free [protocol contract module](../containers/api-proxy/protocol-compatibility/index.js)
and its [TypeScript declarations](../containers/api-proxy/protocol-compatibility/index.d.ts)
describe **translator features, not native model capabilities or candidate availability**.
They are shipped in the API proxy's `/app/protocol-compatibility/` directory.
Endpoint advertisement, accounting families, model names and opposite-direction success
are not evidence of compatibility.

### Directions and revision

`CONTRACTS` enumerates these directions only:

| Source | Target | Direction | Actual boundary |
|---|---|---|---|
| Chat Completions | Responses | request | `translateChatRequest` |
| Responses | Chat Completions | request | `translateResponsesRequest` |
| Chat Completions | Anthropic Messages | request | `chatRequestToAnthropic` |
| Chat Completions | Responses | return_response | Wire JSON/SSE adapters |
| Responses | Chat Completions | return_response | Wire JSON/SSE adapters |
| Anthropic Messages | Chat Completions | return_response | Messages JSON/usage/SSE adapters |

**Messages request → Chat request is not implemented.** A return adapter cannot
establish that reverse request direction. Composed paths are not additional contracts.
Same-protocol passthrough is also not a translation-support verdict: the existing
wire boundaries return `null` when no adaptation applies, leaving the original
body/stream to the caller.

Contract revision: `awf-directed-protocol-v1`. Each contract pins its implementation
bytes using SHA-256:

- `wire-api-compat.js`: `db7121abee27b8e453b1b7c4833fcb95c36523670d1829e7a9fb5805790bbff9`
- `anthropic-chat-compat.js`: `47e879c966fca727e6a483649366a60f77e354adbeeede11b3c0c8b6853c0f2b`

The wire facade preserves the public API and `_testing` exports. Its implementation
is split into `wire-api/shared.js`, `wire-api/request-translation.js`,
`wire-api/response-translation.js`, and `wire-api/sse-transforms.js`; their SHA-256
pins are recorded in the wire contract's immutable `implementation.dependencies`.

The revision test fails when either translator or a pinned dependency changes. Re-characterize affected
fixtures and conditions, update the implementation pin, and revise the contract
revision when its meaning changes; do not merely update hashes to silence drift.

### Bounded feature matrix

S = supported representation; C = conditional, including stated semantic
normalizations/defaults; R = existing rejection for active feature shapes;
U = unknown/uncharacterized, **not success**. These are not whole-protocol or
lossless-path ratings. The executable module supplies each row's conditions,
normalizations, sanitized reason and rejection code where applicable.

| Feature identifier | Chat→Responses request | Responses→Chat request | Chat→Messages request | Wire return paths | Messages→Chat return |
|---|---|---|---|---|---|
| `message_text` | S | S | C | S | S |
| `message_roles` | C | C | C | U | U |
| `function_tools` | C | C | C | C | C |
| `hosted_tools` | R | R | R | U | U |
| `tool_choice` | C | C | C | U | U |
| `parallel_tool_calls` | S | S | C | U | U |
| `structured_output` | C | C | R | U | U |
| `image_input` | C | C | C | U | U |
| `audio` | R | R | R | U | U |
| `other_modalities` | R | R | R | U | U |
| `streaming` | S | S | C | C | C |
| `usage` | U | U | U | C | C |
| `stateful_fields` | R | R | R | U | U |
| `reasoning_fields` | C | C | R | U | U |
| `reasoning_content` | R | R | R | U | U |
| `cache_controls` | U | U | U | U | U |
| `token_limits` | C | C | C | U | U |
| `transport_fields` | C | C | C | U | U |
| `finish_reasons` | U | U | U | C | C |
| `refusal` | U | U | U | C | U |
| `unknown_fields` | R | R | R | U | U |

Important conditions and defaults:

- Function calls/results retain semantic call identifiers. Known schemas and
  strict flags are forwarded; this does not prove native strict-schema enforcement.
  Messages parses object-valued argument JSON and defaults missing arguments/schema.
- Chat system/developer messages collapse into joined wire instructions or a
  Messages system string. Messages also merges consecutive roles and omits empty
  turns. These change priority/turn structure; they are **not lossless**.
- Wire limits change field names without range validation or default insertion.
  `max_completion_tokens` takes precedence over `max_tokens`. Messages inserts
  `8192` for absent, nonpositive or noninteger limits; this is semantic defaulting.
- Wire `stream_options.include_usage` is transport intent retained separately by
  the outer adapter. Responses streaming inserts upstream `include_usage=true`.
  Messages drops `stream_options`; its return SSE adapter must separately receive
  `includeUsage`. Unknown nested stream options are not declared supported.
  Responses→Chat SSE usage also requires `includeUsage=true`; Chat→Responses SSE
  needs a terminal usage-only chunk before `DONE`.
- `n=1`, explicit text output for Messages, and disabled logprobs for Messages
  are no-ops. Responses `store=false` and null/false stateful sentinels are omitted;
  `store=true` and active stateful fields are rejected. Empty arrays/objects are
  not the same as null/false for wire rejection.
  Messages rejects non-null unknown top-level fields but skips null/undefined
  values; this skip is not evidence of unknown-feature support.
- Messages maps required tool choice to `any`; required/named choices need tools.
  Parallel `false` adds `disable_parallel_tool_use` except with `none`;
  `true` leaves the upstream default, not guaranteed enablement.
- Only URL/detail wire images and detail-free HTTPS/base64 Messages images are
  characterized. Audio/video and other content types are rejected on requests.
- Wire effort values move opaquely between fields. No effort validity, defaults
  or model-specific reasoning support is inferred. Messages rejects active reasoning
  fields. Reasoning token usage adaptation does not establish reasoning-content support.
- Known finish reasons map to completion/incomplete outcomes. Return Chat function
  calls take precedence over incomplete status. Messages cache reads/writes join
  prompt tokens, but cached-token detail reports reads only.

### Known gaps and consumer handoff

[Executable discrepancy fixtures](../containers/api-proxy/fixtures/protocol-compatibility/gaps.js)
preserve pre-existing behavior without calling it lossless:

- Messages silently clamps out-of-range temperature, filters non-string stop
  entries, appends assistant refusal as ordinary text, and discards image detail,
  cache controls and unknown nested fields.
- Wire nested validation is uneven: unknown outer Chat tool fields can disappear;
  Responses output-text annotations and schema-format descriptions disappear.
  Invalid content objects/limit values can also pass without a schema validation.
- JSON return paths ignore unknown output/reasoning fields; Chat uses only the
  first choice. Messages ignores thinking/signatures and defaults unknown stop
  reasons to `stop`. Responses→Chat JSON keeps only the last of multiple refusal
  parts; only a single JSON refusal part is characterized as retained.
  Annotation and richer refusal semantics are not established.
- Wire JSON return adapters replace empty function arguments with `{}`.
  Responses→Chat SSE drops nonempty arguments on `response.output_item.added`
  and ignores final function-call items; only argument deltas are forwarded.
- Messages SSE emits argument deltas but loses nonempty initial `tool_use.input`.
  Reasoning/signature and unknown events are ignored.
- EOF alone does not synthesize completion. Messages/Responses malformed SSE JSON
  is ignored; Chat malformed SSE is returned verbatim. A comment-only Chat frame
  currently triggers completion. SSE comments and unknown future frames are not
  declared compatible. Responses `response.incomplete` is currently ignored;
  only `response.completed` with an incomplete status has a characterized
  incomplete-completion mapping.

Automatic fallback assessment now withholds requests requiring these known
losses or unverified conditions. The translators and their characterization
fixtures remain unchanged; broader translation support remains follow-up work.

`assessFeature({ source, target, direction, feature })` returns frozen feature
evidence, not `compatible: true` or a request-level eligibility decision. It accepts
no request/model catalogue and never dispatches inference, discovers providers,
selects models or consumes budget. Unknown feature identifiers and unimplemented
directions return `unknown` with fixed reasons that do not echo caller data.
The shared [request assessment](../containers/api-proxy/protocol-compatibility/assessment.js)
evaluates captured request fields and combinations for the concrete implemented
request/return plan. Successful translation alone cannot replace these checks.
It is pure and bounded (10 MiB captured JSON, 8,192 inspected values, depth 32).
Limit exhaustion is **unverified**, not permission. It records only fixed
feature/reason codes, candidate identity, and revision pins, never content.
The consumer pins `awf-fallback-assessment-v1`, the contract digest, and the
translator hashes. A mismatch with shipped bytes withholds automatic translation
as `implementation_drift`; revising an implementation requires reviewed contract
and consumer pins rather than silently authorizing stale evidence.

Production HTTP fallback consumes this assessment and the existing exact-model
shared reasoning decisions; `/reflect` projects decisions actually made, not
speculative replay of catalogue labels. Accounting families supply neither
reasoning nor translation evidence.
Compiler/standalone package distribution and additional runtime consumers are
deferred to a coordinated additive handoff; no CLI or reflection endpoint is added.
The provider-free packaging test stages the actual sidecar Docker `COPY` layout,
not a container/VM or live provider call.

With root dev tooling installed (also needed by the existing npm-package smoke),
run the characterization and existing translator suites from `containers/api-proxy`:
`npm test -- --runInBand protocol-compatibility wire-api-compat anthropic-chat-compat`.
The compile-only fixture `fixtures/protocol-compatibility/contract-types.ts`
is checked by the packaging suite and can also be checked with the repository's TypeScript compiler using
`--noEmit --strict --skipLibCheck --target ES2020 --module Node16 --moduleResolution Node16`.

## Architecture

```
┌─────────────────────────────────────────────────┐
│ AWF Network (172.30.0.0/24)                     │
│                                                  │
│  ┌──────────────┐       ┌─────────────────┐   │
│  │   Squid      │◄──────│  Node.js Proxy  │   │
│  │ 172.30.0.10  │       │  172.30.0.30    │   │
│  └──────┬───────┘       └─────────────────┘   │
│         │                        ▲              │
│         │  ┌──────────────────────────────┐    │
│         │  │      Agent Container         │    │
│         │  │      172.30.0.20             │    │
│         │  │  OPENAI_BASE_URL=            │    │
│         │  │   http://172.30.0.30:10000   │────┘
│         │  │  ANTHROPIC_BASE_URL=         │
│         │  │   http://172.30.0.30:10001   │
│         │  └──────────────────────────────┘
│         │
└─────────┼─────────────────────────────────────┘
          │ (Trusted sidecar: domain ACL bypass)
          ↓
  api.openai.com or api.anthropic.com
```

**Traffic flow:**
1. Agent makes a request to `172.30.0.30:10000` (OpenAI) or `172.30.0.30:10001` (Anthropic)
2. API proxy strips any client-supplied auth headers and injects the real credentials
3. API proxy routes the request through Squid via `HTTP_PROXY`/`HTTPS_PROXY`
4. Squid recognizes the trusted sidecar source IP and bypasses domain ACL evaluation
5. Request reaches `api.openai.com` or `api.anthropic.com`

### In-network endpoint contract for launchers

AWF sets these variables in the agent environment whenever the API proxy is
configured, independently of which provider credentials are present:

| Variable | Default Docker-agent URL |
|---|---|
| `AWF_API_PROXY_OPENAI_URL` | `http://172.30.0.30:10000` |
| `AWF_API_PROXY_ANTHROPIC_URL` | `http://172.30.0.30:10001` |
| `AWF_API_PROXY_COPILOT_URL` | `http://172.30.0.30:10002` |
| `AWF_API_PROXY_GEMINI_URL` | `http://172.30.0.30:10003` |
| `AWF_API_PROXY_VERTEX_URL` | `http://172.30.0.30:10004` |

These are local listener origins, not upstream API targets; they contain no
credentials and do not indicate that a provider is authenticated. The URLs use
the runtime-selected proxy address (also available as `AWF_API_PROXY_IP`), so
launchers must read them inside the sandbox rather than hardcode the default
subnet. Append any provider-required API path separately.

For Compose-managed agents, host-service access is independent of inference
routing. `--enable-host-access` and `--allow-host-service-ports 5432` may make
PostgreSQL reachable through `host.docker.internal`, but do not move or publish
the API proxy on the host. In particular, port `10002` is not published on the
host in this topology. MicroVM backends select their own reachable proxy address
and may publish infrastructure ports; launchers should still use these variables.

For Claude using Copilot inference, the compiler-generated launcher must select
the Copilot listener, regardless of host access, before running its preflight
health check or starting Claude:

```bash
# Run inside the AWF agent sandbox, not in a host-runner setup step.
export ANTHROPIC_BASE_URL="${AWF_API_PROXY_COPILOT_URL:?AWF Copilot proxy URL is required}"
curl --fail --silent --show-error "${ANTHROPIC_BASE_URL}/health"
```

The inherited host/runner `ANTHROPIC_BASE_URL` must not be forwarded into the
AWF agent environment: AWF checks it before the launcher runs, so a stale
host-gateway URL can fail startup when only Copilot credentials are available.
The compiler must omit it from explicit `--env` and `--env-file` inputs. If
using `--env-all`, exclude it with `--exclude-env ANTHROPIC_BASE_URL`. Set the
Copilot URL only in the in-sandbox launcher above.

The workflow compiler must consume this contract; enabling host access alone
must never select `http://host.docker.internal:10002` as the inference gateway.

## Usage

### Copilot Decisions (evals)

The Copilot listener (port `10002`) forwards `POST /v1/decisions` with
sidecar-owned credentials and preserves upstream plain-text errors. It does
not turn a PAT into an endpoint-supported credential. See the
[Decisions authentication limits](./auth-matrix.md#v1decisions-evals) for the
fine-grained PAT rejection, OAuth/App-token caveats, and `pat_unsupported` log
reason.

On GitHub Copilot, `gpt-6-luna-decisions` uses `/v1/decisions`, and
`microsoft-decision-1-1` uses `/v1/systemone`. These models are not automatic
agent candidates. AWF checks the final model and endpoint before dispatch,
including on retry. An incompatible pair returns HTTP 400 with
`unsupported_endpoint_for_model`. The two request formats are not translated.
For Responses WebSockets, AWF checks the model if the upgrade request
identifies it. This check does not validate models supplied in later frames.
Successful calls to either native Copilot decision endpoint count toward
`AWF_MAX_RUNS`. Existing custom backends and Foundry deployments keep their
own contracts.

### Restrict BYOK models

Set `apiProxy.allowedModels` in the AWF config file to an operator-approved
list of model IDs (or glob patterns). The proxy rejects a request for any other
model with HTTP 403, including a fallback model selected by an agent harness.
For example, `{"apiProxy":{"allowedModels":["gpt-5.6-sol"]}}` rejects a
request for `gpt-5.4`. An omitted allowlist does not restrict models; an
empty list or invalid `AWF_ALLOWED_MODELS` value prevents the proxy from
starting rather than silently disabling the policy.

When an allowlist or denylist is configured, or the default Copilot retired-model
policy applies, JSON inference requests with an
unidentifiable model (including malformed JSON, a missing model, or a non-string
or empty model) return HTTP 403 with `model_policy_violation` and reason
`model_unverifiable`. Native Gemini, Vertex, and Bedrock model routes use the
model in the upstream URL, regardless of listener. Requests whose URL cannot
be classified are also rejected while a model policy applies.
Non-inference endpoints, including multipart file uploads, are otherwise unaffected.
Unresolved Copilot `auto` selectors (including provider-qualified and parameterized
forms) return HTTP 403 with reason `dynamic_model_unverifiable` under the default
policy. Selectors resolved locally to a concrete model are checked normally;
existing explicit allowlist opt-ins remain supported.

For gh-aw workflows, `models.allowed` and `models.blocked` set this request
policy. On AWF v0.28.33 or later,
`engine.model-routing.allowed-models` is only a router-candidate list: it
narrows router choices without restricting agent requests. Older AWF releases
require this field and also use it as the admitted-model allowlist. When the
field is omitted on a supported release, the router uses the policy-filtered
catalogue; gh-aw additionally limits Claude and Codex candidates to their
engine model families. Routed Claude and Codex workflows must set
`engine.model-provider: github` to use GitHub Copilot routing. See the
[gh-aw model-routing reference](https://github.github.com/gh-aw/reference/model-routing/)
for the workflow configuration.

### Basic usage

```bash
# Set API keys in environment
export OPENAI_API_KEY="sk-..."
export ANTHROPIC_API_KEY="sk-ant-..."

# The API proxy sidecar is always active; no flag is needed to enable it
sudo awf \
  --allow-domains api.openai.com,api.anthropic.com \
  -- your-command
```

### Codex (OpenAI) example

```bash
export OPENAI_API_KEY="sk-..."

sudo awf \
  --allow-domains api.openai.com \
  -- npx @openai/codex --model gpt-5.3-codex -p "write a hello world function"
```

The agent container automatically uses `http://172.30.0.30:10000` as the OpenAI base URL.

When Codex runs through the AWF API proxy, use an explicit model such as
`gpt-5.3-codex`. Codex's `auto` model alias depends on ChatGPT-authenticated
remote model/plugin metadata resolution; API-key based proxy routing cannot use
that catalog even when `chatgpt.com` is allowed, so `auto` can fail with
`The requested model is not supported`.

This OpenAI-native `auto` limitation is separate from Copilot API-level `auto`
selectors. For Pi's Chat Completions requests to GitHub Copilot, the sidecar
omits the unsupported `model: "auto"` field, leaving selection to the upstream.
For GitHub Copilot Responses requests, including bare `auto`, `copilot/auto`,
and parameterized `auto?effort=...`, the sidecar uses AWF's shared coding-tier
fallback selector (the same core backing `apiProxy.routing` fallback and
`POST /select-model`) over models in the live Copilot inventory that advertise
Responses support, including non-Codex-named Responses models such as
`gpt-6.2-sol`. Explicit custom `apiProxy.models.auto` overrides take precedence
normally. It keeps the Copilot provider and credentials; if the inventory has
no eligible model, the sidecar returns an explicit error. Custom Copilot/BYOK
targets are not rewritten. Neither behavior provides
[Copilot CLI native Auto routing](#copilot-cli-native-auto-routing-not-supported).

Since [PR #9005](https://github.com/github/gh-aw-firewall/pull/9005), the
redundant `<provider>/` prefix strip applied above is unconditional for every
provider route, not Copilot-only: a LiteLLM-style `openai/gpt-6-sol` sent to
the OpenAI route (port `10000`) is normalized to `gpt-6-sol` before the
request reaches OpenAI, so harnesses like Pi that send provider-prefixed model
IDs no longer receive an opaque upstream `400` for an unrecognized model name.

### OpenAI Decisions API

The OpenAI listener forwards `POST /v1/decisions` (or `/decisions` with the
configured upstream base path) using the same trusted sidecar as Chat
Completions and Responses. No protocol adapter or separate service is needed.
OpenAI currently supports `gpt-6-luna` for Decisions; availability on compatible
providers, including Azure OpenAI deployments, is determined by that upstream.
AWF does not hardcode a Decisions model allowlist.

Run this example **inside the AWF sandbox** with a standard OpenAI SDK release
that includes `client.decisions.create()`:

```python
import os
from openai import OpenAI

client = OpenAI(
    base_url=os.environ["AWF_API_PROXY_OPENAI_URL"].rstrip("/") + "/v1",
    api_key="awf-placeholder",  # Not a real credential.
)
decision = client.decisions.create(
    model="gpt-6-luna",
    input="The answer is 42.",
    questions=[
        {"type": "predicate", "instructions": "Does the answer contain a number?"},
        {
            "type": "choice",
            "instructions": "Classify the answer.",
            "choices": [{"value": "numeric"}, {"value": "other"}],
        },
        {
            "type": "score",
            "instructions": "Rate how concise the answer is.",
            "levels": [{"label": "verbose"}, {"label": "concise"}],
        },
    ],
)
print(decision.answers)
```

Supply the real `OPENAI_API_KEY` through the existing host-side secure
configuration, never in the agent script. The proxy replaces client
authentication with its configured static key or OIDC token. Existing
`OPENAI_API_TARGET`, `OPENAI_API_BASE_PATH`, and `AWF_OPENAI_AUTH_HEADER`
settings apply, including `api-key` authentication for compatible Azure targets.
For a custom upstream base path such as `/openai/v1`, use the listener origin
without `/v1` as the SDK base URL; AWF prepends the configured path.
Model allowlists, denylists, provider-qualified restrictions, and aliases apply
before forwarding; a resolved model must also be supported by the upstream.
Decisions requests are not translated into Chat Completions or Responses for
cross-provider fallback.

Requests may contain 1–400 predicate, choice, or score questions. AWF preserves
their order and native answers (including refusals), structured JSON, images,
conversation and tool history, `prompt_cache_key`, `prompt_cache_options`, and
explicit cache breakpoints. Upstream validation, errors, and status codes are
preserved. The shared 10 MB request limit and rate limits still apply.

Usage feeds the existing audit, token metrics, AI-credit budget, and cache-miss
controls. `input_tokens_details.cached_tokens` and `cache_write_tokens` are
accounted for separately without double-counting total input. Successful
Decisions requests count once against the shared invocation limit, even for a
400-question batch. Budget and timeout steering messages are not inserted into
evaluation evidence; hard budget enforcement remains active.

The proxy's automated tests use a local mock upstream. The additional native
JavaScript SDK conformance test runs when an OpenAI SDK with Decisions support
is installed and Node.js 22+ is available; it is otherwise skipped. For example,
install the SDK outside the repository with
`npm install --prefix /tmp/awf-decisions-sdk openai` and run the proxy tests with
`NODE_PATH=/tmp/awf-decisions-sdk/node_modules npm test -- --runInBand server.decisions.test.js`.
For an optional live check, run the example through AWF with your
existing secure provider configuration and a Decisions-enabled account; it
incurs API usage. The opt-in automated check can also be run inside that sandbox
from `containers/api-proxy` with
`AWF_TEST_LIVE_DECISIONS=1 NODE_PATH=/tmp/awf-decisions-sdk/node_modules npm test -- --runInBand server.decisions.test.js`.
Proxy dependencies and supported runtime versions are unchanged. See the
[OpenAI Decisions API reference](https://developers.openai.com/api/reference/python/resources/decisions/methods/create)
for the provider contract.

### Claude Code example

```bash
export ANTHROPIC_API_KEY="sk-ant-..."

sudo awf \
  --allow-domains api.anthropic.com \
  -- claude-code "write a hello world function"
```

The agent container automatically uses `http://172.30.0.30:10001` as the Anthropic base URL.

### Both providers

```bash
export OPENAI_API_KEY="sk-..."
export ANTHROPIC_API_KEY="sk-ant-..."

sudo awf \
  --allow-domains api.openai.com,api.anthropic.com \
  -- your-multi-llm-tool
```

## Environment variables

AWF manages environment variables differently across the three containers (squid, api-proxy, agent) to ensure secure credential isolation.

### Squid container

The Squid proxy container runs with minimal environment variables:

| Variable | Value | Description |
|----------|-------|-------------|
| `HTTP_PROXY` | Not set | Squid is the proxy, not a client |
| `HTTPS_PROXY` | Not set | Squid is the proxy, not a client |

### API proxy container

The API proxy sidecar receives **real credentials** and routing configuration:

| Variable | Value | When set | Description |
|----------|-------|----------|-------------|
| `OPENAI_API_KEY` | Real API key | env set on host | OpenAI API key (injected into requests) |
| `ANTHROPIC_API_KEY` | Real API key | env set on host | Anthropic API key (injected into requests) |
| `COPILOT_GITHUB_TOKEN` | Real token | env set on host | GitHub Copilot token — sidecar uses it to talk to `api.githubcopilot.com` (CAPI BYOK / offline mode). Triggers Copilot sidecar routing. |
| `COPILOT_PROVIDER_API_KEY` | Real API key | env set on host | BYOK provider API key (e.g. Azure / OpenRouter) injected into upstream requests. **Independently** triggers Copilot sidecar routing (no `COPILOT_GITHUB_TOKEN` required); typically combined with `COPILOT_PROVIDER_BASE_URL` to point at an arbitrary upstream. |
| `COPILOT_PROVIDER_BASE_URL` | Real upstream URL | env set on host | User-supplied upstream URL for direct-BYOK mode; sidecar forwards Copilot CLI requests there instead of `api.githubcopilot.com`. |
| `GEMINI_API_KEY` | Real API key | env set on host | Google Gemini API key (injected into requests) |
| `GOOGLE_API_KEY` | Real API key | env set on host | Google Vertex AI API key (injected into `x-goog-api-key` header) |
| `GITHUB_RUN_ID` | Forwarded GitHub Actions value | `GITHUB_RUN_ID` set on host (GitHub Actions runs) | Combined with `GITHUB_RUN_ATTEMPT` to derive a stable per-run `X-Interaction-Id` for Copilot API requests (CAPI prompt-cache key); see [Prompt-cache and attribution headers](./auth-matrix.md#prompt-cache-and-attribution-headers-githubcopilotcom-only) in the auth matrix. |
| `GITHUB_RUN_ATTEMPT` | Forwarded GitHub Actions value | `GITHUB_RUN_ATTEMPT` set on host (GitHub Actions runs) | Paired with `GITHUB_RUN_ID` for the `X-Interaction-Id` derivation above; defaults to `1` if unset. |
| `NODE_EXTRA_CA_CERTS` | `/usr/local/share/ca-certificates/awf-upstream-ca.crt` | `apiProxy.caCert` / `--api-proxy-ca-cert` set | Extends Node's trusted roots for private or corporate upstream gateways. |
| `AWF_CLAUDE_HOSTED_WEB_POLICY` | Normalized policy JSON | Always | AWF-owned domain policy for Anthropic-hosted `web_search_*`/`web_fetch_*` tools. Generated only from validated AWF config — never accepted from the agent. When absent, the adapter defaults to disabled. See [Claude hosted web search and fetch policy](#claude-hosted-web-search-and-fetch-policy). |
| `AWF_CODEX_HOSTED_WEB_POLICY` | Normalized policy JSON | Always | AWF-owned domain policy for OpenAI Responses `web_search` tools and Codex `/v1/alpha/search`. Generated only from validated AWF config — never accepted from the agent. When absent, the adapter defaults to disabled. See [Codex hosted web policy](#codex-hosted-web-policy). |
| `AWF_OPENAI_CYBER_ACCESS_PROGRAM` | `daybreak_blue` | Optional | Set on the AWF host to add `access_programs.cyber` to `POST /v1/responses` on port 10000. Off by default. Client-supplied fields take precedence. Requires [OpenAI Daybreak access](https://help.openai.com/en/articles/20001531-using-daybreak-in-the-openai-api). With Codex, omit `-c daybreak=true` so the CLI does not require local credentials. |
| `AWF_GEMINI_HOSTED_WEB_POLICY` | Normalized policy JSON | Always | AWF-owned hosted-retrieval policy enforced on Gemini and Vertex routes. Generated only from validated AWF config — never accepted from the agent. When absent, the adapter defaults to disabled. See [Gemini hosted web policy](#gemini-hosted-web-policy). |
| `HTTP_PROXY` | `http://172.30.0.10:3128` | Always | Routes through Squid; sidecar traffic is exempt from domain ACLs |
| `HTTPS_PROXY` | `http://172.30.0.10:3128` | Always | Routes through Squid; sidecar traffic is exempt from domain ACLs |

The host normalizer always serializes hosted-web policies, using disabled
policies for omitted provider configuration. Direct sidecar launches without
these variables still default to disabled at the adapter.

:::danger[Real credentials in api-proxy]
The api-proxy container holds **real, unredacted credentials**. These are used to authenticate requests to LLM providers. This container is isolated from the agent and has all capabilities dropped for security.
:::

### Agent container

The agent container receives **redacted placeholders** and proxy URLs:

| Variable | Value | When set | Description |
|----------|-------|----------|-------------|
| `OPENAI_BASE_URL` | `http://172.30.0.30:10000` | Static OpenAI key, native OpenAI WIF, or Databricks OIDC with an explicit OpenAI upstream | Redirects OpenAI SDK to proxy |
| `ANTHROPIC_BASE_URL` | `http://172.30.0.30:10001` | Static Anthropic key, Anthropic WIF, Azure GitHub OIDC with an explicit `ANTHROPIC_API_TARGET` gateway, or Databricks OIDC with an explicit Anthropic upstream | Redirects Anthropic SDK to proxy |
| `ANTHROPIC_AUTH_TOKEN` | `sk-ant-placeholder-key-for-credential-isolation` | Static Anthropic key, Anthropic WIF, eligible Azure GitHub OIDC, or eligible Databricks OIDC | Non-secret placeholder accepted by Claude clients (real auth via `ANTHROPIC_BASE_URL`) |
| `CLAUDE_CODE_API_KEY_HELPER` | `/usr/local/bin/get-claude-key.sh` | Static Anthropic key, Anthropic WIF, eligible Azure GitHub OIDC, or eligible Databricks OIDC | Helper script for Claude Code CLI |
| `COPILOT_API_URL` | `http://172.30.0.30:10002` | `COPILOT_GITHUB_TOKEN` or `COPILOT_PROVIDER_API_KEY` provided to host | Redirects Copilot CLI to sidecar |
| `COPILOT_TOKEN` | `ghu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa` | `COPILOT_GITHUB_TOKEN` or `COPILOT_PROVIDER_API_KEY` provided to host | Placeholder token (real auth via API_URL) |
| `COPILOT_GITHUB_TOKEN` | `ghu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa` | `COPILOT_GITHUB_TOKEN` provided to host | Placeholder token protected by one-shot-token (real token in sidecar) |
| `COPILOT_OFFLINE` | `true` | `COPILOT_GITHUB_TOKEN`, `COPILOT_PROVIDER_API_KEY`, or `COPILOT_PROVIDER_BASE_URL` provided to host | Enables offline+BYOK mode (skips GitHub OAuth handshake); disables native `web_fetch` / `web_search`. See the [curl workaround](troubleshooting.md#copilot-web-tools-unavailable-in-api-proxy-mode). |
| `COPILOT_PROVIDER_BASE_URL` | `http://172.30.0.30:10002` | `COPILOT_GITHUB_TOKEN` or `COPILOT_PROVIDER_API_KEY` provided to host | Points Copilot CLI BYOK provider at sidecar (real upstream URL, if any, held in sidecar) |
| `COPILOT_PROVIDER_API_KEY` | `ghu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa` | `COPILOT_GITHUB_TOKEN` or `COPILOT_PROVIDER_API_KEY` provided to host | BYOK provider API key placeholder (real key in sidecar) |
| `GOOGLE_GEMINI_BASE_URL` | `http://172.30.0.30:10003` | `GEMINI_API_KEY` or GCP OIDC configured | Redirects Gemini CLI to proxy (primary var read by Gemini CLI) |
| `GEMINI_API_BASE_URL` | `http://172.30.0.30:10003` | `GEMINI_API_KEY` or GCP OIDC configured | Redirects Gemini SDK to proxy (kept for backward compatibility) |
| `GEMINI_API_KEY` | `gemini-api-key-placeholder-for-credential-isolation` | `GEMINI_API_KEY` or GCP OIDC configured | Placeholder so Gemini CLI auth check passes (real key or WIF token in sidecar) |
| `GEMINI_CLI_SYSTEM_SETTINGS_PATH` | `/etc/awf/gemini-cli/settings.json` | Compose-backed Gemini routed through the proxy, unless `GOOGLE_GENAI_USE_VERTEXAI`/`GOOGLE_GENAI_USE_GCA` is `true` | Root-owned, read-only Gemini CLI system settings file that pins `security.auth.selectedType` to `gemini-api-key` |
| `GOOGLE_VERTEX_BASE_URL` | `http://172.30.0.30:10004` | `GOOGLE_API_KEY` or GCP OIDC configured | Redirects Vertex AI requests to proxy |
| `GOOGLE_API_KEY` | `google-api-key-placeholder-for-credential-isolation` | `GOOGLE_API_KEY` or GCP OIDC configured | Placeholder so Vertex mode auth checks pass (real key or WIF token in sidecar) |
| `OPENAI_API_KEY` | `sk-placeholder-for-api-proxy` | Static OpenAI key, native OpenAI WIF, or eligible Databricks OIDC | Non-secret placeholder required by newer Codex clients; the real host value is excluded and held in the sidecar |
| `CODEX_API_KEY` | `sk-placeholder-for-api-proxy` | Static OpenAI key, native OpenAI WIF, or eligible Databricks OIDC | Non-secret placeholder for Codex routing; the sidecar replaces its auth header |
| `ANTHROPIC_API_KEY` | Not set | Always | Excluded from agent (held in api-proxy) |
| `HTTP_PROXY` | `http://172.30.0.10:3128` | Always | Routes through Squid proxy |
| `HTTPS_PROXY` | `http://172.30.0.10:3128` | Always | Routes through Squid proxy |
| `NO_PROXY` | `localhost,127.0.0.1,172.30.0.30` | Always | Bypass proxy for localhost and api-proxy |
| `AWF_API_PROXY_IP` | `172.30.0.30` | Always | Used by iptables setup script |
| `AWF_ONE_SHOT_TOKENS` | `COPILOT_GITHUB_TOKEN,GITHUB_TOKEN,...` | Always | Tokens protected by one-shot-token library |

:::note[Gemini setup is conditional]
`GOOGLE_GEMINI_BASE_URL`, `GEMINI_API_BASE_URL`, the `GEMINI_API_KEY` placeholder, the `GOOGLE_VERTEX_BASE_URL`/`GOOGLE_API_KEY` placeholders, the `~/.gemini` home directory mount, and the `AWF_GEMINI_ENABLED` signal are only configured when `GEMINI_API_KEY`, `GOOGLE_API_KEY`, or GCP OIDC (`AWF_AUTH_TYPE=github-oidc`, `AWF_AUTH_PROVIDER=gcp`, `AWF_AUTH_GCP_WORKLOAD_IDENTITY_PROVIDER`) is provided to the host AWF process. This avoids spurious log entries and unnecessary directory setup in non-Gemini runs (e.g. Copilot-only workflows).

`GOOGLE_GEMINI_BASE_URL` is the primary variable read by the Gemini CLI (`google-gemini/gemini-cli`). `GEMINI_API_BASE_URL` is kept for backward compatibility with older SDK versions.

Gemini CLI 0.44.0+ would otherwise reject `GOOGLE_GEMINI_BASE_URL` as unsupported "gateway" auth, so AWF also injects `GEMINI_CLI_SYSTEM_SETTINGS_PATH` pointing at an AWF-owned settings file that pins the API-key auth type — see [Gemini CLI exits 41](#gemini-cli-exits-41-with-invalid-auth-method-selected).

**Important**: `GEMINI_API_KEY` must be set as a **runner-level environment variable** (e.g. `env: GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}` in the workflow step), not only as a GitHub Actions secret. The AWF process running on the runner must be able to read it so it can pass the key to the api-proxy sidecar container.
:::

:::tip[Placeholder tokens]
Token variables in the agent are set to placeholder values (for Copilot, `ghu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`) instead of real values. This ensures:
- Agent code cannot exfiltrate credentials
- CLI tools that check for token presence still work
- Real authentication happens via the `*_BASE_URL` or `*_API_URL` environment variables
- The one-shot-token library protects placeholder values from being read more than once
:::

:::note[Implementation vs. provider documentation]
`ANTHROPIC_AUTH_TOKEN` is an official Anthropic SDK environment variable for bearer-token authentication. AWF does not currently consume it as a host-side source credential. AWF accepts `ANTHROPIC_API_KEY` for static auth, or Anthropic WIF configuration for short-lived bearer auth, and overwrites any host `ANTHROPIC_AUTH_TOKEN` with the non-secret agent placeholder shown above.
:::

These environment variables are recognized by:
- OpenAI Python SDK (`openai`)
- OpenAI Node.js SDK (`openai`)
- Anthropic Python SDK (`anthropic`)
- Anthropic TypeScript SDK (`@anthropic-ai/sdk`)
- GitHub Copilot CLI (`@github/copilot`)
- Codex CLI
- Claude Code CLI

:::tip
You don't need to change any agent code. The SDKs automatically read `*_BASE_URL` environment variables and redirect API calls through the proxy.
:::

## Security benefits

### Credential isolation

API keys are held in the sidecar container, not the agent:
- Agent code cannot read API keys from environment variables
- A compromised agent cannot exfiltrate credentials
- Keys are not exposed in the agent container's stdout/stderr logs

#### Upstream credential-echo masking

The sidecar also protects against an upstream that echoes the credential it was just given (for example in a `401`/`502` diagnostic body, a response header, or a transport error). For each request it remembers the credential values it actually injected: provider API keys, bearer tokens, the freshly minted OIDC token, trusted-service secret headers, and the AWS access key, session token and signature of a SigV4-signed request. It masks those values before anything reaches the agent or the sidecar log:

- **Response bodies** are masked in a stream, holding back only a suffix that could complete a credential in the next chunk. For identity-encoded bodies, masking is same-byte-length (a byte that does not occur in any credential), so an existing `Content-Length` remains valid. JSON-escaped forms are masked as well.
- **Response headers** whose name or value contain a credential are dropped or masked, and integrity headers (`ETag`, `Content-MD5`, `Digest`, `Content-Digest`, `Repr-Digest`) are removed from masked responses because they describe the original bytes.
- **Body-bearing compressed responses** (`gzip`, `deflate`, `br`) are decoded, masked and re-encoded. Since the encoded body can change size, `Content-Length` is removed. An unsupported `Content-Encoding`, or a corrupt or truncated compressed body, fails closed: the client receives `502` `Upstream response could not be safely inspected` (or the connection is aborted) instead of unmasked bytes.
- **Errors and logs** (`request_error`, WebSocket upgrade failures) pass through the same redaction, and WebSocket handshakes, message frames and close reasons are masked without buffering ordinary model output.

Encoding validation applies only when a response body is present. `HEAD`, `204`, `205`, `304`, and responses with `Content-Length: 0` are treated as bodyless: their `Content-Encoding` is not decoded or validated and can be retained, including an unsupported value.

Masking is a defense-in-depth layer for credentials the sidecar itself injected; it does not replace keeping keys out of the agent environment. A `502` with `Upstream response could not be safely inspected` is a masking failure, not a provider authentication error.

Implementation: `containers/api-proxy/credential-protection.js`, `containers/api-proxy/credential-websocket.js`, `containers/api-proxy/websocket-handshake.js`, `containers/api-proxy/websocket-frame-header.js`. Tests: `containers/api-proxy/credential-protection.test.js`, `containers/api-proxy/credential-websocket.test.js`, `containers/api-proxy/websocket-frame-header.test.js`, `containers/api-proxy/server.credential-isolation.test.js`.

:::danger[Protect host credentials]
API keys are stored in the sidecar container's environment and in the Docker Compose configuration on disk. Protect the host filesystem and configuration accordingly. Only non-sensitive key prefixes are logged for debugging.
:::

### Network isolation

AWF separates agent egress control from trusted sidecar routing:
- The agent can only reach the API proxy IP (`172.30.0.30`) for API calls
- The sidecar routes all traffic through Squid proxy
- Squid enforces domain ACLs for agent-originated traffic
- Squid explicitly allows all traffic from the trusted api-proxy source IP before domain ACL evaluation
- iptables rules prevent the agent from bypassing the proxy

:::danger[The sidecar is allowlist-exempt]
The api-proxy holds live credentials and has unrestricted outbound HTTP/HTTPS access through Squid. It is part of AWF's trusted computing base. The agent domain allowlist does not contain a compromised sidecar.
:::

:::note[Squid allow rule for api-proxy IP]
Squid includes an explicit `allow_api_proxy_ip` ACL that permits traffic to the api-proxy IP **before** the raw-IP deny rules. This is required because some HTTP clients (such as Node.js `fetch`/`undici` with a `ProxyAgent`) route requests to the api-proxy through `HTTP_PROXY` without honouring `NO_PROXY` for raw IP addresses. Without this rule, those requests would be rejected by Squid's raw-IP deny rules even though `NO_PROXY=172.30.0.30` is set in the agent container.
:::

### Resource limits

The sidecar has strict resource constraints:
- 512 MB memory limit
- 100 process limit
- All capabilities dropped
- `no-new-privileges` security option

## How it works

### 1. Container startup

The API proxy sidecar is always started:
1. AWF starts a Node.js API proxy at `172.30.0.30`
2. API keys are passed to the sidecar via environment variables
3. `HTTP_PROXY`/`HTTPS_PROXY` in the sidecar are configured to route through Squid
4. The agent container waits for the sidecar health check to pass

### 2. Request flow

```
Agent Code
  ↓ (HTTP request to 172.30.0.30:10000)
Node.js API Proxy
  ↓ (strips client auth headers)
  ↓ (injects Authorization: Bearer $OPENAI_API_KEY)
  ↓ (routes via HTTPS_PROXY to Squid)
Squid Proxy
  ↓ (trusted sidecar bypasses domain ACLs)
  ↓ (TLS connection to api.openai.com)
OpenAI API
```

### 3. Header injection

The Node.js proxy automatically:
- **Strips** any client-supplied `Authorization`, `x-api-key`, `api-key`, `x-goog-api-key`, `Proxy-Authorization`, `Forwarded`, `Via`, `x-awf-caller`, and `X-Forwarded-*` headers
- **Injects** the correct authentication headers:
  - **OpenAI**: `Authorization: Bearer $OPENAI_API_KEY`
  - **Anthropic**: `x-api-key: $ANTHROPIC_API_KEY` and `anthropic-version: 2023-06-01` (if not already set by the client)

#### Anthropic deprecated header value handling

The proxy automatically detects and corrects deprecated `anthropic-beta` header values:
- **Automatic retry**: When Anthropic returns a 400 error indicating a deprecated `anthropic-beta` value (e.g., `context-1m-2025-08-07`), the proxy removes the deprecated value and retries the request without affecting other beta values
- **Compressed errors**: The proxy checks gzip, deflate, and Brotli responses for deprecated values when the original encoded body, protected encoded body, and decoded body each fit within 64 KiB. If decoding fails or exceeds the limit, the proxy skips this retry. When credentials were injected, response protection masks credentials and re-encodes compressed bodies; malformed compressed streams fail closed instead of being forwarded.
- **Learning**: After detecting a deprecated value in one request, the proxy proactively strips it from all subsequent requests in the same run
- **Transparent**: This retry and correction happens automatically without requiring any changes to client code

Example: If a request includes `anthropic-beta: context-1m-2025-08-07,other-beta` and Anthropic rejects the first value, the proxy retries with `anthropic-beta: other-beta`, and future requests in the same run will also skip the deprecated value.

:::caution
The proxy enforces a 10 MB request body size limit to prevent denial-of-service via large payloads.
:::

### 4. Pre-flight health check

Before running the user command, the agent container runs a health check script (`api-proxy-health-check.sh`) that verifies:
- Real API keys are **not** present in the agent environment; expected placeholders are allowed
- The API proxy is reachable and responding (connectivity established)

The script currently checks configured Anthropic, OpenAI, and Copilot routes. It does not pre-flight the Gemini or Vertex listeners. If a checked route fails credential-isolation or TCP-connectivity validation, the agent exits without running the user command.

## Configuration reference

### CLI options

```bash
sudo awf [OPTIONS] -- COMMAND
```

`--enable-api-proxy` is accepted but deprecated (no-op) — see the note at the top of this document.

**Provider credential environment variables** (configure at least one to use an LLM provider):
- `OPENAI_API_KEY` — OpenAI API key
- `ANTHROPIC_API_KEY` — Anthropic API key
- `GEMINI_API_KEY` — Google Gemini API key
- `GOOGLE_API_KEY` — Google Vertex AI API key
- `COPILOT_GITHUB_TOKEN` — GitHub Copilot access token. Sidecar routes Copilot CLI to `api.githubcopilot.com` (CAPI BYOK / offline mode).
- `COPILOT_PROVIDER_API_KEY` — BYOK provider API key (Azure Foundry / OpenRouter / custom OpenAI-compatible upstream). **Independently** enables Copilot sidecar routing without `COPILOT_GITHUB_TOKEN`; typically combined with `COPILOT_PROVIDER_BASE_URL` to point at an arbitrary upstream.

:::caution[GitHub Actions: expose keys as runner env vars]
When running AWF in a GitHub Actions workflow, API keys must be available as **runner-level environment variables** — not just as GitHub Actions secrets. AWF reads the key from the environment at startup to pass it to the api-proxy sidecar container. Use `env:` in the workflow step and `sudo --preserve-env` to ensure keys pass through:

```yaml
- name: Run agent
  env:
    GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
  run: sudo --preserve-env=GEMINI_API_KEY awf ...
```

> **Note:** `sudo` strips most environment variables by default. Use `--preserve-env=VAR` (or `sudo -E` to preserve all) to ensure API keys are visible to the AWF process.

If the key is present only in `secrets.*` but not exported into the step's `env:`, AWF will warn that no Gemini key was found and the api-proxy Gemini listener will return `503`.
:::

**Recommended agent domain policy**:
- `api.openai.com` — for OpenAI/Codex
- `api.anthropic.com` — for Anthropic/Claude

These entries document and constrain agent-originated traffic. They do not constrain the trusted api-proxy, whose source IP bypasses Squid's domain ACLs.

**Optional flags for custom upstream endpoints**:

| Flag | Default | Description |
|------|---------|-------------|
| `--openai-api-target <host>` | `api.openai.com` | Custom upstream for OpenAI API requests (e.g. Azure OpenAI or an internal LLM router). Can also be set via `OPENAI_API_TARGET` env var (or `OPENAI_ENDPOINT_OVERRIDE` for runtime secret-backed endpoint injection). |
| `--openai-base-url-env <name>` | none | Name of a runner environment variable (typically a secret) holding the full OpenAI-compatible base URL. AWF validates it on the runner, derives the sidecar target and base path, allows the host through Squid, hides the variable from the agent, and redacts it from logs and audit artifacts. Config path: `apiProxy.targets.openai.baseUrlEnv`. |
| `--anthropic-api-target <host>` | `api.anthropic.com` | Custom upstream for Anthropic API requests (e.g. an internal Claude router). Can also be set via `ANTHROPIC_API_TARGET` env var. |
| `--copilot-api-target <host>` | auto-derived | Custom upstream for GitHub Copilot API requests (useful for GHES). Can also be set via `COPILOT_API_TARGET` env var. |
| `--gemini-api-target <host>` | `generativelanguage.googleapis.com` | Custom upstream for Gemini API requests. Can also be set via `GEMINI_API_TARGET` env var. |
| `--gemini-api-base-path <path>` | empty | Base path prefix for Gemini API requests. Can also be set via `GEMINI_API_BASE_PATH` env var. |
| `--vertex-api-target <host>` | `aiplatform.googleapis.com` | Custom upstream for Vertex API requests. Can also be set via `VERTEX_API_TARGET` env var. |
| `--vertex-api-base-path <path>` | empty | Base path prefix for Vertex API requests. Can also be set via `VERTEX_API_BASE_PATH` env var. |
| `--openai-api-auth-header <name>` | `Authorization` (with `Bearer` prefix) | Custom auth header name for OpenAI requests — sends the raw key/token value with no prefix unless an auth scheme is configured. Can also be set via `AWF_OPENAI_AUTH_HEADER` env var. `traceparent`, `tracestate` and `baggage` are reserved and rejected at startup. |
| `--anthropic-api-auth-header <name>` | `x-api-key` | Custom auth header name for Anthropic requests — sends the raw key/token value with no prefix unless an auth scheme is configured. Can also be set via `AWF_ANTHROPIC_AUTH_HEADER` env var. `traceparent`, `tracestate` and `baggage` are reserved and rejected at startup. |
| `--openai-api-auth-scheme <scheme>` | Unset | Static-key scheme prefix, such as `Bearer`. Uses the custom auth header if set, otherwise `Authorization`. Also `AWF_OPENAI_AUTH_SCHEME` or `apiProxy.targets.openai.authScheme`. |
| `--anthropic-api-auth-scheme <scheme>` | Unset | Static-key scheme prefix, such as `Bearer`. Uses the custom auth header if set, otherwise `Authorization`. Also `AWF_ANTHROPIC_AUTH_SCHEME` or `apiProxy.targets.anthropic.authScheme`. |

`authScheme` accepts a non-empty HTTP authentication scheme token. A static
credential already prefixed with that scheme (case-insensitive) is not prefixed
again. Without this option, existing header behavior is unchanged. It does not
change OIDC headers; Databricks OIDC always uses `Authorization: Bearer`.

> **Important**: When using a custom `--openai-api-target` or `--anthropic-api-target`, you must add the target domain to `--allow-domains` so the firewall permits outbound traffic. AWF will emit a warning if a custom target is set but not in the allowlist.

### Anthropic prompt-cache optimizations

Use `--anthropic-auto-cache` to enable automatic Anthropic prompt-caching in the API proxy. When enabled, the proxy:

- Injects cache breakpoints on tools, system, and messages blocks
- Upgrades the cache TTL to 1 hour via the `anthropic-beta: extended-cache-ttl-2025-04-11` header
- Strips ANSI escape codes from request payloads (which can prevent cache hits)

This typically saves ~90% on Anthropic API input costs for repeated or long-running agentic sessions.

```bash
sudo awf \
  --anthropic-auto-cache \
  --allow-domains api.anthropic.com \
  -- claude --dangerously-skip-permissions
```

Use `--anthropic-cache-tail-ttl` to control the TTL for the rolling-tail cache breakpoint:

| Value | When to use |
|-------|-------------|
| `5m` (default) | Fast interactive sessions where prompts change frequently |
| `1h` | Long agentic tasks with large stable context windows |

```bash
# Long-running agentic task — use 1h TTL for maximum cache reuse
sudo awf \
  --anthropic-auto-cache \
  --anthropic-cache-tail-ttl 1h \
  --allow-domains api.anthropic.com \
  -- claude --dangerously-skip-permissions
```

**Config file equivalent:**

```yaml
apiProxy:
  anthropicAutoCache: true
  anthropicCacheTailTtl: "1h"
```

### Hosted web defaults and transport boundaries

Omitting `apiProxy.hostedWeb.claude`, `.codex`, or `.gemini` disables hosted
web retrieval features covered by those provider hosted-web policy paths. This
default is enforced for those hosted-web controls even without a serialized
policy, regardless of engine or BYOK configuration.
`network.allowDomains` is not a fallback. There is no unrestricted setting:
`enabled: true` requires an explicit allowlist or blocklist.

HTTP requests and SSE responses are supported. Hosted-web-enforced routes reject
opaque WebSocket upgrades because AWF cannot inspect later frames. Compressed
request bodies are rejected with `hosted_web_transport_unsupported`. Embedded
batch requests are inspected; opaque file-backed batch and cache references
that hide hosted tools are rejected.

### Claude hosted web search and fetch policy

Anthropic's hosted server tools (`web_search_YYYYMMDD`, `web_fetch_YYYYMMDD`) run on Anthropic infrastructure, not inside the agent container. Squid only ever sees the request to `api.anthropic.com`; the domain that was actually searched or fetched is never presented to the domain ACL and never appears in Squid access logs, and the retrieved content comes back inside an already-allowed API response.

This means Claude can reach a site the agent itself is not allowed to reach — a semantic egress gap, an indirect prompt-injection vector, and a blind exfiltration channel through model-generated queries and URLs.

Because the sidecar is part of AWF's trusted computing base and already inspects Anthropic Messages bodies, it is the correct place to close the gap. Configure an AWF-owned policy and the sidecar injects and enforces it on every matching hosted tool definition before the request is dispatched upstream:

```yaml
apiProxy:
  hostedWeb:
    claude:
      enabled: true
      allowedDomains:
        - docs.github.com
        - nodejs.org
      maxUses: 5
```

Blocklist mode (`blockedDomains`) and a hard prohibition (`enabled: false`) are also supported. `allowedDomains` and `blockedDomains` are mutually exclusive because Anthropic rejects both filters on one tool definition.

The configured policy is an immutable upper bound. A request may narrow it — intersecting an allowlist, adding to a blocklist, or lowering `max_uses` — but can never broaden, replace, or remove it. Anything that cannot be represented safely (a cross-mode filter, an empty allowlist intersection, a malformed domain, an unrecognized hosted tool version) is rejected with a structured API-proxy error before the request reaches Anthropic; policy errors never include prompts, queries, URLs, or request bodies. Requests that contain no hosted web tool are forwarded unchanged.

This setting is config-only — there is no CLI flag. AWF serializes the validated policy into the sidecar as `AWF_CLAUDE_HOSTED_WEB_POLICY`, which is generated solely from validated configuration and is never accepted from the agent; the sidecar fails startup if it is invalid. **Omitting `apiProxy.hostedWeb.claude` disables Claude-hosted search and fetch.** Existing explicit enabled policies retain their allowlist/blocklist and `maxUses` behavior.

See [§9.8 of the AWF config spec](./awf-config-spec.md#98-claude-hosted-web-search-and-fetch) for the complete precedence and error matrix.

### Codex hosted web policy

Codex can retrieve hosted web content through two OpenAI surfaces: a Responses
`web_search` tool and the standalone `/v1/alpha/search` endpoint. The latter can
also scope individual `commands.search_query[]` entries and can fetch literal
URLs through `open`, `find`, and `screenshot` commands. In every case, OpenAI
performs retrieval outside AWF's network boundary, so Squid sees only the
OpenAI endpoint.

Configure `apiProxy.hostedWeb.codex` to make the trusted sidecar enforce one
AWF-owned upper bound across both routes:

```yaml
apiProxy:
  hostedWeb:
    codex:
      enabled: true
      allowedDomains:
        - docs.github.com
        - nodejs.org
      maxUses: 5
```

Responses tool filters are injected or narrowed after model/body transforms.
Standalone request filters are then applied to every query domain scope, and
literal URL hosts are checked against the effective result. OpenAI can
represent allowed and blocked filters together, so cross-mode request filters
are preserved and combined with the configured restriction rather than
rejected. The most restrictive applicable scope always governs.

`maxUses` is emitted as `max_uses` on Responses tools. The standalone route has
no equivalent cap; when `maxUses` is configured, AWF rejects standalone search
instead of silently ignoring the limit. Disabled policies, empty intersections,
malformed filters/domains/URLs, unsupported access modes, and unknown hosted
search shapes fail closed with structured errors that exclude request content.
Ordinary OpenAI requests without a hosted-web surface remain unchanged.

OpenAI Chat hosted search is rejected because that surface has no supported
domain filters. Use a supported Responses or standalone search route with an
explicit policy instead. Agent session endpoints and requests referencing agent
or session state are also rejected: their stored tools cannot be inspected or
bounded by the sidecar, even when hosted web is enabled.

Copilot BYOK and Foundry OpenAI-compatible requests also fail closed on
`session_id` or `session`: an unknown provider may use these fields to restore
opaque server-side state, even if they are intended as tracking metadata.
Consequently, BYOK `AWF_PROVIDER_SESSION_ID` or extra body fields containing
`session_id` may cause those requests to be rejected. Hosted retrieval on
arbitrary compatible providers is rejected even when enabled, because their
enforcement of OpenAI domain filters cannot be assumed.

This setting is config-only. `AWF_CODEX_HOSTED_WEB_POLICY` is an internal value
generated from validated config, and invalid serialization fails sidecar
startup. **Omitting `apiProxy.hostedWeb.codex` disables Codex-hosted retrieval.**
Existing explicit enabled allowlist/blocklist policies are unchanged.
See [§9.9 of the AWF config spec](./awf-config-spec.md#99-codexopenai-hosted-web-policy).

### Gemini hosted web policy

`apiProxy.hostedWeb.gemini` uses the same configuration shape, domain validation,
and positive-integer `maxUses` validation as Claude. The sidecar enforces
`AWF_GEMINI_HOSTED_WEB_POLICY` on both Gemini and Vertex routes. Omission
disables hosted retrieval, regardless of engine or BYOK configuration.

The configuration contract accepts explicit policies, for example:

```yaml
apiProxy:
  hostedWeb:
    gemini:
      enabled: true
      blockedDomains:
        - untrusted.example
        - ads.example
```

:::caution[Accepted configuration does not enable hosted retrieval]
All Gemini hosted retrieval is currently unsupported. An explicit enabled
allowlist or blocklist is valid configuration, but matching tools are rejected
before upstream dispatch with `gemini_hosted_web_policy_unsupported`.
:::

The Gemini Developer API does not support `excludeDomains`; the
[public JavaScript SDK's Developer API converter](https://github.com/googleapis/js-genai/blob/0d73363e6cc1a88684963395c18cc518e2d3c2ac/src/converters/_models_converters.ts#L3290-L3306)
rejects that field. AWF does not inject it or promise domain-scoped opt-in.
The shared Vertex route uses the same conservative rejection because its
exclusion filter's subdomain semantics are not established.

Rejected hosted retrieval surfaces include:

- `googleSearch` / `google_search`, under either allowlist or blocklist policies
- `urlContext` / `url_context`
- `googleSearchRetrieval` / `google_search_retrieval`
- `enterpriseWebSearch` / `enterprise_web_search`, `retrieval`,
  `googleMaps` / `google_maps`, and `fileSearch` / `file_search`
- Unknown retrieval shapes, which fail closed

Gemini Interactions typed retrieval tools are also unsupported: there is no
proven provider-enforced domain filter. Non-retrieval tool declarations remain
unchanged. Opaque batch and `cachedContent` / `cached_content` references are
rejected rather than bypassing inspection.

Agent-backed Interactions (including Deep Research via top-level `agent`) can
enable hosted retrieval without `tools`. AWF rejects all such requests: disabled
for omitted/disabled policies, unsupported for enabled policies.

See [§9.11 of the AWF config spec](./awf-config-spec.md#911-gemini-hosted-web-policy)
for the configuration and enforcement contract.

### Container configuration

The sidecar container:
- **Image**: `ghcr.io/github/gh-aw-firewall/api-proxy:latest`
- **Base**: `node:26.15.1-alpine3.24` (pinned by digest in `containers/api-proxy/Dockerfile`)
- **Network**: `awf-net` at `172.30.0.30`
- **Ports**: 10000 (OpenAI), 10001 (Anthropic), 10002 (GitHub Copilot), 10003 (Google Gemini), 10004 (Google Vertex AI), 10005 (Azure Foundry, optional: binds only when `FOUNDRY_API_TARGET` and `FOUNDRY_API_KEY` are set)
- **Proxy**: Routes via Squid at `http://172.30.0.10:3128`

## Copilot CLI native Auto routing (not supported)

Copilot CLI's `model: auto` with an explicit `--auto-tier=balance` or
`--auto-tier balance` requests a **native routing profile**, not an AWF model
alias or gh-aw per-run model routing. Native CLI Auto is not currently supported
through AWF's credential-isolating proxy launch.

AWF sets `COPILOT_OFFLINE=true` and `COPILOT_PROVIDER_BASE_URL` to the sidecar,
even when the trusted sidecar authenticates with a GitHub token. This puts the
CLI in generic offline/BYOK mode. The gh-aw harness resolves model aliases and
chooses `COPILOT_PROVIDER_WIRE_API` before launch; that session-wide API cannot
be assumed to follow native Auto's runtime selection across model families.
Preserving the `auto` string alone does not establish native Auto support.

For automatic model choice, use gh-aw `engine.model-routing`, for example
`goal: cost`, `mode: economy`, or choose a concrete model and omit `--auto-tier`.
See the [troubleshooting example](troubleshooting.md#copilot-cli-native-auto-tier-fails-before-inference)
and [gh-aw model-routing reference](https://github.github.com/gh-aw/reference/model-routing/).
Bare `model: auto` without a tier retains its existing alias behavior.

The Copilot entry in `/reflect` exposes `copilot_native_auto` separately from
`automatic_model_selection`:

```json
{
  "supported": false,
  "reason": "native_launch_contract_unavailable",
  "message": "Copilot CLI --auto-tier is not supported by AWF's offline/BYOK launch. Use gh-aw engine.model-routing or a concrete model without --auto-tier. See https://github.com/github/gh-aw/issues/74970."
}
```

This is a launch-compatibility diagnostic, not an inference rejection or a new
launch mode. It remains unsupported for enterprise/custom BYOK targets and
unconfigured providers too; a catalog entry named `auto` does not change it.
Launchers should fail closed for native Auto when this capability is absent
or unsupported. The compiler/harness's pre-spawn diagnostic is tracked in
[github/gh-aw#74970](https://github.com/github/gh-aw/issues/74970).
AWF does not parse tier flags out of arbitrary shell commands.

### Gate for future native support

[github/gh-aw-firewall#11269](https://github.com/github/gh-aw-firewall/issues/11269)
tracks coordination on an explicit, opt-in native-Copilot launch mode, separate
from direct BYOK, aliases, and per-run routing. No native mode or authenticated
end-to-end validation is claimed here. Before advertising support:

- **Credential/endpoint contract (AWF + gh-aw):** establish a supported CLI
  authentication and endpoint override contract with real credentials only in
  trusted proxy components. Preserve direct BYOK and enterprise/custom-provider
  behavior; do not send native control requests to arbitrary BYOK providers.
- **Protocol (AWF):** validate `/models/session`, `/models/session/intent`,
  `/auto`, concrete-model inference endpoints, and streaming/transport behavior.
  Existing control-request forwarding and API-version compatibility are building
  blocks, not a native CLI integration test. Audit model rewrites so native
  selection is not silently replaced by AWF's Responses/Codex `auto` rewrite.
- **Launch/observation (gh-aw):** validate both tier flag forms before CLI spawn
  and inference retries, skipping prompt values and everything after `--`.
  Diagnose empty/conflicting profiles and fixed-model, SDK, or AWF-routing
  conflicts. Preserve selector/tier only in the gated native mode; record the
  configured selector, profile, concrete effective model, and subsequent changes.
- **Policy/spend (AWF):** enforce concrete-model policy and multiplier caps before
  inference wherever selection is exposed. Reject unverifiable combinations:
  permitting an `auto` selector is not proof that its selected model meets a
  denylist or multiplier cap. Maintain usage/credit accounting across selections,
  using concrete pricing where available and explicit conservative fallback
  otherwise. Never disable guards, the proxy, or the firewall or expose credentials.
- **Evidence (AWF + gh-aw):** add offline regressions for tier parsing, unchanged
  bare-auto/fixed-model/BYOK behavior, conflicts, credential isolation, control
  forwarding, endpoint compatibility, policy rejection, and dynamic accounting.
  Then complete a bounded authenticated CLI-through-AWF test with concrete-model
  observation and spend controls before changing `supported` to `true`.

## Provider-scoped automatic model selection

On JSON inference requests, combine `model: "auto"` with the AWF-only
`model_provider` field to choose a model family without changing the configured
backend, endpoint, or credentials. For example, send this body to the **Copilot**
proxy on port **10002**, at `POST /v1/messages`, to request a Claude-compatible
model using the configured Copilot credentials:

```json
{
  "model": "auto?effort=high",
  "model_provider": "anthropic",
  "max_tokens": 1024,
  "messages": [{"role": "user", "content": "Hello"}]
}
```

- `model_provider` accepts `anthropic` (Claude), `openai` (GPT/o-series), or
  `google` (Gemini). These are **model families**, not backend routing directives.
  `copilot` is not a model-family constraint.
- Supported request surfaces are `POST /messages`, `/chat/completions`, and
  `/responses`, with optional `/v1` prefixes. Native Gemini/Vertex URL-model
  requests and the Copilot `/auto` endpoint do not use this contract.
- Redundant backend prefixes such as `copilot/auto` are accepted. Query suffixes
  are preserved verbatim on the selected model and ranked retry candidates;
  this does not add support for options the selected model/upstream rejects.
- Selection uses AWF's shared coding-tier fallback core (matching `POST /select-model`
  and `apiProxy.routing` fallback) over this backend's live inventory, keeping
  `model_provider` as a wire-compatibility model-family filter rather than a
  `/select-model` parameter. On custom deployments, models must advertise live
  `supported_endpoints` for the requested protocol: plain scoped `auto` (without
  an effort override) can still select with effort omitted when the deployment
  omits reasoning-effort metadata, while explicit effort overrides such as
  `auto?effort=high` require deployment-local evidence for that effort, and
  custom hosts without live endpoint evidence fail clearly.
- Disabled picker models, retired models, and models excluded by allow/deny
  policy or static preflight guards are omitted. Candidate ordering follows the
  shared coding-tier fallback order (`standard`, then `premium`, then
  `unclassified`, then `lightweight`). Within a tier, buckets come from each
  model's recorded vendor in AWF's coding-tier facts: OpenAI and Anthropic
  share the first bucket, followed by Google (Gemini), then all other vendors
  (models without a recorded vendor sort with other vendors). Each bucket uses
  newest release date first (undated last), then exact wire model ID. Responses
  has no Codex-only model-name restriction (AWF translates `apply_patch` into a
  standard function tool for any Responses model).
- AWF removes `model_provider` before forwarding. Scoped requests never use the
  global ordered fallback chain or automatic runtime recovery;
  endpoint-blocked retries stay within the eligible ranked candidates and carry
  each candidate's full `(model, effort)` tuple so retrying onto a no-effort
  model (such as `claude-haiku-4.5`) cleanly strips the effort parameter.
- Invalid combinations (including a concrete model with `model_provider`)
  return HTTP **400**. No eligible model after one inventory refresh returns
  HTTP **503**, code `scoped_auto_model_unavailable`, with troubleshooting advice.

Each `/reflect` endpoint entry exposes `automatic_model_selection` separately
from its concrete `models` list. It identifies `model: "auto"`,
`constraint_field: "model_provider"`, accepted `model_providers`, and policy-filtered
`candidates[model_provider][endpoint]` (for example,
`candidates.anthropic.messages`). Wait for `models_fetch_complete: true` before
validating candidates. An empty list means the current inventory cannot satisfy
that family/protocol combination; tool-specific compatibility and upstream
availability still need validation at inference time. This contract does not
claim hosted end-to-end Messages validation.

## gh-aw Inline Sub-Agent Model Resolution

In gh-aw workflows, Claude and Codex inline sub-agent models are resolved by the
**gh-aw harness before the engine starts**, not just by AWF's per-request alias
rewriting. Declared aliases resolve to concrete IDs within the engine's
provisioned provider scope, using AWF `/reflect` availability. Unavailable
workflow-declared models stop engine startup. Codex additionally checks `/responses`
support when its provider publishes per-model endpoint metadata; Claude sub-agent
resolution does not preflight Messages compatibility.

Claude's `model: inherit` uses the parent model without a separate resolution
record. gh-aw applies resolved IDs to generated Claude agent files and generates
native Codex TOML roles under `$CODEX_HOME/agents`; staged Markdown alone is not
Codex's native role format. Each explicit, non-inherited sub-agent model has a
`model.resolution` record keyed by its agent name. This is separate from AWF's
`model_resolution` proxy log event and does not bypass model policy or wire-API
constraints.

For authoring syntax, see gh-aw's [inline sub-agent guide](https://github.com/github/gh-aw/blob/main/.github/aw/subagents.md).
For failures, see [startup troubleshooting](troubleshooting.md#claudecodex-inline-sub-agent-model-resolution-fails).

## Model Fallback

When a concrete model requested by an agent is unavailable on the target
provider, the API proxy recovers at runtime using either an explicit ordered
`apiProxy.fallbackModels` chain or same-provider automatic coding-tier recovery
controlled by `apiProxy.modelFallback`.

> **Legacy pre-dispatch fallback removal:** Pre-dispatch `middle_power` fallback
> and hardcoded `gpt-5.<minor>` rewrites in `model-resolver.js` have been
> removed. Concrete unavailable models pass through `model-resolver.js`
> untouched and are handled uniformly by explicit `apiProxy.fallbackModels` or
> coding-tier runtime recovery (`model-recovery.js`). Explicit `apiProxy.models`
> aliases (including explicit `gpt-5` and `apiProxy.models[""]` for model-less
> custom callers) remain supported. Legacy `apiProxy.modelFallback.strategy`
> (such as `"middle_power"`) is accepted as a deprecated no-op and logs a
> `model_fallback_strategy_deprecated` startup warning so existing compiled
> lockfiles continue to work.

### Configuration

Configure automatic runtime recovery in your AWF config:

**Config file:**
```yaml
apiProxy:
  modelFallback:
    enabled: true
    excludeEngines: []
```

**CLI:**
Automatic runtime recovery is enabled by default when no explicit
`apiProxy.fallbackModels` chain is configured. Set
`apiProxy.modelFallback.enabled: false` (or list providers in
`apiProxy.modelFallback.excludeEngines`) to disable it.

### How resolution and recovery interact

1. **Exact model matches** already advertised by the active provider pass
   through unchanged.
2. **Explicit aliases** in `apiProxy.models` (including explicit `gpt-5` and
   `apiProxy.models[""]` for model-less custom gateway requests) expand their
   configured patterns and pick the highest-version eligible match. On GitHub
   Copilot `/responses` and `/chat/completions` requests, request-time alias
   expansion (direct alias names, provider-qualified or spaced selector aliases,
   and custom `apiProxy.models.auto` overrides) also filters candidates by
   request endpoint and wire-API compatibility against the normalized request
   body (such as after Codex `apply_patch` custom-tool normalization), retaining
   candidates that advertise the requested endpoint, candidates without
   advertised endpoint metadata, and opposite-endpoint candidates whose request
   can be translated without dropping features. When compatibility filtering
   excludes every live eligible candidate in a recognized alias, resolution
   fails terminally instead of falling through to automatic model recovery
   (keeping HTTP 503 for custom Copilot Responses `auto` overrides). Explicit
   model IDs and display-name matches are never silently rewritten.
3. **Unavailable concrete models** (including unavailable `gpt-5.<minor>` IDs)
   are not rewritten in `model-resolver.js`. Instead, if `apiProxy.fallbackModels`
   is configured that chain owns recovery; otherwise, when
   `apiProxy.modelFallback.enabled` is `true` and the provider is not in
   `excludeEngines`, runtime recovery (`model-recovery.js`) selects the highest
   compatible coding-tier replacement. When `apiProxy.modelFallback.enabled` is
   `false` (or the provider is excluded), unavailable concrete models fail
   closed.

### Models that can be chosen automatically

Alias patterns containing `*`, scoped `auto`, Copilot `auto` on Responses, and
automatic runtime recovery skip any model that the provider's own model list
marks as unable to serve an agent: a Copilot model not enabled in the model
picker, or a model whose `supported_endpoints` include none of Chat Completions,
Responses, or Messages (for example a Decisions-only evaluation model). Models
without that metadata stay eligible. A model ID requested directly, or an alias
entry written without `*`, is never skipped. `/reflect` reports the decision per
model in `routing_models[].automatic_selection_eligible`. See
[the configuration spec](awf-config-spec.md#128-automatic-selection-is-restricted-to-models-that-can-serve-an-agent).

### Extended Alias Syntax

Model aliases support per-alias recovery opt-out:

**Legacy syntax** (string array), runtime recovery is **enabled**:
```yaml
apiProxy:
  models:
    sonnet: ["copilot/*sonnet*", "openai/*sonnet*"]
```

**Extended syntax** (object with patterns and fallback flag):
```yaml
apiProxy:
  models:
    fast:
      patterns: ["copilot/gpt-4*", "openai/gpt-4*"]
      fallback: false  # Disable runtime recovery for this alias
    sonnet:
      patterns: ["copilot/*sonnet*"]
      fallback: true   # Enable runtime recovery (default)
```

When `fallback: false`, requests resolved through that alias opt out of
automatic runtime recovery.

### Disabling Fallback

To disable automatic fallback and return an error when a model is unavailable:

```yaml
apiProxy:
  modelFallback:
    enabled: false
```

Or for a specific alias:

```yaml
apiProxy:
  models:
    strict-sonnet:
      patterns: ["copilot/*sonnet*"]
      fallback: false
```

### Retired and unavailable model recovery

AWF resolves one permitted fallback source per request and applies it
consistently at both pre-dispatch local unavailability checks and upstream
failure retries. For an upstream failure, the chosen source determines both
the retry candidates and whether a replacement counts toward the automatic
recovery limit:

- **Explicit `apiProxy.fallbackModels` configured:** The configured chain is the
  **only** replacement source for both local retirement/unavailability checks
  and upstream failures (`5xx`, `404`, connection errors, `model_not_supported`,
  `model_endpoint_incompatible`), including cross-provider entries. Automatic
  catalogue recovery never appends unlisted models after an explicit chain.
- **No `fallbackModels` configured, and `apiProxy.modelFallback.enabled` is
  `true` (the default):** HTTP Responses, Chat Completions, and Messages
  inference requests recover automatically on retired models, concrete IDs
  missing from an authoritative Copilot catalogue, or upstream `400`/`404`
  `model_not_supported` / `model_endpoint_incompatible` responses. Custom
  deployment IDs are not presumed unavailable merely because a provider does not
  list them.
- **No `fallbackModels` configured, and `apiProxy.modelFallback.enabled` is
  `false` (or the provider is excluded):** Concrete models fail closed without
  substitution.

Automatic recovery stays strictly within the same provider, never handles
generic validation errors, `401`, `403`, `429`, or `5xx`, and makes at most
three model substitutions per request, including a pre-dispatch replacement.
Admitted candidates are ranked with AWF's shared coding-tier order (`standard`,
`premium`, `unclassified`, `lightweight`, `none`), matching `apiProxy.routing`
fallback and `POST /select-model`. Within a tier, buckets come from each
model's recorded vendor in AWF's coding-tier facts: OpenAI and Anthropic share
the first bucket, followed by Google (Gemini), then all other vendors (models
without a recorded vendor sort with other vendors). Each bucket uses newest
`releaseDate` first (undated last), then exact wire model ID.
Known-retired model suggestions are retained in error diagnostics rather than
overriding coding-tier order. Existing same-model endpoint recovery remains
available.

Automatic candidates must preserve the client's endpoint/protocol, tools,
streaming, structured-output and multimodal requirements, explicit reasoning
effort (and omitted effort without injecting an unrequested effort field), and
known context/output limits. On Copilot, live `capabilities.supports` metadata
from `/models` is enforced; on native OpenAI and Anthropic (whose `/v1/models`
responses return ID-only records), verified coding-tier models (`standard`,
`premium`, `lightweight`) with exact-ID protocol evidence in
`native-protocols.json` are admitted for standard streaming and function-tool
requests on Anthropic `/v1/messages` and OpenAI `/v1/responses` (and
streaming-only on OpenAI `/v1/chat/completions`, since models like
`gpt-6.2-sol` require `/responses` for tool calling) when known capacity bounds
and `assessRequestCompatibility` pass, while unverified models, models lacking
capacity metadata for a requested limit, and unsupported exotic content types
(such as audio or video) continue to fail closed. Every replacement passes the
existing allow/deny, multiplier, credit-pricing, and budget guards. Enclave
capability
checks and per-attempt reservations still run before each upstream dispatch.
Requests whose model remains available are unchanged by this recovery path.

On native OpenAI Responses, `store: false` does not prevent automatic recovery.
A replacement with verified reasoning support can honor Codex's
`include: ["reasoning.encrypted_content"]` without changing the requested effort.
Automatic reasoning summaries and text verbosity also require verified support
on the replacement model.
The retry preserves the include, prompt cache key, and client metadata. Stored
response or conversation references, item references, replayed reasoning or
encrypted input, and server-issued Codex turn state still prevent automatic
substitution even with `store: false`.

Each substitution emits a structured `model_fallback` warning containing the
requested/from/to model, provider, and retirement/unavailability reason, without
prompts or credentials. Token usage and routing evidence retain the replacement
and original selection; pricing uses the request's captured catalogue. No
compatible candidate produces `model_recovery_exhausted` before dispatch or
`model_fallback_exhausted` after an upstream model rejection. Endpoint translation
incompatibilities retain their actionable endpoint/feature error.

`modelFallback.enabled: false`, `modelFallback.excludeEngines`, strict aliases
with `fallback: false`, scoped-auto selection, and routing-classifier requests
do not gain unconstrained recovery. WebSocket tunnels remain opaque: AWF cannot
prove compatibility for tools/features in future frames, so it does not rewrite
only the handshake or replay a live session. Known-retired or catalog-unavailable
handshake models fail explicitly; use HTTP inference for automatic recovery or
select an available model before opening the WebSocket.

### Ordered fallback models

When the upstream rejects the requested model, you can give the proxy an ordered
list of models to try next:

```yaml
apiProxy:
  fallbackModels:
    - gpt-5.4
    - claude-sonnet-4.6
```

The proxy re-sends the request with the next model only on model-specific
failures:

- upstream `5xx` responses
- connection errors or timeouts
- `400`/`404` responses that report the model as unsupported, not found, or not
  accessible

`401`, `403`, and `429` never trigger a fallback. The proxy rewrites the
request's `model`, or the Gemini `/models/<model>:` path segment. Each fallback
model must pass the same model-policy and budget guards as the original model.
The token-usage record shows the model that actually served the request in
`model`, plus a `model_fallback` object that names the `requested_model`. See
[AWF config spec §12.7](awf-config-spec.md#127-ordered-fallback-models).

Entries qualified with another configured provider switch the upstream provider
as well as the model, keeping the agent's live session:

```yaml
apiProxy:
  fallbackModels:
    - openai/gpt-5.4
    - anthropic/claude-sonnet-4.6
```

Each attempt uses the target provider's endpoint and credentials. The proxy
translates Chat Completions and Responses requests to the Anthropic Messages API
(including tools, tool results, and streaming) and translates the response back.
The proxy refuses to start when an entry names a provider without credentials.
Token-usage records include the serving `provider` and the `requested_provider`,
`from_provider`, and `failures` evidence. See
[§12.7.1](awf-config-spec.md#1271-cross-provider-fallback-chains).

#### Automatic translation admission

Before an automatic upstream inference attempt, a candidate must have a
`compatible` assessment for the captured request and concrete endpoint plan.
Both `incompatible` and `unverified` candidates are skipped, preserving candidate
order and all existing policy, retirement, harness, recovery opt-out and budget
checks. This applies to ordered/automatic replacement, alias endpoint recovery
and alternate wire-endpoint retry, not primary direct-request pass-through or
an explicitly matched alias.
No new opt-in flag or recovery trigger is introduced. Skips dispatch no inference
and consume no inference usage or extra pricing selection.
Existing same-provider Gemini/Vertex native model-path rewrites remain
passthrough, without inventing a translation direction. Captured compatibility
observations use the existing Chat/Responses/Messages diagnostic endpoint scope;
opaque native endpoints and WebSocket sessions are not new observation coverage.

This tightens previously permissive translations: nested field loss, role
priority collapse, merged/removed turns, refusal-to-text conversion, ignored
reasoning/cache controls, image-detail loss, sampling clamp/filter, invalid
limits and unverified parallel enablement do not authorize automatic dispatch.
Known tool/schema/image nesting and token-limit renaming remain representable.
A single leading Chat system turn can map to Messages system text; developer
priority, multiple/non-leading system turns, and Chat system/developer collapse
into Responses instructions are not approved. The established Messages
**8,192-token missing-limit default** remains an authorized fallback policy;
an invalid supplied limit is not authorization for defaulting. Existing limit
precedence and transport no-ops are not blanket proof that other normalizations
are safe.

Explicit reasoning effort requires the shared exact candidate/backend-scoped
automatic admission result. Omitted effort retains the established direct
omission policy (known required effort is rejected); absent native capability
evidence is not a translation gap or proof that omission is supported. Native
capability, availability and safety remain separate from translation compatibility.
Request pins survive refresh for in-flight decisions.

Same-provider Gemini/Vertex `generateContent` and `streamGenerateContent`
fallbacks retain native passthrough when only the path's model identifier changes:
the body, backend, method and query remain unchanged. No directed translation
contract or native feature-support claim is invented. Candidate policy,
eligibility and budget checks still apply; unknown methods and cross-provider
native directions remain unverified or unroutable. Primary direct requests
on those endpoints retain their existing behavior.
Native Gemini/Vertex endpoints remain outside the endpoint-scoped recent
compatibility diagnostics.

Return contracts assess only known pre-dispatch requirements and adapter options.
`provider_response_unobserved` explicitly leaves future output content, tool
arguments, counters, refusal details and SSE terminal conditions unverified.
Existing translators remain the execution/rejection boundary; post-dispatch
errors, terminal frames and accounting behavior are unchanged.
Exhaustion retains the existing public status/error envelope where applicable
and exposes sanitized structured reasons through `/reflect`. A request build
failure after assessment records an unverified skip with `request_build_failed`,
not an accepted compatibility decision; private exception details are omitted.
A permanent endpoint rejection never justifies an unchanged transient retry loop.

### Health check

Docker healthcheck on the `/health` endpoint (port 10000):
- **Interval**: 2s
- **Timeout**: 3s
- **Retries**: 15
- **Start period**: 30s

The `/health` endpoint returns a JSON object that includes a `models_fetch_complete` field, indicating whether the startup model-discovery pass has finished:

```json
{
  "status": "healthy",
  "service": "awf-api-proxy",
  "squid_proxy": "http://172.30.0.10:3128",
  "providers": { "openai": true, "anthropic": false, "gemini": false, "copilot": false },
  "key_validation": { "complete": true, "results": { "openai": "valid" } },
  "models_fetch_complete": true,
  "metrics_summary": { "total_requests": 0, "success_rate": 100, "avg_latency_ms": 0 },
  "rate_limits": {}
}
```

`status` is `healthy` (HTTP 200) unless the Copilot token broker (`AWF_COPILOT_TOKEN_BROKER=true`, with `renewableAuth`) has no ready token. That case reports `status: "unavailable"` with HTTP 503 and `providers.copilot: false`. Static and cloud OIDC providers do not affect `status`. Model fallback settings are not part of `/health`; they appear in `/reflect` as `model_fallback`.

Use `models_fetch_complete` as a readiness gate before submitting the first inference request, ensuring model lists are warm. See the [Readiness polling](#readiness-polling) recipe below.

### Readiness polling

Poll `/health` (or `/reflect`) until `models_fetch_complete: true` before launching the agent command, so model lists are fully cached:

```bash
# Wait up to 30 seconds for model discovery to complete
for i in $(seq 1 30); do
  result=$(curl -sf http://172.30.0.30:10000/health 2>/dev/null)
  if [ "$(echo "$result" | jq -r '.models_fetch_complete')" = "true" ]; then
    echo "Model discovery complete"
    break
  fi
  echo "Waiting for model discovery... ($i/30)"
  sleep 1
done
```

Or use `/reflect` directly if you also need the model lists:

```bash
curl -sf http://172.30.0.30:10000/reflect | jq '.models_fetch_complete, .endpoints[].models'
```

### Reflection endpoint

The management port (10000) also exposes a `GET /reflect` endpoint for dynamic provider and model discovery. This allows agent harnesses to query which providers are configured and which models are available at runtime.

Endpoint entries include `auth_type` when supplied by the adapter, such as `github-oidc/openai`, `github-oidc/azure`, or `static-key`. It reports the credential the proxy actually uses: for example, Anthropic reports `static-key` when OIDC is requested without the Actions OIDC variables but `ANTHROPIC_API_KEY` is set.

```bash
curl http://172.30.0.30:10000/reflect
```

**Example response:**

```json
{
  "endpoints": [
    {
      "provider": "openai",
      "port": 10000,
      "base_url": "http://api-proxy:10000",
      "configured": true,
      "models": ["gpt-5.4", "o3"],
      "routing_models": [
        {
          "model_id": "gpt-5.4",
          "automatic_selection_eligible": true,
          "source": "maintained",
          "supported_endpoints": ["chat_completions", "responses"],
          "supported_reasoning_efforts": ["none", "low", "medium", "high", "xhigh"],
          "context_window_tokens": 1050000,
          "max_output_tokens": null,
          "max_prompt_tokens": null,
          "candidate_metadata_complete": true,
          "automatic_selection_eligible": true
        },
        {
          "model_id": "o3",
          "automatic_selection_eligible": true,
          "source": "incomplete",
          "supported_endpoints": ["responses"],
          "supported_reasoning_efforts": null,
          "context_window_tokens": null,
          "max_output_tokens": null,
          "max_prompt_tokens": null,
          "candidate_metadata_complete": false,
          "automatic_selection_eligible": true
        }
      ],
      "models_url": "http://api-proxy:10000/v1/models"
    },
    {
      "provider": "anthropic",
      "port": 10001,
      "base_url": "http://api-proxy:10001",
      "configured": false,
      "models": null,
      "models_url": "http://api-proxy:10001/v1/models"
    },
    {
      "provider": "copilot",
      "port": 10002,
      "base_url": "http://api-proxy:10002",
      "configured": true,
      "models": ["gpt-4o", "claude-3.5-sonnet"],
      "model_metadata": [
        {
          "id": "gpt-4o",
          "source": "provider",
          "observed_at": "2026-07-28T00:00:00.000Z",
          "api_version": "2026-07-01",
          "pricing": {
            "default": {
              "input": 2.5,
              "cachedInput": 0.25,
              "cacheWrite": null,
              "output": 10,
              "threshold": 272000
            }
          }
        }
      ],
      "models_url": "http://api-proxy:10002/models"
    },
    {
      "provider": "gemini",
      "port": 10003,
      "base_url": "http://api-proxy:10003",
      "configured": false,
      "models": null,
      "models_url": "http://api-proxy:10003/v1beta/models"
    },
  ],
  "models_fetch_complete": true
}
```

Fields:
- `configured` — `true` if an API key for this provider was found at startup
- `models` — list of model IDs fetched from the provider at startup; `null` if the provider is not configured or model fetch failed
- `model_metadata` — sanitized provider metadata, including vision capabilities, pricing, and provenance when the provider supplies it; currently Copilot supplies runtime pricing
- `model_metadata[].capabilities` — preserves upstream `supports.vision` (including explicit `false`) and `limits.vision` when provided. Other capability fields remain private. Both `/reflect` and the startup `models.json` snapshot include this vision metadata
- `routing_models` — per-discovered-model endpoint, reasoning-effort, and context metadata used by task routing. `source` identifies provider-supplied or maintained fields; `candidate_metadata_complete: false` means the model cannot be offered as a route. `candidate_metadata_reason` explains known exclusions, such as a Copilot model not enabled in the model picker
- `routing_models[].max_output_tokens` and `routing_models[].max_prompt_tokens` — the model's output and prompt token limits exactly as its provider reports them in `capabilities.limits`, or `null` when the provider doesn't report a positive whole number. Unlike `context_window_tokens`, they are never filled in from maintained metadata. The startup `models.json` snapshot includes them when known. They are informational: AWF doesn't cap requests with them
- `routing_models[].automatic_selection_eligible` — AWF's shared provider-metadata decision for automatic model selection. It is `false` for Copilot models explicitly disabled in the picker, models whose live `capabilities.type` is not `chat`, models reporting `capabilities.supports.tool_calls: false`, or models whose advertised endpoints include none of Chat Completions, Responses, or Messages (including an empty endpoint list). Missing metadata remains eligible. `automatic_selection_reason`, when present, gives the provider evidence (`model_picker_disabled`, `non_chat_model`, `tool_calls_unsupported`, or `no_agent_endpoint`). This decision uses the run's provider metadata, not model-name exclusions or maintained endpoint guesses. Explicit IDs and literal alias entries remain selectable even when it is `false`. Consumers that resolve `auto` before calling AWF, including gh-aw's Copilot harness, must use this field instead of independently inferring eligibility. A `true` value does not replace request-specific endpoint, capability, policy, or harness checks; it is independent of `candidate_metadata_complete`. See [the configuration spec](awf-config-spec.md#128-automatic-selection-is-restricted-to-models-that-can-serve-an-agent).
- `copilot_native_auto` — Copilot-only CLI launch compatibility diagnostic, separate from API-level `automatic_model_selection`; currently `supported: false`. See [native Auto limitations](#copilot-cli-native-auto-routing-not-supported)
- `model_api_mapping` — maintained endpoint and routing metadata, with source references, for model families where provider `/models` APIs do not publish those limits
- `models_fetch_complete` — `true` once the startup model-fetch pass has finished
- `model_selector` — advertises the management-port model selection endpoint (`{ endpoint: "/select-model", method: "POST", supported_providers: [...], router_backed: true|false }`), listing the native/Copilot providers supported on this proxy instance (`copilot`, native `openai` on `api.openai.com`, native `anthropic` on `api.anthropic.com`, and native `gemini` on `generativelanguage.googleapis.com` using a static API key). `router_backed` is a stable startup protocol capability indicating whether this proxy instance is configured for router-backed selection (independent of transient `awf-router` health), including sub-agent-only routing runs where `routing` itself is `null`.
- `models_url` — URL to query for the live model list

**Startup sub-agent classification:** When `AWF_ROUTING_CONFIG` includes a
host-staged `subagentsFile` (with or without a main-agent `task`), the API
proxy classifies each staged role's static prompt conversation once during
startup after key validation and model discovery finish. Classification reuses
the existing router classifier pipeline against each role's explicitly bound
provider catalogue (`copilot`, `openai`, or `anthropic`) under bounded
concurrency (up to 4 in-flight roles), a boot-anchored 30-second startup
budget, and a `maxRuns` reservation checked before each attempt, including
fallbacks, to preserve the main agent's turn budget. Results are cached as `{ provider,
conversation, classification }` in proxy memory keyed by role name, and
`subagents-ready.json` is published before the agent container launches. Any
classification error, provider-catalogue gap, budget reservation, or timeout
degrades non-fatally to `classification: null` while retaining the role's
staged conversation in memory, without affecting main-agent strict startup
gates. In sub-agent-only mode (no `task`), `GET /reflect` keeps `routing: null`
while advertising `model_selector.router_backed: true`.

The startup `models.json` snapshot also records `models_fetch_complete` and a
safe `providers.<provider>.routing_models` projection containing model IDs,
supported endpoints, reasoning efforts, context windows, and output and prompt
limits. Missing capability fields are unknown; an empty array is an explicit empty list. The session
artifact uses this projection rather than inferring routing capabilities from
`model_metadata`.
If shutdown expires before startup validation and discovery reporting finish,
the last snapshot includes `startup_complete: false`; `models_fetch_complete`
continues to describe model discovery alone.

Live `GET /models` responses are separate from these snapshots: the proxy forwards
the upstream model list, including its full `capabilities` objects, unchanged.

### Baseline pricing (`POST /baseline-pricing`)

If `GET /reflect` advertises `baseline_pricing: true`, a launcher can register
the model it would have used without routing. After main routing selects a
provider and before the first non-classifier inference, send just the provider
and model to the sandbox-local management port (10000):

```http
POST /baseline-pricing HTTP/1.1
Content-Type: application/json

{"provider":"copilot","model":"gpt-6.2-sol"}
```

The proxy returns `204` for an allowed, concrete ID in the selected provider's
live inventory (`copilot`, `openai`, or `anthropic`). It rejects invalid input
with `400` and conflicting or late choices with `409`. The choice is shared
across connections. Registration is optional; an older proxy or a failed
registration need not prevent launch.

For example, if Copilot serves `gpt-5.6-luna`, the proxy also prices that
response's usage on `gpt-6.2-sol` without another inference call. It writes
[`baseline_model` and `baseline_ai_credits`](./awf-config-spec.md#1034-token-usage-jsonl-schema-extensions)
alongside actual usage when a model-specific price is available. This neither
selects a model nor charges the estimate. Omission means unavailable, not free.

### Model selection endpoint (`POST /select-model`)

The management port (10000) exposes a sandbox-local, read-only `POST /select-model` endpoint backed by the same static-admission, preflight, and deterministic coding-tier fallback core used by `apiProxy.routing` fallback. Non-routed callers can query it at startup to choose a model and endpoint, with or without negotiating a reasoning effort, without starting the router container. When `awf-router` is configured for the run (`model_selector.router_backed: true` on `GET /reflect`), requests with an explicit routing `objective` (`"auto"`, `"economy"`, `"balanced"`, or `"robust"`) also rank the same tool-capable eligible candidate pool through `awf-router`'s read-only `POST /route` endpoint before falling back by coding tier.

`POST /select-model` is strictly read-only over the pinned discovery catalogue and server-derived policy: it never triggers upstream catalogue refreshes, classifier or upstream inference calls, routing state commits, or credit debits, and never invokes live per-invocation dispatch counters. If discovery for a supported provider is still `pending`, the endpoint awaits the bounded discovery readiness window before returning `catalog_unavailable`.

**Router-backed ranking and fallback:** When `router_backed` is `true` and `objective` is `"auto"`, `"economy"`, `"balanced"`, or `"robust"`, the proxy sends the selector's tool-capable eligible candidate pool to `awf-router` `POST /route`, translating selector provider identities to router-table identities (including native Gemini `gemini/...` to `google/...` and back). When `role` names a host-staged sub-agent whose bound provider matches `provider`, the proxy supplies that role's staged conversation and startup-cached classification (if available) to `POST /route` with zero LLM inference calls on port 10000, and resolves `"auto"` to the cached classification's recommended level for both router ranking and coding-tier fallback. When `role` is omitted, not host-staged, or bound to a different provider, the proxy falls back cleanly to a fixed neutral message and no classification (unclassified `"auto"` routes as `"balanced"`). Management router lookups use an independent concurrency cap (4 in-flight requests; busy requests fall back immediately without starving main-agent routing), a short 1.5-second timeout, and cancel immediately on client disconnect. The proxy checks static admission and budget preflight on the router's ranked choices and returns the first passing choice with `selection_source: "router"`. If `awf-router` is unreachable, busy, times out, returns an error or `no_route`, or no ranked choice passes preflight, the proxy falls straight through to coding-tier fallback over the same candidate pool (`selection_source: "tier_fallback"`). Requests with `objective: "default"` (including omitted `objective`) or no router-compatible candidate with an explicit reasoning effort stay on tier fallback without contacting `awf-router`. For host-staged roles whose bound provider matches `provider`, each `selected` response appends a protected `stage: "subagent_selection"` audit record to `model-routing.jsonl` outside the agent container; unstaged or provider-mismatched roles write no `subagent_selection` record.

**Supported providers:** `copilot` (GitHub Copilot catalog target), native `openai` (`https://api.openai.com`), native `anthropic` (`https://api.anthropic.com`), and native `gemini` (`https://generativelanguage.googleapis.com` with static `GEMINI_API_KEY` and no custom base path). Custom or unsupported deployments (Vertex, Gemini GCP OIDC, custom Gemini/OpenAI/Anthropic hosts, Foundry, Copilot BYOK) return `unsupported_provider` and never inherit native provider facts. Native Gemini selection is scoped to `POST /select-model` and does not extend `apiProxy.routing` router classification.

An available endpoint is not necessarily suitable for a tool-using agent. Both
`POST /select-model` and `apiProxy.routing` (as well as same-provider automatic
recovery) read exact reviewed per-endpoint `features.tool_calls` facts projected
into `modelProtocols` from `shared/model-information/sources/native-protocols.json`
and `shared/model-information/sources/decisions.json`. Native OpenAI models
whose Chat Completions endpoint does not unconditionally support tool calls
(such as `gpt-6.2-sol`, `gpt-6.2-astra`, and `gpt-6.1-terra`, which require
`/responses` for tool calling) are excluded from Chat Completions for tool-using
automatic launches and tool-using recovery. When `/responses` is allowed, those
models remain eligible there. If Chat Completions is the only allowed endpoint
and no other model qualifies, `POST /select-model` returns
`no_eligible_candidate`. On native Gemini, `POST /select-model` selects only
exact model IDs with reviewed `generate_content` protocol support and
affirmative `tool_calls` support. When the caller supplies an effort list,
the model also needs reviewed `thinkingLevel` facts compatible with the
requested settings. Exact model pins and plain Chat Completions requests
without tools are unchanged.

**Request bounds:** 16 KiB maximum body size (`413`, `Connection: close`), 5-second body read timeout (`408`, `Connection: close`), closed JSON schema rejecting unknown fields (`400`), at most 64 `candidate_models` patterns of up to 128 characters each, and linear-time non-backtracking wildcard matching.

```bash
curl -sS -X POST http://172.30.0.30:10000/select-model \
  -H 'Content-Type: application/json' \
  -d '{
    "provider": "copilot",
    "endpoints": ["/responses", "/chat/completions"],
    "candidate_models": null,
    "supported_efforts": ["low", "medium", "high"],
    "allow_no_effort": true,
    "effort_override": null,
    "objective": "default"
  }'
```

**Request fields:**
- `provider` *(required)*: target provider name (`"copilot"`, `"openai"`, `"anthropic"`, `"gemini"`, or another provider name which yields `unsupported_provider`)
- `supported_efforts` *(required)*:
  - A non-empty array lists unique efforts the caller can send (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
  - `[]` requires verified omission: only models that forbid effort or are verified to allow omitting it are eligible.
  - `null` selects a model and endpoint without negotiating effort. Models known to require effort are excluded, but unknown omission support does not disqualify a model. Compatible models follow the shared coding-tier order. Within a tier, buckets come from each model's recorded vendor in AWF's coding-tier facts: OpenAI and Anthropic share the first bucket, followed by Google (Gemini), then all other vendors (models without a recorded vendor sort with other vendors). Within each bucket, the newest release date comes first (undated last), then exact wire model ID breaks ties. The selector returns `effort: null`; this does not guarantee that the provider accepts omitted effort.
- `endpoints` *(optional)*: `null` (defaults to all supported agent endpoints) or a non-empty array of unique agent endpoints (`"/responses"`, `"/chat/completions"`, `"/v1/messages"`, `"/v1beta/models/:generateContent"`)
- `candidate_models` *(optional)*: `null` or non-empty array of literal wildcard narrowing patterns (intersected with server `allowedModels` / `disallowedModels`; never widens server policy)
- `allow_no_effort` *(optional, default `true`)*: when `false`, excludes omitted-effort choices and models that forbid reasoning effort; when `true` and `effort_override` is `null`, effort-optional models (`mode: "optional"`) with no overlap with `supported_efforts` yield a valid omitted-effort (`effort: null`) choice
- `effort_override` *(optional)*: `null` or a single effort level validated against `supported_efforts` and the model's reasoning capabilities before protocol selection
- `objective` *(optional, default `"default"`)*: `"default"`, `"balanced"`, `"economy"`, `"robust"`, or `"auto"`. When `model_selector.router_backed` is `true`, `"auto"`, `"economy"`, `"balanced"`, and `"robust"` rank via `awf-router` `POST /route` first, while `"default"` (or omitted) stays tier-only. For coding-tier fallback, `"economy"` orders `lightweight`, `standard`, `unclassified`, `premium`, `none`; `"robust"` orders `premium`, `standard`, `unclassified`, `lightweight`, `none`; and `"balanced"`, unclassified `"auto"`, and `"default"` order `standard`, `premium`, `unclassified`, `lightweight`, `none`. When `"auto"` matches a host-staged `role` with a cached classification mode (`"economy"`, `"balanced"`, or `"robust"`), both router ranking and tier fallback use that classified mode.
- `role` *(optional)*: `null` or a bounded sub-agent role identifier (`^[A-Za-z0-9_.:/-]+$`, 1 to 128 characters, excluding reserved `"main"` case-insensitively). When `role` matches a host-staged sub-agent in `apiProxy.routing.subagentsFile` with the same bound `provider`, `POST /select-model` reuses that role's cached startup conversation and classification (without running classification on port 10000) and appends one protected `stage: "subagent_selection"` record to `model-routing.jsonl` on `selected` outcomes. Unstaged or provider-mismatched roles degrade to the neutral conversation and `null` classification and write no `subagent_selection` record.

**Response statuses (HTTP `200`):**
- `selected`: one concrete validated tuple (`selection_source` is `"router"` when chosen from `awf-router`'s validated rank, or `"tier_fallback"` when chosen by coding-tier fallback):
  ```json
  {
    "status": "selected",
    "provider": "copilot",
    "wire_model": "gpt-6.2-sol",
    "endpoint": "/responses",
    "effort": "medium",
    "tier": "standard",
    "selection_source": "tier_fallback"
  }
  ```
- `unsupported_provider`: `{ "status": "unsupported_provider", "provider": "..." }` when the provider or deployment is outside the supported native/Copilot matrix
- `catalog_unavailable`: `{ "status": "catalog_unavailable", "provider": "...", "discovery_state": "failed" | "pending" }` when provider discovery failed or remained `pending` after the bounded readiness wait
- `no_eligible_candidate`: `{ "status": "no_eligible_candidate", "provider": "..." }` when the provider is supported and `ready` (including ready-but-empty `[]`), but no candidate passes policy, `candidate_models`, endpoints, effort, or static preflight guards (`max-model-multiplier`, verified pricing under `AWF_MAX_AI_CREDITS`, retired-model, latched pricing-failure, and harness eligibility checks)

For example, if the Copilot catalogue advertises `claude-sonnet-5.5` on
`/chat/completions` with supported efforts but no omission rule, `null` can
select it with `effort: null`, while `[]` skips it. With `supported_efforts: null`,
`allow_no_effort: false` or a valid non-null `effort_override` yields
`no_eligible_candidate`. This model-only mode is specific to `/select-model`;
it does not change `apiProxy.routing` or inject effort into inference requests.

#### Model decision diagnostics: agent workflow

`model_decision_diagnostics` is an additive, schema-validated diagnostic view;
all legacy `/reflect` fields retain their meanings. No additional endpoint,
naming CLI, or agent tool installation is needed:

```bash
curl -sS http://172.30.0.30:10000/reflect \
  | jq '.model_decision_diagnostics'
```

The schema is `awf-model-decision-diagnostics/v1`. `current.decisions` describes
current proxy metadata and the existing automatic-selection/routing results,
**not a fresh admission evaluation**. `recent.decisions` describes completed,
captured local request rejections. It keeps at most 32 distinct outcomes for
900 seconds; repeats with the same scope and request pins are coalesced
(`occurrences` saturates at 1,000). Current and accounting summaries are each
limited to 64 entries, with `truncated` indicating omitted entries.
`recent.status: available` means the bounded observer is integrated, not that
every request, session, or inference outcome is represented.

For example, after a model-policy rejection, the relevant `/reflect` excerpt is:

```json
{
  "model_decision_diagnostics": {
    "schema": "awf-model-decision-diagnostics/v1",
    "context": "primary-agent",
    "recent": {
      "status": "available",
      "limit": 32,
      "retention_seconds": 900,
      "decisions": [{
        "kind": "request_outcome",
        "identity": { "provider": "copilot", "model_id": null },
        "scope": {
          "context": "primary-agent",
          "channel": "copilot-api",
          "endpoint": "/responses"
        },
        "status": "rejected",
        "reason": "policy_denied",
        "action": { "kind": "change_request", "retry": "do_not_repeat" }
      }]
    }
  }
}
```

This is a partial excerpt: every complete decision also has a fixed, sanitized
`explanation` and `evidence`. A hidden or unverifiable model is represented by
`model_id: null`, not an inventory of denied models or policy patterns.
**Recommended response:** stop repeating the unchanged request. Do not infer
permission from an absent model listing; use only the existing policy-filtered
selection result if the caller separately chooses another model.

An `unsupported_reasoning_effort` outcome means AWF actually rejected an effort,
not merely that support was unlisted. Its `effort.support` is
`known_unsupported`, but the captured outcome currently has
`supported_values: null` and `omission_supported: null`. Current, explicit
exact-model runtime advertisements can separately look like:

```json
{
  "kind": "current_state",
  "identity": { "provider": "copilot", "model_id": "effort-model" },
  "scope": {
    "context": "primary-agent",
    "channel": "copilot-api",
    "endpoint": "/responses"
  },
  "status": "unknown",
  "reason": "capability_snapshot",
  "effort": {
    "support": "reported_supported",
    "supported_values": ["low", "high"],
    "field": "reasoning.effort",
    "omission_supported": null
  }
}
```

**Recommended response:** for that same exact model/backend/endpoint, change
`reasoning.effort` from a rejected `max` to an explicitly advertised value such
as `low`, then submit the changed request only if the other authoritative
constraints allow it. Do not assume omission is supported or guaranteed
success. Without matching evidence, actionability is unknown: do not guess.
The provider-free regression examples validate this correction against the
real validator; they do not measure live-agent success rates.
The rejecting attempt's identity remains null unless its response supplies a
verified structured model ID. In particular, a fallback rejection is not
evidence against the initially selected model. If the caller cannot establish
which attempt was rejected, do not apply the correction example by guessing.

Other responses:

- `harness_incompatible` means a captured version/constraint incompatibility;
  `harness_unverified` means missing, unverified, or incorrectly scoped evidence.
  Both require operator-supplied trusted evidence in the actual environment,
  not a request header declaring a different harness.
- `discovery_pending` permits re-evaluation after the existing
  `models_fetch_complete` field becomes true. Missing listings and
  `provider_state_unknown` do not confirm unavailability. Routing summaries
  label ambiguous `routing_provider_unavailable` and
  `routing_policy_violation` separately: their coarse codes cannot establish
  the underlying provider/decision authority or prove permanent removal.
- `action.kind: unknown` and `retry: unknown` mean no valid corrective action or
  retry condition is established. They are not permission to retry indefinitely.
- `accounting.decisions` copies the existing `ai_credits.by_model` pricing
  classification: `pricing.basis` can be `direct`, `family`, `backend`,
  `fallback`, or `unknown`. Estimated charges still count toward budgets;
  read amounts from `ai_credits`, not a new price calculation. These are aggregate
  buckets with the latest pricing basis, **not request-pinned cost histories**;
  their context remains `unknown`, and a bucket without a qualified backend
  has `identity.provider: null`. Family membership establishes neither reasoning
  support, availability, nor replacement eligibility.
- When reflection itself encounters `pricing_resolution_error`, it still
  returns the original HTTP **500** error body, not a success-shaped diagnostics
  response. A latched `ai_credits.pricing_error` is also projected as an
  operator-required accounting diagnostic without changing the legacy HTTP
  status. Stop and surface the accounting failure.

`evidence.eligibility_revision` and `catalogue_revision` retain request pins for
captured outcomes where supplied; `observed_at` identifies the observation time.
Subsequent refreshes can change current metadata but do not rewrite old or
in-flight outcomes. Null metadata means unavailable evidence. Reading `/reflect`
does not perform inference, refresh discovery, evaluate eligibility, choose
another model, or add charges.

Completion boundaries: this view captures primary-proxy local policy, effort,
and harness rejections, plus automatic compatibility decisions through production HTTP dispatch. Provider response
payloads, prompts, request bodies, headers, session identifiers, private paths,
URLs, and private deployment scopes are not retained or projected. Declared
subagent and internal classifier outcomes are excluded. This is a bounded
run-scoped view under the existing management access boundary, **not a
caller-header-authenticated per-session history**. Dedicated enclave proxies
report `recent.status: unavailable` and omit aggregate accounting diagnostics:
they share invocation state and cannot attribute it safely to a querying
enclave. Primary-agent observations never attest enclave compatibility.

Captured fallback decisions add optional compatibility and shared reasoning
fields to `recent.decisions`: skipped/accepted/exhausted outcome, implemented
source/target direction, bounded feature/reason codes, contract/implementation
and request pins, and constrained action/retry guidance. Accepted means only
admitted for assessed requirements, not guaranteed successful or lossless future
provider output. The decision identity names a candidate only when explicitly
captured and policy-visible; optional origin identity is separate, and exhausted
decisions do not attribute rejection to the originally requested model.
Older records missing these additive fields have **unavailable evidence**, not
verified support. Supported alternatives and fine-grained native reasoning
provenance remain incomplete; no replacement model is recommended by diagnostics.
Family estimate basis is copied only when already supplied by accounting; this
view does not extend accounting families (PR #11312). No-donor warnings currently create no
accounting bucket, so there is **no captured no-donor diagnostic** here; the
existing exclusion/undercount warning policy is unchanged. Non-routed upstream
failures without a captured local decision and rejections before HTTP proxy
dispatch likewise are not captured.

On older pinned AWF images, a missing `model_decision_diagnostics` field means
**unavailable diagnostics**, never zero cost, known effort support, permission,
or an empty authoritative rejection history. Continue to honor the actual
request error and existing budget/policy fields.

The top-level `routing` field is `null` unless task-level model routing is
active. When it is active, it tells the agent which model, effort, and endpoint
the router selected for the run:

```json
{
  "status": "selected",
  "selection": {
    "provider": "copilot",
    "model": "github-copilot/gpt-5.4-mini",
    "wire_model": "gpt-5.4-mini",
    "effort": "low",
    "endpoint": "/responses"
  }
}
```

`status` is `pending` until the router selects, `selected` afterwards, or
`failed` (with `failure_code`) after a terminal routing failure. The selection
is advisory: the agent/harness seeds its model from it by sending `wire_model`
as the body `model` to `endpoint` (for `/responses`, `reasoning.effort` equal to
`effort`; for `/v1/messages`, `output_config.effort` when `effort` is not
`null`). The proxy does not reject other requests — an agent or sub-agent may
use any model that `AWF_ALLOWED_MODELS` / `AWF_DISALLOWED_MODELS` permit, and
that model policy, not routing, is what bounds cost. Each inference request is
logged as a `model_routing` event with `stage: "request"` and
`routed: "as_selected"` or `"deviated"` (with differences in `model`, `effort`,
or `provider`), recording requested and selected values side by side. Endpoint
differences are informational: they remain in `deviations` but do not by
themselves make a request `deviated`. Only genuine routing failures (no
selection could be produced, or an unrecovered upstream failure on a request
that used the selected provider and model) end the run with exit `78`.
Primary-request failures remain provisional until observed responses and SSE
inspection have drained. A later fully completed 2xx request on the same selected
provider and model recovers an earlier failure; another route, preliminary HTTP
200, or an abandoned request does not. Streaming recovery requires a protocol
terminal success event without a stream error. Request telemetry is retained
unchanged, and only an unrecovered failure publishes the terminal private result
and primary `stage: "failure"` record. Independent nonzero harness exits remain
nonzero.

The host reads private routing JSON from a validated file descriptor.
Conversation (1 MiB) and proxy result (16 KiB) reads stop at the size reported
by the descriptor. Adaptive summary staging rejects files over its 32 KiB
limit, including those that grow past it during the read. The proxy
separately enforces its 16 KiB limit on the serialized evidence.

### Task classification

When a v3 router table lists decision classifiers, the proxy can try Copilot's
System One endpoint (`/v1/systemone`) or the Decisions endpoint (`/v1/decisions`)
before the existing generative order. Decisions uses `gpt-6-luna-decisions` on
GitHub Copilot and `gpt-6-luna` on native OpenAI, with the configured provider's
credentials and exact support for the canonical `/v1/decisions` path. Both
protocols send the same four rubric questions and one escaped conversation,
without reasoning effort, and ask for an uncompressed JSON reply. Decisions
matches choices by answer name, not array order. Copilot's dedicated decision
models are not agent candidates.
A Decisions call does not remove native Luna from the generative order. Other
providers, older routers, and tables without a decision order keep the
generative path.

The proxy skips entries it cannot use with the configured provider, model policy,
context limit, or credit budget. With an active AI-credit cap, a classifier
needs a known endpoint rate. Neither Luna Decisions path has a rate enabled
for automatic classification, so both are skipped under a cap. Automatic
`microsoft-decision-1-1` classification sent to
exactly `/v1/systemone` on first-party GitHub Copilot qualifies at
[0 AI credits](model-catalogue-publication.md#active-canonical-fallback-pricing).
Token usage is still recorded, and an exhausted cap still blocks requests.
Skips do not consume attempts. A refusal, an unusable answer, or any failed call
to a decision model uses one of the two attempts; the remaining attempt goes to
the generative list, not another decision model. Usage reported in uncompressed
JSON within the existing accounting limits, including on a recognized endpoint
rejection, is recorded under the dispatched model and endpoint before fallback.

A failed classifier call never stops the run. Rate limits, server errors, failed
connections, rejected credentials or requests, and calls that AWF blocks all move
to the next classifier while an attempt remains. If no classifier succeeds, the
proxy routes without a classification. For example, if Copilot answers
`microsoft-decision-1-1` with HTTP 429, the first generative classifier runs
next. An unusable answer from a generative classifier is not retried.

Run-wide limits still apply: the proxy checks them again before it accepts the
selected model, so a run with no AI credits or requests left stops with that
limit's error code. Cancellation also stops routing.

Each attempt has at most 30 seconds within the 90-second bootstrap (or shorter
job deadline). The proxy leaves time for `/route` if classification runs out of
time or has no usable candidate. In automatic mode, routing without a
classification uses balanced mode.

### Model-routing audit log

When task-level or sub-agent routing is active, the sidecar always writes
`model-routing.jsonl` under `AWF_TOKEN_LOG_DIR` (default
`/var/log/api-proxy`), alongside `token-usage.jsonl`. This audit log does not
require `AWF_DEBUG_TOKENS`. AWF preserves it with the other API-proxy logs
under `<logging.proxyLogsDir>/api-proxy-logs/`.
Writes are synchronous and best-effort: a logging failure does not change
routing or inference behavior, and no explicit flush is required. The writer uses
owner-only file permissions (`0600`) and refuses symbolic links.

Every record includes `_schema: "model-routing/v<AWF_VERSION>"`, an ISO 8601
UTC `timestamp`, `event: "model_routing"`, and a `stage` of `classification`,
`selection`, `subagent_classification`, `subagent_selection`, `failure`, or
`request`.

If startup cannot load a configured provider's model catalogue and key validation
reports an authentication rejection, the CLI and the failure record report
`provider_auth_failed`. For an HTTP 401 or 403, the detail includes the status
but not the credential or response body. Check that the credential is valid and
has access to the provider. A failed egress proxy connection does not count as
provider rejection. Without evidence of rejection, the proxy waits two seconds
and asks for the catalogue once more. If it is still missing or empty, the run
reports `provider_unavailable`.

Selection records describe the decision, not merely the winning model:

| Field | Meaning |
|-------|---------|
| `selected_model`, `selected_effort`, `selected_provider` | Canonical provider-qualified model, selected effort (or `null`), and provider. |
| `wire_model`, `endpoint` | Wire model and endpoint advertised in `/reflect` for the selected model. |
| `selection_source` | `router` when the router's validated rank chose, or `fallback` when AWF walked the eligible pool in coding-tier order. |
| `fallback_reason` | Routing error code that triggered fallback (such as `no_route`, `router_unavailable`, `routing_contract_error`, `routing_timeout`, or a guard code), or `null` for a router pick. An unexpected error is recorded as `routing_configuration_error`. |
| `fallback_tier` | Coding tier chosen by fallback (`standard`, `premium`, `unclassified`, `lightweight`, or `none`), or `null` for a router pick. |
| `labels`, `mode` | Validated classification labels and mode, or `null` when classification did not succeed. |
| `classifier_model`, `classifier_effort` | Successful classifier's canonical model and effort, or `null` when no classifier succeeded. |
| `router` | Router identity as `{name, version}`, or `null` when the router could not supply capabilities before fallback. |
| `ranked_choices` | Ordered router choices, each containing `model` and `effort`, or `null` when the router did not return a validated rank. |
| `model_list_attempts`, `model_list_result` | How many times the proxy asked the routing provider for its model list (`1` or `2`), and what the run ended up with: `loaded`, `empty`, `error`, or `auth_rejected`. Also on `failure` records written before a selection. |
| `objective`, `provider` | Routing objective and configured routing provider. |
| `conversation_sha256` | SHA-256 digest of `JSON.stringify` of the validated staged conversation, not the original file bytes. |
| `interaction_id` | ID produced by the existing Copilot interaction-ID builder. |
| `github_repository`, `github_workflow_ref` | GitHub run context, when available. |

Protected `subagent_selection` records are appended by `POST /select-model` only
for host-staged roles whose bound provider matches the request and only on
`selected` outcomes:

| Field | Meaning |
|-------|---------|
| `role` | Host-staged sub-agent role name. |
| `provider` | Selected provider matching the role's trusted startup binding. |
| `wire_model` | Concrete wire model returned by `POST /select-model`. |
| `effort` | Selected reasoning effort, or `null` when omitted. |
| `selection_source` | `router` when `awf-router`'s validated rank chose, or `tier_fallback` when coding-tier fallback chose. |

Request records retain `routed` (`as_selected`, `deviated`, or `unobserved`),
`deviations`, and `unavailable`. If a request is rejected before its body is
read, `unavailable` contains `model` and `effort`, and those comparisons are
omitted from `deviations`; known provider and endpoint differences are still
reported. Endpoint differences are informational and do not determine `routed`.
Otherwise, a known provider difference makes the request `deviated`; if there
is no known provider difference and body-dependent comparisons remain
unavailable, it is `unobserved`.
`selected_model`, `selected_effort`, `selected_provider`, `selected_endpoint`,
`requested_model`, and `requested_effort`; `provider` and `pathname` identify
the requested provider and endpoint. Selection
records use a canonical model ID; request records use the request-side model
representation for comparison. Each request record includes `request_id`,
`outcome` (`completed`, `rejected`, `failed`, `aborted`, or `client_closed`),
and `status` (the final HTTP status). A policy-rejected deviation remains a
rejection, not a failure to select a route. HTTP success alone does not imply
`completed`: stream errors or premature termination can produce `failed` or
`aborted`. `client_closed` records a 2xx streamed response whose client closed
the connection before AWF finished writing, after the upstream sent its
protocol terminal success event (`response.completed` for Responses,
`message_stop` for Messages, or `data: [DONE]` for Chat Completions). Codex,
for example, stops reading at `response.completed`. A client cancellation before
terminal success remains `aborted`, not successful completion or recovery
evidence. Without an observed upstream error, that cancellation does not itself
fail the routed run or write a `stage: "failure"` record. Real upstream resets,
SSE errors, and streams ending without terminal success remain failure evidence.
Request records include `requested_endpoint` and `upstream_endpoint`; these
differ when the Copilot proxy translates a request for a model that supports
only the other wire API. Endpoint-only translation remains informational and
does not change the `routed` classification. Translated token-usage records
carry the same endpoint pair, and usage is extracted from the upstream response.
Join `request_id` to `token-usage.jsonl` when a usage record is available;
rejected or aborted calls may have no token-usage record.
`failed` request records also carry `error_code` and `error_type` when an
identifier-shaped value (`^[A-Za-z0-9_.:-]{1,64}$`) is available, plus
`error_source`: `upstream` when the identifiers come from the provider's JSON
error body (up to 16 KiB; a `gzip`, `deflate`, or `br` encoded body is
inspected through a decoded copy bounded to 16 KiB, and the client still
receives the original bytes) or the first SSE error event, and `awf` when AWF
produced the error response itself (for example a local
`unsupported_reasoning_effort` rejection, a `provider_not_configured`
response for a provider without usable credentials, or
`model_fallback_exhausted`). These fields are recorded for deviating requests
too; they never include the provider's error `message`, and they are omitted
when no valid value exists.
When the provider rejects a request and AWF replaces that rejection with its
own envelope (Copilot's endpoint rejection rewritten to
`model_endpoint_incompatible` or `unsupported_wire_api_feature`), the request
record carries AWF's code with `error_source: "awf"`. The matching
`upstream-errors.jsonl` entry keeps the provider's original identifiers in
`error_code`/`error_type`/`error_param` (omitted when the original body has
none), sets `response_transformed: true`, and logs AWF's replacement as
`response_body`.
Classifier usage rows have `purpose: "routing_classification"` and
`caller_source: "awf"`, and are not primary inference request records.
When a request carries a valid `x-awf-caller` header, its request record
carries the same `purpose`, `agent_name`, and `caller_source` as the
token-usage record with the same `request_id` (see
[Caller attribution](#caller-attribution-x-awf-caller)); otherwise none of these
fields is present.

The log contains routing metadata only: no raw conversation, prompt,
classifier response text, or request/response body is captured. Optional
conversation capture is not implemented and is outside this contract.

Copilot discovery requests use API version `2026-07-01`. Runtime Copilot prices
override bundled prices, including default and long-context tiers. Other
providers continue to use bundled pricing because their model-list APIs do not
currently advertise token prices. Failed or empty refreshes retain the last
successful snapshot.

Validated Copilot `billing.promo` discounts apply to provider-priced credit
components after default or long-context tier selection. `discount_percent`
must be a finite number from 0 to 100, `ends_at` must be an RFC3339 instant,
and optional `starts_at` must precede it. The start is inclusive and expiry is
exclusive, evaluated when accounting resolves pricing. Expired, future, malformed,
or subsequently removed promotions do not discount usage. Canonical runtime
rates remain list prices; operator overrides, configured catalogs/defaults, and
fallback components are never implicitly discounted.

Runtime `model_metadata[].promotion` describes the advertised promotion and its
current `active` status; `applied: false` means the catalog's displayed prices
remain undiscounted. Its banner is generated from validated fields and the model
display name, not a provider-supplied message. Usage logs expose `pricing_promotion`
and token-usage JSONL records expose `ai_credits_pricing_promotion`, including
`applied`, `discountedComponents`, promotion ID/expiry, and list/effective source
and tier. The standalone discount percentage is advertised metadata, not proof
that a discount was applied. Reflection's `ai_credits.by_model[].pricing_promotion`
describes the latest priced request, while credit totals aggregate the run.
A 100% promotion records zero credits and still emits pricing metadata.

Explicit `apiProxy.providers` model-cost overlays take precedence over all other
pricing sources. A versioned `apiProxy.modelPricingCatalog` takes precedence
over runtime and bundled pricing and records its catalog ID and version with
AI-credit usage. Both sources may define an optional long-context tier with a
prompt-token threshold and rates for every token category; the tier applies
only when the prompt count exceeds the threshold. Overlay costs use the
models.dev format (dollars per token) and are normalized to dollars per million
tokens inside the proxy. Shared-catalog rates use dollars per million tokens.

Azure deployment names are not inferred from model-family prefixes. With an
active AI-credit budget, an unknown deployment must have explicit pricing or
the proxy rejects it before inference. The two Azure BYOK smoke workflows use
the operator-confirmed mapping `o4-mini-aw` to canonical `openai/o4-mini`.
Their postprocessor installs a workflow-scoped catalog from the checked-in
models.dev snapshot via `scripts/ci/configure-aoai-smoke-pricing.cjs`, preserving
all budget limits and unknown-model rejection for other deployments. This is
not a production-wide alias or a generic fallback. Update the confirmed mapping
and pinned pricing together if that Azure deployment changes its underlying
model.

Both smokes explicitly select `COPILOT_PROVIDER_WIRE_API=responses` so Copilot
does not send its generic chat-completions `temperature=0` default, which
`o4-mini` rejects. The wire deployment remains `o4-mini-aw`, and the same
workflow-scoped prices and budget limits apply.

### Caller attribution (`x-awf-caller`)

The agent harness may set an optional `x-awf-caller` request header so that
`token-usage.jsonl` and `model-routing.jsonl` request records say which agent
made each request:

| Header value | `purpose` | `agent_name` | `caller_source` |
|---|---|---|---|
| `main` | `agent` | — | `caller_header` |
| `subagent/<agentName>` | `subagent` | `<agentName>` | `caller_header` |
| *(AWF router classifier call)* | `routing_classification` | — | `awf` |
| absent or invalid | — | — | — |

`<agentName>` is the sub-agent definition name. A value is valid only when it
is at most 128 characters and the whole value matches
`^(?:main|subagent/[A-Za-z0-9_.:/-]+)$`. Any other value — too long, containing
illegal characters (including the `, ` Node inserts when the header is sent
twice), `subagent/` with an empty name, or an unknown form such as `admin` — is
ignored as if the header were absent. AWF logs only a
`caller_header_rejected` event with a fixed `reason` (`too_long`,
`invalid_format`, or `not_a_string`); the rejected value is never logged.

The header is parsed once at ingress (HTTP requests and WebSocket upgrades)
and is always stripped before forwarding upstream, valid or not, including on
cross-provider fallback and WebSocket tunnels. A trusted AWF purpose always
wins: classifier calls record `purpose: "routing_classification"` with
`caller_source: "awf"` and never an `agent_name`. Without a valid header and
AWF purpose, records contain none of these keys.

**Trust model.** The header is a caller declaration from inside the sandbox,
not an authenticated identity; a compromised agent can label its own requests
however it likes. Consumers must take credits, token counts, and served models
from AWF's own record and use the caller fields only to attribute that record
to an agent. The header is metadata only: it never changes routing, model
policy, steering, guards, budget accounting, or cost, and it is kept separate
from AWF's trusted in-process request context.

## Troubleshooting

The [Auth Doctor Updater workflow](../.github/workflows/auth-doctor-updater.md) periodically audits this guide against current implementation, recent repository changes, and official provider guidance. It opens file-bounded documentation pull requests without probing credentials, exchanging tokens, or calling inference APIs.

### Gemini proxy returns 503

When `GEMINI_API_KEY` is provided to the AWF runner, `GOOGLE_GEMINI_BASE_URL`, `GEMINI_API_BASE_URL`, and a placeholder `GEMINI_API_KEY` are injected into the agent container. If the real `GEMINI_API_KEY` was not set in the AWF runner environment, the Gemini routing vars are never set and the api-proxy Gemini listener (port 10003) responds with **503** to any requests that do reach it.

**Solution**: Export `GEMINI_API_KEY` in the runner environment before invoking AWF. In GitHub Actions, add it to the step's `env:` block and use `sudo --preserve-env`:

```yaml
- name: Run Gemini agent
  env:
    GEMINI_API_KEY: ${{ secrets.GEMINI_API_KEY }}
  run: |
    sudo --preserve-env=GEMINI_API_KEY \
      awf \
          --allow-domains generativelanguage.googleapis.com \
          -- gemini ...
```

> **Note:** A missing runner key causes the proxy listener to return 503. For exit 41 with `Invalid auth method selected.`, see the next section.

### Gemini CLI exits 41 with "Invalid auth method selected."

Gemini CLI **0.44.0 and newer** resolve *any* non-empty `GOOGLE_GEMINI_BASE_URL` to the internal `gateway` auth type in `getAuthTypeFromEnv()`, but their own `validateAuthMethod()` has no branch for that type and aborts with `Invalid auth method selected.` (exit code **41**) before a single request is issued. Because AWF must set `GOOGLE_GEMINI_BASE_URL` to route the CLI through the api-proxy sidecar, every proxied Gemini run hit this upstream regression (see [google-gemini/gemini-cli#27550](https://github.com/google-gemini/gemini-cli/issues/27550)). The placeholder `GEMINI_API_KEY` value is not involved — the CLI performs no key-format validation.

**Resolution:** For Compose-backed agent runtimes, AWF stages an AWF-owned Gemini CLI *system* settings file at `/etc/awf/gemini-cli/settings.json` inside the chroot and points the CLI at it with `GEMINI_CLI_SYSTEM_SETTINGS_PATH`:

```json
{
  "security": {
    "auth": {
      "selectedType": "gemini-api-key"
    }
  }
}
```

The CLI uses `settings.merged.security.auth.selectedType || getAuthTypeFromEnv()`, and the system settings scope has the highest merge precedence, so the API-key auth type wins over the `gateway` inference while `GOOGLE_GEMINI_BASE_URL` is still honoured for request routing. The file only sets `security.auth.selectedType`, so workspace settings (for example the `mcpServers` block written by `gh-aw`) are deep-merged untouched. This policy staging does not write host Gemini user settings.

The network-disabled `gemini-settings-init` service uses the agent image to populate
the `gemini-system-settings` named volume as root (directory `0755`, file `0644`).
The agent waits for successful initialization and mounts the directory read-only.
The volume is daemon-local, so ARC/DinD does not depend on runner-side file binds;
normal Compose teardown removes it with the other named volumes.

Gemini CLI 0.64.0 validates root ownership and non-group/other-writable permissions
on the file, every ancestor, and canonical symlink targets. The old
`$HOME/.awf/gemini-cli-system-settings.json` path fails these checks even if its leaf
is root-owned, because the agent home must remain runner-owned and writable. Do
not change home ownership or disable Gemini's validation to work around this.

The pin is skipped when `GOOGLE_GENAI_USE_VERTEXAI=true` or `GOOGLE_GENAI_USE_GCA=true`, since those auth types are resolved before the `gateway` branch and are unaffected.

**Compatibility:** Gemini CLI 0.43.0 and earlier do not have the `gateway` branch and work with or without the pinned settings file; 0.44.0 and newer require AWF releases that include this fix (downgrading the CLI is no longer necessary).

#### Offline secure-path regression

After `npm run build`, run the opt-in Docker component check with an unmodified
copy of Gemini CLI 0.64.0's validator. The harness verifies its SHA-256, transpiles
the original validator without changing its POSIX checks, and supplies a `Map`
cache; unused Windows/async dependencies fail if called. Source retrieval is a
separate preparation step:

```bash
curl -fsSL \
  https://raw.githubusercontent.com/google-gemini/gemini-cli/4a0749aceac5643e6f85a36d7420314d85e13b52/packages/core/src/utils/security.ts \
  -o /tmp/gemini-security-0.64.0.ts
node scripts/ci/gemini-system-settings-smoke.mjs /tmp/gemini-security-0.64.0.ts
```

The check requires a locally available `node:24-bookworm` image (override with
`AWF_GEMINI_TEST_IMAGE`) and Docker Compose. It never pulls images, passes provider
credentials, or calls a model. All test containers use `network_mode: none`.
Named volumes avoid runner-to-daemon file binds, and teardown removes only the
check's unique Compose project.

As UID/GID `1001:1001`, it proves old-home-path rejection, new-system-path
acceptance, writable-ancestor and symlink/canonical-target rejection, read-only
policy access, and a still-writable home. It also checks initialization reuse and
unsafe-file rejection, plus AWF's generated environment against a loopback fake
proxy. This is not a full Gemini CLI authentication/inference run or proof of
hosted smoke recovery; live ARC/DinD and gVisor integration still require their
normal runtime checks after an approved AWF release.

### Gemini requests blocked by Squid (connection refused / raw-IP denied)

Some versions of the Gemini CLI use the Node.js `undici` HTTP client, which routes requests to the api-proxy sidecar (`http://172.30.0.30:10003`) through `HTTP_PROXY` even when `NO_PROXY=172.30.0.30` is set. Squid's raw-IP deny rules would then reject these connections.

**Resolution (v0.x+):** AWF now adds a `allow_api_proxy_ip` ACL in the Squid configuration that explicitly permits connections to the api-proxy IP **before** the raw-IP deny rules. No action is required on your part — upgrading AWF to a version that includes this fix is sufficient.

### API keys not detected

```
⚠️  API proxy enabled but no API keys found in environment
   Set OPENAI_API_KEY, ANTHROPIC_API_KEY, COPILOT_GITHUB_TOKEN, COPILOT_PROVIDER_API_KEY, GEMINI_API_KEY, or GOOGLE_API_KEY to use the proxy
```

**Solution**: Export API keys before running awf (use `sudo --preserve-env` in CI):

```bash
export OPENAI_API_KEY="sk-..."
# or
export ANTHROPIC_API_KEY="sk-ant-..."
```

### Sidecar health check failing

Check if the API proxy container started:

```bash
docker ps | grep awf-api-proxy
```

View API proxy logs:

```bash
docker logs awf-api-proxy
```

### API requests timing out

Ensure the API domains are whitelisted:

```bash
sudo awf \
  --allow-domains api.openai.com,api.anthropic.com \
  -- your-command
```

Check Squid logs for denied requests:

```bash
docker exec awf-squid cat /var/log/squid/access.log | grep DENIED
```

## OIDC Authentication

AWF supports OIDC-based credential exchange with multiple cloud providers via GitHub Actions workload identity federation. Set `AWF_AUTH_TYPE=github-oidc` and `AWF_AUTH_PROVIDER` to select the provider.

### Common environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `AWF_AUTH_TYPE` | ✅ | Set to `github-oidc` to enable OIDC authentication |
| `AWF_AUTH_PROVIDER` | No | Provider: `azure` (default), `aws`, `gcp`, `anthropic`, `openai`, or `databricks` |
| `AWF_AUTH_OIDC_AUDIENCE` | Required for Databricks | Override the OIDC audience (other providers have defaults) |
| `ACTIONS_ID_TOKEN_REQUEST_URL` | ✅ | Provided automatically by the GitHub Actions runtime |
| `ACTIONS_ID_TOKEN_REQUEST_TOKEN` | ✅ | Provided automatically by the GitHub Actions runtime |

Never print or inspect either Actions OIDC variable. Documentation audits should verify the `id-token: write` permission and the presence/consistency of non-secret provider configuration instead.

:::note[OIDC request capability is sidecar-only]
AWF forwards `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` only to the api-proxy sidecar when `AWF_AUTH_TYPE=github-oidc` or when `GH_AW_OTLP_WORKLOAD_IDENTITY` is set for OTLP exporter workload identity (`buildOtelEnv()` in `src/services/api-proxy-env-config.ts`). The variables are excluded from the agent even when `--env-all`, `--env-file`, or explicit `--env` options request them. The minted GitHub JWT and exchanged provider credentials also remain inside the sidecar.

GitHub Agentic Workflows handles HTTP MCP `auth.type: github-oidc` separately: the compiler-generated, runner-owned **Start MCP Gateway** step passes the Actions variables directly to the MCP gateway, which mints an audience-bound JWT for the remote server. AWF neither launches nor configures that gateway, and the variables do not need to pass through the agent. [github/gh-aw#50053](https://github.com/github/gh-aw/issues/50053) is resolved by [github/gh-aw#50054](https://github.com/github/gh-aw/pull/50054); recompile older workflow lock files that predate this direct runner-to-gateway path.
:::

### Cloud OIDC target binding

Azure, AWS, GCP and Databricks credentials (`AWF_AUTH_PROVIDER=azure|aws|gcp|databricks`) are bound to the origin (scheme, host and port) of `COPILOT_PROVIDER_BASE_URL` when present. Otherwise, explicitly configured adapter targets must all have the same origin; conflicting or invalid targets disable cloud OIDC binding. Eligible adapters are `COPILOT_API_TARGET` (set by the CLI from the BYOK URL), `OPENAI_API_TARGET` or the Azure BYOK provider URL (`COPILOT_PROVIDER_TYPE=azure`), `ANTHROPIC_API_TARGET`, and Gemini/Vertex only when `AWF_AUTH_PROVIDER=gcp`. With no explicit target, only GCP OIDC remains available to the default Gemini and Vertex endpoints. Databricks has no such exception: it requires at least one explicit OpenAI, Anthropic, or Copilot target, and every explicit target (including `COPILOT_PROVIDER_BASE_URL`) must match the `AWF_AUTH_DATABRICKS_HOST` origin. Adapter selection is checked first: a default/unselected adapter, or one whose target does not match the selected origin, logs `cloud_oidc_not_bound` and does not initialize cloud OIDC; an available static credential remains usable. Only a selected Databricks target that reaches the workspace-origin check and fails it logs `cloud_oidc_target_refused` and disables static-key fallback. The sidecar also refuses to bind cloud credentials to `api.openai.com`, `api.anthropic.com`, `*.githubcopilot.com` and `copilot-api.*.ghe.com`, logging `cloud_oidc_target_refused` for a selected adapter. An adapter with no bound OIDC and no static credential follows its unconfigured behavior (for example, the OpenAI listener returns `404 OpenAI proxy not configured`). Neither event logs a token. See registry finding `AUTH-008`. Native OpenAI (`openai`) and Anthropic (`anthropic`) workload identity are unaffected. The OpenAI adapter inherits an Azure BYOK API key only when its effective target has the same origin as the BYOK URL.

When `AWF_AUTH_TYPE=github-oidc` is set but `ACTIONS_ID_TOKEN_REQUEST_URL`/`ACTIONS_ID_TOKEN_REQUEST_TOKEN` are not available in the sidecar, Anthropic OIDC requests fail closed with:

- `503 Anthropic OIDC requires ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN (permissions: id-token: write).`

### Azure OpenAI (Entra-only)

Exchanges the GitHub OIDC JWT for an Azure AD access token via workload identity federation, then injects it as a Bearer token on upstream requests.

#### Azure-specific environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `AWF_AUTH_AZURE_TENANT_ID` | ✅ | — | Azure AD tenant ID |
| `AWF_AUTH_AZURE_CLIENT_ID` | ✅ | — | Azure AD application (client) ID for the federated credential |
| `AWF_AUTH_AZURE_SCOPE` | No | `https://cognitiveservices.azure.com/.default` | Azure token scope |
| `AWF_AUTH_AZURE_CLOUD` | No | `public` | Azure cloud environment (`public`, `usgovernment`, or `china`) |

Default OIDC audience: `api://AzureADTokenExchange`

:::caution[Agent routing is not automatically configured]
Azure OIDC can initialize in the sidecar, but OIDC configuration alone does not set `OPENAI_BASE_URL` or OpenAI compatibility placeholders in the agent. Agent routing is enabled by a static OpenAI key, native OpenAI WIF, or Databricks OIDC with an explicit eligible OpenAI upstream. Azure OIDC does not enable that path. AWF does not provide a complete keyless Azure OpenAI invocation path.
:::

### AWS Bedrock

Exchanges the GitHub OIDC JWT for temporary AWS credentials via STS `AssumeRoleWithWebIdentity`, caches/refreshes them, and signs outbound Bedrock Runtime requests with SigV4.

#### AWS-specific environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `AWF_AUTH_AWS_ROLE_ARN` | ✅ | — | IAM role ARN to assume via OIDC federation |
| `AWF_AUTH_AWS_REGION` | ✅ | — | AWS region for the Bedrock endpoint |
| `AWF_AUTH_AWS_ROLE_SESSION_NAME` | No | `awf-oidc-session` | Session name for the STS call |

Default OIDC audience: `sts.amazonaws.com`

:::note[SigV4 signing]
The OpenAI, Copilot, and Anthropic adapters (when bound to a Bedrock Runtime target through `OPENAI_API_TARGET`, `COPILOT_PROVIDER_BASE_URL`, or `ANTHROPIC_API_TARGET`) sign each final outbound HTTP request with the temporary STS access key, secret key, and session token. Signing covers the method, canonical path/query, transformed body hash, regional target host, `AWF_AUTH_AWS_REGION`, and the `bedrock` service. Credentials remain inside the sidecar, retries are re-signed, and requests fail closed with `503` while credentials are unavailable.

For credential-leak prevention, the target must exactly match `bedrock-runtime.<region>.amazonaws.com` (or `bedrock-runtime.<region>.amazonaws.com.cn` in China). Configure that host through `OPENAI_API_TARGET`, `COPILOT_PROVIDER_BASE_URL`, or `ANTHROPIC_API_TARGET`. Adding it to the agent allowlist may document the intended policy, but does not constrain sidecar egress.
:::

SigV4 support applies to buffered HTTP requests, including streaming HTTP responses. WebSocket upgrades in AWS OIDC mode are rejected rather than forwarded unsigned.

### GCP Vertex AI

Exchanges the GitHub OIDC JWT for a GCP access token via the Security Token Service, optionally followed by service account impersonation. The resulting token is injected as a bearer token for OpenAI-compatible GCP targets and for the native Gemini/Vertex adapters.

#### GCP-specific environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `AWF_AUTH_GCP_WORKLOAD_IDENTITY_PROVIDER` | ✅ | — | Full resource name of the Workload Identity Provider |
| `AWF_AUTH_GCP_SERVICE_ACCOUNT` | No | — | Service account email to impersonate (omit for direct access) |
| `AWF_AUTH_GCP_SCOPE` | No | `https://www.googleapis.com/auth/cloud-platform` | OAuth2 scope |
| `AWF_AUTH_GCP_PROJECT` | For native Vertex express-path rewriting | — | Google Cloud resource project ID supplied by the compiler |
| `AWF_AUTH_GCP_LOCATION` | For native Vertex express-path rewriting | — | Vertex location supplied by the compiler (e.g. `us-central1` or `global`) |

Default GitHub OIDC audience: `https://iam.googleapis.com/` followed by the `gcpWorkloadIdentityProvider` value. `AWF_AUTH_OIDC_AUDIENCE` overrides this default; the STS audience remains `//iam.googleapis.com/` followed by the provider resource name.

:::note
`ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN` are injected by the Actions runner automatically. AWF forwards them to the sidecar when `AWF_AUTH_TYPE=github-oidc` or when `GH_AW_OTLP_WORKLOAD_IDENTITY` is set for OTLP exporter workload identity, and excludes them from the agent container.
:::

:::tip
When `gcpServiceAccount` is omitted, the federated token is used directly without service account impersonation. This requires that the federated principal has direct access grants on the target resource.
:::

:::note[Supported Vertex paths]
For the Gemini CLI Vertex mode (`GOOGLE_GENAI_USE_VERTEXAI=true`), use the native Vertex adapter on port 10004. AWF sets `GOOGLE_VERTEX_BASE_URL` and exchanges GCP WIF credentials in the sidecar. The compiler must supply `AWF_AUTH_GCP_PROJECT` and `AWF_AUTH_GCP_LOCATION` to the host AWF process; AWF forwards these to the sidecar. In GCP OIDC mode, native `/v1/publishers/google/models/MODEL:METHOD` and `/v1beta1/publishers/google/models/MODEL:METHOD` paths are rewritten to include `/projects/PROJECT/locations/LOCATION`, preserving the API version, method, and query string. The resource project selects the target Google Cloud project; it is not inferred from the workload identity provider or service account.

Regional locations use `LOCATION-aiplatform.googleapis.com`; the `us` and `eu` multi-regions use `aiplatform.us.rep.googleapis.com` and `aiplatform.eu.rep.googleapis.com`, respectively, and `global` uses `aiplatform.googleapis.com`. `VERTEX_API_TARGET` still overrides the host. Already project-scoped paths are not rewritten, and their host is selected from the location in the path. Static-key express mode is unchanged. If either project or location is absent, paths are left unchanged.

OpenAI-compatible Vertex endpoints can still use the OpenAI adapter (`OPENAI_API_TARGET` plus a resource-specific `OPENAI_API_BASE_PATH` such as `/v1/projects/PROJECT_ID/locations/LOCATION/endpoints/openapi`).
:::

### Databricks OAuth token federation

Select `provider: databricks` to exchange a GitHub Actions OIDC token for a
Databricks workspace OAuth token, including for Unity Gateway model APIs.

| Environment variable | Required | Description |
|---|---|---|
| `AWF_AUTH_DATABRICKS_HOST` | ✅ | HTTPS workspace origin, without credentials, path (other than `/`), query, or fragment |
| `AWF_AUTH_DATABRICKS_CLIENT_ID` | No | Service-principal application ID; omit for account-wide federation policies |
| `AWF_AUTH_OIDC_AUDIENCE` | ✅ | Federation-policy audience, typically the Databricks account ID; no default |

The sidecar posts a form-encoded RFC 8693 exchange to
`<workspace>/oidc/v1/token` with `scope=all-apis` and optional `client_id`,
then injects the access token as `Authorization: Bearer`. No refresh token is
issued. AWF bounds the cached lifetime by the GitHub JWT expiry and a
conservative five-minute cap, then refreshes at 75% of that remaining lifetime,
avoiding immediate refresh loops for tokens lasting five minutes or less.

```yaml
apiProxy:
  targets:
    anthropic:
      host: dbc-1234.cloud.databricks.com
      basePath: /ai-gateway/anthropic
  auth:
    type: github-oidc
    provider: databricks
    databricksHost: https://dbc-1234.cloud.databricks.com
    databricksClientId: <service-principal-application-id>
    oidcAudience: <databricks-account-id>
```

Run AWF with this config in a job with `permissions: id-token: write`.
When using `sudo`, preserve `ACTIONS_ID_TOKEN_REQUEST_URL` and
`ACTIONS_ID_TOKEN_REQUEST_TOKEN` for the host AWF process.
Allowlist the workspace hostname. Databricks OIDC enables
`ANTHROPIC_BASE_URL` and Claude compatibility placeholders without a static
Anthropic key. Configuring an explicit OpenAI upstream likewise enables
`OPENAI_BASE_URL` and Codex placeholders without a static OpenAI key. All
targets must satisfy [cloud OIDC binding](#cloud-oidc-target-binding); default
first-party upstreams never receive Databricks tokens, and the selected target
origin must match `databricksHost`. Databricks bearer
requests do not receive Anthropic's `oauth-2025-04-20` beta header.
Unselected adapters retain their independent static credentials. An explicitly
selected Databricks adapter does not fall back to a static key when its OIDC
binding is refused or its token is unavailable.
Federated tokens are restricted to model inference and model discovery routes:
OpenAI- and Anthropic-compatible routes at the root, `/serving-endpoints`, or
`/ai-gateway/openai` and `/ai-gateway/anthropic`, plus
`/serving-endpoints/<endpoint>/invocations`. Discovery is GET-only and inference
is POST-only. Other workspace APIs and WebSocket upgrades are rejected.
Static-key adapters are not subject to this restriction.

For Codex, select an explicit Responses provider pointing at the sidecar;
`OPENAI_BASE_URL` alone does not reliably route the built-in provider's
WebSocket requests. For example, in Codex `config.toml`:

```toml
model_provider = "awf"

[model_providers.awf]
name = "AWF"
base_url = "http://172.30.0.30:10000"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
```

For a static Databricks token instead, set the corresponding host-side API key
and `apiProxy.targets.anthropic.authScheme: Bearer` (or
`--anthropic-api-auth-scheme Bearer`). This sends bearer authorization instead
of `x-api-key`, without storing the scheme in the secret.

The exchange is covered by mocked HTTP tests, not live workspace verification.
Using these fields in gh-aw workflow frontmatter also requires compiler support
to emit them into AWF configuration.

**Official docs:** [OAuth token federation](https://docs.databricks.com/aws/en/dev-tools/auth/oauth-federation-exchange) · [Unity Gateway](https://docs.databricks.com/aws/en/unity-gateway/concepts)

### OpenAI native workload identity federation

Exchanges the GitHub OIDC JWT at `https://auth.openai.com/oauth/token` for a short-lived OpenAI access token, then injects it as `Authorization: Bearer` on upstream OpenAI requests. Select it with `AWF_AUTH_PROVIDER=openai`. Agent base-URL/placeholder routing is enabled from this configuration alone, without a static `OPENAI_API_KEY`.

| Environment variable | Required | Description |
|---|---|---|
| `AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID` | ✅ | OpenAI identity provider ID |
| `AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID` | ✅ | OpenAI service account ID |
| `AWF_AUTH_OIDC_AUDIENCE` | No | OIDC audience (default `https://api.openai.com/v1`) |

Both OpenAI IDs must be set for the sidecar to treat OpenAI WIF as configured. See [auth-matrix.md](auth-matrix.md#openai-native-workload-identity-federation) for the header and egress details.

The sidecar caps the exchanged token lifetime at 3600 seconds, even when the exchange returns a longer `expires_in`. It caches the access token and refreshes it at 75% of its lifetime: a 300-second token refreshes after 225 seconds, rather than immediately. If a refresh fails, the sidecar retries no later than halfway through the token's remaining lifetime and, once the token has expired, keeps retrying with a fixed backoff.

### Anthropic API

Exchanges the GitHub OIDC JWT for an Anthropic Workload Identity Federation access token, then injects it as an `Authorization` header on upstream Anthropic API requests.

#### Anthropic-specific environment variables

| Environment variable | Required | Description |
|---|---|---|
| `AWF_AUTH_ANTHROPIC_FEDERATION_RULE_ID` | ✅ | Anthropic federation rule ID (e.g. `fdrl_...`) |
| `AWF_AUTH_ANTHROPIC_ORGANIZATION_ID` | ✅ | Anthropic organization UUID |
| `AWF_AUTH_ANTHROPIC_SERVICE_ACCOUNT_ID` | ✅ | Anthropic service account ID (e.g. `svac_...`) |
| `AWF_AUTH_ANTHROPIC_WORKSPACE_ID` | Conditional¹ | Anthropic workspace ID (e.g. `wrkspc_...`) |

¹ Required when the federation rule covers multiple workspaces. May be omitted when the rule is scoped to a single workspace.

Default OIDC audience: `https://api.anthropic.com`

For compatibility with Anthropic's official SDKs, AWF sends `anthropic-beta: oauth-2025-04-20,oidc-federation-2026-04-01` only on its JWT-bearer `POST /v1/oauth/token` exchange. Requests authenticated with the resulting bearer token send `oauth-2025-04-20`; they do not send the federation beta. Static `x-api-key` requests receive neither value, and forwarded refresh-token exchanges never receive the federation beta. AWF merges required values with client-supplied `anthropic-beta` values and the optional auto-cache beta without duplicates.

**Official references:** [Anthropic WIF documentation](https://platform.claude.com/docs/en/manage-claude/workload-identity-federation) · [Anthropic TypeScript SDK federation exchange](https://raw.githubusercontent.com/anthropics/anthropic-sdk-typescript/3b45cd3b69c956ac63384fdb09ce1d8109f3fa80/src/lib/credentials/oidc-federation.ts) · [credential beta constants](https://raw.githubusercontent.com/anthropics/anthropic-sdk-typescript/3b45cd3b69c956ac63384fdb09ce1d8109f3fa80/src/lib/credentials/types.ts)

#### GitHub Actions example (Anthropic)

```yaml
jobs:
  agent:
    permissions:
      id-token: write
      contents: read
    steps:
      - name: Run agent with Anthropic WIF
        env:
          AWF_AUTH_TYPE: github-oidc
          AWF_AUTH_PROVIDER: anthropic
          AWF_AUTH_ANTHROPIC_FEDERATION_RULE_ID: fdrl_...
          AWF_AUTH_ANTHROPIC_ORGANIZATION_ID: <your-org-uuid>
          AWF_AUTH_ANTHROPIC_SERVICE_ACCOUNT_ID: svac_...
          # AWF_AUTH_ANTHROPIC_WORKSPACE_ID: wrkspc_...  # required for multi-workspace rules
        run: |
          sudo --preserve-env=AWF_AUTH_TYPE,AWF_AUTH_PROVIDER,AWF_AUTH_ANTHROPIC_FEDERATION_RULE_ID,AWF_AUTH_ANTHROPIC_ORGANIZATION_ID,AWF_AUTH_ANTHROPIC_SERVICE_ACCOUNT_ID,AWF_AUTH_ANTHROPIC_WORKSPACE_ID,ACTIONS_ID_TOKEN_REQUEST_URL,ACTIONS_ID_TOKEN_REQUEST_TOKEN \
            awf \
                --allow-domains api.anthropic.com \
                -- your-agent-command
```

## AI-credit hard cap

The API proxy always enforces a per-run ceiling on accounted AI credits, even
when `maxAiCredits` is omitted or disabled. Its default is **10,000 credits**
(about $100 at $0.01 per credit). Operators can lower or raise it by setting
`AWF_AI_CREDITS_HARD_CAP` in the host environment before starting AWF, or directly
on the api-proxy container. Only positive finite numbers are accepted; unset,
empty, unparseable, zero, negative, and non-finite values retain the default.
The guard cannot be disabled.

```bash
AWF_AI_CREDITS_HARD_CAP=25000 sudo --preserve-env=AWF_AI_CREDITS_HARD_CAP \
  awf --config /path/to/awf.yaml -- your-agent-command
```

AWF forwards this setting only to the api-proxy, never to the agent, including
with `--env-all`. `--env` and `--env-file` do not configure this operator setting.
The effective limit is the lower of a positive `maxAiCredits` budget and the
hard cap, or just the hard cap when no budget is configured. Reflection and
steering use that same limit. At the cap, subsequent model requests receive
HTTP `403` with `ai_credits_limit_exceeded` and `hard_cap: true`; the error does
not name the environment variable or tell the agent how to raise its ceiling.
Credits are not persisted between invocations; start a new run to change the cap.
Unpriced usage is excluded from accounting, so actual spending can exceed the
accounted limit.

## Runtime and AI-credit steering

Budget steering is **on by default**. It is active unless the config file sets `apiProxy.steering.budget: false` (or its alias `apiProxy.enableTokenSteering: false`) or the CLI passes `--no-steering-budget`. Set `maxAiCredits` to make credit notices track your own budget rather than the hard cap:

```yaml
apiProxy:
  maxAiCredits: 25
```

`apiProxy.steering.budget` (default `true`) is the single switch for advisory warnings at 80%, 90%, 95%, and 99% of each budget, plus one "little left" notice per kind (see below); `maxAiCredits` does not enable or disable them. Each kind of notice also needs its own budget: credit notices use `maxAiCredits` or the hard cap, and time notices require `container.agentTimeout` (CLI: `--agent-timeout`) or `apiProxy.steering.deadlineMs`. Credit thresholds use the lower of `maxAiCredits` and the operator-controlled hard cap (10,000 credits by default), or the hard cap alone when no credit budget is configured. For Docker and gVisor, runtime steering uses the host start published when enforcement begins, not an entrypoint marker or the first model request. Enforcement never reads the shared marker. Alongside `host-started-at-ms`, on agent-isolated runtimes and log destinations (Docker/gVisor, Cloud Hypervisor, and NVX; omitted for `sbx` and agent-writable `--proxy-logs-dir` paths), AWF clears any prior record after acquiring the log-directory lock, writes `api-proxy-logs/agent-runtime/host-outcome.json` on the host with the per-invocation `invocationId`, authoritative termination `outcome` (`exited`, `timed_out`, or `cancelled`), `exitCode`, and configured `agentTimeoutMinutes` (when set), and publishes `AWF_AGENT_RUNTIME_INVOCATION_ID` in `GITHUB_ENV` (cleared at startup so consumers can reject stale records).

`apiProxy.steering.deadlineMs` is an optional absolute Unix timestamp in milliseconds for advisory notices, for example an earlier GitHub Actions step deadline. Steering uses the earlier of this timestamp and AWF's hard deadline. It works without a hard timeout and does not change AWF's hard-stop duration. Other runtimes retain their advisory start at the host execution handoff. See [the configuration specification](awf-config-spec.md#101-budget-steering).

To turn notices off, set `apiProxy.steering.budget: false` (CLI: `--no-steering-budget`). Omitting the field leaves them on; `apiProxy.steering.budget: true` (CLI: `--steering-budget`) states the default explicitly. `apiProxy.enableTokenSteering` (CLI: `--enable-token-steering`) remains an alias for `apiProxy.steering.budget`; setting the two to different values is a configuration error. The CLI/config value is the only source of the sidecar's `AWF_ENABLE_TOKEN_STEERING` env var, which is emitted only when steering is enabled.

The same switch enables **output-token steering**. When a response uses at least 50% or 75% of its explicit `max_completion_tokens`, `max_output_tokens`, `max_tokens`, or Gemini `generationConfig.maxOutputTokens`, the proxy queues a notice for that conversation. A provider-reported output-limit finish, or a null finish at the cap with no terminal reason, is a hard hit. Unlike time and credit warnings, these notices are not shared with other conversations. The proxy does not infer a cap from a model's maximum output size: if the request has no explicit cap, only a provider-reported hit can be detected. Responses continuations using `previous_response_id` are linked to a known prior response; unknown IDs are not attributed to another conversation. The in-memory tables are bounded and are lost on proxy restart.

Output-token notices use the same tool-result eligibility and success/claim rules described below. Hard hits rank above all time and credit notices, while output percentage notices rank below them. A later notice supersedes an older output-token notice for that conversation. On upstream acknowledgement, the proxy logs `token_steering`, its threshold or `hit` trigger, and the known output count and cap; token usage records include `steering_delivery` when usage is available. The normalized session stream records the steering event, while its pinned upstream schema does not yet represent output-token delivery details in usage events.

Steering is advisory and delivered only in the body of a later eligible outbound model request. It cannot interrupt a running model request or tool, extend the timeout, raise a budget, guarantee a subsequent request, or guarantee completion/submission. Terminal budget exhaustion still rejects requests normally.

**Every conversation hears each notice.** A harness keeps its own copy of the conversation and resends it on every turn, so a notice the proxy adds lasts one turn: the model's reply to it stays in the history, the notice does not. In a run with sub-agents, the agent that can publish results may therefore never see a notice sent to a sub-agent. The proxy instead delivers the current time notice and the current AI-credit notice to **every conversation in the run, once each**, on that conversation's own next request that ends with tool results. It never needs to know which agent is the main one.

- **Conversations** are recognised by an opaque key derived from their opening: the system prompt or instructions plus the opening user turn (every message before the model's first reply, which for most harnesses is the first user message). The key is an HMAC-SHA-256 under a random secret the proxy generates at startup and keeps in memory only (never logged, written to a file or exposed through `/reflect`), so it is comparable only within one proxy process and does not reveal prompt content. Harnesses keep this fixed for the length of a conversation to keep their own prompt cache, and each sub-agent starts with its own opening. Prompt-cache markers (`cache_control`, `copilot_cache_control`) and Claude Code's per-request `x-anthropic-billing-header` system block are ignored.
- **Eligible requests** end with a tool result: a `tool` message (Chat Completions), a final user message with `tool_result` blocks (Messages, including Claude on Vertex `:rawPredict`/`:streamRawPredict` and Claude on Bedrock `/model/<id>/invoke`/`/model/<id>/invoke-with-response-stream`; a body with an `anthropic_version` field is read as Messages on any route), a tool output item such as `function_call_output` (Responses; an input message without a `role` counts as a user message), or function responses (Gemini). These are the requests an agent makes while working, so harness housekeeping requests, such as a request to summarize the conversation, are skipped and the notice waits for the next eligible request. Token-counting requests (such as `/v1/messages/count_tokens`, `/v1/responses/input_tokens` or Gemini `:countTokens`) and compaction requests (`/v1/responses/compact`) are not working model calls and never carry or acknowledge a notice.
- **Responses requests that continue a stored response** with `previous_response_id` (or a non-null `conversation`) carry no history to hash. All of them together count as one conversation, with its own row in the table below: each notice goes to one such request per run, independently of the other conversations, under the same pending, acknowledge and in-flight rules.
- The proxy keeps one table per notice kind, mapping each conversation key to the latest notice that conversation received. A row is written only when the request carrying the notice is acknowledged (see below). The table holds at most 1,024 conversations; when full, the conversation notified least recently is dropped and, if it returns, hears the current notice once more.
- If a harness rewrites the opening when it compacts a conversation, or the proxy restarts (which generates a new secret and so changes every conversation key), the conversation counts as new and hears the current notice once more, with current numbers.
- Known limitation: a sub-agent started from a copy of another conversation shares its opening and is treated as having already heard that conversation's notices.

**"Little left" notice.** Besides the thresholds, each kind sends one more notice when little budget remains, even if no threshold has been crossed: when about five model requests' worth of AI credits remain (remaining credits at most five times the average cost of the run's recent priced model requests), or about five minutes remain before the deadline. It fires only once at least half of the budget or deadline has been used, so that a run with very large requests isn't warned at the start, and at most once per run for each kind. It then becomes that kind's current notice and reaches each conversation once, like a threshold notice. A credit "little left" notice needs a recent request cost, so it does not fire while none is known.

**Ranking.** Each notice has a rank: a threshold notice ranks as its percentage, and the "little left" notice ranks just above the highest threshold already crossed when it fires (including thresholds crossed by the same request), and below the next one. For example, if it fires after the 90% threshold and before 95%, it ranks 90.5: it supersedes the 80% and 90% notices, and the 95% and 99% notices supersede it. If it fires before 80%, the 80%, 90%, 95% and 99% notices all supersede it.

At most one warning is injected per eligible request, carrying the highest-ranked notice the conversation has not yet received; equal ranks are ordered time, then AI credits. A conversation that receives a newer warning never receives an older one of the same kind (time or AI credits), since the newest one already describes the current state. Classifier, malformed, unsupported, or otherwise unmodifiable requests leave warnings pending. A warning is marked as sent as soon as the upstream response arrives with a 2xx status, for every response, streaming or not and regardless of content type, because the model has accepted the request and is answering the notice. A client that closes early (Codex, for example, closes right after `response.completed`, and a Gemini `:streamGenerateContent` client may close before the JSON stream ends) therefore does not cause the warning to be repeated. The trade-off is that a 2xx reply the client never fully receives, or a stream that fails after a 2xx start, still counts as delivered; such cases are rare, and the next threshold sends a newer warning anyway. Non-2xx responses, requests rejected by a guard or by request transformation, and clients that disconnect before the upstream response arrives leave the warning pending for that conversation's next request. While a request carrying a warning is in flight, concurrent requests in the same conversation do not repeat it; different conversations can each carry the current warning at the same time.

When a usage record is available for a request carrying a notice, its `token-usage.jsonl` record includes:

- `steering: { "type": "ai_credit", "threshold": 90 }` (with `type` set to `timeout` or `ai_credit`, and `threshold` to 80, 90, 95, or 99) only on the run's **first** delivery of that threshold, so it appears at most once per threshold per run. The "little left" notice has no threshold of its own, but when a delivery of it supersedes crossed thresholds of the same kind that have not yet been recorded (for example, one request crosses 80% and triggers it), that record also carries `steering` for the highest of them, since the notice states the amount actually used and so conveys that threshold; that threshold then counts as recorded.
- `steering_delivery: { "type": "ai_credit", "trigger": "threshold", "threshold": 90, "conversation": "3f9a0c1b2d4e", "first": false }` on **every** delivery. `trigger` tells the two kinds of notice apart: `"threshold"` for a threshold notice, or `"little_left"` for the "little left" notice, whose `threshold` is `null` (for example `{ "type": "timeout", "trigger": "little_left", "threshold": null, "conversation": "3f9a0c1b2d4e", "first": true }`). `conversation` is the first 12 hex characters of the conversation key: an opaque per-run identifier, comparable only between records of the same run, that does not reveal prompt content (`null` in two cases: (a) a Responses request that continues a stored response, which shares one entry and receives each notice once per run; (b) an eligible request whose opening cannot be keyed, such as Responses input that starts with a `reasoning` item, which uses run-level state), and `first` is `true` on the run's first delivery of the notice (for a threshold notice, the record that also carries `steering`).

These let consumers audit which conversations heard which notice by request ID without recording prompt content.

Every notice, threshold or "little left", states the facts first, computed when the notice is added to a request, then one line about what to do. The line is the same for every conversation, and each agent reads it according to its own role; the proxy does not try to work out which conversation is the main agent. For example:

```
[AWF AI CREDIT WARNING] 247 of 300 AI credits are used; at the current rate about 12 more model requests fit. If you are responsible for this workflow's final output, stop the remaining work and submit it now with what you have. Otherwise, finish your current step and return what you have to the agent that started you.
[AWF TIME WARNING] 16 of 20 minutes have passed; about 4 minutes remain. If you are responsible for this workflow's final output, stop the remaining work and submit it now with what you have. Otherwise, finish your current step and return what you have to the agent that started you.
```

- **AI credits**: credits used and the ceiling, to about three significant digits of the ceiling (as many decimal places as that needs, so very small ceilings such as 0.0000001 keep meaningful values). Credits used are rounded up and the ceiling down, so a notice never overstates what is left (299.7 of 300 reads `300 of 300`). "About N more model requests" is the remaining credits divided by the average cost of the run's 10 most recent priced model requests (routing-classifier requests are excluded), rounded down; below one it reads "less than one more model request fits". With no recent request cost, the estimate is left out (`247 of 300 AI credits are used.`).
- **Time**: whole minutes passed (rounded down) and minutes remaining (rounded; "less than a minute remains" under one minute).

The wording and the triggers are fixed in AWF and are not configurable. Workflow-specific guidance, such as which tool publishes the results, belongs in the workflow's prompt.

Injection is protocol-aware and preserves caller content and tool exchanges. The notice is always added at the end of the conversation, after the last tool result; the top-level system prompt, instructions, tools, and earlier items are never changed, so the prompt-cache prefix (and any cache breakpoint on the last existing block, whether placed by the harness or by `AWF_ANTHROPIC_AUTO_CACHE`) is preserved:

| Request format | Injection mechanism |
|---------------|---------------------|
| OpenAI / Copilot Chat Completions | Appends a final `user` message after the last (tool) message; it stays the final `input` item when translated to Responses |
| OpenAI / Copilot Responses | Appends one final `developer` message item to `input` after all existing items, preserving `instructions`, tools, existing input/tool history, and stream fields; string input becomes a user message followed by the notice |
| Anthropic / Copilot Messages | Appends a text block to the final user message, after its `tool_result` blocks; `system` is unchanged |
| Gemini | Appends a text part to the final user turn, after its function responses; `systemInstruction` is unchanged |

For Messages, Chat Completions and Gemini, requests whose conversation is empty or ends in an assistant/model turn (such as an assistant prefill) are left unchanged and the warning stays pending.

Known limitation: on Anthropic models older than Claude Opus 4.5 (for example Sonnet 4.5 and Haiku 4.5) with extended thinking, a text block in the final user message starts a new assistant loop and Anthropic strips earlier thinking blocks, so the notice request misses the message-prefix cache once (no worse than the previous system-prompt placement). The next request is tool-result-only again and reads the cache normally. Claude Opus 4.5 and later keep earlier thinking blocks by default and are unaffected; AWF does not apply model-specific handling.

`/reflect` exposes AI-credit `thresholds_crossed`, `thresholds_pending` (threshold percentages only) and `little_left_triggered`, and runtime deadline state at `time_steering` (`started_at_ms`, `deadline_at_ms`, `percent_elapsed`, and the same threshold and `little_left_triggered` fields).

### Introspection

Query the `/reflect` endpoint on any provider port to see the current AI-credit state:

```bash
curl http://172.30.0.30:10000/reflect
```

The response includes:

```json
{
  "ai_credits": {
    "total": 0.234567,
    "max_ai_credits": 25,
    "effective_max_ai_credits": 25,
    "percent_used": 0.94,
    "thresholds_crossed": [],
    "thresholds_pending": []
  }
}
```

## Max-runs limit

The API proxy can enforce an absolute **maximum number of LLM invocations** per run. When enabled, each successful upstream LLM response increments a counter, and further requests are rejected once the limit is reached.

### Configuration

Set in the AWF config file (not available as a CLI flag):

```json
{
  "apiProxy": {
    "maxTurns": 50
  }
}
```

### Enforcement

Before forwarding each request to the upstream provider, the proxy checks the invocation counter:

- **Under limit**: Request is forwarded normally.
- **Limit reached or exceeded**: Request is rejected immediately with:
  - **HTTP `403 Forbidden`**
  - **Error body**:

    ```json
    {
      "error": {
        "type": "max_runs_exceeded",
        "message": "Maximum LLM invocations exceeded (50 / 50): the shared per-run max-turns budget, including sub-agents, is exhausted. For gh-aw workflows, increase max-turns in workflow frontmatter and recompile; retrying within this run cannot restore the budget.",
        "invocation_count": 50,
        "max_runs": 50
      }
    }
    ```

WebSocket upgrade requests are also rejected with `403` when the limit is reached.

:::caution
Once the limit is reached, **all subsequent requests in the run are rejected**. The counter is not recoverable within a single run.
:::

### Introspection

The `/reflect` endpoint exposes the current max-runs state under the `runs` key:

```json
{
  "runs": {
    "enabled": true,
    "max_runs": 50,
    "invocation_count": 23,
    "remaining_runs": 27
  }
}
```

When `maxTurns` is not configured, `enabled` is `false` and `max_runs`/`remaining_runs` are `null`.

### Detecting the limit

```javascript
if (response.status === 403) {
  const body = await response.json();
  if (body.error?.type === 'max_runs_exceeded') {
    console.log(`Run limit exceeded: ${body.error.invocation_count} / ${body.error.max_runs}`);
  }
}
```

## Max-permission-denied limit

The API proxy can enforce a **maximum number of upstream permission-denied (401/403) responses** per run. When enabled, each upstream 401 or 403 response increments a counter, and all further requests are rejected once the threshold is reached. This stops the run early when API credentials are misconfigured or missing, preventing the agent from burning tokens retrying a broken setup.

### Configuration

Set in the AWF config file (not available as a CLI flag):

```json
{
  "apiProxy": {
    "maxPermissionDenied": 3
  }
}
```

When `maxPermissionDenied` is not set, the guard is disabled and permission errors are not counted.

### Enforcement

Before forwarding each request to the upstream provider, the proxy checks the permission-denied counter:

- **Under limit**: Request is forwarded normally.
- **Limit reached or exceeded**: Request is rejected immediately with:
  - **HTTP `403 Forbidden`**
  - **Error body**:

    ```json
    {
      "error": {
        "type": "permission_denied_limit_exceeded",
        "message": "Permission denied limit exceeded (3 / 3). The run has been stopped due to repeated permission errors — check that all API keys and tokens are correctly configured.",
        "denied_count": 3,
        "max_permission_denied": 3
      }
    }
    ```

WebSocket upgrade requests are also rejected with `403` when the limit is reached.

:::caution
Once the limit is reached, **all subsequent requests in the run are rejected**. Check that all provider API keys and tokens are correctly configured before increasing this limit.
:::

### Introspection

The `/reflect` endpoint exposes the current permission-denied guard state under the `permission_denied` key:

```json
{
  "permission_denied": {
    "enabled": true,
    "max_permission_denied": 3,
    "denied_count": 1
  }
}
```

When `maxPermissionDenied` is not configured, `enabled` is `false` and `max_permission_denied` is `null`.

### Detecting the limit

```javascript
if (response.status === 403) {
  const body = await response.json();
  if (body.error?.type === 'permission_denied_limit_exceeded') {
    console.log(`Permission denied limit exceeded: ${body.error.denied_count} / ${body.error.max_permission_denied}`);
  }
}
```

## Model multiplier cap

The api-proxy can hard-cap the model cost multiplier on every request. When a request targets a model whose resolved multiplier exceeds the configured cap, the proxy rejects the request immediately before contacting the upstream provider.

This guards against unexpected pricing spikes caused by model routing changes — for example, an alias or fallback resolving to a much more expensive model than intended.

### Configuration

Set `apiProxy.maxModelMultiplierCap` in the AWF config file, or use the `--max-model-multiplier-cap` CLI flag:

```yaml
apiProxy:
  maxModelMultiplierCap: 5       # reject requests for models with multiplier > 5
  modelMultipliers:
    claude-opus-4.7: 27
    gpt-4o: 2
    gpt-4.1-mini: 0.5
```

Or from the command line:

```bash
awf --max-model-multiplier-cap 5 --max-model-multiplier claude-opus-4.7:27,gpt-4o:2 ...
```

### Enforcement

Before forwarding each POST/PUT/PATCH request, the proxy resolves the model's multiplier using the configured exact match, longest-prefix match, and default. If the resolved multiplier exceeds the cap:

- **HTTP `400 Bad Request`**
- **Error body**:

  ```json
  {
    "error": {
      "type": "model_multiplier_cap_exceeded",
      "message": "Model multiplier cap exceeded: model \"claude-opus-4.7\" has multiplier 27 which exceeds the configured maximum of 5.",
      "model": "claude-opus-4.7",
      "model_multiplier": 27,
      "max_model_multiplier": 5
    }
  }
  ```

### Detecting the rejection

```javascript
if (response.status === 400) {
  const body = await response.json();
  if (body.error?.type === 'model_multiplier_cap_exceeded') {
    console.log(`Model blocked: ${body.error.model} (multiplier ${body.error.model_multiplier} > cap ${body.error.max_model_multiplier})`);
  }
}
```

## OpenTelemetry distributed tracing

The api-proxy sidecar emits one [OpenTelemetry](https://opentelemetry.io/) CLIENT span per
proxied LLM API request. Spans carry GenAI semantic-convention attributes (token usage, model,
provider) and are automatically attached as children of the parent workflow trace, enabling
end-to-end distributed tracing from the GitHub Actions workflow through the api-proxy to the
LLM provider.

### Activation

Network export is **opt-in** and activated by `OTEL_EXPORTER_OTLP_ENDPOINT`.
When the variable is absent, the api-proxy uses a best-effort local NDJSON fallback file
(`/var/log/api-proxy/otel.jsonl`) and emits no OTLP network traffic.

| Mode | When | Behaviour |
|------|------|-----------|
| **OTLP/HTTP export** | `OTEL_EXPORTER_OTLP_ENDPOINT` is set | Spans exported via HTTP POST routed through Squid; trusted sidecar traffic is exempt from domain ACLs. |
| **File fallback** | Endpoint not set | Spans appended as NDJSON to `/var/log/api-proxy/otel.jsonl`. |

### Environment variables

The following variables are automatically forwarded from the host into the api-proxy container
by AWF. You do **not** need to pass them explicitly.

| Variable | Required | Description |
|----------|----------|-------------|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | No | OTLP/HTTP collector URL (e.g. `https://otel.example.com:4318`). Activates network export. Must be in the Squid allowlist. |
| `OTEL_EXPORTER_OTLP_HEADERS` | No | Comma-separated `key=value` auth headers (e.g. `Authorization=******`). |
| `OTEL_SERVICE_NAME` | No | Service name tag on spans. Defaults to `awf-api-proxy`. |
| `GITHUB_AW_OTEL_TRACE_ID` | No | W3C trace-id of the parent workflow trace. Spans become children of this trace. |
| `GITHUB_AW_OTEL_PARENT_SPAN_ID` | No | W3C span-id of the parent workflow span. |

### Span design

Each proxied request produces a single span:

| Field | Value |
|-------|-------|
| **Name** | `api_proxy.{provider}.request` |
| **Kind** | `CLIENT` |
| **Parent** | Constructed from `GITHUB_AW_OTEL_TRACE_ID` + `GITHUB_AW_OTEL_PARENT_SPAN_ID` |

#### Span attributes (GenAI semantic conventions)

| Attribute | Source |
|-----------|--------|
| `gen_ai.system` | Provider name (`openai`, `anthropic`, `copilot`, …) |
| `gen_ai.response.model` | Model from response |
| `gen_ai.usage.input_tokens` | From token tracker |
| `gen_ai.usage.output_tokens` | From token tracker |
| `awf.cached_read` | Cache-read tokens (Anthropic prompt cache) |
| `awf.cached_write` | Cache-write tokens (Anthropic prompt cache) |
| `awf.reasoning` | Reasoning/thinking tokens |
| `http.request.method` | `GET` / `POST` |
| `http.response.status_code` | Upstream HTTP status |
| `url.path` | Request path |
| `awf.request_id` | Internal request UUID |
| `awf.streaming` | `true` when response is `text/event-stream` |
| `awf.provider` | Provider name |

#### Span events

| Event | When emitted |
|-------|-------------|
| `gen_ai.usage` | At span end; attributes mirror the token-usage attributes above |
| `exception` | On upstream or proxy errors |

### Proxy routing for OTLP export

OTLP/HTTP exports are routed through the Squid proxy (`HTTPS_PROXY` / `HTTP_PROXY`), but
the trusted sidecar bypasses domain ACLs. You can still list the collector hostname to
document the intended agent network policy:

```yaml
# awf-config.yml
allowDomains:
  - otel.example.com
```

### Integration with gh-aw workflows

If your workflow uses the `observability.otlp` frontmatter block, gh-aw automatically sets
`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`,
`GITHUB_AW_OTEL_TRACE_ID`, and `GITHUB_AW_OTEL_PARENT_SPAN_ID`. AWF forwards all of these
into the api-proxy container, so no extra configuration is needed.

## Copilot Wire API Translation

The Copilot proxy endpoint (port 10002) automatically translates requests between GitHub Copilot's two wire APIs based on model support:

- **Responses API** (`/responses`) — supports reasoning efforts and advanced features like streaming reasoning tokens
- **Chat Completions API** (`/chat/completions`) — standard Chat Completions format

### How it works

When a Copilot model supports only one wire API but a request arrives for the other, the proxy transparently translates the request:

1. **Detection**: The proxy checks the requested model's advertised endpoint support and preserves the client's endpoint when supported (or when support is unknown)
2. **Translation**: If the model only supports the other wire API, the request body, headers, and endpoint are transformed only if the request's features can be preserved
3. **Upstream dispatch**: The translated request is sent to the correct upstream endpoint
4. **Response mapping**: Response tokens and usage are mapped back to the original wire API format

If Copilot returns `model "..." is not accessible via the ... endpoint`, the
proxy tries the other wire API once for the **same model**, provided the request
can be translated without dropping features. This handles missing or stale
endpoint metadata. If translation is incompatible or the other endpoint also
rejects the model, the proxy can try a compatible policy-permitted model from
the discovered catalogue (or an explicitly configured alias/fallback candidate).
If no candidate can preserve the request, it returns an actionable error;
endpoint recovery never drops features.

### Supported features

Wire API translation handles:
- Message format normalization (roles, content types, tool calls)
- Reasoning effort translation (`reasoning_effort` ↔ `reasoning.effort`)
- Streaming and non-streaming responses
- Error propagation with proper HTTP status codes

### Observability

The model-routing audit log (`model-routing.jsonl`) tracks wire API translation:

- `requested_endpoint` — the wire API the client requested
- `upstream_endpoint` — the wire API actually used (differs when translation occurred)
- When translation happens, telemetry includes both endpoints so you can identify:
  - Which models triggered translation
  - Request patterns that benefited from fallback endpoints

Example log entries:

```json
{"event":"model_routing","stage":"request","requested_endpoint":"/responses","upstream_endpoint":"/chat/completions","routed":"as_selected"}
```

### Limitations of wire API translation

- **Unsupported features** return HTTP 400 with a `WireApiCompatibilityError` if a request includes features that cannot be translated between wire APIs
- **Reasoning effort is required** when translating to Responses API, but optional when translating to Chat Completions
- **Custom tool definitions** (`tools[custom]`) are preserved when the client's
  endpoint is supported, but cannot generally translate between the two APIs.
  Choose a model supporting that endpoint, or use function tools supported by
  both APIs. The existing Responses `apply_patch` compatibility adapter remains
  supported; this does not imply support for arbitrary freeform custom tools.

## Limitations

- **Cursor native token accounting is unsupported when no recognized usage is observable**:
  routing `apiProxy.targets.openai.host` to `api2.cursor.sh` can successfully
  proxy `/agent.v1.AgentService/RunSSE` without producing token records.
  The native protocol is not an OpenAI completion protocol merely because it
  uses the OpenAI route or advertises `text/event-stream`.
  Third-party [interoperability implementations](https://github.com/leookun/cursor-byok)
  describe optional turn-ended counts and Connect-framed protobuf messages,
  but these do not verify authoritative counts or executed-model metadata for
  Cursor CLI `2026.07.20-8cc9c0b`. The reported smoke run did not capture the raw
  response. Cursor's [official SDK contract](https://raw.githubusercontent.com/cursor/sdk-bridge/main/proto/sdk/v1/sdk_agent_service.proto)
  exposes cloud usage through a different service, not native RunSSE; AWF does
  not assume those contracts are interchangeable.
  Until a native usage contract is verified, a 2xx RunSSE stream without
  recognized usage emits `TRACK_END` with `result: "unsupported_accounting"`,
  `protocol: "cursor-runsse"`, `reason: "native_usage_contract_unverified"`,
  `provider`, `path`, `status`, and `streaming: true` in the always-on
  `token-tracker-audit.jsonl`, plus a `token_track_unsupported_accounting`
  warning. Consumers must inspect these records rather than interpret an empty
  `token-usage.jsonl` as zero cost or an emitter failure. Match the native
  `path` and `streaming: true`, not just `rid`: BidiAppend calls can reuse the
  request ID and have their own `no_usage` result.
  No zero-token record or byte-derived estimate is written. Effective-token
  and AI-credit budgets cannot account for these responses, so their totals
  are incomplete and must not be relied on as spending limits for this
  protocol. Recognized OpenAI, Anthropic, and Gemini usage continues through
  normal accounting. Inference routing and authentication are unchanged.
- Keys must be set as environment variables (not file-based)
- No request/response logging (by design, for security)
- **AWS Bedrock OIDC signs HTTP requests only**: WebSocket upgrades are rejected, and the signing target is restricted to the exact regional Bedrock Runtime hostname. See [OIDC Authentication > AWS Bedrock](#aws-bedrock).
- **Vertex AI OpenAI-compatible endpoints still need explicit OpenAI routing**: native Gemini CLI Vertex mode uses port 10004 with GCP WIF, but OpenAI-compatible Vertex endpoints use port 10000 and require `OPENAI_API_TARGET`/`OPENAI_API_BASE_PATH` — see [OIDC Authentication > GCP Vertex AI](#gcp-vertex-ai).
- **GitHub Copilot Business tier target is never auto-derived**: set `COPILOT_API_TARGET=api.business.githubcopilot.com` explicitly (or `--copilot-api-target`); it is not inferred from `GITHUB_SERVER_URL`.

## Related documentation

- [Authentication Architecture](./authentication-architecture.md) — detailed credential isolation internals
- [Auth Matrix](./auth-matrix.md) — per-provider auth combination reference (static keys, OIDC, custom headers)
- [Security](./security.md) — overall security model
- [Environment Variables](./environment.md) — environment variable configuration
- [Troubleshooting](./troubleshooting.md) — common issues and solutions
- [Architecture](./architecture.md) — overall system architecture
