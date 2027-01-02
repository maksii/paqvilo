// What the entries of the corrections files make of one text of the export, without importing the portal: the same steps as
// a run (mirage/lib/corrections-apply.mjs), on a value that the analysis has read.
import { replacedText } from '../../mirage/lib/corrections-apply.mjs';
import { namesEverything, normalizedText, sha256 } from '../../mirage/lib/corrections.mjs';

const textOf = (value) => normalizedText(Buffer.isBuffer(value) ? value.toString('utf8') : String(value ?? ''));
const items = (text) =>
  text
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** The text that a stated value means; undefined when the sources that the analysis reads do not tell. */
function statedText(stated, lookup) {
  if (stated.content) return textOf(stated.content);
  if (Object.hasOwn(stated, 'literal')) return textOf(stated.literal);
  const value = lookup(stated);
  return value === undefined ? undefined : textOf(value);
}

function holds(expect, text, lookup) {
  if (expect.sha256) return sha256(text) === expect.sha256.toLowerCase();
  const isStated = ['literal', 'content', 'profile', 'export'].some((form) => Object.hasOwn(expect, form));
  // An expectation without a value of its own holds for every source.
  return !isStated || statedText(expect, lookup) === text;
}

const CHANGE = {
  set({ set, expect }, text, lookup) {
    const wanted = statedText(set, lookup);
    if (wanted === undefined) return { status: 'not-read', text };
    if (wanted === text) return { status: 'not-needed', text };
    return holds(expect, text, lookup) ? { status: 'applied', text: wanted } : { status: 'source-changed', text };
  },
  replace: ({ replace }, text) => ({ text, ...replacedText(text, replace) }),
  include({ include }, text) {
    const present = items(text);
    const missing = include.filter((item) => !present.includes(item));
    if (namesEverything(text) || !missing.length) return { status: 'not-needed', text };
    return { status: 'applied', text: [...present, ...missing].join(',') };
  },
  exclude({ exclude }, text) {
    const present = items(text);
    if (namesEverything(text)) return { status: 'source-changed', text };
    const kept = present.filter((item) => !exclude.includes(item));
    if (kept.length === present.length) return { status: 'not-needed', text };
    const left = kept.join(',');
    return namesEverything(left) ? { status: 'source-changed', text } : { status: 'applied', text: left };
  },
};

/** An optional file that is not on this computer changes nothing. */
const withoutFile = (_entry, text) => ({ status: 'file-missing', text });

/**
 * The text after `entries`, in their order: `{ text, statuses }`, with the status of each entry in a Map. `lookup` answers
 * the value of `{ profile }` or `{ export }`, undefined when it is not known. An entry whose effect cannot be told is
 * `not-read`.
 */
export function correctedText(value, entries, lookup = () => undefined) {
  let text = textOf(value);
  const statuses = new Map();
  for (const entry of entries) {
    const change = entry.missingFile ? withoutFile : CHANGE[entry.change];
    const result = change?.(entry, text, lookup) ?? { status: 'not-read', text };
    statuses.set(entry, result.status);
    text = result.text;
  }
  return { text, statuses };
}
