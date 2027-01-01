// Guided edits of a configuration document. An edit names a setting by its path; the document around it keeps its
// comments, layout and line endings. Every edit is checked against the same edit of the plain data, so a construct this
// module does not handle refuses the save instead of changing another setting.
import { isDeepStrictEqual } from 'node:util';
import YAML from '../yaml-lazy.mjs';
import { savedText } from '../local-file.mjs';

export const setupError = (message, status = 400) => Object.assign(new Error(message), { status });

const PARSING = { uniqueKeys: true, merge: true };
const ALIAS_LIMIT = { maxAliasCount: 50 };
const BYTE_ORDER_MARK = '\uFEFF';
const blocked = new Set(['__proto__', 'prototype', 'constructor']);
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** A path as messages show it: sites.web.routes[0].url. */
const shown = (path) =>
  path.reduce((text, key) => {
    if (Number.isInteger(key)) return `${text}[${key}]`;
    return text ? `${text}.${key}` : String(key);
  }, '');

/** The data of a node of `doc`; an empty value is null. */
const dataOf = (node, doc) => node?.toJS(doc, ALIAS_LIMIT) ?? null;
/** A node for plain data, without anchors: data that an alias repeats is written out. */
const nodeFor = (doc, data) => doc.createNode(data, { aliasDuplicateObjects: false });
const joined = (...comments) => comments.filter((text) => text != null).join('\n') || undefined;

/** Whether a text holds nothing but comments and empty lines: such a configuration file has no settings yet. */
export const blankConfiguration = (text) =>
  text
    .replace(BYTE_ORDER_MARK, '')
    .split('\n')
    .map((line) => line.trim())
    .every((line) => line === '' || line === '---' || line.startsWith('#'));

// An empty document, or one with comments only, is an empty mapping, as the command line reads it.
function startMapping(doc) {
  const map = new YAML.YAMLMap(doc.schema);
  map.commentBefore = joined(doc.contents?.commentBefore, doc.contents?.comment);
  doc.contents = map;
}

/** Parses a configuration text into its document and its data; `label` names it in errors. */
export function configDocument(text, label) {
  try {
    savedText(text ?? '', label);
  } catch (error) {
    throw setupError(error.message);
  }
  const doc = YAML.parseDocument(text ?? '{}\n', PARSING);
  if (doc.errors.length) throw setupError(`${label}: ${doc.errors[0].message}`);
  let raw = doc.toJS(ALIAS_LIMIT);
  if (raw === null) {
    startMapping(doc);
    raw = {};
  }
  if (!plain(raw)) throw setupError(`${label} must be a mapping`);
  return { doc, raw };
}

// ---- line endings and layout

const count = (text, part) => text.split(part).length - 1;
const usesCarriageReturns = (text) => count(text, '\r\n') * 2 > count(text, '\n');
/** `text` with the line endings that most lines of `original` have. */
export function withLineEndingsOf(original, text) {
  const lines = text.replaceAll('\r\n', '\n');
  return usesCarriageReturns(original) ? lines.replaceAll('\n', '\r\n') : lines;
}
/** `text` with the line endings and byte order mark of `original` (null: a new file, which keeps the text). */
export function withStyleOf(original, text) {
  if (original === null) return text;
  return (
    (original.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : '') +
    withLineEndingsOf(original, text.replace(BYTE_ORDER_MARK, ''))
  );
}

