// Route templates of HTTP triggers, as ASP.NET Core reads them: literals, {parameters} with constraints, defaults and
// optional values, several parameters in one segment, and catch-all parameters.

const INT = /^[+-]?\d+$/;
const DECIMAL = /^[+-]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const inRange = (value, min, max) => INT.test(value) && BigInt(value) >= min && BigInt(value) <= max;
const constraints = {
  int: (value) => inRange(value, -(2n ** 31n), 2n ** 31n - 1n),
  long: (value) => inRange(value, -(2n ** 63n), 2n ** 63n - 1n),
  bool: (value) => /^(?:true|false)$/i.test(value),
  guid: (value) => /^[{(]?[\da-f]{8}-?(?:[\da-f]{4}-?){3}[\da-f]{12}[)}]?$/i.test(value),
  alpha: (value) => /^[a-z]*$/i.test(value),
  decimal: (value) => DECIMAL.test(value),
  double: (value) => DECIMAL.test(value),
  float: (value) => DECIMAL.test(value),
  datetime: (value) => !Number.isNaN(Date.parse(value)),
  required: (value) => value !== '',
  minlength: (value, min) => value.length >= Number(min),
  maxlength: (value, max) => value.length <= Number(max),
  length: (value, min, max = min) => value.length >= Number(min) && value.length <= Number(max),
  min: (value, min) => INT.test(value) && BigInt(value) >= BigInt(min),
  max: (value, max) => INT.test(value) && BigInt(value) <= BigInt(max),
  range: (value, min, max) => INT.test(value) && BigInt(value) >= BigInt(min) && BigInt(value) <= BigInt(max),
};

function constraint(text, template) {
  const open = text.indexOf('(');
  const name = (open < 0 ? text : text.slice(0, open)).toLowerCase();
  const argument = open < 0 ? '' : text.slice(open + 1, text.lastIndexOf(')'));
  if (name === 'regex') {
    const pattern = new RegExp(argument.replaceAll('{{', '{').replaceAll('}}', '}'), 'i');
    return (value) => pattern.test(value);
  }
  if (!Object.hasOwn(constraints, name)) throw new Error(`Unknown route constraint "${name}" in "${template}".`);
  const values = argument === '' ? [] : argument.split(',').map((item) => item.trim());
  return (value) => constraints[name](value, ...values);
}

/** Splits on `separator` outside braces and parentheses, which a regex constraint can contain. */
function splitOutside(text, separator) {
  const parts = [''];
  let depth = 0;
  for (const character of text) {
    if ('{('.includes(character)) depth++;
    else if (')}'.includes(character)) depth--;
    if (character === separator && depth === 0) parts.push('');
    else parts[parts.length - 1] += character;
  }
  return parts;
}

function parameter(text, template) {
  const [, stars, rest] = /^(\*{0,2})([^]*)$/.exec(text);
  const [head, ...tests] = splitOutside(rest, ':');
  const last = tests.length ? tests.pop() : head;
  // The default value or the optional mark ends the parameter, after its constraints.
  const equals = splitOutside(last, '=');
  const optional = equals.length === 1 && last.endsWith('?');
  const ending = optional ? last.slice(0, -1) : equals[0];
  const names = head === last && !tests.length && !rest.includes(':') ? [ending] : [head, ...tests, ending];
  return {
    name: names[0],
    catchAll: stars !== '',
    optional,
    default: equals.length > 1 ? equals.slice(1).join('=') : undefined,
    tests: names.slice(1).map((item) => constraint(item, template)),
  };
}

function segment(text, template) {
  const parts = [];
  let at = 0;
  while (at < text.length) {
    if (text[at] !== '{') {
      const open = text.indexOf('{', at);
      const end = open < 0 ? text.length : open;
      parts.push({ literal: text.slice(at, end) });
      at = end;
      continue;
    }
    let depth = 0,
      end = at;
    do {
      if (text[end] === '{') depth++;
      else if (text[end] === '}') depth--;
      end++;
    } while (depth && end < text.length);
    if (depth) throw new Error(`Unbalanced braces in route "${template}".`);
    parts.push(parameter(text.slice(at + 1, end - 1), template));
    at = end;
  }
  return parts;
}

const escape = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
// ASP.NET Core's order: literal, constrained parameter, parameter, constrained catch-all, catch-all.
function precedence(parts) {
  if (parts.length === 1 && parts[0].literal !== undefined) return 1;
  if (parts.length > 1) return 2;
  return (parts[0].catchAll ? 4 : 2) + (parts[0].tests.length ? 0 : 1);
}

function matchSegment(parts, value, values) {
  const parameters = parts.filter((part) => part.name);
  const pattern = parts.map((part) => (part.literal === undefined ? '(.+?)' : escape(part.literal))).join('');
  const found = new RegExp(`^${pattern}$`, 'i').exec(value);
  if (!found) return false;
  return parameters.every((part, index) => {
    values[part.name] = found[index + 1];
    return part.tests.every((test) => test(values[part.name]));
  });
}

// An encoded slash stays encoded in a route value: it did not separate segments.
const decoded = (text) => decodeURIComponent(text.replaceAll(/%2f/gi, (slash) => '%25' + slash.slice(1)));

function absent(parts, values) {
  const [part] = parts;
  if (parts.length > 1 || part.literal !== undefined) return false;
  if (part.default !== undefined) values[part.name] = part.default;
  return part.optional || part.catchAll || part.default !== undefined;
}

function matchRest([part], rest, values) {
  if (!rest) return absent([part], values);
  values[part.name] = decoded(rest);
  return part.tests.every((test) => test(values[part.name]));
}

/** Compiles a template into `{ template, order, match(path) }`; match returns the route values or null. */
export function routeTemplate(template) {
  const segments = splitOutside(template.replace(/^\/|\/$/g, ''), '/')
    .filter(Boolean)
    .map((text) => segment(text, template));
  return {
    template,
    order: segments.map(precedence).join(''),
    match(path) {
      const values = {};
      const given = path.split('/').filter(Boolean);
      for (const [index, parts] of segments.entries()) {
        if (parts[0].catchAll) return matchRest(parts, given.slice(index).join('/'), values) ? values : null;
        const matches =
          index < given.length ? matchSegment(parts, decoded(given[index]), values) : absent(parts, values);
        if (!matches) return null;
      }
      return given.length > segments.length ? null : values;
    },
  };
}

/** The first route in ASP.NET Core's order that accepts the method and path: `{ route, values }` or null. */
export function findRoute(routes, method, path) {
  const ordered = [...routes].sort((a, b) => (a.template.order < b.template.order ? -1 : 1));
  for (const route of ordered) {
    if (route.methods.length && !route.methods.includes(method)) continue;
    const values = route.template.match(path);
    if (values) return { route, values };
  }
  return null;
}
