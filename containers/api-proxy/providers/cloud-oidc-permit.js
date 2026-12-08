'use strict';

const {
  explicitCloudOidcTargets,
  isCloudOidcTargetAllowed,
  isSelectedCloudOidcTarget,
  matchesTargetOrigin,
} = require('./cloud-oidc-target');

function decideCloudOidcPermit({
  env,
  authProvider,
  allowCloudOidc,
  targetHost,
  adapterName,
  databricksConfig,
}) {
  const target = databricksConfig ? undefined : targetHost;
  if (!allowCloudOidc) {
    return {
      permitted: false,
      logEvent: {
        level: 'info',
        event: 'cloud_oidc_not_bound',
        details: {
          message: `${authProvider} OIDC is not bound to this adapter; upstream is not the configured cloud target`,
          adapter: adapterName,
          target,
        },
      },
    };
  }
  if (!isCloudOidcTargetAllowed(targetHost)) {
    return {
      permitted: false,
      logEvent: {
        level: 'warn',
        event: 'cloud_oidc_target_refused',
        details: {
          message: `Refusing to attach ${authProvider} OIDC token to a non-${authProvider} upstream`,
          adapter: adapterName,
          target,
        },
      },
    };
  }
  if (!isSelectedCloudOidcTarget(env, targetHost)) {
    return {
      permitted: false,
      logEvent: {
        level: 'info',
        event: 'cloud_oidc_not_bound',
        details: {
          message: `${authProvider} OIDC is not bound to this adapter; upstream is not the configured cloud target`,
          adapter: adapterName,
          target,
        },
      },
    };
  }

  if (databricksConfig) {
    const databricksTargets = [
      ...explicitCloudOidcTargets(env),
      env.COPILOT_PROVIDER_BASE_URL,
    ].filter(value => typeof value === 'string' && value.trim());
    if (!databricksTargets.length
      || !databricksTargets.every(configuredTarget => matchesTargetOrigin(configuredTarget, databricksConfig.host))
      || !matchesTargetOrigin(targetHost, databricksConfig.host)) {
      return {
        permitted: false,
        logEvent: {
          level: 'warn',
          event: 'cloud_oidc_target_refused',
          details: {
            message: 'Databricks OIDC requires an explicit target matching the workspace origin',
            adapter: adapterName,
          },
        },
      };
    }
  }

  return { permitted: true, logEvent: null };
}

module.exports = { decideCloudOidcPermit };
