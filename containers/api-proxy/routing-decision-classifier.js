'use strict';

const { logRequest, sanitizeForLog } = require('./logging');
const { ADMISSION_MODES, evaluateModelAdmission } = require('./model-admission');
const { stripRedundantProviderPrefix } = require('./model-utils');
const { DECISIONS_PATH, SYSTEM_ONE_PATH } = require('./proxy-utils');
const { CLASSIFIER_MESSAGE_OVERHEAD_TOKENS, parseProviderEnvelope } = require('./routing-classifier');
const {
  AXIS_NAMES, MAX_PLANNING_REQUEST_BYTES, getSerializedByteLength, validateClassifierResult,
} = require('./routing-contract');
const { createRoutingError } = require('./routing-errors');

const CONVERSATION_BOUNDARY = '\n\n<conversation_data>\n';
const DECISION_PROVIDERS = {
  copilot: { canonical: 'github-copilot', protocols: ['systemone', 'decisions'] },
  openai: { canonical: 'openai', protocols: ['decisions'] },
};
const DECISION_ADAPTERS = {
  systemone: {
    path: SYSTEM_ONE_PATH,
    buildBody: buildSystemOneBody,
    readAnswers: response => response?.answers,
    probability: (answer, value) => answer.probabilities?.[value],
  },
  decisions: {
    path: DECISIONS_PATH,
    buildBody: buildDecisionsBody,
    readAnswers: response => indexDecisionsAnswers(response?.answers),
    probability: (answer, value) => {
      if (!Array.isArray(answer.probabilities)) return undefined;
      const entries = answer.probabilities.filter(entry => entry?.value === value);
      return entries.length === 1 ? entries[0].probability : undefined;
    },
  },
};

function supportsDecisionClassifier(provider) {
  return Object.hasOwn(DECISION_PROVIDERS, provider);
}

function decisionEvidence(prompt) {
  const start = prompt.indexOf(CONVERSATION_BOUNDARY);
  if (start < 0 || start !== prompt.lastIndexOf(CONVERSATION_BOUNDARY) ||
      !prompt.endsWith('\n</conversation_data>')) {
    throw createRoutingError('routing_contract_error', 'The router decision plan has an invalid conversation boundary');
  }
  return prompt.slice(start);
}

function logDecisionOutcome(model, outcome, reason) {
  logRequest('info', 'routing_decision_classifier', { model: sanitizeForLog(model), outcome, reason });
}

function buildSystemOneBody(wireModel, plan, evidence) {
  const questions = Object.fromEntries(AXIS_NAMES.map(name => {
    const { instructions, choices } = plan.decision_plan.questions[name];
    return [name, {
      type: 'choice',
      instructions,
      criteria: Object.fromEntries(choices.map(({ value, description }) => [value, description ?? null])),
    }];
  }));
  return {
    model: wireModel,
    state: `${plan.system_prompt}\n\n${plan.decision_plan.shared_instructions}${evidence}`,
    questions,
  };
}

function buildDecisionsBody(wireModel, plan, evidence) {
  return {
    model: wireModel,
    input: [
      { role: 'developer', content: plan.system_prompt },
      { role: 'user', content: `${plan.decision_plan.shared_instructions}${evidence}` },
    ],
    questions: AXIS_NAMES.map(name => ({ name, type: 'choice', ...plan.decision_plan.questions[name] })),
  };
}

