// The corrections of roles that a run holds in its data: the web roles of a contact and the security roles of the local user
// of an application. They change the state of the run and never a file. The state remembers what they added and removed,
// so a start without them, or with another choice of corrections, takes it back.
import { correctionStage } from './corrections-targets.mjs';
import { notSelected, resultRow } from './corrections-apply.mjs';
import { isRecordId } from './corrections.mjs';
import { portalWebRoles } from './permissions.mjs';
import { readRecordValues } from './record-tables.mjs';
import { contactRoleAssignments, editContactRoles } from './site-tables.mjs';

const lower = (value) => String(value ?? '').toLowerCase();
const idText = (value) => lower(value).replace(/[{}]/g, '');
const byName = (left, right) => (left < right ? -1 : Number(left > right));
const changed = (message, detail) => ({ status: 'source-changed', message, detail });
const unneeded = (message, detail) => ({ status: 'not-needed', message, detail });
const missing = (message) => ({ status: 'target-missing', message });

const roleEntries = (plan, table) =>
  (plan?.entries ?? []).filter((entry) => correctionStage(entry) === 'roles' && entry.target.table === table);

/** Keeps what became of an entry on the plan of the profile, where the reports read it (corrections-report.mjs). */
function keepRow(plan, entry, result) {
  plan.roles = new Map([...(plan.roles ?? []), [entry.id, resultRow(entry, result)]]);
}

/** The members after an entry, and its status. `held` and the answer are ids; `nameOf` gives the name of a report. */
function changedMembers(entry, held, named, nameOf) {
  const wanted = named(entry.include ?? entry.exclude ?? entry.set.roles);
  if (wanted.message) return { result: changed(wanted.message) };
  let next = [...new Set([...held, ...wanted.ids])];
  if (entry.exclude) next = held.filter((id) => !wanted.ids.includes(id));
  if (entry.set) next = wanted.ids;
  const text = (ids) => ids.map(nameOf).toSorted(byName).join(', ');
  const detail = { present: text(held), wanted: text(next) };
  const same = (ids) => ids.length === held.length && ids.every((id) => held.includes(id));
  if (same(next)) return { result: unneeded('The roles are already as wanted.', detail) };
  if (entry.expect) {
    const expected = named(entry.expect.roles);
    if (expected.message || !same(expected.ids))
      return { result: changed('The user has neither the expected nor the wanted roles.', detail) };
  }
  return { result: { status: 'applied', detail }, next };
}

/** One role for each name or id, as a function of the names; `message` when one is not a single role. */
const roleNamer = (roles, what) => (names) => {
  const ids = [];
  for (const name of names) {
    const found = roles.filter((role) =>
      isRecordId(name) ? role.id === idText(name) : lower(role.name) === lower(name),
    );
    if (found.length !== 1)
      return { message: `${found.length || 'No'} ${what}${found.length ? 's have' : ' has'} the name or id ${name}.` };
    ids.push(found[0].id);
  }
  return { ids };
};

// ---- Contacts

const contactMatches = (target) => (row) =>
  isRecordId(target)
    ? idText(row.contactid) === idText(target)
    : [row.fullname, row.emailaddress1].some((value) => lower(value) === lower(target));

function rolesOfContact(portal, state, contactId, known) {
  return contactRoleAssignments(portal, state)
    .filter((row) => idText(row.contactId) === contactId && known.has(idText(row.roleId)))
    .map((row) => idText(row.roleId));
}

/** Gives the contact exactly these of the known roles; its other associations stay. */
function writeContact(portal, state, contactId, roleIds, known) {
  const before = [...new Set(rolesOfContact(portal, state, contactId, known))];
  editContactRoles(portal, state, { contactId, before, roleIds }, known);
}

const siteKey = (portal) => idText(portal.website?.id) || 'site';

/** Takes back what the corrections of an earlier start did to the contacts of this site. */
function restoreContacts(portal, state, known) {
  const saved = state.simulator?.correctedContactRoles?.[siteKey(portal)];
  if (!saved) return;
  for (const { contactId, added, removed } of saved.toReversed()) {
    const held = rolesOfContact(portal, state, contactId, known).filter((id) => !added.includes(id));
    writeContact(portal, state, contactId, [...new Set([...held, ...removed.filter((id) => known.has(id))])], known);
  }
  const others = Object.entries(state.simulator.correctedContactRoles).filter(([key]) => key !== siteKey(portal));
  if (others.length) state.simulator.correctedContactRoles = Object.fromEntries(others);
  else delete state.simulator.correctedContactRoles;
}

function applyContact(entry, { portal, state, roles, known }) {
  const name = entry.target.record;
  const contacts = [...readRecordValues(state.tables?.contact ?? [])].filter(contactMatches(name));
  if (contacts.length !== 1)
    return { result: missing(`The data has ${contacts.length || 'no'} contact${contacts.length ? 's' : ''} ${name}.`) };
  const [contact] = contacts;
  const contactId = idText(contact.contactid);
  const held = [...new Set(rolesOfContact(portal, state, contactId, known))];
  const nameOf = (id) => roles.find((role) => role.id === id)?.name ?? id;
  const { result, next } = changedMembers(entry, held, roleNamer(roles, 'web role'), nameOf);
  const record = { id: contactId, name: contact.fullname ?? null };
  if (!next) return { result: { ...result, record } };
  writeContact(portal, state, contactId, next, known);
  const added = next.filter((id) => !held.includes(id));
  const removed = held.filter((id) => !next.includes(id));
  return { result: { ...result, record }, saved: { contactId, added, removed } };
}

