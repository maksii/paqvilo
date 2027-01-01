import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../api.mjs';
import { ownedFixture, makeTemporaryDirectory, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';
import { withTestSigningKey } from './simulator-signing-key.mjs';

const APP = '22222222-2222-4222-8222-222222222229';
const SECRET = 'PAQVILO_SOLUTION_PROJECT_SECRET';

export const SOLUTION_FILES = {
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>Contoso</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'solution/environmentvariabledefinitions/x_url/environmentvariabledefinition.xml':
    '<environmentvariabledefinition schemaname="x_url"><isrequired>0</isrequired><type>100000000</type></environmentvariabledefinition>',
};

/** A project folder with these files: a site in portal/ and a Solution in solution/. `start` runs it on either host. */
export async function solutionProject(t, files) {
  const owner = ownedFixture(t);
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'solution-project-'));
  owner.remove(() => removeFixtureDirectory(root));
  process.env[SECRET] = 'local-test-secret';
  const write = async (entries) => {
    for (const [name, text] of Object.entries(entries)) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), text);
    }
  };
  await write(files);
  const stateFile = path.join(root, 'state', 'state.json');
  const start = async ({ standalone = false, ...options } = {}) => {
    const sim = await createSimulator(
      withTestSigningKey({
        ...(standalone ? { runtime: { kind: 'dataverse-api' } } : { sourceDir: path.join(root, 'portal') }),
        solutionRoots: [path.join(root, 'solution')],
        projectRoot: root,
        stateFile,
        port: 0,
        watch: false,
        dataverse: {
          enabled: true,
          port: 0,
          applications: [
            { appId: APP, displayName: 'A', secretEnvironmentVariable: SECRET, roles: ['System Administrator'] },
          ],
        },
        ...options,
      }),
    );
    owner.add(() => sim.close());
    return sim;
  };
  return { root, stateFile, write, start };
}

export async function admin(sim, method, route, body) {
  const response = await fetch(`${sim.url}/_sim/api${route}`, {
    method,
    headers: { 'x-sim-csrf': sim.csrf, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}

/** A call to the organization's Web API as the application: { status, json }. */
export async function organization(sim, method, route, body, headers = {}) {
  const { origin, authority } = sim.dataverse;
  const token = await fetch(`${authority}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP,
      client_secret: process.env[SECRET],
      scope: `${origin}/.default`,
    }),
  }).then((response) => response.json());
  const response = await fetch(`${origin}/api/data/v9.2/${route}`, {
    method,
    headers: { authorization: `Bearer ${token.access_token}`, 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}
