/*
 * The record filters of the security roles Power Pages generates for web roles under enhanced authorization (the
 * FetchXML of each recordfilter row; record-filter.mjs evaluates them). Their shapes are those a hosted site generated
 * (session F1, 2026-11-26, summary-F1.md AUTH-02d; a disposable site with one web role per scope, read back from
 * roleprivileges, recordfilter and entityrecordfilter):
 *
 * - every scope's privilege has depth 16 (record filter); the permissions of one role on one privilege are the branches
 *   of one `<filter type="and"><filter type="or">...</filter></filter>`, and a Global permission makes the filter the
 *   unfiltered `<entity name="x" />`;
 * - Contact (lookup F to contact): `<link-entity name="contact" from="contactid" to="F" link-type="any">` holding the
 *   visitor's `powerpagesusermapping` (contact = contactid, systemuser eq-userid, link-type inner);
 * - Account (lookup F to account): `<link-entity name="account" from="accountid" to="F" link-type="any">` holding the
 *   mapping whose parentcustomerid is that account;
 * - Self: the mapping linked to the row itself (`from="contact" to="contactid" link-type="any"`);
 * - Parent: the parent table linked through the relationship and holding the parent permission's own branch (nothing for a
 *   Global parent). `link-type="any"` stands on the outermost link alone: every link inside it is `inner`, at any depth;
 * - a many-to-many relationship, to the parent table or to the contact or account of the scope: the intersect table
 *   (`visible="false" intersect="true"`) holding the related table (`inner`);
 * - on an activity table the branch stands in `<filter type="and">` with `activitytypecode eq <object type code>`;
 * - Custom Access: the permission's root filter;
 * - an activity table's filters are rooted at activitypointer (activity privileges are shared), so Global on one activity
 *   table reaches every activity type.
 *
 * Every generated role also reads the visitor's own contact and parent account (16), the user mappings (16, an empty
 * filter: every row) and, at Global (8), table metadata and SharePoint data.
 *
 * Nested links and many-to-many: recorded on four sites (hosted-f1 enhanced-snapshot-dev-*, and list-bg-enhanced filters-a
 * and filters-b, 2026-12-25: up to three parent levels, many-to-many below a Contact, an Account and a Global permission). A
 * hosted filter can hold the same branch several times; it is written once here.
 *
 * A scope whose generated link is not recorded (a contact or account that points at the row through its own lookup) gets a
 * branch that admits nothing, so a record filter never reaches more than its permission's scope.
 */
import { xmlEscapeAttribute } from './fetchxml-engine.mjs';
import { permissionGrantColumn } from './odata-permission-query.mjs';
import { customTablePermissionFilter } from './custom-table-permission.mjs';
import { ACTIVITY_ROOT, tableTypeCode } from './record-filter.mjs';

const attr = (value) => xmlEscapeAttribute(String(value ?? ''));
const MAPPING_CONDITION = '<filter><condition attribute="systemuser" operator="eq-userid" /></filter>';
// `type`: any on the outermost link of a branch, inner on every link inside it.
const linkEntity = (name, column, outerColumn, type, body = '', flags = '') => {
  const open = `<link-entity name="${attr(name)}" from="${attr(column)}" to="${attr(outerColumn)}" link-type="${type}"${flags}`;
  return body ? `${open}>${body}</link-entity>` : `${open} />`;
};
const mapping = (from, to, type) => linkEntity('powerpagesusermapping', from, to, type, MAPPING_CONDITION);
/** The table a relationship leads to, linked from the row; a many-to-many one goes through its intersect table. */
const relatedLink = ({ entity, from, to, intersect }, type, body) =>
  intersect
    ? linkEntity(
        intersect.entity,
        intersect.from,
        from,
        type,
        linkEntity(entity, to, intersect.to, 'inner', body),
        ' visible="false" intersect="true"',
      )
    : linkEntity(entity, to, from, type, body);
const NEVER = (idColumn) => `<filter type="and"><condition attribute="${attr(idColumn)}" operator="null" /></filter>`;

/** The branch selecting the visitor's own contact row (Self scope on contact; the implicit contact read). */
const OWN_CONTACT_BRANCH = mapping('contact', 'contactid', 'any');
/** The branch selecting the visitor's parent account (the implicit account read of every generated role). */
const PARENT_ACCOUNT_BRANCH = linkEntity(
  'contact',
  'parentcustomerid',
  'accountid',
  'any',
  mapping('contact', 'contactid', 'inner'),
);

