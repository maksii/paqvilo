// The cases of the upstream-* suites (upstream-fixture-site.mjs names the recording): recorded input -> the same request
// to the invented site or its organization -> the answer in the recorder's projection. The adapters of the surfaces those
// suites belong to call openUpstreamReplay; the capture converter uses the projections below, so both sides read an
// answer the same way. Only `input` drives Mirage; `observed` and `settings` are the site's, the same for a whole suite
// unless the recording changed a setting between its phases.
//   { lane: 'page', page, source, query }          a page of that web template, read with the query, its names and values or
//                                                  the text as it stands in the address -> its labelled parts, or only the
//                                                  status of a page that failed
//   { lane: 'subgrid', page, query, sort }         the grid request of the subgrid on that form page -> its rows
//   { lane: 'portal' | 'organization', path, user } one read -> status, error, counts and rows
//   { lane: 'rows', path }                          one read through the portal Web API -> status, error and rows
//   { lane: 'sdk', fetchXml | condition, user }     one RetrieveMultiple of a plug-in -> error or rows
//   { lane: 'bind', via, method, body }             a write whose body binds ctso_region, then its row read back
//   { lane: 'update-multiple', via, targets }       UpdateMultiple whose targets are all one row, then the row
//   { lane: 'update-child', message, before, targets } the same, or UpsertMultiple, on a child row with two text columns;
//                                                  without `before` on a row that does not exist
//   { lane: 'ref', target }                         PUT of the child's parent $ref, then its parent
//   { lane: 'refusal', method, path, body }         a $ref or @odata.bind of the portal Web API (family `refusals`) ->
//                                                  status, whole error, and the links of the rows afterwards
//   { lane: 'bind-rights', method, path, body, names } a create, update or read of the portal Web API (families `binds-*`, on a
//                                                  site of that `dataModel`) -> status, whole error, and the written rows;
//                                                  of a read the status and, with `names`, the names
//   { lane: 'message', method, path, body }         one unbound or bound message of the Dataverse Web API
//   { lane: 'soap', request, envelope, rows, table } one SOAP Execute over the named rows -> its result or fault, and
//                                                  after a delete the names of the rows left
//   { lane: 'nested', envelope }                     one SOAP Execute that holds other requests -> its result, or its fault
//                                                  with the position of the request that failed
//   { lane: 'access', path }                        RetrievePrincipalAccess of the Dataverse Web API -> rights or error
//   { lane: 'reference', api, id, headers }         a custom API that answers a reference to that row -> the JSON answer
//   { lane: 'sequence', before, request, after }    requests that set the stage, the request of the case and reads after
//                                                  it, each of the Dataverse Web API (as `user`), a SOAP envelope or, with `via: 'portal'`,
//                                                  of the portal Web API, as the visitor or, with `anonymous`,
//                                                  signed out -> its answer and theirs, a portal's with its
//                                                  annotations; <id 1> is the first id the service made in the answers
//                                                  so far
//   { lane: 'request', method, path, body, signedIn } one page request -> status, and what kind of error page it is
//   { lane: 'answer', path }                        one read of one row, or with a count, through the portal Web API ->
//                                                  status, error, counts and the row or rows
//   { lane: 'record', path, columns, anonymous }    one read of one row through the portal Web API -> status, error and
//                                                  those columns
//   { lane: 'create', path, body, table }           one create through the portal Web API, whose body has a name of its own
//                                                  -> its answer and how many rows of the table have that name
//   { lane: 'list', page }                          the data request of the list on that page -> whether the visitor may
//                                                  see it, and the names of the recording's rows
//   { lane: 'write', method, path, body, row }      one write through the portal Web API -> its answer, and whether that
//                                                  row holds the sent text (PATCH) or exists (POST)
//   { lane: 'grid', page, query, grid, request }    the data request of a page's list or of its subgrid number `grid`, with
//                                                  the sort, search and paging of `request` -> counts and whole rows
//   { lane: 'shown', joined, … }                    the same request -> counts, the name and the joined column `joined` of
//                                                  every row, and the first row up to that column
//   { lane: 'assessed', … }                         the same request -> counts, whole rows and the rights and states that the
//                                                  rows report, or that the page has no such grid
//   { lane: 'owner', privileges, method, body }     one create or, on a row of the member, update of the Dataverse Web API
//                                                  by a member of a team who holds, like the team, one role with exactly
//                                                  those privileges -> status, error with what is lacking, and the
//                                                  owner and creator of the row
//   { lane: 'lookup', via, privileges, message, before, sent, name } the same member creates a row or updates one whose
//                                                  lookup holds the parent `before`, over the Web API or through the
//                                                  organization service of a plug-in; `sent` is the parent, null, or
//                                                  absent when only the name is sent -> error with what is lacking, and
//                                                  the parent the row holds afterwards
//   { lane: 'reference-name', via, before, envelope | message + row | method + path + body, reads } a row, created with
//                                                  `before` when that is there (or one for each entry of a list), whose
//                                                  lookup is written with a reference that names some table, by one SOAP
//                                                  Execute, by the organization service of a plug-in or by a bind of the
//                                                  Dataverse Web API -> its fault, what an upsert created, what a plug-in
//                                                  reads back, and what each row of `reads` holds over the Web API,
//                                                  $expand and a FetchXML join of each table; <administrator> and <team>
//                                                  are the caller and the default team, which holds no role
// A case may name the parent and child tables' permissions (`family`), the visitor's web roles (`roles`) and the rows of
// the later recording (`named`). `anonymous` sends the request of the lanes `page`, `rows` and `answer` without a
// sign-in.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { xmlInfoset } from './adapters/xml-infoset.mjs';
import { openUpstreamSite, registerReferenceApis, upstreamId } from './upstream-fixture-site.mjs';
import { sendBind } from './upstream-bind-site.mjs';
import { refusalState, resetRefusals } from './upstream-refusal-site.mjs';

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

