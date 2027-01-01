// An invented portal beside a generated Solution (generated-solution.mjs), started on one journaled state file.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { withTestSigningKey } from './simulator-signing-key.mjs';
import { DataStore } from '../../lib/data.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';
import { writeGeneratedSolution } from './generated-solution.mjs';

export const persistence = { journalThresholdBytes: 0 };
const dataverse = { enabled: true, tls: false, tds: { enabled: false } };

/** `solution` are the sizes writeGeneratedSolution takes. Every runtime is closed with the test. */
export async function generatedProject(t, solution) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'state-restart-')),
    portal = path.join(root, 'portal'),
    solutionRoot = path.join(root, 'solution'),
    stateFile = path.join(root, 'state.json');
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(portal);
  await fs.writeFile(
    path.join(portal, 'website.yml'),
    'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  );
  await writeGeneratedSolution(solutionRoot, solution);
  const solutionRoots = [solutionRoot];
  const shared = { solutionRoots, projectRoot: root, stateFile, persistence, dataverse };
  const own = (runtime) => {
    ownedFixture(t).add(() => runtime.close());
    return runtime;
  };
  return {
    solutionRoot,
    solutionRoots,
    portal,
    stateFile,
    startPortal: async () =>
      own(await createSimulator(withTestSigningKey({ ...shared, sourceDir: portal, port: 0, watch: false }))),
    startStandalone: async () =>
      own(
        await createSimulator(
          withTestSigningKey({ ...shared, runtime: { kind: 'dataverse-api' }, port: 0, watch: false }),
        ),
      ),
  };
}

const original = {
  insertRow: DataStore.prototype.insertRow,
  removeRow: DataStore.prototype.removeRow,
  writeRow: DataStore.prototype.writeRow,
  mutateRow: DataStore.prototype.mutateRow,
};

/** Counts the workflow rows every store writes until the returned function answers them. */
export function countWorkflowWrites(t) {
  let count = 0;
  for (const method of ['insertRow', 'removeRow', 'writeRow', 'mutateRow'])
    t.mock.method(DataStore.prototype, method, function (table, ...rest) {
      if (table === 'workflow') count++;
      return original[method].call(this, table, ...rest);
    });
  return () => {
    const seen = count;
    count = 0;
    return seen;
  };
}
export const settled = async (runtime) => {
  await runtime.settle?.();
  await runtime.close();
};
