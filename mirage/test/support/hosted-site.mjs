// A small invented site with a hosted environment of the enhanced data model, for paqvilo mirage capture-configuration and
// compare-hosted. The organisation answers in this process, as the request context of a signed-in browser does.
import { selection } from '../../compare-profiles.mjs';
import { captureConfiguration, captureData } from '../../lib/hosted-capture.mjs';
import { COMPONENT_TYPE_OF_KIND } from '../../lib/portal-component-types.mjs';
import { contosoCatalogue, smallPortal } from '../../../test/helpers/small-portal.mjs';

const SITE = '11111111-1111-4111-8111-111111111111';
/** The ID of the home page, here and on the hosted site. */
export const HOME = '44444444-4444-4444-8444-444444444444';
/** The signed-in person. */
export const USER = '99999999-9999-4999-8999-999999999999';
const ORIGIN = 'https://organisation.example.test';
export const recordId = (number) => `22222222-2222-4222-8222-${String(number).padStart(12, '0')}`;

const definition = ({ name, type = 100000000 }) =>
  `<environmentvariabledefinition schemaname="${name}"><displayname default="${name}"/><type>${type}</type></environmentvariabledefinition>`;

/**
 * The answer about a table of `data`, or undefined: its definition, the tables that its lookups can name, or its rows.
 * `data` maps a logical name to { set, id, name, columns: { column: type or attribute }, targets, formats, rows, status,
 * aggregate }. Rows come in pages with a count, which ends at 5,000 as in Dataverse. `aggregate` is the code with which the
 * organisation refuses to count them all. `definedSet` is the name of the set in the definition, when rows are under another.
 */
function dataAnswer(url, data) {
  const resource = decodeURIComponent(url.pathname.split('/api/data/v9.2/')[1]);
  const defined = /^EntityDefinitions\(LogicalName='(\w+)'\)(?:\/Attributes\/Microsoft\.Dynamics\.CRM\.(\w+))?$/.exec(
    resource,
  );
  if (defined) {
    const table = data[defined[1]];
    if (!table) return null;
    if (defined[2] === 'StringAttributeMetadata')
      return {
        value: Object.entries(table.columns).map(([name]) => ({
          LogicalName: name,
          Format: 'Text',
          FormatName: { Value: table.formats?.[name] ?? 'Text' },
        })),
      };
    if (defined[2])
      return { value: Object.entries(table.targets ?? {}).map(([name, to]) => ({ LogicalName: name, Targets: to })) };
    return {
      EntitySetName: table.definedSet === undefined ? table.set : table.definedSet,
      PrimaryIdAttribute: table.id,
      PrimaryNameAttribute: table.name,
      Attributes: Object.entries({ [table.id]: 'Uniqueidentifier', ...table.columns }).map(([name, type]) => ({
        LogicalName: name,
        IsSecured: false,
        ...(typeof type === 'string' ? { AttributeType: type } : type),
      })),
    };
  }
  const table = Object.values(data).find(({ set }) => set === resource);
  return table && rowsAnswer(url, table);
}

const PAGE = 500;
const MAX_COUNT = 5000;
function rowsAnswer(url, { rows, aggregate }) {
  const given = url.searchParams;
  if (given.has('$apply')) return aggregate ? { error: { code: aggregate } } : { value: [{ total: rows.length }] };
  const from = Number(given.get('$skiptoken') ?? 0);
  const next = new URL(url);
  next.searchParams.set('$skiptoken', from + PAGE);
  return {
    ...(given.get('$count') === 'true' && {
      '@odata.count': Math.min(rows.length, MAX_COUNT),
      '@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded': rows.length > MAX_COUNT,
    }),
    value: rows.slice(from, from + PAGE),
    ...(from + PAGE < rows.length && { '@odata.nextLink': next.href }),
  };
}

function statusOf(body) {
  if (!body) return 404;
  // A missing right is 403, as recorded.
  if (body.error?.code === '0x80040220') return 403;
  return body.error ? 400 : 200;
}

const STANDARD_SETS = {
  adx_webpages: 'webpage',
  adx_webfiles: 'webfile',
  adx_contentsnippets: 'contentsnippet',
  adx_webtemplates: 'webtemplate',
  adx_sitesettings: 'sitesetting',
  adx_webpageaccesscontrolrules: 'webpageaccesscontrolrule',
  adx_webroles: 'webrole',
  adx_websiteaccesses: 'websiteaccess',
  adx_sitemarkers: 'sitemarker',
  adx_entitypermissions: 'tablepermission',
};
const LOOKUP =
  /^(?:pageid|webpageid|parentpageid|rootwebpageid|pagetemplateid|publishingstateid|parententitypermission)$/;
const MANY = /_(webrole|publishingstate)$/;

