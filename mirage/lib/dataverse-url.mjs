// Leaf URL helpers shared by schema/storage modules and the HTTP runtime. Keep these independent of DataStore and presets.
export function contextUrl(origin, version, suffix) {
  return `${origin}/api/data/${version}/$metadata#${suffix}`;
}

// The key predicate of an OData path segment. A quoted literal ends at a quote that no other quote follows: otherwise a
// doubled quote reads both as an escape and as the end of one literal and the start of the next, and refusing a path with
// many of them takes exponential time.
export const ROUTE_KEY = "((?:'(?:[^']|'')*'(?!')|[^()'/])*)";
