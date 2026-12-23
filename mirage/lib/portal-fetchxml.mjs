import { DataError } from './data-error.mjs';
import { hasValidFetchTop, parseXmlDocument } from './fetchxml-engine.mjs';
import { serializePermissionFetchXml } from './permission-query.mjs';

/**
 * Site-qualified portal authoring conversion, separate from Dataverse execution.
 * linkTypes "portal-classic": the observed link-type fallbacks (webApiFetchXmlLinkTypes, liquidFetchXmlLinkTypes).
 * dropValidTop: a valid top is removed, as from every query a page or a client authors: no recording of three sites shows
 * one kept, on Liquid or on the Web API, with or without an order and distinct (hosted session F1 liquid-top-2 and
 * webapi-top-2; recorded live 2026-12-22, two runs). A malformed or out-of-range top still fails validation.
 * authoring "portal-classic" (observed portalFetchXmlAuthoring): the portal re-serialises authored FetchXML through its own
 * object model before Dataverse sees it, on Liquid and on the Web API alike. Hosted session F1 (DATA-02b, two runs, the
 * queries the recorder saw attributed by content markers) showed `rowaggregate` removed from its attribute (the attribute
 * stays with its alias) and `datasource` removed from fetch (`bin` read the ordinary rows).
 */
export function preparePortalFetchXml(xml, { linkTypes, profile = 'webapi', dropValidTop = false, authoring } = {}) {
  const rewriteLinks = linkTypes === 'portal-classic';
  const objectModel = authoring === 'portal-classic';
  const mayDropTop = dropValidTop && /\btop\b/.test(xml);
  if (!rewriteLinks && !mayDropTop && !objectModel) return xml;
  const tree = parseXmlDocument(xml, { root: 'fetch' });
  let changed = false;
  // Before the paging of the query is compiled.
  if ((mayDropTop || objectModel) && hasValidFetchTop(tree)) {
    delete tree.attrs.top;
    changed = true;
  }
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
