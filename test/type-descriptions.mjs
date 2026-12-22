// Compares a real value with a declared type. describeType writes the value as a TypeScript type, and FITS holds the
// type that tests it against the declaration. Assignability alone is not enough: every object, an array too, is
// assignable to a type with an index signature of `any`.

const DEPTH = 5;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
// Words can be members of a declared union. Every other text is `string`: no token or path of a runtime is printed.
const WORD = /^[a-z]{1,16}(?:[.-][a-z]{1,16}){0,3}$|^(?:[A-Z][a-z]{1,15}){1,4}$/;

function memberNames(value) {
  const names = new Set(Object.keys(value));
  // The members of a class instance are on its prototypes.
  for (let at = Object.getPrototypeOf(value); at && at !== Object.prototype; at = Object.getPrototypeOf(at))
    for (const name of Object.getOwnPropertyNames(at)) if (name !== 'constructor') names.add(name);
  return [...names];
}

function describeObject(value, depth) {
  const members = memberNames(value).map((name) => {
    const key = IDENTIFIER.test(name) ? name : JSON.stringify(name);
    return `${key}: ${describeType(value[name], depth - 1)}`;
  });
  return `{ ${members.join('; ')} }`;
}

/** The type of a value. Below the depth limit everything is `any`, which FITS does not test. */
export function describeType(value, depth = DEPTH) {
  if (value === null) return 'null';
  if (typeof value === 'function') return '((...values: any[]) => any)';
  if (typeof value === 'string') return WORD.test(value) ? JSON.stringify(value) : 'string';
  if (typeof value === 'bigint' || typeof value === 'symbol') return typeof value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'number';
  if (typeof value !== 'object') return String(value);
  if (depth === 0) return 'any';
  if (Array.isArray(value)) {
    const items = [...new Set(value.map((item) => describeType(item, depth - 1)))];
    return `(${items.join(' | ') || 'never'})[]`;
  }
  return describeObject(value, depth);
}

/** `Fits<Real, Declared>` is `true`, or an object type that leads to each member whose type is another one. */
export const FITS = `
type IsAny<T> = 0 extends 1 & T ? true : false;
type Wrong<Real, Declared> = { real: Real; declared: Declared };
type Written<T> = keyof { [K in keyof T as string extends K ? never : number extends K ? never : symbol extends K ? never : K]: 0 };
type Indexed<T> = string extends keyof T ? T[string & keyof T] : any;
type Fits<Real, Declared> =
  true extends IsAny<Declared> | IsAny<Real> ? true
  : unknown extends Declared ? true
  : [Real] extends [never] ? true
  : [Exclude<EachFits<Real, Declared>, true>] extends [never] ? true
  : Exclude<EachFits<Real, Declared>, true>;
type EachFits<Real, Declared> = Real extends unknown ? OneFits<Real, Declared> : never;
type OneFits<Real, Declared> =
  Real extends (...values: any[]) => any
    ? [Extract<Declared, ((...values: any[]) => any) | (new (...values: any[]) => any)>] extends [never]
      ? Wrong<Real, Declared> : true
  : Real extends readonly (infer Item)[]
    ? [Extract<Declared, readonly any[]>] extends [never] ? Wrong<Real, Declared>
      : Fits<Item, Extract<Declared, readonly any[]>[number]>
  : Real extends object ? ObjectFits<Real, Exclude<Extract<Declared, object>, readonly any[]>, Declared>
  : Real extends Declared ? true
  : Wrong<Real, Declared>;
type ObjectFits<Real, Choices, Declared> =
  [Choices] extends [never] ? Wrong<Real, Declared>
  : true extends EachChoice<Real, Choices> ? true
  : EachChoice<Real, Choices>;
type EachChoice<Real, Choices> = Choices extends unknown
  ? [Problems<Real, Choices>] extends [never] ? true : Problems<Real, Choices>
  : never;
type Problems<Real, T> = {
  [K in Written<T> | keyof Real]:
    K extends keyof Real
      ? K extends Written<T> ? At<K, Fits<Real[K], T[K]>> : At<K, Fits<Real[K], Indexed<T>>>
    : K extends keyof T ? undefined extends T[K] ? never : { missing: K }
    : never;
}[Written<T> | keyof Real];
type At<K extends PropertyKey, Result> = [Result] extends [true] ? never : { [Name in K]: Exclude<Result, true> };
`;
