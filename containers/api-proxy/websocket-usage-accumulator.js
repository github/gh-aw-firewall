'use strict';

const { extractUsageFromSseLine, normalizeUsage } = require('./token-parsers');

class WebSocketUsageAccumulator {
  #previousBoundary;
  usage = {};
  model = null;
  multipleResponses = false;
  observedCacheReadTokens = 0;

  addMessage(text) {
    const { usage, model, responseBoundary } = extractUsageFromSseLine(text);
    if (responseBoundary) this.#observeBoundary(responseBoundary);
    if (model && !this.model) this.model = model;
    if (usage) {
      const normalized = normalizeUsage(usage);
      if (normalized && normalized.cache_read_tokens > this.observedCacheReadTokens) {
        this.observedCacheReadTokens = normalized.cache_read_tokens;
      }
      Object.assign(this.usage, usage);
    }
    return { usage, model };
  }

  #observeBoundary(boundary) {
    const previous = this.#previousBoundary;
    if (previous) {
      // Without IDs, only a start followed by a finish is unambiguous.
      const sameResponse = previous.id && boundary.id
        ? previous.id === boundary.id
        : previous.start && !boundary.start;
      if (!sameResponse) this.multipleResponses = true;
    }
    this.#previousBoundary = boundary;
  }
}

module.exports = { WebSocketUsageAccumulator };
