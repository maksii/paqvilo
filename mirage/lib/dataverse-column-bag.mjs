// The order in which a direct Dataverse FetchXML answer names the columns of its first row in @odata.context. The
// platform keeps a row in a case-insensitive HybridDictionary: insertion order up to eight entries, a Hashtable above it.
// The labels of choices and lookups and the row version are entries too, so they count and collide although the context
// leaves them out. Evidence: 63 distinct column lists of the Dataverse query runs of 2026-12-17.
import { fieldKind } from './dataverse-values.mjs';

const LIST_LIMIT = 8;
const FIRST_BUCKETS = 23;
const LOAD = 0.72;
const PRIMES = [47, 107, 239, 521, 1103, 2333, 4861, 10103];
// Above the last size (more columns than any table has) the names keep the order they are added in.
const TABLE_LIMIT = Math.floor(LOAD * PRIMES.at(-1));

const hashOf = (name) => {
  let hash = 5381;
  for (const letter of name) hash = Math.imul(hash, 33) ^ letter.toUpperCase().codePointAt(0);
  return hash & 0x7fffffff;
};
const place = (buckets, name) => {
  const hash = hashOf(name);
  const step = 1 + ((Math.imul(hash, 101) >>> 0) % (buckets.length - 1));
  let at = hash % buckets.length;
  while (buckets[at] !== undefined) at = (at + step) % buckets.length;
  buckets[at] = name;
};

/** The enumeration order of a HybridDictionary the names are added to in turn. */
function hybridDictionaryOrder(names) {
  if (names.length <= LIST_LIMIT || names.length > TABLE_LIMIT) return [...names];
  let buckets = new Array(FIRST_BUCKETS).fill(undefined);
  let growth = 0;
  for (const [count, name] of names.entries()) {
    if (count >= Math.floor(LOAD * buckets.length)) {
      const full = buckets;
      buckets = new Array(PRIMES[growth++]).fill(undefined);
      for (const item of full) if (item !== undefined) place(buckets, item);
    }
    place(buckets, name);
  }
  return buckets.filter((name) => name !== undefined).reverse();
}

export const USER_LOOKUPS = /^(?:createdby|modifiedby|createdonbehalfby|modifiedonbehalfby|owninguser)$/;
// The order the labels of a joined table's lookups are added in; '' stands for every other lookup.
const ROOT_LABELS = ['createdby', '', 'ownerid', 'transactioncurrencyid', 'modifiedby'];
const LINKED_LABELS = ['ownerid', '', 'modifiedby', 'createdby'];
const labelRank = (ranks, name) => ranks.indexOf(ranks.includes(name) ? name : '');
const LOOKUP_KINDS = new Set(['lookup', 'customer', 'owner']);
function labelsOf(name, definition) {
  if (name === 'ownerid') return ['owneridname', 'owneridyominame', 'owneridtype'];
  if (name === 'owninguser') return [];
  if (USER_LOOKUPS.test(name)) return [`${name}name`, `${name}yominame`];
  return ['lookup', 'choice', 'multichoice', 'boolean'].includes(fieldKind(definition)) ? [`${name}name`] : [];
}

/**
 * Sorts the labels of one joined table's columns: choice labels go to `choices`, a linked table's currency labels to
 * `currencies`, and the labels of its other lookups are returned with their rank.
 */
function tableLabels(columns, index, currencies, choices) {
  const lookups = [];
  for (const { key, name, definition } of columns) {
    const labels = labelsOf(name, definition).map((label) => key + label.slice(name.length));
    if (!LOOKUP_KINDS.has(fieldKind(definition))) choices.push(...labels);
    else if (index && name === 'transactioncurrencyid') currencies.push(...labels);
    else lookups.push({ rank: labelRank(index ? LINKED_LABELS : ROOT_LABELS, name), labels });
  }
  return lookups;
}

/**
 * The order of a row that joins tables: every table adds its columns and the labels of its lookups, the root its row
 * version, then come the labels of the linked currencies and those of all choices. `tables` lists the root first, each as
 * its columns ({ key, name, definition, part, fileName }); a linked column's key is `alias.name`. Evidence: 401 of the 439
 * distinct joined rows of the Dataverse query runs of 2026-12-17; most of the others have more than 16 entries.
 */
export function joinedBagOrder(tables, { version = true } = {}) {
  const names = [];
  const currencies = [];
  const choices = [];
  for (const [index, columns] of tables.entries()) {
    // The moments and addresses of the images come after the other columns (live open31 linked.003), and a linked
    // file's name between them (live q17w-s7 s.linkup.cols.1.all, p.linkup.15; open42 grid.inner.none.distinct.all).
    const files = index > 0 ? columns.filter(({ part, fileName }) => !part && fileName) : [];
    const ranked = [
      ...columns.filter((column) => !column.part && !files.includes(column)),
      ...files,
      ...columns.filter(({ part }) => part),
    ];
    names.push(...ranked.map(({ key }) => key));
    const lookups = tableLabels(columns, index, currencies, choices);
    if (index === 0 && version) names.push('versionnumber');
    names.push(...lookups.toSorted((left, right) => left.rank - right.rank).flatMap(({ labels }) => labels));
  }
  return hybridDictionaryOrder([...new Set([...names, ...currencies, ...choices])]);
}

/**
 * The columns a row holds, as its answer lists them. `definitionOf(name)` is the column's definition. The name of a file
 * is added after the other columns, as their labels are (live q17w-s8 p.grammar.57, r.8.267).
 */
export function columnBagOrder(columns, definitionOf, { version = true } = {}) {
  const isFileName = (name) => name.endsWith('_name') && definitionOf(name.slice(0, -5))?.dataverseType === 'file';
  const own = [...columns.filter((name) => !isFileName(name)), ...columns.filter(isFileName)];
  const names = [...own, ...own.flatMap((name) => labelsOf(name, definitionOf(name)))];
  if (version) names.push('versionnumber');
  const wanted = new Set(columns);
  return hybridDictionaryOrder(names).filter((name) => wanted.has(name));
}