/** The JSON text of `data`, indented as `original` is. */
export function jsonText(data, original) {
  const indent = /^\uFEFF?\{\r?\n([ \t]+)"/.exec(original ?? '')?.[1] ?? 2;
  return withStyleOf(original, JSON.stringify(data, null, indent) + '\n');
}

const columnOf = (text, offset) => offset - (text.lastIndexOf('\n', offset - 1) + 1);

/** The indentation of a source: its first nested mapping, and whether a list below a key is indented. */
function layoutOf(source, doc) {
  const steps = {};
  YAML.visit(doc, {
    Pair(_key, { value }, ancestors) {
      const parent = ancestors.at(-1);
      if (!YAML.isCollection(value) || value.flow || !value.range || !parent.range) return;
      steps[YAML.isSeq(value) ? 'list' : 'map'] ??=
        columnOf(source, value.range[0]) - columnOf(source, parent.range[0]);
    },
  });
  return { indent: steps.map || steps.list || 2, indentSeq: steps.list !== 0 };
}

// ---- keys, merge keys and aliases

const mergeName = (value) => value === '<<' || (typeof value === 'symbol' && value.description === '<<');
const isMerge = ({ key }) => YAML.isScalar(key) && (!key.type || key.type === 'PLAIN') && mergeName(key.value);
const hasMerge = (map) => map.items.some(isMerge);
/** The name of a key in the data: `2024:` is a number in the document and "2024" in the data. */
const keyName = (key) => String((YAML.isScalar(key) ? key.value : key) ?? '');
const ownPairs = (map, name) => map.items.filter((pair) => !isMerge(pair) && keyName(pair.key) === String(name));
function ownPair(map, name) {
  const pairs = ownPairs(map, name);
  if (pairs.length > 1)
    throw setupError(
      `The file has two entries named ${name}, one of them without quotation marks. Keep one of them in the Settings file.`,
    );
  return pairs[0];
}

/** Writes the settings a mapping takes from its merge keys into it, without the setting `omit`. */
function expandMerge(doc, map, omit) {
  const own = new Set(map.items.filter((pair) => !isMerge(pair)).map((pair) => keyName(pair.key)));
  const inherited = Object.entries(dataOf(map, doc))
    .filter(([name]) => !own.has(name) && name !== omit)
    .map(([name, data]) => new YAML.Pair(doc.createNode(name), nodeFor(doc, data)));
  const first = map.items.find(isMerge);
  if (inherited.length && first.key.commentBefore) inherited[0].key.commentBefore = first.key.commentBefore;
  map.items = map.items.flatMap((pair) => {
    if (pair === first) return inherited;
    return isMerge(pair) ? [] : [pair];
  });
}

function anchorsIn(root) {
  const found = new Set();
  if (root)
    YAML.visit(root, {
      Node(_key, node) {
        if (node.anchor) found.add(node);
      },
    });
  return found;
}

function aliasUse(doc, key, alias, ancestors) {
  const at = ancestors.findLastIndex((node) => YAML.isPair(node) && isMerge(node));
  if (at > 0) return () => hasMerge(ancestors[at - 1]) && expandMerge(doc, ancestors[at - 1]);
  const copy = withCommentsOf(nodeFor(doc, dataOf(alias, doc)), alias);
  const parent = ancestors.at(-1);
  return () => {
    if (YAML.isPair(parent)) parent[key] = copy;
    else parent.items[key] = copy;
  };
}

/** Before a value with anchors is replaced or removed: every alias of them, inside and outside, gets its own copy. */
function releaseAnchors(doc, root) {
  const anchors = anchorsIn(root);
  if (!anchors.size) return;
  const uses = [];
  YAML.visit(doc, {
    Alias(key, alias, ancestors) {
      if (anchors.has(alias.resolve(doc))) uses.push(aliasUse(doc, key, alias, ancestors));
    },
  });
  for (const apply of uses) apply();
  for (const node of anchors) delete node.anchor;
}

/** Whether the setting at `path` has its value from an alias or a merge key. */
function fromAlias(doc, path) {
  let node = doc.contents;
  for (const key of path) {
    if (YAML.isAlias(node)) return true;
    if (YAML.isSeq(node)) node = node.items[key];
    else if (YAML.isMap(node)) {
      const pair = ownPairs(node, key)[0];
      if (!pair) return hasMerge(node);
      node = pair.value;
    } else return false;
  }
  return YAML.isAlias(node);
}

// ---- comments of a replaced value

function hasComments(root) {
  let found = false;
  if (root)
    YAML.visit(root, {
      Node(_key, node) {
        found ||= Boolean(node.comment || node.commentBefore);
        return found ? YAML.visit.BREAK : undefined;
      },
    });
  return found;
}

const isString = (node) => YAML.isScalar(node) && typeof node.value === 'string';
const QUOTING = new Set(['PLAIN', 'QUOTE_SINGLE', 'QUOTE_DOUBLE']);
/** Gives a new value the comments and the quoting of the single value it replaces, where it has none of its own. */
function withCommentsOf(node, old) {
  if (!YAML.isScalar(old) && !YAML.isAlias(old)) return node;
  if (YAML.isScalar(node)) {
    node.commentBefore ??= old.commentBefore;
    node.comment ??= old.comment;
    if (!node.type && isString(node) && isString(old) && QUOTING.has(old.type)) node.type = old.type;
  } else node.commentBefore = joined(old.commentBefore, old.comment, node.commentBefore);
  return node;
}

function sameData(doc, left, right) {
  const values = [dataOf(left, doc), dataOf(right, doc)];
  // The order of a mapping can count: the first site and the first environment are the defaults.
  return isDeepStrictEqual(...values) && JSON.stringify(values[0]) === JSON.stringify(values[1]);
}

const textOf = (doc, node) => JSON.stringify(dataOf(node, doc));
/** The name of the setting that describes a list entry: its first one, such as an id. */
const leadingKey = (item) =>
  YAML.isMap(item) && item.items.length && !isMerge(item.items[0]) ? keyName(item.items[0].key) : null;
/** What a list entry gives for the setting `name`, as a text that equal entries share. */
function entryText(doc, item, name) {
  const pair = YAML.isMap(item) ? ownPairs(item, name)[0] : undefined;
  return pair && JSON.stringify([name, dataOf(pair.value, doc)]);
}

/** Takes the comment above the first entry along when that entry moves; the parser gives it to the collection. */
function placeItems(old, items, commented) {
  const [first] = old.items;
  if (old.commentBefore && first && items[0] !== first && items.includes(first)) {
    const entry = commented(first);
    entry.commentBefore = joined(old.commentBefore, entry.commentBefore);
    delete old.commentBefore;
  }
  old.items = items;
  return old;
}

function replacedMap(doc, old, node) {
  if (hasMerge(old)) expandMerge(doc, old);
  const items = node.items.map((pair) => {
    const kept = isMerge(pair) ? undefined : ownPair(old, keyName(pair.key));
    if (!kept) return pair;
    kept.value = replaced(doc, kept.value, pair.value);
    if (pair.key.commentBefore) kept.key.commentBefore = pair.key.commentBefore;
    return kept;
  });
  return placeItems(old, items, (pair) => pair.key);
}

function replacedList(doc, old, node) {
  const free = new Set(old.items.keys());
  // Looks up the entries by text: a comparison of each new entry with each old one takes minutes for a long list.
  const claimer = (oldText, newTexts) => {
    const places = new Map();
    for (const [index, item] of old.items.entries()) {
      const text = oldText(item);
      if (places.has(text)) places.get(text).push(index);
      else places.set(text, [index]);
    }
    return (item) => {
      const found = newTexts(item)
        .map((text) => places.get(text)?.find((index) => free.has(index)))
        .filter((index) => index !== undefined);
      if (!found.length) return undefined;
      const index = Math.min(...found);
      free.delete(index);
      return old.items[index];
    };
  };
  const names = [...new Set(old.items.map(leadingKey))].filter((name) => name !== null);
  const equalTo = claimer(
    (item) => textOf(doc, item),
    (item) => [textOf(doc, item)],
  );
  const describedBy = claimer(
    (item) => (leadingKey(item) === null ? undefined : entryText(doc, item, leadingKey(item))),
    (item) => names.map((name) => entryText(doc, item, name)).filter(Boolean),
  );
  const equal = node.items.map(equalTo);
  const items = node.items.map((item, index) => replaced(doc, equal[index] ?? describedBy(item), item));
  return placeItems(old, items, (item) => item);
}

/** The value `node` in place of `old`: what is equal keeps its text and comments, a comment given with `node` wins. */
function replaced(doc, old, node) {
  if (!old) return node;
  if (!hasComments(node) && sameData(doc, old, node)) return old;
  const kind = [YAML.isMap, YAML.isSeq].find((is) => is(old) && is(node));
  if (!kind) return withCommentsOf(node, old);
  const result = kind === YAML.isMap ? replacedMap(doc, old, node) : replacedList(doc, old, node);
  if (node.commentBefore) result.commentBefore = node.commentBefore;
  if (node.comment) result.comment = node.comment;
  return result;
}

// ---- one edit

function validEdit(edit) {
  return (
    edit &&
    ['set', 'delete'].includes(edit.op) &&
    Array.isArray(edit.path) &&
    edit.path.length > 0 &&
    edit.path.length <= 12 &&
    !edit.path.some(
      (key) => !((typeof key === 'string' && key && !blocked.has(key)) || (Number.isInteger(key) && key >= 0)),
    )
  );
}

/** The node an edit sets, with the comments of a YAML field; its anchors and aliases are written out. */
function editNode(doc, edit) {
  if (edit.yaml === undefined) return nodeFor(doc, edit.value ?? null);
  if (typeof edit.yaml !== 'string' || edit.value !== undefined)
    throw setupError('A YAML field edit must contain only YAML text.');
  const field = YAML.parseDocument(edit.yaml.replaceAll('\r\n', '\n'), PARSING);
  if (field.errors.length) throw setupError(field.errors[0].message);
  field.toJS(ALIAS_LIMIT);
  releaseAnchors(field, field.contents);
  const node = field.contents ?? doc.createNode(null);
  node.commentBefore = joined(field.commentBefore, node.commentBefore);
  node.comment = joined(node.comment, field.comment);
  return node;
}

function listIndex(list, key, path) {
  const index = Number(key);
  if (!Number.isInteger(index) || index < 0 || index > list.items.length)
    throw setupError(`Invalid configuration field path: ${shown(path)} is not an entry of this list.`);
  return index;
}

/** The collection a path continues in: an alias gets its own copy, and an empty value or a missing one is started. */
function collectionAt(doc, node, path, depth, originShorthand) {
  let value = YAML.isAlias(node) ? withCommentsOf(nodeFor(doc, dataOf(node, doc)), node) : node;
  if (YAML.isCollection(value)) return value;
  if (originShorthand && isString(value)) {
    // `dev: https://…` is the short form of `dev: { url: https://… }`.
    const environment = new YAML.YAMLMap(doc.schema);
    environment.items.push(new YAML.Pair(doc.createNode('url'), value));
    return environment;
  }
  if (value && value.value !== null)
    throw setupError(
      `${shown(path.slice(0, depth + 1))} holds a single value, so ${shown(path)} cannot be set. Change it in the Settings file.`,
    );
  const empty = value;
  // An alias of the empty value stays empty.
  if (empty) releaseAnchors(doc, empty);
  value = Number.isInteger(path[depth + 1]) ? new YAML.YAMLSeq(doc.schema) : new YAML.YAMLMap(doc.schema);
  return empty ? withCommentsOf(value, empty) : value;
}

/** Walks to the collection that holds the last key of `path`; what it takes from a merge key becomes its own. */
function holderOf(doc, path, shorthandDepth) {
  let holder = doc.contents;
  if (!holder.items.length) holder.flow = false;
  for (const [depth, key] of path.slice(0, -1).entries()) {
    const below = (node) => collectionAt(doc, node, path, depth, depth === shorthandDepth);
    if (YAML.isSeq(holder)) {
      const index = listIndex(holder, key, path);
      holder = holder.items[index] = below(holder.items[index]);
      continue;
    }
    let pair = ownPair(holder, key);
    if (!pair) {
      const inherited = hasMerge(holder) ? dataOf(holder, doc)[key] : undefined;
      pair = new YAML.Pair(doc.createNode(key), inherited === undefined ? null : nodeFor(doc, inherited));
      holder.items.push(pair);
    }
    holder = pair.value = below(pair.value);
  }
  return holder;
}

function setNode(doc, path, node, shorthandDepth) {
  const holder = holderOf(doc, path, shorthandDepth),
    key = path.at(-1);
  if (YAML.isSeq(holder)) {
    const index = listIndex(holder, key, path);
    releaseAnchors(doc, holder.items[index]);
    holder.items[index] = replaced(doc, holder.items[index], node);
    return;
  }
  const pair = ownPair(holder, key);
  if (!pair) {
    holder.items.push(new YAML.Pair(doc.createNode(key), node));
    return;
  }
  releaseAnchors(doc, pair.value);
  pair.value = replaced(doc, pair.value, node);
}

function deleteNode(doc, path) {
  const holder = holderOf(doc, path),
    key = path.at(-1);
  if (YAML.isSeq(holder)) {
    const index = listIndex(holder, key, path);
    releaseAnchors(doc, holder.items[index]);
    holder.items.splice(index, 1);
    return;
  }
  const pair = ownPair(holder, key);
  if (pair) {
    releaseAnchors(doc, pair.value);
    holder.items.splice(holder.items.indexOf(pair), 1);
  }
  // Without its own value the setting would come back from the merge key.
  if (hasMerge(holder) && Object.hasOwn(dataOf(holder, doc), String(key))) expandMerge(doc, holder, String(key));
}

// ---- the same edit of the plain data

const copyOf = (value) => {
  if (Array.isArray(value)) return value.map(copyOf);
  return plain(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyOf(item)])) : value;
};
const has = (value, key) => value !== null && typeof value === 'object' && Object.hasOwn(value, key);

