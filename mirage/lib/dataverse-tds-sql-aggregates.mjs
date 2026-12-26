// The aggregates of the TDS evaluator over the values of one group (plainAggregate), and over the frames of a window
// (movingAggregate), where a row that comes into the frame or leaves it changes the value and the rest is not read again.
// Both give the same value for the same rows. vals never holds NULL.
import { castValue, formatDecimal, parseDecimal } from './dataverse-tds-sql-functions.mjs';
import { fail } from './dataverse-tds-sql-sources.mjs';

export const INT_BOUNDS = { int: [-(2n ** 31n), 2n ** 31n - 1n], bigint: [-(2n ** 63n), 2n ** 63n - 1n] };
export const KIND_OF_TYPE = {
  int: 'int',
  smallint: 'int',
  tinyint: 'int',
  bit: 'int',
  bigint: 'bigint',
  decimal: 'decimal',
  numeric: 'decimal',
  money: 'decimal',
  float: 'float',
  real: 'float',
};
export const isDec = (value) => value !== null && typeof value === 'object' && 'decimal' in value;
export const digitCount = (coef) => (coef < 0n ? -coef : coef).toString().length;
export const scaleUp = (coef, from, to) => coef * 10n ** BigInt(to - from);

export function toNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return Number(value);
  if (isDec(value)) return Number(value.decimal);
  return Number(value);
}

// SUM and AVG by the argument's static kind: int and bigint stay integral (AVG divides as integers), decimal and money are
// exact, anything else is float.
const sumKind = ({ type }) => (type === 'null' ? 'int' : (KIND_OF_TYPE[type] ?? 'float'));
const integerOf = (value) => (typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value));
const partsOf = (value) => parseDecimal(isDec(value) ? value.decimal : String(value));

function integerResult(sum, count, kind, avg) {
  const result = avg ? sum / BigInt(count) : sum;
  const [min, max] = INT_BOUNDS[kind];
  if (result < min || result > max) fail(8115, `Arithmetic overflow error converting expression to data type ${kind}.`);
  return kind === 'bigint' ? result : Number(result);
}

// total has the scale of the group: that of the type, or the largest of its values where that is larger.
function decimalResult(total, scale, count, { type }, avg) {
  if (!avg) {
    if (digitCount(total) > 38) fail(8115, 'Arithmetic overflow error converting numeric to data type numeric.');
    return { decimal: formatDecimal({ coef: total, scale }) };
  }
  const resultScale = type === 'money' ? 4 : Math.max(scale, 6);
  const coef = (total * 10n ** BigInt(resultScale - scale)) / BigInt(count);
  return { decimal: formatDecimal({ coef, scale: resultScale }) };
}

function sumOf(xs) {
  let sum = 0;
  for (const x of xs) sum += x;
  return sum;
}

function deviationOf(name, xs) {
  const n = xs.length;
  const sample = name === 'VAR' || name === 'STDEV';
  if (sample && n < 2) return null;
  const mean = sumOf(xs) / n;
  let squares = 0;
  for (const x of xs) squares += (x - mean) ** 2;
  const variance = squares / (sample ? n - 1 : n);
  return name.startsWith('STDEV') ? Math.sqrt(variance) : variance;
}
const isDeviation = (name) => name.startsWith('VAR') || name.startsWith('STDEV');

function plainSum(name, vals, meta) {
  const avg = name === 'AVG';
  const kind = sumKind(meta);
  if (kind === 'float') {
    const total = sumOf(vals.map(toNumber));
    return avg ? total / vals.length : total;
  }
  if (kind !== 'decimal') {
    const sum = vals.reduce((total, value) => total + integerOf(value), 0n);
    return integerResult(sum, vals.length, kind, avg);
  }
  const parts = vals.map(partsOf);
  const scale = parts.reduce((most, part) => Math.max(most, part.scale), meta.scale ?? 0);
  const total = parts.reduce((sum, part) => sum + scaleUp(part.coef, part.scale, scale), 0n);
  return decimalResult(total, scale, vals.length, meta, avg);
}

/**
 * The value of an aggregate over values. compare(a, b) orders two values, typeOf() is the static type of the argument, and
 * infer(vals) the type its values show where that is not known. Of values that compare as equal, MIN and MAX take the first.
 */
export function plainAggregate(name, vals, { compare, typeOf, infer }) {
  if (name === 'COUNT') return vals.length;
  if (name === 'COUNT_BIG') return BigInt(vals.length);
  if (!vals.length) return null;
  if (name === 'CHECKSUM_AGG') return vals.reduce((sum, value) => sum ^ castValue(value, 'int'), 0);
  if (name === 'MIN' || name === 'MAX') {
    const better = name === 'MIN' ? -1 : 1;
    return vals.reduce((best, value) => (Math.sign(compare(value, best)) === better ? value : best));
  }
  if (isDeviation(name)) return deviationOf(name, vals.map(toNumber));
  return plainSum(name, vals, typeOf() ?? infer(vals));
}

// The aggregates that move. enter(value) and leave(value) follow the rows in their order; value(from, to) is the answer for
// the values in the frame, which are never none.
const countOf = (big) => ({
  enter() {},
  leave() {},
  value: (from, to) => (big ? BigInt(to - from) : to - from),
});

function movingChecksum() {
  let sum = 0;
  const flip = (value) => {
    sum ^= castValue(value, 'int');
  };
  return { enter: flip, leave: flip, value: () => sum };
}

