// Copilot Studio (Pva*) bots and Teams chat linking: the 20 messages of the native base-environment $metadata
// that are not on the flows module. Registered through registerAddon or registerInternalMessage (dataverse-addon-common.mjs).
// The internal-only messages (documented "For internal use only.") answer the not-simulated default unless a store-backed
// behaviour is given; the others answer featureNotEnabled(). A trusted pack's dataverseMessages handler replaces any of them.
// Guesses, not confirmed natively: the sharing role mapping (1 is Read, Write and Share, else Read), the ShareOrUnshare value,
// the bot list format, the snapshot id, and the shared workspace response.
// Bot publishing and the chat service require trusted pack handlers.
import { createHash } from 'node:crypto';
import { DataError } from './data-error.mjs';
import {
  argsOf,
  callerColumns,
  featureNotEnabled,
  idOf,
  registerAddon,
  registerInternalMessage,
} from './dataverse-addon-common.mjs';
import { contextUrl } from './dataverse-odata.mjs';
import { ACCESS_RIGHTS, grantAccess, revokeAccess } from './dataverse-security.mjs';
import { featureControlSettings } from './dataverse-addon-featurecontrol.mjs';
import { idsOf } from './runtime-clock.mjs';

// Lookup columns hold { id, logical_name } references; ids compare without case.
const key = (value) => String((value !== null && typeof value === 'object' ? value.id : value) ?? '').toLowerCase();
const sameId = (a, b) => key(a) === key(b);
const invalid = (message) => new DataError(message, 400, 'InvalidRequest', { innerCode: '0x80040203' }); // native message not known
const notFound = (logical, id) =>
  new DataError(`${logical} With Id = ${id} Does Not Exist`, 404, 'NotFound', { innerCode: '0x80040217' });
const SHARING_OWNER = ACCESS_RIGHTS.Read | ACCESS_RIGHTS.Write | ACCESS_RIGHTS.Share; // SharingRoleType 1

// The caller's component as the table stores it: its declared columns, without the stamped ones. A property the table does not
// declare is a 400.
function componentColumns(store, entry) {
  return callerColumns(store, 'botcomponent', entry, {
    operation: 'PvaCreateBotComponents',
    reason: 'the bot is the bound row and the component is parented to it',
  });
}

// bound(...) and unbound(...) build a registerAddon spec.
const unbound = (name, kind, params, out = {}) => ({ name, kind, binding: 'unbound', signature: { params, ...out } });
const bound = (name, kind, entity, params, out = {}) => ({
  name,
  kind,
  binding: 'entity',
  entity,
  signature: { params, ...out },
});
const CRM = 'mscrm.crmbaseentity';
const USERS = `Collection(${CRM})`;

// Internal-only messages, with a store-backed behaviour where one is modelled.
const INTERNAL = [
  unbound('GetEntityLinkChatConfig', 'action', [['RegardingEntityName', 'Edm.String']], { returns: CRM }),
  unbound('GetLinkedChats', 'action', [['RegardingEntity', CRM]], {
    response: [
      ['LinkedChatList', USERS],
      ['LinkedChatDetails', 'Edm.String'],
    ],
  }),
  unbound('JoinLinkedChat', 'action', [
    ['UserId', 'Edm.Guid'],
    ['TeamsChatId', 'Edm.String'],
    ['RegardingEntity', CRM],
  ]),
  bound('PvaAuthorize', 'action', 'bot', [
    ['Users', USERS],
    ['SharingRoleType', 'Edm.Int32'],
    ['ShareOrUnshare', 'Edm.Boolean'],
  ]),
  bound('PvaCreateBotComponents', 'action', 'bot', [['BotComponents', USERS]]),
  bound('PvaCreateContentSnapshot', 'action', 'bot', [], { response: [['SnapshotId', 'Edm.String']] }),
  bound('PvaDeleteBot', 'action', 'bot', []),
  bound('PvaGetDirectLineEndpoint', 'action', 'bot', [], { response: [['Endpoint', 'Edm.String']] }),
  unbound('PvaGetFeatureControlSet', 'action', [], { response: [['FeatureControlSet', 'Edm.String']] }),
  unbound('PvaGetMaxDatabaseVersion', 'action', [], { response: [['VersionInfo', 'Edm.String']] }),
  unbound('PvaGetUserBots', 'action', [['RoleType', 'Edm.Int32']], { response: [['Bots', 'Edm.String']] }),
  bound('PvaProvision', 'action', 'bot', []),
  bound('PvaPublish', 'action', 'bot', [], { response: [['PublishedBotContentId', 'Edm.String']] }),
  bound('PvaPublishStatus', 'action', 'bot', [['PublishBotJob', 'Edm.String']], { returns: CRM }),
  bound('PvaShareConnection', 'action', 'connectionreference', []),
  unbound(
    'PvaStartConversation',
    'action',
    [
      ['Version', 'Edm.String'],
      ['Request', CRM],
    ],
    { returns: CRM },
  ),
];