function dataHolder(data, path, shorthandDepth) {
  let holder = data;
  for (const [depth, key] of path.slice(0, -1).entries()) {
    if (depth === shorthandDepth && typeof holder[key] === 'string') holder[key] = { url: holder[key] };
    holder[key] ??= Number.isInteger(path[depth + 1]) ? [] : {};
    holder = holder[key];
  }
  return holder;
}

function deleteData(data, path) {
  const holder = path.slice(0, -1).reduce((value, key) => value[key], data);
  if (Array.isArray(holder)) holder.splice(Number(path.at(-1)), 1);
  else delete holder[path.at(-1)];
}

function hasSetting(data, path) {
  let value = data;
  for (const key of path) {
    if (!has(value, key)) return false;
    value = value[key];
  }
  return true;
}

function differences(left, right, at = []) {
  if (isDeepStrictEqual(left, right)) return [];
  if (!(plain(left) && plain(right)) && !(Array.isArray(left) && Array.isArray(right))) return [at];
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].flatMap((key) =>
    has(left, key) && has(right, key) ? differences(left[key], right[key], [...at, key]) : [[...at, key]],
  );
}
const overlaps = (left, right) =>
  left.slice(0, right.length).every((key, index) => String(key) === String(right[index]));

const refusal = (path) =>
  setupError(`${shown(path)} cannot be changed here without changing other settings. Change it in the Settings file.`);

