import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import yaml from 'js-yaml';

const { buildSnapshot, buildSnapshotV2 } = require('./build-publication.cjs');
const v1 = require('../../shared/model-information/publication.cjs');
const v2 = require('../../shared/model-information/publication.v2.cjs');
const { publish } = require('./publish.cjs');
const {
  json, digest, payload, inputPaths, dataBranch, pointerPath, channelPath, readSnapshot, readPointer,
  pricingChannelPath, pricingPayload, readPricingPointer,
} = require('./publication-contract.cjs');
const {
  getPricingSnapshot, readPublishedPricingSnapshot,
} = require('../../shared/model-information/pricing-consumer');
const pricingFile = 'shared/model-information/pricing-consumer.v1.generated.json';
const pricingBytes = (price = '2') => {
  const data = JSON.parse(JSON.stringify(getPricingSnapshot()));
  data.maintained.find((model: { identity: { rawId: string } }) =>
    model.identity.rawId === 'gpt-6.1-sol').tariffs[0].components.input.price = price;
  return json({ ...data, revision: digest(json(pricingPayload(data))) });
};
const root = path.resolve(__dirname, '../..');
const catalogue = require('../../shared/model-information/catalog.generated.json');
const evidence = {
  authority: 'maintained', source: 'reviewed fixture', revision: 'fixture',
  at: '2026-10-20T00:00:00Z', confidence: 'verified',
};
const fixture = () => ({
  schemaVersion: 1, catalogRevision: 'fixture', generatedAt: evidence.at,
  models: [{
    schemaVersion: 1,
    identity: { provider: 'copilot', rawId: 'example', lookupId: 'example', key: 'copilot/example' },
    lifecycle: { status: 'active' }, modelType: 'completion', provenance: evidence,
    tariffs: [{
      scope: { provider: 'copilot', channel: 'copilot-api' },
      currency: 'USD', unit: 'USD_PER_1M_TOKENS', tier: 'default',
      effectiveFrom: evidence.at, effectiveUntil: '2027-01-01T00:00:00Z',
      components: {
        input: { price: '0.123456789', provenance: evidence },
        output: { price: '0', provenance: evidence },
        cacheWrite: { price: { unavailable: true }, provenance: evidence },
      }, provenance: evidence,
    }],
    harnesses: [{
      scope: { provider: 'copilot', channel: 'copilot-cli' }, name: 'copilot-cli',
      scheme: 'semver', minimum: '1.2.3', excludedRanges: ['>=2.0.0 <2.0.1'],
      reason: 'fixture compatibility floor', provenance: evidence,
    }],
  }],
});
const time = '2026-10-22T23:00:00Z';