// Public messages: a store-backed behaviour where one is modelled, else featureNotEnabled().
const ACTIVE = [
  bound('PvaComponentCollectionAuthorize', 'action', 'botcomponentcollection', [
    ['Users', USERS],
    ['SharingRoleType', 'Edm.Int32'],
    ['ShareOrUnshare', 'Edm.Boolean'],
  ]),
  bound('PvaDeleteBotComponentCollection', 'action', 'botcomponentcollection', []),
  unbound(
    'GetOrCreateSharedWorkspace',
    'action',
    [
      ['customclaims', CRM],
      ['target', 'mscrm.sharedworkspace'],
    ],
    { returns: 'mscrm.sharedworkspace' },
  ),
  unbound(
    'SyncCopresenceState',
    'action',
    [
      ['ResourceId', 'Edm.String'],
      ['ResourceType', 'Edm.String'],
      ['UserConnectionDetails', 'Edm.String'],
    ],
    { response: [['CopresenceInfo', 'Edm.String']] },
  ),
];

function operations(api) {
  const { store } = api;
  const tableOf = (logical) => (store.state.tables[logical] ??= []);
  const rowOf = (logical, id) => tableOf(logical).find((row) => sameId(row[`${logical}id`], id)) ?? null;
  const write = (fn) => api.change(() => store.transact(fn, { isolated: true }));
  const boundRow = (c, logical) => {
    const row = rowOf(logical, c.target?.id);
    if (!row) throw notFound(logical, c.target?.id);
    return row;
  };
  // Removes by primary key: a row read before the transaction is a copy of the state row, not the state row itself.
  const removeRow = (logical, row) => {
    const list = tableOf(logical);
    const index = list.findIndex((item) => sameId(item[`${logical}id`], row[`${logical}id`]));
    if (index >= 0) list.splice(index, 1);
  };

  // The bot's components: the rows whose parent is the bot.
  const componentsOf = (botId) => tableOf('botcomponent').filter((row) => sameId(row.parentbotid, botId));
  // The components a collection holds.
  const membersOf = (collection) =>
    tableOf('botcomponent').filter((row) =>
      sameId(row.parentbotcomponentcollectionid, collection.botcomponentcollectionid),
    );
  // The privilege and row check of the CRUD path for one operation, made before any read or write.
  const requireAccess = (c, logical, operation, row = undefined) =>
    api.principals.authorize({ user: c.user, entity: logical, operation, row, mapping: store.resolveMapping(logical) });
  const canRead = (c, logical, row) => {
    try {
      requireAccess(c, logical, 'read', row);
      return true;
    } catch {
      return false;
    }
  };

  // Share (ShareOrUnshare true) or unshare the target with each systemuser in Users. Every user is checked before any write.
  async function authorize(c, logical) {
    const target = boundRow(c, logical);
    api.principals.authorize({
      user: c.user,
      entity: logical,
      operation: 'share',
      row: target,
      mapping: api.store.resolveMapping(logical),
    });
    const args = argsOf(c);
    const principals = (args.Users ?? []).map((user) => {
      const id = idOf(user);
      if (!id || !tableOf('systemuser').some((row) => sameId(row.systemuserid, id)))
        throw invalid('The user to share with does not exist.');
      return { id, logical_name: 'systemuser' };
    });
    const mask = Number(args.SharingRoleType) === 1 ? SHARING_OWNER : ACCESS_RIGHTS.Read;
    const grant = args.ShareOrUnshare !== false;
    await write(() => {
      for (const principal of principals) {
        const share = { target: { logical, id: target[`${logical}id`] }, principal };
        if (grant) grantAccess(store, { ...share, mask });
        else revokeAccess(store, share);
      }
    });
    return undefined;
  }

  const handlers = {
    PvaAuthorize: (c) => authorize(c, 'bot'),
    PvaComponentCollectionAuthorize: (c) => authorize(c, 'botcomponentcollection'),

    PvaCreateBotComponents: async (c) => {
      const bot = boundRow(c, 'bot');
      const entries = argsOf(c).BotComponents ?? [];
      if (!Array.isArray(entries)) throw invalid('BotComponents must be a collection.');
      requireAccess(c, 'botcomponent', 'create');
      requireAccess(c, 'bot', 'append', bot);
      const columns = entries.map((entry) => componentColumns(store, entry));
      await write(async () => {
        for (const row of columns)
          await api.records.createInternal(c, 'botcomponent', { ...row, parentbotid: bot.botid }, { authorized: true });
      });
      return undefined;
    },

    PvaCreateContentSnapshot: async (c) => {
      const bot = boundRow(c, 'bot');
      // The snapshot id is the sha1 of the bot's component rows.
      const SnapshotId = createHash('sha1') // NOSONAR: non-security hash used for identity or checksums
        .update(JSON.stringify(componentsOf(bot.botid)))
        .digest('hex');
      return { SnapshotId };
    },

    PvaDeleteBot: async (c) => {
      const bot = boundRow(c, 'bot');
      const components = componentsOf(bot.botid);
      requireAccess(c, 'bot', 'delete', bot);
      for (const component of components) requireAccess(c, 'botcomponent', 'delete', component);
      await write(() => {
        for (const component of components) removeRow('botcomponent', component);
        removeRow('bot', bot);
      });
      return undefined;
    },

    PvaDeleteBotComponentCollection: async (c) => {
      const collection = boundRow(c, 'botcomponentcollection');
      const members = membersOf(collection);
      requireAccess(c, 'botcomponentcollection', 'delete', collection);
      for (const component of members) requireAccess(c, 'botcomponent', 'delete', component);
      await write(() => {
        for (const component of members) removeRow('botcomponent', component);
        removeRow('botcomponentcollection', collection);
      });
      return undefined;
    },

    // The bots the caller can read, in table order, as a JSON list of { id, name, isPublished, publishedDate }. A bot counts as
    // published once it has a publisher (publishedby); publishedon alone does not (bots with publishedon and no publisher
    // answer isPublished false natively). RoleType is ignored.
    PvaGetUserBots: async (c) => {
      const bots = tableOf('bot')
        .filter((row) => canRead(c, 'bot', row))
        .map((row) => {
          const published = Boolean(key(row.publishedby));
          return {
            id: row.botid,
            name: row.name,
            isPublished: published,
            publishedDate: published ? row.publishedon : null,
          };
        });
      return { Bots: JSON.stringify(bots) };
    },
    // The Copilot Studio feature flags of the organization: the PowerVA.Features settings named EnableFeature_* and
    // JobsMessageDispatcher_*, in their settings' order.
    PvaGetFeatureControlSet: async () => {
      const set = featureControlSettings(store, {
        organizationId: api.settings?.organizationId,
        clusterCategory: api.settings?.clusterCategory ?? 'prod',
      })
        .filter((s) => s.namespace === 'PowerVA.Features' && /^(EnableFeature|JobsMessageDispatcher)_/.test(s.name))
        .map((s) => ({ FeatureName: s.name, IsEnabled: s.value === true }));
      return { FeatureControlSet: JSON.stringify(set) };
    },
    // The organization's latest row version (state.rowVersion, the counter of dataverse-changes.mjs).
    PvaGetMaxDatabaseVersion: async () => ({ VersionInfo: String(store.state.rowVersion ?? 0) }),
    // No Teams chat is linked to any table or row without the Teams service; a missing row fails in the plug-in.
    GetEntityLinkChatConfig: async () => undefined,
    GetLinkedChats: async (c) => {
      const reference = argsOf(c).RegardingEntity;
      const logical = String(reference?.['@odata.type'] ?? '').replace(/^#?Microsoft\.Dynamics\.CRM\./, '');
      const mapping = logical ? store.resolveMapping(logical) : null;
      const id = mapping ? reference[mapping.idColumn] : null;
      if (!mapping || !tableOf(mapping.logicalName).some((row) => sameId(row[mapping.idColumn], id)))
        throw new DataError('GetLinkedChatsPlugin.ExecuteCrmPlugin', 400, 'InvalidRequest', {
          innerCode: '0x80040265',
        });
      return { LinkedChatDetails: null, LinkedChatList: [] };
    },

    // Find the workspace by its name, or create it. The matching rule and the new row's columns are guesses.
    // The caller needs create when the row is made, and read on the row it returns.
    GetOrCreateSharedWorkspace: async (c) => {
      const name = argsOf(c).target?.name;
      let row = tableOf('sharedworkspace').find((item) => key(item.name) === key(name));
      if (!row) {
        requireAccess(c, 'sharedworkspace', 'create');
        row = { sharedworkspaceid: idsOf(api).uuid(), name, statecode: 0, statuscode: 1 };
        await write(() => tableOf('sharedworkspace').push(row));
      }
      requireAccess(c, 'sharedworkspace', 'read', row);
      return { '@odata.context': contextUrl(c.origin, c.version, 'sharedworkspaces/$entity'), ...row };
    },
  };

  return { handlers };
}

function install(api) {
  const { handlers } = operations(api);
  for (const spec of ACTIVE) registerAddon(api, { ...spec, handle: handlers[spec.name], fallback: featureNotEnabled });
  for (const spec of INTERNAL) {
    if (handlers[spec.name]) registerInternalMessage(api, { ...spec, handle: handlers[spec.name] });
    else registerInternalMessage(api, spec);
  }
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-addon-pva',
    version: 1,
    kind: 'dataverse-extension',
    level: 'contract',
    reason:
      'Store-backed bot and workspace rows with guessed sharing, list and snapshot shapes; publishing and the chat service need pack handlers.',
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-addon-pva', install, describe };
