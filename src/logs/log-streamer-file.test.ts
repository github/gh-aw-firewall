import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LogFormatter } from './log-formatter';
import { streamLogs } from './log-streamer';

describe('streaming a preserved log file', () => {
  it('outputs raw nonempty lines in order without changing their whitespace', async () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-log-stream-'));
    const stdoutWrite = jest.spyOn(process.stdout, 'write').mockImplementation();

    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- isolated test fixture
      fs.writeFileSync(path.join(logDir, 'access.log'), '  first line  \n\n\tsecond line  ');

      await streamLogs({
        follow: false,
        source: { type: 'preserved', path: logDir },
        formatter: new LogFormatter({ format: 'raw' }),
        parse: false,
      });

      expect(stdoutWrite.mock.calls.map(([line]) => line)).toEqual([
        '  first line  \n',
        '\tsecond line  \n',
      ]);
    } finally {
      stdoutWrite.mockRestore();
      fs.rmSync(logDir, { recursive: true, force: true });
    }
  });
});