/** The same without the counts, for the recordings that kept only the rows. */
export function projectRows(status, body) {
  const { error, rows } = projectRead(status, body);
  return error ? { status, error } : { status, error, rows };
}

/** One row of the portal Web API with the columns that were asked for. */
export function projectRecord(status, body, columns) {
  const error = errorOf(body);
  if (error) return { status, error };
  return { status, error, row: Object.fromEntries(columns.map((column) => [column, body[column] ?? null])) };
}
/** The data request of a list; the recorded table held rows of other recordings too, so only `ctso up` names count. */
export const projectList = (status, denied, names) => ({
  status,
  denied,
  names: names.filter((name) => name.startsWith('ctso up ')),
});

/** A refusal of the member's write: its code, and the privilege or right its text names. */
export function projectLack({ code, message }) {
  const lacks = /is missing (prv\w+) privilege|does not have (\w+) right/.exec(message);
  return { code, lacks: lacks?.[1] ?? lacks?.[2] ?? null };
}
/**
 * One write by the member of the `owner` lane; `names` holds the name of each principal's id. The texts of the refusals
 * count roles and privileges of the whole organization, so only the privilege or right they name is kept.
 */
export function projectOwned(status, body, names) {
  if (body?.error) return { status, error: projectLack(body.error) };
  return { status, error: null, owner: names[body._ownerid_value], createdby: names[body._createdby_value] };
}

