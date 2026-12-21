# ADR 0004: Model information management

## Status

Proposed for implementation planning. This ADR defines the target model
information contract and migration constraints. Existing allowlists, pricing
tables, mappings, runtime catalogues, and reflection fields remain supported
until generated replacements reach behavioral parity and their consumers
migrate.

## Context

AWF needs model information for several independent decisions:

- validating a requested Copilot model before containers start;
- identifying retired models and suggesting replacements;
- discovering models available from configured providers;
- resolving aliases and fallback candidates;
- enforcing allowed and disallowed model policies;
- calculating and limiting AI-credit usage;
- selecting reasoning effort and context-aware routing candidates;
- selecting a compatible wire API;
- deciding whether a request can be translated without losing features;
- exposing model information through `/reflect`, `models.json`, logs, and
  diagnostics; and
- maintaining documentation and generated container assets.

Downstream consumers include `gh-aw`, which maintains models.dev-derived
`models.json` copies for AIC estimates, and gh-aw-router-training, which needs
pricing and reasoning-effort facts. They are planned consumers of the generated
export or package API, not independent sources of model facts.

These facts are currently distributed across:

- `src/copilot-model.ts`;
- `src/copilot-model-catalog-sync.test.ts`;
- `containers/api-proxy/ai-credits-pricing.js`;
- `containers/api-proxy/models.dev.catalog.json`;
- `containers/api-proxy/provider-pricing-overlays.js`;
- `containers/api-proxy/runtime-model-catalog.js`;
- `docs/model-api-mapping.json`;
- `containers/api-proxy/model-api-mapping.json`;
- routing and reasoning validation modules;
- hard-coded wire compatibility code; and
- model-related reflection and persisted-snapshot projections.

These sources evolved to solve concrete failures, but they do not share one
identity scheme, schema, normalization function, provenance model, precedence
contract, or generation pipeline. Adding or retiring a model can require edits
to an allowlist, pricing table, retirement guard, endpoint mapping, packaged
mapping copy, tests, documentation, and updater workflow. Pairwise sync tests
and explicit exclusion sets reduce drift but have become a second, implicit
catalogue.

The same model string is normalized differently by host validation, curated
pricing, operator overlays, runtime metadata, and the bundled `models.dev`
catalogue. Provider identity is removed by several pricing paths, so equivalent
slugs from different providers can collide. Family wildcard rules can
accidentally cover specialized variants unless every consumer implements the
same specificity behavior.

Pricing has several legitimate authority levels:

1. operator deployment overlays;
2. live provider metadata;
3. reviewed maintained prices;
4. imported third-party prices;
5. dynamic-selector or unknown-model policy fallbacks.

The current implementation resolves these levels, but static prices generally
lack source, channel, effective dates, confidence, and field-level provenance.
Incomplete live tariffs can be merged with lower-priority values while retaining
only a single source label. Some missing cache-read prices are inferred as ten
percent of input cost without distinguishing estimates from published prices.
Promotions can be observed but are not modeled as effective tariffs.

Reasoning effort is represented by live provider fields, maintained routing
metadata, endpoint-specific request fields, and hard-coded router enums.
Routing and request validation do not consume one resolved capability record.
Unknown future effort values can be discarded rather than preserved as
provider observations.

API compatibility is represented primarily as endpoint availability.
Feature-preserving request translation remains hard-coded. Endpoint support
alone does not answer whether a model supports function tools, hosted tools,
parallel calls, strict JSON Schema, image/audio/file input, stateful fields,
reasoning summaries, cache controls, or lossless translation between protocols.

The model API mapping updater can change only the documentation copy, while
production packages a second copy and CI requires them to remain identical.
Recent updates have therefore needed follow-up synchronization changes.

Current coverage issues make these design gaps concrete:

- #10029 identifies current Copilot models missing reviewed fallback pricing or
  host-side availability, including prices with long-context thresholds and an
  expiring promotional tariff.
- #10030 identifies incomplete reasoning-effort and context metadata, including
  exact model revisions that differ from their broader family.
- #10032 establishes characterization tests as the first implementation step
  so the redesign does not unintentionally change existing behavior.

AWF needs a principled subsystem that can absorb these and future model changes
without continuing the synchronized-table pattern.

## Decision

AWF will introduce one versioned, provider-qualified model information
subsystem. Maintained records, imported snapshots, operator overlays, central
catalogue updates, and runtime observations will use schema-validated inputs
and compile or resolve into one normalized record model.

Existing consumers will migrate to generated projections or a shared resolver.
No consumer may become a new independent source of model facts.

The subsystem has these architectural parts:

1. a versioned canonical schema;
2. one provider-qualified identity and matching implementation;
3. reviewed maintained source records;
4. governed imported snapshots;
5. validated operator overlays, including workflow-defined model entries;
6. the existing configured pricing catalogue, configurable central catalogue
   refresh, and normalized runtime observations;
7. field-level merge, precedence, freshness, and provenance;
8. deterministic generated projections for existing consumers;
9. versioned runtime and offline export contracts; and
10. one maintenance and update pipeline.

The migration is incremental. Existing behavior remains authoritative until a
new projection or resolver has characterization coverage and parity. High-risk
pricing, reasoning, and compatibility migrations use shadow comparison before
the new result controls a request.

## Architectural invariants

### Provider-qualified identity

Every exact model record has a stable key:

```text
<provider>/<provider-model-id>
```

The provider is part of identity. `copilot/gpt-x` and `openai/gpt-x` are
different records even when their displayed model IDs match. They can have
different availability, prices, context limits, endpoint support, lifecycle,
and compatibility.

Each record preserves:

- the raw provider model ID;
- the normalized lookup form;
- provider-scoped aliases;
- family membership;
- optional dated or deployment variants; and
- lifecycle status.

Normalization MUST NOT erase provider identity. Date suffix removal, separator
equivalence, query-parameter handling, provider-prefix handling, and family
matching are explicit match policies rather than unconditional string
rewrites.

Exact model records and family rules are separate concepts. A family rule
cannot make a model deployable or available. Exact records override family
defaults through deterministic specificity, not file order.

The compiler rejects:

- duplicate exact keys;
- ambiguous aliases in the same scope;
- unresolved replacements;
- equal-specificity overlapping rules with different values; and
- a family rule that unintentionally captures a declared exception.

Specialized variants such as `gpt-5.6-cyber`, `gpt-5.5-pro`, and
`claude-mythos-preview` MUST be able to exclude or refine broader family
capabilities.

### Unknown is not unsupported

Capability values use explicit states:

- `supported`;
- `unsupported`;
- `unknown`; and
- `conditional` where a documented condition exists.

Missing provider data becomes `unknown`, not `unsupported`. An explicit
provider value may establish `unsupported`. Maintained data may fill a missing
runtime field when its provider, channel, exact model scope, source, and
freshness satisfy the resolver policy.

Consumers fail closed when a safety-sensitive decision requires a known value.
They expose an incomplete-data reason rather than silently inventing support.

### Source and projection separation

Human-reviewed source records and governed imported snapshots are authoring
inputs. Files consumed by the host, API proxy, documentation, and container
build are generated projections.

Generated projections are deterministic, sorted, schema-versioned where
externally consumed, and checked for staleness in CI. Contributors do not edit
them directly.

The documentation and packaged model API mappings are generated from the same
source. Their current byte-for-byte sync test is replaced by compiler and
stale-output checks once generation is active.

## Canonical record requirements

A canonical exact-model record contains the following logical groups. The
concrete JSON Schema may split these into reusable definitions.

### Identity and lifecycle

- schema version;
- provider-qualified key;
- provider;
- raw provider ID;
- family;
- aliases with scope and match policy;
- lifecycle status such as active, preview, restricted, retired, or removed;
- replacement key or explicit no-replacement marker;
- availability channels such as native API, Copilot API, Copilot CLI, BYOK, or
  internal;
- picker visibility where the provider exposes it; and
- model type, such as completion, embedding, reranker, or other.

Availability and lifecycle are channel-specific when necessary. A model priced
for BYOK is not thereby a valid Copilot CLI completion model.

### Coding tier and release date

Three model-level facts order models that are already eligible when the router
cannot choose (github/gh-aw#80508). They never make a model eligible or keep one
out, and a model missing any of them still runs.

They live in `shared/model-information/sources/coding-tiers.json`, one entry per
normalized lookup ID such as `gpt-5-3-codex`, so one entry covers every provider
spelling of the same model. They are deliberately outside the canonical record
schema: every released catalogue reader rejects published snapshots whose schema
hash changes, so adding these fields to `schema.v1.json` would cut released AWF
versions off central updates. The compiler validates the file, includes it in
the catalogue revision, and projects it to
`containers/api-proxy/model-information.coding-tiers.generated.json`. The
routing fallback is the only reader; the projection never reaches `/reflect`,
`schema.v1.json`, or the published snapshots.

Each entry has:

- `lookupId`;
- `codingTier`: `standard`, `premium`, `lightweight` or `none`;
- `releaseDate`: the day of the model's first official announcement, as
  `YYYY-MM-DD`, no later than the file's review date, which itself can't be in
  the future;
- `vendor`: the model developer's lowercase hyphen-separated provider name
  matching the Provider column on GitHub's supported models page (for example
  `openai`, `anthropic`, `google`, `microsoft`, `moonshot-ai`, `xai`) or the
  developer's official documentation. It must come from evidence whose quote
  names the developer or whose URL is the developer's own official site, never
  inferred from the model ID. A vendor-only entry is allowed; omit `vendor` if
  no official source names a developer. Vendor only orders already eligible
  models within a tier; and
- `evidence`: one or more `url` and `quote` pairs from official vendor or GitHub
  sources that support the tier, date, and vendor.

Label the tier by how the vendor positions the model's product line, not by how
good or cheap the model looks today, so tiers stay stable as models improve.

| Tier | Meaning | Recognize it by |
| --- | --- | --- |
| `standard` | A capable everyday coding model: the middle of the pack and the safe first choice when nothing is known about the task. Any coding line that is not clearly premium or lightweight, and any vendor's only coding line. | "Balanced", "everyday" or "general purpose" wording, the vendor's main unsuffixed line, or a line specialized for coding: Claude Sonnet; GPT Sol, Terra and Codex; Gemini 4 Neon; MAI Code; Grok; Kimi. |
| `premium` | The vendor's frontier line, placed above its everyday models for the hardest problems. | "Frontier", "most capable" or "flagship" wording for a line above an everyday line, or a Pro tier: Claude Opus, Fable and Mythos; GPT Astra; Gemini 4 Argon and Carbon. |
| `lightweight` | The vendor's fast, low-cost line for quick or simple work. It can still run an agent, so it comes last among coding models rather than being excluded. | "Fastest", "most cost-efficient", "small", "lightweight" or "Flash" wording, a mini or nano, or GitHub's "Fast help with simple or repetitive tasks" group: Claude Haiku; GPT Luna and nano; Gemini Flash and Hydrogen; MAI Code Flash. |
| `none` | Built for a job other than agentic coding, such as search, deep research, images, audio or realtime voice. | The vendor presents the line for that job. |

For cases the table does not settle:

- A variant that only changes speed, snapshot, context length or preview status
  keeps its base model's tier; a mini or nano is lightweight and a Pro is premium.
- Price, benchmark scores, measured speed and comparisons with newer or rival
  models are never inputs. A newer lightweight model that beats an older standard
  one stays lightweight.
- When a vendor repositions a line, re-grade every model in it. OpenAI's Sol line
  was the GPT-5.6 flagship but has been positioned as balanced since GPT-6 Astra,
  so every Sol model is `standard`.
- When the sources disagree or say nothing, omit that fact. An entry needs only
  one of the three, and performance comparisons never count as evidence.
- Models that can never enter an automatic pool, such as Decisions-only,
  embedding or picker-hidden models, need no entry.

The twice-daily Model source maintenance workflow proposes missing facts in its
existing reviewed PR. Each changed field cites a specific passage from an
approved capture; adding a release date must preserve the original tier evidence.
An unresolved fact appears in the run's incomplete report without a data-only
PR for the gap. A change to an existing tier is flagged for human review for
as long as it is pending, even if a later run also updates unrelated prices.
Retirement on Copilot stops reminders for that route without deleting its
historical facts. An exact Responses or Messages route on another provider can
still keep the same model in scope. When updating an open PR, the workflow
generates only the permitted data files using the current compiler. The required
tests and full projection check run against that data on the trusted checkout;
the workflow neither runs stale tests nor copies new code into the pending PR.
The agent reads the compiler and its dependencies from a read-only mount. If an
older PR contains tier edits without field-level evidence receipts, selection
stops before the agent runs so a reviewer can finish that PR without losing
its edits.

