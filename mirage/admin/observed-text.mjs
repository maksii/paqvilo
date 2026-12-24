// A site's observed block as one line, for `mirage list`, `lense doctor` and the Runtime state view.

/** A nested observation, such as headers: "page name=value; webFile name=value, name=value". */
function observedValue(value) {
  if (!value || typeof value !== 'object') return String(value);
  const entries = Object.entries(value);
  return entries.every(([, item]) => !item || typeof item !== 'object')
    ? entries.map(([key, item]) => `${key}=${item}`).join(', ')
    : entries.map(([key, item]) => `${key} ${observedValue(item)}`).join('; ');
}

/** "loginPath /SignIn, headers (page …)". */
export function observedText(observed) {
  return Object.entries(observed)
    .map(([key, value]) =>
      value && typeof value === 'object' ? `${key} (${observedValue(value)})` : `${key} ${value}`,
    )
    .join(', ');
}
