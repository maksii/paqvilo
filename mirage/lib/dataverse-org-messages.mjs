import { stripTrailingCharacter } from './text-scanning.mjs';
import { argsOf, readMessageRecords, tablePrivilegeCheck, refId, ref } from './dataverse-message-context.mjs';
import { organizationRecord } from './organization-context.mjs';
// Simulated Dataverse organization, environment variable, license and deployment messages, through the registered operations.
// Each answers from the store (organization row, solution, systemuser, workflow, environmentvariabledefinition and
// environmentvariablevalue) or from a fixed stand-in where the simulator has no such fact.
// SetFeatureStatus is an internal-only message: registered with its native signature.
// Not registered here: Validate (no documented contract).
import { DataError } from './data-error.mjs';
import { invalidOrganizationSetting, settingsOf, writtenSettings } from './organization-settings.mjs';
import { wrongOrganizationSetting } from './platform-settings.mjs';
import { serializeXml } from './solution-xml.mjs';
import { relationshipsOf, standardTableDef } from './dataverse-standard.mjs';
import { objectTypeCode } from './dataverse-metadata.mjs';
import { ACCESS_MODE, isInteractiveUser, ownerColumns, uuidV5 } from './dataverse-security.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { webServerPage } from './dataverse-request-path.mjs';
import { parseEntityReference } from './data.mjs';
import { registerInternalMessage } from './dataverse-addon-common.mjs';
import { hasInvalidSecretValue } from './secret-reference.mjs';
import { payloadFault } from './dataverse-payload-reader.mjs';

const TIMELINE_ROLLUP = new Set(['account', 'contact', 'opportunity', 'lead']);
const ENV_DEFINITION = 'environmentvariabledefinition';
const ENV_VALUE = 'environmentvariablevalue';
// Environment variable types (UpsertEnvironmentVariable Type): String, Integer, Boolean, JSON, Data Source, Secret.
const ENV_TYPES = new Set([100000000, 100000001, 100000002, 100000003, 100000004, 100000005]);
// The only documented secret store for UpsertEnvironmentVariable: 0, KeyVault.
const KEY_VAULT = 0;
const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
// The simulator has no instance type, license, sku or storage model; these are fixed stand-ins.
const INSTANCE_TYPE_DEVELOPER = 'Developer'; // the OrganizationType member, serialized by name
const DEPLOYMENT_LICENSE_TYPE = 'Trial';
const LIMITS = {
  MaxNumberOfActiveUsers: 1000,
  MaxNumberOfNonInteractiveUsers: 1000,
  MaxNumberOfCustomEntities: 1000,
  MaxNumberOfPublishedWorkflows: 1000,
  MaxStorage: 10240,
};

const key = (value) => String(value ?? '').toLowerCase();
const sameId = (a, b) => key(a) === key(b);
const tableOf = (store, logical) => (store.state.tables[logical] ??= []);
// Function parameters arrive as c.params and action parameters as the body; a SOAP call carries both.
// Refusal wording is a guess; 0x80040203 (InvalidArgument) is the default code for a rejected argument.
const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode: '0x80040217' });
// A refusal that the Dataverse connector of a flow gets as an answer (connector-runtime.mjs).
const connectorRefusal = (message, innerCode = '0x80040216') =>
  new DataError(message, 400, 'InvalidRequest', { innerCode, connectorAnswer: true });