function selectDecisionClassifier(plan, { snapshot, eligibilityRequest, policy }) {
  const { provider } = snapshot;
  if (!plan.decision_plan || !supportsDecisionClassifier(provider)) return null;
  const { canonical, protocols } = DECISION_PROVIDERS[provider];
  const evidence = decisionEvidence(plan.prompt);
  const models = snapshot.configured && snapshot.discovery === 'complete' && Array.isArray(snapshot.models)
    ? snapshot.models : [];
  for (const identity of plan.ranked_decision_choices) {
    if (!identity.startsWith(`${canonical}/`)) {
      logDecisionOutcome(identity, 'skipped', 'unsupported_backend');
      continue;
    }
    const model = models.find(({ id }) =>
      `${canonical}/${stripRedundantProviderPrefix(id, canonical)}`.toLowerCase() === identity.toLowerCase());
    const protocol = protocols.find(value => model?.protocols?.includes(value) &&
      (value !== 'decisions' || snapshot.decisionsUpstreamPath === DECISIONS_PATH));
    if (!protocol) {
      logDecisionOutcome(identity, 'skipped', 'decision_endpoint_unavailable');
      continue;
    }
    const { path, buildBody } = DECISION_ADAPTERS[protocol];
    const request = { path, body: buildBody(model.id, plan, evidence) };
    const bytes = getSerializedByteLength(request.body);
    if (!Number.isInteger(model.contextWindow) || bytes > MAX_PLANNING_REQUEST_BYTES ||
        bytes + CLASSIFIER_MESSAGE_OVERHEAD_TOKENS + AXIS_NAMES.length > model.contextWindow) {
      logDecisionOutcome(identity, 'skipped', 'classifier_capacity_exhausted');
      continue;
    }
    const admission = evaluateModelAdmission(model.id, provider, {
      mode: ADMISSION_MODES.STATIC, policy, eligibilityRequest,
      pricingOptions: {
        endpoint: protocol,
        githubCopilotBackend: provider === 'copilot',
        purpose: 'routing_classification',
        ...(protocol === 'systemone' ? { upstreamPath: snapshot.systemOneUpstreamPath } : {}),
      },
    });
    if (!admission.admitted) {
      logDecisionOutcome(identity, 'skipped', admission.code);
      continue;
    }
    return { mapping: { choice: { model: identity }, provider }, protocol, request };
  }
  return null;
}

function indexDecisionsAnswers(entries) {
  if (!Array.isArray(entries) || entries.length > AXIS_NAMES.length) return null;
  const answers = Object.create(null);
  for (const answer of entries) {
    const name = answer?.name;
    if (!AXIS_NAMES.includes(name) || Object.hasOwn(answers, name)) return null;
    answers[name] = answer;
  }
  return answers;
}

function decodeDecisionResponse(protocol, body, questions) {
  const { readAnswers, probability } = DECISION_ADAPTERS[protocol];
  const response = parseProviderEnvelope(body);
  const answers = readAnswers(response);
  if (response?.refusal || answers?.refusal ||
      AXIS_NAMES.some(name => answers?.[name]?.type === 'refusal')) {
    return { reason: 'decision_classifier_refused' };
  }
  const invalid = { reason: 'invalid_classifier_output' };
  if (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
      Object.keys(answers).length !== AXIS_NAMES.length) return invalid;

  const selected = {};
  for (const name of AXIS_NAMES) {
    const answer = answers[name];
    if (answer?.type !== 'choice' || !questions[name].choices.some(({ value }) => value === answer.choice)) return invalid;
    selected[name] = answer.choice;
  }
  if (selected.task_type === 'unknown') {
    for (const name of AXIS_NAMES) selected[name] = 'unknown';
  } else {
    for (const name of AXIS_NAMES) {
      if (selected[name] !== 'unknown') continue;
      let highest = -1;
      for (const { value } of questions[name].choices) {
        if (value === 'unknown') continue;
        const score = probability(answers[name], value);
        if (!Number.isFinite(score) || score < 0 || score > 1) return invalid;
        if (score <= highest) continue;
        highest = score;
        selected[name] = value;
      }
    }
  }
  const { mode, ...labels } = selected;
  const classification = validateClassifierResult({ labels, mode });
  return classification ? { classification } : invalid;
}

module.exports = { decodeDecisionResponse, logDecisionOutcome, selectDecisionClassifier, supportsDecisionClassifier };