describe('versioned publication producer', () => {
  it('publishes the Copilot Decisions pricing blocker without borrowing native or ordinary tariffs', () => {
    const snapshot = readSnapshot(buildSnapshotV2(catalogue, 'a'.repeat(40), time));
    const copilot = snapshot.models.find((model: { identity: { key: string } }) =>
      model.identity.key === 'copilot/gpt-6-luna-decisions');
    expect(copilot.protocols).toEqual(catalogue.models.find((model: { identity: { key: string } }) =>
      model.identity.key === copilot.identity.key).protocols);
    expect(copilot.protocols[0].features.endpoint_pricing).toMatchObject({
      state: 'unknown',
      provenance: {
        authority: 'maintained',
        source: 'https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing',
        revision: 'copilot-decisions-pricing-gap-2026-11-29',
      },
    });
    expect(copilot).not.toHaveProperty('tariffs');
    const native = snapshot.models.find((model: { identity: { key: string } }) =>
      model.identity.key === 'openai/gpt-6-luna');
    expect(native.protocols.find((entry: { protocol: string }) =>
      entry.protocol === 'decisions').features.endpoint_pricing.state).toBe('conditional');
    expect(getPricingSnapshot().maintained.some((model: { identity: { key: string } }) =>
      model.identity.key === copilot.identity.key)).toBe(false);
  });

  it('publishes only maintained pricing/harness/protocol facts, not assembled or staged authority', () => {
    const bytes = buildSnapshotV2(catalogue, 'a'.repeat(40), time);
    const snapshot = readSnapshot(bytes);
    expect(snapshot.models.length).toBeGreaterThan(0);
    for (const model of snapshot.models) {
      expect(Object.keys(model).every(key => ['identity', 'tariffs', 'harnesses', 'protocols', 'provenance'].includes(key))).toBe(true);
      expect(Object.keys(model.identity).sort()).toEqual(['key', 'lookupId', 'provider', 'rawId']);
      const original = catalogue.models.find((item: { identity: { key: string } }) =>
        item.identity.key === model.identity.key);
      expect(original.provenance.authority).toBe('maintained');
      expect(model.tariffs).toEqual(original.tariffs);
      expect(model.harnesses).toEqual(original.harnesses);
      expect(model.protocols).toEqual(original.protocols);
    }
    const maintainedKeys = new Set(catalogue.models.map((model: { identity: { key: string } }) =>
      model.identity.key));
    const stagedOnly = require('../../shared/model-information/target.generated.json').models
      .filter((model: { identity: { key: string } }) => !maintainedKeys.has(model.identity.key));
    for (const staged of stagedOnly) {
      expect(snapshot.models.some((model: { identity: { key: string } }) =>
        model.identity.key === staged.identity.key)).toBe(false);
    }
    expect(snapshot.models.some((model: { identity: { provider: string } }) =>
      model.identity.provider === 'openai')).toBe(true);
  });

  it('publishes protocol-only evidence and preserves unknown support and feature constraints', () => {
    const original = fixture().models[0];
    const model = {
      schemaVersion: 1, identity: original.identity, lifecycle: original.lifecycle,
      modelType: original.modelType, provenance: evidence,
      protocols: [{ protocol: 'decisions', support: { state: 'unknown', provenance: evidence },
        features: { translation: { state: 'unknown', provenance: evidence } } }],
    };
    const snapshot = readSnapshot(buildSnapshotV2({ ...fixture(), models: [model] }, 'a'.repeat(40), time));
    expect(snapshot.models[0].protocols).toEqual(model.protocols);
    expect(snapshot.models[0]).not.toHaveProperty('tariffs');
    expect(snapshot.models[0]).not.toHaveProperty('translations');
    expect(snapshot.models[0]).not.toHaveProperty('availability');
    expect(() => buildSnapshot({ ...fixture(), models: [model] }, 'a'.repeat(40), time)).toThrow(/no reviewed/);
  });

  it('keeps the original v1 schema hash, bytes and pricing/harness projection', () => {
    expect(v1.schemaHash).toBe('8e631bcac2398743dceec874e5eb7bbde0e31f5b482e8c7855e80b73890be21e');
    const data = fixture();
    const withProtocols = structuredClone(data);
    Object.assign(withProtocols.models[0], {
      protocols: [{ protocol: 'decisions', support: { state: 'supported', provenance: evidence } }],
    });
    const bytes = buildSnapshot(data, 'a'.repeat(40), time);
    expect(buildSnapshot(withProtocols, 'a'.repeat(40), time)).toBe(bytes);
    expect(v2.validateSnapshot(bytes)).toEqual(v1.validateSnapshot(bytes));
    const invalidV1 = JSON.parse(bytes);
    invalidV1.models[0].protocols = [
      { protocol: 'decisions', support: { state: 'supported', provenance: evidence } },
    ];
    invalidV1.revision = digest(json(payload(invalidV1)));
    invalidV1.sha256 = invalidV1.revision;
    expect(() => v1.validateSnapshot(json(invalidV1))).toThrow();
    expect(() => v2.validateSnapshot(json(invalidV1))).toThrow();
    const newBytes = buildSnapshotV2(withProtocols, 'a'.repeat(40), time);
    expect(v2.validateSnapshot(newBytes).schemaVersion).toBe(2);
    expect(() => v1.validateSnapshot(newBytes)).toThrow();
    expect(readSnapshot(newBytes).schemaHash).not.toBe(v1.schemaHash);
    expect(readSnapshot(newBytes).revision).not.toBe(readSnapshot(bytes).revision);
  });

  it('preserves exact decimals, unknown components, scopes, dates and harness evidence', () => {
    const result = readSnapshot(buildSnapshot(fixture(), 'a'.repeat(40), time));
    expect(result.models[0].tariffs).toEqual(fixture().models[0].tariffs);
    expect(result.models[0].harnesses).toEqual(fixture().models[0].harnesses);
    expect(result.observedAt).toBe('2026-10-20T00:00:00.000Z');
    expect(result.effectiveFrom).toBe('2026-10-22T23:00:00.000Z');
    expect(result.sha256).toBe(digest(json(payload(result))));
  });

  it('is deterministic and does not create revisions from build/source timestamps', () => {
    const first = buildSnapshot(fixture(), 'a'.repeat(40), time);
    expect(buildSnapshot(fixture(), 'a'.repeat(40), time)).toBe(first);
    const later = readSnapshot(buildSnapshot(fixture(), 'b'.repeat(40), '2026-10-23T00:00:00Z'));
    expect(later.revision).toBe(readSnapshot(first).revision);
    const reordered = fixture();
    reordered.models[0].tariffs[0].components.input.price = '1';
    expect(readSnapshot(buildSnapshot(reordered, 'a'.repeat(40), time)).revision)
      .not.toBe(later.revision);
  });

  it('does not derive feed changes from availability, routing or catalogue capture timestamps', () => {
    const first = fixture();
    const second = {
      ...fixture(), generatedAt: '2026-10-21T00:00:00Z',
      models: fixture().models.map(model => ({
        ...model,
        availability: [{ scope: { provider: 'copilot', channel: 'copilot-cli' },
          fact: { state: 'supported', provenance: evidence } }],
        reasoning: { support: 'supported', rawEfforts: ['high'], selectableEfforts: ['high'],
          mode: 'optional', provenance: evidence },
      })),
    };
    expect(buildSnapshot(second, 'a'.repeat(40), time)).toBe(buildSnapshot(first, 'a'.repeat(40), time));
  });

  it('rejects malformed canonical records, dates, scope, missing evidence and empty projection', () => {
    const invalidPrice = fixture();
    invalidPrice.models[0].tariffs[0].components.input.price = '-1';
    expect(() => buildSnapshot(invalidPrice, 'a'.repeat(40), time)).toThrow();
    const invalidScope = fixture();
    invalidScope.models[0].tariffs[0].scope.provider = 'openai';
    expect(() => buildSnapshot(invalidScope, 'a'.repeat(40), time)).toThrow(/Cross-provider/);
    const invalidHarness = fixture();
    invalidHarness.models[0].harnesses[0].scope.provider = 'openai';
    expect(() => buildSnapshot(invalidHarness, 'a'.repeat(40), time)).toThrow(/Cross-provider harness/);
    const badEvidence = fixture();
    badEvidence.models[0].tariffs[0].provenance = { ...evidence, revision: '' };
    expect(() => buildSnapshot(badEvidence, 'a'.repeat(40), time)).toThrow();
    expect(() => buildSnapshot(fixture(), 'not-a-sha', time)).toThrow(/source commit/);
    expect(() => buildSnapshot(fixture(), 'a'.repeat(40), 'invalid')).toThrow();
    expect(() => buildSnapshot({ ...fixture(), models: [] }, 'a'.repeat(40), time)).toThrow(/no reviewed/);
  });

  it('rejects tampered/unknown envelopes, pointer paths, versions and noncanonical bytes', () => {
    const bytes = buildSnapshot(fixture(), 'a'.repeat(40), time);
    for (const update of [{ schemaVersion: 99 }, { extra: true }, { revision: '0'.repeat(64) }]) {
      expect(() => readSnapshot(json({ ...JSON.parse(bytes), ...update }))).toThrow();
    }
    expect(() => readSnapshot(`${bytes}\n`)).toThrow();
    expect(() => readPointer(json({
      schemaVersion: 1, revision: 'a'.repeat(64), sourceCommit: 'a'.repeat(40),
      snapshot: '../untrusted', sha256: 'b'.repeat(64),
    }))).toThrow();
  });
});

