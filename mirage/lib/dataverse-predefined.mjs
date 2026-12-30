// Predefined queries for the simulated Dataverse Web API: `savedQuery=<id>` (system views) and
// `userQuery=<id>` (saved Advanced Find queries). The query hook answers with the stored FetchXML,
// which the records layer runs.
import { DataError } from './data-error.mjs';
import { ELASTIC_PAGE_SIZE, isElastic, numberedPageSize } from './dataverse-elastic.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { ownerColumns } from './dataverse-security.mjs';
import { relationshipsOf } from './dataverse-standard.mjs';
import { parseDataverseTop } from './dataverse-top.mjs';
import { parseExpand, parseOrderBy } from './odata-query.mjs';

const TEXT = 'nvarchar',
  INT = 'int',
  GUID = 'uniqueidentifier',
  LOOKUP = 'lookup';
// Seeded only when absent: a Solution mapping (for example a Solution savedquery) is never rewritten.
const SEEDED = {
  savedquery: {
    entitySet: 'savedqueries',
    idColumn: 'savedqueryid',
    nameColumn: 'name',
    fields: { savedqueryid: GUID, name: TEXT, returnedtypecode: TEXT, fetchxml: TEXT, querytype: INT, statecode: INT },
  },
  // Assumed user-owned (ownerid marks it), so Basic User gets Basic depth on it through the privilege model.
  userquery: {
    entitySet: 'userqueries',
    idColumn: 'userqueryid',
    nameColumn: 'name',
    fields: {
      userqueryid: GUID,
      name: TEXT,
      returnedtypecode: TEXT,
      fetchxml: TEXT,
      ownerid: LOOKUP,
      owninguser: LOOKUP,
      owningteam: LOOKUP,
      owningbusinessunit: LOOKUP,
    },
  },
  // The appnotification columns follow the standard table reference (picklist defaults are its appDefaultValue); SendAppNotification writes these rows.
  appnotification: {
    entitySet: 'appnotifications',
    idColumn: 'appnotificationid',
    nameColumn: 'title',
    fields: {
      appnotificationid: GUID,
      title: TEXT,
      body: TEXT,
      icontype: INT,
      priority: INT,
      toasttype: INT,
      ttlinseconds: INT,
      ownerid: LOOKUP,
      owninguser: LOOKUP,
      owningteam: LOOKUP,
      owningbusinessunit: LOOKUP,
    },
  },
};

const idOf = (value) =>
  String(value ?? '')
    .trim()
    .replace(/^\{(.*)\}$/, '$1')
    .toLowerCase();
const GUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { id, innerCode: '0x80040217' });
const xmlEscape = (value) => String(value).replace(/[&<>"']/g, (ch) => `&#${ch.codePointAt(0)};`);

function seed(store) {
  for (const [logical, def] of Object.entries(SEEDED)) {
    if (store.state.mappings[logical]) continue;
    store.state.mappings[logical] = {
      logicalName: logical,
      entitySet: def.entitySet,
      idColumn: def.idColumn,
      nameColumn: def.nameColumn,
      userConfigured: true,
      dataverseOnly: true,
      fields: Object.fromEntries(Object.entries(def.fields).map(([field, type]) => [field, { dataverseType: type }])),
      relationships: {},
    };
    store.state.tables[logical] ??= [];
  }
}

// Stored query text for `savedQuery`: the savedquery row first, then the Solution views (read-only).
function savedQueryOf(api, id) {
  const row = api.store.tableRows('savedquery').find((r) => idOf(r.savedqueryid) === idOf(id));
  if (row) return { returned: row.returnedtypecode, fetchXml: row.fetchxml };
  const view = (api.schema?.()?.views ?? []).find((v) => idOf(v.id) === idOf(id));
  if (view) return { returned: view.entity, fetchXml: view.fetchXml };
  throw notFound('savedquery', id);
}

// `userQuery`: the privilege is checked before the lookup; the row check (Basic depth on an owned row) follows it.
function userQueryOf(api, c, id) {
  const { principals, store } = api;
  principals.authorize({ user: c.user, entity: 'userquery', operation: 'read' });
  const row = store.tableRows('userquery').find((r) => idOf(r.userqueryid) === idOf(id));
  if (!row) throw notFound('userquery', id);
  principals.authorize({ user: c.user, entity: 'userquery', operation: 'read', row });
  return { returned: row.returnedtypecode, fetchXml: row.fetchxml };
}

// A many-to-many navigation reads the rows the parent's intersect rows reach (live cov3-odata-query
// views.savedQueryOnManyToManyNavigation); a parent that reaches none reads no row, as no id is null.
function intersectCondition(store, rel, parent) {
  const from = idOf(parent[rel.from]);
  const edges = store.tableRows(store.resolveMapping(rel.intersect.entity).logicalName);
  const values = [
    ...new Set(
      edges
        .filter((edge) => idOf(edge[rel.intersect.from]) === from && edge[rel.intersect.to] != null)
        .map((edge) => idOf(edge[rel.intersect.to])),
    ),
  ];
  if (!from || !values.length) return `<condition attribute="${rel.to}" operator="null" />`;
  const listed = values.map((value) => `<value>${xmlEscape(value)}</value>`).join('');
  return `<condition attribute="${rel.to}" operator="in">${listed}</condition>`;
}

// Navigation collection (`parent(<id>)/<relationship>/?savedQuery=`): add the parent's link as a FetchXML condition.
// The records layer sets c.navigation = { parent: { mapping, id }, name } for these; any other property route
// (or an unknown or single-valued relationship) is refused, never answered with the unfiltered set.
// ponytail: the parent link is assumed non-null (the id column).
// A fetchXml on a navigation is scoped the same way (live cov5-fetchxml nav.fetch-on-existing-navigation, .many-to-many).
export function withRelationship(api, c, fetchXml) {
  if (c.route?.kind !== 'property') return fetchXml;
  const nav = c.navigation;
  const parentMapping = nav?.parent?.mapping;
  const rel = parentMapping
    ? relationshipsOf(api.store, parentMapping.logicalName, parentMapping.relationships)[nav.name]
    : undefined;
  if (!rel || rel.many === false) {
    throw new DataError(
      'Predefined queries are only supported on collection-valued navigation properties.',
      400,
      'InvalidRequest',
      { innerCode: '0x80060888' },
    );
  }
  const parentId = idOf(nav.parent.id);
  const parent = api.store
    .tableRows(parentMapping.logicalName)
    .find((r) => idOf(r[parentMapping.idColumn]) === parentId);
  if (!parent) throw notFound(parentMapping.logicalName, nav.parent.id);
  const condition = rel.intersect
    ? intersectCondition(api.store, rel, parent)
    : `<condition attribute="${rel.to}" operator="eq" value="${xmlEscape(parent[rel.from])}" />`;
  const filter = `<filter type="and">${condition}</filter>`;
  return fetchXml.replace(
    /<entity\b([^>]*?)(\/?)>/i,
    (_, attrs, selfClosing) => `<entity${attrs}>${filter}${selfClosing ? '</entity>' : ''}`,
  );
}

// The options a direct read gives beside a stored view: only many-to-one expansions (the records layer checks the list of
// options). $top, $orderby and $count run as the view's own top, order and total, and Prefer odata.maxpagesize pages it as a
// collection is paged, from the cookie of its $skiptoken (live cov-odata-query views.savedQuery.*: an order replaces the
// view's). Answers { xml, paged }.
const VIEW_COOKIE = /<cookie\s+pagenumber="(\d+)"\s+pagingcookie="([^"]*)"/;
const attributeText = (value) => String(value).replace(/[&<>"]/g, (ch) => `&#${ch.codePointAt(0)};`);
function viewPageAttributes(c, mapping, fetchXml) {
  // A plain elastic view needs the same next link as an ordinary collection on reaching the limit.
  const top = c.url.searchParams.has('$top');
  const elastic = isElastic(mapping);
  if (top && !elastic) return [];
  const plain = top || !/<fetch\b[^>]*?\s(?:top|count|page|paging-cookie)\s*=/i.test(fetchXml);
  // A row cookie resumes even without another Prefer header. A numbered page needs its original size.
  const cookie = VIEW_COOKIE.exec(c.url.searchParams.get('$skiptoken') ?? '');
  const cap = elastic ? ELASTIC_PAGE_SIZE : 5000;
  const size = numberedPageSize(c.url, cap) ?? c.prefer?.maxPageSize ?? (cookie || (elastic && plain) ? cap : 0);
  if (size <= 0) return [];
  if (!cookie) return [`count="${size}"`];
  let inner = cookie[2];
  try {
    inner = decodeURIComponent(decodeURIComponent(inner));
  } catch {
    // A cookie that is no percent-encoding is read as it is.
  }
  return [`count="${size}"`, `page="${Number(cookie[1])}"`, `paging-cookie="${attributeText(inner)}"`];
}
// Override the paging options already saved on the view. Duplicating them produces invalid XML.
// A new page size or top starts a fresh read unless the caller supplied a continuation.
function withViewAttributes(fetchXml, attributes, resetPage, count) {
  if (!attributes.length) return fetchXml;
  return fetchXml.replace(/(<fetch\b)([^>]*)/i, (_, open, saved) => {
    const kept = saved.replace(
      /\s(top|page|count|paging-cookie|returntotalrecordcount)\s*=\s*(?:"[^"]*"|'[^']*')/g,
      (attribute, name) => {
        const replace = name === 'returntotalrecordcount' ? count : resetPage;
        return replace ? '' : attribute;
      },
    );
    return `${open} ${attributes.join(' ')}${kept}`;
  });
}
function withViewOptions(api, c, mapping, fetchXml) {
  const params = c.url.searchParams;
  const relationships = relationshipsOf(api.store, mapping.logicalName, mapping.relationships);
  if (parseExpand(params.get('$expand')).some((item) => relationships[item.navigation]?.many))
    throw new DataError(
      'Only many-to-one relationship are supported while passing $expand with saved query,user query or fetchXml.',
      400,
      'InvalidRequest',
      { innerCode: '0x80060888' },
    );
  const paging = viewPageAttributes(c, mapping, fetchXml);
  const attributes = [...paging];
  // A paged elastic view applies $top across the returned pages. FetchXML cannot combine top and count.
  if (params.has('$top')) {
    const top = parseDataverseTop(params.get('$top'));
    if (!paging.length) attributes.push(`top="${top}"`);
  }
  const count = params.get('$count') === 'true';
  if (count) attributes.push('returntotalrecordcount="true"');
  let xml = withViewAttributes(fetchXml, attributes, paging.length > 0 || params.has('$top'), count);
  const order = parseOrderBy(params.get('$orderby'), { nativeSyntax: true });
  if (order.length && order.every((item) => item.path.length === 1)) {
    const orders = order
      .map((item) => `<order attribute="${item.path[0]}" descending="${item.descending}" />`)
      .join('');
    xml = xml
      .replace(/<order\b[^>]*\/>/gi, '')
      .replace(
        /<entity\b([^>]*?)(\/?)>/i,
        (_, attrs, closed) => `<entity${attrs}>${orders}${closed ? '</entity>' : ''}`,
      );
  }
  return { xml, paged: paging.length > 0 };
}

// RetrieveExchangeRate: the exchangerate of a transactioncurrency row, read under the caller's privileges and row access.
const CSDL_EXCHANGE_RATE = `<ComplexType Name="RetrieveExchangeRateResponse"><Property Name="ExchangeRate" Type="Edm.Decimal" /></ComplexType>
<Function Name="RetrieveExchangeRate">
  <Parameter Name="TransactionCurrencyId" Type="Edm.Guid" Nullable="false" />
  <ReturnType Type="mscrm.RetrieveExchangeRateResponse" Nullable="false" />
</Function>`;
function retrieveExchangeRate(api) {
  return (c) => {
    const id = c.params?.TransactionCurrencyId;
    if (!GUID_TEXT.test(idOf(id))) throw new DataError('TransactionCurrencyId must be a GUID.', 400, 'InvalidRequest'); // native message text is a guess
    const { principals, store } = api;
    principals.authorize({ user: c.user, entity: 'transactioncurrency', operation: 'read' });
    const row = store.tableRows('transactioncurrency').find((r) => idOf(r.transactioncurrencyid) === idOf(id));
    if (!row) throw notFound('transactioncurrency', id);
    principals.authorize({ user: c.user, entity: 'transactioncurrency', operation: 'read', row });
    // The response property name is a guess; the base currency row carries exchangerate 1 when none is stored.
    return {
      status: 200,
      body: {
        '@odata.context': contextUrl(c.origin, c.version, 'Microsoft.Dynamics.CRM.RetrieveExchangeRateResponse'),
        ExchangeRate: Number(row.exchangerate ?? 1),
      },
    };
  };
}

// The miscellaneous privilege a sender holds to send an in-app notification (seeded for the administrators in dataverse-security.mjs).
const SEND_PRIVILEGE = 'prvSendAppNotification';
// SendAppNotification: creates an appnotification row for Recipient. No toast is delivered. The row is the only effect.
// The Recipient wire shape (systemuserid) and the response body are guesses.
const CSDL_APP_NOTIFICATION = `<ComplexType Name="SendAppNotificationResponse" />
<Action Name="SendAppNotification">
  <Parameter Name="Title" Type="Edm.String" Nullable="false" />
  <Parameter Name="Recipient" Type="mscrm.crmbaseentity" Nullable="false" />
  <Parameter Name="ToastType" Type="Edm.Int32" />
  <Parameter Name="Actions" Type="Collection(mscrm.crmbaseentity)" />
  <Parameter Name="Body" Type="Edm.String" />
  <Parameter Name="Priority" Type="Edm.Int32" />
  <Parameter Name="IconType" Type="Edm.Int32" />
  <Parameter Name="Expiry" Type="Edm.Int32" />
  <Parameter Name="OverrideContent" Type="mscrm.crmbaseentity" />
  <ReturnType Type="mscrm.SendAppNotificationResponse" Nullable="false" />
</Action>`;
function sendAppNotification(api) {
  return async (c) => {
    const body = typeof c.body === 'string' ? JSON.parse(c.body || '{}') : (c.body ?? {});
    if (!body.Title) throw new DataError('Title is required.', 400, 'InvalidRequest'); // native message text is a guess
    const recipientId = body.Recipient?.systemuserid;
    if (!GUID_TEXT.test(idOf(recipientId)))
      throw new DataError('Recipient must name a systemuser.', 400, 'InvalidRequest'); // native message text is a guess
    if (!api.principals.byId(recipientId)) throw notFound('systemuser', recipientId);
    await api.change(() =>
      api.store.transact(
        async () => {
          // The recipient owns the notification: Create is judged against a row owned by the recipient in the recipient's business unit.
          const owner = ownerColumns(api.store, { id: recipientId, logical_name: 'systemuser' });
          const granted = api.principals.privileges(c.user).get(SEND_PRIVILEGE) > 0;
          if (!granted) throw api.principals.deniedError(c.user, SEND_PRIVILEGE, 'appnotification');
          api.principals.authorize({ user: c.user, entity: 'appnotification', operation: 'create', row: owner });
          await api.records.createInternal(
            c,
            'appnotification',
            {
              ...owner,
              title: body.Title,
              body: body.Body ?? null,
              icontype: body.IconType ?? 100000000,
              priority: body.Priority ?? 200000000,
              toasttype: body.ToastType ?? 200000000,
              ttlinseconds: body.Expiry ?? null,
            },
            { authorized: true },
          );
        },
        { isolated: true },
      ),
    );
    return {
      status: 200,
      body: { '@odata.context': contextUrl(c.origin, c.version, 'Microsoft.Dynamics.CRM.SendAppNotificationResponse') },
    };
  };
}

// Install and reset share the seed; reset runs on every reseed (/_sim/ reset, state import) through the store only.
export function reset(api) {
  return api.store.transact(() => seed(api.store));
}

export function install(api) {
  api.recordHooks.add('query', (c, mapping) => {
    const savedId = c.url.searchParams.get('savedQuery');
    const userId = c.url.searchParams.get('userQuery');
    if (savedId == null && userId == null) return undefined;
    // A request naming both parameters is answered with savedQuery (a guess).
    // The addressed set is read-checked here too, since the records layer may run this hook before its own check.
    api.principals.authorize({ user: c.user, entity: mapping.logicalName, operation: 'read', mapping });
    // A query id that is not a GUID fails the parse before any lookup: native answers 500 with code 0x0.
    // userQuery is assumed to parse its id the same way (only savedQuery was observed).
    if (!GUID_TEXT.test(idOf(savedId ?? userId))) {
      throw new DataError(
        'Guid should contain 32 digits with 4 dashes (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
        500,
        'InvalidRequest',
        { innerCode: '0x0' },
      );
    }
    const query = savedId != null ? savedQueryOf(api, savedId) : userQueryOf(api, c, userId);
    if (String(query.returned ?? '').toLowerCase() !== mapping.logicalName) {
      throw new DataError('No Query View exists with the Given Query Id on the Entity Set.', 400, 'InvalidRequest', {
        innerCode: '0x80060888',
      });
    }
    // Native lists a saved query's context columns in the saved attribute order.
    const direct = Boolean(c.dataverseHttpReader) && !c.portal;
    const view = direct ? withViewOptions(api, c, mapping, query.fetchXml) : { xml: query.fetchXml, paged: false };
    return {
      fetchXml: withRelationship(api, c, view.xml),
      ...(view.paged ? { viewPage: true } : {}),
      ...(savedId != null ? { columnOrder: 'attribute' } : {}),
    };
  });
  api.registry.register({
    name: 'RetrieveExchangeRate',
    kind: 'function',
    binding: 'unbound',
    // The Web API awaits the handler; a plug-in's synchronous SDK Execute calls it directly (sdk).
    handle: async (c) => retrieveExchangeRate(api)(c),
    sdk: retrieveExchangeRate(api),
    csdl: CSDL_EXCHANGE_RATE,
  });
  api.registry.register({
    name: 'SendAppNotification',
    kind: 'action',
    binding: 'unbound',
    handle: sendAppNotification(api),
    csdl: CSDL_APP_NOTIFICATION,
  });
  // Seeding is queued on the store; returning it lets an awaited install see the mappings.
  return reset(api);
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
export function describe() {
  return {
    name: 'dataverse-predefined',
    version: 1,
    kind: 'dataverse-extension',
    level: 'behaviour',
    reason: 'savedQuery and userQuery run their stored FetchXML; many-to-many navigation answers 501.',
    operations: [
      {
        name: 'SendAppNotification',
        level: 'contract',
        reason:
          'Writes the appnotification row only; no toast is delivered and the Recipient shape and response body are guesses.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}
