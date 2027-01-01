import { DataError } from './data-error.mjs';
import { parseXmlDocument } from './fetchxml-engine.mjs';
import { FORMAT_MESSAGE, isInt32Text } from './fetchxml-native.mjs';
import { serializePermissionFetchXml } from './permission-query.mjs';

/**
 * The portal applies no top: every row returns, with or without an order, distinct, links, aggregates and paging, for any
 * whole number (recorded live 2026-12-23, two runs; hosted session F1 liquid-top-2 and webapi-top-2). A top or count that is
 * no number fails here. The Web API refuses more before this, every top that Dataverse refuses: portal-fetch-conversion.mjs.
 */
function dropTop({ attrs }) {
  for (const value of [attrs.top, attrs.count])
    if (value != null && !isInt32Text(value)) throw new DataError(FORMAT_MESSAGE, 400, 'InvalidFetchXml');
  if (attrs.top == null) return false;
  delete attrs.top;
  return true;
}

/**
 * Site-qualified portal authoring conversion, separate from Dataverse execution.
 * linkTypes "portal-classic": the recorded link-type fallbacks (webApiFetchXmlLinkTypes, liquidFetchXmlLinkTypes), the
 * default for a query that a page or a client authors (recorded 2026-12-23, two runs).
 * dropsTop: a query that a page or a client authors loses its top (dropTop).
 * authoring "portal-classic" (observed portalFetchXmlAuthoring): the portal re-serialises authored FetchXML through its own
 * object model before Dataverse sees it, on Liquid and on the Web API alike. Hosted session F1 (DATA-02b, two runs, the
 * queries the recorder saw attributed by content markers) showed `rowaggregate` removed from its attribute (the attribute
 * stays with its alias) and `datasource` removed from fetch (`bin` read the ordinary rows).
 */
export function preparePortalFetchXml(xml, { linkTypes, profile = 'webapi', dropsTop = false, authoring } = {}) {
  const rewriteLinks = linkTypes === 'portal-classic';
  const objectModel = authoring === 'portal-classic';
  const readsTop = dropsTop && /\b(?:top|count)\b/.test(xml);
  if (!rewriteLinks && !readsTop && !objectModel) return xml;
  const tree = parseXmlDocument(xml, { root: 'fetch' });
  // Before the paging of the query is compiled.
  let changed = (readsTop || objectModel) && dropTop(tree);
  if (objectModel && tree.attrs.datasource != null) {
    delete tree.attrs.datasource;
    changed = true;
  }
  const visit = (node, parent) => {
    if (objectModel && node.name === 'attribute' && node.attrs.rowaggregate != null) {
      delete node.attrs.rowaggregate;
      changed = true;
    }
    if (rewriteLinks && node.name === 'link-entity') {
      const type = node.attrs['link-type'];
      // This portal transport admits these authored variants as ordinary joins.
      // Do not apply this conversion to compiler-generated permission subqueries.
      if (['exists', 'in', 'matchfirstrowusingcrossapply'].includes(type)) {
        delete node.attrs['link-type'];
        changed = true;
      }
      if (parent?.name === 'filter' && ['not any', 'all', 'not all'].includes(type)) {
        if (profile === 'webapi')
          throw new DataError('Invalid link type in a FetchXML filter.', 400, 'InvalidFetchXml', {
            innerCode: '0x8004111c',
          });
        delete node.attrs['link-type'];
        changed = true;
      }
    }
    for (const child of node.children) visit(child, node);
  };
  if (rewriteLinks || objectModel) visit(tree);
  return changed ? serializePermissionFetchXml(tree) : xml;
}

/**
 * An aggregate orders by an alias. The portal refuses an order that names a column when it converts the query: the Web API
 * answers 500 (portal-fetch-conversion.mjs), a Liquid page the text of a failed result (recorded live 2026-12-22, two runs).
 */
export function assertPortalAggregateOrders(plan) {
  if (!plan.aggregate) return;
  for (const node of [plan.root, ...plan.links])
    if (node.children.some((child) => child.name === 'order' && child.attrs.attribute != null))
      throw new DataError(
        'An attribute cannot be specified for an order clause for an aggregate Query. Use an alias',
        400,
        'InvalidFetchXml',
        { innerCode: '0x80041131' },
      );
}

/** A portal template alone can introduce a table. Distinguish that fallback from a known table with no matching rows. */
export function inferredFetchTables(fetch, mappings) {
  const tables = new Set();
  const visit = (node) => {
    if (node.name === 'entity' || node.name === 'link-entity') {
      const table = node.attrs.name?.toLowerCase();
      const mapping = mappings[table];
      if (mapping?.inferred && mapping.entitySetSource === 'pluralized') tables.add(table);
    }
    for (const child of node.children) visit(child);
  };
  visit(fetch);
  return [...tables].map((table) => ({
    code: 'LIQUID_FETCH_INFERRED_TABLE',
    severity: 'warning',
    table,
    message: `FetchXML uses an inferred mapping for ${table}. Check the spelling of the table name or supply its Solution or data pack mapping.`,
  }));
}
