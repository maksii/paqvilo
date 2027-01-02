import { idKey as key, idOf, argsOf, rowOf, tablePrivilegeCheck } from './dataverse-message-context.mjs';
// Simulated Dataverse model-driven app and report messages: RetrieveAppComponents, ValidateApp, RemoveAppComponents,
// DownloadReportDefinition, GetReportHistoryLimit and SetReportRelated. Report rendering is not simulated:
// DownloadReportDefinition returns the stored definition text, and nothing runs a report.
import { DataError } from './data-error.mjs';
import { componentsOf } from './dataverse-solution-messages.mjs';
import { uuidV5 } from './uuid-v5.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { writableOverlays } from './state-clone.mjs';

const ZERO_GUID = '00000000-0000-0000-0000-000000000000';
const sameId = (a, b) => key(a) === key(b);
// Solution component type codes of the tables whose rows an app component names.
const SOURCE_TYPES = { savedquery: 26, workflow: 29, systemform: 60, sitemap: 62 };
// The table, id and component type of a component reference; the type is NaN when the reference names none.
function componentReference(entry) {
  const logical = String(entry['@odata.type'] ?? '').replace(/^#?Microsoft\.Dynamics\.CRM\./, '');
  const type = Number(entry.componenttype ?? SOURCE_TYPES[logical] ?? (logical === 'entity' ? 1 : Number.NaN));
  return { logical, id: idOf(entry.objectid ?? entry), type };
}

const tableOf = (store, logical) => (store.state.tables[logical] ??= []);
const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode: '0x80040217' });
const integers = (value, name) => {
  if (!Array.isArray(value)) throw invalid(`${name} must be a collection.`);
  return value.map((entry) => {
    const number = Number(entry);
    if (!Number.isInteger(number)) throw invalid(`${name} must contain integers.`);
    return number;
  });
};

