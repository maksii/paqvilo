import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory, ownedFixture, removeFixtureDirectory } from '../../testing/owned-fixture.mjs';
import { startDataverseApi } from '../../lib/dataverse-api.mjs';
import { inventedSecret } from './signed-in-dataverse.mjs';
import { withTestSigningKey } from './simulator-signing-key.mjs';

// The server's modules load with the first simulator: a test that takes only the files or names of this fixture starts none.
const createSimulator = async (options) => (await import('../../api.mjs')).createSimulator(options);

// One invented organization behind two listeners, and random reads and writes of several users, for the tests that compare
// the answers of a faster way to read with those of the plain one.
export const APP = '55555555-5555-4555-8555-5555555555c1';
const ROOT = 'Contoso Root';
export const TABLES = ['x_site', 'x_job'];
export const rowId = (table, n) =>
  `${String(table + 1).padStart(8, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const unitId = (n) => `bbbbbbbb-0000-4000-8000-00000000000${n}`;
export const ROWS = 260;

export function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n) => Math.floor(next() * n);
  return { next, below, of: (list) => list[below(list.length)] };
}

// Two tables with a lookup between them and one role per access depth.
export async function writeSolution(folder, more = {}) {
  const attribute = ([name, type, extra = '']) =>
    `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName>${extra}</attribute>`;
  const label = (text) => `<labels><label description="${text}" languagecode="1033" /></labels>`;
  const kinds = `<optionset><OptionSetType>picklist</OptionSetType><options>${[1, 2, 3].map((n) => `<option value="${n}">${label(`Kind ${n}`)}</option>`).join('')}</options></optionset>`;
  const columns = [
    ['x_name', 'nvarchar', '<MaxLength>200</MaxLength><DisplayMask>PrimaryName|ValidForForm</DisplayMask>'],
    ['x_note', 'nvarchar', '<MaxLength>200</MaxLength>'],
    ['x_kind', 'picklist', kinds],
    ['x_count', 'int'],
    ['x_when', 'datetime'],
    ['ownerid', 'owner'],
    ['owningbusinessunit', 'lookup'],
    ['createdon', 'datetime'],
    ['modifiedon', 'datetime'],
  ];
  const files = {
    'Other/Solution.xml': `<ImportExportXml><SolutionManifest><UniqueName>ContosoReads</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><RootComponents>${TABLES.map((t) => `<RootComponent type="1" schemaName="${t}" behavior="0"/>`).join('')}</RootComponents></SolutionManifest></ImportExportXml>`,
    'Other/Relationships/all.xml':
      '<EntityRelationships><EntityRelationship Name="x_job_site"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>x_job</ReferencingEntityName><ReferencedEntityName>x_site</ReferencedEntityName><ReferencingAttributeName>x_siteid</ReferencingAttributeName><EntityRelationshipRoles><EntityRelationshipRole><NavigationPropertyName>x_siteid</NavigationPropertyName><RelationshipRoleType>1</RelationshipRoleType></EntityRelationshipRole><EntityRelationshipRole><NavigationPropertyName>x_job_site</NavigationPropertyName><RelationshipRoleType>0</RelationshipRoleType></EntityRelationshipRole></EntityRelationshipRoles></EntityRelationship></EntityRelationships>',
  };
  for (const table of TABLES) {
    const own = table === 'x_job' ? [...columns, ['x_siteid', 'lookup']] : columns;
    files[`Entities/${table}/Entity.xml`] =
      `<Entity><Name>${table}</Name><EntityInfo><entity Name="${table}"><EntitySetName>${table}s</EntitySetName><PrimaryIdAttribute>${table}id</PrimaryIdAttribute><PrimaryNameAttribute>x_name</PrimaryNameAttribute><OwnershipTypeMask>UserOwned</OwnershipTypeMask><attributes>${[[`${table}id`, 'primarykey'], ...own].map(attribute).join('')}</attributes></entity></EntityInfo></Entity>`;
  }
  for (const [n, level] of ['Global', 'Deep', 'Local', 'Basic'].entries()) {
    const privileges = TABLES.flatMap((table) =>
      ['Read', 'Create', 'Write', 'Append', 'AppendTo', 'Delete', 'Assign', 'Share'].map(
        (verb) => `<RolePrivilege name="prv${verb}${table}" level="${level}" />`,
      ),
    );
    files[`Roles/Reader${n}.xml`] =
      `<Role id="{b0b0b0b0-0000-4000-8000-00000000000${n}}" name="Reader ${n}"><RolePrivileges>${privileges.join('')}</RolePrivileges></Role>`;
  }
  for (const [name, content] of Object.entries({ ...files, ...more })) {
    const file = path.join(folder, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
}

function seed(store, people) {
  const { tables } = store.state,
    root = tables.businessunit[0],
    idOf = (value) => value?.id ?? value,
    reference = (logical_name, id, name) => ({ id, logical_name, name }),
    random0 = random(3);
  for (const [n, parent] of [
    [1, idOf(root.businessunitid)],
    [2, unitId(1)],
  ])
    tables.businessunit.push({
      ...root,
      businessunitid: unitId(n),
      name: `Unit ${n}`,
      parentbusinessunitid: reference('businessunit', parent, ROOT),
    });
  const unitOf = (n) => (n % 3 === 0 ? idOf(root.businessunitid) : unitId(n % 3));
  for (const [n, person] of people.entries()) person.businessunitid = reference('businessunit', unitOf(n), `Unit ${n}`);
  let version = store.state.rowVersion ?? 1000;
  for (const [index, table] of TABLES.entries())
    tables[table] = Array.from({ length: ROWS }, (_, n) => {
      const owner = random0.below(people.length),
        when = new Date(Date.UTC(2026, 0, 1) + n * 7_654_321).toISOString().slice(0, 19) + 'Z';
      return {
        [`${table}id`]: rowId(index, n),
        x_name: `${['Alpha', "O'Brien", 'co-op', 'straße', 'Zürich'][n % 5]} ${n}`,
        x_note: n % 4 ? `Note ${n % 17}` : null,
        x_kind: 1 + (n % 3),
        x_count: random0.below(500),
        x_when: when,
        statecode: n % 6 ? 0 : 1,
        statuscode: n % 6 ? 1 : 2,
        ownerid: reference('systemuser', people[owner].systemuserid, people[owner].fullname),
        owningbusinessunit: reference('businessunit', unitOf(owner), 'Unit'),
        createdon: when,
        modifiedon: when,
        versionnumber: ++version,
        ...(table === 'x_job' ? { x_siteid: reference('x_site', rowId(0, n % 40), `Site ${n % 40}`) } : {}),
      };
    });
  store.state.rowVersion = version;
}

/**
 * One organization behind two listeners: `kept` has the settings of `dataverse` (kept answers unless it names others),
 * `plain` reads everything anew in this thread. `files`: more files of the Solution; `options` are more options of the
 * simulator.
 */
export async function twoListeners(t, name, dataverse = { readCache: true }, { files = {}, ...options } = {}) {
  const secret = `PAQ_READS_SECRET_${process.pid}_${name}`;
  inventedSecret(t, secret);
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-reads-'));
  ownedFixture(t).remove(() => removeFixtureDirectory(directory));
  await writeSolution(path.join(directory, 'solution'), files);
  const users = Array.from({ length: 6 }, (_, n) => ({
    domainname: `reader${n}@contoso.example`,
    fullname: `Reader ${n}`,
    roles: [`Reader ${n % 4}`, 'Basic User'],
  }));
  const clock = { offset: 0, now: () => Date.now() + clock.offset };
  const simulator = await createSimulator(
    withTestSigningKey({
      runtime: { kind: 'dataverse-api' },
      solutionRoots: [path.join(directory, 'solution')],
      projectRoot: directory,
      stateFile: path.join(directory, 'state', 'state.json'),
      // The commits of a large state are journaled; a small one is journaled here too.
      persistence: { journalThresholdBytes: 0 },
      port: 0,
      watch: false,
      clock,
      ...options,
      dataverse: {
        enabled: true,
        port: 0,
        tds: { enabled: false },
        ...dataverse,
        users,
        applications: [
          { appId: APP, displayName: 'Contoso', secretEnvironmentVariable: secret, roles: ['System Administrator'] },
        ],
      },
    }),
  );
  ownedFixture(t).add(() => simulator.close());
  const { store, dataverse: kept } = simulator;
  const people = users.map(({ domainname }) =>
    store.state.tables.systemuser.find((row) => row.domainname === domainname),
  );
  await store.transact(() => seed(store, people));
  const { organization } = kept;
  const plain = await startDataverseApi({
    store,
    organization: { ...organization, settings: { ...organization.settings, readCache: false, readWorkers: 0 } },
  });
  ownedFixture(t).add(() => plain.close());
  const agent = new http.Agent({ keepAlive: true });
  ownedFixture(t).add(() => agent.destroy());
  const tokens = new Map();
  const tokenOf = (listener, user) => {
    // A clock that was moved ends the tokens of the time before.
    const key = `${listener.origin}|${user}|${clock.offset}`;
    if (!tokens.has(key))
      tokens.set(
        key,
        listener.issueAccessToken({
          origin: listener.origin,
          appId: APP,
          audience: listener.origin,
          user: user === null ? null : people[user],
        }),
      );
    return tokens.get(key);
  };
  const call = (listener, user, method, url, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request(
        `${listener.origin}/api/data/v9.2/${url.replaceAll(' ', '%20')}`,
        {
          method,
          agent,
          headers: {
            authorization: `Bearer ${tokenOf(listener, user)}`,
            ...(body && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}),
            ...headers,
          },
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () =>
            resolve({ status: response.statusCode, raw: response.rawHeaders, text: Buffer.concat(chunks).toString() }),
          );
        },
      );
      request.on('error', reject);
      request.end(body && typeof body !== 'string' ? JSON.stringify(body) : body);
    });
  return { simulator, store, kept, plain, people, call, clock };
}

const withoutAddress = (text) => text.replace(/http:\/\/(?:127\.0\.0\.1|localhost):\d+/g, 'http://listener');
const PER_REQUEST = /^(?:date|req_id|x-ms-service-request-id|x-ms-ratelimit-.*|x-trace-id|x-sim-.*)$/i;
/** An answer without what differs between any two requests: ids, times, remaining limits and the port of the listener. */
export function comparable(answer) {
  const headers = [];
  for (let n = 0; n < answer.raw.length; n += 2)
    headers.push(`${answer.raw[n]}: ${PER_REQUEST.test(answer.raw[n]) ? '' : withoutAddress(answer.raw[n + 1])}`);
  return {
    status: answer.status,
    headers: headers.filter((line) => !/^content-length:/i.test(line)),
    text: withoutAddress(answer.text).replace(/(ApiActivityIdKey":")[\da-f-]+/, '$1'),
  };
}

export const xml = (text) => encodeURIComponent(text);
// Reads of a few values each, so that they come again.
export function readOf(r) {
  const table = r.of(TABLES),
    index = TABLES.indexOf(table),
    id = rowId(index, r.below(12));
  return r.of([
    () =>
      `${table}s?$select=x_name,x_kind,_ownerid_value&$filter=x_kind eq ${1 + r.below(3)}&$orderby=x_name&$count=true`,
    () =>
      `${table}s?$filter=contains(x_note,'${r.below(9)}') and statecode eq ${r.below(2)}&$orderby=x_when desc&$top=7`,
    () =>
      `x_jobs?$select=x_name&$expand=x_siteid($select=x_name,x_kind)&$filter=x_siteid/x_kind eq ${1 + r.below(3)}&$top=9`,
    () =>
      `x_sites(${rowId(0, r.below(12))})?$select=x_name&$expand=x_job_site($select=x_name,x_count;$orderby=x_count)`,
    () => `${table}s(${id})`,
    () => `${table}s(${id})?$select=x_when,modifiedon,x_note`,
    () => `x_jobs?$filter=x_when gt 2026-01-${String(2 + r.below(8)).padStart(2, '0')}T00:00:00Z&$select=x_when&$top=5`,
    () => `x_jobs?$apply=groupby((x_kind),aggregate(x_count with sum as total))`,
    () =>
      `x_jobs?$filter=Microsoft.Dynamics.CRM.In(PropertyName='x_kind',PropertyValues=['1','${2 + r.below(2)}'])&$top=4`,
    () =>
      `x_jobs?$filter=Microsoft.Dynamics.CRM.LastXDays(PropertyName='x_when',PropertyValue=${300 + r.below(3)})&$top=4`,
    () =>
      `x_jobs?fetchXml=${xml(`<fetch top="9"><entity name="x_job"><attribute name="x_name"/><attribute name="ownerid"/><filter><condition attribute="x_kind" operator="eq" value="${1 + r.below(3)}"/></filter><order attribute="x_name"/><link-entity name="x_site" from="x_siteid" to="x_siteid" alias="s"><attribute name="x_name"/></link-entity></entity></fetch>`)}`,
    () =>
      `x_jobs?fetchXml=${xml(`<fetch top="9"><entity name="x_job"><attribute name="x_name"/><filter><condition attribute="x_when" operator="last-x-months" value="${1 + r.below(24)}"/></filter></entity></fetch>`)}`,
    () => `systemusers?$select=fullname&$orderby=fullname`,
    () => `teams?$select=name&$orderby=name`,
    () => `x_jobs?$filter=nothing eq ${r.below(2)}`,
    () => `x_jobs(${rowId(1, 9000 + r.below(2))})`,
  ])();
}
export const HEADERS = [
  {},
  { prefer: 'odata.include-annotations="*"' },
  { prefer: 'odata.include-annotations="*",odata.maxpagesize=5' },
  { accept: 'application/json;odata.metadata=full' },
  { accept: 'application/json;odata.metadata=none' },
  { 'odata-maxversion': '4.01' },
  { 'accept-encoding': 'identity', consistency: 'Strong' },
];

// Every kind of change an answer follows. Each one goes through the listener that keeps answers or beside both.
export function writeOf(r, { people, store, clock }) {
  const table = r.of(TABLES),
    row = `${table}s(${rowId(TABLES.indexOf(table), r.below(12))})`,
    person = r.of(people),
    user = `systemusers(${person.systemuserid})`,
    role = `roles(b0b0b0b0-0000-4000-8000-00000000000${r.below(4)})`;
  return r.of([
    () => ['PATCH', row, { x_note: `Note ${r.below(99)}`, x_kind: 1 + r.below(3) }],
    () => ['PATCH', row, { x_name: `Renamed ${r.below(99)}`, 'ownerid@odata.bind': `/${user}` }],
    () => ['POST', `${table}s`, { x_name: `New ${r.below(99)}`, x_kind: 1, x_count: r.below(500) }],
    () => ['DELETE', `${table}s(${rowId(TABLES.indexOf(table), 12 + r.below(ROWS - 12))})`],
    () => [
      'PATCH',
      `x_jobs(${rowId(1, r.below(12))})`,
      { 'x_siteid@odata.bind': `/x_sites(${rowId(0, r.below(12))})` },
    ],
    () => [
      'POST',
      r.of(['GrantAccess', 'RevokeAccess', 'ModifyAccess']),
      {
        Target: {
          '@odata.type': `Microsoft.Dynamics.CRM.${table}`,
          [`${table}id`]: rowId(TABLES.indexOf(table), r.below(12)),
        },
        PrincipalAccess: {
          Principal: { '@odata.type': 'Microsoft.Dynamics.CRM.systemuser', systemuserid: person.systemuserid },
          AccessMask: 'ReadAccess',
        },
        Revokee: { '@odata.type': 'Microsoft.Dynamics.CRM.systemuser', systemuserid: person.systemuserid },
      },
    ],
    () => [
      'POST',
      `${user}/systemuserroles_association/$ref`,
      { '@odata.id': `http://localhost/api/data/v9.2/${role}` },
    ],
    () => ['DELETE', `${user}/systemuserroles_association(${role.slice(6, -1)})/$ref`],
    // A change set that fails: its first write is undone.
    () => ['batch', row],
    // What the administration writes: a state change that names no table.
    () => ['state', () => store.transact(() => (store.state.settings.currencySymbol = r.of(['$', '€', 'kr'])))],
    () => ['state', async () => (clock.offset = r.below(3) * 86_400_000)],
  ])();
}
export function batchOf(row, origin) {
  const part = (id, method, url, body) =>
    `--cs\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${id}\r\n\r\n${method} ${origin}/api/data/v9.2/${url} HTTP/1.1\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n`;
  return `--b\r\nContent-Type: multipart/mixed; boundary=cs\r\n\r\n${part(1, 'PATCH', row, { x_note: 'never stored', x_count: 1 })}${part(2, 'PATCH', row, { x_kind: 'no number' })}--cs--\r\n--b--\r\n`;
}
