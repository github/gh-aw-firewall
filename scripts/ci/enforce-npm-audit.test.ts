import rootConfig from '../../audit-allowlist.json';
import docsConfig from '../../docs-site/audit-allowlist.json';
import historicalRootConfig from './enforce-npm-audit.fixtures.json';
import { enforceNpmAudit, validateAcceptances } from './enforce-npm-audit';

const now = new Date('2026-11-17T20:00:00Z');
const rootAcceptances = {
  acceptances: [{
    advisory: 'GHSA-fc5q-39xc-vjpf',
    package: 'picomatch',
    expires: '2026-12-01',
    reason: 'Historical test fixture for a scoped acceptance.',
  }],
};
const docsAcceptances = {
  acceptances: [
    ...rootAcceptances.acceptances,
    ...['GHSA-mh32-jxcr-mh9f', 'GHSA-r3h5-4585-7x3w'].map((id) => ({
      advisory: id,
      package: 'astro',
      expires: '2026-12-01',
      reason: 'Historical test fixture for a scoped acceptance.',
    })),
  ],
};
const advisory = (name: string, id: string) => ({
  name,
  dependency: name,
  url: `https://github.com/advisories/${id}`,
  severity: 'high',
});

function report() {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      astro: {
        severity: 'high',
        via: [
          advisory('astro', 'GHSA-mh32-jxcr-mh9f'),
          advisory('astro', 'GHSA-r3h5-4585-7x3w'),
        ],
      },
      picomatch: {
        severity: 'high',
        via: [advisory('picomatch', 'GHSA-fc5q-39xc-vjpf')],
      },
      '@astrojs/mdx': { severity: 'high', via: ['astro', 'picomatch'] },
    },
    metadata: { vulnerabilities: { high: 3, critical: 0 } },
  };
}

