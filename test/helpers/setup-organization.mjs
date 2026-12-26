import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../mirage/testing/owned-fixture.mjs';

/** A catalogue with two websites that share an organization, which declares a service and a secret reference. */
export async function organizationWorkspace(t) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-organization-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  const config = path.join(directory, 'paqvilo.config.yml');
  await fs.writeFile(
    config,
    `organizations:
  workshop:
    portals: [writers, readers]
    localServices:
      invented-api: { kind: http, baseUrl: http://127.0.0.1:7071 }
    secrets:
      invented-vault/api-key: { source: environment, variable: INVENTED_API_KEY }
sites:
  writers:
    source: ./exports/writers
    sourceProfiles:
      next:
        portal: { repo: ../portal-next }
    sourceProfile: default
    analysis:
      limits: { files: 100000 }
  readers:
    source: ./exports/readers
`,
  );
  return { directory, config };
}
