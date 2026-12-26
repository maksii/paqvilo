// One runtime of an invented site with its portal and its Dataverse API, signed in on both: requests to each lane, a
// SOAP request, the rows of a table and the findings of the runtime.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { accessToken, inventedSecret, jsonOf, jsonRequests } from './support/signed-in-dataverse.mjs';

const APP = '90000000-0000-4000-8000-000000000001';
const VISITOR = '80000000-0000-4000-8000-000000000001';

/**
 * `webApi` maps each table of the portal Web API to its listed columns; `initial` holds the mappings and the rows; `files`
 * are more files of the export.
 */
export async function startPortalAndDataverse(t, { webApi, initial, observed, files = {} }) {
  const secret = `PAQ_TWO_LANE_SECRET_${process.pid}`;
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'two-lanes-'));
  const owned = ownedFixture(t);
  owned.remove(() => fs.rm(root, { recursive: true, force: true }));
  inventedSecret(t, secret);
  const sourceDir = path.join(root, 'site');
  await fs.mkdir(sourceDir);
  await fs.writeFile(path.join(sourceDir, 'website.yml'), 'adx_websiteid: site\nadx_name: Contoso');
  const setting = (name, value) => `- adx_name: ${name}\n  adx_value: "${value}"`;
  await fs.writeFile(
    path.join(sourceDir, 'sitesetting.yml'),
    Object.entries(webApi)
      .flatMap(([table, fields]) => [
        setting(`Webapi/${table}/enabled`, 'true'),
        setting(`Webapi/${table}/fields`, fields),
      ])
      .join('\n'),
  );
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(sourceDir, name), content);
  const app = await createSimulator({
    sourceDir,
    watch: false,
    projectRoot: root,
    ...(observed ? { observed: { evidence: 'Invented fixture', ...observed } } : {}),
    dataverse: {
      enabled: true,
      port: 0,
      tls: false,
      tds: { enabled: false },
      applications: [
        { appId: APP, displayName: 'Contoso', secretEnvironmentVariable: secret, roles: ['System Administrator'] },
      ],
    },
    initial: {
      ...initial,
      permissions: Object.keys(initial.mappings).map((entity) => ({
        id: entity,
        entity,
        scope: 'global',
        roles: ['Member'],
        operations: ['read', 'create', 'update', 'append', 'appendTo'],
      })),
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured' },
    },
  });
  owned.add(() => app.close());
  const { origin, authority } = app.dataverse;
  const token = await accessToken({ origin, authority }, APP, secret);
  const visitor = signInHeaders(app, VISITOR, { roles: ['Member'] });
  return {
    app,
    organization: jsonRequests({ api: { origin }, token }),
    async portal(method, route, body, headers = {}) {
      const response = await fetch(`${app.url}/_api/${route}`, {
        method,
        headers: {
          ...visitor,
          ...headers,
          __RequestVerificationToken: app.csrf,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, headers: response.headers, text, json: jsonOf(text) };
    },
    page: (route) => fetch(app.url + route, { headers: visitor, redirect: 'manual' }),
    async soap(message, envelope) {
      const response = await fetch(`${origin}/XRMServices/2011/Organization.svc/web`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'text/xml; charset=utf-8',
          SOAPAction: `"http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/${message}"`,
        },
        body: envelope,
      });
      return { status: response.status, text: await response.text() };
    },
    rows: (table) => app.store.state.tables[table],
    async findings(code) {
      const listed = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
      return (listed.diagnostics ?? listed).filter((entry) => code === undefined || entry.code === code);
    },
  };
}

/** The error of an answer as [status, code, message]. */
export const fault = ({ status, json }) => [status, json?.error?.code, json?.error?.message];
