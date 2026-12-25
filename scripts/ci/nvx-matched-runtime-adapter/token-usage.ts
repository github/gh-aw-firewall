import * as fs from 'fs';
import { requireFinite } from './evidence-io';

interface TokenUsageRecord {
  event: 'token_usage';
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
}

export function parseTokenUsage(
  file: string | undefined,
  auditFile: string | undefined,
  workload: string,
  required: boolean,
): {
  apiProxyRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
} {
  if (workload !== 'copilot-inference') {
    if (file && fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== '') {
      throw new Error('build-test sample unexpectedly emitted API-proxy token usage');
    }
    if (auditFile && fs.existsSync(auditFile) && fs.readFileSync(auditFile, 'utf8').trim() !== '') {
      throw new Error('build-test sample unexpectedly emitted API-proxy request audit events');
    }
    return {
      apiProxyRequests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
    };
  }
  if ((!file || !fs.existsSync(file)) && !required) {
    return { apiProxyRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  }
  if (!file || !fs.existsSync(file)) throw new Error('missing Copilot API-proxy token usage');
  if ((!auditFile || !fs.existsSync(auditFile)) && !required) {
    return { apiProxyRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  }
  if (!auditFile || !fs.existsSync(auditFile)) {
    throw new Error('missing Copilot API-proxy request audit');
  }
  const apiProxyRequests = fs
    .readFileSync(auditFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      const record = JSON.parse(line) as { event?: unknown };
      if (typeof record.event !== 'string') {
        throw new Error(`invalid API-proxy audit event at line ${index + 1}`);
      }
      return record.event === 'TRACK_START' || record.event === 'WS_TRACK_START';
    })
    .filter(Boolean).length;
  if (apiProxyRequests === 0 && required) throw new Error('Copilot sample emitted no API-proxy request starts');
  const records = fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      const record = JSON.parse(line) as Partial<TokenUsageRecord>;
      if (record.event !== 'token_usage') throw new Error(`invalid token usage event at line ${index + 1}`);
      return {
        event: record.event,
        input_tokens: requireFinite(record.input_tokens, 'input_tokens'),
        output_tokens: requireFinite(record.output_tokens, 'output_tokens'),
        cache_read_tokens: requireFinite(record.cache_read_tokens, 'cache_read_tokens'),
      };
    });
  return {
    apiProxyRequests,
    inputTokens: records.reduce((sum, record) => sum + record.input_tokens, 0),
    outputTokens: records.reduce((sum, record) => sum + record.output_tokens, 0),
    cacheReadTokens: records.reduce((sum, record) => sum + record.cache_read_tokens, 0),
  };
}
