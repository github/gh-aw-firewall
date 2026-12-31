import * as fs from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createProtectedAuditLog } = require('./protected-audit');

describe('protected audit log', () => {
  it('clears the descriptor and swallows close failures', () => {
    const auditDir = fs.mkdtempSync(path.join(__dirname, '.protected-audit-test-'));
    const audit = createProtectedAuditLog(auditDir);
    const closeSpy = jest.spyOn(fs, 'closeSync').mockImplementation(() => {
      throw new Error('close details must not escape');
    });

    try {
      expect(() => audit.close()).not.toThrow();
      const descriptor = closeSpy.mock.calls[0][0];
      expect(() => audit.close()).not.toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);

      closeSpy.mockRestore();
      fs.closeSync(descriptor);
    } finally {
      if (closeSpy.mock) closeSpy.mockRestore();
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });
});
