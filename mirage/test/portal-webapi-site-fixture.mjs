// Starts a local portal on an invented site: website.yml, the given site settings, files and initial state, and answers GET
// requests (GET unless a method and JSON body are given, with any extra request headers) with their status and parsed JSON
// body; call.rows(table) reads the stored rows and call.url is the portal's address.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

function parseJson(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

export async function startPortalSite(t, { settings = {}, files = {}, initial, observed = null, name = 'site' }) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), `pp-${name}-`));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'website.yml'), `adx_websiteid: site\nadx_name: ${name}\n`);
  const yaml = Object.entries(settings)
    .map(([key, value]) => `- adx_name: ${key}\n  adx_value: '${value}'`)
    .join('\n');
  await fs.writeFile(path.join(directory, 'sitesetting.yml'), yaml);
  for (const [file, content] of Object.entries(files)) await fs.writeFile(path.join(directory, file), content);
  const app = await createSimulator({ sourceDir: directory, initial, watch: false, observed });
  ownedFixture(t).add(() => app.close());
  const call = async (route, { method = 'GET', body, headers: extra = {} } = {}) => {
    const headers = {
      Accept: 'application/json',
      ...extra,
      ...(method === 'GET' ? {} : { __RequestVerificationToken: app.csrf }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    };
    const response = await fetch(app.url + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: parseJson(await response.text()) };
  };
  call.rows = (table) => app.store.snapshot().tables[table];
  call.url = app.url;
  return call;
}

/** The mapping of an invented table with lookups, given as `{ column: table }`. */
export const lookupTable = (name, lookups = {}, idColumn = `${name}id`) => ({
  entitySet: `${name}s`,
  idColumn,
  nameColumn: 'x_name',
  fields: {
    x_name: { dataverseType: 'nvarchar' },
    ...Object.fromEntries(
      Object.entries(lookups).map(([column, target]) => [column, { dataverseType: 'lookup', targets: [target] }]),
    ),
  },
  relationships: Object.fromEntries(
    Object.entries(lookups).map(([column, target]) => [
      column,
      { entity: target, from: column, to: `${target}id`, many: false },
    ]),
  ),
});
