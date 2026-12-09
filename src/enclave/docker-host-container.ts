import type { DockerHostContext } from './docker-host-context';
import { createDockerHostContainerCleanup } from './docker-host-container-cleanup';
import { createDockerHostContainerLifecycle } from './docker-host-container-lifecycle';

export type DockerHostContainerOperations = ReturnType<typeof createDockerHostContainerOperations>;

export function createDockerHostContainerOperations(context: DockerHostContext) {
  const lifecycle = createDockerHostContainerLifecycle(context);
  return { ...lifecycle, cleanup: createDockerHostContainerCleanup(context, lifecycle) };
}
