// The columns a query can read, judged from its text alone. The store copies the rows of a table with computed columns
// only for a query that can read one of them (data.mjs queryContext). The answer errs to "reads it": any mention counts,
// also inside a longer word, so a lookup's name column (<lookup>name) or an _x_value form names its column.
import { parseApply, parseExpand, parseSelect } from './odata-query.mjs';

// What a query adds beside a file or image column it names.
const COMPANION = /_(?:name|timestamp|url)$/;

/**
 * { names(column), wholeRows(logicalName), navigates }: whether the query mentions a column, whether it returns every
 * column of a table, and whether it follows relationships whose key columns it does not write out.
 */
const reads = (texts, wholeRows, navigates) => {
  const text = texts.join('\u0000').toLowerCase();
  return { names: (column) => text.includes(column.toLowerCase().replace(COMPANION, '')), wholeRows, navigates };
};

function visitFetch(node, texts, elements) {
  elements.add(node.name);
  texts.push(node.text ?? '', ...Object.values(node.attrs ?? {}).map(String));
  for (const child of node.children ?? []) visitFetch(child, texts, elements);
}

/** The reads of planned FetchXML. `rootLogical` is the table its root entity resolves to. */
export function fetchColumnReads(plan, rootLogical) {
  const texts = [];
  const elements = new Set();
  visitFetch(plan.fetch, texts, elements);
  // A root entity without attributes returns every column of its rows.
  const rootNamesColumns = plan.root.children.some((child) => child.name === 'attribute');
  const wholeRows = (logical) => elements.has('all-attributes') || (logical === rootLogical && !rootNamesColumns);
  return reads(texts, wholeRows, false);
}

const everySelects = (items) =>
  items.every((item) => item.ref || (parseSelect(item.select) !== null && everySelects(item.expand)));

/** The reads of an OData query's options, or null when they do not parse: the query then fails with its own error. */
export function odataColumnReads(params, { dialect, dataverseExpand, ...syntax }) {
  try {
    const summarised =
      params.$apply != null && parseApply(params.$apply, { dialect, ...syntax }).some((step) => step.kind !== 'filter');
    const expand = parseExpand(params.$expand, 0, dataverseExpand ? 'dataverse' : undefined);
    const named = summarised || (params.$apply == null && parseSelect(params.$select) !== null);
    const texts = Object.values(params).map(String);
    const navigates = expand.length > 0 || texts.some((text) => text.includes('/'));
    return reads(texts, () => !(named && everySelects(expand)), navigates);
  } catch {
    return null;
  }
}