### Harness version constraints

Model records can declare channel-specific harness requirements:

- harness identifier, such as `copilot-cli`;
- minimum supported version and its version-comparison scheme;
- optional additional version-range restrictions;
- source, review time, and freshness; and
- an actionable incompatibility reason.

For example, a Sol model can require `copilot-cli` at or above a documented
minimum version. The actual floor is sourced and reviewed model data, not a
version guessed from the model name or hard-coded in a consumer.

AWF validates the version of the harness that will actually execute, including
the selected binary and execution environment, before launching the agent.
A host installation with a different version is not sufficient evidence.
Version comparison defines boundary and prerelease behavior. If an applicable
requirement exists, an unknown, unavailable, or unparsable harness version does
not satisfy it.

Explicit incompatible model requests fail with the model, harness, required
version, detected version or detection failure, and upgrade guidance. Routing,
dynamic selectors, and fallback selection exclude incompatible candidates
before dispatch and fail explicitly when no eligible candidate remains.
Runtime catalogue refreshes re-evaluate eligibility before subsequent dispatch;
they do not upgrade the harness or silently substitute a different model for an
explicit request.

These requirements are supported in maintained records, central catalogue
updates, and workflow/operator entries, and are exposed in resolved exports.
Model availability or native protocol support does not establish harness
compatibility.

### Limits and modalities

- context-window tokens;
- maximum output tokens;
- input modalities;
- output modalities;
- tokenizer or accounting family where relevant;
- limits conditioned on protocol, tier, or channel; and
- field provenance and freshness.

### Reasoning

- support state;
- raw provider effort values;
- router-selectable normalized effort values;
- default effort when documented;
- whether effort is optional, required, or forbidden;
- protocol-specific request field;
- provider-specific aliases or mappings;
- exact-model refinements over family defaults;
- effort-dependent limits or pricing references when applicable; and
- provenance.

Unknown provider effort strings MUST survive ingestion and export. A router
version that does not understand a value omits it from selectable choices and
reports an explicit non-selectable reason; it does not discard the observation.

Native OpenAI reasoning-effort facts (`routingPatterns`, `routing`, and
`routingEvidence`) are authored in `shared/model-information/sources/mapping.json`
and compiled into `containers/api-proxy/model-api-mapping.json` and
`docs/model-api-mapping.json` by `scripts/model-information/compile.cjs`.
Attribution is strictly exact-ID: `compile.cjs` rejects any native OpenAI
`routing` entry that omits `routingPatterns` or uses wildcard patterns, so
unreviewed sibling variants (such as `-pro`, `-cyber`, `-research`,
`-healthcare`, or `-decisions`) never inherit reasoning metadata. When a model
has verified exact-ID effort support without a verified context window,
`compile.cjs` allows `routing.contextWindowTokens` to be omitted rather than
forcing maintainers to invent a capacity; invalid supplied values still fail
compilation, and the router classifier continues to require an authoritative
positive integer context window separately. The twice-daily Model source
maintenance workflow maintains these facts from captured OpenAI documentation
(`openai-models`, `openai-responses`, `openai-reasoning`) with per-model quoted
evidence receipts and pending-PR checks, while keeping published v1 and v2
catalogue snapshots compatible with released AWF readers.

### Protocol and feature compatibility

Compatibility is represented per protocol, including:

- OpenAI Responses;
- OpenAI Chat Completions;
- Anthropic Messages;
- Gemini generate-content protocols where needed; and
- future versioned protocols.

For each protocol, the record distinguishes:

- native support;
- AWF-translatable support;
- lossy translation;
- unsupported; and
- unknown.

AWF translation support is additionally declared for each directed source and
target protocol pair, with per-feature conditions and the translator version or
capability revision. Responses-to-Chat support does not imply Chat-to-Responses
support. A model supporting both endpoints does not establish that either
translation preserves every feature. Routing and validation use the applicable
directed pair and actual request features.

Feature compatibility can include:

- function tools;
- hosted or built-in tools;
- parallel tool calls;
- strict JSON Schema;
- image, audio, video, and file input;
- streaming;
- usage reporting;
- developer and system roles;
- stateful response fields;
- reasoning summaries or encrypted reasoning content;
- cache controls;
- web search or fetch;
- structured output forms; and
- any feature that the AWF translators explicitly accept or reject.

Hard-coded translation logic remains the enforcement implementation until
migrated, but each rejection must eventually correspond to a declared feature
requirement. AWF continues to reject lossy translation rather than dropping
request fields.

Automatic selection on native providers (OpenAI and Anthropic), covering both
router-ranked selection and fallback, requires affirmative exact
`(provider, model ID, protocol)` evidence projected into `modelProtocols` from
canonical maintained records (`shared/model-information/sources/native-protocols.json`
and `shared/model-information/sources/decisions.json`). Neither family wildcard
patterns nor `routingPatterns` reasoning/context entries may grant endpoint
eligibility during automatic selection, and a model with an exact record for one
endpoint does not inherit additional endpoints from a matching family wildcard.
Each supported native agent protocol record (`chat_completions`, `responses`,
`messages`) also records per-endpoint `features.tool_calls` (`supported`,
`unsupported`, `conditional` with a required condition string, or `unknown`)
with reviewed provider provenance. Tool-using automatic launches (`POST
/select-model`, `apiProxy.routing`, and router fallback) and same-provider
automatic recovery admit tool calling on a native endpoint only when its exact
reviewed `features.tool_calls.state` is `supported` (failing closed for
`unsupported`, `conditional`, `unknown`, or absent facts), while plain requests
without tools and exact model pins continue to use protocol-level support.
Copilot's live `/models` endpoints never vouch for OpenAI or Anthropic native
APIs; each native provider's protocol and `features.tool_calls` facts come
solely from that provider's own official model documentation (`openai-models`,
`openai-responses`, `openai-reasoning` for OpenAI; `anthropic-models` for
Anthropic) and are kept current by the Model source maintenance workflow with
provider-scoped, exact-ID quoted-evidence checks. Family patterns in
`mapping.json` continue to resolve models that a workflow names explicitly
(`model: openai/...` or `model: anthropic/...`). Because these records use the
existing canonical `protocols[].features` field, `schema.v1.json` and published
v1 and v2 catalogue snapshots remain compatible with released AWF readers.

### Pricing

Pricing is provider- and channel-scoped. A tariff contains:

- currency;
- exact accounting unit;
- input price;
- cached-input price or explicit unavailability;
- cache-write price or explicit unavailability;
- output price;
- optional non-token charges;
- tier name;
- optional prompt-token threshold;
- effective start and end;
- promotion identifier where applicable;
- source and observation or review time;
- confidence, such as verified, imported, estimated, or policy fallback; and
- provenance for every component when a tariff is assembled from more than one
  source.

Maintained decimal prices are stored without binary floating-point loss and
converted to an exact internal unit for accounting.

The active Phase 5 arithmetic implementation uses bounded nonnegative rational
values through source normalization, unit/batch conversion, shared tariff
selection, token charges and per-model/process accumulation. Public rate views
remain Numbers with private exact companions; request/connection captures retain
both without serializing internal values. Maintained generated rates retain their
source decimal strings. Legacy numeric inputs preserve their available
`String(value)` representation only, never recovered source precision.

