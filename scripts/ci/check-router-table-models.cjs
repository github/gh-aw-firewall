'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isDecisionOnlyModel } = require('../../containers/api-proxy/decision-model-endpoints');
const { getModelApiMapping } = require('../../containers/api-proxy/model-api-mapping');
const { splitModelParameters } = require('../../containers/api-proxy/model-parameters');

const directory = process.argv[2];
if (!directory) throw new Error('Expected the directory of routing tables to publish');
if (!getModelApiMapping()) throw new Error('Cannot validate routing tables without the AWF model catalogue');

const files = fs.readdirSync(directory).filter(name => name.endsWith('.json'));
if (!files.length) throw new Error(`${directory}: no routing tables`);
for (const name of files) {
  const file = path.join(directory, name);
  const table = JSON.parse(fs.readFileSync(file, 'utf8'));
  const pairs = new Set([...table.classification_choices, ...table.rankings.flatMap(group => group.choices)]);
  for (const pair of pairs) {
    const { baseModel } = splitModelParameters(pair);
    const [provider, model] = baseModel.split(':', 1)[0].split('/');
    if (isDecisionOnlyModel(model, provider === 'github-copilot' ? 'copilot' : provider)) {
      throw new Error(`${file}: decision-only model ${pair} cannot be used for agent or generative classifier rankings`);
    }
  }
}