describe('credential-free data branch publication', () => {
  let directory: string;
  let work: string;
  let remote: string;
  let savedEnvironment: NodeJS.ProcessEnv;
  let serial: number;
  const git = (cwd: string, ...args: string[]) => execFileSync('git',
    cwd === remote ? ['--git-dir', remote, ...args] : args, {
    cwd, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const head = () => git(work, 'rev-parse', 'HEAD');
  const remoteHead = () => git(remote, 'rev-parse', `refs/heads/${dataBranch}`);
  const show = (file: string) => execFileSync('git', ['--git-dir', remote, 'show', `${dataBranch}:${file}`], {
    cwd: remote, env: process.env, encoding: 'utf8',
  });
  const source = (eligible = true) => {
    fs.writeFileSync(path.join(work, eligible ? 'scripts/model-information/input.json' : 'unrelated'), String(++serial));
    git(work, 'add', '.');
    git(work, 'commit', '--quiet', '-m', `fixture ${serial}`);
    git(work, 'push', '--quiet', 'origin', 'main');
    return head();
  };
  const snapshot = (sha = head(), price = '1') => {
    const data = fixture();
    data.models[0].tariffs[0].components.input.price = price;
    return buildSnapshot(data, sha, time);
  };
  const run = (bytes = snapshot(), sha = head(), expectedDigest = digest(bytes)) =>
    publish({ cwd: work, bytes, sourceCommit: sha, expectedDigest });
  beforeEach(() => {
    savedEnvironment = process.env;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-publication-test-'));
    process.env = {
      PATH: savedEnvironment.PATH, HOME: directory,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file',
      GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    };
    work = path.join(directory, 'work');
    remote = path.join(directory, 'remote.git');
    fs.mkdirSync(work);
    git(directory, 'init', '--bare', '--quiet', remote);
    fs.mkdirSync(path.join(remote, 'hooks'), { recursive: true });
    git(work, 'init', '--quiet', '-b', 'main');
    fs.mkdirSync(path.join(work, 'scripts/model-information'), { recursive: true });
    git(work, 'remote', 'add', 'origin', remote);
    serial = 0;
    source();
  });
  afterEach(() => {
    process.env = savedEnvironment;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('passes the isolated identity to fixture Git subprocesses without ambient credentials', () => {
    expect(git(work, 'var', 'GIT_AUTHOR_IDENT')).toMatch(/^Fixture <fixture@example.invalid> /);
    expect(git(work, 'var', 'GIT_COMMITTER_IDENT')).toMatch(/^Fixture <fixture@example.invalid> /);
    const childEnvironment = JSON.parse(execFileSync(process.execPath, ['-e', `
      console.log(JSON.stringify({
        protocol: process.env.GIT_ALLOW_PROTOCOL,
        hasCredentials: ['GH_TOKEN', 'GITHUB_TOKEN', 'GIT_ASKPASS', 'SSH_AUTH_SOCK']
          .some(key => Object.hasOwn(process.env, key)),
      }));
    `], { env: process.env, encoding: 'utf8' }));
    expect(childEnvironment).toEqual({ protocol: 'file', hasCredentials: false });
  });

  it('bootstraps an orphan data branch, atomically exposing complete bytes and pointer', () => {
    const bytes = snapshot();
    expect(run(bytes)).toMatch(/^published/);
    const pointer = readPointer(show(pointerPath));
    expect(pointer.sourceCommit).toBe(head());
    expect(show(pointer.snapshot)).toBe(bytes);
    expect(pointer.sha256).toBe(digest(bytes));
    expect(git(remote, 'rev-list', '--count', dataBranch)).toBe('1');
    expect(git(remote, 'ls-tree', '-r', '--name-only', dataBranch).split('\n').sort())
      .toEqual([pointerPath, pointer.snapshot].sort());
    expect(git(work, 'status', '--porcelain')).toBe('');
  });

  it('publishes both channels in one commit and preserves v1 on protocol-only updates', () => {
    const data = fixture();
    const dual = () => {
      const bytes = buildSnapshot(data, head(), time);
      const bytesV2 = buildSnapshotV2(data, head(), time);
      return publish({ cwd: work, bytes, expectedDigest: digest(bytes),
        bytesV2, expectedDigestV2: digest(bytesV2), sourceCommit: head() });
    };
    expect(dual()).toMatch(/^published/);
    expect(git(remote, 'rev-list', '--count', dataBranch)).toBe('1');
    const oldPointer = show(pointerPath);
    const oldV2 = readPointer(show(channelPath(2)), 2);
    for (const version of [1, 2]) {
      const pointer = readPointer(show(channelPath(version)), version);
      expect(readSnapshot(show(pointer.snapshot)).schemaVersion).toBe(version);
      expect(pointer.sha256).toBe(digest(show(pointer.snapshot)));
    }
    expect(dual()).toBe('unchanged');
    source();
    Object.assign(data.models[0], {
      protocols: [{ protocol: 'decisions', support: { state: 'supported', provenance: evidence } }],
    });
    expect(dual()).toMatch(/^published/);
    expect(git(remote, 'rev-list', '--count', dataBranch)).toBe('2');
    expect(show(pointerPath)).toBe(oldPointer);
    expect(readPointer(show(channelPath(2)), 2).revision).not.toBe(oldV2.revision);
    expect(show(oldV2.snapshot)).toBeTruthy();
  });

  it('publishes and reads newer pricing revisions with unchanged schema, API and firewall version', () => {
    const packageVersion = require('../../package.json').version;
    const publishPricing = (pricing: string) => {
      fs.mkdirSync(path.dirname(path.join(work, pricingFile)), { recursive: true });
      fs.writeFileSync(path.join(work, pricingFile), pricing);
      source();
      const bytes = snapshot();
      const bytesV2 = buildSnapshotV2(fixture(), head(), time);
      return publish({ cwd: work, bytes, expectedDigest: digest(bytes), sourceCommit: head(),
        bytesV2, expectedDigestV2: digest(bytesV2),
        pricingBytes: pricing, expectedPricingDigest: digest(pricing) });
    };
    const first = pricingBytes('2');
    expect(publishPricing(first)).toMatch(/^published/);
    expect(git(remote, 'rev-list', '--count', dataBranch)).toBe('1');
    const oldPointer = show(pricingChannelPath(1));
    const old = readPricingPointer(oldPointer);
    const modelPointer = show(pointerPath);
    const v2Pointer = show(channelPath(2));
    const second = pricingBytes('2.0000000000000000000000000001');
    expect(publishPricing(second)).toMatch(/^published/);
    expect(git(remote, 'rev-list', '--count', dataBranch)).toBe('2');
    const nextPointer = show(pricingChannelPath(1));
    const next = readPricingPointer(nextPointer);
    expect(next.revision).not.toBe(old.revision);
    expect(next.sourceCommit).toBe(head());
    for (const [pointerBytes, expectedBytes] of [[oldPointer, first], [nextPointer, second]]) {
      const pointer = readPricingPointer(pointerBytes);
      const publishedBytes = show(pointer.snapshot);
      const reviewed = git(work, 'show', `${pointer.sourceCommit}:${pricingFile}`) + '\n';
      expect(publishedBytes).toBe(expectedBytes);
      const consumed = readPublishedPricingSnapshot(publishedBytes, pointerBytes, reviewed);
      expect(consumed.snapshot.revision).toBe(pointer.revision);
      expect(consumed.snapshot.schemaVersion).toBe(1);
      expect(consumed.snapshot.schemaHash).toBe(getPricingSnapshot().schemaHash);
      expect(Object.isFrozen(consumed.snapshot.maintained[0].tariffs)).toBe(true);
    }
    expect(show(pointerPath)).toBe(modelPointer);
    expect(show(channelPath(2))).toBe(v2Pointer);
    expect(require('../../package.json').version).toBe(packageVersion);
    expect(show(old.snapshot)).toBe(first);
    expect(publishPricing(first)).toMatch(/^published/);
    expect(readPricingPointer(show(pricingChannelPath(1))).snapshot).toBe(old.snapshot);
    expect(show(old.snapshot)).toBe(first);
  });

  it('bootstraps pricing from the existing trusted data branch without rewriting model channels', () => {
    run();
    const old = show(pointerPath);
    const pricing = pricingBytes();
    const bytes = snapshot();
    const invoke = () => publish({ cwd: work, bytes, expectedDigest: digest(bytes),
      sourceCommit: head(), pricingBytes: pricing, expectedPricingDigest: digest(pricing) });
    expect(invoke()).toMatch(/^published/);
    expect(invoke()).toBe('unchanged');
    expect(show(pointerPath)).toBe(old);
    const pointer = readPricingPointer(show(pricingChannelPath(1)));
    expect(show(pointer.snapshot)).toBe(pricing);
    expect(() => readPointer(show(pricingChannelPath(1)))).toThrow();
    expect(() => readPricingPointer(old)).toThrow();
    const oldSource = head();
    const previousHead = remoteHead();
    source();
    const delayed = pricingBytes('9');
    expect(publish({ cwd: work, bytes, expectedDigest: digest(bytes), sourceCommit: oldSource,
      pricingBytes: delayed, expectedPricingDigest: digest(delayed) })).toMatch(/^superseded/);
    expect(remoteHead()).toBe(previousHead);
  });

  it('rejects invalid pricing artifacts and pointers atomically without advancing other channels', () => {
    const pricing = pricingBytes();
    const bytes = snapshot();
    const invoke = (candidate = pricing, expectedPricingDigest = digest(candidate)) => publish({
      cwd: work, bytes, expectedDigest: digest(bytes), sourceCommit: head(),
      pricingBytes: candidate, expectedPricingDigest,
    });
    expect(invoke()).toMatch(/^published/);
    const before = remoteHead();
    expect(() => invoke(pricing, '0'.repeat(64))).toThrow(/Artifact digest/);
    const unknownVersion = { ...JSON.parse(pricing), schemaVersion: 2 };
    const unknownBytes = json({
      ...unknownVersion, revision: digest(json(pricingPayload(unknownVersion))),
    });
    expect(() => invoke(unknownBytes)).toThrow(/pricing publication/);
    expect(remoteHead()).toBe(before);
    const pointerBytes = show(pricingChannelPath(1));
    const pointer = readPricingPointer(pointerBytes);
    expect(() => readPublishedPricingSnapshot(pricing, pointerBytes, pricingBytes('99')))
      .toThrow(/publication_mismatch/);
    expect(() => readPublishedPricingSnapshot(pricingBytes('99'), pointerBytes, pricingBytes('99')))
      .toThrow(/publication_mismatch/);
    expect(() => readPricingPointer(json({ ...pointer, snapshot: '../untrusted' }))).toThrow();
    const staging = path.join(directory, 'invalid-pricing');
    git(directory, 'clone', '--quiet', '--branch', dataBranch, remote, staging);
    fs.writeFileSync(path.join(staging, pricingChannelPath(1)), '{}\n');
    git(staging, 'add', '.');
    git(staging, 'commit', '--quiet', '-m', 'invalid pricing fixture');
    git(staging, 'push', '--quiet');
    const corruptHead = remoteHead();
    const newSource = source();
    const changed = snapshot(newSource, '9');
    expect(() => publish({ cwd: work, bytes: changed, expectedDigest: digest(changed),
      sourceCommit: newSource, pricingBytes: pricing, expectedPricingDigest: digest(pricing) }))
      .toThrow(/Invalid current pointer/);
    expect(remoteHead()).toBe(corruptHead);
    expect(show(pointerPath)).toBeTruthy();
  });

  it('does not partially advance v1 when validation of the v2 channel fails', () => {
    run(snapshot());
    run(buildSnapshotV2(fixture(), head(), time));
    const oldPointer = show(pointerPath);
    const staging = path.join(directory, 'invalid-v2');
    git(directory, 'clone', '--quiet', '--branch', dataBranch, remote, staging);
    fs.writeFileSync(path.join(staging, channelPath(2)), '{}\n');
    git(staging, 'add', '.');
    git(staging, 'commit', '--quiet', '-m', 'invalid v2 fixture');
    git(staging, 'push', '--quiet');
    const before = remoteHead();
    const sha = source();
    const bytes = snapshot(sha, '9');
    const bytesV2 = buildSnapshotV2(fixture(), sha, time);
    expect(() => publish({ cwd: work, bytes, expectedDigest: digest(bytes),
      bytesV2, expectedDigestV2: digest(bytesV2), sourceCommit: sha })).toThrow(/Invalid current pointer/);
    expect(remoteHead()).toBe(before);
    expect(show(pointerPath)).toBe(oldPointer);
    expect(() => publish({ cwd: work, bytes, expectedDigest: digest(bytes),
      bytesV2, expectedDigestV2: '0'.repeat(64), sourceCommit: sha })).toThrow(/Artifact digest/);
    expect(remoteHead()).toBe(before);
  });

  it('adds and advances v2 without altering v1 snapshots or its current pointer', () => {
    const oldBytes = snapshot();
    run(oldBytes);
    const oldPointer = show(pointerPath);
    const oldSnapshotPath = readPointer(oldPointer).snapshot;
    const data = fixture();
    Object.assign(data.models[0], {
      protocols: [{ protocol: 'decisions', support: { state: 'unknown', provenance: evidence } }],
    });
    const newBytes = buildSnapshotV2(data, head(), time);
    expect(run(newBytes)).toMatch(/^published/);
    const currentV2 = readPointer(show(channelPath(2)), 2);
    expect(show(currentV2.snapshot)).toBe(newBytes);
    expect(() => readPointer(show(channelPath(2)), 1)).toThrow();
    expect(run(newBytes)).toBe('unchanged');
    expect(show(pointerPath)).toBe(oldPointer);
    expect(show(oldSnapshotPath)).toBe(oldBytes);
    const nextSource = source();
    data.models[0].tariffs[0].components.input.price = '9';
    expect(run(buildSnapshotV2(data, nextSource, time))).toMatch(/^published/);
    expect(show(currentV2.snapshot)).toBe(newBytes);
    expect(show(pointerPath)).toBe(oldPointer);
    expect(show(oldSnapshotPath)).toBe(oldBytes);
  });

  it('reuses v2 immutable bytes on rollback without changing the v1 channel', () => {
    run(snapshot());
    const oldPointer = show(pointerPath);
    const first = buildSnapshotV2(fixture(), head(), time);
    run(first);
    const initial = readPointer(show(channelPath(2)), 2);
    const data = fixture();
    data.models[0].tariffs[0].components.input.price = '9';
    run(buildSnapshotV2(data, source(), time));
    const rollbackSource = source();
    expect(run(buildSnapshotV2(fixture(), rollbackSource, time))).toMatch(/^published/);
    const pointer = readPointer(show(channelPath(2)), 2);
    expect(pointer.sourceCommit).toBe(rollbackSource);
    expect(pointer.snapshot).toBe(initial.snapshot);
    expect(pointer.sha256).toBe(digest(first));
    expect(show(pointer.snapshot)).toBe(first);
    expect(show(pointerPath)).toBe(oldPointer);
  });

  it('loads the actual published branch through source authentication into request accounting', async () => {
    const { createCatalogueLoader } = require('../../containers/api-proxy/catalogue-loader');
    const { computeTokenBudgetUsage } = require('../../containers/api-proxy/token-budget-log');
    const data = fixture();
    delete (data.models[0] as { harnesses?: unknown }).harnesses;
    Object.assign(data.models[0].tariffs[0].components, {
      cachedInput: { price: '0', provenance: evidence },
    });
    const catalogPath = 'shared/model-information/catalog.generated.json';
    fs.mkdirSync(path.join(work, 'shared/model-information'), { recursive: true });
    fs.writeFileSync(path.join(work, catalogPath), json(data));
    process.env.GIT_COMMITTER_DATE = time;
    const sourceCommit = source();
    const sourceTime = git(work, 'show', '-s', '--format=%cI', sourceCommit);
    const bytes = buildSnapshot(data, sourceCommit, sourceTime);
    run(bytes);
    const publicationCommit = remoteHead();
    const urls: string[] = [];
    const instance = createCatalogueLoader({ cacheDirectory: path.join(directory, 'cache') }, {
      now: () => Date.parse('2026-10-23T00:00:00Z'),
      report: jest.fn(),
      getBytes: async (url: string) => {
        urls.push(url);
        const suffix = new URL(url).pathname.replace('/repos/github/gh-aw-firewall', '');
        if (suffix.startsWith('/git/ref/heads/')) {
          const branch = suffix.split('/').slice(-1)[0];
          return Buffer.from(json({ ref: `refs/heads/${branch}`,
            object: { type: 'commit', sha: branch === dataBranch ? publicationCommit : sourceCommit } }));
        }
        if (suffix.startsWith('/git/commits/')) {
          const sha = suffix.split('/').slice(-1)[0];
          return Buffer.from(json({ sha, committer: { date: git(work, 'show', '-s', '--format=%cI', sha) } }));
        }
        if (suffix.startsWith('/contents/')) {
          const file = suffix.slice('/contents/'.length);
          if (file === channelPath(2)) throw new Error('catalogue_http_404');
          const ref = new URL(url).searchParams.get('ref')!;
          if (file === catalogPath) {
            return Buffer.from(git(work, 'show', `${ref}:${file}`));
          }
          expect(ref).toBe(publicationCommit);
          return execFileSync('git', ['--git-dir', remote, 'show', `${ref}:${file}`]);
        }
        throw new Error('Unexpected fixture transport request');
      },
    });
    try {
      await instance.start();
      expect(instance.reflect().state).toBe('active');
      const result = computeTokenBudgetUsage({
        logRequest: jest.fn(), requestId: 'published-fixture', provider: 'copilot',
        catalogue: instance.capture(),
      }, { input_tokens: 1_000_000 }, 'example');
      expect(result).toMatchObject({
        ai_credits_pricing_source: 'central_feed',
        ai_credits_pricing_catalog_version: JSON.parse(bytes).revision,
        ai_credits_this_response: 12.345679,
      });
      expect(urls.every(url => url.startsWith('https://api.github.com/repos/github/gh-aw-firewall/'))).toBe(true);
    } finally {
      await instance.stop();
    }
  });

  it('treats retries and identical data from a newer source as no-ops', () => {
    run();
    const before = remoteHead();
    expect(run()).toBe('unchanged');
    source();
    expect(run()).toBe('unchanged');
    expect(remoteHead()).toBe(before);
  });

  it('retries snapshots larger than the default subprocess output limit', () => {
    const large = JSON.parse(snapshot());
    large.models.push(...Array.from({ length: 2048 }, () => large.models[0]));
    large.revision = digest(json(payload(large)));
    large.sha256 = large.revision;
    const bytes = json(large);
    expect(Buffer.byteLength(bytes)).toBeGreaterThan(1024 * 1024);
    expect(run(bytes)).toMatch(/^published/);
    expect(run(bytes)).toBe('unchanged');
  });

  it('retains immutable history and reuses existing bytes on a reviewed rollback', () => {
    const first = snapshot();
    run(first);
    const initial = readPointer(show(pointerPath));
    source();
    run(snapshot(head(), '2'));
    expect(show(initial.snapshot)).toBe(first);
    source();
    const sameDataNewSource = snapshot();
    expect(sameDataNewSource).not.toBe(first);
    expect(run(sameDataNewSource)).toMatch(/^published/);
    const pointer = readPointer(show(pointerPath));
    expect(pointer.sourceCommit).toBe(head());
    expect(pointer.snapshot).toBe(initial.snapshot);
    expect(show(initial.snapshot)).toBe(first);
    expect(pointer.sha256).toBe(digest(first));
  });

  it('skips out-of-order runs including intermediate revisions after a no-op', () => {
    run();
    const before = remoteHead();
    const intermediateSource = source();
    const intermediate = snapshot(intermediateSource, '2');
    source();
    expect(run()).toBe('unchanged');
    expect(run(intermediate, intermediateSource)).toMatch(/^superseded/);
    expect(remoteHead()).toBe(before);
  });

  it('does not publish a delayed price change after a merge rolls inputs back', () => {
    const a = head();
    run(snapshot(a));
    const b = source();
    const bBytes = snapshot(b, '2');

    git(work, 'checkout', '--quiet', '-b', 'side', a);
    fs.writeFileSync(path.join(work, 'unrelated'), 'side branch');
    git(work, 'add', '.');
    git(work, 'commit', '--quiet', '-m', 'unrelated side branch');
    git(work, 'checkout', '--quiet', 'main');
    git(work, 'merge', '--no-ff', '--no-commit', 'side');
    git(work, 'restore', '--source', a, '--staged', '--worktree', '--',
      'scripts/model-information/input.json');
    git(work, 'commit', '--quiet', '--no-edit');
    git(work, 'push', '--quiet', 'origin', 'main');

    expect(run(snapshot(head()))).toBe('unchanged');
    const before = remoteHead();
    expect(run(bBytes, b)).toMatch(/^superseded/);
    expect(remoteHead()).toBe(before);
  });

  it('does not skip an eligible commit just because unrelated main changes followed', () => {
    const sha = head();
    const bytes = snapshot();
    source(false);
    expect(run(bytes, sha)).toMatch(/^published/);
  });

  it('rejects divergent/untrusted source, artifact mismatch and conflicting same-source output', () => {
    const bytes = snapshot();
    expect(() => run(bytes, head(), '0'.repeat(64))).toThrow(/Artifact digest/);
    expect(() => run(bytes, 'b'.repeat(40))).toThrow(/event SHA/);
    run(bytes);
    expect(() => run(snapshot(head(), '2'))).toThrow(/different catalogue/);
    git(work, 'checkout', '--quiet', '-b', 'untrusted');
    fs.writeFileSync(path.join(work, 'untrusted'), 'fixture');
    git(work, 'add', '.');
    git(work, 'commit', '--quiet', '-m', 'untrusted');
    expect(() => run()).toThrow(/not on trusted main/);
  });

  it('never overwrites a corrupt immutable revision and preserves the last pointer', () => {
    run();
    const sha = source();
    const bytes = snapshot(sha, '2');
    const next = readSnapshot(bytes);
    const parent = remoteHead();
    const staging = path.join(directory, 'staging');
    git(directory, 'clone', '--quiet', '--branch', dataBranch, remote, staging);
    const file = path.join(staging, `snapshots/v1/${next.revision}.json`);
    fs.writeFileSync(file, 'corrupt');
    git(staging, 'add', '.');
    git(staging, 'commit', '--quiet', '-m', 'corrupt fixture');
    git(staging, 'push', '--quiet');
    const before = remoteHead();
    expect(before).not.toBe(parent);
    expect(() => run(bytes)).toThrow();
    expect(remoteHead()).toBe(before);
  });

  it('preserves the previous complete state on push failure, and retries a transient failure', () => {
    run();
    source();
    const bytes = snapshot(head(), '2');
    const before = remoteHead();
    const hook = path.join(remote, 'hooks/pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(() => run(bytes)).toThrow(/push failed/);
    expect(remoteHead()).toBe(before);
    fs.writeFileSync(hook, `#!/bin/sh\nif [ ! -f '${directory}/rejected' ]; then\n touch '${directory}/rejected'\n exit 1\nfi\nexit 0\n`, { mode: 0o755 });
    expect(run(bytes)).toMatch(/^published/);
    expect(readPointer(show(pointerPath)).sha256).toBe(digest(bytes));
  });

  it('leaves no data branch behind if first publication fails', () => {
    fs.writeFileSync(path.join(remote, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(() => run()).toThrow(/push failed/);
    expect(git(work, 'ls-remote', '--heads', 'origin', `refs/heads/${dataBranch}`)).toBe('');
  });

  it('rejects an existing incomplete branch rather than silently replacing it', () => {
    git(work, 'push', '--quiet', 'origin', `HEAD:refs/heads/${dataBranch}`);
    const before = remoteHead();
    expect(() => run()).toThrow(/no usable v1 pointer/);
    expect(remoteHead()).toBe(before);
  });

  it('fails closed on fetch failure instead of interpreting it as missing data', () => {
    run();
    const before = remoteHead();
    git(work, 'remote', 'set-url', 'origin', path.join(directory, 'missing.git'));
    expect(() => run()).toThrow();
    expect(remoteHead()).toBe(before);
  });

  it('handles competing first publishers with a normal push and reuses the winner', () => {
    const bytes = snapshot();
    const record = readSnapshot(bytes);
    const competing = path.join(directory, 'competing');
    fs.mkdirSync(competing);
    git(competing, 'init', '--quiet', '-b', dataBranch);
    git(competing, 'remote', 'add', 'origin', remote);
    const file = `snapshots/v1/${record.revision}.json`;
    for (const [name, content] of [
      [file, bytes],
      [pointerPath, json({ schemaVersion: 1, revision: record.revision,
        sourceCommit: head(), snapshot: file, sha256: digest(bytes) })],
    ]) {
      fs.mkdirSync(path.dirname(path.join(competing, name)), { recursive: true });
      fs.writeFileSync(path.join(competing, name), content);
    }
    git(competing, 'add', '.');
    git(competing, 'commit', '--quiet', '-m', 'competing fixture');
    const winner = git(competing, 'rev-parse', 'HEAD');
    const realGit = execFileSync('/usr/bin/which', ['git'], { env: process.env, encoding: 'utf8' }).trim();
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
if [ "$1" = push ] && [ ! -f '${directory}/raced' ]; then
  touch '${directory}/raced'
  '${realGit}' -C '${competing}' push --quiet origin '${dataBranch}' || exit 1
fi
exec '${realGit}' "$@"
`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    expect(run(bytes)).toBe('unchanged');
    expect(remoteHead()).toBe(winner);
    expect(show(file)).toBe(bytes);
  });

  it('checks stale projections and exact checkout source before creating any artifact', () => {
    for (const name of [
      'scripts/model-information', 'shared/model-information', 'src/model-information.compat.generated.json',
      'src/model-information.naming.generated.json', 'src/model-information-contract',
      'src/model-information.eligibility.generated.json',
      'docs/model-api-mapping.json', 'containers/api-proxy/models.dev.catalog.json',
      'containers/api-proxy/model-information.pricing.generated.json',
      'containers/api-proxy/model-information.fallback-pricing.generated.json',
      'containers/api-proxy/model-information.retired.generated.json',
      'containers/api-proxy/model-information.naming.generated.json',
      'containers/api-proxy/model-information.eligibility.generated.json',
      'containers/api-proxy/model-information.coding-tiers.generated.json',
      'containers/api-proxy/ai-credits-pricing-reference.json',
      'containers/api-proxy/ai-credits-pricing.js',
      'containers/api-proxy/model-api-mapping.json',
      'containers/api-proxy/catalogue-contract',
    ]) {
      fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
      fs.cpSync(path.join(root, name), path.join(work, name), { recursive: true });
    }
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(work, 'node_modules'), 'dir');
    const output = path.join(directory, 'snapshot.json');
    const outputV2 = path.join(directory, 'snapshot-v2.json');
    const outputPricing = path.join(directory, 'pricing-v1.json');
    const command = path.join(work, 'scripts/model-information/build-publication.cjs');
    const invoke = (sha = head()) => spawnSync(process.execPath, [command, output, outputV2, outputPricing], {
      cwd: work, env: { ...process.env, GITHUB_SHA: sha }, encoding: 'utf8',
    });
    expect(invoke('a'.repeat(40)).stderr).toContain('Checkout must equal');
    expect(fs.existsSync(output)).toBe(false);
    expect(invoke().status).toBe(0);
    expect(readSnapshot(fs.readFileSync(output)).sourceCommit).toBe(head());
    expect(v2.validateSnapshot(fs.readFileSync(outputV2)).schemaVersion).toBe(2);
    expect(fs.readFileSync(outputPricing)).toEqual(fs.readFileSync(path.join(work, pricingFile)));
    fs.unlinkSync(output);
    fs.unlinkSync(outputV2);
    fs.unlinkSync(outputPricing);
    fs.writeFileSync(path.join(work, 'containers/api-proxy/model-information.pricing.generated.json'), '{}\n');
    const stale = invoke();
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain('stale; run npm run models:generate');
    expect(fs.existsSync(output)).toBe(false);
  });

  it('rejects non-main/noncanonical workflow entry before any remote operation', () => {
    const command = path.join(__dirname, 'publish.cjs');
    const invoke = (extra: NodeJS.ProcessEnv) => spawnSync(process.execPath, [command, 'unused.json'], {
      cwd: work, env: { ...process.env, ...extra }, encoding: 'utf8',
    });
    const trusted = {
      GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main',
      GITHUB_REPOSITORY: 'github/gh-aw-firewall',
    };
    for (const update of [
      { GITHUB_EVENT_NAME: 'pull_request' },
      { GITHUB_REF: 'refs/heads/untrusted' },
      { GITHUB_REPOSITORY: 'untrusted/repository' },
    ]) {
      expect(invoke({ ...trusted, ...update }).stderr).toContain('requires trusted repository main push');
    }
    expect(invoke(trusted).stderr).toContain('Untrusted publication origin');
    expect(git(work, 'ls-remote', '--heads', 'origin', `refs/heads/${dataBranch}`)).toBe('');
  });
});

describe('trusted publication workflow graph', () => {
  it('gates writes behind exact-source read-only validation with no dispatch/release/runtime hooks', () => {
    const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/publish-model-catalogue.yml'), 'utf8')) as {
      on: { push: { branches: string[]; paths: string[] } };
      permissions: object;
      concurrency: { group: string; queue: string; 'cancel-in-progress': boolean };
      jobs: Record<string, {
        needs?: string; if: string; permissions?: object; outputs: Record<string, string>;
        steps: Array<{ id?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> }>;
      }>;
    };
    expect(Object.keys(workflow.on)).toEqual(['push']);
    expect(workflow.on.push.branches).toEqual(['main']);
    expect(workflow.on.push.paths).toEqual(inputPaths);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.concurrency.queue).toBe('max');
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
    const { build, publish: writer } = workflow.jobs;
    expect(writer.needs).toBe('build');
    expect(writer.if).not.toContain('vars.');
    expect(writer.permissions).toEqual({ contents: 'write' });
    for (const job of [build, writer]) {
      expect(job.if).toContain("github.repository == 'github/gh-aw-firewall'");
      expect(job.if).toContain("github.ref == 'refs/heads/main'");
      expect(job.if).toContain("github.event_name == 'push'");
      expect(job.steps[0].with?.ref).toBe('${{ github.sha }}');
      for (const step of job.steps.filter(step => step.uses)) {
        expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
      }
    }
    expect(build.steps[0].with?.['persist-credentials']).toBe(false);
    expect(build.steps.some(step => step.run === 'npm ci --ignore-scripts')).toBe(true);
    expect(build.steps.some(step => step.run?.includes('build-publication.cjs'))).toBe(true);
    expect(build.steps.some(step => step.run ===
      'npm test -- --runInBand scripts/model-information/publication.test.ts scripts/model-information/pricing-consumer.test.ts')).toBe(true);
    expect(build.outputs.sha256_pricing).toBe('${{ steps.snapshot.outputs.sha256_pricing }}');
    expect(build.steps.find(step => step.id === 'snapshot')?.run).toContain('"$RUNNER_TEMP/pricing-v1.json"');
    expect(build.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'))?.with?.path)
      .toContain('${{ runner.temp }}/pricing-v1.json');
    expect(build.steps.some(step => step.run ===
      'npm test --prefix containers/api-proxy -- --runInBand catalogue-loader.test.js catalogue-proxy.test.js guards/ai-credits-tariff.test.js guards/ai-credits-notices.test.js guards/ai-credits-promotions.test.js guards/ai-credits-pricing-fallback.test.js runtime-model-catalog.test.js token-budget-log.test.js upstream-token.test.js upstream-http.test.js model-api-mapping.test.js routing-catalogue.test.js wire-api-compat.test.js server.decisions.test.js')).toBe(true);
    expect(writer.steps.filter(step => step.run).map(step => step.run)).toEqual([
      'node scripts/model-information/publish.cjs "$RUNNER_TEMP/model-catalogue/snapshot.json" "$RUNNER_TEMP/model-catalogue/snapshot-v2.json" "$RUNNER_TEMP/model-catalogue/pricing-v1.json"',
    ]);
    expect(writer.steps[writer.steps.length - 1].env).toEqual({
      SNAPSHOT_SHA256: '${{ needs.build.outputs.sha256 }}',
      SNAPSHOT_SHA256_V2: '${{ needs.build.outputs.sha256_v2 }}',
      SNAPSHOT_SHA256_PRICING: '${{ needs.build.outputs.sha256_pricing }}',
    });
    expect(fs.readFileSync(path.join(__dirname, 'publish.cjs'), 'utf8'))
      .not.toMatch(/--force|workflow_dispatch|npm |checkout/);
  });
});