Six-place credit rounding is output-only, nearest with exact ties upward;
percent-used remains ceiling-clamped at two places. Budget/hard-cap and steering
comparisons use unrounded totals and exact limits, including sub-output-unit
charges. Thus `0.9999996` credits no longer exhausts a one-credit budget merely
because it displays as one. Existing logs, reflection, telemetry and environment
fields remain compatible output projections, not restartable exact ledgers.
Unsupported decimals, unsafe token counts, arithmetic bounds and nonrepresentable
outputs fail explicitly through sanitized pricing errors and subsequent dispatch
blocking, not approximation or lower-authority fallback. See
[exact-decimal accounting](../model-catalogue-publication.md#exact-decimal-accounting)
for limits, examples and provider-free distributed HTTP/WebSocket coverage.
This authoritative slice preserves source scopes and leaves #10295 and #10290
open. The bounded Copilot published-price maintenance slice in #11225 additionally
retains reviewed tariff intervals in the maintained fallback projection. Effective
starts are inclusive and ends exclusive, as in central-feed selection. Published
date-only promotion wording is retained with the reviewed boundary interpretation;
an unknown or ambiguous boundary must be reported rather than guessed. An expired
promotion without a verified successor follows ordinary lower-authority,
estimate or unpriced policy; it is not reused as a tariff or median donor.
This does not complete generalized tariff resolution or activate discovery discounts.

An omitted price is not automatically zero. An unavailable cache-write price is
different from a published zero-cost cache write.

Estimated cache-read prices remain permitted only when policy explicitly allows
them. They are labeled `estimated` and never presented as provider-published
pricing.

Reviewed promotional list-price tariffs are time-bounded data. They MUST include
an expiry or effective end and, where known, the successor tariff. A source-code
reminder is not an acceptable expiry mechanism. Runtime-advertised discounts are
informational observations only: discovery does not prove request-level
eligibility, so they MUST NOT reduce the effective tariff or `maxAiCredits`
accounting. Supporting request-level discounts in the future requires a
separately reviewed contract; discovery alone never makes a discount billable.

Long-context pricing is a first-class tariff selected by the same normalized
input-token semantics used for runtime provider pricing. Threshold boundaries
and tariff selection are covered by tests.

Dynamic selectors such as Copilot `auto`, unknown response models, and
conservative ceilings are policy tariffs, not ordinary model prices.

## Data layers and precedence

The subsystem uses five input layers. Workflow-defined entries are a
run-scoped form of operator overlay, not an independent authority level.

### Maintained base registry

Reviewed records owned by this repository define:

- supported channels;
- lifecycle and replacements;
- documented endpoint and capability facts;
- reviewed fallback pricing;
- exact reasoning and context metadata; and
- known exceptions to family defaults.

Maintained records are split into reviewable provider or family files. Every
fact group has source and review metadata.

### Imported snapshots

Third-party or generated inputs, including `models.dev`, are immutable snapshots
with adjacent metadata:

- source URL or repository;
- source revision;
- retrieval time;
- importer version;
- content hash;
- license or usage note;
- accepted and rejected record counts; and
- canonicalization collision report.

Imported data can supply lower-confidence pricing or capabilities according to
policy. It cannot establish first-party Copilot CLI availability, retirement,
or replacement.

AWF MUST use governed `models.dev` snapshots as the pricing fallback for
inference providers without native AWF pricing support, including configured
custom providers, when an applicable provider/model entry exists. This allows
accounting without requiring a maintained pricing table or native pricing
adapter for every inference provider. Higher-priority sources still win under
the field-level precedence contract.

Lookup preserves the `models.dev` provider identity and exact model scope,
using explicit provider mappings or aliases where necessary. A matching model
slug at a different provider is not a pricing match. Imported rates are
normalized to the canonical accounting unit and tariff structure, retaining
source revision, confidence, freshness, and per-component provenance.

Using imported pricing does not add provider execution support or establish
availability, harness compatibility, or wire compatibility. Missing or
inapplicable prices remain unresolved and use the explicit unpriceable-model
policy, never a silent zero price. Bundled snapshots and configured local or
mirrored sources support this fallback without requiring runtime access to
`models.dev`.

### Operator overlays

Operator configuration can define deployment-specific:

- model IDs and aliases;
- prices;
- compatibility restrictions;
- harness version requirements;
- availability;
- target protocol; and
- source labels.

New, explicitly versioned overlays are validated against the versioned overlay
schema at startup; unknown fields and invalid prices fail before requests are
accepted. Existing unversioned `apiProxy.providers` overlays retain their
currently supported open, models.dev-shaped input contract during migration and
are not subjected to strict unknown-field rejection. A compatibility reader
continues to interpret these overlays until they are translated or explicitly
migrated to the versioned format. Operator overlays have highest configured
authority within their declared provider, channel, and deployment scope.

#### Workflow-defined model entries

Phase 2 proposes that users define model entries in the YAML frontmatter of a
gh-aw workflow `.md` file. Entries would use a versioned model-overlay schema
to add custom models or override scoped facts, including pricing, reasoning,
limits, protocol compatibility, and harness version requirements. The gh-aw
compiler would validate and pass a structured payload through the AWF
configuration file for AWF to validate before accepting requests. Model
definitions must not be encoded in prompt text or passed through ad hoc
environment-variable conventions. This cross-repository handoff is **unresolved**
until gh-aw and AWF agree on verifiable schemas, version compatibility, and
conflict behavior; no frontmatter or config field names are settled here. See
the Phase 2 compatibility matrix under Gate 2.

When agreed and implemented, workflow entries have operator-overlay precedence
within their declared provider, channel, and deployment scope. The handoff must
define one unambiguous effective overlay: conflicting same-scope workflow and
operator entries fail validation unless their override order is explicitly
configured. Entries remain run-local, do not modify the bundled registry or
shared cache, and retain sanitized workflow provenance in reflection and
persisted exports. Overrides do not bypass model-policy, network, or harness
checks.

Before this feature ships, the compiler and AWF must agree on an overlay schema
version. A workflow using it with an older pinned AWF must fail explicitly as
unsupported rather than silently losing entries; existing workflows without
entries retain their current behavior. The exact handoff is a cross-repository
acceptance condition, not an established protocol.

### Existing configured pricing catalogue

`AWF_MODEL_PRICING_CATALOG` is an **existing** operator-configured, provider-scoped
pricing input with `schemaVersion: 1` (also configured via
`apiProxy.modelPricingCatalog`). It is not a downloaded central feed, a runtime
provider observation, or the proposed strict versioned overlay. Preserve its
current pricing authority **above** complete, fresh runtime pricing and its
existing schema/compatibility semantics during migration. A new strict schema
does not retroactively reject or reinterpret this configured format. Its
provider/model matching and pricing behavior are characterized in Phase 1; any
change to those semantics requires an explicit migration and parity review.

### Central catalogue updates

AWF can dynamically refresh pricing from a configurable central catalogue
without an AWF or container-image release. The versioned feed can also publish
model-to-harness version constraints. It uses the canonical pricing and harness
schemas; it does not introduce another normalization or accounting path.
Fetched data cannot by itself establish provider availability. This **new**
fetched feed is distinct from the existing configured
`AWF_MODEL_PRICING_CATALOG` and ranks **below** complete, fresh runtime provider
pricing, not above it.

AWF MUST assume that the default pricing feed is blocked or unreachable.
Reaching that endpoint is not a startup prerequisite when approved workflow,
operator, cached, or bundled pricing is available. AWF must not implicitly
allowlist the feed, relax egress policy, or retry through a different network
path to bypass a denial.

Users can replace the pricing source through direct AWF configuration; workflow
frontmatter selection depends on the unresolved gh-aw config handoff. Planned
sources include a configurable feed URL, such as an internal mirror, and an explicitly
configured local snapshot using the same versioned schema. The source
selection replaces the default endpoint; a failed custom source does not cause
AWF to contact the default feed or another unconfigured endpoint.

AWF configuration specifies the source, enabled/offline mode, bounded fetch
timeout, refresh interval, and maximum acceptable snapshot age. Source URLs and
local snapshot paths are explicit configuration, not destinations or paths
inferred from model metadata. Retrieval uses an approved transport and network
policy, validates the configured source and payload, and keeps authentication
material out of logs, cache metadata, and exports. Offline mode and local-only
sources perform no pricing-feed network requests.

Each snapshot includes schema version, catalogue revision, publication time,
effective dates, source provenance, and an integrity digest. Source
authentication is a separate requirement; a content digest alone does not
authenticate the publisher. Malformed, unsupported, or inconsistent updates
are rejected atomically with an explicit diagnostic, never partially applied.
The shared cache is partitioned by configured source and schema version so
changing pricing sources cannot reuse an unrelated source's last-known-good
snapshot.

When the feed is enabled, AWF resolves an initial snapshot or approved fallback
before price-dependent requests are accepted and refreshes at the configured
interval during long runs. A validated update becomes available atomically for
subsequent requests. Each request's accounting retains its resolved tariff,
effective time, revision, and provenance; refreshes do not retroactively reprice
recorded usage.

Network denials, timeouts, and rejected updates are expected operating
conditions, reported with the fallback used. They can retain a last-known-good
snapshot only within the configured age policy. Offline mode and expired or
absent caches use applicable workflow/operator pricing, explicit bundled or
conservative fallback policy, or fail closed when no approved price exists.
They do not silently treat an old snapshot as fresh.
Reflection and diagnostics expose the active source/revision, snapshot age,
refresh failure, and fallback reason without exposing credentials.

Central updates preserve reviewed promotion expiry and informational-only
treatment of runtime-advertised discounts. Workflow/operator overlays and the
existing configured pricing catalogue retain precedence. Downloaded updates
remain separate from reproducible checked-in projections and never rewrite
package assets.

### Runtime observations

Provider model-list responses can supply:

- current availability;
- picker state;
- capabilities;
- supported endpoints;
- reasoning efforts;
- limits;
- prices and pricing tiers;
- promotions;
- API version; and
- observation time.

Runtime observations are normalized without retaining or exporting arbitrary
raw provider payloads. Sanitized public and private routing projections are
explicit schema contracts.

Runtime provider facts have highest authority for current availability and
provider-published values when complete and fresh. A later incomplete response
does not silently erase a complete tariff, but retained data is subject to a
maximum age and is marked stale. Safety-sensitive consumers decide whether stale
data is acceptable under an explicit policy.
Provider-advertised promotions remain informational and do not override a
reviewed effective tariff.

## Field-level resolution

Precedence is resolved per field, not by replacing an entire record:

1. operator overlay within its declared scope;
2. existing configured `AWF_MODEL_PRICING_CATALOG` `schemaVersion: 1` for pricing
   within its configured scope;
3. complete, fresh runtime provider observation;
4. validated, fresh **fetched** central catalogue update within its declared
   scope;
5. reviewed maintained record;
6. governed imported snapshot;
7. explicit policy fallback.

The configured catalogue supplies pricing only, not provider availability or
other model capabilities. Where a higher source omits a compatible component,
the tariff-component merge rules below apply; a fetched feed never supersedes
an applicable configured price or complete fresh runtime price. Legacy
configured-catalogue and unversioned provider-overlay readers keep their
existing input semantics; strict unknown-field validation applies only to new,
explicitly versioned formats.

Availability may have a different safe fallback rule from pricing or
compatibility. The resolver therefore applies a policy per field group.

Pricing is merged one tier at a time. A higher-priority tier defines the
threshold and tariff scope; lower-priority sources may fill only components it
omits, never replace components it supplies. A tier completed from multiple
sources is labeled `assembled`, with provenance retained for every component.
This prevents a result from silently combining values from different tiers or
presenting an unpublished component combination as a single source tariff.
Runtime-advertised discounts are excluded from this merge and remain
informational as described above.

Component filling requires compatible provider, channel, deployment, currency,
accounting unit, prompt-token applicability, and effective-date scope. A shared
tier name alone is not a match. For example, a cache price applicable only
through 128k prompt tokens cannot fill a live tier extending to 200k for a 160k
request, nor can an expired promotional component fill a current tariff.
Without an applicable component, resolution remains incomplete or invokes an
explicit approved fallback; `assembled` provenance does not make an
incompatible component eligible.

Every resolved value retains:

- winning source;
- source-specific version or revision;
- observed or reviewed time;
- fallback sources considered;
- stale state;
- estimated state;
- exact scope; and
- optional conflict diagnostics.

If a runtime tariff contributes input and output prices while maintained data
contributes cache prices, the result carries provenance for each component. It
is not labeled only `provider`.

The resolver produces a stable resolution trace suitable for reflection, logs,
tests, and diagnostics without exposing secrets or arbitrary provider payloads.

## Concrete current coverage requirements

The initial maintained registry MUST represent the current gaps from issues
10029 and 10030 through canonical records, not additional handwritten exception
lists.

### Pricing and availability

The registry includes Copilot-channel availability and reviewed pricing for:

- Claude Opus 5.5;
- Claude Sonnet 5.5;
- GPT-6.1 Sol;
- Gemini 3.8 Flash;
- Grok 4.5;
- Grok 4.6; and
- Grok 4.7.

GPT-6.1 Sol and Grok 4.5/4.6/4.7 exercise long-context tariffs. Gemini 3.8
Flash exercises a promotional tariff with an effective end and successor rate.
Generated projections provide the host allowlist and any compatibility pricing
shape required during migration.

### Reasoning and context

The registry includes exact maintained records for:

- OpenAI GPT-5.4 Mini, GPT-5.5, GPT-5.6 Sol/Terra/Luna, GPT-6 Astra/Sol/Luna,
  and GPT-6.1 Sol;
- Anthropic Opus 5.5/5, Fable 5.1/5, Mythos 5.1/5, Sonnet 5.5/5, Opus 4.8/4.7,
  Opus 4.6, Sonnet 4.6, Haiku 5.5, and Mythos Preview.

Exact matching preserves at least these differences:

- `gpt-5.6-cyber` does not inherit general GPT-5.6 routing data;
- `gpt-5.5-pro` does not inherit general GPT-5.5 routing data;
- GPT-5.4 Mini has its own context window;
- Opus 4.7 and 4.8 support `xhigh`, while Opus 4.6 does not;
- Fable 5/5.1 and Mythos 5/5.1 support `xhigh`, while Mythos Preview does not;
- Haiku 5.5 has its own verified effort and context record; and
- broad endpoint-family mappings do not imply unverified routing capability.

## Generated projections

The compiler generates the smallest stable projection needed by each consumer.
Initial projections include:

- host-side Copilot model validation and suggestions;
- proxy-side retirement validation;
- curated pricing compatibility data;
- model API and routing mappings;
- public documentation mapping;
- static catalogue export;
- generated documentation tables; and
- manifests containing schema version, catalogue revision, and a reproducible
  static generation timestamp.

The host and API proxy may consume different projections, but both derive from
the same source records and identity rules.

Because the API proxy is CommonJS JavaScript and the host is TypeScript, JSON is
the interoperability format. Consumers do not reimplement canonicalization.

The catalogue revision is a deterministic digest of the normalized source
records, schema version, and compiler version. The static generation timestamp
is derived from versioned source metadata (the latest included review or import
timestamp), never the compiler's wall-clock time. Additive `/reflect` fields
reuse that static timestamp and report live observation times separately.
Optional build wall-clock timestamps are not included in checked-in projections.

CI validates source schemas, compiles projections, and fails when checked-in
generated files differ from compiler output.

## Runtime and offline exports

### Existing contracts

Current `/reflect`, `models.json`, logs, and validation messages remain
compatible during migration. They are gradually generated from resolved records
without changing field meaning.

### Additive `/reflect`

AWF will extend the existing `/reflect` response additively with a versioned
model-information section containing:

- schema version;
- static catalogue revision;
- generation time;
- runtime observation time;
- provider-qualified resolved model records;
- source and freshness summaries;
- routing-selectability reasons;
- model-to-harness constraints and detected compatibility;
- central catalogue revision, freshness, and refresh/fallback diagnostics;
- warnings for stale, estimated, incomplete, or conflicting information; and
- sanitized runtime provenance.

Each new exported value, including every pricing component, carries its source
and freshness state (for example, `estimated` or `stale`), so consumers need
not reconstruct those labels from a summary. A version on the new section
identifies its schema; existing `/reflect` fields keep their shape and meaning.
Consumers use the existing endpoint, treating the new section as optional on
older pinned AWF versions. There is no new endpoint or endpoint negotiation.

The default representation is compact. A detail mode may expose field-level
provenance when payload size requires separation.

Raw provider payloads, credentials, private headers, and unreviewed arbitrary
fields are never reflected.

### Persisted snapshots

AWF will version `models.json` or add a sibling `model-catalog.json`. Persisted
snapshots include schema and catalogue revisions so tooling can distinguish
static data from run-specific observations. The generated export or npm package
is the planned source for gh-aw's AIC `models.json` copies and
gh-aw-router-training's pricing and effort data; their consumers may switch at
Gate 7 after export compatibility and accounting-parity tests pass.

### CLI and package API

The CLI will eventually provide:

- `awf models list`;
- `awf models show`;
- `awf models export`;
- `awf models validate`;
- `awf models sources`; and
- optionally `awf models diff`.

The npm package will ship the generated static catalogue and read-only APIs for
identity, capabilities, and pricing. Runtime overlays remain run-local.

## Maintenance workflow

One model catalogue updater replaces endpoint-only and ad hoc update paths. It:

1. fetches approved provider documentation and provider model APIs;
2. imports third-party sources into governed snapshots;
3. proposes changes to maintained source records or imported snapshots;
4. runs schema validation and compilation;
5. includes every generated projection in the same pull request;
6. emits a machine-readable change report; and
7. applies review gates for high-impact changes.

For Copilot models, use GitHub's
[supported models reference](https://docs.github.com/en/copilot/reference/ai-models/supported-models)
as the authority for the currently supported-model list. Also review
[Copilot changelog announcements](https://github.blog/changelog/2026-09-18-upcoming-deprecation-of-selected-github-copilot-models-in-mid-october/)
for announced lifecycle changes that may precede updates to that reference,
including the [October 15, 2026 announcement](https://github.blog/changelog/2026-10-15-upcoming-deprecation-of-selected-github-copilot-models-in-mid-november/).
Treat an announcement as evidence for a reviewed, dated lifecycle change, not
as proof that a model is already unsupported: preserve the current support
status until the announced effective date and reconcile it with the supported
models reference and provider data. Record the sources and effective date so
conflicts or delayed changes are visible to reviewers.

On each scheduled run, the updater compares available live provider model data
with the maintained registry. It reports missing models, price changes beyond
the documented provider-specific rounding tolerance, and changed reasoning
efforts or limits. Drift findings propose reviewed source updates; they do not
silently promote runtime observations into maintained facts or make runtime
discounts billable.

After review and validation, the same canonical source pipeline can publish
versioned central catalogue snapshots. This distribution step is distinct from
provider discovery and does not bypass the update review gates.

The report identifies:

- added and removed models;
- lifecycle and replacement changes;
- channel availability changes;
- price and tariff changes;
- threshold and effective-date changes;
- promotion expiry;
- effort-set and context-limit changes;
- protocol and feature compatibility changes;
- harness minimum-version and version-range changes;
- source-confidence changes;
- stale or missing sources; and
- import collisions or rejected records.

Pricing decreases, retirement, compatibility contraction, source-confidence
downgrade, and source disappearance require explicit review.

The updater does not derive verified compatibility or reasoning support from
marketing prose. Uncertain facts are marked unverified or left unknown.

### Scheduled checked-in source upkeep

`.github/workflows/model-api-mapping-updater.md` runs twice daily (`every 12h`,
with a compiler-scattered UTC minute off the hour) and supports manual dispatch
on `main`. Scheduled start times are twelve hours apart; Actions may delay runs.
It captures the approved official documentation and
OpenRouter model API listed in
`scripts/model-information/maintenance-sources.json`, including exact response
hashes, retrieval times, source scopes and explicit import exclusions. Capture
artifacts and the Actions summary expose failed/missing sources and last
committed evidence; incomplete retrieval blocks proposals without erasing facts.
The agent proposes edits to canonical sources, with exact source quotations and
before/after hashes, rather than editing either generated API mapping.
Its shell allowlist names the specific maintenance/generation/test commands,
not unrestricted interpreters or package installers. Captures are produced in
a separate pre-agent job, which seals the manifest digest in an Actions job
output. Captured text is untrusted evidence, not an instruction source.
The pre-agent job joins model fact cards to pending coding-tier lookup IDs
in `context/pending-evidence.json`. Each ID has up to three non-overlapping
500-character windows from approved text captures. Empty or truncated results
do not prove absence. Batch IDs within 12 evidence-lookup calls, query each
ID once and report unresolved gaps rather than scanning by offset.

The canonical raw import remains the historically named
`containers/api-proxy/models.dev.catalog.json`. Its origin is not thereby
asserted to be models.dev. Reviewed pins live in
`shared/model-information/imported/legacy-models-dev.metadata.json`;
`node scripts/model-information/maintain.cjs refresh-import` can explicitly
replace both with an actually captured OpenRouter response and retrieval
metadata. Source namespaces do not establish native-provider billing or
deployability. Routing aliases (`~...`) and OpenRouter variable-price sentinels
are counted exclusions, never priced exact models. Other rejected records and
normalized collisions fail the refresh. A missing listing is an observation
requiring review, not proof of retirement. The API does not declare catalogue
or model licenses; the metadata records that unknown instead of inventing them.
The existing import schema projects only its four token-price components;
additional API pricing fields/overrides remain in the exact raw evidence and
impact report, not newly activated native-provider tariffs. An API envelope
with a count mismatch or an unfetched next page fails as incomplete coverage.
The bundled catalogue is already consumed by runtime fallback accounting;
the generated retirement projection is also an active guard input. Merging a
reviewed refresh can therefore change fallback prices, model lookup winners or
retirement handling. Reports separate backend-scoped fallback tariff changes
from historical bare-slug lookup observations; fallback rates affect budgets only
when that fallback is selected, while lookup observations are not budget-active
tariff changes. The gate runs the affected proxy consumer regressions. This does
not activate the staged maintained pricing projection or a new pricing/resolver
architecture.

The updater runs canonical generation, focused offline regressions and
`models:check`, and commits `shared/model-information/maintenance-report.json`
with exact field changes, captured evidence, import counts/exclusions and human
review gates alongside every affected projection. An independent read-only job
downloads the original captured evidence and the actual safe-output Git bundle.
It runs validation code, tests and npm configuration from a fresh trusted
workflow checkout, never from the agent-modified tree. The manifest must match
the pre-agent digest; matching hashes in an agent-edited manifest are not proof.
Every bundled commit is checked for data-only ownership and regular JSON file
modes, including intermediate commits later reverted. Receipts are reconstructed
from the bundled impact report, checked against original evidence and anchored
baselines, and only validated JSON is overlaid for deterministic projection
checks. Safe-output writes require this independent job to succeed. All
model-fact changes require human review. Prices use zero tolerance unless a
provider-specific tolerance is separately documented and reviewed; there is no
guessed rounding allowance. Quote/hash checks establish captured evidence, not
semantic truth: reviewers must verify scope and each claimed fact.
Model-array impact paths use exact-ID selectors rather than positional indices,
avoiding shuffle noise. Subsequent updates also include a cumulative source
diff against `main`, preserving the full pending PR impact.

Runs are serialized. An existing open maintenance PR is selected by exact title,
same-repository main base and reserved head prefix, then its branch is reused
through `push-to-pull-request-branch`. A separate read-only Actions job supplies
the selected number to both the agent and privileged safe-output configuration;
agent-supplied PR numbers cannot redirect a push to unrelated PRs. Target zero
blocks pushes when no maintenance PR exists. Multiple matching PRs fail visibly. A new
PR is created only when none is open, with a run-unique reserved branch. Equal
facts (including equal normalized imported prices despite formatting/order
changes) leave source captures, timestamps, reports and pending PRs untouched.
When all checks pass and sources are unchanged, unresolved individual model
facts stay unknown and are reported with `report_missing_data` alongside the
terminal `noop`; the validation summary still lists missing coding-tier facts.
Source/API layout changes, conflicting human edits, blocked reviews and failed
checks remain incomplete runs, not successful no-ops.

This updater is scheduled reviewed source upkeep only: no automatic merge,
runtime refresh/cache or activation of staged corrections. A separate ordinary
post-merge publisher still publishes automatically after a reviewed source PR
is merged to `main`, including the independent pricing export. It implements
the versioned distribution portion of Gate 8;
see [the producer contract and automation](../model-catalogue-publication.md).
The bounded runtime consumer now adds reviewed-source authentication, scoped
central pricing and automated producer/consumer publication checks; this does
not complete Gate 5 or all Gate 8 work. Workflow-created PRs use
the existing token/safe-output mechanism; GitHub may require maintainer action
to run CI for `GITHUB_TOKEN`-authored changes. No app/token provisioning or live
workflow dispatch is part of this implementation.

## Freshness and staleness

Each fact group has a policy-appropriate maximum age:

- current provider availability and picker state are run-local observations;
- runtime prices use a provider-specific freshness window;
- central catalogue snapshots use configured maximum ages and preserve
  component effective dates independently of fetch time;
- maintained compatibility is reviewed when provider documentation changes;
- imported fallback prices have an explicit snapshot age; and
- operator overlays remain valid until configuration changes or an optional
  expiry is reached.

Stale information is not silently current. Reflection and logs expose stale
state. Budget enforcement, routing, and validation each define whether stale
data can be used and fail closed when their policy requires fresh data.

## Security and reliability requirements

The redesign preserves existing safeguards and adds the following requirements:

- operator overlays outrank bundled defaults only within validated scope;
- live provider availability outranks maintained assumptions;
- routing fails closed when authoritative discovery is required and unavailable;
- custom or non-native provider targets do not inherit native-provider claims;
- model policy and picker exclusions apply before routing;
- harness requirements apply to explicit requests, routing, and fallbacks;
- central refresh is validated and atomic, with bounded stale-cache fallback;
- lossy wire translation is rejected rather than silently dropping features;
- AI-credit enforcement rejects unpriceable models when no approved fallback
  exists;
- dynamic selectors use conservative explicit policy tariffs when the concrete
  model is unavailable for accounting;
- public exports sanitize provider data; and
- invalid inputs, unknown fields in new strict formats, merge conflicts, and
  ambiguous identities produce explicit failures rather than success-shaped
  fallbacks, without retroactive rejection of existing open input formats.

The compiler and runtime resolver treat source data as untrusted input for
validation purposes. URLs within model metadata, notes, model IDs, aliases,
and provider payloads do not become executable code, filesystem paths,
request destinations, or credentials. Explicitly configured pricing-source
URLs or local snapshot paths are used only by the dedicated source loader under
explicit source configuration and applicable transport, network, and
file-access policies; feed records cannot redirect that loader.

## Validation and CI requirements

The implementation includes:

1. characterization tests for every existing canonicalizer and precedence path;
2. provider-prefix, separator, date-suffix, query, and case fixtures;
3. exact versus family-pattern collision tests;
4. supported, retired, mapped, priced, and excluded model fixtures;
5. pricing precedence, same-tier component filling, and assembled-tier provenance
   tests, including mismatched token ranges, effective dates, and units;
6. default, threshold, boundary, reviewed-promotion expiry, and successor-tariff
   tests, plus proof that runtime-advertised discounts never reduce
   `maxAiCredits` accounting;
7. exact reasoning-effort positive and negative fixtures;
8. unknown future effort round-trip tests;
9. routing and direct-request validation parity tests;
10. directed protocol-pair feature declarations, translator-version coverage,
    and translator rejection parity tests;
11. deterministic generation-revision and source-derived timestamp tests;
12. source-schema, strict **new** versioned-overlay/feed, legacy unversioned
    overlay and configured `AWF_MODEL_PRICING_CATALOG` `schemaVersion: 1`
    compatibility, and snapshot-metadata tests;
13. freshness and stale-fallback tests;
14. additive `/reflect` model-section version, unchanged existing fields,
    optional section on older pinned AWF, per-value provenance, and
    persisted-export contract tests;
15. recurring drift-check tests for missing models, price tolerance, efforts,
    and limits;
16. gh-aw and gh-aw-router-training export parity tests;
17. malformed, ambiguous, and unknown-field fail-closed tests;
18. after cross-repo handoff agreement, workflow frontmatter-to-AWF-config
    round-trip, duplicate/conflicting entry, overlay precedence,
    pricing-source replacement, provenance, and older-pinned-AWF
    unsupported-config tests;
19. central feed configuration, initial fetch, periodic refresh, atomic update,
    source-partitioned cache, schema rejection, network denial, timeout, offline,
    local-snapshot, expiry, and last-known-good/fail-closed tests, including
    blocked-feed startup with no cache and approved bundled pricing, zero
    network requests in offline/local-only mode, and no default-endpoint
    contact after source replacement;
20. central refresh accounting tests proving request-level tariff/revision
    consistency and no retroactive repricing;
21. harness version boundary, prerelease, missing/unparsable version,
    execution-environment detection, explicit-request rejection, and
    routing/fallback eligibility tests; and
22. `models.dev` pricing for providers without native pricing support, including
    exact provider/model matching, cross-provider collision rejection, unit and
    tariff normalization, higher-priority overrides, missing-price handling,
    provenance, and blocked-network operation.

The #10029 and #10030 cases are named fixtures. They do not disappear into broad
family tests.

## Implementation and rollout

Implementation follows these gates.

### Gate 1: Characterize current behavior

Add the issue 10032 characterization and drift coverage. If the immediate fixes
from issues 10029 and 10030 land first, the tests characterize the corrected
baseline. Otherwise the tests mark those cases as known gaps to close through
the catalogue.

Gate 1 handoff (baseline on this branch; these are observations, not the
target contract):

- `src/copilot-model.test.ts` freezes host exact allowlist validation,
  separator/case equivalence, retired replacement, and rejection of prefixes,
  dates, queries, family variants, and specialized variants.
  `src/copilot-model-catalog-sync.test.ts` inventories supported, curated-priced,
  fallback-priced, mapped, and explicitly excluded families; it fails with both
  mapping-copy paths if the documentation and packaged bytes diverge.
- Proxy characterization lives in
  `containers/api-proxy/model-metadata-characterization.test.js`, alongside
  existing model resolver, mapping, routing, policy, reflection, discovery,
  and AI-credit guard tests. Host validation does not strip provider prefixes
  or date suffixes; the proxy strips a matching provider prefix, runtime
  pricing strips date suffixes and lowercases, operator overlays keep date
  suffixes and match families, and `models.dev` strips dates but preserves
  case. The proxy retirement guard only lowercases, so it blocks
  `GPT-5-CODEX` but not `GPT_5_CODEX`; host validation normalizes separators and
  rejects both. Dated operator-overlay fixtures distinguish the exact dated
  tariff from the base tariff selected for another date. These differences must
  be compared before Gate 2 changes identity.
- Pricing precedence to preserve in Gate 3/5 is operator overlay, configured
  shared pricing catalogue, complete runtime price, incomplete runtime price
  with lower-priority components, curated price, bundled `models.dev`,
  dynamic-selector conservative price, configured default, then built-in
  unknown-model fallback (only for the `unknown` sentinel). Compare selected
  tier, tariff, source, and accounting/reflection fields, not only a model ID.
- Known gaps: #10029 is not fully landed: six proposed models are absent from
  the host allowlist and four from curated pricing (`gemini-3.8-flash` and
  `grok-4.5`/`4.6`/`4.7`). `claude-opus-5.5`, `claude-sonnet-5.5`, and
  `gpt-6.1-sol` already have curated entries. Four entries still appear in the
  stale `SUPPORTED_WITHOUT_CURATED_PRICING` exception set. #10030 is not landed:
  `gpt-5.4-mini`, `gpt-5.5`, `gpt-5.6` (including Sol, Terra, and Luna),
  `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, and `gpt-6.1-sol` lack mapping
  routing metadata, as does the `claude-haiku-5` family. The mapping currently
  omits `xhigh` for Claude Opus 5/5.5, Sonnet 5/5.5, and Opus 4.7/4.8. The
  named host and proxy tests inventory these gaps; replace their expectations
  when the fixes land rather than treating absence as the future specification.
- Validation: run `npm run build && npx jest --runInBand
  src/copilot-model.test.ts src/copilot-model-catalog-sync.test.ts` from the
  repository root, and `npm test -- --runInBand
  model-metadata-characterization.test.js` from `containers/api-proxy`.
  These are separate Jest configurations. All reflection fixtures use
  `/reflect`, not a new endpoint.

### Gate 2: Schema and identity

Land the canonical, overlay, and snapshot schemas plus one provider-qualified
identity and specificity implementation. No consumer migrates before collision
and parity fixtures pass.

Resolve and verify the workflow frontmatter and AWF-config handoff schemas with
gh-aw before implementing that feature, including supported version checks and
conflict handling. No concrete field names or cross-repo acceptance are
presumed. Include central feed metadata and harness constraints in the
canonical schema. See the Phase 2 compatibility and handoff below.

#### Phase 2 compatibility matrix

The Phase 1 tests [host validation](../../src/copilot-model.test.ts),
[host catalogue sync](../../src/copilot-model-catalog-sync.test.ts), and
[proxy characterization](../../containers/api-proxy/model-metadata-characterization.test.js)
describe the **legacy baseline**, not a new universal normalization policy.

| Surface | Existing behavior | Target and migration requirement |
| --- | --- | --- |
| Host exact allowlist | Trims/case-folds and treats dot, underscore, hyphen as equivalent for exact/retired names; rejects `copilot/gpt-5.3-codex`, dated IDs, queries, `gpt-5.6-cyber`, `gpt-5.5-pro` and other undeclared suffixes. | Match provider-qualified exact entries and scoped aliases; do not infer availability from family rules. Preserve existing rejections until reviewed migration. |
| Proxy prefix and direct resolver | Strips a matching provider prefix on requests; direct resolver does not necessarily normalize dated runtime IDs. Endpoint mapping matches exact/prefix globs, not price canonicalization. | Retain routing parity; prefix rewriting and date handling require explicit provider match policies, not identity erasure. Endpoint support does not imply selectable reasoning or lossless translation. |
| Runtime observations and credits | Runtime drops dates/prefixes and normalizes separators/case; credit paths handle query suffixes differently. | Preserve raw provider IDs and explicit exact/alias/date scopes; a runtime observation alone does not establish deployment support or configured authority. |
| Proxy retirement | Lowercases `GPT-5-CODEX` but does not normalize `GPT_5_CODEX`, unlike host validation. | Generate host/proxy decisions from scoped retirement aliases only after parity review. |
| Unversioned operator overlay | Exact dated cost wins before base prefix; a base can match specialized suffixes; queries do not match in Phase 1 fixtures. | Keep the open legacy reader; new strict overlays use deterministic exact/alias/family specificity with declared exclusions for specialized variants. |
| Configured shared catalogue | `AWF_MODEL_PRICING_CATALOG` v1 strips prefix/date, normalizes separators/case, uses configured provider aliases, selects long tier only when input tokens **exceed** threshold. Carries `shared_catalog`, ID and version; outranks complete runtime pricing. | Map to `configured_catalog` pricing authority, **not** fetched-feed authority. Preserve existing acceptance, provider aliases, component rates, threshold boundary and accounting. Never apply new strict-format rejection retroactively. |
| Fetched central feed | No corresponding Phase 1 loader exists. | Explicit source/revision, freshness, integrity and offline policy; price and harness only, below complete fresh runtime pricing and the existing configured catalogue. A failed custom source never triggers an unconfigured default. |
| Curated and `models.dev` | Historical adapters strip prefixes and index bare normalized slugs; they remain for unrelated consumers. Active accounting now reads generated maintained pricing and governed provider-scoped imports. | Preserve maintained facts ahead of imports. OpenRouter imports require the OpenRouter backend and exact publisher namespace; native compatibility is explicit policy, not manufacturer-based billing inference. See the active fallback migration below. |
| Specialized family variants | `gpt-5.5-pro` has mapping but no routing metadata; `gpt-5.6-cyber` is not a host-supported model. | Explicit exact exceptions or exclusions; family rules cannot manufacture capabilities, availability or verified pricing. |
| `/reflect` and `models.json` | Phase 1 fixtures freeze current fields and meanings. | Extend **the existing `/reflect`** additively with an optional versioned model-information section. Do not negotiate endpoints or change the legacy snapshot shape in place. |

The shared contract resides in `shared/model-information/schema.v1.json`,
`identity.js`, `contracts.js`, and `fixtures.v1.json`. `identity()` retains
provider and raw ID; `matchModel()` matches exact and scoped aliases, and
`matchFamilyRule()` requires explicit opt-in and declared-exception checks.
`validateRecords()` rejects normalized duplicate keys, ambiguous scoped aliases,
unresolved replacements, conflicting equal-specificity rules, and family
capture of declared exact variants. Providers/families can be reviewed in
separate source files before Gate 3 compiles their JSON projections; no
maintained catalogue is migrated by this gate.

An overlay's provider and channel are exact scope boundaries. An omitted
deployment means all deployments and may contain facts scoped to one deployment;
a deployment-specific overlay may contain only facts with that same deployment,
not broader facts with deployment omitted.

The configured shared catalogue remains an operator-supplied pricing-only
input: `projectConfiguredCatalogResolution()` maps its **existing resolver's**
selected tier into decimal-string canonical prices and per-component
`shared_catalog` provenance with catalogue ID and version kept as separate
fields, without changing its parser. Null cache-write prices project to zero,
matching current accounting. A
downloaded central snapshot has `central_feed` authority regardless of whether
its tariff has the same shape. The v1 catalogue has no review timestamp;
projection reports unknown freshness rather than inventing an observation time.
For pricing the future order is scoped operator
overlay > configured catalogue > complete fresh runtime > fresh fetched feed >
reviewed maintained > governed import > explicit policy fallback. Incomplete
runtime tiers may only be assembled from compatible components and must retain
their individual sources. This ordering is a future resolver handoff, not an
implementation of that resolver in Phase 2.

#### Cross-repository workflow handoff blocker

The opt-in frontmatter-to-AWF-config contract is **not agreed with
github/gh-aw** as of this gate. The companion dependency is tracked by
[Phase 4 #10294](https://github.com/github/gh-aw-firewall/issues/10294) under
[parent #10290](https://github.com/github/gh-aw-firewall/issues/10290);
there is no verified gh-aw companion issue or PR for this exact contract.
Do not publish a one-sided field name or claim this handoff complete. Before
Phase 4 wiring, agree the exact frontmatter and AWF config keys, a versioned
payload and the supported schema-version range on both sides. The payload
must carry provider/channel/deployment-scoped overlays using the `overlay`
record, optional central-feed URL **or** local snapshot and enabled/offline
settings, sanitized workflow provenance (no secrets or arbitrary prompt text),
and the actual selected harness version and comparison scheme.

Both compiler and AWF must validate the same payload; unsupported or newer
schema versions on older pinned AWF fail explicitly without silently dropping
entries. A duplicate same-scope workflow/operator entry fails unless an
explicit override order is negotiated; no implicit last-writer-wins.
Semver comparison must specify prerelease ordering, while numeric-component
comparison must compare integer components (not strings); absent, unknown,
or unparsable selected-harness versions cannot satisfy a minimum. A host
binary's version cannot substitute for the selected execution environment.
Source selection replaces the default rather than falling back to it; offline
and local-only modes make no feed network requests. Existing workflows,
unversioned `apiProxy.providers`, and configured v1 pricing remain inert
and unaffected. Compiler-to-runtime round-trip fixtures and agreed links
are a blocking follow-up, not fabricated Phase 2 test coverage.

Phase 2 validation: `npm run build`, `npm run type-check`,
`npx jest --runInBand src/model-information-contract.test.ts
src/copilot-model.test.ts src/copilot-model-catalog-sync.test.ts`; separately,
`cd containers/api-proxy && npm test -- --runInBand
model-information-contract.test.js model-metadata-characterization.test.js
guards/ai-credits-tariff.test.js guards/ai-credits-notices.test.js
guards/ai-credits-promotions.test.js guards/ai-credits-pricing-fallback.test.js`.
Phase 3 consumes schemas and identity for
deterministic compilation; Phases 4–6 integrate consumers and compare legacy
decisions; Phase 7 adds resolved data through `/reflect` only.

### Gate 3: Compiler and maintained records

Add deterministic compilation, migrate maintained facts, and represent the
current pricing and reasoning gaps as canonical records. Generate existing
legacy formats without requiring consumers to change. Before the compiler
generates `docs/model-api-mapping.json`, retarget the daily endpoint-mapping
updater to update source records and all generated outputs in one change, or
pause it until that replacement is ready. It must not keep opening PRs that edit
generated output without its source.

#### Phase 3 source and projection ownership

Run `npm run models:generate` after editing source records; run
`npm run models:check` to validate complete-set identity and verify every
generated byte. Both commands are offline and never update capture times.
Only the explicit pinned-snapshot import operation may introduce a new import
capture. The compiler version is 4; the schema version is 1; the deterministic
revision and source list are in
`shared/model-information/manifest.generated.json`. Static `generatedAt` is
the newest committed source capture/mapping review time, **not** a build time.
The SHA-256 revision covers canonical normalized sources, schema hash and
compiler version. A changed source must be reviewed with all changed outputs.
To refresh an import deliberately, supply the exact new input bytes and
independently established `source`, `revision`, `retrievedAt`, SHA-256 and
license/usage note to `importLegacySnapshot(bytes, metadata)` in
`shared/model-information/import-legacy-snapshot.js`; inspect rejected records
and collisions, update the pinned input metadata file, then regenerate and
review the snapshot and all projections together. The current
bundled copy has **unknown upstream retrieval time and license**: its
`retrievedAt` denotes only the verifiable Git repository-capture commit time.
It accepts 355 entries, rejects 11 and reports no normalized collisions.
Scheduled reviewed source upkeep is described above. The separate
[producer and bounded runtime consumer](../model-catalogue-publication.md)
distribute and authenticate a strict pricing/harness projection after approved
main merges. Unsupported harness requirements reject runtime activation.
The broader pricing/eligibility migration remains separately gated.

| Source of facts | Consumer and compiled projection | Activation |
| --- | --- | --- |
| `shared/model-information/sources/copilot-{main,claude,gemini,other}.json` (Copilot-qualified exact records grouped by ID family, **not** asserted native billing provider; lifecycle, CLI support and curated tiers) | `src/model-information.compat.generated.json`, `containers/api-proxy/model-information.{pricing,retired}.generated.json` | Host lifecycle, proxy retirement and maintained Copilot pricing projections are active. Staged target corrections remain separate. |
| `shared/model-information/sources/pricing-reference.json` (reviewed reference coverage, provider documentation and dates; rates derive from canonical tiers, with explicitly recorded reasoning-equals-output baseline) | `containers/api-proxy/ai-credits-pricing-reference.json` | Active test oracle only, not a runtime configured catalogue or feed. |
| `shared/model-information/sources/mapping.json` (pinned endpoint family/ordering, patterns, routing, provenance) | `docs/model-api-mapping.json`, `containers/api-proxy/model-api-mapping.json` | Active byte-identical compatibility format, no routing behavior change. |
| `shared/model-information/sources/target.json` (#10029/#10030 evidence and exact corrections) | `shared/model-information/target.generated.json`, `baseline-to-target.generated.json` | Staged only; named changes require explicit Gates 4–6 activation/review. |
| `shared/model-information/sources/coding-tiers.json` (coding tier, first-announcement date, and vendor per lookup ID, with quoted evidence; see [Coding tier and release date](#coding-tier-and-release-date)) | `containers/api-proxy/model-information.coding-tiers.generated.json`; validated by `models:check` and counted in the catalogue revision | Active for the routing fallback only. Never exposed through `/reflect` and not published; kept outside the canonical schema so published snapshot hashes are unchanged. |
| Complete assembled maintained sources | `shared/model-information/catalog.generated.json`, `manifest.generated.json` | Static validated exports; not a central feed or live resolver input. |
| `containers/api-proxy/models.dev.catalog.json` and `shared/model-information/imported/legacy-models-dev.metadata.json` (pinned raw bytes and provenance, not a native billing-provider mapping) | Governed imported snapshot and `containers/api-proxy/model-information.fallback-pricing.generated.json` | Active only for OpenRouter's full qualified IDs. Native-provider compatibility associations in `sources/pricing-reference.json` are explicit legacy accounting policy, not verified current billing evidence. |

The host support/suggestion tests in `src/copilot-model.test.ts` and
`src/copilot-model-catalog-sync.test.ts` characterize the existing host
allowlist and Levenshtein algorithm; `containers/api-proxy/guards/retired-model-guard.js`
is the live retirement reader; `containers/api-proxy/ai-credits-pricing.js`
and `ai-credits-pricing-reference.test.js` exercise the curated fallback and
reference oracle. `containers/api-proxy/model-api-mapping.js` and the routing
catalogue consume the generated endpoint copy; `/reflect` still exposes that
legacy mapping. `containers/api-proxy/models-dev-catalog.js` consumes the
untouched bundled data with **bare-slug cross-provider matching**; the
provider-qualified governed snapshot is separate and does not correct that
production behavior. Runtime `/models` billing, `AWF_MODEL_PRICING_CATALOG`,
operator overrides, fallback budgets and unknown-model prices are runtime
observations, scoped configured inputs or explicit policy fallbacks, **not**
checked-in maintained model truth. New availability, harness floors and
translation support cannot be inferred from mapping families or imported
entries. The reference file remains a test oracle, not a second price authoring
path.

The captured host allowlist, host suggestion algorithm, proxy retirement guard
and curated pricing reader are **compatibility baselines**, not additional
places to author new facts. The generated asset copies live in their consumer
contexts; the proxy Dockerfile explicitly copies its generated JSON assets
without importing repository-relative shared modules. The source metadata
labels the copied legacy facts `estimated`: the pinned commit time documents
repository capture, not a new provider verification or the date the underlying
facts were first observed. The source mapping's `lastUpdated` is the existing
mapping review time, not the generation clock. The separate target issue
metadata is issue evidence, not independent proof of upstream availability.
Missing harness floors, translations, endpoint mappings, cache-write tariffs
and observation dates remain unknown. `auto` is a selector in the legacy host
projection, not a deployable model. Pricing-only legacy entries carry an
`active` schema placeholder without asserting CLI availability.

| Named target difference | Baseline | Staged target (not loaded by runtime) |
| --- | --- | --- |
| #10029 | Six CLI IDs absent; Gemini 3.8 Flash and Grok 4.5/4.6/4.7 lack curated prices; Opus 5.5, Sonnet 5.5 and GPT-6.1 Sol already priced. | Add exactly six CLI IDs and four new tariffs. Gemini promotion ends 2027-01-01 with a doubled successor; Grok long-context rates apply strictly above 200,000 tokens. Unavailable cache-write stays unavailable, not zero. |
| #10030 | Missing exact routing for current direct OpenAI models; Claude 5/4.7/4.8 omit xhigh. | Exact routing efforts and limits per named model; GPT-6.1 Sol excludes none/minimal, Opus 4.6 and Sonnet 4.6 exclude xhigh, and specialized GPT-5.6 Cyber/GPT-5.5 Pro remain excluded from broad family metadata. |

The machine-readable `baseline-to-target.generated.json` contains complete
before/after model records and endpoint mapping for review. Generated target
records do not assert Copilot CLI availability from imported data or from
endpoint families. The endpoint updater was initially paused as a manual,
read-only review; scheduled source upkeep now replaces it as described above.
No remote workflow was dispatched or
operationally disabled outside the repository change. The gh-aw workflow/config
field names and compiler-to-runtime handoff remain unagreed with `github/gh-aw`
and block Phase 4, not this offline compiler.

### Gate 4: Lifecycle consumers

Migrate host validation and proxy retirement handling to generated projections.
Host and proxy can no longer disagree about support or retirement.

Only after the cross-repo handoff is verified, wire workflow-defined entries
through the gh-aw compiler and AWF config reader as run-scoped overlays. Enforce
harness requirements against the actual execution environment for explicit
models and routing/fallback candidates.

#### Partial Phase 4 handoff: compatibility readers only

Prerequisites are [Phase 1 #10301](https://github.com/github/gh-aw-firewall/pull/10301),
[Phase 2 #10310](https://github.com/github/gh-aw-firewall/pull/10310), and
[Phase 3 #10317](https://github.com/github/gh-aw-firewall/pull/10317).
This bounded migration **does not complete or close #10294**.

- `src/copilot-model.ts` now reads the generated host lifecycle projection;
  `containers/api-proxy/guards/retired-model-guard.js` reads the generated
  retirement projection already copied by the proxy Dockerfile. Neither reader
  owns a maintained availability or retirement table.
- Only exact Copilot records with unscoped-deployment, supported `copilot-cli`
  availability enter host support. Native-API, Copilot-API, deployment-specific,
  retired and removed records cannot establish general CLI support. Only
  Copilot retirement records enter the legacy retirement projections. These
  are compatibility projections, **not** a general eligibility resolver.
- Preserve host trim/case/separator equivalence and proxy lowercase-only exact
  retirement lookup deliberately. Sharing facts does not activate the proposed
  separator normalization correction. Both readers use maps for retirement
  lookup so object-prototype names cannot masquerade as model records.
- `sources/lifecycle-compatibility.json` captures legacy suggestion tie order,
  not availability. The compiler requires an exact permutation of generated
  supported CLI IDs plus the legacy `auto` selector; duplicates, missing IDs
  and unavailable additions fail. The supported projection remains sorted;
  suggestions use the separately generated order. For example, `gpt-54-mini`
  still suggests `gpt-5.4-mini`, not the alphabetically earlier `gpt-5-mini`;
  `claude-sonnet-45` still suggests `claude-sonnet-5`.
- No #10029 additions are activated: the six named CLI additions remain staged
  with their existing estimated issue evidence. Pricing, reasoning, context,
  mapping, translation, policies, routing and fallback behavior are untouched.
  Neither #10029 nor #10030 is completed by this migration.
- `npm run models:generate` and `npm run models:check` own all changed generated
  outputs, including suggestion order and the revision/manifest. The source
  metadata is part of the deterministic revision and timestamp calculation.
  `scripts/model-information/compile.test.ts` proves the compiled and bundled
  host reader and isolated proxy retirement reader load outside the source
  tree. Named host/proxy regressions retain their different matching boundaries,
  suggestion ties, staged exclusions, and errors.

**At this compatibility-reader milestone:** there was no verified linked
`github/gh-aw` agreement or companion
implementation for this exact payload. No workflow/config keys or schema have
been introduced, and no compiler-to-AWF round-trip coverage is claimed. The
cross-repository blocker above remains binding. Run-local overlays, conflict
handling, sanitized workflow provenance, feed transport/offline configuration,
actual execution-environment harness probing, version/prerelease/excluded-range
semantics, and explicit/selector/routing/fallback harness enforcement remain
unimplemented by this partial change. `auto` remains a legacy selector; accepting
it here does not verify its eventual candidates. Phase 5 refresh re-evaluation
and the reusable Phase 6 structured eligibility API are also still required;
neither should infer verified harness support from this compatibility reader or
from missing constraints. Leave the phase issue open until those requirements
and the companion round-trip evidence land.

#### Bounded Phase 4 slice: scoped eligibility and re-evaluation

The shared `shared/model-information/eligibility.js` contract consumes an
already-resolved canonical identity, an explicit provider/channel/deployment
scope, and evidence. It does not resolve identities again, infer availability
from aliases or families, or infer a harness floor from a model name. Generated
copies use the existing host and API-proxy contract packaging mechanism.
The bundled harness projection is currently empty: no minimum is synthesized
to fill gaps in authored facts or actual-environment observations.

The decision distinguishes `eligible`, `incompatible`, and `unknown`, with
structured reasons and a separate admission result. Harness evidence separately
distinguishes unconstrained, compatible, incompatible, and unverified outcomes.
`evaluateEligibility({ identity, scope, discovery, lifecycle, policy, harnesses,
observations, executionEnvironment, selectedHarness })` returns an immutable
`{ identity, scope, status, admitted, reasons, harness }` decision. Discovery uses
`available`/`unavailable`/`unknown` plus an `authoritative` flag; policy uses
`allow`/`deny`/`unknown`; lifecycle uses canonical lifecycle statuses. These are
evidence inputs, not instructions to fetch or probe anything.
The decision also retains `selectedHarness` when supplied and valid.
An unconstrained candidate can retain legacy admission without claiming verified
harness compatibility. Missing discovery evidence is not authoritative discovery
absence; consumers retain their existing provider-specific discovery rules.
In particular, `status: unknown` can coexist with `admitted: true` when only
discovery is unknown and no applicable safety constraint requires that evidence.
Lifecycle retirement and policy denial remain distinct from discovery and harness
requirements. Pricing is not an eligibility input: concrete missing-price usage
now uses a warned same-backend family/backend median accounting estimate after
configured defaults. The warning and AI-credit undercount boundary introduced in
issue #10757 remains only when that backend has no eligible priced donors.

Harness requirements reuse the canonical `scope`, `name`, `scheme`, `minimum`,
optional `excludedRanges`, `reason`, and `provenance` fields. Scope matching is
exact, including an absent versus present deployment; requirements cannot leak
between providers, channels, or deployments. An explicitly supplied
`selectedHarness` additionally restricts requirements to that exact harness name:
a Copilot CLI floor is not an Aider/Codex floor on the same native API channel.
Other-harness constraints yield an unconstrained result, not verified support.
Absent selection retains conservative checks of all scoped requirements; malformed
selection cannot discard applicable constraints. Selection is a trusted execution
input, never inferred from installed binaries or arbitrary observations.
A selected-harness observation must
identify the same scope, harness, and execution environment and explicitly be
actual, verified evidence (`environment` matching `executionEnvironment`,
`actual: true`, and `verified: true`). A host installation cannot satisfy a
requirement on the container, chroot, or guest binary. Unknown, missing, malformed, or otherwise
unverified observations cannot satisfy an applicable requirement.

`semver` compares three numeric release components, then SemVer prerelease
identifiers (numeric identifiers before text, numeric comparison rather than
lexicographic comparison, release after prerelease); build metadata does not
affect precedence. `numeric-components` compares dot-separated nonnegative
integers numerically, with missing trailing components treated as zero.
Both schemes reject leading zeroes in numeric components (except `0`), version
prefixes such as `v`, and whitespace; numeric-components does not accept prereleases.
Excluded ranges use explicit comparison operators, whitespace conjunctions and
`||` alternatives, rather than package-manager shorthand. Invalid constraints
and ranges fail closed as unverified, not compatible.

The evidence store exposes immutable request snapshots. Replacing accepted
local facts or execution-environment observations changes subsequent snapshots;
it never mutates an in-flight decision. Requests carry the pinned snapshot through
candidate selection and retries independently of their existing pinned catalogue
and runtime pricing. Eligibility refresh neither reprices recorded usage nor
upgrades a harness. Structured reasons are reusable by Phase 6 and later additive
Phase 7 exports; this slice adds no public endpoint or CLI.
`createEligibilityStore({ models, observations, executionEnvironment, selectedHarness })` is the
trusted in-process boundary: `pin()` captures a revision and `evaluate(input)`,
while `replace(next)` replaces evidence for future pins. Model entries associate
canonical identities with explicit harness constraints. Neither request bodies
nor attribution headers supply verified observations. This consumes accepted
canonical facts; it is not an overlay ingestion, authentication, or conflict
resolution API.
The proxy wrapper exposes `createProxyEligibilityStore` and
`replaceTrustedEvidence`; bundled constraints remain conjunctive with supplied
constraints. Internal request context carries `awfEligibility` and an optional
trusted `awfEligibilityScope`, copied and frozen at pinning. Standard listener
scopes default to `copilot-api` for Copilot and `native-api` otherwise; deployment
scope is supplied explicitly, never guessed from a model name or client header.

Consumer adapters preserve their outward interfaces and existing guards:

- Host `validateCopilotModel` retains its generated CLI support/retirement
  projection and canonical identity matching, with an explicit evidence boundary.
- HTTP `enforceGuards` rejects applicable unsatisfied/unverified requirements with
  required/detected version, scope, and reason information.
- `resolveModel` and `resolveModelSelector` evaluate alias/selector candidates;
  explicit selections carry their decision to the ordered HTTP guard rather
  than silently substituting another model. `buildRoutingCandidates` admits
  routing choices;
  `selectNextFallbackCandidate` admits ordered fallback attempts; and
  `getAutomaticRecoveryCandidates` admits bounded compatible recovery. They use
  the same decision. Exhaustion retains the consumer's existing error path.
- Request protocol/features, effort and known limits, network policy, per-attempt
  budgets, and enclave capabilities remain independently enforced. Recovery keeps
  configured-fallback precedence, bounds, and opt-outs; opaque WebSocket sessions
  are not rewritten or replayed.

#### Bounded Phase 4 slice: actual-environment harness observations

The supported product targets are **cloud-hypervisor, nvx, docker, and arc/dind**.
ARC/DinD is a Docker deployment topology, not a separate runtime backend.
Runtime enum values and historical backend implementations are not a product
support list: sbx is not supported, and runc/gVisor/Kata are not separate
supported product targets.

The host produces selected-harness observations through the existing ready
Cloud Hypervisor execution channel and a Docker command-shell pre-command gate,
after backend startup and before primary command execution.
Selection is deliberately limited to direct `copilot`, `claude`, and
`codex` executables (including simple absolute or `./` paths), mapped to the
exact harness identifiers `copilot-cli`, `claude-code`, and `codex-cli`.
These names are not aliases for arbitrary constraint names. Shell wrappers,
environment assignments, quoted executable paths, command substitutions and
compound commands remain `selection_unavailable`; installing a binary alone
never establishes selection.

| Target / execution context | Observation coverage |
|---------|----------------------|
| Cloud Hypervisor primary guest | Existing `manager.execute` channel, same guest UID/GID, environment, cwd and login shell as the primary command |
| Docker primary agent | Generated command prelude runs the probe after the existing entrypoint's identity, chroot, environment, PATH and cwd setup; user command waits for host publication/recheck and release |
| ARC/DinD (Docker deployment topology) | Same Docker producer, with container-local private tmpfs control transport via Docker exec; public report publication retains existing runner-visible log-mount translation |
| NVX | Explicit `runtime_probe_unsupported`; its one-shot execute lifecycle exposes no persistent ready guest for a separate observation |
| Enclave executors | No primary observation is attached to the dedicated enclave proxy; per-invocation enclave observation remains unimplemented |

Supported probes resolve the selected executable with `command -v` and run only
its `--version`, with a 10-second timeout and 4096-byte stdout bound. Version
formats are intentionally strict: Copilot's bare or named three-component
version (optional `v`), Claude's `version (Claude Code)`, and Codex's
`codex-cli version`. Existing shared eligibility retains responsibility for
SemVer/numeric-components comparison, prereleases and exclusions. Unrecognized
output never becomes a guessed version. Only a bounded executable path, parsed
version, exact selection, unique per-run environment identifier and finite
failure classification survive; stderr, error messages and informational
metadata are discarded. The environment identifier denotes the agent boundary,
not the host installation.

Docker's prelude runs in the final command shell, with the version subprocess
inheriting the command's UID/GID, environment, PATH and working directory.
The probe launcher suppresses additional shell-startup evaluation and restores
the exported `BASH_ENV` for the executable itself, so startup files do not
silently select a different PATH or environment. It does not use a separately
initialized Docker exec shell to discover the executable.
The existing entrypoint (including pinned images) needs no new
handshake support: Compose injects the prelude and private tmpfs pairs for
chroot/non-chroot execution. Only the active pair is used. Each pair has a
root-owned, 0711 control directory and a nested 0700, command-identity-owned
probe directory. Only the host's Docker exec can write the release file; the
unprivileged probe can write its bounded output, not authorize the command.
Raw probe output is bounded to 4097 bytes (one overflow sentinel)
and stderr is discarded; raw output never enters container logs or the proxy
mount. The host reads the bounded result via Docker exec, checks its per-run
environment binding, publishes the canonical sanitized report and rechecks
applicable CLI eligibility before atomically releasing the command gate.
Neither rendezvous path is a runner/daemon host bind mount or exposed to
dedicated enclave proxies. Ordinary ARC/DinD path translation still governs
the public report's existing log mount.

Docker readiness and gate-release waits are each bounded to 120 seconds;
version execution has a 10-second deadline with a one-second forced-kill
grace. Failed version evidence can still release an unconstrained command;
failed readiness/transport or an applicable failed eligibility recheck cannot.
An abandoned gate exits 125 without starting the user command. Normal command
stdout/stderr and exit status remain owned by the existing container lifecycle;
its timeout/cancellation/cleanup tears down the waiting container and its tmpfs.
If entrypoint/preflight already exited before reaching the gate, the host
requires an exited container with this run's environment label before handing
back to the existing log/exit-status collection, without issuing any release.
Historical non-default OCI backend names do not gain additional producer
coverage in this slice.

`src/harness-observation.ts` initializes explicit unavailable/pending evidence
before Compose generation, then atomically publishes the observation to
`harness-observation.json` in the existing primary API-proxy log mount.
AWF-owned sidecar process configuration pins the expected environment and
selection; request bodies, headers, catalogues and compiler overlays cannot
choose them. The file reader bounds and validates evidence, rejecting missing,
malformed, wrong-environment and wrong-harness records as unverified. It binds
the runtime binary observation to the consumer's exact provider/channel/deployment
scope rather than inferring a provider from the binary. Dedicated enclave
proxies do not inherit this primary process configuration.

Each proxy eligibility pin captures both the existing canonical-fact snapshot
and one observation report. Subsequent requests see a newly published report;
in-flight selection, routing, fallback and recovery retain their original
immutable evidence. All existing consumers still call shared eligibility.
Failures add an `observationReason` alongside (not instead of) the canonical
requirement reason. The host also supplies the report when rechecking concrete
`COPILOT_MODEL` CLI selections (flags, env files or opted-in host env) after backend
readiness. Pre-start offline validation preserves naming/retirement checks but
defers an otherwise-known direct Copilot model's unverified harness decision to
that ready-runtime check on Cloud Hypervisor and Docker (including ARC/DinD).
Alias candidate expansion and
its final harness eligibility remain proxy-owned; custom provider paths retain
their existing validation exemption. No applicable constraint means legacy admission, not a claim of
verified compatibility.

This is model-management evidence, **not adversarial execution attestation**:
it does not pin an executable inode, prevent later PATH/binary replacement,
observe binaries chosen inside opaque commands, or verify every subsequent
subprocess/session sharing a proxy. It adds no protected spawn, controller,
authentication scheme or compiler field. Routing's pre-agent infrastructure
gate is not moved: Compose routing cannot obtain verified primary-harness
evidence before agent launch and therefore remains explicitly unverified for
applicable constraints. Other policy, lifecycle, protocol/feature/effort/limit,
network, budget and enclave-capability guards are not relaxed.

Deterministic tests cover backend invocation context, bounds and timeouts,
producer-to-file-to-eligibility wiring, host and HTTP admission, automatic
candidate filtering, failure/mismatch cases and immutable refresh. Generated
host/proxy assets and a bundled host consumer are exercised outside the source
tree. Docker regression fixtures execute the generated prelude and Docker-exec
rendezvous scripts in local shells, covering context equality, ordering,
timeout/output bounds, failure, cancellation and exit propagation. Their
ARC/DinD variants exercise configuration/transport separation, not a live split
runner/daemon deployment. On macOS, the deterministic shell fixture substitutes
a test-only process-group supervisor for GNU `timeout`. These fixtures do not
establish live KVM guest compatibility or exercise live Docker, NVX or ARC/DinD
deployments. Live Docker and ARC/DinD acceptance must be recorded separately
when infrastructure is available; no live provider inference or workflow
dispatch is needed.

**Remaining handoff:** the actual observation producer for NVX is still missing;
product support does not imply observation capability. Per-invocation enclave observations,
opaque commands and per-session attribution, and complete pre-start enforcement
on lifecycles without observation capability remain open. This slice keeps the bundled
constraint projection empty. An opaque
session whose model is not visible cannot acquire verified harness eligibility.
Workflow/operator overlay
transport, contribution conflict/provenance rules, and compiler round trips
remain under #10294 and
[github/gh-aw#70728](https://github.com/github/gh-aw/issues/70728).
The runtime loader still rejects unsupported explicit feed harness constraints;
full activation requires complete actual-environment enforcement and a separately
reviewed producer/consumer capability boundary. This slice does not close
issues #10294, #10295, or parent #10290; it does not complete Phases 5–7.

### Gate 5: Pricing resolver

Migrate static pricing, then operator and runtime pricing, preserving current
credit calculations. Add provider/channel scope, tier selection, effective
dates, exact arithmetic, field provenance, and freshness.

Add configurable central pricing refresh, validated atomic snapshots,
source-partitioned caching, user-replaceable URL or local-snapshot sources,
blocked-by-default feed assumptions, bounded offline/stale fallbacks, and
request-level tariff revision tracking. Keep the existing configured
`AWF_MODEL_PRICING_CATALOG` v1 above runtime prices; rank fetched central prices
below complete, fresh runtime prices. Central updates include harness
constraints and trigger eligibility re-evaluation before subsequent dispatch.

Wire governed `models.dev` imports into provider-qualified pricing fallback for
inference providers without native AWF pricing support, including custom
providers, without requiring runtime access to the upstream catalogue.

**Bounded runtime slice:** the proxy now fetches the v1 publication, independently
reconstructs it from reviewed main source, pins pointer/snapshot reads to one
data-branch commit, and inserts fresh Copilot-scoped central token tariffs
below existing operator/configured/complete fresh provider prices. Startup
fallback, single-flight refresh, private source/schema-partitioned cache,
request-time revision/provider-price pinning and additive reflection are covered
by automated producer/consumer tests. Unsupported tariff structures and all
explicit harness constraints reject activation. Existing bundled pricing and
legacy provider-component fallback remain unchanged. This is not full Gate 5:
exact arithmetic, general provider-qualified governed imports, execution-version
eligibility, full resolver migration and compiler handoff remain outstanding.

**Authoritative shared pricing cutover (#11111, delivered in #11113):** the user-directed rollout
replaces the initial shadow-only proposal in the same PR.
`shared/model-information/pricing-resolution.js::resolvePricing`, generated with
declarations into host/proxy contract assets, now drives real AI-credit
accounting and priceability checks. There is no legacy-authoritative selection,
shadow comparison or silent fallback to the removed resolver.

The shared engine lazily reads normalized facts from existing source adapters:
operator overlay, configured catalogue v1, provider snapshot, scoped central
snapshot, curated fallback, legacy import, selector policy, configured default
and unknown-sentinel policy. It owns priority, strict long-context tier selection,
central freshness/effective intervals/exact provider-channel-deployment scope,
and four-component provider/fallback merging. Direct operator/configured/runtime/
central resolver APIs also use the shared tariff-selection functions.
Matching/parsing and policy-rate construction remain adapter-owned; this is not
a full adapter rewrite or governed-import migration.

The input carries provider-qualified identity (when a provider is supplied),
explicit scope, input-token count and the request's captured feed time/revision
and provider observations. Each reached source is read once. Operator/configured
selection does not initialize lower-priority providers or the loader. Tariff
selection does not fetch again, mutate request pins, observe a later refresh,
warn or account usage itself. An absent/not-reached feed has null time.
The host adapter emits the existing warning only when the shared outcome calls
for it. Quiet priceability probes use the same authoritative resolver without
missing-price warnings or accounting side effects.

Existing valid prices/charges, budget caps, unpriced warnings/undercount, selector
ceilings, configured defaults, unknown sentinel, recovery, opt-outs, channel/BYOK
boundaries and opaque WebSocket behavior are retained. The merge retains selected
runtime-tier compatibility and the existing stale-complete-provider fallback
behavior; this cutover is not a new freshness correction. Component provenance is
available in the shared outcome; accounting keeps its existing source/tier fields
and four-component merge shape. No staged target-price changes are activated.

**Intentional failure behavior:** missing prices are still unpriced, never free.
A selected tariff containing invalid/nonfinite/negative numeric components is a
resolution failure, not a priceable tariff. Genuine zero and explicit null
cache-write remain distinct from missing fields. Resolver/source failures log
`pricing_resolution_error` with a fixed sanitized reason/message and produce an
explicit error, never a legacy fallback or fabricated price. Pre-dispatch
failures return a structured HTTP/WebSocket 500. If usage-time accounting fails
after a response is already in flight, it is logged, reflection adds
`pricing_error: "pricing_resolution_error"`, and subsequent dispatch is blocked
until proxy restart/configuration repair. Recorded credits are not invented or
retroactively adjusted; already-running responses cannot be recalled.

Deterministic regressions and provider-free smoke tests cover source priority,
complete/partial/stale provider tariffs, exact threshold/freshness boundaries,
central scope/BYOK, legacy import/case/prefix policy, zero/null/missing components,
reasoning, selectors/defaults/sentinel/unpriced policy, HTTP/WebSocket usage
tracking, source refresh/pins, budget charges and explicit error blocking.
Injected shared tariffs demonstrably change real charges and budget decisions.
The smoke script executes actual proxy/accounting modules from both the off-tree
Docker application context and an extracted npm package, prohibits network
access, uses fixture feed refreshes, and requires zero network calls. It does
not invoke a provider, dispatch a workflow or run a live container/VM.
Legacy cross-provider import slug collisions remain explicit fixtures, not a
provider-qualified import correction in that earlier cutover.

**Active canonical fallback sources (follow-up to #11113):** accounting now reads
the generated maintained pricing projection and governed imported pricing through
the existing `catalogue-pricing.js` adapter, not the legacy curated/import
lookups. The compiler distributes a scoped import/compatibility projection
alongside the existing maintained projection. All 42 Copilot rates, both strict
context boundaries, and source priority remain unchanged. Sixteen native
OpenAI/Anthropic associations are explicitly labeled legacy compatibility policy,
retaining source provenance without asserting current billing verification.
OpenRouter imports require pricing-provider identity `openrouter` and full
publisher-qualified wire IDs; they cannot price Copilot, native APIs or arbitrary
compatible backends. Exact IDs win before source-local normalization; ambiguous
matches fail with the existing sanitized resolver error.

The packaged provider-free smoke now verifies the new sources and generated
same-slug import fixtures through real HTTP/WebSocket usage and budget paths,
including shipped charge deltas and refresh pinning, with zero network calls.
The [source and charge migration](../model-catalogue-publication.md#active-canonical-fallback-pricing)
documents the three changed default imported rate vectors, two removed
cross-backend tier inheritances, 39 no-longer-resolved unreviewed slug aliases,
and narrowed native/custom coverage. Unpriced requests still warn/proceed and
their charges remain excluded, never fabricated as free or made an execution
admission requirement. No staged target tariffs are activated, and there is no
new shadow/parity waiting gate.

This is not completion of #10295 or #10290. Concrete remaining gates include
exact-decimal accounting; fully compatible assembled tariffs across units/
currency/token ranges/effective dates; general promotion/successor and non-token
charges; broader consumer
migration and release/live-environment evidence. These are not prerequisites
for this cutover. Harness constraints remain empty/disabled; pricing does not
establish executability or change runtime invocation/compiler overlays.

### Gate 6: Reasoning and compatibility

Unify routing, validation, and reflection on resolved reasoning data. Add the
feature compatibility model and connect translator rejection to declared
requirements for each directed protocol pair and translator revision.

#### Bounded exact-model reasoning slice

`shared/model-information/reasoning.{js,d.ts}` supplies an internal, read-only
decision for exact provider-qualified identities and captured scoped facts.
Direct effort validation and routing use the same proxy adapter and decision.
This does not complete Gate 6, activate staged targets, or add a public export
or reflection endpoint. Accounting-family membership is opaque to reasoning.

The characterized precedence is the top-level runtime effort array, then the
runtime `capabilities.supports.reasoning_effort` array, then the explicit
`reasoningEffort: false` flag. Copilot's valid `supports` object with no effort
key is existing routing evidence that effort control is forbidden; a missing
supports object is unknown. Explicit malformed effort fields remain unknown
and do not activate lower-authority maintained evidence. Provider facts outrank
the existing maintained native-API routing mappings. Those mappings apply only
to their reviewed patterns on the matching provider/channel without a custom
deployment; they never establish support on another backend. Imported or
target-only records are not active evidence. Model-list observations carry the
backend/deployment scope derived from their fetch target; legacy unscoped runtime
observations remain confined to their provider's default API channel and
deployment. Native selection pins are not adopted on custom targets.
Same-authority contradictions produce an unknown decision, with structured
reason codes. Non-string elements in an otherwise usable effort array are
ignored with a reason, preserving the router's existing mixed-array behavior.

Intentional direct-validation corrections are regression-backed: it rejects
explicit efforts when native Copilot advertises a valid supports object without
effort control. Maintained native routing lists are not exhaustive direct
rejection lists: exact, reviewed direct-support exceptions can admit an effort
without making it selectable for automatic routing. This keeps Opus 4.7/4.8
`xhigh` support from being rejected while it remains unavailable for automatic
selection; other efforts outside active evidence continue to be rejected.
Exact/scoped identity resolution replaces the broad runtime pricing normalizer
for this decision; dated, dotted or same-slug IDs do not borrow support without
a reviewed alias. Provider-native IDs are not prefix-stripped again after the
request adapter resolves them.

Genuinely absent, unknown, malformed or unverified conditional support retains
the direct unknown-support pass-through policy. Automatic routing requires
known model support and router-understood values. Supported future strings and
their provenance survive observations and decisions but cannot become automatic
choices. Explicit unsupported requests are still rejected, including `none`;
`none` is not omitted effort. Chat Completions, Responses and Messages retain
their existing fields, non-string handling and `unsupported_reasoning_effort`
400 error contract, including the original space-separated supported-values
format. Reflected supported values have controls stripped and bounded before
rendering. No consumer strips, substitutes or inserts an effort.

Required/optional modes and defaults are exposed only when evidenced. Current
active maintained mappings do not reliably supply them, so they remain unknown
and no default is inserted. In particular, the staged specialized GPT, Haiku,
and Opus/Fable/Mythos `xhigh` refinements above remain inactive; active Opus 4.6,
4.7 and 4.8 mappings still share their existing effort list. Direct validation
admits the reviewed `xhigh` exception but does not interpret other omissions
from that routing list as direct support.

Decisions copy and deeply freeze their facts. Routing snapshots and classifier
requests retain their selected reasoning decision; direct requests cache
decisions against their accounting capture. Refresh affects later decisions,
not a selected in-flight request. Existing eligibility re-evaluation, model
policy and accounting captures remain independent gates. Sanitized reusable
reasons are internal handoff data for later additive Gate 7 consumers.

The standard compiler projects the module and declarations into the proxy
`catalogue-contract` and host `model-information-contract` layouts. Use
`node scripts/model-information/compile.cjs --contracts-only` to copy just this
contract without regenerating family/source assets; add `--check` to verify it.
The build copies the reasoning declaration and its identity/scope type
dependencies after TypeScript emits JavaScript, preserving the typed contract
instead of inferred JavaScript declarations. Provider-free off-tree tests
exercise both built and proxy module layouts and type-check their declarations.

### Gate 7: Exports

Extend `/reflect` additively, add versioned persisted snapshots, CLI
inspection, and package exports while retaining existing reflection fields.
Publish the new model section's schema version, per-value provenance and
freshness contract; older pinned AWF versions simply omit the section.
Export workflow-overlay provenance only after the cross-repo handoff is agreed,
along with central feed state and resolved harness constraints. This gate
enables gh-aw and gh-aw-router-training to adopt generated pricing and effort
data after parity tests pass.

### Gate 8: Unified updater

Complete the source-aware updater and govern imported snapshots. One pull
request updates sources and every generated output. The endpoint-only updater
must already have been retargeted or paused at Gate 3.

Publish reviewed versioned central snapshots through the same source-aware
pipeline used for bundled projections.

The distribution slice has a deterministic post-merge Actions producer,
automatic data-branch bootstrap, immutable versioned snapshots and an atomic
current channel. It publishes only maintained pricing/harness facts, not the
complete assembled or staged exports. See the
[publication contract](../model-catalogue-publication.md) for ordering,
integrity, transport/source trust and GitHub token-event limits. The bounded
runtime integration replaces the manual loader-authentication repository-variable
gate with actual producer-to-loader/accounting and source-authentication checks
in the read-only build job. Successful eligible main pushes can bootstrap and
publish automatically; no branch provisioning or flag change is required.
Completion of all Gate 8 work is not implied.

### Gate 9: Legacy removal

Remove repeated canonicalizers, mirrored retirement maps, handwritten pricing
ownership, duplicate mapping ownership, exception-list sync tests, and direct
consumer access to raw runtime records only after parity and compatibility
windows are complete.

High-risk migrations support temporary shadow comparison:

- old and new paths resolve the same request;
- the old path remains authoritative;
- structured differences are logged without changing the result;
- mismatches become fixtures or explicit approved behavior changes; and
- the flag is removed after parity and a stable release.

## Consequences

### Positive

- Model additions, retirement, pricing, reasoning, and compatibility become one
  reviewed source change with generated projections.
- Provider identity and channel scope prevent accidental cross-provider facts.
- Pricing can represent long-context tiers, promotions, expiry, and provenance.
- Routing and request validation use the same reasoning capability.
- Exact variants can safely refine family defaults.
- Runtime and static data merge explainably at field level.
- Third-party imports become reproducible and governed.
- Reflection, logs, CLI output, and package APIs share schema versions and
  catalogue revisions.
- Existing fail-closed behavior is preserved.

### Negative

- The compiler, schemas, resolver, generated projections, and updater add
  implementation complexity.
- Source records require disciplined provenance and review.
- Runtime merging and freshness policies require more tests than independent
  lookup tables.
- Checked-in generated files remain temporarily necessary for packaging and
  compatibility.
- The migration spans multiple pull requests and requires a period of dual-path
  testing.

### Operational

- Model updates become more visible: expired promotions, stale prices, and
  compatibility contractions can block or warn rather than remaining implicit.
- Contributors use generation commands instead of editing consumer files.
- Release and container builds must include the generated catalogue revision.
- Diagnostics can explain why a model is unavailable, unpriceable, unroutable,
  stale, estimated, or incompatible.

## Alternatives considered

### Continue independent tables with more sync tests

Rejected. Pairwise tests detect only declared relationships and require growing
exception lists. They do not create shared identity, provenance, tiered
pricing, freshness, or compatibility semantics.

### Treat the provider `/models` response as the only source

Rejected. Provider responses can be unavailable, incomplete, channel-specific,
versioned, or omit compatibility and lifecycle facts. AWF needs reviewed
fallbacks and deterministic offline validation.

### Treat `models.dev` as the canonical source

Rejected. It is useful as a governed lower-confidence import, but it cannot
authoritatively define Copilot CLI availability, AWF retirement policy,
provider-specific runtime behavior, or feature-preserving compatibility.

### Keep provider-agnostic model keys

Rejected. The same slug can have different pricing, availability, or behavior
across Copilot, native providers, BYOK targets, and operator deployments.

### Store all resolved data in one mutable runtime object

Rejected. Static reviewed facts, operator configuration, imports, and runtime
observations have different trust, freshness, and reproducibility properties.
They remain separate inputs merged into an explainable resolved view.

### Extend the existing mapping JSON to contain everything

Rejected. The mapping is family- and endpoint-oriented, duplicated for
packaging, and lacks identity, lifecycle, tariff, overlay, freshness, and
field-provenance semantics. It becomes a generated compatibility projection.

## Non-goals

This ADR does not:

- choose models for users outside the existing routing and fallback policies;
- standardize provider marketing names or effort semantics beyond explicit
  mappings;
- infer compatibility from model names;
- permit lossy protocol translation;
- expose raw provider payloads;
- make third-party data authoritative for first-party availability;
- require every model to have complete information before it can be listed;
- remove operator control over deployment-specific aliases and prices; or
- require a flag-day migration of current consumers.

## Decision review triggers

Review this ADR if:

- a provider introduces pricing that cannot be represented as bounded tariffs;
- model identity requires dimensions beyond provider and provider model ID;
- runtime provider data becomes cryptographically versioned and complete enough
  to replace maintained facts;
- compatibility requires active probing rather than documented or advertised
  capabilities;
- catalogue size makes checked-in projections impractical; or
- a public export must expose data that conflicts with the sanitization and
  provenance rules above.
