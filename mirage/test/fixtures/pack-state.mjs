// An invented portal, a pack whose version each start chooses, and one state file shared by the starts of a test.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../api.mjs';
import { withTestSigningKey } from '../support/simulator-signing-key.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';
import { readStateFile } from '../../lib/state-storage.mjs';

export const contactId = (n) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
export const mappings = {
  contact: { entitySet: 'contacts', idColumn: 'contactid', nameColumn: 'fullname' },
  account: { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' },
};
export const rule = (id, value) => ({ id, entity: 'contact', operations: ['create'], set: { jobtitle: value } });

/** A pack with the rules, datasets and other exports of one version. */
export const contoso = ({ rules, datasets, ...exports } = {}) => ({
  id: 'contoso',
  name: 'Contoso',
  description: 'Invented pack',
  matches: () => true,
  presets: () => ({
    base: { name: 'Base', description: 'Rules', mappings, tables: { contact: [] }, ...(rules ? { plugins: rules } : {}) },
  }),
  ...(datasets ? { datasets } : {}),
  ...exports,
});

export async function packStateFixture(t) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-pack-state-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  const page = path.join(root, 'portal', 'web-pages', 'home');
  await fs.mkdir(page, { recursive: true });
  await fs.writeFile(
    path.join(root, 'portal', 'website.yml'),
    'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  );
  await fs.writeFile(
    path.join(page, 'Home.webpage.yml'),
    'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_title: Home\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
  );
  const stateFile = path.join(root, 'state.json');
  const start = async (pack, { datasets, ...options } = {}) => {
    const app = await createSimulator(withTestSigningKey({
      sourceDir: path.join(root, 'portal'),
      stateFile,
      packs: [pack],
      preset: 'base',
      presetMode: 'bootstrap',
      ...(datasets ? { startupProfile: { name: 'team', datasets } } : {}),
      port: 0,
      watch: false,
      ...options,
    }));
    owned.add(() => app.close());
    const call = async (route, method = 'GET', body) => {
      const response = await fetch(app.url + '/_sim/api' + route, {
        method,
        headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, value: await response.json() };
    };
    return Object.assign(app, { call });
  };
  /** Change the stored state between two starts. */
  const editState = async (edit) => {
    const state = await readStateFile(stateFile);
    edit(state);
    await fs.writeFile(stateFile, JSON.stringify(state));
  };
  return { root, stateFile, start, editState };
}
