/** A source fragment; the artifact writer owns the UAS envelope. */
export interface SessionEvent {
  type: string;
  data: Record<string, unknown>;
  timestamp?: string | number;
  provenance?: Record<string, unknown>;
}

export type SessionEvidenceKind =
  | 'http' | 'proxy' | 'usage' | 'routing' | 'inventory' | 'outcome';

type Fields = Record<string, unknown>;
type Projection = (value: unknown) => unknown;

function record(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Fields : undefined;
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 256 &&
    /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/.test(value) && !value.includes('://')
    ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value : undefined;
}

function boolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function canonicalSessionIdentifier(value: unknown): string | undefined {
  if (typeof value === 'number') return count(value)?.toString();
  if (typeof value !== 'string') return undefined;
  if (/^\d+$/.test(value)) return value.replace(/^0+(?=\d)/, '');
  return identifier(value);
}

function oneOf(...values: readonly unknown[]): Projection {
  return value => values.includes(value) ? value : undefined;
}

function fields(source: Fields, rules: ReadonlyArray<readonly [string, string, Projection]>): Fields {
  const result: Fields = {};
  for (const [from, to, project] of rules) {
    const value = project(source[from] === undefined ? source[to] : source[from]);
    if (value !== undefined) result[to] = value;
  }
  return result;
}

function iso(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|[+-](\d\d):(\d\d))$/.exec(value);
  if (!parts) return undefined;
  const [, year, month, day, hour, minute, second, , offsetHour = '0', offsetMinute = '0'] = parts;
  const leap = +year % 4 === 0 && (+year % 100 !== 0 || +year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (+month < 1 || +month > 12 || +day < 1 || +day > monthDays[+month - 1] ||
      +hour > 23 || +minute > 59 || +second > 59 || +offsetHour > 23 || +offsetMinute > 59) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? value : undefined;
}

function epoch(value: unknown, multiplier: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  const milliseconds = value * multiplier;
  if (milliseconds > 8.64e15 || !Number.isSafeInteger(Math.round(milliseconds))) return undefined;
  return value;
}

function timestamp(source: Fields, seconds = false): string | number | undefined {
  return iso(source.timestamp) ??
    (seconds ? epoch(source.timestamp, 1000) : undefined) ??
    epoch(source.ts, seconds ? 1000 : 1);
}

function event(type: string, data: Fields, source: Fields, seconds = false): SessionEvent {
  const time = timestamp(source, seconds);
  return { type, data, ...(time !== undefined ? { timestamp: time } : {}) };
}

function status(value: unknown): number | undefined {
  const number = count(value);
  return number !== undefined && number >= 100 && number <= 599 ? number : undefined;
}

function nullable(project: Projection): Projection {
  return value => value === null ? null : project(value);
}

function identifiers(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map(identifier).filter((item): item is string => item !== undefined)
    : undefined;
}

function apiPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('/') ||
      value.startsWith('//') || /[?#@\\\s]/.test(value)) return undefined;
  return /^\/[A-Za-z0-9_./:-]*$/.test(value) ? value : undefined;
}

