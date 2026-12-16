import * as path from 'path';
import type { EnclaveTestcontainersConfig } from '../types/enclave-options';

export const TESTCONTAINERS_RUN_LABEL = 'awf.enclave.run';
export const TESTCONTAINERS_ENCLAVE_LABEL = 'awf.enclave';

const DOCKER_HUB_ALIASES = new Set([
  'docker.io',
  'index.docker.io',
  'registry-1.docker.io',
  'registry.hub.docker.com',
]);

/** Parse Docker memory string (e.g. "2g", "512m") to bytes. */
export function parseDockerSizeBytes(spec: string): number {
  const match = /^([1-9][0-9]{0,8})([bkmg])$/i.exec(spec.trim());
  if (!match) return 0;
  const value = Number.parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    b: 1,
    k: 1024,
    m: 1024 ** 2,
    g: 1024 ** 3,
  };
  return value * (multipliers[unit] ?? 1);
}

/** Parse Docker image reference into normalized registry and repository/tag. */
export function parseImageReference(rawRef: string): { registry: string; repo: string; full: string } {
  const trimmed = rawRef.trim();
  const withoutDigest = trimmed.split('@')[0];
  const firstSlash = withoutDigest.indexOf('/');
  let registry = 'docker.io';
  let remainder = trimmed;

  if (firstSlash !== -1) {
    const candidate = withoutDigest.slice(0, firstSlash);
    if (candidate.includes('.') || candidate.includes(':') || candidate === 'localhost') {
      registry = candidate.toLowerCase();
      remainder = trimmed.slice(firstSlash + 1);
    }
  }
  if (DOCKER_HUB_ALIASES.has(registry)) {
    registry = 'docker.io';
  }
  const repoOnly = remainder.split('@')[0].split(':')[0];
  const normalizedRepo = registry === 'docker.io' && !repoOnly.includes('/')
    ? `library/${repoOnly}`
    : repoOnly;
  return {
    registry,
    repo: normalizedRepo,
    full: `${registry}/${registry === 'docker.io' && !remainder.includes('/') ? `library/${remainder}` : remainder}`,
  };
}

function matchSimplePattern(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  const [prefix, ...parts] = pattern.split('*');
  const suffix = parts.pop();
  if (suffix === undefined) return pattern === value;
  if (!value.startsWith(prefix) || !value.endsWith(suffix) || /[\r\n\u2028\u2029]/.test(value)) {
    return false;
  }
  let offset = prefix.length;
  for (const part of parts) {
    const index = value.indexOf(part, offset);
    if (index === -1) return false;
    offset = index + part.length;
  }
  return offset <= value.length - suffix.length;
}

export function isRyukImage(imageRef: string): boolean {
  const { repo } = parseImageReference(imageRef);
  return repo === 'testcontainers/ryuk' || repo === 'moby/ryuk';
}

export function isImageAllowed(
  rawRef: string,
  config: EnclaveTestcontainersConfig,
  defaultAllowedRegistries: string[],
): { allowed: boolean; reason?: string } {
  if (!rawRef || typeof rawRef !== 'string') {
    return { allowed: false, reason: 'missing image reference' };
  }
  const parsed = parseImageReference(rawRef);

  if (config.allowedImages && config.allowedImages.length > 0) {
    const matched = config.allowedImages.some((pattern) => {
      const normalizedPattern = parseImageReference(pattern).full;
      return matchSimplePattern(pattern, rawRef)
        || matchSimplePattern(normalizedPattern, parsed.full);
    });
    if (!matched) {
      return {
        allowed: false,
        reason: `image "${rawRef}" is not in enclaves[].testcontainers.allowed_images`,
      };
    }
    return { allowed: true };
  }

  const registries = (config.allowedRegistries ?? defaultAllowedRegistries).map((r) => {
    const lower = r.toLowerCase().trim();
    return DOCKER_HUB_ALIASES.has(lower) ? 'docker.io' : lower;
  });

  if (registries.length === 0) {
    return {
      allowed: false,
      reason: `registry "${parsed.registry}" is not allowed (no registries in allowed_registries or network.allowed)`,
    };
  }
  const registryAllowed = registries.some((reg) =>
    reg === parsed.registry || (reg.startsWith('.') && parsed.registry.endsWith(reg)),
  );
  if (!registryAllowed) {
    return {
      allowed: false,
      reason: `registry "${parsed.registry}" for image "${rawRef}" is not in allowed_registries`,
    };
  }
  return { allowed: true };
}

export function isSensitiveWorkspacePath(resolvedPath: string, workspaceRoot: string): boolean {
  const rel = path.relative(workspaceRoot, resolvedPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return true;
  if (rel === '.git/config' || rel.startsWith('.git/hooks')) return true;
  return false;
}