/**
 * Applies one edit. Answers false when there is nothing to change, else the settings that change with it because they
 * use the edited part through an anchor.
 */
function applyEdit(doc, edit, environmentShorthand) {
  if (!validEdit(edit)) throw setupError('Invalid configuration field path.');
  const { path } = edit;
  const expected = copyOf(doc.toJS(ALIAS_LIMIT));
  if (edit.op === 'delete') {
    if (!hasSetting(expected, path)) return false;
    deleteNode(doc, path);
    deleteData(expected, path);
  } else {
    const shorthand =
      environmentShorthand && path[0] === 'sites' && path[2] === 'environments' && path.length > 4 ? 3 : -1;
    const node = editNode(doc, edit),
      value = copyOf(dataOf(node, doc));
    setNode(doc, path, node, shorthand);
    dataHolder(expected, path, shorthand)[path.at(-1)] = value;
  }
  const changed = differences(expected, doc.toJS(ALIAS_LIMIT));
  if (changed.some((at) => overlaps(at, path) || !fromAlias(doc, at))) throw refusal(path);
  return changed.map(shown);
}

// ---- the edited text

function keptToken(node, next, texts) {
  const value = texts.source.slice(node.range[0], node.range[1]);
  return {
    start: next.range[0],
    end: next.range[1],
    value,
    oneLine: !value.includes('\n'),
    // The lines of a longer value hold their own indentation, which fits only where the value has not moved.
    unmoved: columnOf(texts.source, node.range[0]) === columnOf(texts.rendered, next.range[0]),
  };
}

