// A local host whose cloud flows call a loopback service, and a client with which that service writes back.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createSimulator } from '../../api.mjs';
import { ownedFixture, makeTemporaryDirectory, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';
import { serveHandler } from './route-server.mjs';
import { withTestSigningKey } from './simulator-signing-key.mjs';
import { simulatorAdmin } from './simulator-admin.mjs';

const APP = '77777777-7777-4777-8777-0000000000e4',
  USER = '77777777-7777-4777-8777-0000000000e5';
/** The rows of the fixture: a case that a run and its service can both change, and a note. */
export const CASE = '77777777-7777-4777-8777-0000000000e6',
  OTHER = '77777777-7777-4777-8777-0000000000e9';
/** The custom connector of the fixture: POST /connector of the service. */
export const CONNECTOR = 'x_5fcallback';

export const dataverse = (operationId, parameters, runAfter = {}) => ({
  type: 'OpenApiConnection',
  runAfter,
  inputs: {
    host: { apiId: '/providers/Microsoft.PowerApps/apis/shared_commondataserviceforapps', operationId },
    parameters,
  },
});
export const post = (uri, runAfter = {}) => ({
  type: 'Http',
  runAfter,
  inputs: { method: 'POST', uri, body: {}, retryPolicy: { type: 'fixed', count: 1, interval: 'PT1S' } },
});
export const reply = (name) => ({ type: 'Response', runAfter: { [name]: ['Succeeded'] }, inputs: { statusCode: 200 } });
export const request = { manual: { type: 'Request', kind: 'Http', inputs: { schema: {} } } };

const PORTAL = {
  'portal/website.yml': 'adx_websiteid: site\nadx_name: Invented callbacks',
  'portal/enabled.sitesetting.yml': 'adx_name: Webapi/x_case/enabled\nadx_value: true',
  'portal/fields.sitesetting.yml': "adx_name: Webapi/x_case/fields\nadx_value: '*'",
};

// The project's own data file, as a data pack declares it; `schemaPath` is where deep simulation keeps a changed schema.
const DATA = { cases: [{ x_caseid: CASE, x_name: 'before' }], notes: [{ x_noteid: OTHER }], created: {}, schema: {} };
const dataPack = (schemaPath) => `export default {
  id: 'contoso-data', name: 'Invented data', description: 'Invented', matches: () => true, presets: () => ({}),
  dataFiles: [{
    file: 'rows.json',
    tables: {
      x_case: { path: ['cases'], idColumn: 'x_caseid' },
      x_note: { path: ['notes'], idColumn: 'x_noteid' },
    },
    newTablesPath: ['created'],
    ${schemaPath ? "schemaPath: ['schema']," : ''}
  }],
};`;

/**
 * flows(origin) answers the flow definitions by process id; service[name] answers the call to /<name> (a status, 200 without
 * one). portal: also serve a site with the table on /_api. level: a simulation level, with a state file and, except for a
 * dry run, a project data file (saved() reads its case names; schemaPath: it also holds the schema). restarted() answers a
 * host that starts with what the state file of this one holds now, as after a crash.
 */
export async function callbackHost(t, flows, { portal = false, level = null, schemaPath = false } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'flow-callbacks-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(root));
  const service = { asked: [] },
    seen = [];
  const origin = await serveHandler(t, async (req, res) => {
    const name = req.url.slice(1);
    service.asked.push(name);
    // A callback that throws fails the action: its message is the answer of the service.
    let status,
      body = {};
    try {
      status = (await service[name]?.()) ?? 200;
    } catch (error) {
      [status, body] = [400, { error: error.message }];
      console.error(error);
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  const definitions = flows(origin);
  const files = {
    ...(portal ? PORTAL : {}),
    'solution/Other/Solution.xml':
      '<ImportExportXml><SolutionManifest><UniqueName>InventedCallbacks</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    'solution/customapis/x_Notify/customapi.xml':
      '<customapi uniquename="x_Notify"><bindingtype>0</bindingtype><isfunction>0</isfunction><name>x_Notify</name></customapi>',
    [`solution/Connectors/${CONNECTOR}/${CONNECTOR}_openapidefinition.json`]: JSON.stringify({
      swagger: '2.0',
      info: { title: 'Invented callbacks' },
      host: 'api.example.test',
      basePath: '/',
      schemes: ['https'],
      paths: { '/connector': { post: { operationId: 'Work', responses: { 200: { description: 'ok' } } } } },
    }),
  };
  for (const [id, definition] of Object.entries(definitions)) {
    files[`solution/Workflows/${id}.json`] = JSON.stringify({ properties: { definition } });
    files[`solution/Workflows/${id}.json.data.xml`] =
      `<Workflow WorkflowId="{${id}}" Name="Invented ${id.slice(-2)}"><Category>5</Category><StateCode>1</StateCode></Workflow>`;
  }
  if (level) Object.assign(files, { 'rows.json': JSON.stringify(DATA), 'pack.mjs': dataPack(schemaPath) });
  const stateFile = path.join(root, 'state', 'state.json');
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), text);
  }
  const profile = {
    userId: USER,
    evidence: 'Invented flow owner',
    grants: [
      { entity: 'x_case', operations: ['read', 'create', 'update'] },
      { entity: 'x_note', operations: ['read'] },
    ],
  };
  const settings = {
    ...(portal ? { sourceDir: path.join(root, 'portal') } : { runtime: { kind: 'dataverse-api' } }),
    solutionRoots: [path.join(root, 'solution')],
    projectRoot: root,
    ...(level
      ? {
          stateFile,
          simulation: { level },
          dataPacks: [{ id: 'contoso-data', module: path.join(root, 'pack.mjs') }],
        }
      : {}),
    connections: {
      [CONNECTOR]: { connector: CONNECTOR, settings: { rewrites: { 'https://api.example.test/': `${origin}/` } } },
    },
    port: 0,
    watch: false,
    dataverse: { enabled: true, tls: false, tds: { enabled: false } },
    packs: [
      {
        id: 'x-callbacks',
        name: 'Invented',
        description: 'Invented',
        matches: () => true,
        presets: () => ({}),
        flowIdentities: Object.fromEntries(Object.keys(definitions).map((id) => [id, profile])),
        connectors: {
          x_service: {
            operations: {
              Work: async () => {
                seen.push(await write('of the pack handler'));
                return { statusCode: 200, body: {} };
              },
            },
          },
        },
      },
    ],
    initial: {
      version: 1,
      permissions: [],
      plugins: [],
      settings: { permissionMode: 'permissive' },
      tables: {
        x_case: [{ x_caseid: CASE, x_name: 'before' }],
        x_note: [{ x_noteid: OTHER }],
        systemuser: [
          { systemuserid: USER, fullname: 'Invented flow owner', domainname: 'owner@example.test', isdisabled: false },
        ],
      },
      mappings: {
        x_case: {
          entitySet: 'x_cases',
          idColumn: 'x_caseid',
          fields: {
            x_name: { type: 'string' },
            x_number: { type: 'string', autoNumberFormat: 'N-{SEQNUM:4}' },
            x_file: { type: 'file', dataverseType: 'file', maxSizeInKB: 100 },
          },
        },
        x_note: {
          entitySet: 'x_notes',
          idColumn: 'x_noteid',
          fields: { x_file: { type: 'file', dataverseType: 'file', maxSizeInKB: 100 } },
        },
      },
    },
  };
  const sim = await createSimulator(withTestSigningKey(settings));
  ownedFixture(t).add(() => sim.close());
  const admin = simulatorAdmin(sim);
  const application = await admin('/dataverse/applications', {
    method: 'POST',
    body: { appId: APP, displayName: 'Invented service', roles: ['System Administrator'] },
  });
  const issued = await fetch(`${sim.dataverse.authority}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP,
      client_secret: application.body.secret,
      scope: `${sim.dataverse.origin}/.default`,
    }),
  });
  const authorization = `Bearer ${(await issued.json()).access_token}`;
  const api = (method, suffix, body, headers = { 'content-type': 'application/json' }) =>
    fetch(`${sim.dataverse.origin}/api/data/v9.2/${suffix}`, {
      method,
      headers: { authorization, ...(body ? headers : {}) },
      ...(body ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000), // a service gives up before the action does
    });
  const write = async (name) => (await api('POST', 'x_cases', { x_name: name })).status;
  for (const id of Object.keys(definitions))
    assert.equal(
      (
        await admin(`/operations/${encodeURIComponent(`cloud-flow:${id}`)}`, {
          method: 'PATCH',
          body: { mode: 'exported', activation: 'local-enabled' },
        })
      ).status,
      200,
    );
  return {
    sim,
    service,
    seen,
    api,
    admin,
    authorization,
    write,
    run: (id, body = {}) => admin(`/flow-triggers/${id}`, { method: 'POST', body }),
    names: async () => (await (await api('GET', 'x_cases')).json()).value.map(({ x_name: name }) => name).sort(),
    saved: async () => {
      const { cases, schema } = JSON.parse(await fs.readFile(path.join(root, 'rows.json'), 'utf8'));
      return { names: cases.map(({ x_name: name }) => name).sort(), schema };
    },
    restarted: async () => {
      const copy = path.join(root, 'restarted');
      await fs.cp(path.dirname(stateFile), copy, { recursive: true, filter: (file) => !file.endsWith('.lock') });
      // The first host still runs, and a save of it would hold the lock of a data file that both write.
      for (const name of ['rows.json', 'pack.mjs']) await fs.copyFile(path.join(root, name), path.join(copy, name));
      const next = await createSimulator(
        withTestSigningKey({
          ...settings,
          projectRoot: copy,
          dataPacks: [{ id: 'contoso-data', module: path.join(copy, 'pack.mjs') }],
          stateFile: path.join(copy, 'state.json'),
        }),
      );
      ownedFixture(t).add(() => next.close());
      return next;
    },
    runs: () => sim.store.state.tables.flowrun.map(({ status }) => status),
  };
}
