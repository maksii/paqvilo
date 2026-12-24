// Feature controls, the mobile-offline profile clone, cards, the NPS rating, and the Power BI, Finance and Operations, analytics
// and ALM messages. Every operation is registered through registerAddon (dataverse-addon-common.mjs), so a trusted
// pack's dataverseMessages handler replaces it. The feature-control shapes, probe answers, card defaults and the profile clone
// are not confirmed natively.
// ponytail: GetFeatureControlStringSettingsForNamespaceWithUserContext ignores its setting names and additional filters.
import { DataError } from './data-error.mjs';
import { argsOf, featureNotEnabled, registerAddon, STAMPED_COLUMNS } from './dataverse-addon-common.mjs';
import { idKey as key } from './dataverse-message-context.mjs';
import { stampMs } from './runtime-clock.mjs';

const sameId = (a, b) => key(a) === key(b);
const invalid = (message, innerCode = '0x80040203') => new DataError(message, 400, 'InvalidRequest', { innerCode });
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode: '0x80040217' });
const ADMIN_ROLE = 'System Administrator';
// The tables of a mobile offline profile clone, the profile first.
const PROFILE_TABLES = [
  'mobileofflineprofile',
  'mobileofflineprofileitem',
  'mobileofflineprofileitemassociation',
  'mobileofflineprofileitemfilter',
];
// A copy of a stored row for a create: its declared columns without the primary key and the stamped columns.
function copyOf(store, logical, row) {
  const { idColumn } = store.resolveMapping(logical);
  const known = store.fieldDefinitions(logical);
  return Object.fromEntries(
    Object.entries(row).filter(
      ([name]) => Object.hasOwn(known, name) && name !== idColumn && !STAMPED_COLUMNS.has(name),
    ),
  );
}

// A featurecontrolsetting row's content holds its settings in one of two forms: the solution form, base64 of
// "[FeatureControlSetting]" text with one "<Kind>Type&namespace:<ns>&key:<name>[&<qualifier>:<value>...]=<value>" line per
// setting, or a JSON object { "<name>": value } whose namespace is the row's uniquename. Only active rows (statecode 0)
// count. A qualified line (organizationId, CS_ClusterCategory) applies only to an organization it names, and the line with
// the most matching qualifiers wins; among equals the first row naming the setting does.
const SETTING_LINE = /^(Boolean|Integer|String)Type&namespace:([^&\r\n]*)&key:([^&=\r\n]*)((?:&[^&=\r\n]*)*)=(.*)$/;
const QUALIFIERS = { organizationId: 'organizationId', CS_ClusterCategory: 'clusterCategory' };
function solutionSettings(content) {
  let text = String(content).trim();
  if (!text.startsWith('[')) {
    text = Buffer.from(text, 'base64')
      .toString('utf8')
      .replace(/^\uFEFF/, '');
    if (!text.startsWith('[FeatureControlSetting]')) return null;
  }
  const settings = [];
  for (const line of text.split(/\r?\n/)) {
    const match = SETTING_LINE.exec(line.trim());
    if (!match) continue;
    const [, kind, namespace, name, qualified, raw] = match;
    const qualifiers = qualified
      .split('&')
      .filter(Boolean)
      .map((part) => [part.slice(0, part.indexOf(':')), part.slice(part.indexOf(':') + 1)]);
    settings.push({ namespace, name, value: settingValue(kind, raw), qualifiers });
  }
  return settings;
}

/** A setting line's raw value as its declared kind: a Boolean, an Integer or the text itself. */
function settingValue(kind, raw) {
  if (kind === 'Boolean') return raw.trim().toLowerCase() === 'true';
  return kind === 'Integer' ? Number(raw) : raw;
}

function jsonSettings(row) {
  let values;
  try {
    values = JSON.parse(row.content || '{}');
  } catch {
    return null;
  }
  if (!values || typeof values !== 'object' || Array.isArray(values)) return null;
  return Object.entries(values).map(([name, value]) => ({ namespace: row.uniquename, name, value, qualifiers: [] }));
}