/** One whole answer of the portal Web API; the site's origin and the numbers of row and metadata versions are named. */
export function projectPortalAnswer(status, body) {
  const error = errorOf(body);
  if (error) return { status, error };
  const text = JSON.stringify(body)
    .replace(/https?:\/\/[^/"]+(?=\/_api\/)/g, '<origin>')
    .replace(/W\/\\"\d+\\"/g, '<version>')
    .replace(/(globalmetadataversion":")\d+/, '$1<version>');
  return { status, error: null, body: JSON.parse(text) };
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
// A fault that names the written row ends with its id, which differs in every run.
export function projectNamedWrite(status, body) {
  const answer = projectWrite(status, body);
  if (answer.error)
    answer.error.message = answer.error.message.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '<row>');
  return answer;
}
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

/** The counts and rows of a grid's data request; a row's own id differs in every run, and its columns keep their order. */
export const projectGridRows = (status, body) => ({
  status,
  itemCount: body?.ItemCount ?? null,
  pageCount: body?.PageCount ?? null,
  pageNumber: body?.PageNumber ?? null,
  moreRecords: body?.MoreRecords ?? null,
  rows:
    body?.Records?.map((record) => ({
      entity: record.EntityName,
      columns: record.Attributes.map(({ Name, Type, DisplayValue }) => [
        Name,
        Type,
        DisplayValue === record.Id ? '<id>' : DisplayValue,
      ]),
    })) ?? null,
});

/**
 * What the page of a list shows: each row's own name and the joined one, and the first row of the data request up to the
 * joined column, where the recorder cut the answer off.
 */
const projectShownRows = (status, body, joined) => {
  const { itemCount, moreRecords, rows } = projectGridRows(status, body);
  const valueOf = ({ columns }, name) => columns.find(([own]) => own === name)?.[2] ?? null;
  const upTo = ({ entity, columns }) => {
    const last = columns.findIndex(([name]) => name === joined);
    return { entity, columns: last < 0 ? columns : columns.slice(0, last + 1) };
  };
  return {
    status,
    itemCount,
    moreRecords,
    shown: rows?.map((row) => [valueOf(row, 'ctso_name'), valueOf(row, joined)]) ?? null,
    first: rows?.length ? upTo(rows[0]) : null,
  };
};

// The probe plug-in answered each row as its code and name; a column the entity does not hold is absent.
const sdkRow = ({ attributes }) => ({
  code: attributes.ctso_code ?? null,
  ...(Object.hasOwn(attributes, 'ctso_name') ? { name: attributes.ctso_name } : {}),
});

const attributeOf = (markup, name) =>
  new RegExp(`\\s${name}="([^"]*)"`).exec(markup)?.[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&') ?? null;

const PRINTED = /<pre id="recorded">([\s\S]*?)<\/pre>/;

/** What the records of a grid's answer say about the visitor's rights and the state of the row, each combination once. */
const assessments = (records) => [
  ...new Set(
    records.map(({ CanRead, CanWrite, CanDelete, CanAppend, CanAppendTo, StateCode, StatusCode }) =>
      JSON.stringify({ CanRead, CanWrite, CanDelete, CanAppend, CanAppendTo, StateCode, StatusCode }),
    ),
  ),
];

/** The data request of the list or subgrid number `grid` on a page, or null when `optional` and the page has no such grid. */
async function gridAnswer(site, input, optional = false) {
  const { text } = await site.page(input.page, input.query);
  const holder = [...text.matchAll(/<div[^>]*\sdata-view-layouts="[^>]*>/g)][input.grid]?.[0] ?? '';
  if (!holder && optional) return null;
  const [layout] = JSON.parse(Buffer.from(attributeOf(holder, 'data-view-layouts') ?? '', 'base64').toString());
  const owner = attributeOf(holder, 'data-ref-entity');
  return site.portal('POST', attributeOf(holder, 'data-get-url'), {
    base64SecureConfiguration: layout.Base64SecureConfiguration,
    ...input.request,
    ...(owner ? { entityName: owner, entityId: attributeOf(holder, 'data-ref-id') } : {}),
  });
}

const lanes = {
  async page(site, input) {
    if (site.written.get(input.page) !== input.source) {
      const file = path.join(site.directory, `${input.page}.webtemplate.source.html`);
      await fs.writeFile(file, `<pre id="recorded">${input.source}</pre>`);
      await site.app.reload();
      site.written.set(input.page, input.source);
    }
    const { status, text } = await site.page(input.page, input.query, { anonymous: input.anonymous === true });
    if (status !== 200) return { status };
    // An address the page printed starts with the site's origin.
    const printed = (PRINTED.exec(text)?.[1] ?? text).replaceAll(site.app.url, '<origin>');
    return { status, parts: labelledParts(printed) };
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
  async shown(site, input) {
    const { status, body } = await gridAnswer(site, input);
    return projectShownRows(status, body, input.joined);
  },
  async grid(site, input) {
    const { status, body } = await gridAnswer(site, input);
    return projectGridRows(status, body);
  },
  async assessed(site, input) {
    const answer = await gridAnswer(site, input, true);
    if (!answer) return { grid: false };
    const { status, body } = answer;
    return {
      ...projectGridRows(status, body),
      assessed: assessments(body?.Records ?? []).map((text) => JSON.parse(text)),
    };
  },
  async portal(site, input) {
    const { status, body } = await site.portal('GET', input.path);
    return projectRead(status, body);
  },
  async rows(site, input) {
    const { status, body } = await site.portal('GET', input.path, undefined, { anonymous: input.anonymous === true });
    return projectRows(status, body);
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

const CHILD = upstreamId(45),
  CHILD_PARENT = upstreamId(34);
/** The SOAP answer: the Execute result's infoset, or the fault's error code and message. */
export function projectSoap(status, xml) {
  const fault = /<ErrorCode>(-?\d+)<\/ErrorCode>/.exec(xml);
  if (fault)
    return { status, fault: { code: Number(fault[1]), message: /<Message>([\s\S]*?)<\/Message>/.exec(xml)?.[1] } };
  const [envelope] = xmlInfoset(xml).children;
  return { status, result: envelope.children[0].children[0] };
}
/**
 * A SOAP answer whose result holds other answers. A fault keeps its type, code, message and the index of the request
 * that failed; a fault inside a result keeps its code and message (the rest names servers, times and call stacks), and
 * the organization's version number, which every service update changes, is written as 9.2.
 */
export function projectNested(status, xml) {
  const answer = projectSoap(status, reducedFaults(xml));
  if (!/<(?:\w+:)?OrganizationServiceFault[\s>]/.test(xml)) return answer;
  return {
    status,
    fault: {
      type: /<OrganizationServiceFault[^>]*\si:type="([^"]*)"/.exec(xml)?.[1] ?? null,
      code: Number(/<ErrorCode>(-?\d+)</.exec(xml)?.[1]),
      message: /<Message>([^<]*)</.exec(xml)?.[1] ?? null,
      index: Number(/FaultedRequestIndex>(\d+)</.exec(xml)?.[1] ?? NaN),
    },
  };
}
const reducedFaults = (xml) =>
  xml.replace(/>\d+\.\d+\.\d+\.\d+</g, '>9.2<').replace(/<(\w+:)Fault>([\s\S]*?)<\/\1Fault>/g, (_, prefix, body) => {
    const kept = ['ErrorCode', 'Message'].map(
      (name) => new RegExp(`<(?:\\w+:)?${name}>[^<]*</(?:\\w+:)?${name}>`).exec(body)?.[0] ?? '',
    );
    return `<${prefix}Fault>${kept.join('')}</${prefix}Fault>`;
  });
/** A whole JSON answer, with the address of the service left out. */
export const projectAnswer = (status, text) => ({
  status,
  body: text ? JSON.parse(text.replaceAll(/https?:\/\/[^/"]+\/api\/data\/v9\.2\//g, '<service root>/')) : null,
});
/** The rights one principal has on a row, or the error. */
export const projectAccess = (status, body) => ({ ...projectWrite(status, body), rights: body?.AccessRights ?? null });
/** A page answer: its status and, when it failed, its type, title and whether it is the site's own page. */
export const projectRequest = (status, contentType, html) =>
  status === 500 ? { status, contentType, title: /<title>([^<]*)/i.exec(html)?.[1].trim() ?? null } : { status };
// The time a service stamped and the number in an email's tracking token differ in every run.
const unstamped = (value) =>
  JSON.parse(
    JSON.stringify(value)
      .replace(/"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z"/g, '"<time>"')
      .replace(/CRM:\d{7}/g, 'CRM:<number>'),
  );
const withoutAnnotations = (value) => {
  if (Array.isArray(value)) return value.map(withoutAnnotations);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => !name.includes('@'))
      .map(([name, item]) => [name, withoutAnnotations(item)]),
  );
};
/**
 * One answer of a sequence: its error, or its body without annotations; a download's body is its text. Of the rows of an
 * answer a step may compare some columns (`columns`), the names of all (`names`) or their number (`count`).
 */
export function projectStep({ envelope, via, columns, names, count }, status, text) {
  if (envelope) return unstamped(projectSoap(status, text));
  if (via === 'portal') return projectPortalStep(status, text);
  let body = text || null;
  try {
    body = JSON.parse(text);
  } catch {
    // An empty answer or the text of a file.
  }
  if (body?.error) return { ...projectWrite(status, body), body: null };
  body = withoutAnnotations(body);
  if (columns)
    body.value = body.value.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([name]) => columns.includes(name))),
    );
  if (names) body.value = body.value.map((row) => Object.keys(row).sort());
  if (count) body = { rows: body.value.length };
  return { status, error: null, body: unstamped(body) };
}
// The whole answer of the portal, its error too; a download's body is its text.
function projectPortalStep(status, text) {
  let body = text || null;
  try {
    body = JSON.parse(text);
  } catch {
    // An empty answer or the text of a file.
  }
  return body?.error ? { status, error: body.error } : projectPortalAnswer(status, body);
}
const IDS = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
/** Names the ids the service made <id 1>, <id 2>, … as they appear; `made` keeps them for the sequence. */
export const nameIds = (value, made) =>
  JSON.parse(
    JSON.stringify(value).replace(IDS, (id) => {
      if (/^(?:c5c5c5c5|00000000)-/.test(id)) return id;
      if (!made.includes(id)) made.push(id);
      return `<id ${made.indexOf(id) + 1}>`;
    }),
  );
/**
 * The fault of a write with a reference, or null. The version and timestamp of the metadata cache differ in every run, and
 * so does the order of the attribute names in a refusal that lists them, which are sorted here. The refusal of an owner
 * without the read privilege counts the privileges of the whole organization: only its start and the privilege are kept.
 */
export const projectReferenceFault = (error) =>
  error && {
    code: error.code,
    message: error.message
      .replace(/ with version \d+ and timestamp \d+/, ' with version <n> and timestamp <n>')
      .replace(/(?<=AttributeNames= ).*/, (names) => names.split(', ').sort().join(', '))
      .replace(/(?<=Principal team \(Id=[^,]*, type=9, teamType=0).*(?=, is missing prv)/, ', …)')
      .replace(/(?<=, is missing prv\w+ privilege) .*/s, ' …'),
  };
/** The refusal of a bind over the Web API: the first line of its text, as the service's own stack follows it. */
export const projectReferenceBind = (status, body) => ({
  status,
  fault: body?.error ? { code: body.error.code, message: body.error.message.split(/\r?\n/)[0] } : null,
});
/** The fault of a SOAP answer, with the position of the request that failed in a transaction. */
export function projectReferenceAnswer(status, xml) {
  if (!/<(?:\w+:)?ErrorCode>/.test(xml)) {
    const created = [...xml.matchAll(/key>RecordCreated<\/[^>]*><[^>]*>(true|false)</g)].map(([, value]) => value);
    return { status, fault: null, ...(created.length ? { created } : {}) };
  }
  const { fault } = projectNested(status, xml);
  const code = `0x${(fault.code >>> 0).toString(16)}`;
  return { status, fault: { ...projectReferenceFault({ ...fault, code }), index: fault.index } };
}
/** A lookup column in a Web API row, without the name of a user. */
export function projectReferenceColumn(body, column) {
  const value = `_${column}_value`;
  return {
    id: body[value],
    table: body[`${value}@Microsoft.Dynamics.CRM.lookuplogicalname`] ?? null,
    navigation: body[`${value}@Microsoft.Dynamics.CRM.associatednavigationproperty`] ?? null,
    ...(column === 'ownerid' ? {} : { name: body[`${value}@OData.Community.Display.V1.FormattedValue`] ?? null }),
  };
}
/** The row an $expand answers, by its key; null for none. */
export const projectReferenceExpand = (status, body, navigation, key) =>
  status === 200 ? (body[navigation]?.[key] ?? null) : projectWrite(status, body);
/** The SDK references a RetrieveMultiple answers in `column`, one for each row. */
export function projectReferenceJoin(status, xml, column) {
  const answer = projectReferenceAnswer(status, xml);
  if (answer.fault) return answer;
  return [...xml.matchAll(/<(?:\w+:)?Entity>([\s\S]*?)<\/(?:\w+:)?Entity>/g)].map(([, entity]) => {
    const value = new RegExp(`key>${column}</\\w+:key><[^>]*EntityReference"[^>]*>([\\s\\S]*?)</\\w+:value>`).exec(
      entity,
    )?.[1];
    const part = (name) => new RegExp(`<(?:\\w+:)?${name}>([^<]*)<`).exec(value ?? '')?.[1] ?? null;
    return { id: part('Id'), table: part('LogicalName'), ...(column === 'ownerid' ? {} : { name: part('Name') }) };
  });
}
export const projectChild = (body) => ({
  name: body.ctso_name,
  code: body.ctso_code,
  ...('statecode' in body ? { statecode: body.statecode, statuscode: body.statuscode } : {}),
});

Object.assign(lanes, {
  async 'update-child'(site, input) {
    // Without `before` the row does not exist yet.
    const id = input.before ? CHILD : randomUUID(),
      target = `ctso_upchildren(${id})`;
    if (input.before)
      await site.organization('PATCH', target, { body: { ...input.before, statecode: 0, statuscode: 1 } });
    const message = input.message ?? 'UpdateMultiple';
    const sent = await site.organization('POST', `ctso_upchildren/Microsoft.Dynamics.CRM.${message}`, {
      body: {
        Targets: input.targets.map((values) => ({
          '@odata.type': 'Microsoft.Dynamics.CRM.ctso_upchild',
          ctso_upchildid: id,
          ...values,
        })),
      },
    });
    const after = await site.organization('GET', `${target}?$select=${input.columns}`);
    return {
      ...projectNamedWrite(sent.status, sent.body),
      row: after.status === 404 ? null : projectChild(after.body),
    };
  },
  async ref(site, input) {
    const target = `ctso_upchildren(${CHILD})`;
    await site.organization('PATCH', target, {
      body: { 'ctso_parent@odata.bind': `/ctso_upparents(${CHILD_PARENT})` },
    });
    const sent = await site.portal('PUT', `/_api/${target}/ctso_parent/$ref`, {
      '@odata.id': site.app.url + input.target,
    });
    const after = await site.organization('GET', `${target}?$select=_ctso_parent_value`);
    return { ...projectWrite(sent.status, sent.body), parent: after.body._ctso_parent_value };
  },
  async refusal(site, input) {
    await resetRefusals(site.organization, site.app.dataverse.origin);
    const before = await refusalState(site.organization);
    const [target, body] = [input.path, input.body].map(
      (value) => value && JSON.parse(JSON.stringify(value).replaceAll('<origin>', site.app.url)),
    );
    const sent = await site.portal(input.method, target, body);
    const after = await refusalState(site.organization);
    return {
      status: sent.status,
      error: sent.body?.error ?? null,
      changed: JSON.stringify(after) !== JSON.stringify(before),
      after,
    };
  },
  'bind-rights': sendBind,
  async message(site, input) {
    const { status, body } = await site.organization(input.method, input.path, { body: input.body });
    return projectWrite(status, body);
  },
  async soap(site, input) {
    const { table } = input;
    const set = table === 'ctso_upchild' ? 'ctso_upchildren' : `${table}s`;
    for (const { id, name } of input.rows ?? [])
      await site.organization('POST', set, { body: { [`${table}id`]: id, ctso_name: name } });
    try {
      const { status, text } = await site.soap(input.envelope);
      const answer = projectSoap(status, text);
      if (input.request !== 'DeleteMultiple') return answer;
      const left = await site.organization('GET', `${set}?$select=ctso_name&$filter=startswith(ctso_name,'soap')`);
      return { ...answer, left: left.body.value.map((row) => row.ctso_name).sort() };
    } finally {
      for (const id of input.ids ?? []) await site.organization('DELETE', `${set}(${id})`);
    }
  },
  async nested(site, input) {
    const { status, text } = await site.soap(input.envelope);
    return projectNested(status, text);
  },
  async sequence(site, input) {
    const made = [];
    let deltaLink;
    const fill = (text) =>
      text
        .replaceAll('<administrator>', site.administrator())
        .replaceAll('<now>', new Date().toISOString())
        .replaceAll('<delta link>', deltaLink)
        .replace(/<id (\d+)>/g, (_, n) => made[n - 1]);
    const answerTo = (step) => {
      const { method, path: target, body, file, headers, user } = step;
      if (step.envelope) return site.soap(fill(step.envelope));
      const sent = body && JSON.parse(fill(JSON.stringify(body)));
      if (step.via === 'portal') return site.portal(method, fill(target), sent, { anonymous: step.anonymous });
      return site.organization(method, fill(target), {
        ...(sent ? { body: sent } : {}),
        ...(file ? { rawBody: file.text } : {}),
        user,
        headers: file ? { 'content-type': 'application/octet-stream', 'x-ms-file-name': file.name } : (headers ?? {}),
      });
    };
    const send = async (step) => {
      const { status, text } = await answerTo(step);
      deltaLink = /"@odata\.deltaLink":"[^"]*\/v9\.2\/([^"]*)"/.exec(text)?.[1] ?? deltaLink;
      return nameIds(projectStep(step, status, text), made);
    };
    for (const step of input.before) {
      const { status, error } = await send(step);
      if (status >= 400) throw new Error(`${step.method} ${step.path} answered HTTP ${status}: ${error.message}`);
    }
    const answer = await send(input.request);
    // A job the request queued has run.
    await site.app.settle();
    const after = [];
    for (const step of input.after) after.push(await send(step));
    return { ...answer, after };
  },
  async owner(site, input) {
    const { member, team, holds } = await (site.principals ??= openPrincipals(site));
    await holds('systemusers', member, 'systemuserroles_association', input.privileges.member);
    await holds('teams', team, 'teamroles_association', input.privileges.team);
    const owned = { 'ownerid@odata.bind': `/systemusers(${member})` };
    const create = async (set, idColumn, id) => {
      const body = { [idColumn]: id, ctso_name: 'owned', ...owned };
      const { status, text } = await site.organization('POST', set, { body });
      if (status >= 400) throw new Error(`${set} answered HTTP ${status}: ${text}`);
      return id;
    };
    const parent = await create('ctso_upparents', 'ctso_upparentid', randomUUID());
    const ids = { member, team, administrator: site.administrator(), parent };
    const body = JSON.parse(JSON.stringify(input.body).replace(/<(\w+)>/g, (_, name) => ids[name]));
    const target =
      input.method === 'PATCH'
        ? `ctso_upchildren(${await create('ctso_upchildren', 'ctso_upchildid', randomUUID())})`
        : 'ctso_upchildren';
    const sent = await site.organization(input.method, target, {
      user: 'member',
      body,
      headers: { prefer: 'return=representation' },
    });
    return projectOwned(
      sent.status,
      sent.body,
      Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, name])),
    );
  },
  async lookup(site, input) {
    const { member, team, holds } = await (site.principals ??= openPrincipals(site));
    await holds('systemusers', member, 'systemuserroles_association', input.privileges.member);
    await holds('teams', team, 'teamroles_association', input.privileges.team);
    const asAdministrator = async (set, body) => {
      const owned = { ...body, 'ownerid@odata.bind': `/systemusers(${member})` };
      const { status, text } = await site.organization('POST', set, { body: owned });
      if (status >= 400) throw new Error(`${set} answered HTTP ${status}: ${text}`);
    };
    const parents = { first: randomUUID(), second: randomUUID() };
    const id = randomUUID();
    const bound = (name) => ({ 'ctso_parent@odata.bind': name && `/ctso_upparents(${parents[name]})` });
    for (const [name, parent] of Object.entries(parents))
      await asAdministrator('ctso_upparents', { ctso_upparentid: parent, ctso_name: name });
    if (input.message === 'Update')
      await asAdministrator('ctso_upchildren', {
        ctso_upchildid: id,
        ctso_name: 'before',
        ...(input.before ? bound(input.before) : {}),
      });
    const named = input.name ? { ctso_name: input.name } : {};
    let error;
    if (input.via === 'plugin') {
      const parent = input.sent && { $type: 'EntityReference', logicalName: 'ctso_upparent', id: parents[input.sent] };
      const attributes = { ...named, ...('sent' in input ? { ctso_parent: parent } : {}) };
      const row = { $type: 'Entity', logicalName: 'ctso_upchild', id, attributes };
      ({ error } = await site.sdk(input.message, [row], { user: 'member' }));
    } else {
      const created = input.message === 'Create';
      const { body } = await site.organization(
        created ? 'POST' : 'PATCH',
        created ? 'ctso_upchildren' : `ctso_upchildren(${id})`,
        {
          user: 'member',
          body: { ...(created ? { ctso_upchildid: id } : {}), ...named, ...('sent' in input ? bound(input.sent) : {}) },
        },
      );
      error = body?.error;
    }
    const { status, body } = await site.organization('GET', `ctso_upchildren(${id})?$select=_ctso_parent_value`);
    const held = Object.keys(parents).find((name) => parents[name] === body?._ctso_parent_value) ?? null;
    return { error: error ? projectLack(error) : null, row: status === 404 ? null : { parent: held } };
  },
  async 'reference-name'(site, input) {
    const principals = { '<administrator>': site.administrator(), '<team>': site.team() };
    const replaced = (value, pairs) =>
      JSON.parse(pairs.reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(value)));
    const sent = (value) => replaced(value, Object.entries(principals));
    const named = (value) =>
      replaced(
        value,
        Object.entries(principals).map(([name, id]) => [id, name]),
      );
    for (const body of [input.before ?? []].flat()) {
      const { status, text } = await site.organization('POST', 'ctso_uplrows', { body });
      if (status >= 400) throw new Error(`ctso_uplrows answered HTTP ${status}: ${text}`);
    }
    let answer;
    if (input.via === 'plugin') {
      const [{ column }] = input.reads;
      const { [column]: reference, ...values } = sent(input.row.attributes);
      const attributes = { ...values, [column]: { $type: 'EntityReference', ...reference } };
      const { error } = await site.sdk(input.message, [{ ...input.row, $type: 'Entity', attributes }]);
      const columns = { $type: 'ColumnSet', allColumns: false, columns: [column] };
      const read = error ? null : await site.sdk('Retrieve', ['ctso_uplrow', input.row.id, columns]);
      const { logicalName: table, id, name } = read?.value.attributes[column] ?? {};
      const retrieved = read && { id, table, ...(column === 'ownerid' ? {} : { name }) };
      answer = { fault: projectReferenceFault(error), retrieved };
    } else if (input.via === 'webapi') {
      const { status, body } = await site.organization(input.method, input.path, {
        body: input.body,
        headers: input.method === 'PATCH' ? { 'if-match': '*' } : {},
      });
      answer = projectReferenceBind(status, body);
    } else {
      const { status, text } = await site.soap(input.envelope.replaceAll('&lt;team&gt;', principals['<team>']));
      answer = projectReferenceAnswer(status, text);
    }
    const rows = [];
    for (const { id, column, expands, joins } of input.reads) {
      const target = `ctso_uplrows(${id})?$select=ctso_name`;
      const read = await site.organization('GET', `${target},_${column}_value`);
      if (read.status === 404) {
        rows.push(null);
        continue;
      }
      const row = { value: projectReferenceColumn(read.body, column), expands: {}, joins: {} };
      for (const [navigation, key] of Object.entries(expands)) {
        const { status, body } = await site.organization('GET', `${target}&$expand=${navigation}`);
        row.expands[navigation] = projectReferenceExpand(status, body, navigation, key);
      }
      for (const [table, envelope] of Object.entries(joins)) {
        const { status, text } = await site.soap(envelope);
        row.joins[table] = projectReferenceJoin(status, text, column);
      }
      rows.push(row);
    }
    return named({ ...answer, rows });
  },
  async access(site, input) {
    const { status, body } = await site.organization(
      'GET',
      input.path.replace('<administrator>', site.administrator()),
    );
    return projectAccess(status, body);
  },
  async reference(site, input) {
    site.references ??= registerReferenceApis(site.organization);
    await site.references;
    const { status, text } = await site.organization('POST', input.api, {
      body: { Id: input.id },
      headers: { prefer: '', ...input.headers },
    });
    return projectAnswer(status, text);
  },
  async answer(site, input) {
    const { status, body } = await site.portal('GET', input.path, undefined, { anonymous: input.anonymous === true });
    return projectPortalAnswer(status, body);
  },
  async record(site, input) {
    const { status, body } = await site.portal('GET', input.path, undefined, { anonymous: input.anonymous === true });
    return projectRecord(status, body, input.columns);
  },
  async create(site, input) {
    const { status, body } = await site.portal('POST', input.path, input.body);
    const named = `${input.table}s?$select=ctso_name&$filter=ctso_name eq '${input.body.ctso_name}'`;
    const made = (await site.organization('GET', named)).body.value;
    // The other cases of the site do not see the row.
    for (const row of made) await site.organization('DELETE', `${input.table}s(${row[`${input.table}id`]})`);
    return { ...projectWrite(status, body), made: made.length };
  },
  async list(site, input) {
    const { text } = await site.page(input.page);
    const holder = /<div[^>]*\sdata-view-layouts="[^>]*>/.exec(text)?.[0] ?? '';
    const [layout] = JSON.parse(Buffer.from(attributeOf(holder, 'data-view-layouts') ?? '', 'base64').toString());
    const { status, body } = await site.portal('POST', attributeOf(holder, 'data-get-url'), {
      base64SecureConfiguration: layout.Base64SecureConfiguration,
      sortExpression: 'ctso_name ASC',
      search: '',
      page: 1,
      pageSize: 10,
      pagingCookie: '',
      filter: null,
      metaFilter: null,
      nlSearchFilter: null,
      timezoneOffset: 0,
      customParameters: [],
    });
    const nameOf = (record) => record.Attributes.find((column) => column.Name === 'ctso_name').DisplayValue;
    return projectList(status, body?.AccessDenied === true, body?.Records?.map(nameOf) ?? []);
  },
  async write(site, input) {
    const sent = await site.portal(input.method, input.path, input.body);
    const { status, body } = await site.organization('GET', input.row);
    const created = input.method === 'POST';
    const stored =
      status === 200 && (created || Object.entries(input.body).every(([name, value]) => body[name] === value));
    // The next create finds no such row.
    if (created && stored) await site.organization('DELETE', input.row);
    return { ...projectWrite(sent.status, sent.body), stored };
  },
  async request(site, input) {
    const response = await fetch(site.app.url + input.path, {
      method: input.method,
      redirect: 'manual',
      headers: {
        accept: 'text/html',
        ...(input.signedIn ? { cookie: site.cookie } : {}),
        ...(input.body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
      },
      body: input.body,
    });
    return projectRequest(response.status, response.headers.get('content-type'), await response.text());
  },
});

/**
 * The member and team of the lanes `owner` and `lookup`; `holds` leaves a principal one role with exactly the named
 * privileges, or no role when none is named.
 */
async function openPrincipals(site) {
  const call = async (method, target, body) => {
    const headers = { prefer: 'return=representation' };
    const { status, text } = await site.organization(method, target, { body, headers });
    if (status >= 400) throw new Error(`${method} ${target} answered HTTP ${status}: ${text}`);
    return text ? JSON.parse(text) : null;
  };
  const [root] = (await call('GET', 'businessunits?$select=businessunitid&$filter=parentbusinessunitid eq null')).value;
  const unit = { 'businessunitid@odata.bind': `/businessunits(${root.businessunitid})` };
  const { teamid: team } = await call('POST', 'teams', { name: 'Invented team', teamtype: 0, ...unit });
  const member = site.member();
  await call('POST', `teams(${team})/Microsoft.Dynamics.CRM.AddMembersTeam`, {
    Members: [{ '@odata.type': 'Microsoft.Dynamics.CRM.systemuser', systemuserid: member }],
  });
  const made = new Map();
  const roleWith = async (privileges) => {
    const { roleid } = await call('POST', 'roles', { name: `Invented role ${made.size}`, ...unit });
    const Privileges = [];
    for (const [name, Depth] of privileges.map((item) => item.split(':'))) {
      const [found] = (await call('GET', `privileges?$select=privilegeid&$filter=name eq '${name}'`)).value;
      Privileges.push({ PrivilegeId: found.privilegeid, Depth, BusinessUnitId: root.businessunitid });
    }
    await call('POST', `roles(${roleid})/Microsoft.Dynamics.CRM.AddPrivilegesRole`, { Privileges });
    return roleid;
  };
  const holds = async (set, id, association, privileges) => {
    const key = JSON.stringify([set, privileges]);
    if (privileges.length && !made.has(key)) made.set(key, await roleWith(privileges));
    const held = (await call('GET', `${set}(${id})/${association}?$select=roleid`)).value.map((role) => role.roleid);
    for (const role of held.filter((role) => role !== made.get(key)))
      await call('DELETE', `${set}(${id})/${association}(${role})/$ref`);
    if (made.has(key) && !held.includes(made.get(key)))
      await call('POST', `${set}(${id})/${association}/$ref`, {
        '@odata.id': `${site.app.dataverse.origin}/api/data/v9.2/roles(${made.get(key)})`,
      });
  };
  return { member, team, holds };
}

/** One session for a case file: a site per distinct settings, opened when a case first needs it. */
export function openUpstreamReplay() {
  const sites = new Map();
  return {
    async run(input) {
      const { observed, settings = {}, family, dataModel, roles, named } = input;
      const references = input.lane === 'reference';
      const principals = ['owner', 'lookup'].includes(input.lane);
      const key = JSON.stringify([observed, settings, family, dataModel, roles, named, references, principals]);
      if (!sites.has(key)) {
        // The recorded pages of these suites; each case writes its own template into its page.
        const pages = Object.fromEntries(RECORDED_PAGES.map((name) => [name, '']));
        const site = { observed, settings, pages, family, dataModel, roles, named, references, principals };
        // `written` holds the source each page has, so that a case with the same one needs no reload.
        sites.set(key, { ...(await openUpstreamSite(site)), written: new Map() });
      }
      return lanes[input.lane](sites.get(key), input);
    },
    async close() {
      for (const site of sites.values()) await site.close();
    },
  };
}
const RECORDED_PAGES = [
  // One page for each way of writing the value, which spares a reload for each case.
  ...[...'abcdefghijklmn'].map((letter) => `ctso-up-conditions-${letter}`),
  'ctso-up-view-liquid',
  'ctso-up-encoding',
  'ctso-up-condition',
  'ctso-up-filters',
  'ctso-up-compare',
  'ctso-up-nulls',
  'ctso-up-rawlt',
  'ctso-up-orders',
  'ctso-up-orders-customer',
  'ctso-up-direct',
  'ctso-up-joined',
  'ctso-up-areas',
  'ctso-up-below',
  'ctso-up-joins',
  'ctso-up-secret',
  'ctso-up-text',
  'ctso-up-unclosed',
  'ctso-up-more',
  'ctso-up-last',
  'ctso-up-formats',
];
