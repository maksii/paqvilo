// The tables that the portal runtime keeps rows in and adds to the data on first use, with the mapping it declares for each
// (Dataverse table reference). Declaring one is no schema change of a user (simulation-persistence.mjs platformMapping).
export const WEB_FORM_SESSION = 'adx_webformsession';
export const EXTERNAL_IDENTITY = 'adx_externalidentity';
export const INVITE_REDEMPTION = 'adx_inviteredemption';
/** The web role memberships of both data models: their mapping comes with the site's tables (site-tables.mjs). */
export const SITE_MEMBERSHIPS = Object.freeze(['adx_webrole_contact', 'powerpagecomponent_mspp_webrole_contact']);

const declared = (entitySet, idColumn, nameColumn, relationships = {}) => ({
  entitySet,
  entitySetSource: 'dataverse-reference',
  idColumn,
  idColumnSource: 'dataverse-reference',
  nameColumn,
  relationships,
  inferred: true,
});
const toContact = (from, to) => ({ entity: 'contact', from, to, many: false, type: 'many-to-one' });

/** The mapping of each table; `contactId` is the primary key column of contacts in the data. */
export const PLATFORM_TABLES = Object.freeze({
  // The form and step lookups (mspp_webformid, mspp_webformstepid) name the site's components, which are its read-only
  // source rows rather than store records, so they are lookup values without a declared relationship.
  [WEB_FORM_SESSION]: (contactId) => ({
    logicalName: WEB_FORM_SESSION,
    ...declared('adx_webformsessions', 'adx_webformsessionid', 'adx_name', {
      adx_contact: toContact('adx_contact', contactId),
    }),
  }),
  [EXTERNAL_IDENTITY]: (contactId) =>
    declared('adx_externalidentities', 'adx_externalidentityid', 'adx_username', {
      adx_contactid: {
        ...toContact('adx_contactid', contactId),
        schemaName: 'adx_contact_externalidentity',
        partner: 'adx_contact_externalidentity',
      },
    }),
  [INVITE_REDEMPTION]: () => declared('adx_inviteredemptions', 'activityid', 'subject'),
});
