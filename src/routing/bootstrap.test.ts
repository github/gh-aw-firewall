import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WrapperConfig } from '../types';
import {
  assertRoutingStateNotExportedToGuest,
  cleanupRoutingState,
  MODEL_ROUTING_BACKEND_PARITY_URL,
  pathsOverlap,
  routingBootstrapTestHelpers,
  RoutingFailureExitError,
  stageRoutingConversation,
  verifyRoutingCompletion,
  waitForRoutingSelection,
} from './bootstrap';

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('../test-helpers/mock-execa.test-utils').execaMockFactory());

const digest = 'a'.repeat(64);
const originalPlatform = process.platform;

function makeConfig(workDir: string, conversationFile: string): WrapperConfig {
  return {
    allowedDomains: ['github.com'],
    agentCommand: 'echo ok',
    logLevel: 'info',
    keepContainers: false,
    workDir,
    buildLocal: false,
    imageRegistry: 'ghcr.io/github/gh-aw-firewall',
    imageTag: 'latest',
    enableApiProxy: true,
    experimentalModelRouting: true,
    images: {
      router: `ghcr.io/example/router:test@sha256:${digest}`,
    },
    modelRouting: {
      objective: { goal: 'cost', mode: 'balanced' },
      task: { conversationFile },
    },
  };
}

// The routing root is derived from the work directory basename, so a
// per-test unique basename keeps parallel suites from sharing it.
function workDirFor(tempDir: string): string {
  return path.join(tempDir, `work-${path.basename(tempDir)}`);
}

const conversation = [{ role: 'user', parts: [{ text: 'please fix the tests' }] }];

function writeConversation(filename: string): void {
  fs.writeFileSync(filename, JSON.stringify(conversation));
}

function changeFileAfterStat(filename: string, before: string, after: string): void {
  fs.writeFileSync(filename, before);
  const { dev, ino } = fs.statSync(filename);
  const nodeFs = jest.requireActual<typeof fs>('fs');
  const fstat = nodeFs.fstatSync;
  const spy = jest.spyOn(nodeFs, 'fstatSync').mockImplementation((...args) => {
    const stat = fstat(...args);
    if (stat.dev === dev && stat.ino === ino) {
      spy.mockRestore();
      fs.writeFileSync(filename, after);
    }
    return stat;
  });
}

