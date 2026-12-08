'use strict';

const { isValidRequestId } = require('./request-headers');
const { generateRequestId } = require('./logging');
const { endpointFor, requestTelemetry, telemetryModel } = require('./routing-observation-telemetry');
const { observeSseData } = require('./routing-observation-sse');
const { observeFailure, trackResponse } = require('./routing-observation-response');

/**
 * Observe routed execution at the primary HTTP boundary.
 *
 * The routing selection is advisory: the agent is seeded with it through
 * /reflect, but may send any model that model policy permits. Nothing here
 * rejects or rewrites a request. For each inference request this records
 * deviation telemetry (requested vs. routed model, effort, endpoint, and
 * provider), observes genuine upstream failures for requests that used the
 * selected provider and model without changing native response bytes, and
 * drains all observed responses before the host reads final
 * routing status.
 */
function createRoutingObservation({
  getSelection,
  recordFailure,
  recordSuccess = () => {},
  observer,
  generateRequestId: makeRequestId = generateRequestId,
}) {
  let draining = false;
  const active = new Set();
  const waiters = new Set();

  return Object.freeze({
    /**
     * Attach advisory routing observation to an inference request. Never
     * rejects: the request continues through the normal proxy pipeline, and
     * model policy remains the only model enforcement surface.
     */
    observeRequest(req, res, adapter) {
      let pathname;
      try {
        pathname = new URL(req.url, 'http://localhost').pathname;
      } catch {
        return;
      }
      const selection = getSelection();
      if (draining || !selection || req.method !== 'POST' || !endpointFor(pathname)) return;
      const clientRequestId = req.headers?.['x-request-id'];
      const requestId = isValidRequestId(clientRequestId) ? clientRequestId : makeRequestId();
      // Upstream failures count as routing failures only for a request that
      // used the selected provider and model; a deviating request is the
      // agent's own choice and never ends the routed run.
      const state = {
        selectedModel: false,
        sseFailed: false,
        upstreamCompleted: false,
        upstreamTerminated: false,
        telemetry: requestTelemetry(req, pathname, adapter, selection),
      };
      const responseHooks = trackResponse(req, res, state, { active, waiters, observer, recordFailure, recordSuccess });
      observeFailure(res, state, adapter.name === (selection.provider || 'copilot'));
      // Observes the body the agent sent and never changes it: returning null
      // leaves the adapter's own transform in charge of the request.
      const bodyTransform = body => {
        try {
          state.telemetry = requestTelemetry(req, pathname, adapter, selection, body);
          const { deviations } = state.telemetry;
          state.selectedModel = !deviations.includes('provider') && !deviations.includes('model');
        } catch {
          // Telemetry must not change the live request.
        }
        return null;
      };
      req.awfRouting = {
        requestId,
        bodyTransform,
        onModelSelectorResolution: bodyTransform,
        onModelFallback(fallback) {
          state.selectedModel = false;
          state.telemetry = {
            ...state.telemetry,
            model_fallback: {
              requested_model: telemetryModel(fallback.requested_model),
              model: telemetryModel(fallback.model),
              provider: fallback.provider,
              from_model: telemetryModel(fallback.from_model),
              reason: fallback.reason,
            },
          };
        },
        onEndpointTranslation(compatibility) {
          if (!compatibility || compatibility.requestedEndpoint !== state.telemetry.requested_endpoint) return;
          state.telemetry = {
            ...state.telemetry,
            upstream_endpoint: compatibility.upstreamEndpoint,
          };
        },
        onUpstreamResponseHeaders(headers, upstream) {
          state.upstreamContentEncoding = headers?.['content-encoding'];
          state.streaming = (headers?.['content-type'] || '').includes('text/event-stream');
          state.upstreamStatusCode = upstream?.statusCode;
          state.upstreamEnded = false;
          upstream?.once('end', () => {
            if (!state.downstreamClosed) state.upstreamEnded = true;
          });
          const upstreamFailed = () => {
            // Destroying the upstream after a downstream cancellation is not a
            // new provider error, nor is teardown after protocol completion.
            if (!state.downstreamClosed && !res.destroyed && !req.awfUpstreamCancellation?.cancelled
              && !state.upstreamCompleted) state.upstreamFailed = true;
          };
          upstream?.once('aborted', upstreamFailed);
          upstream?.once('error', upstreamFailed);
        },
        onSseData: line => observeSseData(state, line),
        onSseInspectionStart: responseHooks.sseInspectionStart,
        onSseInspectionComplete: responseHooks.sseInspectionComplete,
      };
    },
    async drain() {
      draining = true;
      if (active.size) {
        await new Promise(resolve => waiters.add(resolve));
      }
    },
  });
}

module.exports = { createRoutingObservation };
