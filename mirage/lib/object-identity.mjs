// Numbers for objects, so that a memo can recognise the state it was made from without keeping that state in memory.
const numbers = new WeakMap();
let last = 0;

/** A number of this object alone, which no later object gets again. Any other value is returned as it is. */
export function identityOf(value) {
  if (value === null || typeof value !== 'object') return value;
  if (!numbers.has(value)) numbers.set(value, ++last);
  return numbers.get(value);
}
