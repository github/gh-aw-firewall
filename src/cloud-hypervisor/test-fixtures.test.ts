import { makeCloudHypervisorPreviewConfig } from './test-fixtures.test-utils';

it('keeps negative-case overrides local to one Cloud Hypervisor preview config', () => {
  const missingRootfs = makeCloudHypervisorPreviewConfig({ rootfsPath: undefined, selfHosted: true });
  const defaults = makeCloudHypervisorPreviewConfig();

  expect(missingRootfs.rootfsPath).toBeUndefined();
  expect(missingRootfs.selfHosted).toBe(true);
  expect(defaults.rootfsPath).toBe('/opt/rootfs');
  expect(defaults.selfHosted).toBeUndefined();
});
