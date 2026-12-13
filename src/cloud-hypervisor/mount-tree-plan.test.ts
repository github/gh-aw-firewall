import type { StagedHostMountTreeOptions, VirtiofsdExportMountPlan } from './mount-tree';
import { resolveMountPlan } from './mount-tree-plan';
import { plan, ROOT, workspace } from './mount-tree.test-utils';

describe('resolveMountPlan', () => {
  const options = (mountPlan: VirtiofsdExportMountPlan): StagedHostMountTreeOptions => ({
    directoryExport: workspace,
    rootPath: ROOT,
    plan: mountPlan,
    get tools(): never {
      throw new Error('Planning must not access mount tools');
    },
    get dependencies(): never {
      throw new Error('Planning must not access staging dependencies');
    },
  });

  it('maps destinations into the staged tree and sorts each group shallow-first', () => {
    const source = `${workspace.source}/input.json`;
    const output = `${workspace.source}/output`;
    const mountPlan = plan([
      { source, destination: `${workspace.source}/data/item.json`, kind: 'file' },
      { source: output, destination: output, kind: 'directory' },
    ], workspace.tag, [
      { destination: `${workspace.source}/data/private` },
      { destination: `${workspace.source}/hidden` },
    ]);

    expect(resolveMountPlan(options(mountPlan))).toEqual({
      overlays: [
        { source: output, stagedDestination: `${ROOT}/output`, kind: 'directory' },
        { source, stagedDestination: `${ROOT}/data/item.json`, kind: 'file' },
      ],
      masks: [
        { stagedDestination: `${ROOT}/hidden` },
        { stagedDestination: `${ROOT}/data/private` },
      ],
    });
  });

  it.each(['data', 'data/output', 'data/output/child'])(
    'rejects a mask at %s overlapping a writable destination',
    (relativePath) => {
      const destination = `${workspace.source}/data/output`;
      const mountPlan = plan(
        [{ source: destination, destination, kind: 'directory' }],
        workspace.tag,
        [{ destination: `${workspace.source}/${relativePath}` }],
      );
      expect(() => resolveMountPlan(options(mountPlan))).toThrow(
        /overlaps a writable overlay/,
      );
    },
  );

  it.each(['private', 'private/data', 'private/data/child'])(
    'rejects a mask at %s overlapping a remapped writable source',
    (relativePath) => {
      const source = `${workspace.source}/private/data`;
      const mountPlan = plan(
        [{ source, destination: `${workspace.source}/output`, kind: 'directory' }],
        workspace.tag,
        [{ destination: `${workspace.source}/${relativePath}` }],
      );
      expect(() => resolveMountPlan(options(mountPlan))).toThrow(
        /overlaps a writable overlay/,
      );
    },
  );

  it('allows masks and remapped sources with sibling path prefixes', () => {
    const source = `${workspace.source}/private-data`;
    const mountPlan = plan(
      [{ source, destination: `${workspace.source}/output`, kind: 'directory' }],
      workspace.tag,
      [{ destination: `${workspace.source}/private` }],
    );
    expect(resolveMountPlan(options(mountPlan))).toEqual({
      overlays: [{ source, stagedDestination: `${ROOT}/output`, kind: 'directory' }],
      masks: [{ stagedDestination: `${ROOT}/private` }],
    });
  });
});
