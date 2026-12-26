import { DataError } from './data-error.mjs';
import { dataverseIdentity } from './dataverse-security.mjs';

export const STAFF_UNAVAILABLE_MESSAGE =
  'The selected staff user is unavailable or disabled. Select a staff user or the local administrator in /_sim/.';
export const STAFF_SELECTION_STALE_MESSAGE =
  'The staff selection in this browser was made by an earlier runtime or is not valid here. Select a staff user or the local administrator in /_sim/.';

/** Organization authorization remains with principals/FLS; admin only bypasses
 * the separate Power Pages visitor permission model in the shared row store. */
export function organizationPrincipalContext(store, user, { caller = user, appId, userAgent, acceptLanguage } = {}) {
  if (!user || user.isdisabled === true)
    throw new DataError(STAFF_UNAVAILABLE_MESSAGE, 401, 'StaffPrincipalUnavailable');
  const { hierarchy, userHierarchy, ...facts } = dataverseIdentity(store, user);
  const dataverse = Object.defineProperties(
    { appId, ...facts, callerId: caller.systemuserid, accessMode: user.accessmode, userAgent, acceptLanguage },
    {
      // The organization's hierarchy module (api.hierarchy.resolve: metadata and pack-declared hierarchies) answers first.
      hierarchy: {
        value: (table, attribute, id, mode, trees) =>
          store.hierarchyResolver?.(table, id, mode, trees) ?? hierarchy(table, attribute, id, mode, trees),
      },
      userHierarchy: { value: userHierarchy },
    },
  );
  return {
    user,
    caller,
    identity: {
      admin: true,
      id: user.systemuserid,
      systemUserId: user.systemuserid,
      businessUnitId: facts.businessUnitId,
      dataverse,
    },
  };
}
