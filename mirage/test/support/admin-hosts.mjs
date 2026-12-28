// The two hosts of the administration API over invented sources: a Power Pages runtime and a standalone Dataverse runtime.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../api.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../../testing/owned-fixture.mjs';

/** The solution of the standalone host: one instant cloud flow. */
export const FLOW_KEY = 'cloud-flow:77777777-7777-4777-8777-0000000000a1';
const SOLUTION = {
  'Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>InventedAdmin</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
  'Workflows/note.json': JSON.stringify({
    properties: {
      definition: {
        triggers: { manual: { type: 'Request', kind: 'Button', inputs: { schema: {} } } },
        actions: { Note: { type: 'Compose', runAfter: {}, inputs: 'admin' } },
      },
    },
  }),
  'Workflows/note.json.data.xml': `<Workflow WorkflowId="{${FLOW_KEY.split(':')[1]}}" Name="Invented note flow"><Category>5</Category><StateCode>1</StateCode></Workflow>`,
};
const PORTAL = {
  'website.yml': 'adx_websiteid: site\nadx_name: Contoso administration',
  'Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
};

async function writeFiles(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
}

/** `call(method, route, { body, headers })`: one administration request; `body` is JSON unless it is text. */
export function adminCaller(sim) {
  return async (method, route, { body, headers = {}, token = true } = {}) => {
    const response = await fetch(`${sim.url}/_sim${route}`, {
      method,
      headers: {
        ...(token ? { 'x-sim-csrf': sim.csrf } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    const json = (response.headers.get('content-type') ?? '').includes('json') && text;
    return {
      status: response.status,
      headers: response.headers,
      bytes: Buffer.byteLength(text),
      body: json ? JSON.parse(text) : text,
    };
  };
}

/** Both hosts, closed and removed after the test: `[{ name, sim, call }]`. */
export async function startAdminHosts(t, { portalFiles = {}, portal = {}, standalone = {} } = {}) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'mirage-admin-hosts-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  await writeFiles(path.join(root, 'portal'), { ...PORTAL, ...portalFiles });
  await writeFiles(path.join(root, 'solution'), SOLUTION);
  const start = async (name, options) => {
    const sim = await createSimulator({ watch: false, port: 0, ...options });
    ownedFixture(t).add(() => sim.close());
    return { name, sim, call: adminCaller(sim) };
  };
  return [
    await start('power-pages', { sourceDir: path.join(root, 'portal'), ...portal }),
    await start('standalone', {
      projectRoot: root,
      solutionRoots: [path.join(root, 'solution')],
      runtime: { kind: 'dataverse-api' },
      dataverse: { enabled: true, tls: false, tds: { enabled: false } },
      simulation: { level: 'dry-run' },
      ...standalone,
    }),
  ];
}