function usagePath(value: unknown): string | undefined {
  return typeof value === 'string' ? apiPath(value.split(/[?#]/, 1)[0]) : undefined;
}

function errorIdentifier(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : undefined;
}

function agentName(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 119 && /^[A-Za-z0-9_.:/-]+$/.test(value) &&
    !value.includes('://') ? value : undefined;
}

function steering(value: unknown): Fields | undefined {
  const source = record(value);
  if (!source || (source.type !== 'timeout' && source.type !== 'ai_credit' && source.type !== 'token') ||
      typeof source.threshold !== 'number' || ![80, 90, 95, 99].includes(source.threshold)) return undefined;
  return { type: source.type, threshold: source.threshold };
}

function steeringDelivery(value: unknown): Fields | undefined {
  const source = record(value);
  if (!source || (source.type !== 'timeout' && source.type !== 'ai_credit') ||
      typeof source.first !== 'boolean' ||
      !(source.conversation === null ||
        typeof source.conversation === 'string' && /^[a-f0-9]{12}$/.test(source.conversation))) {
    return undefined;
  }
  if (!(source.trigger === 'threshold' && typeof source.threshold === 'number' &&
    [80, 90, 95, 99].includes(source.threshold)) &&
      !(source.trigger === 'little_left' && source.threshold === null)) return undefined;
  return {
    type: source.type, trigger: source.trigger, threshold: source.threshold,
    conversation: source.conversation, first: source.first,
  };
}

const USAGE_FIELDS: ReadonlyArray<readonly [string, string, Projection]> = [
  ['session_id', 'sessionId', canonicalSessionIdentifier],
  ['parent_tool_use_id', 'parentToolUseId', canonicalSessionIdentifier],
  ['parent_tool_call_id', 'parentToolCallId', canonicalSessionIdentifier],
  ['agent_id', 'agentId', canonicalSessionIdentifier], ['step_index', 'stepIndex', count],
  ['request_id', 'requestId', canonicalSessionIdentifier], ['provider', 'provider', identifier],
  ['model', 'model', identifier], ['path', 'path', usagePath], ['status', 'status', status],
  ['duration_ms', 'durationMs', finite],
  ['purpose', 'purpose', identifier],
  ['x_initiator', 'xInitiator', identifier],
  ['caller_source', 'callerSource', oneOf('awf', 'caller_header')],
  ['agent_name', 'agentName', agentName], ['steering', 'steering', steering],
  ['steering_delivery', 'steeringDelivery', steeringDelivery],
  ['ai_credits_this_response', 'aic', finite], ['ai_credits_total', 'totalAic', finite],
  ['premium_requests', 'premiumRequests', finite],
];

function rankedChoices(value: unknown): Fields[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item, index) => {
    const source = record(item);
    return { rank: index + 1, ...(source ? fields(source, [
      ['id', 'id', canonicalSessionIdentifier], ['model', 'model', identifier],
      ['effort', 'effort', nullable(identifier)],
    ]) : {}) };
  });
}

function router(value: unknown): Fields | null | undefined {
  if (value === null) return null;
  const source = record(value);
  if (!source) return undefined;
  const name = identifier(source.name);
  const version = identifier(source.version);
  return name && version ? { name, version } : undefined;
}

function objective(value: unknown): Fields | string | null | undefined {
  if (value === null) return null;
  const source = record(value);
  return source ? fields(source, [['goal', 'goal', identifier], ['mode', 'mode', identifier]])
    : identifier(value);
}

const ROUTING_FIELDS: ReadonlyArray<readonly [string, string, Projection]> = [
  ['_schema', 'schema', identifier],
  ['stage', 'stage', identifier], ['purpose', 'purpose', identifier], ['attempt', 'attempt', count],
  ['classifier_model', 'classifierModel', nullable(identifier)],
  ['classifier_effort', 'classifierEffort', nullable(identifier)],
  ['objective', 'objective', objective], ['provider', 'provider', identifier],
  ['selected_id', 'selectedId', canonicalSessionIdentifier], ['selected_model', 'selectedModel', identifier],
  ['selected_effort', 'selectedEffort', nullable(identifier)],
  ['selected_provider', 'selectedProvider', identifier], ['selected_endpoint', 'selectedEndpoint', apiPath],
  ['wire_model', 'wireModel', identifier], ['endpoint', 'endpoint', apiPath],
  ['selection_source', 'selectionSource', oneOf('router', 'fallback')],
  ['fallback_reason', 'fallbackReason', nullable(errorIdentifier)],
  ['fallback_tier', 'fallbackTier', oneOf('standard', 'premium', 'unclassified', 'lightweight', 'none', null)],
  ['degraded_classification', 'degradedClassification', boolean],
  ['degraded_reason', 'degradedReason', nullable(identifier)],
  ['classifier_attempts', 'classifierAttempts', count], ['eligible_choices', 'eligibleChoices', count],
  ['catalogue_overlap', 'catalogueOverlap', nullable(count)],
  ['latency_ms', 'latencyMs', finite], ['mode', 'mode', nullable(identifier)], ['router', 'router', router],
  ['ranked_choices', 'rankedChoices', rankedChoices],
  ['phase', 'phase', identifier], ['code', 'code', identifier],
  ['request_id', 'requestId', canonicalSessionIdentifier],
  ['routed', 'routed', value => boolean(value) ?? identifier(value)],
  ['deviations', 'deviations', identifiers], ['unavailable', 'unavailable', identifiers],
  ['requested_model', 'requestedModel', identifier],
  ['requested_effort', 'requestedEffort', nullable(identifier)],
  ['requested_endpoint', 'requestedEndpoint', apiPath], ['upstream_endpoint', 'upstreamEndpoint', apiPath],
  ['outcome', 'outcome', identifier], ['status', 'status', status],
  ['error_code', 'errorCode', errorIdentifier], ['error_type', 'errorType', errorIdentifier],
  ['error_source', 'errorSource', oneOf('upstream', 'awf')],
  ['labels', 'labels', value => {
    if (value === null) return null;
    const source = record(value);
    return source ? fields(source, [
      ['task_type', 'task_type', identifier], ['scope', 'scope', identifier],
      ['task_complexity', 'task_complexity', identifier],
    ]) : undefined;
  }],
];

function usage(source: Fields): Fields {
  const result = fields(source, USAGE_FIELDS);
  if (source.provider === 'openai' && source.purpose === 'routing_classification' &&
      source.path_source !== 'logical_request' &&
      !(source.path_source === 'canonical_endpoint' && result.path === '/v1/decisions')) {
    delete result.path;
  }
  const tokens = fields(source, [
    ['input_tokens', 'inputTokens', count], ['output_tokens', 'outputTokens', count],
    ['cache_read_tokens', 'cacheReadInputTokens', count],
    ['cache_write_tokens', 'cacheCreationInputTokens', count],
    ['reasoning_tokens', 'reasoningOutputTokens', count], ['total_tokens', 'totalTokens', count],
    ['input_tokens_include_cache', 'inputTokensIncludeCache', boolean],
  ]);
  const canonical = record(source.usage);
  if (canonical) Object.assign(tokens, fields(canonical, [
    ['inputTokens', 'inputTokens', count], ['outputTokens', 'outputTokens', count],
    ['cacheReadInputTokens', 'cacheReadInputTokens', count],
    ['cacheCreationInputTokens', 'cacheCreationInputTokens', count],
    ['reasoningOutputTokens', 'reasoningOutputTokens', count], ['totalTokens', 'totalTokens', count],
    ['inputTokensIncludeCache', 'inputTokensIncludeCache', boolean],
  ]));
  if (Object.keys(tokens).length) result.usage = tokens;
  else if (source.usage === null) result.usage = null;
  const billing = record(source.billing);
  if (result.premiumRequests === undefined && billing) {
    const premiumRequests = finite(billing.premium_requests);
    if (premiumRequests !== undefined) result.premiumRequests = premiumRequests;
  }
  return result;
}

function host(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 260 || value === '-' ||
      /[/?#@\\\s]/.test(value)) return undefined;
  return /^[A-Za-z0-9.[\]:-]+$/.test(value) ? value : undefined;
}

function http(source: Fields): Fields {
  return fields(source, [
    ['host', 'host', host],
    ['method', 'method', oneOf('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'CONNECT', 'TRACE')],
    ['statusCode', 'status', status], ['decision', 'decision', identifier],
    ['bytes', 'bytes', count], ['duration_ms', 'durationMs', finite],
  ]);
}

const OBSERVATION_FIELDS: ReadonlyArray<readonly [string, string, Projection]> = [
  ['event', 'event', identifier], ['level', 'level', oneOf('debug', 'info', 'warn', 'error', 'trace')],
  ['status', 'status', status], ['request_id', 'requestId', canonicalSessionIdentifier],
];

function routingPair(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 512 && !value.includes('://') &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.:/-]+@[A-Za-z0-9_.-]+$/.test(value) ? value : undefined;
}

function adaptiveRouting(source: Fields): Fields {
  return fields(source, [
    ['v', 'v', count], ['workflow', 'workflow', identifier],
    ['run', 'run', value => {
      const source = record(value);
      if (!source) return undefined;
      const id = canonicalSessionIdentifier(source.id);
      const attempt = count(source.attempt);
      return id !== undefined && attempt !== undefined && attempt > 0 ? { id, attempt } : undefined;
    }],
    ['generation', 'generation', nullable(identifier)], ['mode', 'mode', oneOf('observe', 'live', null)],
    ['scope', 'scope', nullable(identifier)], ['role', 'role', oneOf('observe', 'serve', 'test', 'probe', 'ordinary')],
    ['explore_allowed', 'exploreAllowed', boolean], ['selected', 'selected', routingPair],
    ['ordinary', 'ordinary', routingPair], ['would', 'would', nullable(routingPair)],
    ['incumbent', 'incumbent', nullable(value => {
      const source = record(value);
      if (!source) return undefined;
      const before = source.before === null ? null : routingPair(source.before);
      const after = source.after === null ? null : routingPair(source.after);
      return before !== undefined && after !== undefined ? { before, after } : undefined;
    })],
    ['costs', 'costs', value => {
      const source = record(value);
      if (!source) return undefined;
      const result: Fields = {};
      for (const [pair, value] of Object.entries(source)) {
        const cost = record(value);
        const credits = finite(cost?.credits);
        if (routingPair(pair) && cost && credits !== undefined &&
            (cost.basis === 'measured' || cost.basis === 'estimated')) {
          result[pair] = { credits, basis: cost.basis };
        }
      }
      return result;
    }],
    ['concurrency', 'concurrency', nullable(value => {
      const source = record(value);
      if (!source) return undefined;
      const turn = boolean(source.turn);
      const inFlight = count(alias(source, 'inFlight', 'in_flight'));
      const capacity = source.capacity === null ? null : finite(source.capacity);
      return turn !== undefined && inFlight !== undefined && capacity !== undefined
        ? { turn, in_flight: inFlight, capacity } : undefined;
    })],
    ['reason', 'reason', errorIdentifier],
  ]);
}

function proxy(source: Fields): SessionEvent[] {
  const rawAdaptiveSelection = source.event === 'adaptive_selection';
  if (rawAdaptiveSelection || source.type === 'firewall.adaptive_routing' ||
      source.type === 'firewall.routing_learning') {
    const receipt = rawAdaptiveSelection ? source : record(source.data) ?? source;
    const epochMilliseconds = rawAdaptiveSelection ? undefined : epoch(source.timestamp, 1);
    const clock = epochMilliseconds === undefined ? source : { ts: epochMilliseconds };
    return normalized('firewall.adaptive_routing', adaptiveRouting(receipt), clock);
  }
  if (source.event === 'token_usage' || source.type === 'firewall.token_usage' || source.type === 'usage.report') {
    return normalized('firewall.token_usage', usage(source), source);
  }
  if (source.event === 'model_routing' || source.type === 'firewall.model_routing') {
    return normalized('firewall.model_routing', fields(source, ROUTING_FIELDS), source);
  }
  // The proxy's stdout spelling differs from its dedicated audit-file spelling.
  if (source.event === 'UPSTREAM_ERROR_RESPONSE' || source.event === 'upstream_error_response') {
    return normalized('firewall.upstream_error', fields(source, [
      ['request_id', 'requestId', canonicalSessionIdentifier], ['provider', 'provider', identifier],
      ['model', 'model', identifier], ['status', 'httpStatus', status],
      ['error_code', 'errorCode', errorIdentifier], ['error_type', 'errorType', errorIdentifier],
      ['error_param', 'errorParam', errorIdentifier],
    ]), source);
  }
  const data = fields(source, OBSERVATION_FIELDS);
  if (data.requestId === undefined) {
    const requestId = canonicalSessionIdentifier(source.rid);
    if (requestId !== undefined) data.requestId = requestId;
  }
  if (source.event === 'ai_credit_steering' || source.event === 'timeout_steering' || source.event === 'token_steering') {
    Object.assign(data, fields(source, [
      ['threshold', 'threshold', oneOf(50, 75, 80, 90, 95, 99, null)],
      ['trigger', 'trigger', oneOf('threshold', 'little_left', 'hit')],
      ['conversation', 'conversation', value =>
        value === null || typeof value === 'string' && /^[a-f0-9]{12}$/.test(value) ? value : undefined],
    ]));
    return normalized('firewall.steering', data, source);
  }
  return normalized('firewall.event', data, source);
}

function normalized(type: string, data: Fields, source: Fields, seconds = false): SessionEvent[] {
  return Object.keys(data).length ? [event(type, data, source, seconds)] : [];
}

function alias(source: Fields, camel: string, snake: string): unknown {
  return source[camel] === undefined ? source[snake] : source[camel];
}

function runtimeRoutingModels(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map(value => {
    const model = record(value);
    if (!model) return value;
    const capabilities = record(model.capabilities);
    const supports = record(capabilities?.supports);
    const limits = record(capabilities?.limits);
    const efforts = alias(model, 'supportedReasoningEfforts', 'supported_reasoning_efforts');
    const context = alias(model, 'contextWindowTokens', 'context_window_tokens');
    return {
      modelId: model.id === undefined ? alias(model, 'modelId', 'model_id') : model.id,
      supportedEndpoints: alias(model, 'supportedEndpoints', 'supported_endpoints'),
      supportedReasoningEfforts: efforts === undefined && Array.isArray(supports?.reasoning_effort)
        ? supports.reasoning_effort : efforts,
      contextWindowTokens: context === undefined ? limits?.max_context_window_tokens : context,
    };
  });
}

function inventory(source: Fields): Fields | undefined {
  let endpoints: unknown = source.endpoints;
  if (endpoints === undefined) {
    const providers = record(source.providers);
    if (!providers) return undefined;
    endpoints = Object.entries(providers).map(([provider, value]) => {
      const endpoint = record(value);
      return endpoint ? { ...endpoint, provider } : undefined;
    });
  }
  if (!Array.isArray(endpoints)) return undefined;
  const result: Fields[] = [];
  for (const value of endpoints) {
    const endpoint = record(value);
    const provider = identifier(endpoint?.provider);
    if (!endpoint || !provider ||
        endpoint.configured !== undefined && typeof endpoint.configured !== 'boolean') return undefined;
    const output: Fields = { provider };
    if (typeof endpoint.configured === 'boolean') output.configured = endpoint.configured;
    if (endpoint.models === null && typeof endpoint.configured !== 'boolean') return undefined;
    if (endpoint.models !== null && endpoint.models !== undefined) {
      if (!Array.isArray(endpoint.models) || endpoint.models.some(model => !identifier(model))) return undefined;
      output.models = [...endpoint.models];
    }
    let models = alias(endpoint, 'routingModels', 'routing_models');
    if (models === undefined && endpoint.model_metadata !== undefined) {
      models = runtimeRoutingModels(endpoint.model_metadata);
    }
    if (models === undefined) models = alias(source, 'routingModels', 'routing_models');
    if (models !== undefined && models !== null) {
      if (!Array.isArray(models)) return undefined;
      const routingModels: Fields[] = [];
      for (const value of models) {
        const model = record(value);
        const modelId = model && identifier(alias(model, 'modelId', 'model_id'));
        if (!model || !modelId) return undefined;
        const projected: Fields = { modelId };
        for (const [camel, snake, project] of [
          ['supportedEndpoints', 'supported_endpoints', (value: unknown) =>
            identifier(value) ?? apiPath(value)],
          ['supportedReasoningEfforts', 'supported_reasoning_efforts', (value: unknown) =>
            typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : undefined],
        ] as const) {
          const values = alias(model, camel, snake);
          if (values === null || values === undefined) continue;
          if (!Array.isArray(values) || values.some(value => project(value) === undefined)) return undefined;
          projected[camel] = [...values];
        }
        const context = alias(model, 'contextWindowTokens', 'context_window_tokens');
        if (context !== undefined && context !== null) {
          if (count(context) === undefined || (context as number) < 1) return undefined;
          projected.contextWindowTokens = context;
        }
        routingModels.push(projected);
      }
      output.routingModels = routingModels;
    }
    result.push(output);
  }
  const complete = alias(source, 'modelsFetchComplete', 'models_fetch_complete');
  if (complete !== undefined && typeof complete !== 'boolean') return undefined;
  return { endpoints: result, ...(complete !== undefined ? { modelsFetchComplete: complete } : {}) };
}

/** Project only declared metadata; never pass source payloads through. */
export function normalizeSessionEvidence(kind: SessionEvidenceKind, value: unknown): SessionEvent[] {
  const source = record(value);
  if (!source) return [];
  switch (kind) {
    case 'http': return normalized('firewall.http_access', http(source), source, true);
    case 'usage': return normalized('firewall.token_usage', usage(source), source);
    case 'routing': return normalized('firewall.model_routing', fields(source, ROUTING_FIELDS), source);
    case 'proxy': return proxy(source);
    case 'inventory': {
      const data = inventory(source);
      return data ? [event('model.inventory', data, source)] : [];
    }
    case 'outcome': return normalized('model_routing.outcome', fields(source, [
      ['status', 'status', identifier], ['wire_model', 'wireModel', identifier],
      ['effective_endpoint', 'effectiveEndpoint', apiPath], ['selected_endpoint', 'selectedEndpoint', apiPath],
      ['effort', 'effort', nullable(identifier)], ['applied_effort', 'appliedEffort', nullable(identifier)],
      ['failure_code', 'failureCode', errorIdentifier],
    ]), source);
  }
}
