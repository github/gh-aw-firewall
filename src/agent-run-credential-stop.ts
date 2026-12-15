import execa from 'execa';
import { AGENT_CONTAINER_NAME } from './constants';
import { CredentialRedactingStream } from './credential-redactor';
import { getLocalDockerEnv } from './docker-host';
import { logger } from './logger';

export function createCredentialStop(): {
  redactOutput: (source: NodeJS.ReadableStream | null) => NodeJS.ReadableStream | null;
  waitForStop: () => Promise<unknown>;
} {
  const maskOnlyJwt = process.env.AWF_JWT_MASK_ONLY === '1';
  let credentialStopPromise: Promise<unknown> | undefined;
  const stopOnCredentialDisclosure = (): void => {
    if (credentialStopPromise) return;
    logger.error('Suspected credential disclosure detected in agent output; stopping the agent container');
    credentialStopPromise = execa(
      'docker',
      ['stop', '-t', '10', AGENT_CONTAINER_NAME],
      { reject: false, env: getLocalDockerEnv() },
    );
  };
  return {
    redactOutput: source =>
      source && typeof (source as { pipe?: unknown }).pipe === 'function'
        ? source.pipe(new CredentialRedactingStream(stopOnCredentialDisclosure, maskOnlyJwt))
        : null,
    waitForStop: async () => credentialStopPromise,
  };
}
