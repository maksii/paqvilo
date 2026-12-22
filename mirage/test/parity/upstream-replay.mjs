// The cases of the upstream-* suites (upstream-fixture-site.mjs names the recording): recorded input -> the same request
// to the invented site or its organization -> the answer in the recorder's projection. The adapters of the surfaces those
// suites belong to call openUpstreamReplay; the capture converter uses the projections below, so both sides read an
// answer the same way. Only `input` drives Mirage; `observed` and `settings` are the site's, the same for a whole suite
// unless the recording changed a setting between its phases.
//   { lane: 'page', page, source, query }          a page of that web template, read with the query -> its labelled parts,
//                                                  or only the status of a page that failed
//   { lane: 'subgrid', page, query, sort }         the grid request of the subgrid on that form page -> its rows
//   { lane: 'portal' | 'organization', path, user } one read -> status, error, counts and rows
//   { lane: 'sdk', fetchXml | condition, user }     one RetrieveMultiple of a plug-in -> error or rows
//   { lane: 'bind', via, method, body }             a write whose body binds ctso_region, then its row read back
//   { lane: 'update-multiple', via, targets }       UpdateMultiple whose targets are all one row, then the row
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { openUpstreamSite } from './upstream-fixture-site.mjs';

/**
 * The labelled parts a recorded page printed (`A[…] B[…]`, `ROWS[…] XML[…]`) and, as `text`, what it printed before
 * the first label (an inline Liquid error). A part ends at the last `]` before the next label. The recorded pages end
 * lines with CRLF; parts keep line feeds only, because the platform's XML writer and the page source differ in that.
 */
export function labelledParts(printed) {
  const found = [...printed.matchAll(/(?<=^|[\s\]])([A-Z]\d*)\[|(ROWS|XML)\[/g)];
  const parts = {};
  const lead = printed.slice(0, found[0]?.index ?? printed.length).trim();
  if (lead) parts.text = lead;
  for (const [index, match] of found.entries()) {
    const until = found[index + 1]?.index ?? printed.length;
    const end = printed.lastIndexOf(']', until - 1);
    parts[match[1] ?? match[2]] = printed.slice(match.index + match[0].length, end).replaceAll('\r\n', '\n');
  }
  return parts;
}

const errorOf = (body) => (body?.error ? { code: body.error.code ?? null, message: body.error.message ?? null } : null);

/** One read: the answer's counts and its rows without their row versions. */
export function projectRead(status, body) {
  const error = errorOf(body);
  if (error) return { status, error };
  return {
    status,
    error: null,
    total: body?.['@Microsoft.Dynamics.CRM.totalrecordcount'] ?? null,
    rows: (body?.value ?? []).map((row) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => name !== '@odata.etag')),
    ),
  };
}

/** The bound lookup of the row a write left, or null when there is no such row. */
export const projectBound = (status, body) =>
  status === 200
    ? {
        region: body._ctso_region_value ?? null,
        table: body['_ctso_region_value@Microsoft.Dynamics.CRM.lookuplogicalname'] ?? null,
      }
    : null;
export const projectWrite = (status, body) => ({ status, error: errorOf(body) });
/** The one answer inside a batch response: the operation's status and error. */
export function projectBatch(text) {
  const status = Number(/HTTP\/1\.1 (\d{3})/.exec(text)?.[1]);
  const body = /\r?\n(\{"error".*\})\r?\n?/.exec(text)?.[1];
  return projectWrite(status, body ? JSON.parse(body) : null);
}
export const projectState = (body) => ({
  name: body.ctso_name,
  statecode: body.statecode,
  statuscode: body.statuscode,
});
export const projectGrid = (status, grid, ids) => ({
  status,
  ids,
  itemCount: grid?.ItemCount ?? null,
  pageCount: grid?.PageCount ?? null,
  moreRecords: grid?.MoreRecords ?? null,
});

// The probe plug-in answered each row as its code and name; a column the entity does not hold is absent.
const sdkRow = ({ attributes }) => ({
  code: attributes.ctso_code ?? null,
  ...(Object.hasOwn(attributes, 'ctso_name') ? { name: attributes.ctso_name } : {}),
});