describe('routing bootstrap', () => {
  let tempDir: string;

  beforeAll(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
  });

  afterAll(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-routing-test-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('does not stage routing without both opt-in and a routing request', () => {
    const config = makeConfig(workDirFor(tempDir), path.join(tempDir, 'missing.json'));
    for (const optIn of [undefined, false]) {
      config.experimentalModelRouting = optIn;
      expect(stageRoutingConversation(config)).toBeUndefined();
      expect(config.modelRoutingBootstrap).toBeUndefined();
    }
    config.experimentalModelRouting = true;
    delete config.modelRouting;
    expect(stageRoutingConversation(config)).toBeUndefined();
    expect(config.modelRoutingBootstrap).toBeUndefined();
  });

  it('validates and stages one private conversation copy with rewritten config', () => {
    const conversationFile = path.join(tempDir, 'conversation.json');
    writeConversation(conversationFile);
    const config = makeConfig(workDirFor(tempDir), conversationFile);

    const state = stageRoutingConversation(config)!;

    expect(state.inputFile).toBe(path.join(state.inputDir, 'conversation.json'));
    expect(config.modelRouting?.task?.conversationFile).toBe('/run/awf-routing/input/conversation.json');
    expect(config.modelRoutingBootstrap).toBe(state);
    expect(JSON.parse(fs.readFileSync(state.inputFile!, 'utf8'))).toEqual([
      { role: 'user', parts: [{ text: 'please fix the tests' }] },
    ]);
    expect(fs.statSync(state.inputFile!).mode & 0o777).toBe(0o600);
    expect(state.root.startsWith(os.homedir())).toBe(true);

    cleanupRoutingState(config);
    expect(fs.existsSync(state.root)).toBe(false);
  });

  describe('adaptive summary', () => {
    let summaryDir: string;

    beforeEach(() => {
      // Outside every agent-visible path, as ${RUNNER_TEMP} is on a runner.
      summaryDir = fs.mkdtempSync('/var/tmp/awf-adaptive-summary-');
    });

    afterEach(() => {
      fs.rmSync(summaryDir, { recursive: true, force: true });
    });

    function stageWithSummary(prepare: (file: string) => void) {
      const conversationFile = path.join(tempDir, 'conversation.json');
      writeConversation(conversationFile);
      const config = makeConfig(workDirFor(tempDir), conversationFile);
      const summaryFile = path.join(summaryDir, 'adaptive-summary.json');
      prepare(summaryFile);
      config.modelRouting = { ...config.modelRouting!, adaptiveSummaryFile: summaryFile };
      const state = stageRoutingConversation(config)!;
      const descriptor = fs.openSync(state.adaptiveInputFile!, 'r');
      try {
        expect(state.containerAdaptiveInputFile).toBe('/run/awf-routing/input/adaptive-summary.json');
        expect(state.adaptiveInputFile).toBe(path.join(state.inputDir, 'adaptive-summary.json'));
        expect(fs.fstatSync(descriptor).mode & 0o777).toBe(0o600);
        return JSON.parse(fs.readFileSync(descriptor, 'utf8'));
      } finally {
        fs.closeSync(descriptor);
        cleanupRoutingState(config);
      }
    }

    it('stages a private copy of the summary as read before the agent starts', () => {
      const summary = { v: 2, workflow: 'pr-sous-chef', pairs: [] };
      expect(stageWithSummary(file => fs.writeFileSync(file, JSON.stringify(summary))))
        .toEqual({ status: 'present', summary });
    });

    it.each([
      ['missing', () => undefined, { status: 'missing' }],
      ['not JSON', (file: string) => fs.writeFileSync(file, '{'), { status: 'invalid' }],
      ['oversized', (file: string) => fs.writeFileSync(file, JSON.stringify({ pad: 'x'.repeat(40_000) })), { status: 'invalid' }],
      ['a link', (file: string) => {
        const target = `${file}.target`;
        fs.writeFileSync(target, '{}');
        fs.symlinkSync(target, file);
      }, { status: 'invalid' }],
    ])('records a summary that is %s for the proxy to report', (_name, prepare, envelope) => {
      expect(stageWithSummary(prepare)).toEqual(envelope);
    });

    it('stages the available JSON when the summary shrinks after stat', () => {
      expect(stageWithSummary(file => changeFileAfterStat(file, '{} ', '{}')))
        .toEqual({ status: 'present', summary: {} });
    });

    it('stages a 32 KiB summary but rejects it if it grows past that cap after stat', () => {
      const atCap = '{}'.padEnd(32_768);
      expect(stageWithSummary(file => fs.writeFileSync(file, atCap)))
        .toEqual({ status: 'present', summary: {} });
      expect(stageWithSummary(file => changeFileAfterStat(file, atCap, `${atCap} `)))
        .toEqual({ status: 'invalid' });
    });

    it('refuses a summary in an agent-visible path', () => {
      const conversationFile = path.join(tempDir, 'conversation.json');
      writeConversation(conversationFile);
      const config = makeConfig(workDirFor(tempDir), conversationFile);
      config.modelRouting = { ...config.modelRouting!, adaptiveSummaryFile: path.join(config.workDir, 'summary.json') };
      expect(() => stageRoutingConversation(config))
        .toThrow('apiProxy.routing.adaptiveSummaryFile must not be in an agent-visible path');
      expect(config.modelRoutingBootstrap).toBeUndefined();
    });

    it.each([
      ['a home tool directory', (home: string) => path.join(home, '.cache', 'gh-aw', 'summary.json')],
      ["gh-aw's runner temp tree", (_home: string, runnerTemp: string) => path.join(runnerTemp, 'gh-aw', 'summary.json')],
    ])('refuses a summary in %s, which every agent mounts', (_name, place) => {
      const home = fs.mkdtempSync('/var/tmp/awf-routing-home-');
      const runnerTemp = fs.mkdtempSync('/var/tmp/awf-runner-temp-');
      const previous = process.env.RUNNER_TEMP;
      process.env.RUNNER_TEMP = runnerTemp;
      try {
        const conversationFile = path.join(tempDir, 'conversation.json');
        writeConversation(conversationFile);
        const config = { ...makeConfig(workDirFor(tempDir), conversationFile), homeDir: home };
        config.modelRouting = { ...config.modelRouting!, adaptiveSummaryFile: place(home, runnerTemp) };
        expect(() => stageRoutingConversation(config))
          .toThrow('apiProxy.routing.adaptiveSummaryFile must not be in an agent-visible path');
      } finally {
        if (previous === undefined) delete process.env.RUNNER_TEMP;
        else process.env.RUNNER_TEMP = previous;
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(runnerTemp, { recursive: true, force: true });
      }
    });
  });

  it('stages routing under the selected local home rather than the runner home', () => {
    const home = fs.mkdtempSync('/var/tmp/awf-routing-home-');
    const conversationFile = path.join(tempDir, 'conversation.json');
    writeConversation(conversationFile);
    const config = { ...makeConfig(workDirFor(tempDir), conversationFile), homeDir: home };
    try {
      const state = stageRoutingConversation(config)!;
      expect(path.dirname(state.root)).toBe(fs.realpathSync(home));
      expect(fs.statSync(state.inputFile!).isFile()).toBe(true);
    } finally {
      cleanupRoutingState(config);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses oversized and invalid conversations with public messages', () => {
    const conversationFile = path.join(tempDir, 'conversation.json');
    fs.writeFileSync(conversationFile, '{');
    const config = makeConfig(workDirFor(tempDir), conversationFile);

    expect(() => stageRoutingConversation(config)).toThrow('The routing conversation is invalid');

    fs.writeFileSync(conversationFile, Buffer.alloc(1_048_577, 65));
    expect(() => stageRoutingConversation(config)).toThrow('The routing conversation exceeds 1048576 bytes');
  });

  it('reports a conversation that shrinks after stat as unavailable', () => {
    const file = path.join(tempDir, 'conversation.json');
    const json = JSON.stringify(conversation);
    changeFileAfterStat(file, `${json} `, json);
    expect(() => routingBootstrapTestHelpers.readPrivateConversation(file))
      .toThrow(new Error('The routing conversation is unavailable'));
  });

  it('only reads the stat-sized conversation when it grows past 1 MiB after stat', () => {
    const file = path.join(tempDir, 'conversation.json');
    const atCap = JSON.stringify(conversation).padEnd(1_048_576);
    changeFileAfterStat(file, atCap, `${atCap} `);
    expect(routingBootstrapTestHelpers.readPrivateConversation(file)).toEqual(conversation);
  });

  it('refuses an unpinned default router image before staging', () => {
    const conversationFile = path.join(tempDir, 'conversation.json');
    writeConversation(conversationFile);
    const config = makeConfig(workDirFor(tempDir), conversationFile);
    delete config.images;

    expect(() => stageRoutingConversation(config)).toThrow(
      'Model routing requires container.images.router to be pinned by digest',
    );
    expect(config.modelRoutingBootstrap).toBeUndefined();
  });

  it('accepts a router built from the checkout with --build-local without a digest pin', () => {
    const conversationFile = path.join(tempDir, 'conversation.json');
    writeConversation(conversationFile);
    const config = { ...makeConfig(workDirFor(tempDir), conversationFile), buildLocal: true };
    delete config.images;

    const state = stageRoutingConversation(config)!;

    expect(config.modelRoutingBootstrap).toBe(state);
    cleanupRoutingState(config);
  });

  it('refuses routing with preserved containers before staging', () => {
    const conversationFile = path.join(tempDir, 'conversation.json');
    writeConversation(conversationFile);
    const config = { ...makeConfig(workDirFor(tempDir), conversationFile), keepContainers: true };

    expect(() => stageRoutingConversation(config)).toThrow(
      'Model routing is not supported with --keep-containers',
    );
    expect(config.modelRoutingBootstrap).toBeUndefined();
  });

  it.each([undefined, '', 'runc', 'cloud-hypervisor'])('admits routing with the %p container runtime', runtime => {
    const conversationFile = path.join(tempDir, 'conversation.json');
    writeConversation(conversationFile);
    const config = { ...makeConfig(workDirFor(tempDir), conversationFile), containerRuntime: runtime };

    const state = stageRoutingConversation(config)!;

    expect(config.modelRoutingBootstrap).toBe(state);
    cleanupRoutingState(config);
  });

  it.each(['nvx', 'sbx', 'gvisor', 'runsc', 'kata'])(
    'rejects routing with the unsupported %s runtime before staging, naming it and linking backend parity',
    runtime => {
      const conversationFile = path.join(tempDir, 'conversation.json');
      writeConversation(conversationFile);
      const config = { ...makeConfig(workDirFor(tempDir), conversationFile), containerRuntime: runtime };

      expect(() => stageRoutingConversation(config)).toThrow(
        `Model routing is not supported with the "${runtime}" container runtime`,
      );
      expect(() => stageRoutingConversation(config)).toThrow(MODEL_ROUTING_BACKEND_PARITY_URL);
      expect(MODEL_ROUTING_BACKEND_PARITY_URL).toBe('https://github.com/github/gh-aw-firewall/issues/10335');
      expect(config.modelRoutingBootstrap).toBeUndefined();
      expect(fs.existsSync(routingBootstrapTestHelpers.routingRootForWorkDir(config.workDir))).toBe(false);
    },
  );

  it('keeps the remaining host restrictions for cloud-hypervisor routing', () => {
    const conversationFile = path.join(tempDir, 'conversation.json');
    writeConversation(conversationFile);
    const base = {
      ...makeConfig(workDirFor(tempDir), conversationFile),
      containerRuntime: 'cloud-hypervisor',
    };

    expect(() => stageRoutingConversation({ ...base, keepContainers: true }))
      .toThrow('Model routing is not supported with --keep-containers');
    expect(() => stageRoutingConversation({ ...base, enableApiProxy: false }))
      .toThrow('Model routing requires apiProxy.enabled');
    expect(() => stageRoutingConversation({ ...base, enableDind: true }))
      .toThrow('Model routing is not supported with Docker-in-Docker');
    expect(() => stageRoutingConversation({ ...base, dockerHostPathPrefix: '/host' }))
      .toThrow('Model routing is not supported with split runner/Docker filesystems');
    expect(() => stageRoutingConversation({ ...base, images: undefined }))
      .toThrow('Model routing requires container.images.router to be pinned by digest');
  });

  it('rejects guest exports that would expose private routing state', () => {
    const conversationFile = path.join(tempDir, 'conversation.json');
    writeConversation(conversationFile);
    const config = {
      ...makeConfig(workDirFor(tempDir), conversationFile),
      containerRuntime: 'cloud-hypervisor',
    };
    expect(() => assertRoutingStateNotExportedToGuest(config, [
      { tag: 'workspace', source: os.homedir() },
    ])).not.toThrow();

    const state = stageRoutingConversation(config)!;
    try {
      for (const source of [os.homedir(), state.root, state.inputDir, state.outputDir]) {
        expect(() => assertRoutingStateNotExportedToGuest(config, [
          { tag: 'workspace', source: tempDir },
          { tag: 'tmp-gh-aw', source },
        ])).toThrow('Model routing private state overlaps guest export "tmp-gh-aw"');
      }
      expect(() => assertRoutingStateNotExportedToGuest(config, [
        { tag: 'workspace', source: tempDir },
        { tag: 'sibling', source: `${state.root}-sibling` },
      ])).not.toThrow();
    } finally {
      cleanupRoutingState(config);
    }
  });

  it('polls for a valid selection and reports routing failures with exit 78', async () => {
    const outputDir = path.join(tempDir, 'output');
    fs.mkdirSync(outputDir);
    const state = {
      root: tempDir,
      inputDir: path.join(tempDir, 'input'),
      outputDir,
      inputFile: path.join(tempDir, 'input/conversation.json'),
      containerInputFile: '/run/awf-routing/input/conversation.json',
      containerOutputDir: '/run/awf-routing/output',
    };
    jest.useFakeTimers();
    try {
      const selection = waitForRoutingSelection(state, 1_000);
      fs.writeFileSync(path.join(outputDir, 'selection.json'), JSON.stringify({
        schema: 'awf-routing-selection/v1',
        engine: 'copilot',
        provider: 'copilot',
        choice: { id: 'one', model: 'copilot/gpt-5', effort: 'medium' },
        wire_model: 'gpt-5',
      }));
      await jest.advanceTimersToNextTimerAsync();
      await expect(selection).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }

    fs.unlinkSync(path.join(outputDir, 'selection.json'));
    fs.writeFileSync(path.join(outputDir, 'failure.json'), JSON.stringify({
      schema: 'awf-routing-failure/v1',
      code: 'no_route',
      detail: 'No eligible route',
      retryable: false,
    }));

    await expect(waitForRoutingSelection(state, 1)).rejects.toMatchObject({
      exitCode: 78,
      message: 'Model routing failed (no_route): No eligible route',
    });
  });

  it('requires selection and completion records for a clean routed run', () => {
    const outputDir = path.join(tempDir, 'output');
    fs.mkdirSync(outputDir);
    const state = {
      root: tempDir,
      inputDir: path.join(tempDir, 'input'),
      outputDir,
      inputFile: path.join(tempDir, 'input/conversation.json'),
      containerInputFile: '/run/awf-routing/input/conversation.json',
      containerOutputDir: '/run/awf-routing/output',
    };
    fs.writeFileSync(path.join(outputDir, 'selection.json'), JSON.stringify({
      schema: 'awf-routing-selection/v1',
      engine: 'copilot',
      provider: 'copilot',
      choice: { id: 'one', model: 'copilot/gpt-5', effort: 'medium' },
      wire_model: 'gpt-5',
    }));

    expect(() => verifyRoutingCompletion(state)).toThrow(RoutingFailureExitError);
    fs.writeFileSync(path.join(outputDir, 'complete.json'), JSON.stringify({
      schema: 'awf-routing-complete/v1',
    }));
    expect(() => verifyRoutingCompletion(state)).not.toThrow();
  });

  it.each([
    ['failure.json', '{}', 'Model routing failure result is invalid'],
    ['runtime-failure.json', '{}', 'Model routing runtime failure result is invalid'],
    ['failure.json', '{', 'Model routing result is invalid'],
    ['runtime-failure.json', '{', 'Model routing result is invalid'],
  ])('reports %s containing %p with exit 78', async (filename, contents, message) => {
    const state = {
      root: tempDir,
      inputDir: path.join(tempDir, 'input'),
      outputDir: tempDir,
      inputFile: path.join(tempDir, 'input/conversation.json'),
      containerInputFile: '/run/awf-routing/input/conversation.json',
      containerOutputDir: '/run/awf-routing/output',
    };
    fs.writeFileSync(path.join(state.outputDir, filename), contents);
    await expect(waitForRoutingSelection(state, 0)).rejects.toMatchObject({
      exitCode: 78,
      message: filename === 'failure.json' ? message : 'Model routing selection timed out',
    });
    await expect(async () => verifyRoutingCompletion(state)).rejects.toMatchObject({ exitCode: 78, message });
  });

  it('reports a routing result that shrinks after stat as invalid', () => {
    const file = path.join(tempDir, 'selection.json');
    changeFileAfterStat(file, '{} ', '{}');
    expect(() => routingBootstrapTestHelpers.readRoutingResultFile(file))
      .toThrow(new RoutingFailureExitError('Model routing result is invalid'));
  });

  it('only reads the stat-sized result when it grows past 16 KiB after stat', () => {
    const file = path.join(tempDir, 'selection.json');
    const atCap = '{}'.padEnd(16_384);
    changeFileAfterStat(file, atCap, `${atCap} `);
    expect(routingBootstrapTestHelpers.readRoutingResultFile(file)).toEqual({ found: true, value: {} });
    expect(() => routingBootstrapTestHelpers.readRoutingResultFile(file))
      .toThrow(new RoutingFailureExitError('Model routing result is invalid'));
  });

  it('keeps result-file validation helpers closed to malformed records', () => {
    expect(routingBootstrapTestHelpers.isSelectionRecord({ schema: 'awf-routing-selection/v1' })).toBe(false);
    expect(routingBootstrapTestHelpers.isFailureRecord({ schema: 'awf-routing-failure/v1' })).toBe(false);
  });

  it.each(['copilot', 'openai', 'anthropic'])('accepts a routing selection for %s', provider => {
    expect(routingBootstrapTestHelpers.isSelectionRecord({
      schema: 'awf-routing-selection/v1',
      engine: 'copilot',
      provider,
      choice: { id: 'one', model: `${provider}/model` },
      wire_model: 'model',
    })).toBe(true);
  });

  it('rejects a selection for a provider outside the supported routing set', () => {
    expect(routingBootstrapTestHelpers.isSelectionRecord({
      schema: 'awf-routing-selection/v1',
      engine: 'copilot',
      provider: 'gemini',
      choice: { id: 'one', model: 'gemini/model' },
      wire_model: 'model',
    })).toBe(false);
  });

  it('validates fallback selection metadata when present', () => {
    const base = {
      schema: 'awf-routing-selection/v1',
      engine: 'copilot',
      provider: 'copilot',
      choice: { id: 'one', model: 'github-copilot/gpt-5.3-codex', effort: 'medium' },
      wire_model: 'gpt-5.3-codex',
    };
    expect(routingBootstrapTestHelpers.isSelectionRecord({
      ...base,
      selection_source: 'fallback',
      fallback_reason: 'router_unavailable',
      fallback_tier: 'standard',
    })).toBe(true);
    expect(routingBootstrapTestHelpers.isSelectionRecord({
      ...base,
      selection_source: 'router',
      fallback_reason: null,
      fallback_tier: null,
    })).toBe(true);
    expect(routingBootstrapTestHelpers.isSelectionRecord({
      ...base,
      selection_source: 'unknown',
    })).toBe(false);
    expect(routingBootstrapTestHelpers.isSelectionRecord({
      ...base,
      selection_source: 'fallback',
      fallback_tier: 'invalid-tier',
    })).toBe(false);
  });

  describe('sub-agent startup staging and readiness', () => {
    let privateDir: string;

    beforeEach(() => {
      privateDir = fs.mkdtempSync('/var/tmp/awf-routing-subagents-');
    });

    afterEach(() => {
      fs.rmSync(privateDir, { recursive: true, force: true });
    });

    const subagentsPayload = {
      'failure-classifier': { provider: 'copilot', conversation },
      'codex-helper': { provider: 'openai', conversation },
    };

    it('stages subagentsFile alone without main task and rewrites config to container path', () => {
      const subagentsFile = path.join(privateDir, 'subagents.json');
      fs.writeFileSync(subagentsFile, JSON.stringify(subagentsPayload));
      const config = makeConfig(workDirFor(tempDir), path.join(tempDir, 'unused.json'));
      config.modelRouting = { subagentsFile };

      const state = stageRoutingConversation(config)!;
      try {
        expect(state.inputFile).toBeUndefined();
        expect(state.containerInputFile).toBeUndefined();
        expect(state.subagentsInputFile).toBe(path.join(state.inputDir, 'subagents.json'));
        expect(state.containerSubagentsInputFile).toBe('/run/awf-routing/input/subagents.json');
        expect(config.modelRouting?.subagentsFile).toBe('/run/awf-routing/input/subagents.json');
        expect(config.modelRouting?.task).toBeUndefined();
        expect(JSON.parse(fs.readFileSync(state.subagentsInputFile!, 'utf8'))).toEqual(subagentsPayload);
        expect(fs.statSync(state.subagentsInputFile!).mode & 0o777).toBe(0o600);
        expect(fs.existsSync(path.join(state.inputDir, 'conversation.json'))).toBe(false);
      } finally {
        cleanupRoutingState(config);
      }
    });

    it('stages both task conversation and subagentsFile in combined mode', () => {
      const conversationFile = path.join(tempDir, 'conversation.json');
      writeConversation(conversationFile);
      const subagentsFile = path.join(privateDir, 'subagents.json');
      fs.writeFileSync(subagentsFile, JSON.stringify(subagentsPayload));
      const config = makeConfig(workDirFor(tempDir), conversationFile);
      config.modelRouting = { ...config.modelRouting!, subagentsFile };

      const state = stageRoutingConversation(config)!;
      try {
        expect(state.inputFile).toBe(path.join(state.inputDir, 'conversation.json'));
        expect(state.subagentsInputFile).toBe(path.join(state.inputDir, 'subagents.json'));
        expect(config.modelRouting?.task?.conversationFile).toBe('/run/awf-routing/input/conversation.json');
        expect(config.modelRouting?.subagentsFile).toBe('/run/awf-routing/input/subagents.json');
      } finally {
        cleanupRoutingState(config);
      }
    });

    it('rejects agent-visible, implicit-system-mount, oversized, reserved-main, and invalid subagentsFile inputs', () => {
      const config = makeConfig(workDirFor(tempDir), path.join(tempDir, 'unused.json'));
      for (const visiblePath of [
        path.join(config.workDir, 'subagents.json'),
        '/opt/subagents.json',
        '/etc/ssl/subagents.json',
      ]) {
        config.modelRouting = { subagentsFile: visiblePath };
        expect(() => stageRoutingConversation(config))
          .toThrow('apiProxy.routing.subagentsFile must not be in an agent-visible path');
      }

      const badPayloads = [
        {},
        { main: { provider: 'copilot', conversation } },
        { helper: { provider: 'gemini', conversation } },
        { helper: { conversation } },
        Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`role-${i}`, { provider: 'copilot', conversation }])),
      ];
      for (const payload of badPayloads) {
        const file = path.join(privateDir, 'bad.json');
        fs.writeFileSync(file, JSON.stringify(payload));
        config.modelRouting = { subagentsFile: file };
        expect(() => stageRoutingConversation(config)).toThrow('The routing sub-agents file is invalid');
      }

      const oversized = path.join(privateDir, 'oversized.json');
      fs.writeFileSync(oversized, Buffer.alloc(1_048_577, 65));
      config.modelRouting = { subagentsFile: oversized };
      expect(() => stageRoutingConversation(config)).toThrow('The routing sub-agents file exceeds 1048576 bytes');
    });

    it.each(['runnerToolCachePath', 'containerWorkDir', 'chrootBinariesSourcePath'] as const)(
      'rejects subagentsFile exposed by an implicit %s mount',
      mountOption => {
        const subagentsFile = path.join(privateDir, 'subagents.json');
        fs.writeFileSync(subagentsFile, JSON.stringify(subagentsPayload));
        const config = makeConfig(workDirFor(tempDir), path.join(tempDir, 'unused.json'));
        config[mountOption] = privateDir;
        config.modelRouting = { subagentsFile };

        expect(() => stageRoutingConversation(config))
          .toThrow('apiProxy.routing.subagentsFile must not be in an agent-visible path');
      },
    );

    it.each(['RUNNER_TOOL_CACHE', 'AGENT_TOOLSDIRECTORY'])(
      'rejects subagentsFile under the Cloud Hypervisor %s export only when enabled',
      cacheEnv => {
        const env = { ...process.env };
        delete env.RUNNER_TOOL_CACHE;
        delete env.AGENT_TOOLSDIRECTORY;
        jest.replaceProperty(process, 'env', { ...env, [cacheEnv]: privateDir });
        const subagentsFile = path.join(privateDir, 'subagents.json');
        fs.writeFileSync(subagentsFile, JSON.stringify(subagentsPayload));
        const config = makeConfig(workDirFor(tempDir), path.join(tempDir, 'unused.json'));
        config.containerRuntime = 'cloud-hypervisor';
        config.cloudHypervisor = {
          previewEnabled: true, mountPolicy: 'workspace-and-tool-cache', cloudHypervisorBinary: '/usr/local/bin/cloud-hypervisor',
          vcpuCount: 2, memoryMib: 512, apiTimeoutMs: 5_000,
        };
        config.modelRouting = { subagentsFile };

        expect(() => stageRoutingConversation(config))
          .toThrow('apiProxy.routing.subagentsFile must not be in an agent-visible path');
        config.cloudHypervisor.mountPolicy = 'workspace-only';
        try {
          expect(stageRoutingConversation(config)?.subagentsInputFile).toBeDefined();
        } finally {
          cleanupRoutingState(config);
        }
      },
    );

    it('stages an exact 1 MiB subagentsFile without growing past the proxy byte limit', () => {
      const prefix = '{"failure-classifier":{"provider":"copilot","conversation":[{"role":"user","parts":[{"text":"';
      const suffix = '"}]}]}}';
      const exactJson = `${prefix}${'a'.repeat(1_048_576 - prefix.length - suffix.length)}${suffix}`;
      expect(Buffer.byteLength(exactJson, 'utf8')).toBe(1_048_576);
      const subagentsFile = path.join(privateDir, 'exact-limit.json');
      fs.writeFileSync(subagentsFile, exactJson, 'utf8');
      const config = makeConfig(workDirFor(tempDir), path.join(tempDir, 'unused.json'));
      config.modelRouting = { subagentsFile };

      const state = stageRoutingConversation(config)!;
      try {
        expect(fs.statSync(state.subagentsInputFile!).size).toBe(1_048_576);
      } finally {
        cleanupRoutingState(config);
      }
    });

    it('waits for subagents-ready.json in sub-agent-only and combined modes and degrades non-fatally on timeout', async () => {
      const outputDir = path.join(tempDir, 'output-subagents');
      fs.mkdirSync(outputDir);
      const subagentOnlyState = {
        root: tempDir,
        inputDir: path.join(tempDir, 'input'),
        outputDir,
        containerOutputDir: '/run/awf-routing/output',
        subagentsInputFile: path.join(tempDir, 'input/subagents.json'),
        containerSubagentsInputFile: '/run/awf-routing/input/subagents.json',
      };

      // Sub-agent-only timeout is non-fatal and verifyRoutingCompletion is a no-op.
      await expect(waitForRoutingSelection(subagentOnlyState, 1, 1)).resolves.toBeUndefined();
      expect(() => verifyRoutingCompletion(subagentOnlyState)).not.toThrow();

      // Combined mode waits for both selection.json and subagents-ready.json before returning.
      const combinedDir = path.join(tempDir, 'output-combined');
      fs.mkdirSync(combinedDir);
      const combinedState = {
        ...subagentOnlyState,
        outputDir: combinedDir,
        inputFile: path.join(tempDir, 'input/conversation.json'),
        containerInputFile: '/run/awf-routing/input/conversation.json',
      };
      jest.useFakeTimers();
      try {
        let settled = false;
        const waiting = waitForRoutingSelection(combinedState, 5_000, 5_000).then(() => { settled = true; });
        fs.writeFileSync(path.join(combinedDir, 'selection.json'), JSON.stringify({
          schema: 'awf-routing-selection/v1',
          engine: 'copilot',
          provider: 'copilot',
          choice: { id: 'one', model: 'copilot/gpt-5', effort: 'medium' },
          wire_model: 'gpt-5',
        }));
        await jest.advanceTimersByTimeAsync(200);
        expect(settled).toBe(false);

        fs.writeFileSync(path.join(combinedDir, 'subagents-ready.json'), JSON.stringify({
          schema: 'awf-routing-subagents-ready/v1',
          status: 'ready',
        }));
        await jest.advanceTimersByTimeAsync(200);
        await expect(waiting).resolves.toBeUndefined();
        expect(settled).toBe(true);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});

describe('pathsOverlap', () => {
  it.each([
    ['/a', '/a', true],
    ['/a', '/a/b', true],
    ['/a/b', '/a', true],
    ['/a', '/a/..logs', true],
    ['/a', '/a/...', true],
    ['/a', '/ab', false],
    ['/a/b', '/a/c', false],
    ['/a', '/b/..a', false],
  ])('%s and %s overlap: %s', (left, right, expected) => {
    expect(pathsOverlap(left, right)).toBe(expected);
  });
});