/** Privileges every generated role holds besides its table permissions: [privilege, depth, branch or null (Global)]. */
export const IMPLICIT_ROLE_GRANTS = Object.freeze([
  ['prvReadContact', 'contact', OWN_CONTACT_BRANCH],
  ['prvReadAccount', 'account', PARENT_ACCOUNT_BRANCH],
  // An empty filter (hosted: `<filter type="or" />`) adds no condition.
  ['prvReadPowerPagesUserMapping', 'powerpagesusermapping', ''],
]);
export const IMPLICIT_GLOBAL_PRIVILEGES = Object.freeze([
  'prvReadAsyncOperation',
  'prvReadAttribute',
  'prvReadAttributeMap',
  'prvReadEntity',
  'prvReadEntityKey',
  'prvReadEntityMap',
  'prvReadPluginAssembly',
  'prvReadPluginType',
  'prvReadRelationship',
  'prvReadSdkMessage',
  'prvReadSdkMessageProcessingStep',
  'prvReadSdkMessageProcessingStepImage',
  'prvCreateSharePointData',
  'prvReadSharePointData',
  'prvWriteSharePointData',
  'prvReadSharePointDocument',
]);

function serializeFilter(node) {
  if (node.name === 'condition') {
    const attrs = Object.entries(node.attrs)
      .map(([name, value]) => ` ${name}="${attr(value)}"`)
      .join('');
    if (!node.children?.length) return `<condition${attrs} />`;
    const values = node.children.map((value) => '<value>' + attr(value.text) + '</value>').join('');
    return `<condition${attrs}>${values}</condition>`;
  }
  return `<filter type="${attr(node.attrs.type ?? 'and')}">${node.children.map(serializeFilter).join('')}</filter>`;
}

// The visitor's mapping inside the contact or account a Contact or Account scope links.
const OWNER_LINKS = {
  contact: { idColumn: 'contactid', visitor: mapping('contact', 'contactid', 'inner') },
  account: { idColumn: 'accountid', visitor: mapping('parentcustomerid', 'accountid', 'inner') },
};

/** The branch of a Contact or Account scope: through the row's lookup, or through a many-to-many relationship. */
function ownerBranch(rule, scope, idColumn, type) {
  const owner = OWNER_LINKS[scope];
  const relationship = rule.identityRelationship;
  if (!relationship)
    return linkEntity(scope, owner.idColumn, permissionGrantColumn(rule, idColumn), type, owner.visitor);
  return relationship.intersect ? relatedLink(relationship, type, owner.visitor) : NEVER(idColumn);
}

function customBranch(rule, logical, idColumn) {
  try {
    return serializeFilter(customTablePermissionFilter(rule.permissionFetchXml, logical));
  } catch {
    return NEVER(idColumn);
  }
}

function rowBranch(rule, logical, context, { seen, idColumn, type }) {
  const { scope } = rule;
  if (rule.observedOrphanParent) return NEVER(idColumn);
  if (Object.hasOwn(OWNER_LINKS, scope)) return ownerBranch(rule, scope, idColumn, type);
  if (scope === 'self') return mapping('contact', idColumn, type);
  if (scope === 'custom') return customBranch(rule, logical, idColumn);
  if (scope === 'parent') return parentBranch(rule, context, { seen, idColumn, type });
  return NEVER(idColumn);
}

/**
 * The record filter branch of one table permission on table `logical`, relative to that table:
 * { global: true } or { branch } (FetchXML filter/link-entity markup). `context`: { mappingOf(logical), byRule, activity(logical) }.
 * `nested`: the branch stands inside the link of a permission below this one.
 */
export function scopeBranch(rule, logical, context, { seen = new Set(), nested = false } = {}) {
  if ((rule.scope ?? 'global') === 'global') return { global: true };
  const idColumn = context.mappingOf(logical)?.idColumn ?? `${logical}id`;
  const branch = rowBranch(rule, logical, context, { seen, idColumn, type: nested ? 'inner' : 'any' });
  if (!context.activity(logical)) return { branch };
  // Activity filters are rooted at activitypointer: the branch names the activity type.
  return {
    branch: `<filter type="and"><condition attribute="activitytypecode" operator="eq" value="${tableTypeCode(context.store, logical)}" />${branch}</filter>`,
  };
}

function parentBranch(rule, context, { seen, idColumn, type }) {
  const relationship = rule.relationship;
  const parent = context.byRule.get(String(rule.parentPermissionId ?? rule.parentId ?? '').toLowerCase());
  if (!parent || seen.has(parent) || !relationship?.entity || !relationship.from || !relationship.to)
    return NEVER(idColumn);
  const above = scopeBranch(
    parent,
    relationship.entity,
    { ...context, activity: () => false },
    { seen: new Set([...seen, rule]), nested: true },
  );
  return relatedLink(relationship, type, above.global ? '' : above.branch);
}

/** The recordfilter FetchXML for a privilege's branches: unfiltered for a Global grant. */
export function recordFilterFetchXml(root, { global, branches }) {
  if (global) return `<fetch mapping="logical"><entity name="${attr(root)}" /></fetch>`;
  return `<fetch mapping="logical"><entity name="${attr(root)}"><filter type="and"><filter type="or">${[...branches].join('')}</filter></filter></entity></fetch>`;
}

/** The table a privilege's record filter is rooted at. */
export const recordFilterRoot = (logical, activity) => (activity ? ACTIVITY_ROOT : logical);
