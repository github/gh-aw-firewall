import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

const repositoryRoot = path.resolve(__dirname, '../..');
const containerDirectories = [
  'agent',
  'api-proxy',
  'build-tools',
  'cloud-hypervisor',
  'cli-proxy',
  'dind-ubuntu',
  'enclave',
  'gh-aw-node',
  'squid',
];
const dockerfiles = [
  ...containerDirectories.map((directory) =>
    path.join(repositoryRoot, 'containers', directory, 'Dockerfile'),
  ),
  path.join(repositoryRoot, 'containers/agent/Dockerfile.minimal'),
];

describe('container base image pins', () => {
  it.each([
    ['api-proxy', 'alpine3.24'],
    ['cli-proxy', 'alpine3.24'],
    ['gh-aw-node', 'alpine3.24'],
    ['enclave', 'alpine3.24'],
    ['enclave', 'trixie-slim'],
    ['cloud-hypervisor', 'trixie-slim'],
  ])('keeps %s on a Node 26 %s image patched for CVE-2026-143945', (directory, variant) => {
    const source = fs.readFileSync(path.join(repositoryRoot, 'containers', directory, 'Dockerfile'), 'utf-8');
    const pin = [...source.matchAll(/^FROM node:26\.(\d+)\.(\d+)-(\S+)@sha256:/gm)]
      .find((match) => match[3] === variant);
    expect(pin).toBeDefined();
    const [, minor, patch] = pin!;
    expect(Number(minor)).toBeGreaterThanOrEqual(15);
    if (minor === '15') expect(Number(patch)).toBeGreaterThanOrEqual(1);
  });

  it('pins every concrete FROM image to an immutable manifest digest', () => {
    for (const dockerfile of dockerfiles) {
      const source = fs.readFileSync(dockerfile, 'utf-8');
      const fromLines = source
        .split(/\r?\n/)
        .filter((line) => /^\s*FROM\s+/i.test(line));

      expect(fromLines.length).toBeGreaterThan(0);
      for (const line of fromLines) {
        const match = line.match(/^\s*FROM\s+(?:(?:--platform=\S+)\s+)?(\S+)/i);
        expect(match).not.toBeNull();
        const image = match![1];
        if (image.startsWith('$')) {
          if (dockerfile.endsWith('/cloud-hypervisor/Dockerfile')) {
            expect([
              '${BUILD_TOOLS_IMAGE}', '${ENCLAVE_AGENT_IMAGE}', '${GUEST_BASE_IMAGE}',
            ]).toContain(image);
            expect(source).toContain(`ARG ${image.slice(2, -1)}=`);
            continue;
          }
          if (dockerfile.endsWith('/enclave/Dockerfile') && image === '${BUILD_TOOLS_IMAGE}') {
            expect(source).toContain('ARG BUILD_TOOLS_IMAGE=awf-build-tools');
            continue;
          }
          expect(image).toBe('${BASE_IMAGE}');
          continue;
        }
        expect(image).toMatch(/@sha256:[a-f0-9]{64}$/);
      }

      if (source.includes('FROM ${BASE_IMAGE}')) {
        expect(source).toMatch(/^ARG BASE_IMAGE=default-base$/m);
        expect(fromLines).toContainEqual(
          expect.stringMatching(
            /^FROM ubuntu:26\.04@sha256:[a-f0-9]{64} AS default-base$/,
          ),
        );
      }
    }
  });

  it('keeps Dependabot Docker digest updates enabled for all covered containers', () => {
    const config = yaml.load(
      fs.readFileSync(path.join(repositoryRoot, '.github/dependabot.yml'), 'utf-8'),
    ) as { updates: Array<{ directory: string; 'package-ecosystem': string }> };

    for (const directory of containerDirectories) {
      expect(
        config.updates.some(
          (update) =>
            update.directory === `/containers/${directory}` &&
            update['package-ecosystem'] === 'docker',
        ),
      ).toBe(true);
    }
  });
});
