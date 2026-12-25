import { isDeepStrictEqual } from 'node:util';
import { importedPermissions } from './bootstrap.mjs';
import { buildPermissionModel } from './permissions.mjs';

const LISTED = 10;
const compare = (left, right) => Number(left > right) - Number(left < right);
const sorted = (values) => [...(values ?? [])].sort(compare);
const listed = (label, names) => {
  if (!names.length) return null;
  const more = names.length > LISTED ? ` and ${names.length - LISTED} more` : '';
  return `${label}: ${names.slice(0, LISTED).join(', ')}${more}`;
};
// What the export says about a permission. The rest of a compiled rule says whether this runtime can apply it.
const exportedFacts = (rule) => ({
  name: rule.name ?? null,
  entity: rule.entity ?? null,
  scope: rule.scope ?? null,
  operations: sorted(rule.operations),
  roleIds: sorted(rule.roleIds),
  relationshipName: rule.relationshipName ?? null,
  parentPermissionId: rule.parentPermissionId ?? null,
});

/**
 * With configured local rules, the first start copies the exported table permissions into the local state, and a later
 * edit of the export does not change the copies. One finding names the copies that differ from the export, or null.
 * `knownIds`: the permissions exported when the runtime started, so a permission added to an export without copies is
 * reported, and the rules of a preset that replaced the copies are not.
 */
export function permissionCopyFinding(portal, state, compiled, { relationships, knownIds }) {
  const copies = new Map(compiled.filter((rule) => rule.imported).map((rule) => [rule.id, rule]));
  const source = importedPermissions(portal);
  if (!copies.size && !source.length) return null;
  // The same compilation for both sides: it completes and filters the web roles.
  const local = (state.permissions ?? []).filter((rule) => !rule.imported);
  const current = new Map(
    buildPermissionModel(
      portal,
      { ...state, tables: {}, datasetPermissions: undefined, permissions: [...source, ...local] },
      { relationships, source: 'configured' },
    )
      .permissions.filter((rule) => rule.imported)
      .map((rule) => [rule.id, rule]),
  );
  const names = (rules) => rules.map((rule) => rule.name || rule.id);
  const changed = names(
    [...copies.values()].filter(
      (rule) => current.has(rule.id) && !isDeepStrictEqual(exportedFacts(rule), exportedFacts(current.get(rule.id))),
    ),
  );
  const removed = names([...copies.values()].filter((rule) => !current.has(rule.id)));
  // With no permission at all, every one of the export is missing: nothing opens what the export opens.
  const none = !compiled.length;
  const added = names(
    [...current.values()].filter((rule) => !copies.has(rule.id) && (none || copies.size || !knownIds.has(rule.id))),
  );
  const total = changed.length + removed.length + added.length;
  if (!total) return null;
  const differences = [listed('changed', changed), listed('only local', removed), listed('only in the export', added)];
  return {
    code: 'PERMISSION_COPIES_DIFFER',
    severity: 'warning',
    count: total,
    message: `${none ? 'No table permission is in force: the local list is empty. It differs' : 'The local table permissions differ'} from the portal export (${differences.filter(Boolean).join('; ')}). Mirage applies the local copies. To apply the export, select "Imported portal grants" or "Imported grants + local additions" as the grant source in /_sim/, or set permissionSource to exported or combined.${none ? ' To copy the export into the local state again, reset the state.' : ''}`,
  };
}
