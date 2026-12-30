import * as fs from 'fs';
import * as path from 'path';
import type { WrapperConfig, DockerComposeConfig, SquidConfig } from './types';
import { logger } from './logger';
import { generatePolicyManifest } from './squid-config';
import { redactDockerComposeSecrets } from './compose-generator';
import { renderDockerCompose } from './compose-renderer';
import { collectResolvedRuntimeImages } from './image-resolver';
import { deriveSensitiveEndpointForms, redactSensitiveValues } from './redact-secrets';
import { writeFileNoFollow } from './fs-utils';
import {
  createSensitivePathAudit,
  dockerSensitivePathTargets,
  resolveSensitivePaths,
} from './sensitive-paths';
import { writeSensitivePathAudit } from './sensitive-path-audit';
import { copilotBrokerSensitiveValues } from './copilot-token-broker';

/**
 * Phase 7 — Writes audit artifacts to the audit directory.
 *
 * Artifacts are world-readable snapshots that contain no secrets:
 * - `squid.conf`                  — domain ACLs and proxy config
 * - `docker-compose.redacted.yml` — compose file with secrets stripped
 * - `policy-manifest.json`        — structured firewall policy description
 *
 * World-readable so the gh-aw post-run audit step (running as the non-root
 * runner user) can stat/read them even if AWF cleanup is interrupted.
 */
export function writeAuditArtifacts(
  config: WrapperConfig,
  policy: SquidConfig,
  dockerCompose: DockerComposeConfig,
  squidConfig: string
): void {
  const auditDir = config.auditDir || path.join(config.workDir, 'audit');
  fs.mkdirSync(auditDir, { recursive: true, mode: 0o755 });
  const auditDirLstat = fs.lstatSync(auditDir);
  if (auditDirLstat.isSymbolicLink()) {
    throw new Error(`Refusing to use symlink as directory: ${auditDir}`);
  }
  const auditDirStat = fs.statSync(auditDir);
  if (!auditDirStat.isDirectory()) {
    throw new Error(`Expected directory but found non-directory path: ${auditDir}`);
  }
  fs.chmodSync(auditDir, 0o755);

  // Secret-derived endpoints (e.g. an OpenAI base URL supplied through
  // `apiProxy.targets.openai.baseUrlEnv`) must never appear in audit artifacts,
  // so redact their URL/host/host:port forms from the snapshots below.
  const sensitiveEndpointForms = [
    ...deriveSensitiveEndpointForms(config.sensitiveAllowedDomains),
    ...copilotBrokerSensitiveValues(config),
  ];

  // Save squid.conf for audit (domain ACLs and proxy config, sensitive hosts redacted)
  writeAuditArtifact(
    auditDir,
    'squid.conf',
    redactSensitiveValues(squidConfig, sensitiveEndpointForms)
  );

  // Save a default-redacted snapshot, leaving runtime config intact.
  const redactedCompose = redactDockerComposeSecrets(dockerCompose);
  writeAuditArtifact(
    auditDir,
    'docker-compose.redacted.yml',
    renderDockerCompose(redactedCompose)
  );

  // Effective infrastructure images, recorded centrally by the image resolver
  // so consumers that never appear in Compose (e.g. DinD staging) are included.
  writeAuditArtifact(
    auditDir,
    'image-manifest.json',
    JSON.stringify(collectResolvedRuntimeImages(config), null, 2),
  );

  // Generate and save policy manifest (structured description of all firewall rules)
  const policyManifest = generatePolicyManifest(policy);
  writeAuditArtifact(
    auditDir,
    'policy-manifest.json',
    redactSensitiveValues(JSON.stringify(policyManifest, null, 2), sensitiveEndpointForms)
  );

  if (config.nvx) {
    const deferredPaths = resolveSensitivePaths('nvx').map(({ id, path: sensitivePath, reason }) => ({
      id,
      path: sensitivePath,
      reason,
    }));
    writeSensitivePathAudit(auditDir, {
      ...createSensitivePathAudit('nvx', []),
      enforcement: 'deferred',
      deferredPaths,
    });
  } else if (!config.cloudHypervisor) {
    const maskedPaths = resolveSensitivePaths('docker', { workDir: config.workDir }).map((entry) => ({
      id: entry.id,
      path: entry.path,
      reason: entry.reason,
      targets: dockerSensitivePathTargets(entry.path),
    }));
    writeSensitivePathAudit(auditDir, createSensitivePathAudit('docker', maskedPaths));
  }

  logger.debug(`Audit artifacts written to: ${auditDir}`);
}

function writeAuditArtifact(auditDir: string, filename: string, contents: string): void {
  const artifactPath = path.join(auditDir, filename);
  writeFileNoFollow(artifactPath, contents, 0o644);
}
