// The form that the layers of one systemform add up to. A Solution exported from an environment where the form is managed
// holds a differential FormXml: only the changes to the layer below, marked solutionaction="Added", "Removed" or "Modified"
// (https://learn.microsoft.com/power-platform/alm/form-alm#full-and-differential-form-xml). Every reader of FormXml gets the
// merged form from here; mirage/docs/forms-lists-parity.md#layered-forms lists the rules and what each rests on.
import { parseSolutionXml, serializeXml } from './solution-xml.mjs';

const norm = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .trim()
    .toLowerCase();

/** Whether the FormXml holds changes to a layer below it and not the whole form. */
export const isFormDifferential = (xml) => /\ssolutionaction\s*=/i.test(xml ?? '');

// The attributes that tell two elements of one parent apart; of a tab or section the first that it has.
const IDENTITY = {
  cell: ['id'],
  control: [],
  controlDescription: ['forControl'],
  event: ['name', 'attribute'],
  footer: [],
  Handler: ['handlerUniqueId'],
  header: [],
  internaljscriptfile: ['src'],
  label: ['languagecode'],
  Library: ['name'],
  section: ['id', 'name'],
  tab: ['id', 'name'],
  Title: ['LCID'],
};
const OTHER_IDENTITY = ['id', 'Id', 'name', 'formFactor'];
const LAYOUT = new Set(['cell', 'section', 'tab']);
function keyOf(node) {
  const values = (IDENTITY[node.name] ?? OTHER_IDENTITY).map((attribute) => norm(node.attrs[attribute]));
  if (!LAYOUT.has(node.name)) return [node.name, ...values].join('|');
  const id = values.find(Boolean);
  // Without an identity it is no other element.
  return id ? `${node.name}|${id}` : node;
}

const actionOf = (node) => node.attrs.solutionaction;
const childrenOf = (node, name) => node.children.find((item) => item.name === name)?.children ?? [];
const withoutMarks = ({ solutionaction: _action, ordinalvalue: _ordinal, ...attrs }) => attrs; // NOSONAR: the omitted members
const ordinalOf = (node) => (/^\d+$/.test(node.attrs.ordinalvalue ?? '') ? Number(node.attrs.ordinalvalue) : undefined);

/**
 * One element of a differential over the same element of the layer below. `given`: an enclosing element is Added, so this one
 * is complete. Without a layer below and without `given`, the element is only mentioned: `unknown` marks it until the end.
 */
function mergeElement(below, change, given = false) {
  const action = actionOf(change);
  const complete = given || action === 'Added';
  if (complete || !below) {
    const node = {
      ...change,
      attrs: withoutMarks(change.attrs),
      children: mergeChildren(change.name, [], change, complete),
    };
    if (!complete) node.unknown = true;
    return node;
  }
  const changed = action === 'Modified';
  // A differential writes every attribute of an element, so one that a Modified element leaves out is gone. That a section
  // keeps its number of columns is a local choice.
  const attrs = changed ? withoutMarks(change.attrs) : below.attrs;
  if (changed && change.name === 'section' && below.attrs.columns !== undefined) attrs.columns ??= below.attrs.columns;
  return {
    ...below,
    attrs,
    text: changed ? change.text : below.text,
    // The code component of a control is written whole, without marks of its own.
    children:
      changed && change.name === 'controlDescription'
        ? mergeChildren(change.name, [], change, true)
        : mergeChildren(change.name, below.children, change, false),
  };
}

function mergeChildren(parent, below, change, given) {
  if (parent === 'rows') return mergeRows(below, change.children, given);
  if (parent === 'columns') return mergeColumns(below, change.children, given);
  // A moved element is Removed from one place and Added in another, which can be the same parent.
  const placed = change.children.filter((node) => actionOf(node) !== 'Removed');
  if (given) return placed.map((node) => mergeElement(undefined, node, true));
  const known = new Map(below.map((node) => [keyOf(node), node]));
  const entries = placed.map((node) => ({
    key: keyOf(node),
    node: mergeElement(known.get(keyOf(node)), node),
    slot: ordinalOf(node),
  }));
  const { kept, added } = overBelow(
    below.map((node) => ({ key: keyOf(node), node })),
    entries,
    new Set(change.children.filter((node) => actionOf(node) === 'Removed').map(keyOf)),
  );
  return inSlots(kept, added).map(({ node }) => node);
}