/** The name of a privilege: those of the standard tables have a capital letter, as recorded (prvReadAdx_websiteaccess). */
const privilegeName = (type, table) => `prv${type}${table.replace(/^adx_/, 'Adx_')}`;

/**
 * The answer about the right of the person to read a table, or undefined: `depth` is that of the privilege, and null
 * refuses the question.
 */
export function privilegeAnswer(url, depth) {
  const resource = decodeURIComponent(url.pathname.split('/api/data/v9.2/')[1]);
  const table = /^EntityDefinitions\(LogicalName='((?:adx_|powerpage|environmentvariable)\w+)'\)$/.exec(resource)?.[1];
  if (table)
    return {
      LogicalName: table,
      Privileges: ['Create', 'Read'].map((type) => ({ Name: privilegeName(type, table), PrivilegeType: type })),
    };
  const asked =
    /^systemusers\((.+)\)\/Microsoft\.Dynamics\.CRM\.RetrieveUserPrivilegeByPrivilegeName\(PrivilegeName='(\w+)'\)$/;
  const [, user, name] = asked.exec(resource) ?? [];
  if (!name) return undefined;
  if (/^prv[A-Z][a-z]+adx_/.test(name)) return { error: { code: '0x80040203' } };
  if (user !== USER || !name.startsWith('prvRead') || depth === null) return { error: { code: '0x80040220' } };
  return { RolePrivileges: depth ? [{ Depth: depth, PrivilegeName: name }] : [] };
}

/** The refusal of a request without the right to read a table, as recorded with other IDs and names. */
const missingRead = (table) => ({
  error: {
    code: '0x80040220',
    message: `Principal user (Id=${USER}, type=8, roleCount=4, accessMode='4 Non-interactive', businessUnitId=${USER}), is missing ${privilegeName('Read', table)} privilege (Id=${USER}) on OTC=11282 for entity '${table}' (LocalizedName='Sample'). context.Caller=${USER}. Consider adding missed privilege to one of the principal (user/team) roles.`,
  },
});

/**
 * The answer of an organisation with the standard data model, or undefined. `unknown` names the relationships that it does
 * not have, and `unreadable` the table that the person has no right to read: a request that expands it is refused too.
 */
function standardAnswer(url, records, { unknown = [], unreadable }) {
  const resource = decodeURIComponent(url.pathname.split('/').at(-1));
  if (resource === `adx_websites(${SITE})`) return { adx_websiteid: SITE, adx_name: 'Contoso' };
  if (resource.startsWith('powerpage')) return null;
  const kind = STANDARD_SETS[resource];
  if (!kind) return undefined;
  const expanded = (url.searchParams.get('$expand') ?? '').split(',').filter(Boolean);
  const links = new Map(expanded.map((link) => /^(\w+)\(\$select=(\w+)\)$/.exec(link).slice(1)));
  if (unknown.some((name) => links.has(name))) return { error: { code: '0x0' } };
  if (unreadable && [`adx_${kind}id`, ...links.values()].includes(`${unreadable}id`)) return missingRead(unreadable);
  const rows = records.filter((record) => record[0] === kind);
  return { value: rows.map((record) => standardRow(record, links)) };
}

function standardRow([kind, id, name, fields, { statecode = 0, languageId } = {}], links) {
  const own = Object.entries(fields).flatMap(([key, value]) => {
    const column = key.startsWith('adx_') ? key : `adx_${key}`;
    if (LOOKUP.test(key)) return [[`_${column}_value`, value]];
    if (!MANY.test(key)) return [[column, value]];
    return [];
  });
  // Linked records come only when they are asked for, and an empty list does too. Each has a next link, which means nothing.
  const linked = [...links].flatMap(([name, linkedId]) => [
    [name, (fields[name] ?? []).map((value) => ({ '@odata.etag': 'W/"1"', [linkedId]: value }))],
    [`${name}@odata.nextLink`, `${ORIGIN}/api/data/v9.2/adx_any(${id})/${name}?$select=${linkedId}`],
  ]);
  const isPermission = kind === 'tablepermission';
  return {
    [isPermission ? 'adx_entitypermissionid' : `adx_${kind}id`]: id,
    [isPermission ? 'adx_entityname' : 'adx_name']: name,
    statecode,
    ...(languageId ? { [`_adx_${kind}languageid_value`]: languageId } : {}),
    ...Object.fromEntries([...own, ...linked]),
  };
}

const withHome = (records) =>
  records.some(([, id]) => id === HOME) ? records : [['webpage', HOME, 'Home', {}], ...records];

