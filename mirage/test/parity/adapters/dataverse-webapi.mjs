// Adapter for the dataverse-webapi surface: recorded Web API request on the invented specimen schema -> Mirage
// Dataverse Web API -> HTTP status and parsed JSON body. Only `input` drives the session; one session serves
// every case of a case file, as the native recording did.
// The hosted-f7-* suites (hosted session F7, 2026-11-27) run on an invented organization with the session's case table
// (pqf7_case) and no SharePoint storage (the session's integration was off), as an application user with
// Prefer: odata.include-annotations="*"; `{record}` names one invented case and the answer is projected as the converter
// (capture-dataverse-webapi.mjs hostedDataverseOutput) projected the recorded one.
// The solution-version suite (recorded 2027-01-01) imports an invented Solution of no component with the input's version,
// or creates and updates a solutions row, and reads back the stored version and the <Version> of the exports.
// The upstream-* suites run on their own invented site (upstream-replay.mjs describes their lanes and projections).
import { specimenApi } from '../../support/specimen-api.mjs';
import { contractModuleFixture } from '../../contract-module-fixture.mjs';
import { EXTENSION as SHAREPOINT_DOCUMENTS } from '../../../lib/sharepoint-documents.mjs';
import { hostedDataverseOutput } from '../capture-dataverse-webapi.mjs';
import { openUpstreamReplay } from '../upstream-replay.mjs';
import { solutionWebApi } from '../../support/solution-web-api.mjs';
import { readSolutionZip } from '../../../lib/solution-documents.mjs';
import { zipOf } from '../../../lib/zip-writer.mjs';

const F7_RECORD = 'f7f7f7f7-0000-4000-8000-000000001001';

async function openHostedF7() {
  const cleanups = [];
  const { request } = await contractModuleFixture(
    { after: (fn) => cleanups.push(fn) },
    {
      mappings: {
        pqf7_case: {
          logicalName: 'pqf7_case',
          entitySet: 'pqf7_cases',
          idColumn: 'pqf7_caseid',
          nameColumn: 'pqf7_name',
          fields: { pqf7_name: { dataverseType: 'nvarchar' } },
        },
      },
      tables: { pqf7_case: [{ pqf7_caseid: F7_RECORD, pqf7_name: 'f7 a view first', statecode: 0, statuscode: 1 }] },
      extension: SHAREPOINT_DOCUMENTS,
      options: {},
    },
  );
  return {
    async run(input) {
      const response = await request(input.method, `/${input.path.replaceAll('{record}', F7_RECORD)}`, undefined, {
        prefer: 'odata.include-annotations="*"',
      });
      const text = await response.text();
      let body = text;
      try {
        body = JSON.parse(text);
      } catch {
        // A /$count answers text.
      }
      return hostedDataverseOutput({ status: response.status, body });
    },
    async close() {
      for (const cleanup of cleanups.reverse()) await cleanup();
    },
  };
}

async function openSolutionVersion() {
  const { call, close } = await solutionWebApi({});
  let count = 0;
  const answer = ({ status, body }) => ({
    status,
    error: body?.error ? `${body.error.code} ${body.error.message}` : null,
  });
  const stored = async (name) => {
    const { body } = await call(`solutions?$select=solutionid,version&$filter=uniquename eq '${name}'`);
    return body.value[0] ?? null;
  };
  const exported = async (name, managed) => {
    const { body } = await call('ExportSolution', { method: 'POST', body: { SolutionName: name, Managed: managed } });
    const zip = Buffer.from(body.ExportSolutionFile, 'base64');
    return /<Version>[^<]*<\/Version>/.exec(readSolutionZip(zip).find((doc) => doc.name === 'solution.xml').xml)[0];
  };
  const importZip = (name, { version, managed = false }) => {
    const manifest =
      `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName>` +
      (version === null ? '' : `<Version>${version}</Version>`) +
      `<Managed>${managed ? 1 : 0}</Managed><Publisher><UniqueName>contoso</UniqueName>` +
      '<CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>';
    const zip = zipOf([
      { name: 'solution.xml', data: Buffer.from(manifest) },
      { name: 'customizations.xml', data: Buffer.from('<ImportExportXml />') },
    ]);
    const body = {
      CustomizationFile: zip.toString('base64'),
      OverwriteUnmanagedCustomizations: false,
      PublishWorkflows: false,
      ImportJobId: `60000000-0000-4000-8000-${String(++count).padStart(12, '0')}`,
    };
    return call('ImportSolution', { method: 'POST', body });
  };
  const create = (name, version) =>
    call('solutions', {
      method: 'POST',
      body: { uniquename: name, friendlyname: name, ...(version === null ? {} : { version }) },
    });
  return {
    async run(input) {
      const name = `InventedVersion${++count}`;
      if (input.operation === 'reimport') {
        await importZip(name, input);
        const again = await importZip(name, input);
        return { ...answer(again), stored: (await stored(name))?.version ?? null };
      }
      let response;
      if (input.operation === 'import') response = await importZip(name, input);
      else if (input.operation === 'create') response = await create(name, input.version);
      else {
        await create(name, input.from);
        const { solutionid } = await stored(name);
        response = await call(`solutions(${solutionid})`, { method: 'PATCH', body: { version: input.version } });
      }
      const row = await stored(name);
      const output = { ...answer(response), stored: row?.version ?? null, export: null };
      if (input.operation === 'import') output.exportManaged = null;
      if (row && !input.managed) {
        output.export = await exported(name, false);
        if (input.operation === 'import') output.exportManaged = await exported(name, true);
      }
      return output;
    },
    close,
  };
}

/**
 * Opens one invented-schema Web API session for a case file.
 * @param {{ surface: string, suite: string }} context frozen names of the case file
 * @returns {Promise<{ run: Function, close: Function }>} session whose run returns { status, body }
 */
export async function open(context) {
  if (context?.suite?.startsWith('hosted-f7-')) return openHostedF7();
  if (context?.suite?.startsWith('upstream-')) return openUpstreamReplay();
  if (context?.suite === 'solution-version') return openSolutionVersion();
  const cleanups = [];
  const { request } = await specimenApi({ after: (fn) => cleanups.push(fn) });
  return {
    async run(input, _context) {
      const response = await request(`${input.collection}?${new URLSearchParams({ [input.key]: input.value })}`);
      return { status: response.status, body: await response.json() };
    },
    async close() {
      for (const cleanup of cleanups.reverse()) await cleanup();
    },
  };
}
