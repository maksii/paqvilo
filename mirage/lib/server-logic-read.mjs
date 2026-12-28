import { randomUUID } from 'node:crypto';
import { parseExpand } from './odata-query.mjs';
import { createWebApiFormatter } from './webapi-format.mjs';
import { collectionBody, contextUrl, fetchBody, jsonNetReadText } from './webapi-handler.mjs';
import { DataError } from './data-error.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { preparePortalFetchXml } from './portal-fetchxml.mjs';
import { hostedDataverseFailure, hostedPortalFault } from './server-logic.mjs';

// `connectorError` is the hosted envelope of the refusal; the local response mode answers its message in its own.
const refusal = (message, status, code, connectorError) => new DataError(message, status, code, { connectorError });

/** The paging attribute that `top` cannot stand beside, or undefined: page is read before count, as on /_api. */
function pagingBesideTop({ top, page, count, returntotalrecordcount }) {
  if (top == null) return undefined;
  if (page != null) return 'page';
  if (count != null) return 'count';
  return /^\s*(?:true|1)\s*$/.test(returntotalrecordcount ?? '') ? 'returntotalrecordcount' : undefined;
}

/**
 * Prepares the query of RetrieveMultipleRecords as the hosted connector reads it (recorded, two runs): a leading `?` is part
 * of the first option's name and refuses it; `top` of FetchXML is never applied, and beside a paging attribute it fails the
 * portal. Recorded for `?$select`; a `?` before another word than an option is left out as before.
 */
export function prepareConnectorQuery({ entitySet, options }, params) {
  const [prefixed] = /^\?\$[^=&]*/.exec(String(options ?? '')) ?? [];
  if (prefixed) {
    const message = `The ${prefixed} query parameter is not supported`;
    const error = { code: '9004010B', message };
    throw refusal(message, 400, 'InvalidRequest', hostedDataverseFailure(400, 'GET', entitySet, error));
  }
  const key = ['fetchXml', 'fetchxml'].find((name) => params.get(name));
  if (!key) return;
  const xml = params.get(key);
  const beside = pagingBesideTop(parseXmlDocument(xml, { root: 'fetch' }).attrs);
  if (beside) {
    const message = `The top attribute can't be specified with paging attribute ${beside}`;
    throw refusal(message, 500, 'InvalidFetchXml', hostedPortalFault('GET', entitySet, message));
  }
  params.set(key, preparePortalFetchXml(xml, { dropsTop: true }));
}

// Format the connector's authorized projection. The portal's Webapi/<table>/fields policy does not
// supply extra columns here, and a masked lookup must not be restored from its stored counterpart.
function readBody(t, params, data, keyed) {
  const { mapping, formatter } = t;
  const xml = params.get('fetchXml') ?? params.get('fetchxml');
  if (xml && !keyed)
    return fetchBody(t, data, { xml, counted: params.get('$count') === 'true', project: (row) => row });
  const expand = parseExpand(params.get('$expand'));
  const format = (row) => formatter.formatEntity(row, mapping, { expand, keyed });
  if (keyed) return { '@odata.context': contextUrl(t, mapping, params, { entity: true }), ...format(data) };
  return collectionBody(t, mapping, params, data, data.value.map(format));
}

/** Successful hosted Server.Connector.Dataverse reads only. The caller has already executed the read. */
export function hostedServerLogicRead({ store, message, params, data, siteUrl }) {
  const mapping = store.resolveMapping(message.entitySet);
  const deps = {
    store,
    origin: siteUrl ? new URL(siteUrl).origin : '',
    portal: { observed: { webApiReadResponse: 'jsonnet-indented' } },
  };
  const settings = store.state.settings ?? {};
  const formatter = createWebApiFormatter({
    store,
    formatting: {
      primaryKeyFirst: true,
      projectedLookups: true,
      timeZoneOffsetMinutes: Number(settings.timeZoneOffsetMinutes ?? 0),
      formattedValueTimeZone: settings.formattedValueTimeZone,
      dateFormat: settings.dateFormat,
      timeFormat: settings.timeFormat,
      dateTimeFormat: settings.dateTimeFormat,
      currencySymbol: settings.currencySymbol,
    },
  });
  const payload = readBody({ deps, store, mapping, formatter }, params, data, message.kind === 'get');
  const body = jsonNetReadText(payload, deps, mapping);
  return {
    body,
    headers: {
      'x-ms-cds-service-request-id': randomUUID(),
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(body)),
    },
  };
}