// The candidates of the frame: each is better than every later one, or equal to it, so the first is the answer.
function movingExtreme(name, vals, { compare, work }) {
  const better = name === 'MIN' ? -1 : 1;
  const queue = [];
  let head = 0;
  const beats = (value, index) => {
    work(1);
    return Math.sign(compare(value, vals[index])) === better;
  };
  return {
    enter(value, index) {
      while (queue.length > head && beats(value, queue.at(-1))) queue.pop();
      queue.push(index);
    },
    leave(value, index) {
      if (queue[head] === index) head += 1;
    },
    value: () => vals[queue[head]],
  };
}

function movingInteger(kind, avg) {
  let sum = 0n;
  return {
    enter(value) {
      sum += integerOf(value);
    },
    leave(value) {
      sum -= integerOf(value);
    },
    value: (from, to) => integerResult(sum, to - from, kind, avg),
  };
}

// The sum is kept at the largest scale met so far, and answered at the scale of the values in the frame.
function movingDecimal(meta, avg) {
  let sum = 0n;
  let widest = 0;
  const withScale = []; // how many values of the frame have each scale
  const move = (value, step) => {
    const { coef, scale } = partsOf(value);
    if (scale > widest) {
      sum = scaleUp(sum, widest, scale);
      widest = scale;
    }
    sum += BigInt(step) * scaleUp(coef, scale, widest);
    withScale[scale] = (withScale[scale] ?? 0) + step;
  };
  return {
    enter: (value) => move(value, 1),
    leave: (value) => move(value, -1),
    value(from, to) {
      const scale = Math.max(
        meta.scale ?? 0,
        withScale.findLastIndex((count) => count > 0),
      );
      const total = scale < widest ? sum / 10n ** BigInt(widest - scale) : scaleUp(sum, widest, scale);
      return decimalResult(total, scale, to - from, meta, avg);
    },
  };
}

// Whether no sum of some of these numbers is rounded: they are multiples of one power of two, and all of them together stay
// below 2^53 of it.
const MOST_HALVINGS = 52;
function sumsExactly(xs) {
  let unit = 1;
  let total = 0;
  for (const x of xs) {
    if (!Number.isFinite(x)) return false;
    while (!Number.isInteger(x * unit)) {
      unit *= 2;
      if (unit > 2 ** MOST_HALVINGS) return false;
    }
    total += Math.abs(x);
  }
  return total * unit < 2 ** 53;
}

// A sum of floats grows with its frame. When a number leaves, taking it off is right only where nothing was rounded; else the
// frame is added up again, in the same order as a plain sum.
function movingFloat(vals, avg, { work }) {
  const xs = Float64Array.from(vals, toNumber);
  const exact = sumsExactly(xs);
  let sum = 0;
  let left = false;
  const total = (from, to) => {
    if (exact || !left) return sum;
    work(to - from);
    return sumOf(xs.subarray(from, to));
  };
  return {
    enter(value, index) {
      sum += xs[index];
    },
    leave(value, index) {
      left = true;
      sum -= xs[index];
    },
    value: (from, to) => (avg ? total(from, to) / (to - from) : total(from, to)),
  };
}

// The mean of a frame changes with every row, and the squares are rounded: they are added up again for each frame.
function movingDeviation(name, vals, { work }) {
  const xs = Float64Array.from(vals, toNumber);
  return {
    enter() {},
    leave() {},
    value(from, to) {
      work(to - from);
      return deviationOf(name, xs.subarray(from, to));
    },
  };
}

// The one type that every value shows, or null when they differ: then each frame has a type of its own.
function sharedType(vals, infer) {
  const metas = vals.map((value) => infer([value]));
  return metas.every(({ type }) => type === metas[0].type) ? metas[0] : null;
}
const kindOf = (value) => (typeof value === 'object' ? value.constructor : typeof value);

function movingOf(name, vals, options) {
  if (name === 'COUNT' || name === 'COUNT_BIG') return countOf(name === 'COUNT_BIG');
  if (name === 'CHECKSUM_AGG') return movingChecksum();
  // Values of several kinds convert to one another by pairs, so they have no order of their own.
  if (name === 'MIN' || name === 'MAX')
    return vals.every((value) => kindOf(value) === kindOf(vals[0])) ? movingExtreme(name, vals, options) : null;
  if (isDeviation(name)) return movingDeviation(name, vals, options);
  const meta = options.typeOf() ?? sharedType(vals, options.infer);
  if (!meta) return null;
  const kind = sumKind(meta);
  if (kind === 'float') return movingFloat(vals, name === 'AVG', options);
  return kind === 'decimal' ? movingDecimal(meta, name === 'AVG') : movingInteger(kind, name === 'AVG');
}

/**
 * The value of an aggregate over a frame that only moves forward: (from, to) => the value of vals.slice(from, to), where
 * neither bound of a frame with values lies before that of the last one. options are those of plainAggregate, with work(n),
 * which counts the values read.
 */
export function movingAggregate(name, vals, options) {
  const { work } = options;
  const moving = vals.length ? movingOf(name, vals, options) : null;
  let low = 0;
  let high = 0;
  return (from, to) => {
    if (from >= to) return plainAggregate(name, [], options);
    if (!moving) {
      work(to - from);
      return plainAggregate(name, vals.slice(from, to), options);
    }
    for (; low < Math.min(from, high); low += 1) {
      work(1);
      moving.leave(vals[low], low);
    }
    low = from;
    for (high = Math.max(high, from); high < to; high += 1) {
      work(1);
      moving.enter(vals[high], high);
    }
    return moving.value(from, to);
  };
}
