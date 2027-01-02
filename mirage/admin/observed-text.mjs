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

/** The observed settings of each deployment profile: "dev (active): loginPath /SignIn; test: headers (page ...)". */
export const observedProfilesText = ({ profile, profiles }) =>
  Object.entries(profiles)
    .map(
      ([id, values]) =>
        `${id}${id === profile ? ' (active)' : ''}: ${Object.keys(values).length ? observedText(values) : 'none'}`,
    )
    .join('; ');

// An explicit value that equals the default replaces nothing.
const selectedText = ([setting, { value, observed }]) =>
  observed === null || observed === value
    ? `${setting} ${value}`
    : `${setting} ${value}, replaced by observed ${observed}`;

/**
 * The platform facts of a portal, each with the observed defaults it selects: "dataModel standard (configured; selects
 * webFileLastModified content), bootstrapVersion 5 (export); inferred: searchPage keyword". A declared value alone has no
 * source.
 */
export function platformFactsText(facts) {
  const inferred = Object.values(facts).flatMap((fact) => Object.entries(fact?.infers ?? {}).map(selectedText));
  const named = Object.entries(facts)
    .map(([name, fact]) => {
      if (!fact?.source) return `${name} ${fact}`;
      const selects = Object.entries(fact.selects ?? {}).map(selectedText);
      const selected = selects.length ? `; selects ${selects.join('; ')}` : '';
      return `${name} ${fact.value ?? 'unknown'} (${fact.source}${selected})`;
    })
    .join(', ');
  return inferred.length ? `${named}; inferred: ${inferred.join('; ')}` : named;
}
