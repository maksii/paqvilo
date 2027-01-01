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

/**
 * Configuration tables the portals Web API never serves, whatever the site
 * settings say (web-api-overview: "Unsupported configuration tables").
 */
export const WEBAPI_UNSUPPORTED_TABLES = new Set([
  'adx_contentaccesslevel',
  'adx_contentsnippet',
  'adx_entityform',
  'adx_entityformmetadata',
  'adx_entitylist',
  'adx_entitypermission',
  'adx_entitypermission_webrole',
  'adx_externalidentity',
  'adx_pagealert',
  'adx_pagenotification',
  'adx_pagetag',
  'adx_pagetag_webpage',
  'adx_pagetemplate',
  'adx_portallanguage',
  'adx_publishingstate',
  'adx_publishingstatetransitionrule',
  'adx_publishingstatetransitionrule_webrole',
  'adx_redirect',
  'adx_setting',
  'adx_shortcut',
  'adx_sitemarker',
  'adx_sitesetting',
  'adx_urlhistory',
  'adx_webfile',
  'adx_webfilelog',
  'adx_webform',
  'adx_webformmetadata',
  'adx_webformsession',
  'adx_webformstep',
  'adx_weblink',
  'adx_weblinkset',
  'adx_webnotificationentity',
  'adx_webnotificationurl',
  'adx_webpage',
  'adx_webpage_tag',
  'adx_webpageaccesscontrolrule',
  'adx_webpageaccesscontrolrule_webrole',
  'adx_webpagehistory',
  'adx_webpagelog',
  'adx_webrole_systemuser',
  'adx_website',
  'adx_website_list',
  'adx_website_sponsor',
  'adx_websiteaccess',
  'adx_websiteaccess_webrole',
  'adx_websitebinding',
  'adx_websitelanguage',
  'adx_webtemplate',
]);

/**
 * Power Pages tables that exist in every Dataverse environment, by entity set name
 * (Learn, "Enhanced data model": the system tables "present in all Dataverse
 * environments" and the virtual tables of the Power Pages Management app, "installed by
 * default on all instances of Microsoft Dataverse"). Entity set names are the logical
 * names with "s" (mspp_websiteaccesses), as the Dataverse table reference lists them.
 * A request for one that the local data doesn't hold answers like any table that isn't
 * enabled (e.g. /_api/mspp_webpages answers 404 9004010C, segment mspp_webpage).
 */
export const POWER_PAGES_TABLES = new Map(
  [
    'powerpagesite',
    'powerpagecomponent',
    'powerpagesitelanguage',
    'mspp_website',
    'mspp_websitelanguage',
    'mspp_columnpermission',
    'mspp_columnpermissionprofile',
    'mspp_contentsnippet',
    'mspp_entityform',
    'mspp_entityformmetadata',
    'mspp_entitylist',
    'mspp_entitypermission',
    'mspp_pagetemplate',
    'mspp_pollplacement',
    'mspp_publishingstate',
    'mspp_publishingstatetransitionrule',
    'mspp_redirect',
    'mspp_shortcut',
    'mspp_sitemarker',
    'mspp_sitesetting',
    'mspp_webfile',
    'mspp_webform',
    'mspp_webformmetadata',
    'mspp_webformstep',
    'mspp_weblink',
    'mspp_weblinkset',
    'mspp_webpage',
    'mspp_webpageaccesscontrolrule',
    'mspp_webrole',
    'mspp_websiteaccess',
    'mspp_webtemplate',
  ].map((logical) => [logical === 'mspp_websiteaccess' ? 'mspp_websiteaccesses' : `${logical}s`, logical]),
);
