/**
 * Dependencies injected into {@link registerSignalHandlers}.
 */
interface SignalHandlerDependencies {
  /** Returns whether containers have been started; read at signal time. */
  getContainersStarted: () => boolean;
  /** Whether to preserve containers on exit (--keep-containers flag). */
  keepContainers: boolean;
  /** Runs synchronously when a termination signal arrives, before teardown begins. */
  onSignal?: (signal: 'SIGINT' | 'SIGTERM', exitCode: number) => void;
  /** Fast-kills the agent container before the slower compose-down cleanup. */
  fastKillAgentContainer: () => Promise<void>;
  /** Runs the full cleanup sequence (stop containers, remove host iptables rules, etc.). */
  performCleanup: (signal?: string) => Promise<void>;
  /** Removes private state created for model routing. */
  cleanupRouting: () => void;
}

/**
 * Registers SIGINT and SIGTERM handlers for graceful shutdown.
 *
 * The agent container is fast-killed immediately so it cannot outlive the
 * `awf` process. GitHub Actions sends SIGTERM then SIGKILL ~10 s later;
 * the full `docker compose down` in `performCleanup` is too slow to finish
 * in that window and would leave the container running as an orphan.
 */
export function registerSignalHandlers({
  getContainersStarted,
  keepContainers,
  onSignal,
  fastKillAgentContainer,
  performCleanup,
  cleanupRouting,
}: SignalHandlerDependencies): void {
  const handleSignal = (signal: 'SIGINT' | 'SIGTERM', exitCode: number): void => {
    try {
      onSignal?.(signal, exitCode);
    } catch {
      // Signal pre-hook failure must not prevent teardown or change exit status.
    }
    (async () => {
      try {
        if (getContainersStarted() && !keepContainers) {
          await fastKillAgentContainer();
        }
        await performCleanup(signal);
      } finally {
        try {
          cleanupRouting();
        } catch {
          // Cleanup failure must not change the signal exit status.
        }
        console.error(`Process exiting with code: ${exitCode}`);
        process.exit(exitCode);
      }
    })().catch(() => undefined);
  };

  process.on('SIGINT', () => handleSignal('SIGINT', 130));
  process.on('SIGTERM', () => handleSignal('SIGTERM', 143));
}
