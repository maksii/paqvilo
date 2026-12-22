// Web role names in one text field: separated by commas, and a name that contains a comma in double quotes.
const quote = (name) => `"${name.replaceAll('"', '""')}"`;

/** The names as the field shows them. `known`: the role names of the portal, one of which may begin like another. */
export function formatRoleNames(names, known = []) {
  return names
    .map((name) =>
      /[",]/.test(name) || name !== name.trim() || known.some((other) => other.startsWith(name + ','))
        ? quote(name)
        : name,
    )
    .join(', ');
}

/** The names a field holds, each once. A known name with a comma is also read without quotes. */
export function parseRoleNames(text, known = []) {
  const withComma = known.filter((name) => name.includes(',')).sort((a, b) => b.length - a.length);
  const names = new Set();
  let rest = text;
  while ((rest = rest.replace(/^[\s,]+/, ''))) {
    const quoted = /^"((?:[^"]|"")+)"\s*(?=,|$)/.exec(rest);
    const start = rest;
    const listed = withComma.find((name) => start.startsWith(name) && /^\s*(?:,|$)/.test(start.slice(name.length)));
    const [taken] = quoted ?? [listed ?? rest.split(',', 1)[0]];
    names.add(quoted ? quoted[1].replaceAll('""', '"') : taken.trim());
    rest = rest.slice(taken.length);
  }
  return [...names];
}
