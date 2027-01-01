// Mirage as a Dataverse organization over Solution folders of a test directory, with one System Administrator signed in.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';
import { clientCredentialsCall } from './web-api.mjs';
import { withTestSigningKey } from './simulator-signing-key.mjs';

/** Writes `files` (relative path -> text) into `root`. */
export async function writeFiles(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
}

/** A directory of the test with `folders` (name -> files). */
export async function sourceDirectory(t, folders) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-source-organization-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  for (const [folder, files] of Object.entries(folders)) await writeFiles(path.join(root, folder), files);
  return root;
}

/**
 * Starts Mirage on `solutionRoots` with its state under `root`. `admin` answers { status, body } of the local
 * administration, `call` the parsed body of a Web API request that must have the status `expected`.
 */
export async function sourceOrganization(t, root, { solutionRoots, ...options }) {
  const sim = await createSimulator(
    withTestSigningKey({
      runtime: { kind: 'dataverse-api' },
      solutionRoots,
      stateFile: path.join(root, 'state', 'state.json'),
      projectRoot: root,
      watch: false,
      dataverse: { enabled: true, tls: false, tds: { enabled: false } },
      ...options,
    }),
  );
  ownedFixture(t).add(() => sim.close());
  const parsed = (text) => (text ? JSON.parse(text) : null);
  const admin = async (method, route, body) => {
    const headers = { 'content-type': 'application/json', 'x-sim-csrf': sim.csrf };
    const response = await fetch(`${sim.url}/_sim/api${route}`, { method, headers, body: JSON.stringify(body) });
    return { status: response.status, body: parsed(await response.text()) };
  };
  const roles = ['System Administrator'];
  const { body: app } = await admin('POST', '/dataverse/applications', { displayName: 'Invented client', roles });
  const send = await clientCredentialsCall(sim.dataverse, app.appId, app.secret);
  const call = async (method, route, body, expected = 200) => {
    const response = await send(method, route, body);
    const text = await response.text();
    assert.equal(response.status, expected, `${method} ${route}: ${text}`);
    return parsed(text);
  };
  return { sim, admin, call };
}