const attributeOf = (markup, name) =>
  new RegExp(`\\s${name}="([^"]*)"`).exec(markup)?.[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&') ?? null;

const PRINTED = /<pre id="recorded">([\s\S]*?)<\/pre>/;

const lanes = {
  async page(site, input) {
    const file = path.join(site.directory, `${input.page}.webtemplate.source.html`);
    await fs.writeFile(file, `<pre id="recorded">${input.source}</pre>`);
    await site.app.reload();
    const { status, text } = await site.page(input.page, input.query);
    if (status !== 200) return { status };
    return { status, parts: labelledParts(PRINTED.exec(text)?.[1] ?? text) };
  },
  async subgrid(site, input) {
    const { text } = await site.page(input.page, input.query);
    const grid = /<div class="entity-grid subgrid"[^>]*>/.exec(text)?.[0] ?? '';
    const [layout] = JSON.parse(Buffer.from(attributeOf(grid, 'data-view-layouts') ?? '', 'base64').toString());
    const { status, body } = await site.portal('POST', attributeOf(grid, 'data-get-url'), {
      base64SecureConfiguration: layout.Base64SecureConfiguration,
      sortExpression: input.sort,
      search: null,
      page: 1,
      pageSize: input.pageSize,
      pagingCookie: '',
      filter: null,
      metaFilter: null,
      nlSearchFilter: null,
      timezoneOffset: 0,
      customParameters: [],
      entityName: attributeOf(grid, 'data-ref-entity'),
      entityId: attributeOf(grid, 'data-ref-id'),
    });
    return projectGrid(status, body, body?.Records?.map((record) => record.Id) ?? null);
  },
  async portal(site, input) {
    const { status, body } = await site.portal('GET', input.path);
    return projectRead(status, body);
  },
  async organization(site, input) {
    const { status, body } = await site.organization('GET', input.path, { user: input.user });
    return projectRead(status, body);
  },
  async sdk(site, input) {
    const query = input.fetchXml
      ? { $type: 'FetchExpression', query: input.fetchXml }
      : {
          $type: 'QueryExpression',
          entityName: 'ctso_upitem',
          columnSet: { $type: 'ColumnSet', allColumns: false, columns: ['ctso_name', 'ctso_code'] },
          criteria: {
            $type: 'FilterExpression',
            operatorName: 'And',
            conditions: [
              {
                $type: 'ConditionExpression',
                attributeName: input.condition.attribute,
                operatorName: input.condition.operator,
                values: [input.condition.value],
              },
            ],
            filters: [],
          },
          orders: [{ $type: 'OrderExpression', attributeName: 'ctso_code', descending: false }],
          linkEntities: [],
        };
    const { error, value } = await site.sdk('RetrieveMultiple', [query], { user: input.user });
    return error ? { error } : { error: null, rows: value.entities.map(sdkRow) };
  },
  async bind(site, input) {
    const id = randomUUID();
    const before = { ctso_upreqid: id, ctso_note: 'bind', ctso_reqtext: 'x' };
    if (input.method === 'PATCH') await site.organization('POST', 'ctso_upreqs', { body: before });
    const target = input.method === 'PATCH' ? `ctso_upreqs(${id})` : 'ctso_upreqs';
    const body = input.method === 'PATCH' ? input.body : { ...before, ...input.body };
    let answer;
    if (input.via === 'batch') {
      const { text } = await site.organization('POST', '$batch', {
        headers: { 'content-type': 'multipart/mixed;boundary=b' },
        rawBody: [
          '--b',
          'Content-Type: multipart/mixed;boundary=c',
          '',
          '--c',
          'Content-Type: application/http',
          'Content-Transfer-Encoding: binary',
          'Content-ID: 1',
          '',
          `${input.method} ${site.app.dataverse.origin}/api/data/v9.2/${target} HTTP/1.1`,
          'Content-Type: application/json',
          '',
          JSON.stringify(body),
          '--c--',
          '--b--',
          '',
        ].join('\r\n'),
      });
      answer = projectBatch(text);
    } else {
      const sent =
        input.via === 'portal'
          ? await site.portal(input.method, `/_api/${target}`, body)
          : await site.organization(input.method, target, { body });
      answer = projectWrite(sent.status, sent.body);
    }
    const after = await site.organization('GET', `ctso_upreqs(${id})?$select=ctso_note,_ctso_region_value`);
    return { ...answer, row: projectBound(after.status, after.body) };
  },
  async 'update-multiple'(site, input) {
    const id = randomUUID();
    await site.organization('POST', 'ctso_upstates', { body: { ctso_upstateid: id, ctso_name: 'start' } });
    let answer;
    if (input.via === 'sdk') {
      const targets = {
        $type: 'EntityCollection',
        entityName: 'ctso_upstate',
        entities: input.targets.map(({ ctso_name, statecode, statuscode }) => ({
          $type: 'Entity',
          logicalName: 'ctso_upstate',
          id,
          attributes: {
            statecode: { $type: 'OptionSetValue', value: statecode },
            statuscode: { $type: 'OptionSetValue', value: statuscode },
            ctso_name,
          },
        })),
      };
      const request = {
        $type: 'OrganizationRequest',
        requestName: 'UpdateMultiple',
        parameters: { $type: 'ParameterCollection', values: { Targets: targets } },
      };
      const { error } = await site.sdk('Execute', [request]);
      answer = { error };
    } else {
      const sent = await site.organization('POST', 'ctso_upstates/Microsoft.Dynamics.CRM.UpdateMultiple', {
        body: {
          Targets: input.targets.map((values) => ({
            '@odata.type': 'Microsoft.Dynamics.CRM.ctso_upstate',
            ctso_upstateid: id,
            ...values,
          })),
        },
      });
      answer = projectWrite(sent.status, sent.body);
    }
    const after = await site.organization('GET', `ctso_upstates(${id})?$select=ctso_name,statecode,statuscode`);
    return { ...answer, row: projectState(after.body) };
  },
};

/** One session for a case file: a site per distinct settings, opened when a case first needs it. */
export function openUpstreamReplay() {
  const sites = new Map();
  return {
    async run(input) {
      const { observed, settings = {} } = input;
      const key = JSON.stringify([observed, settings]);
      if (!sites.has(key)) {
        // The recorded pages of these suites; each case writes its own template into its page.
        const pages = Object.fromEntries(RECORDED_PAGES.map((name) => [name, '']));
        sites.set(key, await openUpstreamSite({ observed, settings, pages }));
      }
      return lanes[input.lane](sites.get(key), input);
    },
    async close() {
      for (const site of sites.values()) await site.close();
    },
  };
}
const RECORDED_PAGES = [
  'ctso-up-encoding',
  'ctso-up-condition',
  'ctso-up-filters',
  'ctso-up-compare',
  'ctso-up-nulls',
  'ctso-up-rawlt',
  'ctso-up-orders',
  'ctso-up-orders-customer',
  'ctso-up-direct',
];