/**
 * The tokens of unchanged values: rendering normalises their spelling, quoting and spacing. `node` is the value in the
 * source, `edited` the same value in the edited document and `next` where it stands in the rendered text.
 */
function keptTokens({ node, edited, next }, texts, found = []) {
  if (!node?.range || !next?.range) return found;
  const same = YAML.isScalar(node)
    ? YAML.isScalar(edited) && Object.is(node.value, edited.value)
    : node.flow && isDeepStrictEqual(dataOf(node, texts.original), dataOf(edited, texts.doc));
  // A flow collection is kept as a whole.
  if (same) found.push(keptToken(node, next, texts));
  else for (const item of keptItems(node, edited, next)) keptTokens(item, texts, found);
  return found;
}

function keptItems(node, edited, next) {
  if (YAML.isMap(node) && YAML.isMap(edited))
    return node.items.map((pair) => {
      const index = edited.items.findIndex((item) => Object.is(item.key?.value, pair.key?.value));
      return { node: pair.value, edited: edited.items[index]?.value, next: next.items?.[index]?.value };
    });
  if (YAML.isSeq(node) && YAML.isSeq(edited))
    return node.items.map((item, index) => ({ node: item, edited: edited.items[index], next: next.items?.[index] }));
  return [];
}

function* candidates(doc, source) {
  const original = YAML.parseDocument(source, PARSING);
  for (const layout of [layoutOf(source, original), { indent: 2, indentSeq: true }]) {
    const rendered = doc.toString({ lineWidth: 0, ...layout });
    const next = YAML.parseDocument(rendered, PARSING).contents;
    const tokens = keptTokens(
      { node: original.contents, edited: doc.contents, next },
      { source, rendered, original, doc },
    );
    tokens.sort((a, b) => b.start - a.start);
    for (const keeps of [(token) => token.oneLine || token.unmoved, (token) => token.oneLine, () => false])
      yield tokens
        .filter(keeps)
        .reduce((text, token) => text.slice(0, token.start) + token.value + text.slice(token.end), rendered);
  }
}

