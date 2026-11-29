'use strict';

const metrics = require('../metrics');

function createHealthResponse({
  getAdapters,
  getKeyValidationState,
  getLimiter,
  httpsProxy,
  isModelFetchComplete,
  modelBudgetEnabled = false,
}) {
  /**
   * Build the health response payload.
   *
   * @returns {object}
   */
  return function healthResponse() {
    const providers = {};
    let brokerUnavailable = false;
    for (const adapter of getAdapters()) {
      const ready = adapter.renewableAuth ? adapter.isReady?.() === true : adapter.isEnabled();
      providers[adapter.name] = ready;
      if (adapter.renewableAuth && !ready) brokerUnavailable = true;
    }
    const { complete: kvComplete, results: kvResults } = getKeyValidationState();
    return {
      status: brokerUnavailable ? 'unavailable' : 'healthy',
      service: 'awf-api-proxy',
      ...(modelBudgetEnabled ? { model_budget_enforcement: true } : {}),
      squid_proxy: httpsProxy || 'not configured',
      providers,
      key_validation: { complete: kvComplete, results: kvResults },
      models_fetch_complete: isModelFetchComplete(),
      metrics_summary: metrics.getSummary(),
      rate_limits: getLimiter().getAllStatus(),
    };
  };
}

module.exports = { createHealthResponse };