// The qualifiers a line names that this organization matches; null when one of them does not match.
function matched(qualifiers, organization) {
  for (const [name, value] of qualifiers) {
    const own = organization[QUALIFIERS[name]];
    if (own == null || String(own).toLowerCase() !== value.toLowerCase()) return null;
  }
  return qualifiers.length;
}

/** The organization's feature-control settings; organization names its organizationId and clusterCategory. */
export function featureControlSettings(store, organization = {}) {
  const settings = new Map();
  for (const row of store.state.tables.featurecontrolsetting ?? []) {
    if (row.statecode !== 0) continue;
    for (const setting of jsonSettings(row) ?? solutionSettings(row.content ?? '') ?? []) {
      const rank = matched(setting.qualifiers, organization);
      if (rank === null) continue;
      const id = `${setting.namespace}\u0000${setting.name}`;
      const held = settings.get(id);
      if (!held) settings.set(id, { ...setting, rank });
      else if (rank > held.rank) Object.assign(held, { value: setting.value, rank });
    }
  }
  return [...settings.values()].map(({ namespace, name, value }) => ({ namespace, name, value }));
}

function typeOf(value) {
  if (typeof value === 'boolean') return 'System.Boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'System.Int32' : 'System.Double';
  return 'System.String';
}

// The Power BI plug-in's fault for a report row that does not exist: the organization service fault text, whose detail .NET
// cuts to 1024 characters, with the time of the call to the second.
const FAULT = 'System.ServiceModel.FaultException`1[Microsoft.Xrm.Sdk.OrganizationServiceFault]';
const cut = (text) => (text.length > 1024 ? `${text.slice(0, 1021)}...` : text);
function reportNotFound(id, at) {
  const detail =
    'Request validation failed for API ReportRefreshStatus. Details: The PowerBI report cannot be retrieved. You may not have ' +
    `access to the report, or the report has been deleted. Details: Entity 'report' With Id = ${id} Does Not Exist`;
  const time = `${at.toISOString().slice(0, 19)}.0000000Z`;
  const fault = (inner) =>
    `${FAULT}: ${detail} (Fault Detail is equal to ${cut(
      `Exception details: \r\nErrorCode: 0x80097007\r\nMessage: ${detail}\r\nTimeStamp: ${time}\r\nOriginalException: ${inner}`,
    )}).`;
  return new DataError(
    `GetPBIReportRefreshStatusPlugin failed with Exception:${detail}. ${fault(fault(''))}`,
    400,
    'InvalidRequest',
    { innerCode: '0x80040265' },
  );
}

// RetrieveFeatureControlSetting and RetrieveBoolFeatureControlSetting for a name the organization does not have.
const unknownSetting = () =>
  new DataError('FeatureControlSetting namespacevalue or featurecontrolname is not valid', 400, 'InvalidRequest', {
    innerCode: '0x80040216',
  });

// A setting as FeatureControlSettingData: its System.Type (an empty object) and its value as an Object of that type;
// the string form writes the value as JSON (operations-actions RetrieveFeatureControlSettings.absent and
// RetrieveFeatureControlStringSettings.empty).
const asSetting = (s) => ({
  Name: s.name,
  NamespaceValue: s.namespace,
  Type: {},
  Value: { Type: typeOf(s.value), Value: s.value },
});
const asStringSetting = (s) => ({
  TypeName: typeOf(s.value),
  Value: JSON.stringify(s.value),
  Name: s.name,
  NamespaceValue: s.namespace,
});

// The two shared complex types, declared once (by the first feature-control operation below).
const FEATURE_TYPES =
  '<ComplexType Name="FeatureControlSettingData"><Property Name="Type" Type="Edm.String" /><Property Name="Value" Type="Edm.String" />' +
  '<Property Name="Name" Type="Edm.String" /><Property Name="NamespaceValue" Type="Edm.String" /></ComplexType>' +
  '<ComplexType Name="FeatureControlStringSettingData"><Property Name="TypeName" Type="Edm.String" /><Property Name="Value" Type="Edm.String" />' +
  '<Property Name="Name" Type="Edm.String" /><Property Name="NamespaceValue" Type="Edm.String" /></ComplexType>';