function holds(text, data) {
  const doc = YAML.parseDocument(text, PARSING);
  return !doc.errors.length && isDeepStrictEqual(doc.toJS(ALIAS_LIMIT), data);
}

/** The text of an edited document that is nearest to its source and holds exactly the edited settings. */
function editedText(doc, source, path) {
  const data = doc.toJS(ALIAS_LIMIT);
  for (const text of candidates(doc, source)) if (holds(text, data)) return text;
  throw refusal(path);
}

/**
 * Applies the guided `operations` to a configuration text (null: a new file). `environmentShorthand` lets a field of a
 * site's environment be set where the file gives only its address. `json` gives the text of a JSON file. Answers
 * `{ text, sharedChanges }`: sharedChanges names the settings that changed too, because they use the edited part through
 * a YAML anchor.
 */
export function editConfiguration(original, operations, { environmentShorthand = false, json = false } = {}) {
  if (!Array.isArray(operations) || operations.length > 100) throw setupError('Send at most 100 configuration edits.');
  // A new file starts as an empty block mapping, so guided edits write block-style YAML.
  const source = (original ?? '').replace(BYTE_ORDER_MARK, '').replaceAll('\r\n', '\n');
  const { doc } = configDocument(source, 'Configuration');
  const sharedChanges = new Set();
  let last;
  for (const edit of operations) {
    const changes = applyEdit(doc, edit, environmentShorthand);
    if (!changes) continue;
    last = edit.path;
    for (const name of changes) sharedChanges.add(name);
  }
  let text = original;
  if (json) text = jsonText(doc.toJS(ALIAS_LIMIT), original);
  else if (last || original === null) text = withStyleOf(original, editedText(doc, source, last ?? []));
  return { text, sharedChanges: [...sharedChanges] };
}
