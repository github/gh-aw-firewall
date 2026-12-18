import { useProcessExitSpy } from './process-exit.test-utils';

const originalExit = process.exit;

describe('useProcessExitSpy', () => {
  afterEach(() => {
    expect(process.exit).toBe(originalExit);
  });

  describe('default behavior', () => {
    const getExit = useProcessExitSpy();

    it.each([1, 2])('records only the current test’s exit code %i', code => {
      expect(process.exit).toBe(getExit());
      expect(() => process.exit(code)).toThrow('process.exit called');
      expect(getExit().mock.calls).toEqual([[code]]);
    });
  });

  describe('custom behavior', () => {
    const getExit = useProcessExitSpy(() => undefined);

    it('can record an exit without throwing', () => {
      expect(process.exit).toBe(getExit());
      process.exit(0);
      expect(getExit()).toHaveBeenCalledWith(0);
    });
  });
});
