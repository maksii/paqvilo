// What the generic editor sends for a changed definition (mapping, rule, permission, endpoint, preset) or portal value.
const RENAMED = 'identifies this entry. To rename it, add a new one.';
const guid = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .toLowerCase();

function assertSameIdentity(name, id, original, draft) {
  if (Object.hasOwn(draft, 'id')) {
    const same = name === 'portal-access-rules' ? guid(draft.id) === guid(id) : draft.id === id;
    if (!same) throw new Error(`Keep the id unchanged: it ${RENAMED}`);
  }
  // A site setting, snippet or web role shows its name beside the value it stores.
  if (name.startsWith('portal-') && Object.hasOwn(draft, 'name') && draft.name !== original.name)
    throw new Error(
      name === 'portal-roles'
        ? 'Keep the outer name unchanged: it identifies this role. Change the name inside value to rename the role.'
        : `Keep the name unchanged: it ${RENAMED}`,
    );
}

/**
 * The PATCH body for the opened definition `original`. A PATCH keeps what it does not name, so the properties the user
 * deleted are listed in `$remove`. A changed name or id is refused: the entry is found by it.
 */
export function definitionPatch({ name, id, original }, draft) {
  assertSameIdentity(name, id, original, draft);
  if (name.startsWith('portal-')) return draft;
  const removed = Object.keys(original).filter((key) => key !== 'id' && !Object.hasOwn(draft, key));
  return removed.length ? { ...draft, $remove: removed } : draft;
}
