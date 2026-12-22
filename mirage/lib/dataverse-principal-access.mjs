// RetrievePrincipalAccess, for the Web API (dataverse-api.mjs) and the SOAP service (dataverse-soap.mjs): the rights a
// user, a team or the organization has on one row, as the Web API's flags text ("ReadAccess, WriteAccess", "None").
import { DataError } from './data-error.mjs';
import { unsupportedTable } from './dataverse-operation-signatures.mjs';
import { ownershipOf } from './dataverse-security.mjs';
import {
  accessNamesOf,
  entryMessageActive,
  maskOfNames,
  runEntryMessage,
  sharedMaskOf,
} from './plugin-platform-messages.mjs';

function missingRow(logical, rowId) {
  // The platform's own account and contact services name their table by its schema name (live open30 call.026).
  const own = { account: 'Account', contact: 'Contact' }[logical];
  return own
    ? new DataError(`Entity '${own}' With Id = ${rowId} Does Not Exist`, 404, 'NotFound', {
        innerCode: '0x80040217',
        httpStatus: 404,
        service: `Microsoft.Crm.Common.ObjectModel.${own}Service`,
      })
    : new DataError(`${logical} With Id = ${rowId} Does Not Exist`, 404, 'NotFound', { id: rowId });
}

function accessOf({ store, principals }, { subjectTable, subjectId, context, logical }, row) {
  if (subjectTable === 'organization') return principals.organizationAccess({ entity: logical });
  if (subjectTable === 'systemuser') {
    const subject = principals.byId(subjectId);
    if (!subject)
      throw new DataError(`systemuser With Id = ${subjectId} Does Not Exist`, 404, 'NotFound', { id: subjectId });
    return principals.principalAccess({ user: subject, entity: logical, row });
  }
  const team = store.get('team', subjectId, context.identity, { skipPluginRead: true });
  if (!team) throw new DataError(`team With Id = ${subjectId} Does Not Exist`, 404, 'NotFound', { id: subjectId });
  // A team's direct share gives it the shared rights on the row (recorded native webApiNamed: a team holding only a
  // share answers them), as on the SDK path. A user's share without the table privilege stays None (local model).
  return accessNamesOf(
    maskOfNames(principals.teamAccess({ team, entity: logical, row })) |
      sharedMaskOf(store, logical, row[store.resolveMapping(logical).idColumn], subjectId),
  );
}

/** request: { logical, rowId, subjectTable: 'systemuser' | 'team' | 'organization', subjectId, context }. */
export async function retrievePrincipalAccess(services, request) {
  const { store } = services;
  const { logical, rowId, subjectTable, subjectId, context } = request;
  // Access is answered for rows that have an owner (live open29 plain.091, open30 call.021 to call.025).
  if (
    ownershipOf(logical, store.state.tables?.[logical], store.resolveMapping(logical)) !== 'user' ||
    logical === 'systemuser'
  )
    throw unsupportedTable('RetrievePrincipalAccess', logical);
  // No Retrieve pipeline runs before RetrievePrincipalAccess (recorded native webApiNamed).
  const row = store.get(logical, rowId, context.identity, { skipPluginRead: true });
  if (!row) throw missingRow(logical, rowId);
  // RetrievePrincipalAccess runs its own pipeline (Target the row, Principal the subject; recorded native
  // webApiNamed), as the SDK path does (plugin-platform-messages.mjs).
  if (subjectTable === 'organization' || !entryMessageActive(store, 'RetrievePrincipalAccess', logical, context))
    return accessOf(services, request, row);
  let answer;
  await runEntryMessage(store, {
    message: 'RetrievePrincipalAccess',
    entity: logical,
    id: rowId,
    inputs: {
      Target: { $type: 'EntityReference', logicalName: logical, id: rowId, name: null },
      Principal: { $type: 'EntityReference', logicalName: subjectTable, id: subjectId, name: null },
    },
    context,
    main: () => {
      answer = accessOf(services, request, row);
      return { AccessRights: { $type: 'AccessRights', value: maskOfNames(answer) } };
    },
  });
  return answer;
}
