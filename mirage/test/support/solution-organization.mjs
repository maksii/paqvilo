// An organization over Solution archives, reached through its Web API and Organization Service, with an unmanaged Solution
// `Contoso` to add components to. Invented names only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../../server.mjs';
import { readSolutionAssetEntries } from '../../lib/dataverse-solution-assets.mjs';
import { envelope } from '../../lib/dataverse-soap-xml.mjs';
import { parseSolutionXml } from '../../lib/solution-xml.mjs';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';
import { stateWithClient } from './signed-in-dataverse.mjs';
import { clientCredentialsCall, clientCredentialsSoap } from './web-api.mjs';

const APP = '55555555-5555-4555-8555-555555555555';
export const IN_CONTOSO = { 'MSCRM.SolutionUniqueName': 'Contoso' };
export const id = (digits) => `77777777-7777-4777-8777-${digits.padStart(12, '0')}`;
const PUBLISHER = id('1');
export const SOLUTION = id('2');
export const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
export const metadata = (type, body) => ({ '@odata.type': `#Microsoft.Dynamics.CRM.${type}`, ...body });
export const text = (SchemaName, extra = {}) =>
  metadata('StringAttributeMetadata', {
    ...{ SchemaName, MaxLength: 100, DisplayName: label(SchemaName), FormatName: { Value: 'Text' } },
    ...{ RequiredLevel: { Value: 'None' }, ...extra },
  });
export const TABLE = metadata('EntityMetadata', {
  ...{ SchemaName: 'xx_box', DisplayName: label('Box'), DisplayCollectionName: label('Boxes') },
  ...{ OwnershipType: 'UserOwned', IsActivity: false, HasActivities: false, HasNotes: false },
  Attributes: [text('xx_name', { IsPrimaryName: true })],
});

/**
 * An organization over the Solution files `zips`, with an administrator's `call` that answers the body of the response.
 * `settings` are more options of the simulator. `stateFile: true` keeps its state in dir/state/state.json, for a test that
 * starts it again over `dir` or reads the file; a path names the file. The project folder is `dir`, so nothing of the
 * organization lies in the checkout, and its first state holds the client with the secret record of this process.
 */
export async function organization(t, zips = [], { dir, stateFile = false, ...settings } = {}) {
  if (!dir) {
    dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'solution-membership-'));
    ownedFixture(t).remove(() => removeFixtureDirectory(dir));
  }
  const solutionRoots = zips.map((_zip, index) => path.join(dir, `source-${index}.zip`));
  for (const [index, zip] of zips.entries()) await fs.writeFile(solutionRoots[index], zip);
  const variable = `PAQVILO_MEMBERSHIP_${process.pid}_${randomUUID().replaceAll('-', '').toUpperCase()}`;
  process.env[variable] = 'invented';
  ownedFixture(t).add(() => {
    delete process.env[variable];
  });
  const sim = await createSimulator({
    ...{ runtime: { kind: 'dataverse-api' }, solutionRoots, solutionOrder: 'explicit', port: 0, watch: false },
    projectRoot: dir,
    initial: stateWithClient({ appId: APP, displayName: 'Invented', secret: 'invented' }),
    ...(stateFile ? { stateFile: stateFile === true ? path.join(dir, 'state/state.json') : stateFile } : {}),
    ...settings,
    dataverse: {
      ...{ enabled: true, port: 0 },
      applications: [
        { appId: APP, displayName: 'Invented', secretEnvironmentVariable: variable, roles: ['System Administrator'] },
      ],
    },
  });
  ownedFixture(t).add(() => sim.close());
  const send = await clientCredentialsCall(sim.dataverse, APP, 'invented');
  const call = async (method, route, body, status = 204, headers = {}) => {
    const answer = await send(method, route, body, headers);
    const content = await answer.text();
    assert.equal(answer.status, status, `${method} ${route}: ${content}`);
    return content ? JSON.parse(content) : null;
  };
  const post = await clientCredentialsSoap(sim.dataverse, APP, 'invented');
  return {
    dir,
    sim,
    call,
    /** The Execute answer of the message `name` with its typed parameters. */
    soap: async (name, parameters, status = 200) => {
      const items = Object.entries(parameters).map(
        ([key, value]) =>
          `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</a:KeyValuePairOfstringanyType>`,
      );
      const answer = await post(
        'Execute',
        envelope(
          `<svc:Execute xmlns:m="http://schemas.microsoft.com/xrm/2011/Metadata"><svc:request i:type="a:OrganizationRequest"><a:Parameters>${items.join('')}</a:Parameters><a:RequestId i:nil="true"/><a:RequestName>${name}</a:RequestName></svc:request></svc:Execute>`,
        ),
      );
      const content = await answer.text();
      assert.equal(answer.status, status, `${name}: ${content.slice(content.indexOf('<s:Body'))}`);
      return content;
    },
    /** The type and id of each member of `solution`. */
    members: async (solution = SOLUTION) =>
      (await call('GET', `solutioncomponents?$filter=_solutionid_value eq ${solution}`, undefined, 200)).value.map(
        (row) => `${row.componenttype} ${row.objectid}`,
      ),
    exported: async (name = 'Contoso') => {
      const answer = await call('POST', 'ExportSolution', { SolutionName: name, Managed: false }, 200);
      const zip = Buffer.from(answer.ExportSolutionFile, 'base64');
      const files = Object.fromEntries(readSolutionAssetEntries(zip).map(({ name, data }) => [name, data]));
      return { zip, files, xml: (file) => parseSolutionXml(files[file].toString('utf8')) };
    },
  };
}

/** That organization with the Solution `Contoso` and its publisher. */
export async function withSolution(t, zips, options) {
  const org = await organization(t, zips, options);
  await org.call('POST', 'publishers', {
    ...{ publisherid: PUBLISHER, uniquename: 'contoso', friendlyname: 'Contoso', customizationprefix: 'xx' },
    customizationoptionvalueprefix: 10000,
  });
  await org.call('POST', 'solutions', {
    ...{ solutionid: SOLUTION, uniquename: 'Contoso', friendlyname: 'Contoso', version: '1.2.0.0' },
    'publisherid@odata.bind': `/publishers(${PUBLISHER})`,
  });
  return org;
}

/** Gives the app a site map of its own, which PublishXml asks for, and answers its id. */
export async function withSiteMap({ call }, app, headers = {}) {
  const sitemapid = randomUUID();
  const names = { sitemapname: 'Map', sitemapnameunique: `xx_${sitemapid.slice(0, 8)}` };
  await call('POST', 'sitemaps', { sitemapid, ...names }, 204, headers);
  const Components = [{ '@odata.type': 'Microsoft.Dynamics.CRM.sitemap', sitemapid }];
  await call('POST', 'AddAppComponents', { AppId: app, Components });
  return sitemapid;
}
