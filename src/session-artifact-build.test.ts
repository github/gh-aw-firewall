import { execFileSync } from 'child_process';
import * as path from 'path';

it('resolves the built legacy entry point to the refactored exports', () => {
  const entry = path.resolve(__dirname, '../dist/session-artifact');
  const index = path.resolve(__dirname, '../dist/session-artifact/index');
  const result = execFileSync(process.execPath, ['-e', `
    const entry = require(${JSON.stringify(entry)});
    const index = require(${JSON.stringify(index)});
    console.log(JSON.stringify({
      keys: Object.keys(entry).sort(),
      sameExports: Object.keys(index).every(key => entry[key] === index[key]),
    }));
  `], { encoding: 'utf8' });

  expect(JSON.parse(result)).toEqual({
    keys: [
      'SESSION_ARTIFACT_NAME',
      'beginSessionArtifact',
      'clearSessionArtifactDiscovery',
      'hasSessionArtifactCollection',
      'publishSessionArtifactPath',
      'releaseSessionArtifact',
      'writeSessionArtifact',
    ],
    sameExports: true,
  });
});