// The entries of the layer below with the ones that take their place, and the additions.
function overBelow(below, entries, removed) {
  const pending = new Map(entries.map((entry) => [entry.key, entry]));
  const kept = [];
  for (const entry of below) {
    const change = pending.get(entry.key);
    pending.delete(entry.key);
    if (change) kept.push(change);
    else if (!removed.has(entry.key)) kept.push(entry);
  }
  return { kept, added: entries.filter((entry) => pending.has(entry.key)) };
}

// The ordinal of an element is its place in the merged form. What a differential does not mention keeps its order and takes
// the places left, and an addition without an ordinal comes last.
function inSlots(below, added) {
  const entries = [...below, ...added];
  if (!entries.some(({ slot }) => slot !== undefined)) return entries;
  const taken = new Map();
  const put = (entry, from) => {
    let slot = from;
    while (taken.has(slot)) slot++;
    taken.set(slot, { ...entry, slot });
    return slot;
  };
  for (const entry of entries.filter(({ slot }) => slot !== undefined).sort((a, b) => a.slot - b.slot))
    put(entry, entry.slot);
  let next = 0;
  for (const entry of below.filter(({ slot }) => slot === undefined)) next = put(entry, next) + 1;
  for (const entry of added.filter(({ slot }) => slot === undefined)) put(entry, Math.max(-1, ...taken.keys()) + 1);
  return [...taken.values()].sort((a, b) => a.slot - b.slot);
}

// A differential names a column of a tab by its place, 0 for the first. The places of the lowest layer are kept through all
// layers, also where one of them removes a column: no export shows which number a later layer uses then.
function mergeColumns(below, changes, given) {
  const columns = new Map(below.map((node, index) => [Number(node.attrs.id ?? index), node]));
  for (const [index, change] of changes.entries()) {
    const place = Number(change.attrs.id ?? index);
    if (actionOf(change) === 'Removed') columns.delete(place);
    else columns.set(place, mergeElement(columns.get(place), change, given));
  }
  return [...columns]
    .sort(([a], [b]) => a - b)
    .map(([place, node]) => ({ ...node, attrs: { ...node.attrs, id: String(place) } }));
}

const spanOf = (cell) => Math.max(1, Number(cell.attrs.rowspan) || 1);
const emptyRows = (count) => Array.from({ length: count }, () => ({ name: 'row', attrs: {}, children: [], text: '' }));

// The cells of all rows, each with its column (1 for the first) and its row. The empty rows under a cell of several rows go
// with the last cell before them.
function cellsOf(rows) {
  const cells = [];
  const leading = [];
  for (const row of rows) {
    if (row.children.length)
      for (const [index, cell] of row.children.entries()) cells.push({ cell, column: index + 1, row, after: [] });
    else (cells.at(-1)?.after ?? leading).push(row);
  }
  return { cells, leading };
}

// The ordinal of a cell is its column times 10000 plus its place among all cells of the section: 10000 and 20001 are the
// first row, 10002 starts the second.
const placeOf = (cell) => {
  const ordinal = ordinalOf(cell);
  return ordinal === undefined ? {} : { column: Math.floor(ordinal / 10000), slot: ordinal % 10000 };
};

function mergeRows(rows, changes, given) {
  // An Added section is complete: its rows are as they will be.
  if (given)
    return changes.map((row) => ({
      ...row,
      attrs: withoutMarks(row.attrs),
      children: mergeChildren(row.name, [], row, true),
    }));
  const { cells, leading } = cellsOf(rows);
  const below = cells.map((entry) => ({ ...entry, key: keyOf(entry.cell), isBelow: true }));
  const known = new Map(below.map((entry) => [entry.key, entry]));
  const mentioned = cellsOf(changes).cells;
  const { kept, added } = overBelow(
    below,
    mentioned
      .filter(({ cell }) => actionOf(cell) !== 'Removed')
      .map((change) => ({ key: keyOf(change.cell), ...mergedCell(known.get(keyOf(change.cell)), change) })),
    new Set(mentioned.filter(({ cell }) => actionOf(cell) === 'Removed').map(({ cell }) => keyOf(cell))),
  );
  return [...leading, ...rowsOf(inSlots(kept, added))];
}

