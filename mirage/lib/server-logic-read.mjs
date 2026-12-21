import { randomUUID } from 'node:crypto';
import { parseExpand } from './odata-query.mjs';
import { createWebApiFormatter } from './webapi-format.mjs';
import { collectionBody, contextUrl, fetchBody, jsonNetReadText } from './webapi-handler.mjs';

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
