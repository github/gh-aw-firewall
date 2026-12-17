import { getRealUserHome } from '../../host-identity';
import { buildCredentialHidingOverlays } from './credential-hiding';
import { buildExposedHomeSecretOverlays } from './exposed-home-secrets';
import { parseMount, type LocalSourceResolver } from './mount-topology';
import type { AgentVolumesParams } from './volume-builder';

export function applyCredentialMasking(
  { config, effectiveHome, sessionStatePath }: AgentVolumesParams,
  volumes: string[],
  localSourceResolver: LocalSourceResolver,
): { maskedVolumes: string[]; runnerHome: string } {
  const credentialOverlays = buildCredentialHidingOverlays(
    effectiveHome, volumes, localSourceResolver, process.env, config.envFile,
  );
  const runnerHome = getRealUserHome();
  credentialOverlays.push(...buildExposedHomeSecretOverlays(
    [effectiveHome, runnerHome], volumes, localSourceResolver, sessionStatePath,
    config.homeDir !== undefined && runnerHome !== effectiveHome ? runnerHome : undefined,
  ));
  const credentialTargets = new Set(credentialOverlays.map((spec) => parseMount(spec)?.target));
  const maskedVolumes = volumes.filter((spec) => !credentialTargets.has(parseMount(spec)?.target));
  maskedVolumes.push(...new Set(credentialOverlays));
  return { maskedVolumes, runnerHome };
}
