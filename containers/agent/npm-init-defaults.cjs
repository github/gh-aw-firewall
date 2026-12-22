const { writeFile } = require('node:fs/promises');
const { basename, join } = require('node:path');
const validateName = require('validate-npm-package-name');

module.exports = async function initDefaults(directory, _template, config) {
  if (!config.get('yes') && !config.get('force')) {
    throw new Error('Interactive npm init is disabled in this AWF image. Use npm init -y or create package.json directly.');
  }
  if (!config.isDefault('init-module')) {
    throw new Error('Custom npm init templates are disabled in this AWF image.');
  }

  const basenameCandidate = basename(directory).toLowerCase().replace(/ /g, '-');
  const scope = config.get('scope');
  const candidate = scope ? `${scope}/${basenameCandidate}` : basenameCandidate;
  const manifest = {
    name: validateName(candidate).validForNewPackages ? candidate : 'package',
    version: config.get('init-version'),
    license: config.get('init-license'),
    type: config.get('init-type'),
    ...(config.get('init-private') ? { private: true } : {}),
  };
  try {
    await writeFile(join(directory, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('package.json already exists; edit it directly or use npm pkg set.');
  }
  return manifest;
};