/** Applies the corrections of contacts to the private `state` of one site, after it took back those of an earlier start. */
export function correctContacts(plan, portal, state) {
  const entries = roleEntries(plan, 'contact');
  if (!entries.length && !state.simulator?.correctedContactRoles?.[siteKey(portal)]) return;
  const roles = portalWebRoles(portal);
  const known = new Set(roles.map((role) => role.id));
  state.simulator = { ...state.simulator };
  restoreContacts(portal, state, known);
  const kept = [];
  for (const entry of entries) {
    const message = notSelected(entry, plan);
    const { result, saved } = message
      ? { result: { status: 'not-selected', message } }
      : applyContact(entry, { portal, state, roles, known });
    keepRow(plan, entry, result);
    if (saved) kept.push(saved);
  }
  if (kept.length)
    state.simulator.correctedContactRoles = { ...state.simulator.correctedContactRoles, [siteKey(portal)]: kept };
}

// ---- Application users

/**
 * Applies the corrections of application users. `users` reads and changes the organization: `find(name)` answers the users
 * of that client id or name, `roles()` its security roles, `held(id)` the role ids of a user and `change(id, { added,
 * removed })` changes them; `saved` holds what the corrections of an earlier start did. Answers what this one did.
 */
export function correctApplicationUsers(plans, users, saved = []) {
  for (const { userId, added, removed } of saved.toReversed()) users.change(userId, { added: removed, removed: added });
  const kept = [];
  // Portals of one organization can list the same file; an entry applies once and has one status for all of them.
  const results = new Map();
  const applyOnce = (entry) => {
    const key = `${entry.file}#${entry.id}`;
    if (!results.has(key)) {
      const { result, done } = applyApplicationUser(entry, users);
      results.set(key, result);
      if (done) kept.push(done);
    }
    return results.get(key);
  };
  for (const plan of plans)
    for (const entry of roleEntries(plan, 'applicationUser')) {
      const message = notSelected(entry, plan);
      keepRow(plan, entry, message ? { status: 'not-selected', message } : applyOnce(entry));
    }
  return kept;
}

function applyApplicationUser(entry, users) {
  const name = entry.target.record;
  const found = users.find(name);
  if (found.length !== 1)
    return {
      result: missing(
        `The organization has ${found.length || 'no'} application user${found.length ? 's' : ''} ${name}.`,
      ),
    };
  const [user] = found;
  const roles = users.roles();
  const held = users.held(user.id);
  const nameOf = (id) => roles.find((role) => role.id === id)?.name ?? id;
  const { result, next } = changedMembers(entry, held, roleNamer(roles, 'security role'), nameOf);
  if (!next) return { result: { ...result, record: user } };
  const done = {
    userId: user.id,
    added: next.filter((id) => !held.includes(id)),
    removed: held.filter((id) => !next.includes(id)),
  };
  users.change(user.id, done);
  return { result: { ...result, record: user }, done };
}

export const hasApplicationUserCorrections = (plan) => roleEntries(plan, 'applicationUser').length > 0;

// ---- Without a runtime

const AT_START = 'It is checked when the runtime starts: the roles of a contact are data of the run.';

/**
 * What a report without a runtime can say of these entries: the roles that the settings give an application user are known,
 * those of a contact and of a user that only the state has are not. `dataverse` is the setting of the site.
 */
export function evaluateConfiguredRoles(active, dataverse) {
  const plan = active?.corrections;
  if (!plan) return active;
  for (const entry of roleEntries(plan, 'contact')) {
    const message = notSelected(entry, plan);
    keepRow(plan, entry, message ? { status: 'not-selected', message } : { status: 'pending', message: AT_START });
  }
  const users = [
    ...(dataverse?.applications ?? []).map((app) => ({
      id: idText(app.appId),
      name: app.displayName,
      roles: app.roles ?? [],
    })),
    ...(dataverse?.managedIdentities ?? []).map((app) => ({
      id: idText(app.clientId),
      name: app.displayName,
      roles: app.roles ?? ['Basic User'],
    })),
  ].map((user) => ({ ...user, roles: user.roles.map(lower) }));
  const find = (name) =>
    users.filter((user) => (isRecordId(name) ? user.id === idText(name) : lower(user.name) === lower(name)));
  for (const entry of roleEntries(plan, 'applicationUser')) {
    const message = notSelected(entry, plan);
    const [user, second] = find(entry.target.record);
    if (message) keepRow(plan, entry, { status: 'not-selected', message });
    else if (!user || second)
      keepRow(plan, entry, {
        status: 'pending',
        message:
          'It is checked when the runtime starts: the settings do not name one application user of this name or id.',
      });
    else {
      // Whether the organization has a role is known at the start; a name stands for itself here.
      const { result, next } = changedMembers(
        entry,
        user.roles,
        (names) => ({ ids: names.map(lower) }),
        (id) => id,
      );
      if (next) user.roles = next;
      keepRow(plan, entry, { ...result, record: { id: user.id, name: user.name ?? null } });
    }
  }
  return active;
}

/** The rows of these entries as the last run or report found them. */
export const roleRows = (plan) => [...(plan?.roles?.values() ?? [])];
