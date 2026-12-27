import type { LogSource, PolicyRule } from '../types';
import { LogFormatter } from './log-formatter';

export function squidLogLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    client: '172.30.0.20',
    host: 'example.com',
    dest: '-:-',
    method: 'GET',
    status: 200,
    decision: 'TCP_MISS',
    url: 'http://example.com/',
    ...overrides,
  });
}

export function aclRule(overrides: Partial<PolicyRule> = {}): PolicyRule {
  return {
    id: 'allow-both-plain',
    order: 1,
    action: 'allow',
    aclName: 'allowed_domains',
    protocol: 'both',
    domains: ['.github.com'],
    description: 'Allow',
    ...overrides,
  };
}

export function defaultDenyRule(order: number): PolicyRule {
  return aclRule({
    id: 'deny-default',
    order,
    action: 'deny',
    aclName: 'all',
    domains: [],
    description: 'Default deny',
  });
}

export function preservedLogSource(path = '/tmp/squid-logs'): LogSource {
  return { type: 'preserved', path };
}

export function jsonLogFormatter(): LogFormatter {
  return new LogFormatter({ format: 'json' });
}
