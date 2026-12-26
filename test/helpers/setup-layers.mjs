import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../mirage/testing/owned-fixture.mjs';

/** What only the personal file knows: none of it may reach a shared file. */
export const PRIVATE = ['private-state', 'private-checkout', 'mine', 'private-solutions'];

const SHARED = `# team settings
organizations:
  workshop:
    portals: [writers, readers]
    localServices:
      invented-api: { kind: http, baseUrl: http://127.0.0.1:7071 } # team service
sites:
  writers:
    source: ./exports/writers
    sourceProfiles:
      team: { portal: { branch: main } }
  readers:
    source: ./exports/readers
  console:
    mirage:
      runtime: { kind: dataverse-api }
      solutionRoots: [./solutions/core]
`;
const PERSONAL = `organizations:
  workshop:
    stateFile: ./private-state/workshop.json
sites:
  writers:
    sourceProfile: mine
    sourceProfiles:
      mine: { portal: { repo: ../private-checkout } }
  console:
    mirage:
      solutionRoots: [./solutions/core, ./private-solutions]
`;

/** A catalogue with a shared file and a personal file that overrides an organization, a profile and a folder list. */
export async function layeredWorkspace(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-layers-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  const config = path.join(directory, 'paqvilo.config.yml');
  const local = path.join(directory, 'paqvilo.config.local.yml');
  await fs.writeFile(config, SHARED);
  await fs.writeFile(local, PERSONAL);
  return { directory, config, local };
}
