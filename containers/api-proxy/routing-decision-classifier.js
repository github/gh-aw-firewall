'use strict';

const { logRequest, sanitizeForLog } = require('./logging');
const { ADMISSION_MODES, evaluateModelAdmission } = require('./model-admission');
const { stripRedundantProviderPrefix } = require('./model-utils');
const { CLASSIFIER_MESSAGE_OVERHEAD_TOKENS, parseProviderEnvelope } = require('./routing-classifier');
const {
  AXIS_NAMES, MAX_PLANNING_REQUEST_BYTES, getSerializedByteLength, validateClassifierResult,
} = require('./routing-contract');
const { createRoutingError } = require('./routing-errors');

const PROVIDER = 'copilot';
const CANONICAL_PROVIDER = 'github-copilot';
const SYSTEM_ONE_PATH = '/v1/systemone';
const CONVERSATION_BOUNDARY = '\n\n<conversation_data>\n';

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

function buildSystemOneRequest(wireModel, plan, evidence) {
  const questions = Object.fromEntries(AXIS_NAMES.map(name => {
    const { instructions, choices } = plan.decision_plan.questions[name];
    return [name, {
      type: 'choice',
      instructions,
      criteria: Object.fromEntries(choices.map(({ value, description }) => [value, description ?? null])),
    }];
  }));
  return {
    path: SYSTEM_ONE_PATH,
    body: {
      model: wireModel,
      state: `${plan.system_prompt}\n\n${plan.decision_plan.shared_instructions}${evidence}`,
      questions,
    },
  };
}

async function selectDecisionClassifier(plan, { getCopilotSnapshot, eligibilityRequest, policy }) {
  if (!plan.decision_plan) return null;
  const evidence = decisionEvidence(plan.prompt);
  let models;
  for (const identity of plan.ranked_decision_choices) {
    if (!identity.startsWith(`${CANONICAL_PROVIDER}/`)) {
      logDecisionOutcome(identity, 'skipped', 'unsupported_backend');
      continue;
    }
    if (!models) {
      const snapshot = await getCopilotSnapshot();
      models = snapshot?.provider === PROVIDER && snapshot.configured && snapshot.discovery === 'complete' &&
        Array.isArray(snapshot.models)
        ? snapshot.models : [];
    }
    const model = models.find(({ id }) =>
      `${CANONICAL_PROVIDER}/${stripRedundantProviderPrefix(id, CANONICAL_PROVIDER)}`.toLowerCase() === identity.toLowerCase());
    if (!model?.protocols?.includes('systemone')) {
      logDecisionOutcome(identity, 'skipped', 'systemone_unavailable');
      continue;
    }
    const request = buildSystemOneRequest(model.id, plan, evidence);
    const bytes = getSerializedByteLength(request.body);
    if (!Number.isInteger(model.contextWindow) || bytes > MAX_PLANNING_REQUEST_BYTES ||
        bytes + CLASSIFIER_MESSAGE_OVERHEAD_TOKENS + AXIS_NAMES.length > model.contextWindow) {
      logDecisionOutcome(identity, 'skipped', 'classifier_capacity_exhausted');
      continue;
    }
    const admission = evaluateModelAdmission(model.id, PROVIDER, {
      mode: ADMISSION_MODES.STATIC, policy, eligibilityRequest,
      pricingOptions: { endpoint: 'systemone', githubCopilotBackend: true },
    });
    if (!admission.admitted) {
      logDecisionOutcome(identity, 'skipped', admission.code);
      continue;
    }
    return { mapping: { choice: { model: identity }, provider: PROVIDER }, request };
  }
  return null;
}

function decodeSystemOne(body, questions) {
  const response = parseProviderEnvelope(body);
  const answers = response?.answers;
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
        const probability = answers[name].probabilities?.[value];
        if (!Number.isFinite(probability) || probability < 0 || probability > 1) return invalid;
        if (probability <= highest) continue;
        highest = probability;
        selected[name] = value;
      }
    }
  }
  const { mode, ...labels } = selected;
  const classification = validateClassifierResult({ labels, mode });
  return classification ? { classification } : invalid;
}

module.exports = { SYSTEM_ONE_PATH, decodeSystemOne, logDecisionOutcome, selectDecisionClassifier };
