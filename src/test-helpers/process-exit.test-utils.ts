type ExitImplementation = (code?: string | number | null) => void;

function throwOnExit(): never {
  throw new Error('process.exit called');
}

export function spyOnProcessExit(implementation: ExitImplementation = throwOnExit) {
  // Some tests intentionally continue after exit to inspect the resulting state.
  return jest.spyOn(process, 'exit').mockImplementation(code => implementation(code) as never);
}

export function useProcessExitSpy(implementation: ExitImplementation = throwOnExit) {
  let spy: ReturnType<typeof spyOnProcessExit>;

  beforeEach(() => {
    spy = spyOnProcessExit(implementation);
  });

  afterEach(() => {
    spy.mockRestore();
  });

  return () => spy;
}
