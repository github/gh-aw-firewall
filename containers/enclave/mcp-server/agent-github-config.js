'use strict';

const { ENCLAVE_SENSITIVITIES } = require('../../bounded-execution/sensitivity-policy');

const GITHUB_AGENT_ID_FILE = '/run/awf-enclave-mcp/github-agent-id';
/** Broker-side mount of AWF's private dynamic-admission channel. */
const DELEGATION_CHANNEL_DIR = '/run/awf-enclave-delegation';
const DYNAMIC_SENSITIVITIES = new Set(ENCLAVE_SENSITIVITIES);
const GITHUB_MCP_ENDPOINT = /^http:\/\/[0-9.]+:[0-9]+\/mcp\/github$/;

function validateDynamicAdmission({ dynamicEnabled, githubEnabled }) {
  if (!dynamicEnabled) return { dynamicEnabled };
  if (githubEnabled) {
    throw new Error('An enclave entry declares a static GitHub profile and a dynamic policy');
  }
  const dynamicChannelDir = process.env.AWF_ENCLAVE_AGENT_DYNAMIC_CHANNEL_DIR;
  if (dynamicChannelDir !== DELEGATION_CHANNEL_DIR) {
    throw new Error('AWF_ENCLAVE_AGENT_DYNAMIC_CHANNEL_DIR is not the fixed private path');
  }
  const dynamicSensitivity = process.env.AWF_ENCLAVE_AGENT_DYNAMIC_SENSITIVITY;
  if (!DYNAMIC_SENSITIVITIES.has(dynamicSensitivity)) {
    throw new Error('AWF_ENCLAVE_AGENT_DYNAMIC_SENSITIVITY is not a supported sensitivity');
  }
  const dynamicGithubMcpUrl = process.env.AWF_ENCLAVE_AGENT_DYNAMIC_GITHUB_MCP_URL;
  if (!GITHUB_MCP_ENDPOINT.test(dynamicGithubMcpUrl || '')) {
    throw new Error('AWF_ENCLAVE_AGENT_DYNAMIC_GITHUB_MCP_URL must be a fixed IPv4 MCP endpoint');
  }
  return { dynamicEnabled, dynamicChannelDir, dynamicSensitivity, dynamicGithubMcpUrl };
}

function validateAgentGithubProfile({ githubEnabled, dynamicEnabled }, files) {
  if (!githubEnabled && !dynamicEnabled) return { githubEnabled };
  const githubProfile = process.env.AWF_ENCLAVE_AGENT_GITHUB_PROFILE;
  const githubMcpUrl = process.env.AWF_ENCLAVE_AGENT_GITHUB_MCP_URL;
  const githubAgentIdPath = process.env.AWF_ENCLAVE_AGENT_GITHUB_AGENT_ID_PATH;
  if (githubEnabled) {
    if (githubProfile !== 'issues-read-v1') {
      throw new Error('AWF_ENCLAVE_AGENT_GITHUB_PROFILE must be issues-read-v1');
    }
    if (!GITHUB_MCP_ENDPOINT.test(githubMcpUrl || '')) {
      throw new Error('AWF_ENCLAVE_AGENT_GITHUB_MCP_URL must be a fixed IPv4 MCP endpoint');
    }
    if (githubAgentIdPath !== GITHUB_AGENT_ID_FILE) {
      throw new Error('AWF_ENCLAVE_AGENT_GITHUB_AGENT_ID_PATH is not the fixed private path');
    }
  }

  // Both admission modes need the real gateway name for the network-isolation proof.
  const githubGatewayContainer = process.env.AWF_ENCLAVE_AGENT_GITHUB_GATEWAY_CONTAINER;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{7,127}$/.test(githubGatewayContainer || '')) {
    throw new Error('AWF_ENCLAVE_AGENT_GITHUB_GATEWAY_CONTAINER is invalid');
  }
  if (!githubEnabled) return { githubEnabled, githubGatewayContainer };

  const githubAgentId = files.readFileSync(GITHUB_AGENT_ID_FILE, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(githubAgentId)) {
    throw new Error('Enclave GitHub MCP agent identity is invalid');
  }
  return { githubEnabled, githubProfile, githubMcpUrl, githubAgentId, githubGatewayContainer };
}

module.exports = {
  DELEGATION_CHANNEL_DIR,
  DYNAMIC_SENSITIVITIES,
  GITHUB_AGENT_ID_FILE,
  validateAgentGithubProfile,
  validateDynamicAdmission,
};
