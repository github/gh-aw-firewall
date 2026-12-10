'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeAdaptiveSelection, writeRoutingRecord } = require('./routing-persistence');
const { recordSubagentSelection } = require('./routing-observation-records');
const { resetCopilotInteractionIdForTests } = require('./request-headers');
const { createRoutingObserver } = require('./routing-runtime');

describe('routing persistence', () => {
  let directory;
  let saved;
  const keys = [
    'AWF_TOKEN_LOG_DIR', 'AWF_VERSION', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT',
    'GITHUB_REPOSITORY', 'GITHUB_WORKFLOW_REF',
  ];

  beforeEach(() => {
    saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-routing-logs-'));
    process.env.AWF_TOKEN_LOG_DIR = directory;
    process.env.AWF_VERSION = '1.2.3';
    resetCopilotInteractionIdForTests();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    resetCopilotInteractionIdForTests();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function readRecords() {
    return fs.readFileSync(path.join(directory, 'model-routing.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
  }

  test('appends classification, successful and degraded selections, failures, and request outcomes', () => {
    const consoleLog = jest.fn();
    const observer = createRoutingObserver(consoleLog);
    const records = [
      { stage: 'classification', attempt: 1, classifier_model: 'provider/model', classifier_effort: 'low' },
      { stage: 'selection', selected_model: 'provider/model', selected_effort: 'low', degraded_classification: false },
      { stage: 'selection', selected_model: 'provider/model', degraded_classification: true,
        degraded_reason: 'invalid_classifier_output', labels: null, mode: null },
      { stage: 'failure', code: 'no_route', detail: 'The router found no eligible model choice' },
      {
        stage: 'request', request_id: 'request-1', outcome: 'completed', status: 200, routed: 'as_selected',
        requested_endpoint: '/responses', upstream_endpoint: '/chat/completions',
      },
      { stage: 'request', request_id: 'request-2', outcome: 'rejected', status: 403, routed: 'deviated' },
    ];
    for (const record of records) observer.record(record);
    const written = readRecords();
    expect(written).toHaveLength(records.length);
    records.forEach((record, index) => expect(written[index]).toMatchObject({
      ...record, _schema: 'model-routing/v1.2.3', event: 'model_routing',
      timestamp: expect.any(String),
    }));
    expect(consoleLog).toHaveBeenCalledTimes(records.length);
  });

  test('persists error_code, error_type and error_source on request records', () => {
    writeRoutingRecord({
      stage: 'request', request_id: 'request-1', outcome: 'failed', status: 400,
      error_code: 'unsupported_reasoning_effort', error_type: 'invalid_request_error', error_source: 'awf',
    });

    expect(readRecords()[0]).toMatchObject({
      stage: 'request', request_id: 'request-1', outcome: 'failed', status: 400,
      error_code: 'unsupported_reasoning_effort', error_type: 'invalid_request_error', error_source: 'awf',
    });
  });

  test('does not publish the private options summary in selection logs', () => {
    writeRoutingRecord({ stage: 'selection', routeOptions: { options: [] } });
    const [record] = readRecords();
    expect(record).not.toHaveProperty('routeOptions');
  });

  test('persists selection_source, fallback_reason, and fallback_tier on selection records', () => {
    writeRoutingRecord({
      stage: 'selection',
      selection_source: 'fallback',
      fallback_reason: 'no_route',
      fallback_tier: 'standard',
      router: null,
      ranked_choices: null,
    });
    expect(readRecords()[0]).toMatchObject({
      stage: 'selection',
      selection_source: 'fallback',
      fallback_reason: 'no_route',
      fallback_tier: 'standard',
      router: null,
      ranked_choices: null,
    });
  });

  test('persists protected subagent_selection records with effort and selection_source', () => {
    const observer = createRoutingObserver(jest.fn());
    recordSubagentSelection(observer, {
      role: 'failure-classifier',
      provider: 'copilot',
      wire_model: 'claude-haiku-5.5',
      effort: 'medium',
      selection_source: 'router',
    });
    recordSubagentSelection(observer, {
      role: 'fallback-helper',
      provider: 'openai',
      wire_model: 'gpt-5.4-mini',
      effort: null,
      selection_source: 'tier_fallback',
    });

    const [routerRec, fallbackRec] = readRecords();
    expect(routerRec).toEqual({
      _schema: 'model-routing/v1.2.3',
      timestamp: expect.any(String),
      event: 'model_routing',
      stage: 'subagent_selection',
      role: 'failure-classifier',
      provider: 'copilot',
      wire_model: 'claude-haiku-5.5',
      effort: 'medium',
      selection_source: 'router',
    });
    expect(fallbackRec).toEqual({
      _schema: 'model-routing/v1.2.3',
      timestamp: expect.any(String),
      event: 'model_routing',
      stage: 'subagent_selection',
      role: 'fallback-helper',
      provider: 'openai',
      wire_model: 'gpt-5.4-mini',
      effort: null,
      selection_source: 'tier_fallback',
    });
  });

  test('persists agent_name and caller_source on request records', () => {
    writeRoutingRecord({
      stage: 'request', request_id: 'request-1', outcome: 'completed', status: 200,
      purpose: 'subagent', agent_name: 'file-summarizer', caller_source: 'caller_header',
    });
    writeRoutingRecord({
      stage: 'request', request_id: 'request-2', outcome: 'completed', status: 200,
      purpose: 'agent', caller_source: 'caller_header',
    });
    const [subagent, main] = readRecords();
    expect(subagent).toMatchObject({
      stage: 'request', request_id: 'request-1',
      purpose: 'subagent', agent_name: 'file-summarizer', caller_source: 'caller_header',
    });
    expect(main).toMatchObject({ stage: 'request', request_id: 'request-2', purpose: 'agent', caller_source: 'caller_header' });
    expect(main).not.toHaveProperty('agent_name');
  });

  test('selection carries the stable interaction and optional Actions identity', () => {
    process.env.GITHUB_RUN_ID = '12345';
    process.env.GITHUB_RUN_ATTEMPT = '2';
    process.env.GITHUB_REPOSITORY = 'owner/repo';
    process.env.GITHUB_WORKFLOW_REF = 'owner/repo/.github/workflows/test.yml@refs/heads/main';
    writeRoutingRecord({ stage: 'selection' });
    expect(readRecords()[0]).toMatchObject({
      interaction_id: '12345-2',
      github_repository: 'owner/repo',
      github_workflow_ref: process.env.GITHUB_WORKFLOW_REF,
    });
  });

  test('non-Actions selection omits repository and workflow but retains a stable interaction ID', () => {
    writeRoutingRecord({ stage: 'selection' });
    writeRoutingRecord({ stage: 'selection' });
    const records = readRecords();
    expect(records[0].interaction_id).toBe(records[1].interaction_id);
    expect(records[0].interaction_id).toEqual(expect.any(String));
    expect(records[0]).not.toHaveProperty('github_repository');
    expect(records[0]).not.toHaveProperty('github_workflow_ref');
  });

  test('does not persist conversation, classifier prompts, raw output, or credentials', () => {
    writeRoutingRecord({
      stage: 'selection',
      conversation_sha256: 'a'.repeat(64),
      conversation: 'private conversation',
      prompt: 'private classifier prompt',
      system_prompt: 'private system prompt',
      raw_output: 'private classifier output',
      authorization: 'private credential',
    });
    const record = readRecords()[0];
    expect(record.conversation_sha256).toBe('a'.repeat(64));
    expect(JSON.stringify(record)).not.toContain('private');
  });

  test('uses the development schema fallback', () => {
    delete process.env.AWF_VERSION;
    writeRoutingRecord({ stage: 'failure', code: 'no_route' });
    expect(readRecords()[0]._schema).toBe('model-routing/v0.0.0-dev');
  });

  test('write and console failures never escape the observer', () => {
    const observer = createRoutingObserver(() => { throw new Error('console unavailable'); });
    observer.record({ stage: 'selection' });
    expect(readRecords()).toHaveLength(1);
    fs.rmSync(directory, { recursive: true });
    fs.writeFileSync(directory, 'not a directory');
    expect(() => observer.record({ stage: 'failure', code: 'no_route' })).not.toThrow();
  });

  test('refuses to follow log symlinks or append to hardlinked files', () => {
    const target = path.join(directory, 'target');
    const log = path.join(directory, 'model-routing.jsonl');
    fs.writeFileSync(target, 'unchanged');
    fs.symlinkSync(target, log);
    writeRoutingRecord({ stage: 'selection' });
    expect(fs.readFileSync(target, 'utf8')).toBe('unchanged');
    fs.unlinkSync(log);
    fs.linkSync(target, log);
    writeRoutingRecord({ stage: 'selection' });
    expect(fs.readFileSync(target, 'utf8')).toBe('unchanged');
  });

  test('restricts an existing routing log to owner-only permissions before appending', () => {
    const log = path.join(directory, 'model-routing.jsonl');
    fs.writeFileSync(log, '', { mode: 0o644 });
    fs.chmodSync(log, 0o644);

    writeRoutingRecord({ stage: 'selection' });

    expect(fs.statSync(log).mode & 0o777).toBe(0o600);
    expect(readRecords()).toHaveLength(1);
  });
});

describe('adaptive selection receipts', () => {
  let directory;
  let saved;

  beforeEach(() => {
    saved = process.env.AWF_TOKEN_LOG_DIR;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-adaptive-logs-'));
    process.env.AWF_TOKEN_LOG_DIR = directory;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.AWF_TOKEN_LOG_DIR;
    else process.env.AWF_TOKEN_LOG_DIR = saved;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  test('appends one owner-only line per receipt, with a timestamp', () => {
    const receipt = { event: 'adaptive_selection', v: 2, role: 'test', selected: 'github-copilot/model-a@high' };
    expect(writeAdaptiveSelection(receipt)).toBe(true);
    expect(writeAdaptiveSelection({ ...receipt, role: 'serve' })).toBe(true);
    const file = path.join(directory, 'adaptive-selection.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(lines).toEqual([
      { ...receipt, timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
      { ...receipt, role: 'serve', timestamp: expect.any(String) },
    ]);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test('never follows a link, and reports the lost write instead of throwing', () => {
    const target = path.join(directory, 'elsewhere.jsonl');
    fs.writeFileSync(target, '');
    fs.symlinkSync(target, path.join(directory, 'adaptive-selection.jsonl'));
    expect(writeAdaptiveSelection({ event: 'adaptive_selection' })).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('');
  });
});
