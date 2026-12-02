import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test.each([
  ['github-copilot/microsoft-decision-1-1', undefined, 'github-copilot/microsoft-decision-1-1'],
  [undefined, 'github-copilot/gpt-6-luna-decisions:low', 'github-copilot/gpt-6-luna-decisions:low'],
  [undefined, 'github-copilot/gpt-6-luna-decisions?effort=low', 'github-copilot/gpt-6-luna-decisions?effort=low'],
  ['openai/gpt-6-luna:low', 'openai/gpt-6-luna:low', undefined],
])('checks generative %s and agent %s choices against the AWF catalogue', (classifier, agent, rejected) => {
  const directory = mkdtempSync(join(tmpdir(), 'router-table-models-'));
  const file = join(directory, 'balanced.json');
  writeFileSync(file, JSON.stringify({
    classification_choices: classifier ? [classifier] : [],
    rankings: [{ choices: agent ? [agent] : [] }],
    decision_classifier_choices: ['github-copilot/microsoft-decision-1-1', 'openai/gpt-6-luna'],
  }));
  try {
    const result = spawnSync(process.execPath, [join(__dirname, 'check-router-table-models.cjs'), directory], { encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    if (rejected) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`decision-only model ${rejected} cannot be used`);
    } else {
      expect(result.status).toBe(0);
    }
  } finally {
    unlinkSync(file);
    rmdirSync(directory);
  }
});