function mergedCell(below, change) {
  const cell = mergeElement(below?.cell, change.cell);
  const place = { column: change.column, ...placeOf(change.cell), isMentioned: true, isBelow: Boolean(below) };
  if (below && spanOf(below.cell) === spanOf(cell)) return { ...below, ...place, cell };
  // A differential leaves out the empty rows under a cell that it does not add.
  const isFilled = !change.after.length && actionOf(change.cell) !== 'Added';
  return {
    ...place,
    cell,
    row: below?.row ?? change.row,
    after: isFilled ? emptyRows(spanOf(cell) - 1) : change.after,
    isFilled,
  };
}

// Whether a cell goes on with the row of the cell before it: they share a row of one layer, or their places say so.
function continuesRow(cell, before) {
  if (!before || cell.column <= before.column) return false;
  if (cell.row === before.row) return true;
  if (!cell.isMentioned && before.isBelow) return false;
  return cell.slot !== undefined && cell.column - before.column === cell.slot - before.slot;
}

function rowsOf(cells) {
  const rows = [];
  for (const [index, cell] of cells.entries()) {
    if (continuesRow(cell, cells[index - 1])) rows.at(-1).push(cell);
    else rows.push([cell]);
  }
  return rows.flatMap((row) => [
    { ...row[0].row, attrs: withoutMarks(row[0].row.attrs), children: row.map(({ cell }) => cell) },
    // Beside a cell of several rows, the next cells can stand in the rows under it.
    ...row.flatMap(({ after, isFilled }) => (isFilled && row.length > 1 ? [] : after)),
  ]);
}

const hasControl = (cell) => cell.children.some((node) => node.name === 'control');
const isPlaceholder = (cell) => cell.unknown && !hasControl(cell);
const CONTAINERS = { tab: 'columns', column: 'sections', section: 'rows' };

/**
 * Takes out what no layer describes. A differential mentions unchanged elements by id and place only: such a cell stays as a
 * spacer where it holds the place of a cell beside it, and a tab or section goes when nothing is left in it.
 */
function withoutUnknown(node) {
  let children = node.children;
  if (node.name === 'rows') children = knownRows(children);
  children = children.map(withoutUnknown);
  if (node.name === 'sections' || node.name === 'tabs')
    children = children.filter((item) => !item.unknown || hasContent(item));
  if (node.name === 'columns')
    children = children.map(({ attrs: { id: _place, ...attrs }, ...column }) => ({ ...column, attrs })); // NOSONAR: the omitted member
  return { ...node, children };
}
const hasContent = (node) =>
  childrenOf(node, CONTAINERS[node.name]).some((item) => item.name !== 'column' || hasContent(item));

function knownRows(rows) {
  const known = [];
  let dropped = false;
  for (const row of rows) {
    // The empty rows under a cell go with it.
    if (row.children.length) dropped = row.children.every(isPlaceholder);
    if (dropped) continue;
    const cells = row.children.map((cell) => {
      const { id, colspan } = cell.attrs;
      return isPlaceholder(cell) ? { ...cell, attrs: { id, ...(colspan ? { colspan } : {}) }, children: [] } : cell;
    });
    known.push({ ...row, children: cells });
  }
  return known;
}

/** The layers that count once `xml` lies on top of them: a full FormXml replaces everything below it. */
export const stackedFormLayers = (below, xml) => (isFormDifferential(xml) ? [...below, xml] : [xml]);

/**
 * The FormXml that the layers of one form add up to, the lowest first. `baseMissing`: the lowest is a differential itself, so
 * the result holds only what the differentials describe.
 */
export function mergeFormLayers(layers) {
  const [lowest, ...above] = layers;
  const baseMissing = isFormDifferential(lowest);
  if (!baseMissing && !above.length) return { xml: lowest, baseMissing };
  let form = parseSolutionXml(lowest);
  if (baseMissing) form = mergeElement(undefined, form);
  for (const xml of above) form = mergeElement(form, parseSolutionXml(xml));
  return { xml: serializeXml(withoutUnknown(form)), baseMissing };
}