/** The answer to a GET request, or null: `records` are [kind, id, name, fields, { statecode, languageId }], `variables` are { name, type, hosted, defaultValue }, `hosted` null without a row for the value. */
function answer(url, { records, variables, domain, website, data, standard, depth }) {
  const right = privilegeAnswer(url, depth);
  if (right !== undefined) return right;
  const own = standard ? standardAnswer(url, withHome(records), standard) : undefined;
  if (own !== undefined) return own;
  const known = dataAnswer(url, data);
  if (known !== undefined) return known;
  const set = url.pathname.split('/').at(-1);
  const filter = url.searchParams.get('$filter') ?? '';
  if (set === 'WhoAmI') return { UserId: USER };
  if (set === `systemusers(${USER})`) return { fullname: 'Sample Reader' };
  if (set === `powerpagesites(${website})`)
    return { powerpagesiteid: website, name: 'Contoso', primarydomainname: domain ?? null };
  if (set === 'powerpagesites' || set === 'adx_websites') return { value: [] };
  if (set === 'environmentvariabledefinitions')
    return {
      value: variables
        .filter(({ name, hosted }) => hosted !== undefined && filter.includes(`'${name}'`))
        .map(({ name, type = 100000000, hosted, defaultValue }) => ({
          schemaname: name,
          type,
          ...(defaultValue === undefined ? {} : { defaultvalue: defaultValue }),
          environmentvariabledefinition_environmentvariablevalue: hosted === null ? [] : [{ value: hosted }],
        })),
    };
  if (set !== 'powerpagecomponents') return null;
  const type = Number(/powerpagecomponenttype eq (\d+)/.exec(filter)?.[1]);
  return {
    value: withHome(records)
      .filter(([kind]) => COMPONENT_TYPE_OF_KIND[kind] === type)
      .map(([kind, id, name, fields, { statecode = 0, languageId = null } = {}]) => ({
        powerpagecomponentid: id,
        name,
        statecode,
        // A text is content that is no JSON.
        content: typeof fields === 'string' ? fields : JSON.stringify(fields),
        _powerpagesitelanguageid_value: languageId,
        type: COMPONENT_TYPE_OF_KIND[kind],
      })),
  };
}

/**
 * The site: `records` and `variables` of its hosted environment, `domain` that the website states, its ID `website`, `mirage` settings
 * and `environments` of the catalogue. `standard` gives the organisation the standard data model (standardAnswer) and `depth` is how far
 * the person may read (privilegeAnswer). `data` are its tables (dataAnswer). `capture()` and `captureData()` read the
 * environment (`env`, else dev) and take `website` as --website, `compare(...args)` and `compareData(...args)` run compare-hosted and compare-data with --json, and
 * `requests` are those that were sent.
 */
export function hostedSite(
  t,
  {
    records = [],
    variables = [],
    data = {},
    domain,
    website = SITE,
    mirage = {},
    environments,
    standard,
    depth = 'Global',
  } = {},
) {
  const requests = [];
  const portal = smallPortal(t, {
    catalogue: contosoCatalogue(
      {
        port: 0,
        solutionRoots: ['solution'],
        deploymentProfiles: { default: 'dev', profiles: { dev: { pages: { source: 'deployment-profiles/dev.yml' } } } },
        ...mirage,
      },
      environments ?? { dev: 'https://dev.example.test' },
    ),
  });
  portal.write('portal/deployment-profiles/dev.yml', {});
  portal.write(
    'solution/Other/Solution.xml',
    '<ImportExportXml><SolutionManifest><UniqueName>Sample</UniqueName></SolutionManifest></ImportExportXml>',
  );
  for (const variable of variables.filter(({ declared }) => declared !== false))
    portal.write(
      `solution/environmentvariabledefinitions/${variable.name}/environmentvariabledefinition.xml`,
      definition(variable),
    );
  const read = (use) =>
    use({
      fetch: async (address, options) => {
        const url = new URL(address);
        requests.push({ method: options.method, url });
        const refused = Object.values(data).find(({ set, status }) => status && url.pathname.endsWith(`/${set}`));
        const body = refused ? null : answer(url, { records, variables, domain, website, data, standard, depth });
        return {
          status: () => refused?.status ?? statusOf(body),
          headers: () => ({ 'content-type': 'application/json' }),
          body: async () => Buffer.from(JSON.stringify(body ?? { error: {} })),
        };
      },
    });
  const capturing =
    (take) =>
    async ({ env = 'dev', website: named, ...options } = {}) => {
      const config = portal.file('paqvilo.config.yml');
      const values = { config, site: 'contoso', env, organisation: ORIGIN, website: named };
      return take(await selection(values), values, read, options);
    };
  const capture = capturing(captureConfiguration);
  const compare = async (...args) => {
    const result = await portal.hosted('mirage', 'compare-hosted', '--env', 'dev', ...args, '--json');
    return { ...result, comparison: JSON.parse(result.stdout).comparisons?.[0] };
  };
  const compareData = async (...args) => {
    const result = await portal.hosted('mirage', 'compare-data', '--env', 'dev', ...args, '--json');
    return { ...result, comparison: JSON.parse(result.stdout) };
  };
  return { ...portal, capture, compare, captureData: capturing(captureData), compareData, requests };
}
