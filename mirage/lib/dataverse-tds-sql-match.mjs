// Equality keys for the TDS SQL evaluator: two values that `=` accepts share a key, so a join or an IN list can look its
// candidates up instead of comparing every pair. Values follow the model in dataverse-tds-sql-functions.mjs.
//
//   matchKey(value, ctx)        -> text, null for NULL, undefined for a value that has no key (varbinary)
//   sameKind(keys)              -> whether every key that is not null belongs to one kind (numbers, text or dates)
//   matchSet(values, ctx)       -> { has(value) -> true | false | null (UNKNOWN) | undefined (compare the values) }
//   matchIndex(left, right)     -> (i) => right positions whose keys equal those of left position i, in order
// Values of two kinds compare after a conversion (text beside a number), which no key expresses: the caller then compares.
import { foldText } from './dataverse-values.mjs';
import { parseDecimal } from './dataverse-tds-sql-functions.mjs';

const numberKey = (text) => {
  let { coef, scale } = parseDecimal(text);
  while (scale > 0 && coef % 10n === 0n) {
    coef /= 10n;
    scale -= 1;
  }
  return `n${coef}e${scale}`;
};

function textKey(value, ctx) {
  let end = value.length;
  while (end > 0 && value[end - 1] === ' ') end -= 1;
  const text = value.slice(0, end);
  return `s${ctx.caseSensitive ? text : foldText(text, ctx.collation ?? 'CI_AI')}`;
}

export function matchKey(value, ctx) {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case 'string':
      return textKey(value, ctx);
    case 'number':
    case 'bigint':
      return Number.isNaN(value) ? undefined : numberKey(String(value));
    case 'boolean':
      return numberKey(value ? '1' : '0');
    default:
  }
  if (value instanceof Date) return `d${value.getTime()}`;
  return 'decimal' in value ? numberKey(value.decimal) : undefined;
}

export function sameKind(keys) {
  const kind = keys.find((key) => key !== null)?.[0];
  return keys.every((key) => key === null || (key !== undefined && key[0] === kind));
}

export function matchSet(values, ctx) {
  const keys = values.map((value) => matchKey(value, ctx));
  if (!sameKind(keys)) return { has: () => undefined };
  const present = new Set(keys);
  const unknown = present.delete(null);
  const [first] = present;
  return {
    has(value) {
      if (!keys.length) return false;
      const key = matchKey(value, ctx);
      if (key === null || first === undefined) return null;
      if (key?.[0] !== first[0]) return undefined;
      if (present.has(key)) return true;
      return unknown ? null : false;
    },
  };
}

// left and right: per position, the keys of the compared columns. A NULL key matches nothing.
export function matchIndex(left, right) {
  const joined = (keys) => (keys.includes(null) ? null : JSON.stringify(keys));
  const positions = new Map();
  right.forEach((keys, j) => {
    const key = joined(keys);
    if (key === null) return;
    if (positions.has(key)) positions.get(key).push(j);
    else positions.set(key, [j]);
  });
  return (i) => positions.get(joined(left[i])) ?? [];
}
