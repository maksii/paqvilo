// Power Pages server diagnostics (preview). Check the exported syntax only, without connecting to Azure.
// https://learn.microsoft.com/en-us/power-pages/go-live/monitor-server-diagnostics-application-insights
// https://learn.microsoft.com/en-us/azure/azure-monitor/app/connection-strings
const categories = ['Requests', 'Dependencies', 'Traces', 'Exceptions', 'AuthEvents'];

export function insightsCategories(value) {
  if (typeof value !== 'string') return [];
  const selected = new Set(
    value
      .toLowerCase()
      .split(',')
      .map((part) => part.trim()),
  );
  if (selected.size === 1 && selected.has('all')) return [...categories];
  const enabled = categories.filter((name) => selected.has(name.toLowerCase()));
  return selected.size === enabled.length ? enabled : [];
}

export function validInsightsConnection(value) {
  if (typeof value !== 'string' || value.length > 4096) return false;
  const fields = new Map();
  for (const part of value.trim().replace(/;$/, '').split(';')) {
    const separator = part.indexOf('=');
    const name = part.slice(0, separator).trim().toLowerCase();
    const content = part.slice(separator + 1).trim();
    if (separator < 1 || !name || !content || fields.has(name)) return false;
    fields.set(name, content);
  }
  return /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(fields.get('instrumentationkey') ?? '');
}