// One text for a secret that is disabled, missing or not readable for the caller, and for a variable without a value.
const unreadableSecret = () => connectorRefusal('Error occurred while reading secret. See server logs for details.');
const secretVariableName = (name) => {
  if (name === '') throw connectorRefusal('Expected non-empty string.', '0x80040203');
  if (name === null)
    throw payloadFault(
      "Microsoft.OData.ODataException: A null value was found for the property named 'EnvironmentVariableName', which has the expected type 'Edm.String[Nullable=False]'. The expected type 'Edm.String[Nullable=False]' does not allow null values.",
      { position: 'operation', reason: 'null-value', connectorAnswer: true },
    );
  return requiredText(name, 'EnvironmentVariableName');
};
const requiredText = (value, name) => {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${name} is required.`);
  return value;
};
const integerOf = (value, name) => {
  const number = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isInteger(number))
    throw invalid(`${name} must be an integer.`);
  return number;
};

// Dataverse-only state (settings, the encryption key) lives under store.state.dataverse; no portal path reads it.
const dv = (store) => (store.state.dataverse ??= {});
const ADMIN = 'System Administrator';
const given = (value) => value !== undefined && value !== null && value !== '';
const GUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const orgIdOf = (store) => organizationRecord(store)?.organizationid ?? ZERO_GUID;
const TIME = (value) => new Date(value).getTime();
// The primary-key row of a table, or null.
const rowNamed = (store, logical, id) => tableOf(store, logical).find((r) => sameId(r[`${logical}id`], id)) ?? null;
const fieldsOf = (values) =>
  Object.fromEntries(Object.entries(values).filter(([field]) => !field.startsWith('@odata.')));

// settingdefinition datatype and overridablelevel values (assumed, not documented).
const DATATYPE = { Number: 0, String: 1, Boolean: 2 };
const LEVEL = { AppAndOrganization: 0, OrganizationOnly: 1, AppOnly: 2 };
const SETTING_DETAIL = `<ComplexType Name="SettingDetail"><Property Name="Name" Type="Edm.String" Unicode="false" /><Property Name="Value" Type="Edm.String" Unicode="false" /><Property Name="DataType" Type="Edm.Int32" /></ComplexType>`;
const settingNotFound = (name) =>
  new DataError(`settingdefinition With Name = ${name} Does Not Exist`, 404, 'NotFound', { innerCode: '0x80040217' });
const appNotFound = (name) =>
  new DataError(`appmodule With UniqueName = ${name} Does Not Exist`, 404, 'NotFound', { innerCode: '0x80040217' });
// ponytail: definitions come from the host or tests (dv(store).settingDefinitions). Reading them from a solution export needs
// dataverse-settings.mjs and solution parsing.
const definitionOf = (store, name) => dv(store).settingDefinitions?.[key(name)] ?? null;
const appOf = (store, name) => tableOf(store, 'appmodule').find((a) => sameId(a.uniquename, name)) ?? null;
const settingValues = (store) => (dv(store).settingValues ??= { environment: {}, app: {} });
const levelOf = (def) => def.overridablelevel ?? LEVEL.AppAndOrganization; // the default for a definition without a level is a guess

// The value RetrieveSetting reports: a non-overridable setting has its default; otherwise the app value (AppAndOrganization,
// AppOnly) then the environment value (AppAndOrganization, OrganizationOnly), else the default. appName is null without an app.
function settingValueOf(store, def, appName) {
  const values = settingValues(store);
  const name = key(def.uniquename);
  const appValue = appName ? values.app[`${key(appName)}|${name}`] : undefined;
  const envValue = values.environment[name];
  const level = levelOf(def);
  let stored;
  if (def.isoverridable === false) stored = undefined;
  else if (level === LEVEL.OrganizationOnly) stored = envValue;
  else if (level === LEVEL.AppOnly) stored = appValue;
  else stored = appValue !== undefined ? appValue : envValue;
  return stored ?? def.defaultvalue ?? null;
}

// The stored form of a value for its datatype. Booleans are stored lowercase; anything else for a number or boolean is refused.
function settingTextOf(def, value) {
  if (def.datatype === DATATYPE.Number) {
    if (value.trim() !== '' && Number.isFinite(Number(value))) return value;
    throw invalid('Value does not match the setting data type.');
  }
  if (def.datatype === DATATYPE.Boolean) {
    if (/^(true|false)$/i.test(value)) return value.toLowerCase();
    throw invalid('Value does not match the setting data type.');
  }
  return value;
}

// The encryption key: the stored one, else a deterministic stand-in (the platform generates a random passphrase).
// The key is never logged.
const encryptionKeyOf = (store) => dv(store).dataEncryptionKey ?? uuidV5(orgIdOf(store), 'dataencryptionkey');

// The record an entity-reference parameter names: an @odata.id string or object, or a typed object. Returns { logical, id }.
function referenceOf(store, value, name) {
  const refused = () => invalid(`The ${name} parameter is not an entity reference.`, '0x80048d19');
  if (value && typeof value === 'object' && value['@odata.id'] === undefined) {
    const logical = /\.(\w+)$/.exec(String(value['@odata.type'] ?? ''))?.[1] ?? null;
    if (!logical) throw refused();
    const mapping = store.resolveMapping(logical);
    if (value[mapping.idColumn] == null) throw refused();
    return { logical: mapping.logicalName, id: String(value[mapping.idColumn]) };
  }
  const text = value && typeof value === 'object' ? value['@odata.id'] : value;
  const ref = parseEntityReference(
    String(text ?? '')
      .trim()
      .replace(/^https?:\/\/[^/]+/i, '')
      .replace(/^\/?api\/data\/v\d+\.\d+\//i, ''),
  );
  if (!ref) throw refused();
  return { logical: store.resolveMapping(ref.set).logicalName, id: String(ref.id) };
}

// Keyword wildcards: * and % match any text; everything else is literal (case-insensitive by the caller).
const escapeText = (text) => text.replace(/[.+?^${}()|[\]\\]/g, String.raw`\$&`);
const WALL_PARAMS = [
  ['PageNumber', 'Edm.Int32'],
  ['PageSize', 'Edm.Int32'],
  ['CommentsPerPost', 'Edm.Int32'],
  ['StartDate', 'Edm.DateTimeOffset', true],
  ['EndDate', 'Edm.DateTimeOffset', true],
  ['Type', 'Edm.Int32', true],
  ['Source', 'Edm.Int32', true],
  ['SortDirection', 'Edm.Boolean', true],
  ['Keyword', 'Edm.String', true],
];

// The definition named by a schema name (case-insensitive), or null.
const definitionNamed = (store, schemaName) =>
  tableOf(store, ENV_DEFINITION).find((d) => sameId(d.schemaname, schemaName)) ?? null;
// The value row of a definition, or null. A definition has one value row whichever message wrote it; the composite data sources
// (dataverse-misc-messages.mjs) find the same row.
export const valueRowOf = (store, definitionId) =>
  store.tableRows(ENV_VALUE).find((v) => sameId(refId(v.environmentvariabledefinitionid), definitionId)) ?? null;
// The fields an UpsertEnvironmentVariable call sends: a field it leaves out keeps its stored value on an update.
function definitionFieldsOf(args, type) {
  const fields = { type };
  const put = (field, value) => {
    if (value !== undefined) fields[field] = value;
  };
  put('displayname', args.DisplayName);
  put('defaultvalue', args.DefaultValue);
  put('secretstore', args.SecretStore === undefined || args.SecretStore === null ? undefined : KEY_VAULT);
  put('parameterkey', args.ParameterKey);
  put('apiid', args.ApiId);
  return fields;
}
// The checked input of UpsertEnvironmentVariable: the schema name and the type, or the documented 400.
function upsertInputOf(args) {
  const schemaName = requiredText(args.SchemaName, 'SchemaName');
  const type = Number(args.Type);
  if (args.Type === undefined || args.Type === null || !ENV_TYPES.has(type))
    throw invalid('Type must be one of the environment variable types.');
  if (args.SecretStore !== undefined && args.SecretStore !== null && Number(args.SecretStore) !== KEY_VAULT)
    throw invalid('SecretStore must be 0, the Key Vault store.');
  return { schemaName, type };
}

// Installed sample data: the organization row names its import, or the platform's sample data import row exists (an
// organization whose sampledataimportid is the empty GUID reports installed sample data while that import is present).
const SAMPLE_IMPORT_NAME = 'Sample Data';
const isSampleImport = (row) => row.name === SAMPLE_IMPORT_NAME;
const sampleDataInstalled = (store, org) =>
  (given(org.sampledataimportid) && !sameId(org.sampledataimportid, ZERO_GUID)) ||
  tableOf(store, 'import').some(isSampleImport);
const removeSampleImports = (store) => {
  const rows = tableOf(store, 'import');
  for (let i = rows.length - 1; i >= 0; i--) if (isSampleImport(rows[i])) rows.splice(i, 1);
};

const PLATFORM_SOLUTIONS = new Set(['System', 'Active', 'Basic', 'Default']);
function organizationInfo(store) {
  const publishers = tableOf(store, 'publisher');
  return {
    InstanceType: INSTANCE_TYPE_DEVELOPER,
    SingletonScenarioName: null,
    // The layers the platform keeps for itself are not listed (live open29 plain.088).
    Solutions: tableOf(store, 'solution')
      .filter((s) => !PLATFORM_SOLUTIONS.has(s.uniquename))
      .map((s) => {
        const publisherId = refId(s.publisherid) ?? null;
        const publisher = publishers.find((p) => sameId(p.publisherid, publisherId));
        return {
          Id: refId(s.solutionid) ?? null,
          VersionNumber: s.version ?? null,
          SolutionUniqueName: s.uniquename ?? null,
          FriendlyName: s.friendlyname ?? null,
          PublisherId: publisherId,
          PublisherIdName: publisher?.friendlyname ?? null,
          PublisherUniqueName: publisher?.uniquename ?? null,
        };
      }),
  };
}

function organizationResources(store) {
  const users = tableOf(store, 'systemuser');
  // ponytail: a custom entity is a mapping the standard catalogue does not know and no dataverseOnly stand-in seeded.
  const customEntities = Object.entries(store.state.mappings).filter(
    ([logical, mapping]) => !standardTableDef(logical) && !mapping.dataverseOnly,
  ).length;
  // Each count beside its limit (live operations-functions RetrieveOrganizationResources.empty).
  return {
    CurrentNumberOfActiveUsers: users.filter(isInteractiveUser).length,
    MaxNumberOfActiveUsers: LIMITS.MaxNumberOfActiveUsers,
    CurrentNumberOfNonInteractiveUsers: users.filter((u) => u.accessmode === ACCESS_MODE.NonInteractive).length,
    MaxNumberOfNonInteractiveUsers: LIMITS.MaxNumberOfNonInteractiveUsers,
    CurrentNumberOfCustomEntities: customEntities,
    MaxNumberOfCustomEntities: LIMITS.MaxNumberOfCustomEntities,
    CurrentNumberOfPublishedWorkflows: tableOf(store, 'workflow').filter((w) => w.statecode === 1).length,
    MaxNumberOfPublishedWorkflows: LIMITS.MaxNumberOfPublishedWorkflows,
    CurrentStorage: 0, // no blob storage is modelled
    MaxStorage: LIMITS.MaxStorage,
  };
}

// CSDL for one operation. A response is a ComplexType named <Name>Response with the given properties; `extra` holds any
// other complex type it uses, so the fragment stands alone in $metadata. boundSet binds to a collection (the native `entityset`
// parameter); a param [name, type, true] is optional (the OptionalParameter annotation).
function csdlOf(
  kind,
  name,
  { bound = null, boundSet = null, params = [], returns = null, response = null, extra = '' } = {},
) {
  const tag = kind === 'action' ? 'Action' : 'Function';
  const parts = bound ? [`<Parameter Name="entity" Type="mscrm.${bound}" Nullable="false" />`] : [];
  if (boundSet) parts.push(`<Parameter Name="entityset" Type="Collection(mscrm.${boundSet})" Nullable="false" />`);
  for (const [param, type, optional] of params) {
    parts.push(
      optional
        ? `<Parameter Name="${param}" Type="${type}"><Annotation Term="Org.OData.Core.V1.OptionalParameter" /></Parameter>`
        : `<Parameter Name="${param}" Type="${type}" />`,
    );
  }
  const responseProperties = response
    ? response.map(([prop, type]) => `<Property Name="${prop}" Type="${type}" />`).join('')
    : '';
  const complex = response ? `<ComplexType Name="${name}Response">${responseProperties}</ComplexType>` : '';
  const result = response ? `mscrm.${name}Response` : returns;
  if (result) parts.push(`<ReturnType Type="${result}" Nullable="false" />`);
  const head = `<${tag} Name="${name}"${bound ? ' IsBound="true"' : ''}>`;
  return [complex, extra, `${head}\n  ${parts.join('\n  ')}\n</${tag}>`].filter(Boolean).join('\n');
}

const ORGANIZATION_TYPES = `<ComplexType Name="SolutionCt">
  <Property Name="FriendlyName" Type="Edm.String" /><Property Name="Id" Type="Edm.Guid" /><Property Name="PublisherId" Type="Edm.Guid" />
  <Property Name="PublisherIdName" Type="Edm.String" /><Property Name="PublisherUniqueName" Type="Edm.String" />
  <Property Name="SolutionUniqueName" Type="Edm.String" /><Property Name="VersionNumber" Type="Edm.String" />
</ComplexType>
<ComplexType Name="OrganizationInfo">
  <Property Name="InstanceType" Type="Edm.Int32" /><Property Name="SingletonScenarioName" Type="Edm.String" />
  <Property Name="Solutions" Type="Collection(mscrm.SolutionCt)" />
</ComplexType>`;
const RESOURCE_COUNTS = [
  'CurrentNumberOfActiveUsers',
  'CurrentNumberOfCustomEntities',
  'CurrentNumberOfNonInteractiveUsers',
  'CurrentNumberOfPublishedWorkflows',
  'CurrentStorage',
  'MaxNumberOfActiveUsers',
  'MaxNumberOfCustomEntities',
  'MaxNumberOfNonInteractiveUsers',
  'MaxNumberOfPublishedWorkflows',
  'MaxStorage',
];
const RESOURCES_TYPE = `<ComplexType Name="OrganizationResources">
  ${RESOURCE_COUNTS.map((name) => `<Property Name="${name}" Type="Edm.Int32" />`).join('\n  ')}
</ComplexType>`;
const LICENSE_TYPES = `<ComplexType Name="ServicePlan">
  <Property Name="DisplayName" Type="Edm.String" /><Property Name="Name" Type="Edm.String" /><Property Name="ServicePlanId" Type="Edm.Guid" />
</ComplexType>
<ComplexType Name="UserLicenseInfo">
  <Property Name="ServicePlans" Type="Collection(mscrm.ServicePlan)" />
</ComplexType>`;

function operations(api) {
  const { store } = api;
  // A table's object type code: the exported one, else the platform's.
  const typeCodeOf = (logical) =>
    store.state.mappings[logical]?.dataverseMetadata?.ObjectTypeCode ?? objectTypeCode(logical);
  // Every write is one isolated store transaction inside the change queue, as the other Dataverse messages write (dataverse-security-messages.mjs).
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  // The privilege the caller needs on a table (Read or Write), refused as the platform refuses it.
  const need = tablePrivilegeCheck(api);
  const respond = (c, name, payload) => ({
    status: 200,
    body: { '@odata.context': contextUrl(c.origin, c.version, `Microsoft.Dynamics.CRM.${name}Response`), ...payload },
  });
  // The privilege check and its refusal text are guesses.
  const requireAdmin = (c) => {
    if (!api.principals.roles(c.user).some((r) => r.name === ADMIN))
      throw new DataError('The caller is not a System Administrator.', 403, 'PrivilegeDenied', {
        innerCode: '0x80040220',
      });
  };
  // The Web API GET of a path as the caller reads it (row privileges, field security, lookup formatting), as the activity module does.
  const readAsCaller = (c, path, query = '') => readMessageRecords(api, c, new URL(`${c.origin}${path}${query}`));
  const authorizeRead = (c, logical, row) =>
    api.principals.authorize({
      user: c.user,
      entity: logical,
      operation: 'read',
      row,
      mapping: store.resolveMapping(logical),
    });
  // The row check of an upsert, refused with the Web API 403: write on the stored row, create when there is none.
  const authorizeUpsert = (c, logical, row) =>
    api.principals.authorize({
      user: c.user,
      entity: logical,
      operation: row ? 'write' : 'create',
      row,
      mapping: store.resolveMapping(logical),
    });
  // Creates or updates the definition of a schema name through the record layer (stamps, version, plug-in steps); returns its id.
  async function upsertDefinition(c, schemaName, definition, fields) {
    if (definition) {
      const id = definition.environmentvariabledefinitionid;
      await api.records.updateInternal(c, ENV_DEFINITION, id, fields, { authorized: true });
      return id;
    }
    const organizationId = organizationRecord(store)?.organizationid ?? ZERO_GUID;
    const id = uuidV5(organizationId, `${ENV_DEFINITION}:${schemaName.toLowerCase()}`);
    const row = { environmentvariabledefinitionid: id, schemaname: schemaName, statecode: 0, statuscode: 1, ...fields };
    await api.records.createInternal(c, ENV_DEFINITION, row, { authorized: true });
    return id;
  }
  // Creates or updates the value of a definition, one value row per definition, through the record layer.
  async function upsertValue(c, definitionId, schemaName, value) {
    const row = valueRowOf(store, definitionId);
    if (row) {
      await api.records.updateInternal(c, ENV_VALUE, row.environmentvariablevalueid, { value }, { authorized: true });
      return;
    }
    const created = {
      environmentvariablevalueid: uuidV5(definitionId, ENV_VALUE),
      environmentvariabledefinitionid: ref(ENV_DEFINITION, definitionId),
      schemaname: schemaName,
      statecode: 0,
      statuscode: 1,
      value,
    };
    await api.records.createInternal(c, ENV_VALUE, created, { authorized: true });
  }

  // The rows of a table that pass the caller's read filter; every row when the caller has no row filter there.
  const readableRows = (c, logical, rows) => {
    const readable = api.principals.readFilter({
      user: c.user,
      entity: logical,
      mapping: store.resolveMapping(logical),
    });
    return readable ? rows.filter((row) => readable(row)) : rows;
  };
  // Whether the caller may read a value row: the value table's read privilege and row filter, refused as an ordinary read is.
  const mayReadValue = (c, row) => {
    try {
      authorizeRead(c, ENV_VALUE, row);
      return true;
    } catch (error) {
      if (error.status === 403) return false;
      throw error;
    }
  };
  // The value of a single read: the default when no value row exists, else the value row once the caller may read it.
  const singleValue = (c, definition) => {
    const row = valueRowOf(store, definition.environmentvariabledefinitionid);
    if (!row) return definition.defaultvalue ?? null;
    authorizeRead(c, ENV_VALUE, row);
    return row.value ?? null;
  };

  // SharePoint: the parent of a site or location row (parentsite, or parentsiteorlocation with its logical name), or null.
  const parentOfSharePoint = (row, logical) => {
    const ref = logical === 'sharepointsite' ? row.parentsite : row.parentsiteorlocation;
    const id = refId(ref);
    if (id == null) return null;
    const parentLogical = ref?.logical_name ?? 'sharepointsite';
    const parent = rowNamed(store, parentLogical, id);
    return parent ? { row: parent, logical: parentLogical } : null;
  };
  const absoluteOf = (row, logical, depth = 0) => {
    if (depth > 32) throw invalid('The SharePoint location hierarchy is too deep.');
    if (row.absoluteurl) return row.absoluteurl;
    const parent = parentOfSharePoint(row, logical);
    if (!parent) return row.relativeurl ?? ''; // a root row with no absolute URL: assumed
    return `${stripTrailingCharacter(absoluteOf(parent.row, parent.logical, depth + 1), '/')}/${(row.relativeurl ?? '').replace(/^\/+/, '')}`;
  };
  // The site collection: the topmost sharepointsite of the row, whose absolute URL is given only when isgridpresent is true (blank otherwise).
  const siteCollectionUrl = (row, logical) => {
    let current = { row, logical };
    let site = logical === 'sharepointsite' ? current : null;
    for (let depth = 0; depth <= 32; depth++) {
      const parent = parentOfSharePoint(current.row, current.logical);
      if (!parent) break;
      current = parent;
      if (current.logical === 'sharepointsite') site = current;
    }
    return site?.row.isgridpresent === true ? absoluteOf(site.row, 'sharepointsite') : '';
  };
  const absoluteUrlOf = (logical, csdl) => ({
    name: 'RetrieveAbsoluteAndSiteCollectionUrl',
    kind: 'function',
    binding: 'entity',
    entity: logical,
    acceptsTargetReference: true,
    handle: (c) => {
      // Without a SharePoint site the platform's call to the SharePoint service fails at its gateway, whatever the row.
      // The gateway's page carries none of the service's headers but the request id.
      if (!tableOf(store, 'sharepointsite').length)
        return {
          status: 502,
          bare: true,
          unmetered: true,
          headers: {
            'content-type': 'text/html',
            'x-ms-service-request-id': c.requestId,
            'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
          },
          body: webServerPage(
            '502 - Web server received an invalid response while acting as a gateway or proxy server.',
            'There is a problem with the page you are looking for, and it cannot be displayed. When the Web server (while acting as a gateway or proxy) contacted the upstream content server, it received an invalid response from the content server.',
          ),
        };
      need(c, logical, 'Read');
      const row = rowNamed(store, logical, c.target?.id);
      if (!row) throw notFound(logical, c.target?.id);
      authorizeRead(c, logical, row);
      return respond(c, 'RetrieveAbsoluteAndSiteCollectionUrl', {
        AbsoluteUrl: absoluteOf(row, logical),
        SiteCollectionUrl: siteCollectionUrl(row, logical),
      });
    },
    csdl,
  });

  // The posts regarding the subjects, newest first (ascending with SortDirection true), paged, each with its newest comments.
  // Type is reserved: accepted and ignored. The comment shape and order and the Keyword syntax are guesses.
  const wall = (c, subjects, createdBy) => {
    const args = argsOf(c);
    const page = integerOf(args.PageNumber, 'PageNumber');
    const size = integerOf(args.PageSize, 'PageSize');
    const comments = integerOf(args.CommentsPerPost, 'CommentsPerPost');
    if (page < 1) throw invalid('PageNumber must be at least 1.');
    if (size < 1) throw invalid('PageSize must be at least 1.');
    if (comments < 0) throw invalid('CommentsPerPost must be at least 0.');
    need(c, 'post', 'Read');
    const ids = new Set(subjects.filter(given).map(key));
    const start = given(args.StartDate) ? TIME(args.StartDate) : null;
    const end = given(args.EndDate) ? TIME(args.EndDate) : null;
    const source = given(args.Source) ? integerOf(args.Source, 'Source') : null;
    const pattern = given(args.Keyword)
      ? new RegExp(String(args.Keyword).split(/[*%]/).map(escapeText).join('.*'), 'i')
      : null;
    const ascending = args.SortDirection === true || args.SortDirection === 'true';
    const candidates = tableOf(store, 'post').filter((p) => {
      const regarding = refId(p.regardingobjectid);
      return (
        (regarding != null && ids.has(key(regarding))) ||
        [...ids].some((id) => key(p.text).includes(id)) ||
        (createdBy != null && sameId(refId(p.createdby), createdBy))
      );
    });
    // The caller must read the records the posts regard. A post with no regarding record stays; an unreadable one is dropped.
    const visible = candidates.filter((p) => {
      const regarding = refId(p.regardingobjectid);
      if (regarding == null) return true;
      const logical = p.regardingobjectid?.logical_name ?? p.regardingobjecttypecode;
      if (!logical) return false;
      try {
        authorizeRead(c, logical, rowNamed(store, logical, regarding));
        return true;
      } catch {
        return false;
      }
    });
    const kept = visible.filter((p) => {
      const at = TIME(p.createdon);
      if (start !== null && at < start) return false;
      if (end !== null && at > end) return false;
      if (source !== null && Number(p.source) !== source) return false;
      return !pattern || pattern.test(p.text ?? '');
    });
    // Equal createdon (whole seconds) follows the table's insertion order: the earlier inserted first ascending, the later
    // inserted first otherwise.
    if (!ascending) kept.reverse();
    kept.sort((a, b) => (TIME(a.createdon) - TIME(b.createdon)) * (ascending ? 1 : -1));
    const value = kept.slice((page - 1) * size, page * size).map((p) => ({
      ...p,
      Post_Comments: tableOf(store, 'postcomment')
        .filter((cm) => sameId(refId(cm.postid), p.postid))
        .reverse() // equal createdon: the later inserted comment first
        .sort((a, b) => TIME(b.createdon) - TIME(a.createdon))
        .slice(0, comments),
    }));
    return { status: 200, body: { '@odata.context': contextUrl(c.origin, c.version, 'posts'), value } };
  };

  return [
    {
      name: 'IsDataEncryptionActive',
      kind: 'function',
      binding: 'unbound',
      // All new and upgraded organizations use data encryption by default. The encryption key is not modelled.
      handle: (c) => respond(c, 'IsDataEncryptionActive', { IsActive: true }),
      csdl: csdlOf('function', 'IsDataEncryptionActive', { response: [['IsActive', 'Edm.Boolean']] }),
    },
    {
      name: 'ResetUserFilters',
      kind: 'action',
      binding: 'unbound',
      // The offline filters of the caller. The simulator keeps no offline filter state, so the reset has nothing to change
      // (the accepted QueryType values are a guess).
      handle: (c) => {
        integerOf(argsOf(c).QueryType, 'QueryType');
        return { status: 204 };
      },
      csdl: csdlOf('action', 'ResetUserFilters', { params: [['QueryType', 'Edm.Int32']] }),
    },
    {
      name: 'RetrieveOrganizationInfo',
      kind: 'function',
      binding: 'unbound',
      handle: (c) => respond(c, 'RetrieveOrganizationInfo', { organizationInfo: organizationInfo(store) }),
      csdl: csdlOf('function', 'RetrieveOrganizationInfo', {
        response: [['organizationInfo', 'mscrm.OrganizationInfo']],
        extra: ORGANIZATION_TYPES,
      }),
    },
    {
      name: 'RetrieveOrganizationResources',
      kind: 'function',
      binding: 'unbound',
      handle: (c) =>
        respond(c, 'RetrieveOrganizationResources', { OrganizationResources: organizationResources(store) }),
      csdl: csdlOf('function', 'RetrieveOrganizationResources', {
        response: [['OrganizationResources', 'mscrm.OrganizationResources']],
        extra: RESOURCES_TYPE,
      }),
    },
    {
      name: 'RetrieveEnvironmentVariableValue',
      kind: 'function',
      binding: 'unbound',
      handle: (c) => {
        const schemaName = requiredText(argsOf(c).DefinitionSchemaName, 'DefinitionSchemaName');
        need(c, ENV_DEFINITION, 'Read');
        const definition = definitionNamed(store, schemaName);
        if (!definition)
          throw invalid(`No environment variable definition was found with schema name ${schemaName}`, '0x80040265');
        authorizeRead(c, ENV_DEFINITION, definition);
        return respond(c, 'RetrieveEnvironmentVariableValue', { Value: singleValue(c, definition) });
      },
      csdl: csdlOf('function', 'RetrieveEnvironmentVariableValue', {
        params: [['DefinitionSchemaName', 'Edm.String']],
        response: [['Value', 'Edm.String']],
      }),
    },
    {
      name: 'RetrieveEnvironmentVariables',
      kind: 'function',
      binding: 'unbound',
      // Each definition as the table read writes it, typed, without its null columns (a null default stays), row version
      // and overwrite time; a value row the caller may read follows as environmentvariablevalue1_x002e_value, before the
      // managed property (live operations-functions RetrieveEnvironmentVariables.empty).
      handle: async (c) => {
        need(c, ENV_DEFINITION, 'Read');
        const names = argsOf(c).SchemaNames;
        const wanted = Array.isArray(names) && names.length ? names : null;
        const listed = readableRows(c, ENV_DEFINITION, tableOf(store, ENV_DEFINITION)).filter(
          (d) => !wanted || wanted.some((name) => sameId(name, d.schemaname)),
        );
        const { entitySet, idColumn } = store.resolveMapping(ENV_DEFINITION);
        const read = listed.length
          ? (await readMessageRecords(api, c, new URL(`${c.origin}/api/data/${c.version}/${entitySet}`))).value
          : [];
        const formatted = new Map(read.map((row) => [key(row[idColumn]), row]));
        const rows = listed.flatMap((definition) => {
          const row = formatted.get(key(definition[idColumn]));
          if (!row) return [];
          const out = { '@odata.type': `#Microsoft.Dynamics.CRM.${ENV_DEFINITION}` };
          const valueRow = valueRowOf(store, definition[idColumn]);
          const value = valueRow && mayReadValue(c, valueRow) ? (valueRow.value ?? null) : null;
          for (const [name, item] of Object.entries(row)) {
            if (name === 'versionnumber' || name === 'overwritetime') continue;
            if (item === null && name !== 'defaultvalue') continue;
            if (name === 'iscustomizable' && value !== null) out.environmentvariablevalue1_x002e_value = value;
            out[name] = item;
          }
          if (value !== null && !('environmentvariablevalue1_x002e_value' in out))
            out.environmentvariablevalue1_x002e_value = value;
          return [out];
        });
        return {
          status: 200,
          body: { '@odata.context': contextUrl(c.origin, c.version, 'environmentvariabledefinitions'), value: rows },
        };
      },
      csdl: csdlOf('function', 'RetrieveEnvironmentVariables', {
        params: [['SchemaNames', 'Collection(Edm.String)']],
        returns: 'Collection(mscrm.crmbaseentity)',
      }),
    },
    {
      name: 'UpsertEnvironmentVariable',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        need(c, ENV_DEFINITION, 'Write');
        const args = argsOf(c);
        const { schemaName, type } = upsertInputOf(args);
        if (args.Value !== undefined) need(c, ENV_VALUE, 'Write');
        const definition = definitionNamed(store, schemaName);
        authorizeUpsert(c, ENV_DEFINITION, definition);
        const valueRow = definition ? valueRowOf(store, definition.environmentvariabledefinitionid) : null;
        if (args.Value !== undefined) authorizeUpsert(c, ENV_VALUE, valueRow);
        // A type change also retains any omitted value and default. Check both before the first write.
        if (
          hasInvalidSecretValue(
            type,
            args.Value === undefined ? valueRow?.value : args.Value,
            args.DefaultValue === undefined ? definition?.defaultvalue : args.DefaultValue,
          )
        )
          throw invalid('Secret environment variable values must be Key Vault secret references.');
        await write(async () => {
          const id = await upsertDefinition(c, schemaName, definition, definitionFieldsOf(args, type));
          if (args.Value !== undefined) await upsertValue(c, id, schemaName, args.Value);
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'UpsertEnvironmentVariable', {
        params: [
          ['DisplayName', 'Edm.String'],
          ['SchemaName', 'Edm.String'],
          ['Type', 'Edm.Int32'],
          ['DefaultValue', 'Edm.String'],
          ['Value', 'Edm.String'],
          ['SecretStore', 'Edm.Int32'],
          ['ParameterKey', 'Edm.String'],
          ['ApiId', 'Edm.String'],
        ],
      }),
    },
    {
      name: 'RetrieveEnvironmentVariableSecretValue',
      kind: 'action',
      binding: 'unbound',
      // Only the Dataverse connector of a flow gets a value. Every other call is refused, whoever calls and whatever the variable
      // is, also from a plug-in (recorded 2026-12-23, two runs). Key Vault is never called: the value row holds the Key Vault reference
      // and api.secrets (secret-resolver.mjs, from the project `secrets` config) resolves it for the caller. Without a
      // `secrets` config the secret is refused with the not-simulated code the other messages use.
      // The answers to a flow are recorded (2026-12-24, two runs): an expired secret is read, and every refusal has status 400.
      // The resolver's diagnostic names the reason that the answer leaves out.
      handle: async (c) => {
        if (!c.connectorCall)
          throw new DataError('Access Denied.', 403, 'PrivilegeDenied', { innerCode: '0x80040256' });
        const name = secretVariableName(argsOf(c).EnvironmentVariableName);
        need(c, ENV_DEFINITION, 'Read');
        const definition = definitionNamed(store, name);
        if (!definition)
          throw connectorRefusal(`No environment variable definition was found with schema name '${name}'`);
        authorizeRead(c, ENV_DEFINITION, definition);
        const reference = singleValue(c, definition);
        if (Number(definition.type) !== 100000005)
          throw connectorRefusal(`Unsupported secret type '${definition.type}' found.`);
        if (Number(definition.secretstore ?? KEY_VAULT) !== KEY_VAULT)
          throw invalid(`${name} is not a Key Vault Secret environment variable.`); // code and wording are guesses
        if (!reference) throw unreadableSecret();
        const secrets = api.secrets ?? null;
        if (!secrets)
          throw new DataError(
            'Key Vault secret values are not simulated: no secrets configuration exists.',
            501,
            'NotImplemented',
            { innerCode: '0x80040216' },
          );
        const answer = await secrets.resolve(reference, {
          principalId: (c.caller ?? c.user)?.systemuserid,
          purpose: 'RetrieveEnvironmentVariableSecretValue',
          expired: true,
        });
        if (answer.status !== 'resolved') throw unreadableSecret();
        return respond(c, 'RetrieveEnvironmentVariableSecretValue', { EnvironmentVariableSecretValue: answer.value });
      },
      csdl: csdlOf('action', 'RetrieveEnvironmentVariableSecretValue', {
        params: [['EnvironmentVariableName', 'Edm.String']],
        response: [['EnvironmentVariableSecretValue', 'Edm.String']],
      }),
    },
    {
      name: 'NotifyEnvironmentVariableSecretChange',
      kind: 'action',
      binding: 'unbound',
      // Called from a flow on a Key Vault event. Nothing is cached here, so the notice only validates its arguments; the
      // native reply is a guess.
      handle: (c) => {
        const args = argsOf(c);
        requiredText(args.KeyVaultUrl, 'KeyVaultUrl');
        requiredText(args.SecretName, 'SecretName');
        return { status: 204 };
      },
      csdl: csdlOf('action', 'NotifyEnvironmentVariableSecretChange', {
        params: [
          ['KeyVaultUrl', 'Edm.String'],
          ['SecretName', 'Edm.String'],
        ],
      }),
    },
    {
      name: 'RetrieveDeploymentLicenseType',
      kind: 'function',
      binding: 'unbound',
      // The simulator has no license model; this is a fixed stand-in string.
      handle: (c) => respond(c, 'RetrieveDeploymentLicenseType', { licenseType: DEPLOYMENT_LICENSE_TYPE }),
      csdl: csdlOf('function', 'RetrieveDeploymentLicenseType', { response: [['licenseType', 'Edm.String']] }),
    },
    {
      name: 'RetrieveLicenseInfo',
      kind: 'function',
      binding: 'unbound',
      // ponytail: AccessMode is validated, not used to filter the counts. Granted licenses are the interactive users.
      handle: (c) => {
        integerOf(argsOf(c).AccessMode, 'AccessMode');
        return respond(c, 'RetrieveLicenseInfo', {
          // No license pool is modelled: the count an environment without one answers (live open29 plain.096).
          AvailableCount: 1_000_000,
          GrantedLicenseCount: tableOf(store, 'systemuser').filter(isInteractiveUser).length,
        });
      },
      csdl: csdlOf('function', 'RetrieveLicenseInfo', {
        params: [['AccessMode', 'Edm.Int32']],
        response: [
          ['AvailableCount', 'Edm.Int32'],
          ['GrantedLicenseCount', 'Edm.Int32'],
        ],
      }),
    },
    {
      name: 'RetrieveUserLicenseInfo',
      kind: 'function',
      binding: 'entity',
      entity: 'systemuser',
      // The simulator has no service plan model, so the plans list is empty; an absent user gets the same answer.
      acceptsTargetReference: true,
      handle: (c) => respond(c, 'RetrieveUserLicenseInfo', { licenseInfo: { ServicePlans: [] } }),
      csdl: csdlOf('function', 'RetrieveUserLicenseInfo', {
        bound: 'systemuser',
        response: [['licenseInfo', 'mscrm.UserLicenseInfo']],
        extra: LICENSE_TYPES,
      }),
    },
    {
      name: 'RetrieveSetting',
      kind: 'function',
      binding: 'unbound',
      handle: (c) => {
        const args = argsOf(c);
        const name = requiredText(args.SettingName, 'SettingName');
        const def = definitionOf(store, name);
        if (!def) return respond(c, 'RetrieveSetting', { SettingDetail: null });
        const app = given(args.AppUniqueName) ? appOf(store, args.AppUniqueName) : null;
        if (given(args.AppUniqueName) && !app) throw appNotFound(args.AppUniqueName);
        return respond(c, 'RetrieveSetting', {
          SettingDetail: {
            Name: def.uniquename,
            Value: settingValueOf(store, def, app?.uniquename ?? null),
            DataType: def.datatype,
          },
        });
      },
      csdl: csdlOf('function', 'RetrieveSetting', {
        params: [
          ['AppUniqueName', 'Edm.String', true],
          ['SettingName', 'Edm.String'],
        ],
        response: [['SettingDetail', 'mscrm.SettingDetail']],
        extra: SETTING_DETAIL,
      }),
    },
    {
      name: 'SaveSettingValue',
      kind: 'action',
      binding: 'unbound',
      // Only the System Administrator role may save (a guess).
      // ponytail: SolutionUniqueName is checked, and nothing else recorded.
      handle: async (c) => {
        requireAdmin(c);
        const args = argsOf(c);
        const name = requiredText(args.SettingName, 'SettingName');
        const value = requiredText(args.Value, 'Value');
        const def = definitionOf(store, name);
        if (!def) throw settingNotFound(name);
        if (
          given(args.SolutionUniqueName) &&
          !tableOf(store, 'solution').some((s) => sameId(s.uniquename, args.SolutionUniqueName))
        ) {
          throw new DataError(`solution With UniqueName = ${args.SolutionUniqueName} Does Not Exist`, 404, 'NotFound', {
            innerCode: '0x80040217',
          });
        }
        const app = given(args.AppUniqueName) ? appOf(store, args.AppUniqueName) : null;
        if (given(args.AppUniqueName) && !app) throw appNotFound(args.AppUniqueName);
        const level = levelOf(def);
        const levelAllowed = app
          ? [LEVEL.AppAndOrganization, LEVEL.AppOnly].includes(level)
          : [LEVEL.AppAndOrganization, LEVEL.OrganizationOnly].includes(level);
        if (def.isoverridable === false || !levelAllowed)
          throw invalid('The setting cannot be overridden at this level.'); // wording is a guess
        const stored = settingTextOf(def, value);
        await write(() => {
          const values = settingValues(store);
          if (app) values.app[`${key(app.uniquename)}|${key(def.uniquename)}`] = stored;
          else values.environment[key(def.uniquename)] = stored;
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'SaveSettingValue', {
        params: [
          ['AppUniqueName', 'Edm.String'],
          ['SettingName', 'Edm.String'],
          ['Value', 'Edm.String'],
          ['SolutionUniqueName', 'Edm.String'],
        ],
      }),
    },
    {
      name: 'RetrieveDataEncryptionKey',
      kind: 'function',
      binding: 'unbound',
      // The encryption key of the organization. The Basic User refusal text is a guess.
      handle: (c) => {
        requireAdmin(c);
        return respond(c, 'RetrieveDataEncryptionKey', { EncryptionKey: encryptionKeyOf(store) });
      },
      csdl: csdlOf('function', 'RetrieveDataEncryptionKey', { response: [['EncryptionKey', 'Edm.String']] }),
    },
    {
      name: 'SetDataEncryptionKey',
      kind: 'action',
      binding: 'unbound',
      // ponytail: change and restore both store the key; the simulator encrypts no columns, so the key is only reported back.
      handle: async (c) => {
        requireAdmin(c);
        const args = argsOf(c);
        const encryptionKey = requiredText(args.EncryptionKey, 'EncryptionKey');
        const change = args.ChangeEncryptionKey;
        if (!(typeof change === 'boolean' || change === 'true' || change === 'false'))
          throw invalid('ChangeEncryptionKey must be a Boolean.');
        await write(() => {
          dv(store).dataEncryptionKey = encryptionKey;
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'SetDataEncryptionKey', {
        params: [
          ['EncryptionKey', 'Edm.String'],
          ['ChangeEncryptionKey', 'Edm.Boolean'],
        ],
      }),
    },
    {
      name: 'InstallSampleData',
      kind: 'action',
      binding: 'unbound',
      // ponytail: no business rows are generated; the native sample row set is not reproduced.
      handle: async (c) => {
        requireAdmin(c);
        await write(() => {
          const org = organizationRecord(store);
          if (!org) throw notFound('organization', orgIdOf(store));
          if (sampleDataInstalled(store, org))
            throw new DataError('Sample Data is already Installed', 400, 'InvalidRequest', { innerCode: '0x80040216' });
          org.sampledataimportid = uuidV5(orgIdOf(store), 'sampledata');
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'InstallSampleData'),
    },
    {
      name: 'UninstallSampleData',
      kind: 'action',
      binding: 'unbound',
      handle: async (c) => {
        requireAdmin(c);
        await write(() => {
          const org = organizationRecord(store);
          if (!org || !sampleDataInstalled(store, org)) throw invalid('Sample data is not installed.'); // wording is a guess
          org.sampledataimportid = null;
          removeSampleImports(store);
        });
        return { status: 204 };
      },
      csdl: csdlOf('action', 'UninstallSampleData'),
    },
    absoluteUrlOf(
      'sharepointsite',
      csdlOf('function', 'RetrieveAbsoluteAndSiteCollectionUrl', {
        bound: 'sharepointsite',
        response: [
          ['AbsoluteUrl', 'Edm.String'],
          ['SiteCollectionUrl', 'Edm.String'],
        ],
      }),
    ),
    // The second overload names the same response type, so the complex type is declared once.
    absoluteUrlOf(
      'sharepointdocumentlocation',
      csdlOf('function', 'RetrieveAbsoluteAndSiteCollectionUrl', {
        bound: 'sharepointdocumentlocation',
        returns: 'mscrm.RetrieveAbsoluteAndSiteCollectionUrlResponse',
      }),
    ),
    {
      name: 'RetrieveUserApplicationLicenseAccess',
      kind: 'function',
      binding: 'entity',
      entity: 'systemuser',
      // No license model is simulated. An application user is excluded from license enforcement whatever the app (observed:
      // an id no app has answers the same); for another user the JSON stays empty.
      handle: (c) => {
        const id = c.target?.id;
        const user = rowNamed(store, 'systemuser', id);
        if (!user) throw notFound('systemuser', id);
        const app = argsOf(c).ApplicationId;
        if (typeof app !== 'string' || !GUID_TEXT.test(app)) throw invalid('ApplicationId must be a GUID.');
        const info = given(user.applicationid)
          ? {
              SystemUserId: user.systemuserid,
              ApplicationId: app,
              IsLicenseEnforcementOn: true,
              HasLicenseAccess: true,
              AccessType: 3,
              AccessTypeName: 'ExcludedUser',
              AccessReason: 'ApplicationUser',
            }
          : {};
        return respond(c, 'RetrieveUserApplicationLicenseAccess', { LicenseAccessInfo: JSON.stringify(info) });
      },
      csdl: csdlOf('function', 'RetrieveUserApplicationLicenseAccess', {
        bound: 'systemuser',
        params: [['ApplicationId', 'Edm.Guid']],
        response: [['LicenseAccessInfo', 'Edm.String']],
      }),
    },
    {
      name: 'GenerateSocialProfile',
      kind: 'action',
      binding: 'collection',
      entity: 'socialprofile',
      // The profile for a community. The match rule (uniqueprofileid, else profilename) is a guess.
      handle: async (c) => {
        const e = argsOf(c).Entity;
        if (!e || typeof e !== 'object' || Array.isArray(e)) throw invalid('Entity is required.');
        need(c, 'socialprofile', 'Read');
        const rows = tableOf(store, 'socialprofile');
        const sameCommunity = (row) => sameId(row.community, e.community);
        let existing;
        if (given(e.uniqueprofileid))
          existing = rows.find((r) => sameId(r.uniqueprofileid, e.uniqueprofileid) && sameCommunity(r));
        else if (given(e.profilename))
          existing = rows.find((r) => sameId(r.profilename, e.profilename) && sameCommunity(r));
        let id = existing?.socialprofileid;
        if (existing) {
          authorizeRead(c, 'socialprofile', existing);
        } else {
          need(c, 'socialprofile', 'Create');
          api.principals.authorize({
            user: c.user,
            entity: 'socialprofile',
            operation: 'create',
            mapping: store.resolveMapping('socialprofile'),
          });
          await write(async () => {
            const owner = ownerColumns(store, { id: c.user.systemuserid, logical_name: 'systemuser' });
            id = (
              await api.records.createInternal(c, 'socialprofile', { ...fieldsOf(e), ...owner }, { authorized: true })
            ).socialprofileid;
          });
        }
        const got = await readAsCaller(
          c,
          `/api/data/${c.version}/${store.resolveMapping('socialprofile').entitySet}(${id})`,
        );
        return {
          status: 200,
          body: { ...got, '@odata.context': contextUrl(c.origin, c.version, 'socialprofiles/$entity') },
        };
      },
      csdl: csdlOf('action', 'GenerateSocialProfile', {
        boundSet: 'socialprofile',
        params: [['Entity', 'mscrm.socialprofile']],
        returns: 'mscrm.socialprofile',
      }),
    },
    {
      name: 'RetrievePersonalWall',
      kind: 'function',
      binding: 'collection',
      entity: 'post',
      // The caller's own id, and the records the caller follows (postfollow rows the caller owns).
      handle: (c) => {
        const followed = tableOf(store, 'postfollow')
          .filter((f) => sameId(refId(f.ownerid), c.user.systemuserid))
          .map((f) => refId(f.regardingobjectid));
        return wall(c, [c.user.systemuserid, ...followed], null);
      },
      csdl: csdlOf('function', 'RetrievePersonalWall', {
        boundSet: 'post',
        params: WALL_PARAMS,
        returns: 'Collection(mscrm.post)',
      }),
    },
    {
      name: 'RetrieveRecordWall',
      kind: 'function',
      binding: 'collection',
      entity: 'post',
      handle: (c) => {
        const target = referenceOf(store, argsOf(c).Entity, 'Entity');
        // A wall exists only for a table enabled for activity feeds: one with posts regarding it (live operations-functions
        // RetrieveRecordWall.post.success).
        const feeds = Object.values(relationshipsOf(store, target.logical)).some(
          (nav) => nav.entity === 'postregarding' && nav.to === 'regardingobjectid',
        );
        if (!feeds)
          throw invalid(
            `Regarding entity with object type ${typeCodeOf(target.logical)} does not have a relationship with object type ${typeCodeOf('post')}`,
          );
        const row = rowNamed(store, target.logical, target.id);
        if (!row) throw notFound(target.logical, target.id);
        authorizeRead(c, target.logical, row);
        return wall(c, [target.id], target.logical === 'systemuser' ? target.id : null);
      },
      csdl: csdlOf('function', 'RetrieveRecordWall', {
        boundSet: 'post',
        params: [['Entity', 'mscrm.crmbaseentity'], ...WALL_PARAMS],
        returns: 'Collection(mscrm.post)',
      }),
    },
    {
      name: 'RetrieveTimelineWallRecords',
      kind: 'function',
      binding: 'collection',
      entity: 'activitypointer',
      // The string format is a guess. ponytail: RollupType 1 and 2 are accepted and read as 0.
      handle: async (c) => {
        const args = argsOf(c);
        const xml = requiredText(args.FetchXml, 'FetchXml');
        if (given(args.RollupType) && ![0, 1, 2].includes(integerOf(args.RollupType, 'RollupType')))
          throw invalid('RollupType must be 0, 1 or 2.');
        if (given(args.Target)) {
          const target = referenceOf(store, args.Target, 'Target');
          // The wall rolls the target's activities up first, which only these tables support (live operations-functions
          // RetrieveTimelineWallRecords.activitypointer.success).
          if (!TIMELINE_ROLLUP.has(target.logical))
            throw new DataError(
              `Rollup on ${target.logical} is not supported.  Supported entities are Account, Contact, Opportunity and Lead.`,
              400,
              'InvalidRequest',
              { innerCode: '0x8004021f' },
            );
          const row = rowNamed(store, target.logical, target.id);
          if (!row) throw notFound(target.logical, target.id);
          authorizeRead(c, target.logical, row);
        }
        const { entitySet } = store.resolveMapping('activitypointer');
        const body = await readAsCaller(
          c,
          `/api/data/${c.version}/${entitySet}`,
          `?fetchXml=${encodeURIComponent(xml)}`,
        );
        return respond(c, 'RetrieveTimelineWallRecords', { TimelineWallRecords: JSON.stringify(body.value ?? []) });
      },
      csdl: csdlOf('function', 'RetrieveTimelineWallRecords', {
        boundSet: 'activitypointer',
        params: [
          ['FetchXml', 'Edm.String'],
          ['Target', 'mscrm.crmbaseentity', true],
          ['RollupType', 'Edm.Int32', true],
        ],
        response: [['TimelineWallRecords', 'Edm.String']],
      }),
    },
    {
      name: 'ExecuteFxExpression',
      kind: 'action',
      binding: 'unbound',
      // api.fxEvaluator (a function) wins; else the host's Power Fx provider (canvas-power-fx.mjs, a pack `powerFx` adapter) through
      // its synchronous path. Neither present answers 501. The response property name Result is a guess.
      handle: async (c) => {
        const args = argsOf(c);
        const expression = requiredText(args.expression, 'expression');
        const powerFx = api.providers?.powerFx;
        let evaluate;
        if (typeof api.fxEvaluator === 'function') evaluate = api.fxEvaluator;
        else if (typeof powerFx?.evaluateSync === 'function')
          evaluate = (input) => ({
            Result: powerFx.evaluateSync(input.expression, {
              values: input.inputparameters ?? {},
              principal: input.user?.systemuserid ?? null,
            }).value,
          });
        if (!evaluate)
          throw new DataError(
            'Power Fx expressions are not simulated: no evaluator is installed.',
            501,
            'NotImplemented',
            { innerCode: '0x80040216' },
          );
        const result = await evaluate({
          expression,
          entitylogicalname: args.entitylogicalname,
          context: args.context,
          inputparameters: args.inputparameters,
          outputparameters: args.outputparameters,
          user: c.user,
        });
        return {
          status: 200,
          body: {
            '@odata.context': contextUrl(c.origin, c.version, 'Microsoft.Dynamics.CRM.crmbaseentity'),
            ...result,
          },
        };
      },
      csdl: csdlOf('action', 'ExecuteFxExpression', {
        params: [
          ['expression', 'Edm.String'],
          ['entitylogicalname', 'Edm.String'],
          ['context', 'Edm.String'],
          ['inputparameters', 'mscrm.crmbaseentity'],
          ['outputparameters', 'mscrm.crmbaseentity'],
        ],
        returns: 'mscrm.crmbaseentity',
      }),
    },
  ];
}

// A write of orgdborgsettings merges: an element it leaves out keeps its value, and the stored text has no CDATA sections
// and no space between elements (recorded). A value that the setting does not take is refused in the form recorded for a
// comment; for a value that form is not recorded, nor is the answer to an element of an unknown name, which is stored here.
// null and an empty text clear the column (not recorded either).
function mergedSettings(before, after) {
  const written = writtenSettings(after);
  const wrong = wrongOrganizationSetting(written.settings);
  if (wrong) throw invalidOrganizationSetting(wrong);
  const kept = settingsOf(before);
  return serializeXml({
    name: 'OrgSettings',
    attrs: { ...kept?.attrs, ...written.attrs },
    text: '',
    children: [...new Map([...(kept?.settings ?? []), ...written.settings]).values()],
  });
}
function mergeOrganizationSettings(c, mapping, { operation, data, existing }) {
  if (mapping.logicalName !== 'organization' || operation !== 'update' || !data.orgdborgsettings) return;
  data.orgdborgsettings = mergedSettings(existing?.orgdborgsettings, data.orgdborgsettings);
}

export function install(api) {
  api.recordHooks?.add('beforeWrite', mergeOrganizationSettings);
  for (const op of operations(api)) api.registry.register(op);
  // Internal-only message: https://learn.microsoft.com/power-apps/developer/data-platform/webapi/reference/setfeaturestatus
  registerInternalMessage(api, {
    name: 'SetFeatureStatus',
    kind: 'action',
    binding: 'unbound',
    signature: {
      params: [
        ['FeatureType', 'Edm.Int32'],
        ['Status', 'Edm.Boolean'],
        ['ConfigData', 'Edm.String'],
        ['IsSolutionUninstall', 'Edm.Boolean'],
      ],
    },
  });
}

// The messages answered from the fixed stand-ins above (no instance type, license, sku, storage or offline filter model).
const STAND_INS = [
  'IsDataEncryptionActive',
  'ResetUserFilters',
  'RetrieveOrganizationInfo',
  'RetrieveOrganizationResources',
  'RetrieveDeploymentLicenseType',
  'RetrieveLicenseInfo',
  'RetrieveUserLicenseInfo',
  'RetrieveUserApplicationLicenseAccess',
  'RetrieveDataEncryptionKey',
  'InstallSampleData',
  'UninstallSampleData',
];

/**
 * Capability record; dataverse-extensions.mjs adds the operations install registered. ExecuteFxExpression and
 * RetrieveEnvironmentVariableSecretValue answer 501 without a Power Fx evaluator or a secrets configuration.
 */
function describe(api = null) {
  const fx = typeof api?.fxEvaluator === 'function' || typeof api?.providers?.powerFx?.evaluateSync === 'function';
  return {
    name: 'dataverse-org-messages',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    operations: [
      ...STAND_INS.map((name) => ({ name, level: 'contract', reason: 'Answers a fixed stand-in.' })),
      fx
        ? { name: 'ExecuteFxExpression', level: 'behaviour' }
        : {
            name: 'ExecuteFxExpression',
            level: 'inventory',
            reason: 'No Power Fx evaluator is installed: answers 501.',
          },
      api?.secrets
        ? { name: 'RetrieveEnvironmentVariableSecretValue', level: 'behaviour' }
        : {
            name: 'RetrieveEnvironmentVariableSecretValue',
            level: 'inventory',
            reason: 'No secrets configuration: answers 501.',
          },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-org-messages', install, describe };
