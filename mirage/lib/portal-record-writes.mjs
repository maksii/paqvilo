import { canonicalId as canonical } from './native-component-settings.mjs';
import { savedLinkRefusal } from './native-form-association.mjs';
import { DataError } from './data-error.mjs';

const scalar = (value) => value?.id ?? value?.value ?? value;

/**
 * A portal form's record writes on a local store, inside the caller's store transaction: through the organization's
 * internal entries (dataverse-records.mjs, store.recordPipeline) when the store has an organization, so a form submission
 * runs the organization rules (state defaults, record hooks, audit and version columns, alternate-key answers) like any
 * other write; the form has authorized the write with its own permission checks. Without an organization the store writes.
 * options are the store write options of the caller (e.g. portalRequest); values are not coerced.
 * Every portal write outside the Web API (forms, list and subgrid actions, notes, server logic's Dataverse connector) uses
 * this one path, so enhanced authorization's principal (portal-authorization.mjs) and column security apply to all of them.
 */
export function portalRecordWrites(store, options = {}) {
  const records = store.recordPipeline;
  const internal = (identity) => [
    {
      identity,
      portal: true,
      caller: null,
      method: 'POST',
      headers: {},
      ...store.portalAuthorization?.principal(identity),
    },
    { authorized: true, writeOptions: { coerce: false, dataverseWebApi: false, ...options } },
  ];
  return {
    // emptyText: the columns without a value that the PreValidation Target shows as an empty text (form-service.mjs).
    create: (entity, values, identity, { emptyText = [] } = {}) => {
      if (!records) return store.createRecordAsync(entity, values, identity, { ...options, emptyText });
      const [c, { writeOptions, ...opts }] = internal(identity);
      // Enhanced authorization creates the row as the mapped user, whose roles must admit its owner.
      return records.createInternal(
        c,
        entity,
        { ...values },
        {
          ...opts,
          writeOptions: { ...writeOptions, emptyText },
          authorizeOwner: Boolean(c.user) && store.enforcesPermissions(),
        },
      );
    },
    // emptyText: the emptied columns that the Target shows as an empty text at every stage; the row stores null.
    update: (entity, id, values, identity, { emptyText = [] } = {}) => {
      if (!records) return store.updateRecordAsync(entity, id, values, identity, { ...options, emptyText });
      const [c, { writeOptions, ...opts }] = internal(identity);
      return records.updateInternal(
        c,
        entity,
        id,
        { ...values },
        { ...opts, writeOptions: { ...writeOptions, emptyText } },
      );
    },
    remove: (entity, id, identity) => {
      if (!records) return store.removeRecordAsync(entity, id, identity, options);
      const [c, opts] = internal(identity);
      return records.removeInternal(c, entity, id, opts);
    },
    // The Associate that a form whose address names a parent sends for the row it has just created below `id`. The create
    // has stored the lookup and carried the visitor's checks, which are asked again; the write only runs the steps of the
    // message. Enhanced authorization was not recorded and sends none. A synchronous step that refuses the Update inside
    // it undoes the Associate alone and is answered as { step, message }: the row stays (recorded 2026-12-24, two runs).
    link: async (entity, id, navigation, targetId, identity) => {
      if (!records || store.enhancedAuthorization()) return null;
      const [c, { writeOptions }] = internal(identity);
      const associate = () =>
        records.associateInternal(c, entity, id, navigation, [targetId], {
          authorized: true,
          writeOptions: { ...writeOptions, savedLink: true },
        });
      try {
        await store.sdkMutationAsync(associate, { joined: true });
        return null;
      } catch (error) {
        const refusal = savedLinkRefusal(error);
        if (!refusal) throw error;
        return { ...refusal, name: store.pluginPipeline?.steps?.().find((step) => step.id === refusal.step)?.name };
      }
    },
    // The Associate of a many-to-many parent: the visitor's rights first, then the message and its steps (recorded
    // 2026-12-24, two runs, for a subgrid's create dialog). Enhanced authorization was not recorded and runs no step.
    associate: async (entity, id, navigation, targetId, identity, { createdRow = false } = {}) => {
      if (!records || store.enhancedAuthorization())
        return store.changeAssociationRecord(entity, id, navigation, targetId, identity, true);
      const [c, options] = internal(identity);
      const writeOptions = { ...options.writeOptions, createdRow };
      store.authorizedAssociation(entity, id, navigation, targetId, identity, writeOptions);
      return records.associateInternal(c, entity, id, navigation, [targetId], { authorized: true, writeOptions });
    },
    // The column of a basic form's save that column security refuses the site's application user, or null.
    refusedColumn: (entity, columns, operation, id, identity) =>
      store.portalAuthorization?.refusedColumn(identity, entity, columns, operation, id) ?? null,
    // The row whose file column holds this file, when the signed-in visitor has every right on it by table permissions; else
    // null. Not recorded, and so closed: fewer rights, no permission check, and enhanced authorization.
    rowOfFile: (entity, column, fileId, identity) => {
      const signedIn = Boolean(identity?.contactId ?? identity?.id) && !identity.admin && !internal(identity)[0].user;
      if (!fileId || !signedIn || store.state.settings.permissionMode === 'permissive') return null;
      const mapping = store.resolveMapping(entity);
      const row = store.tableRows(mapping.logicalName).find((item) => canonical(scalar(item[column])) === fileId);
      const rights = ['read', 'create', 'update', 'delete', 'append', 'appendTo'];
      return row && rights.every((right) => store.allowed(mapping.logicalName, right, row, identity))
        ? canonical(row[mapping.idColumn])
        : null;
    },
    // The content of a file or image column. It is stored before the row's own update (recorded 2026-12-24, two runs), so
    // the table permission is checked here too. The recording could not show the file's own messages: they are those of the
    // portal's file request. Enhanced authorization's user is held to its column security.
    file: (entity, id, column, { operation, name, type, content }, identity) => {
      const write = records?.organizationApi?.records?.fileContentSyncInternal;
      if (!write)
        throw new DataError('File columns need an organization file store.', 501, 'FormFileColumnUnsupported');
      const [c] = internal(identity);
      if (store.assertAllowed) {
        const mapping = store.resolveMapping(entity);
        store.assertAllowed(mapping.logicalName, 'update', store.findByKey(mapping, id), identity);
      }
      return write(
        { ...c, authorized: !c.user, sendsFileUpdates: true },
        {
          operation,
          entity,
          id,
          column,
          ...(operation === 'upload'
            ? { fileName: name, contentType: type, bytes: Buffer.from(content, 'base64') }
            : {}),
        },
      );
    },
  };
}
