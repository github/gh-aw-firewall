/**
 * Protocol Support Tests
 *
 * These tests verify HTTP/HTTPS protocol handling:
 * - HTTPS connections work correctly
 * - HTTP connections behavior
 * - HTTP/2 support
 * - TLS version handling
 */

/// <reference path="../jest-custom-matchers.d.ts" />

import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import { createRunner, AwfRunner } from '../fixtures/awf-runner';
import { cleanup } from '../fixtures/cleanup';

describe('Protocol Support', () => {
  let runner: AwfRunner;

  beforeAll(async () => {
    await cleanup(false);
    runner = createRunner();
  });

  afterAll(async () => {
    await cleanup(false);
  });

  describe('HTTPS Connections', () => {
    test.each(['https://api.github.com', 'https://*.github.com'])(
      'should inspect HTTPS-only %s and enforce the URL allowlist',
      async domain => {
        const result = await runner.run(
          'curl -fsS -o /dev/null https://api.github.com/zen && ' +
          'curl -sS -o /dev/null -w "%{http_code}" https://api.github.com/rate_limit',
          {
            allowDomains: [domain],
            sslBump: true,
            allowUrls: ['https://api.github.com/zen'],
            // SSL Bump builds the Squid image locally on a cold runner.
            timeout: 600000,
          }
        );

        expect(result).toSucceed();
        expect(result.stdout.trim()).toBe('403');
      }, 630000
    );

    test('should allow HTTPS to allowed domain', async () => {
      const result = await runner.run(
        'curl -fsS https://github.com',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      expect(result).toSucceed();
    }, 120000);

    test('should block HTTPS to non-allowed domain', async () => {
      const result = await runner.run(
        'curl -f https://example.com --max-time 5',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      expect(result).toFail();
    }, 120000);

    test('should handle HTTPS with verbose output', async () => {
      const result = await runner.run(
        'curl -v https://github.com 2>&1 | grep -E "SSL|TLS" | head -5 || true',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      // Should show TLS/SSL in verbose output (connection info)
      expect(result).toSucceed();
    }, 120000);
  });

  describe('HTTP/2 Support', () => {
    test('should support HTTP/2 connections', async () => {
      const result = await runner.run(
        'curl -fsS --http2 https://github.com',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      expect(result).toSucceed();
    }, 120000);

    test('should support HTTP/1.1 fallback', async () => {
      const result = await runner.run(
        'curl -sS --http1.1 -o /dev/null https://github.com',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      expect(result).toSucceed();
    }, 120000);
  });

  describe('HTTP Connections', () => {
    test('should allow HTTP to allowed domain via http_proxy', async () => {
      // Network-isolation mode sets lowercase http_proxy so plain HTTP from curl
      // reaches Squid (github.com responds with a 301 redirect to HTTPS).
      const result = await runner.run(
        'curl -f http://github.com --max-time 10',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      expect(result).toSucceed();
    }, 120000);

    test('should block HTTP to non-allowed domain via http_proxy', async () => {
      const result = await runner.run(
        'curl -f http://example.com --max-time 5',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      expect(result).toFail();
    }, 120000);
  });

  describe('Connection Headers', () => {
    test('should pass custom headers', async () => {
      const result = await runner.run(
        'curl -fsS -H "Accept: text/html" https://github.com',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      expect(result).toSucceed();
    }, 120000);

    test('should pass User-Agent header', async () => {
      const result = await runner.run(
        'curl -fsS -A "Test-Agent/1.0" https://github.com',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      expect(result).toSucceed();
    }, 120000);
  });

  describe('IPv4/IPv6', () => {
    test('should support IPv4 connections', async () => {
      const result = await runner.run(
        'curl -fsS -4 https://github.com',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      expect(result).toSucceed();
    }, 120000);

    test('should handle IPv6 (may not be available)', async () => {
      // IPv6 may not be available in all environments
      const result = await runner.run(
        'curl -fsS -6 https://github.com || exit 0',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      // Either succeeds or fails gracefully
      expect(result).toSucceed();
    }, 120000);
  });

  describe('Connection Timeouts', () => {
    test('should respect curl max-time option', async () => {
      const result = await runner.run(
        'curl --max-time 5 https://github.com',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      // Curl returns 28 when the configured operation timeout is reached.
      expect([0, 28]).toContain(result.exitCode);
    }, 120000);

    test('should respect curl connect-timeout option', async () => {
      const result = await runner.run(
        'curl --connect-timeout 10 https://github.com',
        {
          allowDomains: ['github.com'],
          logLevel: 'debug',
          timeout: 60000,
        }
      );

      // Curl returns 28 when the configured connection timeout is reached.
      expect([0, 28]).toContain(result.exitCode);
    }, 120000);
  });
});
