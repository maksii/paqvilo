// A client can quote the key of a connection string without the rest of it.
const CONNECTION_KEY = /(?:^|;)\s*(?:AccountKey|SharedAccessKey|SharedAccessSignature)\s*=\s*([^;\r\n]+)/gi;
const withConnectionKeys = (raw) =>
  raw ? [raw, ...Array.from(String(raw).matchAll(CONNECTION_KEY), ([, key]) => key.trim())] : [];

// Both child diagnostics and plug-in traces can quote a value as plain text, JSON, a URL or a form field.
export function companionRedactions(inputs, { lines = false } = {}) {
  const values = new Set();
  for (const raw of [...inputs].flatMap(withConnectionKeys)) {
    const value = String(raw).toWellFormed();
    if (lines) {
      for (const line of value.split(/[\r\n]/)) if (line) values.add(line);
    } else values.add(value);
    values.add(encodeURIComponent(value));
    values.add(new URLSearchParams({ v: value }).toString().slice(2));
    values.add(JSON.stringify(value).slice(1, -1));
  }
  return [...values].sort((a, b) => b.length - a.length);
}
