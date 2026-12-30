import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { spawnSync } from 'child_process';

const root = path.resolve(__dirname, '../..');

interface IgnoreEntry {
  vulnerability: string;
  package?: {
    name?: string;
    version?: string;
    type?: string;
    location?: string;
  };
}

test('keeps current Grype exceptions scoped to the observed vulnerable package versions', () => {
  const config = yaml.load(fs.readFileSync(path.join(root, '.grype.yaml'), 'utf8')) as {
    ignore: IgnoreEntry[];
  };
  const vulnerabilities = [
    'CVE-2026-95692',
    'CVE-2026-107496',
    'CVE-2026-95691',
    'CVE-2026-88823',
    'CVE-2026-124709',
    'CVE-2026-107494',
    'CVE-2026-121482',
    'CVE-2026-84786',
    'CVE-2026-107493',
    'GHSA-fc5q-39xc-vjpf',
    'GHSA-25mm-r35j-6hgm',
    'CVE-2026-150246',
    'CVE-2026-107784',
    'CVE-2026-147483',
    'CVE-2026-115559',
    'CVE-2026-116566',
    'CVE-2026-16052',
    'CVE-2026-103995',
    'CVE-2026-115791',
    'CVE-2026-19552',
    'CVE-2026-154739',
    'CVE-2026-154740',
    'CVE-2026-154741',
    'CVE-2026-154742',
    'CVE-2026-152923',
    'CVE-2026-157324',
    'CVE-2026-120664',
  ];
  const actual = config.ignore
    .filter(entry => vulnerabilities.includes(entry.vulnerability))
    .map(entry => [
      entry.vulnerability,
      entry.package?.name,
      entry.package?.version,
      entry.package?.type,
    ].join(':'))
    .sort();
  const expected = [
    ...['CVE-2026-95692', 'CVE-2026-107496', 'CVE-2026-95691', 'CVE-2026-88823']
      .flatMap(vulnerability => ['3.5.9-r0', '3.5.9-r1']
        .flatMap(version => ['libcrypto3', 'libssl3', 'openssl']
          .map(name => `${vulnerability}:${name}:${version}:apk`))),
    ...[
      'CVE-2026-124709',
      'CVE-2026-107494',
      'CVE-2026-121482',
      'CVE-2026-84786',
      'CVE-2026-107493',
    ].flatMap(vulnerability => ['3.5.9-r1', '3.5.9-r2']
      .flatMap(version => ['libcrypto3', 'libssl3', 'openssl']
        .map(name => `${vulnerability}:${name}:${version}:apk`))),
    'GHSA-fc5q-39xc-vjpf:picomatch:4.0.5:npm',
    'GHSA-25mm-r35j-6hgm:tar:7.5.22:npm',
    'CVE-2026-150246:passwd:1:4.17.4-2ubuntu3.2:deb',
    'CVE-2026-150246:login.defs:1:4.17.4-2ubuntu3.2:deb',
    ...[
      'CVE-2026-107784',
      'CVE-2026-147483',
      'CVE-2026-115559',
      'CVE-2026-116566',
      'CVE-2026-16052',
      'CVE-2026-103995',
      'CVE-2026-115791',
      'CVE-2026-19552',
    ].map(vulnerability => `${vulnerability}:python:3.15.3:binary`),
    ...[
      'CVE-2026-154739',
      'CVE-2026-154740',
      'CVE-2026-154741',
      'CVE-2026-154742',
      'CVE-2026-152923',
    ].map(vulnerability => `${vulnerability}:sqlite-libs:3.55.0-r0:apk`),
    ...['CVE-2026-154739', 'CVE-2026-154740']
      .map(vulnerability => `${vulnerability}:sqlite-libs:3.55.0-r1:apk`),
    ...['busybox', 'busybox-binsh', 'ssl_client']
      .map(name => `CVE-2026-157324:${name}:1.37.0-r35:apk`),
    ...['libcrypto3', 'libssl3', 'openssl']
      .map(name => `CVE-2026-120664:${name}:3.5.10-r0:apk`),
  ].sort();

  expect(actual).toEqual(expected);
});

test('temporarily scopes the observed tar findings to npm and removes them at expiry', () => {
  const base = fs.readFileSync(path.join(root, '.grype.yaml'), 'utf8');
  const baseEntries = (yaml.load(base) as { ignore: IgnoreEntry[] }).ignore;
  const render = (now: string): string => {
    const result = spawnSync('python3', ['-c', `
import datetime, pathlib, runpy, sys
module = runpy.run_path('scripts/ci/generate-grype-config.py')
base = pathlib.Path('.grype.yaml').read_text(encoding='utf-8')
sys.stdout.write(module['render_config'](base, datetime.datetime.fromisoformat(sys.argv[1])))
`, now], { cwd: root, encoding: 'utf8' });
    expect(result.status).toBe(0);
    return result.stdout;
  };
  const active = yaml.load(render('2026-12-31T17:59:59+00:00')) as { ignore: IgnoreEntry[] };
  const added = active.ignore.slice(baseEntries.length);

  expect(added.map(entry => entry.vulnerability)).toEqual([
    'GHSA-343g-5v7x-x325', 'GHSA-3wwj-8j6r-q339', 'GHSA-4pf9-5fpx-xmr6',
    'GHSA-5qxq-cgm8-6j7r', 'GHSA-6wwr-g865-f46r',
    'GHSA-72fp-85cc-g945', 'GHSA-7c32-79xj-j3jp', 'GHSA-9239-v992-p74f',
    'GHSA-98v3-7xjr-fg83', 'GHSA-9hmx-4f52-v64x', 'GHSA-ffhw-4r4q-5cwv',
    'GHSA-gvrf-jx37-rjv5', 'GHSA-hqgx-p3r3-2cfg', 'GHSA-jmj2-9c5q-vw73',
    'GHSA-mhqm-9wj8-w7r4', 'GHSA-mpg7-vg3p-wc3m', 'GHSA-ph3c-p786-j4rp',
    'GHSA-qv2w-fc3h-pm27', 'GHSA-rgjp-p5j7-w36x', 'GHSA-wpwg-r92p-fjjh',
    'GHSA-xm6h-2993-3ch9',
  ]);
  for (const entry of added) {
    expect(entry.package).toEqual({
      name: 'tar',
      version: '7.5.22',
      type: 'npm',
      location: '/usr/local/lib/node_modules/npm/node_modules/tar/package.json',
    });
  }
  expect(render('2026-12-31T18:00:00+00:00')).toBe(base);
});