function operations(api) {
  const { store } = api;
  const tableOf = (logical) => (store.state.tables[logical] ??= []);
  const rowIn = (logical, pk, id) => tableOf(logical).find((row) => sameId(row[pk], id)) ?? null;
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  const stamp = () => new Date(stampMs(store, api.clock));
  const cardOf = (id) => {
    const row = rowIn('card', 'cardid', id);
    if (!row) throw notFound('card', id);
    return row;
  };
  const organization = () => ({
    organizationId: api.settings?.organizationId,
    clusterCategory: api.settings?.clusterCategory ?? 'prod',
  });
  const settingsOf = () => featureControlSettings(store, organization());
  const namespaceOf = (name) => settingsOf().filter((s) => s.namespace === name);
  // The privilege and row check of the CRUD path for one operation, made before any read or write.
  const requireAccess = (c, logical, operation, row) =>
    api.principals.authorize({ user: c.user, entity: logical, operation, row, mapping: store.resolveMapping(logical) });
  // The System Administrator role check of dataverse-security-messages2.mjs; the privilege name in the refusal is a guess.
  const requireSystemAdministrator = (c) => {
    if (!api.principals.roles(c.user).some((role) => role.name === ADMIN_ROLE))
      throw api.principals.deniedError(c.user, 'prvSystemAdministrator', 'organization');
  };
  // Creates a copy of each row through the create rule of the caller; returns the new primary key of each old one.
  async function copyRows(c, logical, rows, columnsOf) {
    const { idColumn } = store.resolveMapping(logical);
    const ids = new Map();
    for (const row of rows) {
      const copy = await api.records.createInternal(c, logical, columnsOf(row), { authorized: true });
      ids.set(key(row[idColumn]), copy[idColumn]);
    }
    return ids;
  }

  // Clone of a mobile offline profile: the profile, its items, their associations and the filters on them, under new ids.
  // The source and every table are checked for the caller first; each copy is written through the create rule.
  async function cloneProfile(c, source) {
    requireAccess(c, 'mobileofflineprofile', 'read', source);
    for (const logical of PROFILE_TABLES) requireAccess(c, logical, 'create');
    const name = `${source.name} (Copy)`;
    if (name.length > 200) {
      throw new DataError(
        'A validation error occurred. The length of the Name attribute of the mobileofflineprofile entity exceeded the maximum allowed length of 200.',
        400,
        'InvalidRequest',
        { innerCode: '0x80071112' },
      );
    }
    const items = tableOf('mobileofflineprofileitem').filter((row) =>
      sameId(row.regardingobjectid, source.mobileofflineprofileid),
    );
    const onCopiedItem = (row) =>
      items.some((item) => sameId(item.mobileofflineprofileitemid, row.mobileofflineprofileitemid));
    const associations = tableOf('mobileofflineprofileitemassociation').filter(onCopiedItem);
    const filters = tableOf('mobileofflineprofileitemfilter').filter(
      (row) => onCopiedItem(row) || sameId(row.mobileofflineprofileid, source.mobileofflineprofileid),
    );
    return write(async () => {
      const profile = await api.records.createInternal(
        c,
        'mobileofflineprofile',
        { ...copyOf(store, 'mobileofflineprofile', source), name },
        { authorized: true },
      );
      const profileId = profile.mobileofflineprofileid;
      const itemIds = await copyRows(c, 'mobileofflineprofileitem', items, (row) => ({
        ...copyOf(store, 'mobileofflineprofileitem', row),
        regardingobjectid: profileId,
      }));
      await copyRows(c, 'mobileofflineprofileitemassociation', associations, (row) => ({
        ...copyOf(store, 'mobileofflineprofileitemassociation', row),
        mobileofflineprofileitemid: itemIds.get(key(row.mobileofflineprofileitemid)),
      }));
      await copyRows(c, 'mobileofflineprofileitemfilter', filters, (row) => ({
        ...copyOf(store, 'mobileofflineprofileitemfilter', row),
        mobileofflineprofileid: profileId,
        mobileofflineprofileitemid: itemIds.get(key(row.mobileofflineprofileitemid)) ?? row.mobileofflineprofileitemid,
      }));
      return profile;
    });
  }

  return [
    // Feature controls (read-only). The first operation also declares the shared complex types.
    {
      name: 'RetrieveFeatureControlSetting',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['NamespaceValue', 'Edm.String'],
          ['FeatureControlName', 'Edm.String'],
        ],
        response: [['FeatureControlSetting', 'mscrm.FeatureControlSettingData']],
      },
      csdl:
        FEATURE_TYPES +
        '<ComplexType Name="RetrieveFeatureControlSettingResponse"><Property Name="FeatureControlSetting" Type="mscrm.FeatureControlSettingData" /></ComplexType>' +
        '<Action Name="RetrieveFeatureControlSetting"><Parameter Name="NamespaceValue" Type="Edm.String" /><Parameter Name="FeatureControlName" Type="Edm.String" />' +
        '<ReturnType Type="mscrm.RetrieveFeatureControlSettingResponse" Nullable="false" /></Action>',
      handle: async (c) => {
        const { NamespaceValue, FeatureControlName } = argsOf(c);
        const found = namespaceOf(NamespaceValue).find((s) => s.name === FeatureControlName);
        if (!found) throw unknownSetting();
        return { FeatureControlSetting: asSetting(found) };
      },
    },
    {
      name: 'RetrieveFeatureControlSettings',
      kind: 'action',
      binding: 'unbound',
      // Every setting of the organization, whatever namespace and name are named (operations-actions
      // RetrieveFeatureControlSettings.absent names neither an existing namespace nor name).
      signature: {
        params: [
          ['NamespaceValue', 'Edm.String'],
          ['FeatureControlName', 'Edm.String'],
        ],
        response: [['FeatureControlSettingCollection', 'Collection(mscrm.FeatureControlSettingData)']],
      },
      handle: async () => ({ FeatureControlSettingCollection: settingsOf().map(asSetting) }),
    },
    {
      name: 'RetrieveFeatureControlSettingsByNamespace',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [['NamespaceName', 'Edm.String']],
        response: [['FeatureControlSettingCollection', 'Collection(mscrm.FeatureControlSettingData)']],
      },
      handle: async (c) => ({ FeatureControlSettingCollection: namespaceOf(argsOf(c).NamespaceName).map(asSetting) }),
    },
    {
      name: 'RetrieveBoolFeatureControlSetting',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['NamespaceValue', 'Edm.String'],
          ['FeatureControlName', 'Edm.String'],
        ],
        response: [['IsEnabled', 'Edm.Boolean']],
      },
      handle: async (c) => {
        const { NamespaceValue, FeatureControlName } = argsOf(c);
        const found = namespaceOf(NamespaceValue).find((s) => s.name === FeatureControlName);
        if (!found) throw unknownSetting();
        return { IsEnabled: found.value === true };
      },
    },
    {
      name: 'RetrieveFeatureControlStringSettings',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [],
        response: [['FeatureControlStringSettingCollection', 'Collection(mscrm.FeatureControlStringSettingData)']],
      },
      handle: async () => ({ FeatureControlStringSettingCollection: settingsOf().map(asStringSetting) }),
    },
    {
      name: 'RetrieveFeatureControlStringSettingsForNamespace',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [['NamespaceName', 'Edm.String']],
        response: [['FeatureControlStringSettingCollection', 'Collection(mscrm.FeatureControlStringSettingData)']],
      },
      handle: async (c) => ({
        FeatureControlStringSettingCollection: namespaceOf(argsOf(c).NamespaceName).map(asStringSetting),
      }),
    },
    {
      name: 'GetFeatureControlStringSettingsForNamespaceWithUserContext',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['NamespaceName', 'Edm.String'],
          ['FeatureControlSettingNames', 'Collection(Edm.String)'],
          ['AdditionalFilterNames', 'Collection(Edm.String)'],
          ['AdditionalFilterValues', 'Collection(Edm.String)'],
        ],
        response: [['FeatureControlStringSettingCollection', 'Collection(mscrm.FeatureControlStringSettingData)']],
      },
      handle: async (c) => ({
        FeatureControlStringSettingCollection: namespaceOf(argsOf(c).NamespaceName).map(asStringSetting),
      }),
    },
    // Documented "For internal use only."; store-backed here.
    {
      name: 'UpdateFeatureConfig',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['FeatureType', 'Edm.Int32'],
          ['ConfigData', 'Edm.String'],
        ],
      },
      handle: async (c) => {
        requireSystemAdministrator(c);
        const { FeatureType, ConfigData } = argsOf(c);
        await write(() => {
          store.state.dataverse ??= {};
          store.state.dataverse.featureConfig ??= {};
          store.state.dataverse.featureConfig[FeatureType] = ConfigData;
        });
        return undefined;
      },
    },
    // Documented "For internal use only."; store-backed here.
    {
      name: 'CloneMobileOfflineProfile',
      kind: 'action',
      binding: 'entity',
      entity: 'mobileofflineprofile',
      signature: { params: [], returns: 'mscrm.mobileofflineprofile' },
      handle: async (c) => ({ ...(await cloneProfile(c, c.target.row)) }),
    },
    // Cards.
    {
      name: 'CardCreateClone',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['CardName', 'Edm.String'],
          ['CardId', 'Edm.String'],
        ],
        response: [['CardIdClone', 'Edm.String']],
      },
      handle: async (c) => {
        const { CardName, CardId } = argsOf(c);
        const card = cardOf(CardId);
        requireAccess(c, 'card', 'read', card);
        requireAccess(c, 'card', 'create');
        const copy = await write(() =>
          api.records.createInternal(
            c,
            'card',
            { ...copyOf(store, 'card', card), name: CardName },
            { authorized: true },
          ),
        );
        return { CardIdClone: copy.cardid };
      },
    },
    {
      name: 'CardGetFullJson',
      kind: 'action',
      binding: 'unbound',
      signature: { params: [['CardId', 'Edm.String']], response: [['CardFullJson', 'Edm.String']] },
      handle: async (c) => {
        const card = rowIn('card', 'cardid', argsOf(c).CardId);
        // The service cannot load the library of this message (recorded 2026-12-23, two runs, for a card that does not
        // exist). Its text also names the public key token of the library.
        if (!card)
          throw new DataError(
            "Could not load file or assembly 'Microsoft.PowerCards.Model, Version=1.0.0.1, Culture=neutral' or one of its dependencies. A strongly-named assembly is required. (Exception from HRESULT: 0x80131044)",
            400,
            'InvalidRequest',
            { innerCode: '0x80040224' },
          );
        requireAccess(c, 'card', 'read', card);
        return { CardFullJson: card.appdefinition ?? null };
      },
    },
    {
      name: 'ImportCardTypeSchema',
      kind: 'action',
      binding: 'unbound',
      signature: { params: [['ImportCardTypeSchema', 'Edm.String']], response: [['GUID', 'Edm.Guid']] },
      fallback: featureNotEnabled,
    },
    // NPS: no table holds the rating, so a valid score has no store effect. The 400 message and its code are guesses.
    {
      name: 'CreateNPSUserRating',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['Score', 'Edm.Int32'],
          ['Comment', 'Edm.String'],
          ['AppModuleId', 'Edm.String'],
          ['Browser', 'Edm.String'],
          ['Device', 'Edm.String'],
        ],
      },
      handle: async (c) => {
        const { Score } = argsOf(c);
        const score = Number(Score);
        if (Score == null || !Number.isInteger(score) || score < 0 || score > 10)
          throw invalid('Score must be an integer from 0 to 10.');
        return undefined;
      },
    },
    // Power BI, Finance and Operations, analytics and ALM: a pack handler answers them, otherwise the feature is not enabled.
    {
      name: 'GetPBIReportRefreshStatus',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [['ReportId', 'Edm.Guid']],
        response: [
          ['ReportRefreshStatusState', 'Edm.String'],
          ['ReportRefreshStatusStartTime', 'Edm.String'],
          ['ReportRefreshStatusEndTime', 'Edm.String'],
        ],
      },
      fallback: (c) => {
        const id = argsOf(c).ReportId;
        return rowIn('report', 'reportid', id) ? featureNotEnabled() : reportNotFound(id, stamp());
      },
    },
    {
      name: 'PBIAutoRefreshDataset',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['AutoRefreshParameters', 'Edm.String'],
          ['ReportId', 'Edm.Guid'],
        ],
        response: [['HttpResponse', 'Edm.String']],
      },
      fallback: featureNotEnabled,
    },
    {
      name: 'SnapshotDatasource',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [['SourceDatalakeFolderUniqueName', 'Edm.String']],
        response: [['SnapshotReference', 'Edm.String']],
      },
      fallback: featureNotEnabled,
    },
    {
      name: 'AlmHandler',
      kind: 'action',
      binding: 'unbound',
      signature: {
        params: [
          ['action', 'Edm.String'],
          ['input', 'Edm.String'],
        ],
        response: [['result', 'Edm.String']],
      },
      fallback: featureNotEnabled,
    },
    {
      name: 'install',
      kind: 'action',
      binding: 'entity',
      entity: 'workflow',
      signature: {
        params: [
          ['connectionReferences', 'Edm.String'],
          ['appIds', 'Edm.String'],
          ['context', 'Edm.String'],
          ['expand', 'Edm.String'],
        ],
        response: [
          ['flowTriggerUri', 'Edm.String'],
          ['connectionId', 'Edm.String'],
          ['stringifiedConnectionObject', 'Edm.String'],
        ],
      },
      fallback: featureNotEnabled,
    },
    // Deterministic probes (guessed values).
    {
      name: 'RetrieveAnalyticsStoreDetails',
      kind: 'function',
      binding: 'unbound',
      csdl:
        '<ComplexType Name="AnalyticsStoreDetails"><Property Name="Endpoint" Type="Edm.String" /></ComplexType>' +
        '<ComplexType Name="RetrieveAnalyticsStoreDetailsResponse"><Property Name="AnalyticsStoreDetails" Type="mscrm.AnalyticsStoreDetails" /></ComplexType>' +
        '<Function Name="RetrieveAnalyticsStoreDetails"><ReturnType Type="mscrm.RetrieveAnalyticsStoreDetailsResponse" Nullable="false" /></Function>',
      handle: async () => ({ AnalyticsStoreDetails: { Endpoint: null } }),
    },
    {
      name: 'RetrieveFinanceAndOperationsIntegrationDetails',
      kind: 'function',
      binding: 'unbound',
      signature: {
        response: [
          ['IsUnifiedDatabase', 'Edm.Boolean'],
          ['Id', 'Edm.String'],
          ['TenantId', 'Edm.String'],
          ['Url', 'Edm.String'],
          ['OrgLifecycleStatus', 'Edm.String'],
        ],
      },
      // An environment without a Finance and Operations link; a pack handler answers for a linked one. The typo is native.
      fallback: () =>
        new DataError('Dataverse enviornment is not integrated with FinanceAndOperations', 400, 'InvalidRequest', {
          innerCode: '0x80048d0b',
        }),
    },
  ];
}

function install(api) {
  for (const op of operations(api)) registerAddon(api, op);
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-addon-featurecontrol',
    version: 1,
    kind: 'dataverse-extension',
    level: 'contract',
    reason:
      'Feature-control shapes, probe answers, card defaults and the profile clone are not confirmed natively (module header).',
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-addon-featurecontrol', install, describe };
