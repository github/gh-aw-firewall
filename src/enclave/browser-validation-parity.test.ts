import * as host from './browser-contract';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mcp = require('../../containers/enclave/mcp-server/server-browser');

describe('host and MCP browser validation', () => {
  const session_id = 'session_1';
  const steps = [
    { action: 'goto', path: '/a/../b?q=1', wait_until: 'load' },
    { action: 'click', ref: 'r'.repeat(256) },
    { action: 'fill', selector: '#input', value: '' },
    { action: 'submit' },
    { action: 'wait_for', text: 'ready', timeout_ms: 30_000 },
    { action: 'snapshot', max_bytes: 256, max_depth: 20, include_storage: false },
    { action: 'assert_dialog', type: 'prompt', min_count: 0 },
    { action: 'assert_dom', selector: '#gone', exists: false },
  ];
  const expectedSteps = [
    { action: 'goto', path: '/b?q=1', wait_until: 'load' },
    { action: 'click', ref: 'r'.repeat(256) },
    { action: 'fill', selector: '#input', value: '' },
    { action: 'submit' },
    { action: 'wait_for', text: 'ready', timeout_ms: 30_000 },
    { action: 'snapshot', max_bytes: 256, max_depth: 20, include_storage: false },
    { action: 'assert_dialog', type: 'prompt', min_count: 0 },
    { action: 'assert_dom', selector: '#gone', exists: false },
  ];

  it.each(steps.map((step, index) => [step, expectedSteps[index]]))(
    'normalizes step %# and rejects extra fields', (step, expected) => {
      const result = host.validateBrowserStep(step);
      expect(result).toStrictEqual(expected);
      expect(mcp.validateBrowserStep(step)).toStrictEqual({ value: result });
      const extra = { ...step, unexpected: true };
      expect(() => host.validateBrowserStep(extra)).toThrow(host.BrowserValidationError);
      expect(mcp.validateBrowserStep(extra)).toEqual({ error: `Unexpected field in ${step.action} step` });
    });

  it.each([
    { action: 'goto', path: '//other.example' },
    { action: 'click', ref: 'é'.repeat(129) },
    { action: 'fill', selector: '#input', value: 'a'.repeat(32769) },
    { action: 'submit', selector: '' },
    { action: 'wait_for', text: 'ready', timeout_ms: 30001 },
    { action: 'snapshot', max_bytes: 255 },
    { action: 'assert_dialog', min_count: 65 },
    { action: 'assert_dom', exists: false },
    { action: 'unknown' },
  ])('rejects invalid $action steps', (step) => {
    expect(() => host.validateBrowserStep(step)).toThrow(host.BrowserValidationError);
    expect(mcp.validateBrowserStep(step)).toEqual({ error: expect.any(String) });
  });

  it.each([
    [host.validateBrowserRunRequest, mcp.validateBrowserRunRequest,
      { steps, timeout_ms: 120000, include_storage: false, include_screenshot: false },
      { steps: expectedSteps, timeout_ms: 120000, include_storage: false, include_screenshot: false }, { steps: [] }],
    [host.validateBrowserOpenRequest, mcp.validateBrowserOpenRequest,
      { path: '/a/../b?q=1' }, { path: '/b?q=1' }, { timeout_ms: 99 }],
    [host.validateBrowserSessionActionRequest, mcp.validateBrowserActionRequest,
      { session_id, step: steps[0] }, { session_id, step: expectedSteps[0] }, { session_id }],
    [host.validateBrowserCloseRequest, mcp.validateBrowserCloseRequest,
      { session_id }, { session_id }, { session_id: 'short' }],
  ] as const)('matches request validation case %#', (validate, validateMcp, valid, expected, invalid) => {
    const result = validate(valid);
    expect(result).toStrictEqual(expected);
    expect(validateMcp(valid)).toStrictEqual({ value: result });
    expect(() => validate(invalid)).toThrow(host.BrowserValidationError);
    expect(validateMcp(invalid)).toEqual({ error: expect.any(String) });
  });

  it('accepts null as omitted open arguments only at the MCP boundary', () => {
    expect(mcp.validateBrowserOpenRequest(null)).toEqual({ value: {} });
    expect(() => host.validateBrowserOpenRequest(null)).toThrow(host.BrowserValidationError);
  });

  it('preserves boundary-specific errors when multiple fields are invalid', () => {
    const step = { action: 'assert_dom', exists: 1 };
    expect(() => host.validateBrowserStep(step)).toThrow('assert_dom.exists must be a boolean');
    expect(mcp.validateBrowserStep(step)).toEqual({ error: 'assert_dom requires selector or text_contains' });
  });

  it('uses the same transport and schema limits', () => {
    expect(mcp.MAX_BROWSER_REQUEST_BYTES).toBe(host.MAX_BROWSER_REQUEST_BYTES);
    expect(mcp.MAX_BROWSER_RESPONSE_BYTES).toBe(host.MAX_BROWSER_RESPONSE_BYTES);
    const { steps, timeout_ms } = mcp.browserRunTool.inputSchema.properties;
    expect(steps.maxItems).toBe(host.MAX_BROWSER_STEPS);
    expect(timeout_ms.maximum).toBe(host.MAX_TOTAL_RUN_TIMEOUT_MS);
    expect(steps.items.properties.max_bytes.maximum).toBe(host.MAX_DOM_SNAPSHOT_BYTES);
  });
});
