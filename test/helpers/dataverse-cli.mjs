// The installed `paqvilo dataverse` command against an invented Dataverse on loopback. A connection names an HTTPS
// organisation, so the command process sends that origin's requests to the fixture; any other address is refused.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTemporaryDirectory, ownedFixture } from '../../mirage/testing/owned-fixture.mjs';
import { HIDES_CHILD_WINDOW } from './child-console.mjs';

const cli = fileURLToPath(new URL('../../bin/paqvilo.mjs', import.meta.url));
const ORGANISATION = 'https://contoso.example';

/** Loaded into the command process before the command: `origin` is the fixture's. */
const preload = (origin) => `
const send = globalThis.fetch;
globalThis.fetch = async (address, options) => {
  const url = new URL(address);
  if (url.origin === 'https://login.microsoftonline.com')
    return Response.json({ access_token: 'invented-token', expires_in: 3600 });
  if (url.origin !== ${JSON.stringify(ORGANISATION)}) throw new Error('An unexpected address was requested.');
  return send(${JSON.stringify(origin)} + url.pathname + url.search, options);
};
`;

/** `{ file(name), write(name, document), run(command, ...args) }`: every command gets the connection and --json. */
export async function dataverseCli(t, { origin, organisationId }) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-dataverse-cli-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const file = (name) => path.join(directory, name);
  const write = async (name, document) => {
    await fs.writeFile(file(name), typeof document === 'string' ? document : JSON.stringify(document));
    return file(name);
  };
  const hook = await write('loopback.mjs', preload(origin));
  const connection = await write('connection.json', {
    schemaVersion: 1,
    environmentUrl: ORGANISATION,
    organisationId,
    tenantId: '11111111-1111-4111-8111-111111111111',
    clientId: '44444444-4444-4444-8444-444444444444',
    credentialSource: 'environment',
    secretEnvironmentVariable: 'INVENTED_DATAVERSE_SECRET',
  });
  const env = { ...process.env, INVENTED_DATAVERSE_SECRET: 'invented-secret' };
  const run = (command, ...args) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [
          '--import',
          pathToFileURL(hook).href,
          cli,
          'dataverse',
          command,
          '--connection',
          connection,
          ...args,
          '--json',
        ],
        { cwd: directory, env, encoding: 'utf8', windowsHide: HIDES_CHILD_WINDOW },
        (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }),
      );
    });
  return { file, write, run };
}

/** The document a command printed, after the checks every result shares: `ok` is true exactly when the exit status is 0. */
export function dataverseResult(assert, result) {
  const document = JSON.parse(result.stdout);
  assert.equal(result.stderr, '');
  assert.equal(document.schemaVersion, 1);
  assert.equal(document.ok, result.status === 0, result.stdout);
  assert.equal(document.error, undefined, result.stdout);
  return document;
}
