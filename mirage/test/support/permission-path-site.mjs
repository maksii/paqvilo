// An invented site whose tables are read through many permission paths: the portal Web API, Liquid and one entity list.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../../testing/owned-fixture.mjs';

export const id = (tail) => `00000000-0000-4000-8000-0000000000${tail}`;
export const contact = { id: id('0c'), logical_name: 'contact' };
/** The contact as the query of an OData list writes it. */
export const braced = `{${contact.id.toUpperCase()}}`;
export const ref = (tail, logical) => ({ id: id(tail), logical_name: logical });
export const grant = (key, entity, scope, extra = {}) => ({
  id: key,
  entity,
  scope,
  roles: ['Member'],
  operations: ['read'],
  ...extra,
});
export const refused = {
  status: 400,
  body: { error: { code: '9004010D', message: 'Common Data Service error occurred.', cdscode: '0x8004430d' } },
};
export const failedCheck = {
  status: 500,
  body: { error: { code: '9004010A', message: 'An unexpected error occurred while processing the request' } },
};
export const compact = (xml) => xml.replace(/>\s+</g, '><');

const page = (name) => ({
  [`${name}.webpage.yml`]: `adx_webpageid: ${name}\nadx_name: ${name}\nadx_partialurl: ${name}\nadx_parentpageid: home\nadx_pagetemplateid: ${name}`,
  [`${name}.pagetemplate.yml`]: `adx_pagetemplateid: ${name}\nadx_webtemplateid: ${name}\nadx_usewebsiteheaderandfooter: false`,
  [`${name}.webtemplate.yml`]: `adx_webtemplateid: ${name}\nadx_name: ${name}`,
});

/**
 * Starts the site. `columns` lists the Web API columns of each table, `liquid` the source of each page, and `listed` the
 * table of the entity list on /list/, `files` more source files. The visitor signs in with `roles`.
 */
export async function openPathSite(
  t,
  { mappings, tables, permissions },
  { columns, liquid = {}, listed, observed, roles = ['Member'], files: more = {} },
) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-permission-paths-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true }));
  const pages = { ...liquid, ...(listed && { list: "{% include 'entity_list' key: 'Rows' %}" }) };
  const files = {
    'website.yml': 'adx_websiteid: site\nadx_name: Contoso',
    'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
    ...(listed && { 'Rows.list.yml': `adx_entitylistid: ${id('99')}\nadx_name: Rows\nadx_entityname: ${listed}` }),
  };
  for (const [table, names] of Object.entries(columns)) {
    files[`${table}-enabled.sitesetting.yml`] = `adx_name: Webapi/${table}/enabled\nadx_value: true`;
    files[`${table}-fields.sitesetting.yml`] = `adx_name: Webapi/${table}/fields\nadx_value: ${names}`;
  }
  for (const [name, source] of Object.entries(pages))
    Object.assign(files, page(name), { [`${name}.webtemplate.source.html`]: source });
  Object.assign(files, more);
  for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(directory, file), text);
  const app = await createSimulator({
    sourceDir: directory,
    port: 0,
    watch: false,
    ...(observed && { observed: { ...observed, evidence: 'Invented site of the permission paths' } }),
    initial: { version: 1, plugins: [], settings: { permissionMode: 'enforce' }, mappings, tables, permissions },
  });
  ownedFixture(t).add(() => app.close());
  const { cookieHeader: cookie } = app.signIn(contact.id, { roles });
  const api = async (route, { signedIn = true } = {}) => {
    const response = await fetch(`${app.url}/_api/${route}`, { headers: signedIn ? { cookie } : {} });
    return { status: response.status, body: await response.json() };
  };
  const text = async (route, { signedIn = true } = {}) => {
    const response = await fetch(app.url + route, { headers: signedIn ? { cookie } : {} });
    assert.equal(response.status, 200);
    // Without the line end that the site adds to a page of a bare web template.
    return (await response.text()).replace(/\r\n$/, '');
  };
  /** The answer to the data request of the entity list. */
  const list = async () => {
    const layouts = /data-view-layouts="([^"]+)"/.exec(await text('/list/'))?.[1];
    const [view] = JSON.parse(Buffer.from(layouts, 'base64').toString('utf8'));
    const response = await fetch(`${app.url}/_services/entity-grid-data.json/site`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', __RequestVerificationToken: app.portalToken },
      body: JSON.stringify({ base64SecureConfiguration: view.Base64SecureConfiguration, page: 1, pageSize: 50 }),
    });
    return { status: response.status, body: await response.json() };
  };
  const findings = async (code) => {
    const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
    return diagnostics.filter((finding) => finding.code === code);
  };
  /** Keeps the FetchXML that a plug-in step on the reads of a table gets, in `sent`. */
  const observe = (entity) => {
    const sent = [];
    app.store.setPluginPipeline(
      ({ stage, query }) => {
        if (stage === 10 && query?.query) sent.push(compact(query.query));
      },
      ({ operation, entity: read }) => operation === 'retrievemultiple' && read === entity,
    );
    return sent;
  };
  return { app, api, text, list, findings, observe };
}