function operations(api) {
  const { store } = api;
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  const need = tablePrivilegeCheck(api);
  const respond = (c, name, payload) => ({
    status: 200,
    body: { '@odata.context': contextUrl(c.origin, c.version, `Microsoft.Dynamics.CRM.${name}Response`), ...payload },
  });
  const appOf = (id) => rowOf(store, 'appmodule', 'appmoduleid', id) ?? throwNotFound('appmodule', id);
  // Components reference the app by its unique id (appmodulecomponent.appmoduleidunique), which is not always its row id.
  const uniqueOf = (app) => idOf(app.appmoduleidunique) ?? idOf(app.appmoduleid);
  const components = (app) =>
    tableOf(store, 'appmodulecomponent').filter((row) => sameId(idOf(row.appmoduleidunique), uniqueOf(app)));
  // The row check of an operation on one report (its depth and shares), refused with the same 403 as the Web API.
  const authorizeReport = (c, operation, row) =>
    api.principals.authorize({
      user: c.user,
      entity: 'report',
      operation,
      row,
      mapping: api.store.resolveMapping('report'),
    });
  // `named` is the table name a message's own refusal uses for an absent report.
  const reportOf = (c, operation, named = 'report') => {
    const id = c.target?.id;
    const row =
      rowOf(store, 'report', 'reportid', id) ??
      (named === 'report'
        ? throwNotFound(named, id)
        : // A schema name is written whole: the refusal wording only rewrites logical names.
          throwError(
            new DataError(`Entity '${named}' With Id = ${id} Does Not Exist`, 404, 'NotFound', {
              id,
              innerCode: '0x80040217',
            }),
          ));
    authorizeReport(c, operation, row);
    return row;
  };
  // The categories of a report, replaced through the records layer: each category row is removed, then created again.
  const replaceCategories = async (c, reportId, categories) => {
    for (const row of store.tableRows('reportcategory').filter((entry) => sameId(entry.reportid, reportId)))
      await api.records.removeInternal(c, 'reportcategory', row.reportcategoryid, { authorized: true });
    for (const code of categories)
      await api.records.createInternal(
        c,
        'reportcategory',
        { reportcategoryid: uuidV5(reportId, `rc:${code}`), reportid: reportId, categorycode: code },
        { authorized: true },
      );
  };

  return [
    {
      name: 'AddAppComponents',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['AppId', 'Edm.Guid'],
          ['Components', 'Collection(mscrm.crmbaseentity)'],
        ],
      },
      async handle(c) {
        need(c, 'appmodule', 'Write');
        const args = argsOf(c),
          app = appOf(idOf(args.AppId));
        if (!Array.isArray(args.Components)) throw invalid('Components must be a collection.');
        // Validate every source before changing membership. The ids/type codes are platform solution component codes.
        // The native validation errors and duplicate-add behavior are not known; local membership is idempotent.
        const selected = args.Components.map((entry) => {
          if (!entry || typeof entry !== 'object') throw invalid('Each component must be an entity reference.');
          const { logical, id: sourceId, type } = componentReference(entry);
          let exists = componentsOf(store.state).some(
            (component) => component.type === type && sameId(component.id, sourceId),
          );
          if (logical === 'entity')
            exists ||= (api.metadata?.entities() ?? []).some((table) => sameId(table.MetadataId, sourceId));
          const sourceLogical = SOURCE_TYPES[logical]
            ? logical
            : Object.keys(SOURCE_TYPES).find((name) => SOURCE_TYPES[name] === type);
          if (sourceLogical) {
            const mapping = store.resolveMapping(sourceLogical);
            const row = rowOf(store, sourceLogical, mapping.idColumn, sourceId);
            if (row) {
              api.principals.authorize({ user: c.user, entity: sourceLogical, operation: 'read', row, mapping });
              exists = true;
            }
          }
          if (!sourceId || !Number.isInteger(type) || !exists)
            throw notFound(logical || 'appmodulecomponent', sourceId ?? ZERO_GUID);
          return { objectid: sourceId, componenttype: type };
        });
        await write(() => {
          const existing = components(app),
            appUnique = uniqueOf(app);
          for (const selectedComponent of selected) {
            if (
              existing.some(
                (row) =>
                  sameId(row.objectid, selectedComponent.objectid) &&
                  Number(row.componenttype) === selectedComponent.componenttype,
              )
            )
              continue;
            const row = {
              appmodulecomponentid: uuidV5(
                appUnique,
                `${selectedComponent.componenttype}:${selectedComponent.objectid}`,
              ),
              appmoduleidunique: appUnique,
              ...selectedComponent,
            };
            tableOf(store, 'appmodulecomponent').push(row);
            existing.push(row);
            const source = store.state.dataverse?.sourceSolutionComponents;
            const sourceKey = `appmodulecomponent/${key(row.appmodulecomponentid)}`;
            if (source?.baseline[sourceKey]) writableOverlays(source)[sourceKey] = { values: {}, unset: [] };
          }
        });
        return { status: 204 };
      },
    },
    {
      name: 'RetrieveAppComponents',
      kind: 'function',
      binding: 'unbound',
      signature: { params: [['AppModuleId', 'Edm.Guid']], returns: 'Collection(mscrm.crmbaseentity)' },
      // Each component is returned as its appmodulecomponent row (a guess at the native shape).
      handle: (c) => {
        need(c, 'appmodule', 'Read');
        const app = appOf(idOf(argsOf(c).AppModuleId));
        return {
          status: 200,
          body: { '@odata.context': contextUrl(c.origin, c.version, 'appmodulecomponents'), value: components(app) },
        };
      },
    },
    {
      name: 'ValidateApp',
      kind: 'function',
      binding: 'unbound',
      csdl: `<EnumType Name="ErrorType"><Member Name="Error" Value="1" /><Member Name="Warning" Value="2" /></EnumType>
<ComplexType Name="Component"><Property Name="DisplayName" Type="Edm.String" /><Property Name="SchemaName" Type="Edm.String" /><Property Name="ComponentType" Type="Edm.Int32" /><Property Name="ComponentSubType" Type="Edm.Int32" /><Property Name="ComponentId" Type="Edm.Guid" /><Property Name="ParentEntityId" Type="Edm.Guid" /><Property Name="ParentEntityName" Type="Edm.String" /></ComplexType>
<ComplexType Name="ValidationIssue"><Property Name="ErrorType" Type="mscrm.ErrorType" /><Property Name="Message" Type="Edm.String" /><Property Name="DisplayName" Type="Edm.String" /><Property Name="ComponentId" Type="Edm.Guid" /><Property Name="ComponentType" Type="Edm.Int32" /><Property Name="ComponentSubType" Type="Edm.Int32" /><Property Name="ParentEntityId" Type="Edm.Guid" /><Property Name="ParentEntityName" Type="Edm.String" /><Property Name="RequiredComponents" Type="Collection(mscrm.Component)" /><Property Name="CRMErrorCode" Type="Edm.Int32" /></ComplexType>
<ComplexType Name="AppValidationResponse"><Property Name="ValidationSuccess" Type="Edm.Boolean" /><Property Name="ValidationIssueList" Type="Collection(mscrm.ValidationIssue)" /></ComplexType>
<ComplexType Name="ValidateAppResponse"><Property Name="AppValidationResponse" Type="mscrm.AppValidationResponse" /></ComplexType>
<Function Name="ValidateApp"><Parameter Name="AppModuleId" Type="Edm.Guid" Nullable="false" /><ReturnType Type="mscrm.ValidateAppResponse" Nullable="false" /></Function>`,
      // ponytail: no component checks are modelled, so every app validates clean with an empty ValidationIssueList.
      handle: (c) => {
        need(c, 'appmodule', 'Read');
        const appId = idOf(argsOf(c).AppModuleId);
        appOf(appId);
        return respond(c, 'ValidateApp', {
          AppValidationResponse: { ValidationIssueList: [], ValidationSuccess: true },
        });
      },
    },
    {
      name: 'RemoveAppComponents',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['AppId', 'Edm.Guid'],
          ['Components', 'Collection(mscrm.crmbaseentity)'],
        ],
      },
      // Removes the components named from the app: by appmodulecomponentid, else by the reference AddAppComponents takes, whose
      // type must match when it has one. The native match key is a guess.
      handle: async (c) => {
        need(c, 'appmodule', 'Write');
        const args = argsOf(c);
        const app = appOf(idOf(args.AppId));
        const names = Array.isArray(args.Components) ? args.Components : [];
        const selectors = names.filter(Boolean).map((entry) => {
          const own = idOf(entry.appmodulecomponentid);
          if (own) return (row) => sameId(row.appmodulecomponentid, own);
          const { id, type } = componentReference(entry);
          return (row) =>
            Boolean(id) && sameId(row.objectid, id) && (Number.isNaN(type) || Number(row.componenttype) === type);
        });
        await write(() => {
          const rows = tableOf(store, 'appmodulecomponent');
          for (let i = rows.length - 1; i >= 0; i -= 1) {
            if (!sameId(idOf(rows[i].appmoduleidunique), uniqueOf(app))) continue;
            if (selectors.some((selects) => selects(rows[i]))) {
              const source = store.state.dataverse?.sourceSolutionComponents;
              const sourceKey = `appmodulecomponent/${key(rows[i].appmodulecomponentid)}`;
              if (source?.baseline[sourceKey]) writableOverlays(source)[sourceKey] = null;
              rows.splice(i, 1);
            }
          }
        });
        return { status: 204 };
      },
    },
    {
      name: 'DownloadReportDefinition',
      kind: 'function',
      binding: 'entity',
      entity: 'report',
      signature: { response: [['BodyText', 'Edm.String']] },
      handle: (c) => {
        need(c, 'report', 'Read');
        const row = reportOf(c, 'read');
        return respond(c, 'DownloadReportDefinition', { BodyText: row.bodytext ?? null });
      },
    },
    {
      name: 'GetReportHistoryLimit',
      kind: 'function',
      binding: 'entity',
      entity: 'report',
      signature: { response: [['HistoryLimit', 'Edm.Int32']] },
      // The message itself refuses an absent report (below), so the route passes the reference on.
      acceptsTargetReference: true,
      // A fixed stand-in of 0: no snapshot history is kept.
      handle: (c) => {
        need(c, 'report', 'Read');
        // This message names the table by its schema name (live operations-functions GetReportHistoryLimit.report.empty.absent;
        // DownloadReportDefinition.report.empty.absent keeps the logical name).
        reportOf(c, 'read', 'Report');
        return respond(c, 'GetReportHistoryLimit', { HistoryLimit: 0 });
      },
    },
    {
      name: 'SetReportRelated',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['ReportId', 'Edm.Guid'],
          ['Entities', 'Collection(Edm.Int32)'],
          ['Categories', 'Collection(Edm.Int32)'],
          ['Visibility', 'Collection(Edm.Int32)'],
        ],
      },
      // Categories replace the report's category rows (reportcategory_categorycode 1 to 4). Entities and Visibility are checked but not stored:
      // reportentity and reportvisibility are absent natively.
      handle: async (c) => {
        need(c, 'report', 'Write');
        const args = argsOf(c);
        const reportId = idOf(args.ReportId);
        const report = rowOf(store, 'report', 'reportid', reportId);
        if (!report) throw notFound('report', reportId ?? ZERO_GUID);
        authorizeReport(c, 'write', report);
        integers(args.Entities, 'Entities');
        const categories = [...new Set(integers(args.Categories, 'Categories'))];
        if (categories.some((code) => ![1, 2, 3, 4].includes(code))) throw invalid('Categories must be 1, 2, 3 or 4.');
        integers(args.Visibility, 'Visibility');
        await write(() => replaceCategories(c, reportId, categories));
        return { status: 204 };
      },
    },
  ];
}

function throwNotFound(logical, id) {
  throw notFound(logical, id);
}

function throwError(error) {
  throw error;
}

export function install(api) {
  for (const op of operations(api)) api.registry.register(op);
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-app-messages',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason: 'App components and report rows; report rendering is not simulated.',
    operations: [
      {
        name: 'ValidateApp',
        level: 'contract',
        reason: 'No component checks: every app validates clean.',
      },
      {
        name: 'GetReportHistoryLimit',
        level: 'contract',
        reason: 'A fixed stand-in of 0: no snapshot history is kept.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-app-messages', install, describe };
