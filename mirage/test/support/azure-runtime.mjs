// A real standalone runtime with invented sources and a state file, for tests that restart it.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../api.mjs';
import { withTestSigningKey } from './simulator-signing-key.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';

/** → start(more options): each call starts the runtime over the same directory; the caller closes the earlier one first. */
export async function startAzureRuntime(t, options) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'azure-runtime-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  const solution = path.join(root, 'solution');
  await fs.mkdir(path.join(solution, 'Other'), { recursive: true });
  await fs.writeFile(
    path.join(solution, 'Other', 'Solution.xml'),
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  );
  const start = async (more = {}) => {
    const sim = await createSimulator(
      withTestSigningKey({
        runtime: { kind: 'dataverse-api' },
        solutionRoots: [solution],
        projectRoot: root,
        stateFile: path.join(root, 'state.json'),
        port: 0,
        watch: false,
        dataverse: { enabled: true, tls: false, tds: { enabled: false } },
        ...options,
        ...more,
      }),
    );
    ownedFixture(t).add(() => sim.close());
    return sim;
  };
  start.root = root;
  return start;
}