describe('npm audit acceptance', () => {
  it('scopes the root cross-spawn acceptance to its Windows-only advisory', () => {
    const currentTime = new Date('2026-12-01T00:00:00Z');
    const crossSpawnReport = {
      auditReportVersion: 2,
      vulnerabilities: {
        'cross-spawn': {
          severity: 'critical',
          via: [{ ...advisory('cross-spawn', 'GHSA-ghv9-86vm-4v8m'), severity: 'critical' }],
        },
        execa: { severity: 'critical', via: ['cross-spawn'] },
      },
      metadata: { vulnerabilities: { high: 0, critical: 2 } },
    };
    expect([...new Set(validateAcceptances(historicalRootConfig, currentTime).map((entry) => entry.package))])
      .toEqual(['cross-spawn', 'tar']);
    expect(() => enforceNpmAudit(crossSpawnReport, historicalRootConfig, currentTime)).not.toThrow();
    expect(() => enforceNpmAudit(report(), historicalRootConfig, currentTime)).toThrow('Unaccepted');
    expect(() => enforceNpmAudit(
      crossSpawnReport, historicalRootConfig, new Date('2026-12-15T00:00:00Z'),
    )).toThrow('expired');
  });

  it('accepts only the listed tar advisories reached through @yao-pkg/pkg', () => {
    const currentTime = new Date('2026-12-02T00:00:00Z');
    const tarIds = (historicalRootConfig.acceptances as Array<{ package: string; advisory: string }>)
      .filter((entry) => entry.package === 'tar').map((entry) => entry.advisory);
    const tarReport = (ids: string[]) => ({
      auditReportVersion: 2,
      vulnerabilities: {
        tar: { severity: 'high', via: ids.map((id) => advisory('tar', id)) },
        '@yao-pkg/pkg': { severity: 'high', via: ['tar'] },
      },
      metadata: { vulnerabilities: { high: 2, critical: 0 } },
    });
    expect(tarIds).toHaveLength(15);
    expect(() => enforceNpmAudit(tarReport(tarIds), historicalRootConfig, currentTime)).not.toThrow();
    expect(() => enforceNpmAudit(
      tarReport([...tarIds, 'GHSA-25mm-r35j-6hgm']), historicalRootConfig, currentTime,
    )).toThrow('Unaccepted high/critical npm vulnerabilities: tar (high), @yao-pkg/pkg (high)');
    expect(() => enforceNpmAudit(
      tarReport(tarIds), historicalRootConfig, new Date('2026-12-16T00:00:00Z'),
    )).toThrow('expired');
  });

  it.each([rootConfig, docsConfig])('enforces reports without risk acceptances', (config) => {
    const currentTime = new Date('2026-12-01T00:00:00Z');
    expect(validateAcceptances(config, currentTime)).toEqual([]);
    expect(() => enforceNpmAudit({
      auditReportVersion: 2,
      vulnerabilities: {
        dependency: { severity: 'moderate', via: [] },
      },
      metadata: { vulnerabilities: { high: 0, critical: 0 } },
    }, config, currentTime)).not.toThrow();
    expect(() => enforceNpmAudit(report(), config, currentTime)).toThrow('Unaccepted');
    expect(() => enforceNpmAudit({
      auditReportVersion: 2,
      vulnerabilities: {
        dependency: {
          severity: 'critical',
          via: [{ ...advisory('dependency', 'GHSA-other'), severity: 'critical' }],
        },
      },
      metadata: { vulnerabilities: { high: 0, critical: 1 } },
    }, config, currentTime)).toThrow('dependency (critical)');
    expect(() => enforceNpmAudit({}, config, currentTime)).toThrow('Invalid npm audit report');
  });

  it('accepts only the configured advisories and their transitive findings', () => {
    expect(() => enforceNpmAudit(report(), docsAcceptances, now)).not.toThrow();
    expect(() => validateAcceptances({
      acceptances: [...rootAcceptances.acceptances, ...rootAcceptances.acceptances],
    }, now)).toThrow('duplicate');
  });

  it('supports the narrower root-package acceptance', () => {
    const rootReport = {
      auditReportVersion: 2,
      vulnerabilities: {
        picomatch: {
          severity: 'high',
          via: [advisory('picomatch', 'GHSA-fc5q-39xc-vjpf')],
        },
        glob: {
          severity: 'moderate',
          via: [{ ...advisory('glob', 'GHSA-moderate'), severity: 'moderate' }],
        },
        jest: {
          severity: 'high',
          via: ['picomatch', 'glob'],
        },
      },
      metadata: { vulnerabilities: { high: 2, critical: 0 } },
    };
    expect(() => enforceNpmAudit(rootReport, rootAcceptances, now)).not.toThrow();
  });

  it.each(['high', 'critical'])('rejects unrelated %s findings', (severity) => {
    const audit = report();
    expect(() => enforceNpmAudit({
      ...audit,
      vulnerabilities: {
        ...audit.vulnerabilities,
        other: { severity, via: [advisory('other', 'GHSA-other')] },
      },
      metadata: {
        vulnerabilities: {
          high: 3 + Number(severity === 'high'),
          critical: Number(severity === 'critical'),
        },
      },
    }, docsAcceptances, now)).toThrow(`other (${severity})`);
  });

  it('fails closed on malformed reports, cycles and inconsistent counts', () => {
    expect(() => enforceNpmAudit({}, docsAcceptances, now)).toThrow('Invalid npm audit report');
    expect(() => enforceNpmAudit({
      ...report(),
      vulnerabilities: { astro: { severity: 'high', via: ['astro'] } },
      metadata: { vulnerabilities: { high: 1, critical: 0 } },
    }, docsAcceptances, now)).toThrow('Unaccepted');
    expect(() => enforceNpmAudit({
      ...report(),
      metadata: { vulnerabilities: { high: 0, critical: 0 } },
    }, docsAcceptances, now)).toThrow('Inconsistent');
  });

  it('enforces the UTC expiry', () => {
    expect(() => enforceNpmAudit(
      report(), docsAcceptances, new Date('2026-11-30T23:59:59Z'),
    )).not.toThrow();
    expect(() => enforceNpmAudit(
      report(), docsAcceptances, new Date('2026-12-01T00:00:00Z'),
    )).toThrow('expired');
  });
});
