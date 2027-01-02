// The table permissions a store applies, for code that only reads them: a request that checks one takes no copy of them for
// its rollback point (state-tracking.mjs).
import { untrackedMember } from './state-tracking.mjs';

/** The compiled permissions of a portal, else those of the state. Never change what this answers. */
export const permissionRules = (store) => store.portalPermissions ?? untrackedMember(store.state, 'permissions');
