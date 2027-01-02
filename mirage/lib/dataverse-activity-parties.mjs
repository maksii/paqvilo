// The parties of an activity as the platform keeps them beside the ones a caller writes: an email's resolved addresses and
// its sender and recipient columns, and a Web API PATCH that replaces the parties through the activity's collection of them.
// Live cov9-writes/1797673579065 writes.r9-email-draft-with-activity-parties (create, .parties, .patch-parties,
// .parties-after, .patch-parties.read).

import { DataError } from './data-error.mjs';
import { partyListMasks, standardPartyLists, standardTableDef } from './dataverse-standard.mjs';

const PARTY_TABLE = 'activityparty';
const OWNER = 9;
const REGARDING = 8;
// The parties an email's sender and recipient columns are read from: From (1) and To (2).
const FROM = 1;
const TO = 2;
// The activities whose resolved parties carry their address, in each of the participation types of their party-list
// columns: an email's From (live cov9-writes/1797673579065 writes.r9-email-draft-with-activity-parties.parties) and an
// appointment's Organizer and Required attendee (live cov13-writes/1797727726543
// writes.r13-appointment-create-derived-columns.expand: the calling user's parties carry its internalemailaddress). A phone
// call's and a letter's do not (writes.r13-phonecall-create-parties-and-defaults.expand and .letter.expand: the calling
// user's From party has no address).
const ADDRESSED_TABLES = new Set(['email', 'appointment', 'recurringappointmentmaster']);
// The column a party table's address is read from (live .parties: the calling user's From party carries its
// internalemailaddress; live cov10-writes/1797692952815 writes.r10-email-party-resolved-record.parties: an account's and
// a contact's To and Cc parties carry their emailaddress1).
// A queue's email address column is not recorded for a party.
const PARTY_ADDRESS = {
  systemuser: 'internalemailaddress',
  account: 'emailaddress1',
  contact: 'emailaddress1',
  queue: 'emailaddress',
};
// The tables whose rows carry sender and torecipients columns (an email's).
const ADDRESS_COLUMNS = { email: { sender: FROM, torecipients: TO } };

const lower = (value) => String(value ?? '').toLowerCase();
const idOf = (value) => lower(value?.id ?? value);
// Activity tables may share an ID. A row of a data pack can name no lookup type: then the ID alone counts.
export function belongsToActivity(party, id, logical) {
  const ref = party.activityid;
  const key = ref?.id ?? ref;
  if (idOf(key?.value ?? key) !== lower(id)) return false;
  const table =
    ref?.logical_name ?? ref?.logicalName ?? party['_activityid_value@Microsoft.Dynamics.CRM.lookuplogicalname'];
  return !logical || !table || lower(table) === lower(logical);
}
const partiesOf = (store, id, logical) =>
  (store.state.tables?.[PARTY_TABLE] ?? []).filter((party) => belongsToActivity(party, id, logical));

// The address of a resolved party: its own addressused, else the party row's address column.
function addressOf(store, party) {
  if (party.addressused != null) return party.addressused;
  const logical = party.partyid?.logical_name;
  const column = PARTY_ADDRESS[logical];
  if (!column) return null;
  const row = store.findByKey(store.resolveMapping(logical), idOf(party.partyid), { readOnly: true });
  return row?.[column] ?? null;
}

/**
 * An email's parties after a write: each resolved addressee party carries its address, and the email's sender and
 * torecipients columns name its From and To addresses (each To address followed by ';', as recorded): those a create
 * leaves empty, all of them with `replace`. Other tables are left as they are.
 */
export function stampActivityAddresses(store, logical, row, idColumn, { replace = false } = {}) {
  if (!row || !ADDRESSED_TABLES.has(logical)) return;
  const parties = partiesOf(store, row[idColumn], logical);
  const addressed = partyListMasks(standardPartyLists(logical)) ?? new Set();
  for (const party of parties)
    if (party.addressused == null && party.partyid && addressed.has(Number(party.participationtypemask)))
      party.addressused = addressOf(store, party);
  stampAddressColumns(row, parties, ADDRESS_COLUMNS[logical] ?? {}, replace);
}

// An email's sender and torecipients columns, from its From and To parties' addresses.
function stampAddressColumns(row, parties, columns, replace) {
  for (const [column, mask] of Object.entries(columns)) {
    const addresses = parties
      .filter((party) => Number(party.participationtypemask) === mask)
      .map((party) => party.addressused)
      .filter((address) => address != null);
    let value = null;
    if (column === 'sender') value = addresses[0] ?? null;
    else if (addresses.length) value = addresses.map((address) => `${address};`).join('');
    // A create keeps the columns its caller or a platform message wrote; a replacement of the parties restates them.
    if (replace || (row[column] == null && value != null)) row[column] = value;
  }
}

/** Whether a party is one the platform keeps for the activity (owner, regarding), which a party PATCH leaves in place. */
const platformParty = (party) => [OWNER, REGARDING].includes(Number(party.participationtypemask));

/** The caller's parties of an activity, the ones a PATCH of its collection of parties replaces. */
export const callerParties = (store, id, logical) =>
  partiesOf(store, id, logical).filter((party) => !platformParty(party));

/** Whether a navigation of an activity is its collection of parties (<activity>_activity_parties). */
export const isPartyCollection = (rel) => rel?.many === true && !rel.intersect && rel.entity === PARTY_TABLE;

/**
 * Whether a navigation leads from an activity to its own parties. They are part of the activity: activityparty has the
 * ownership None, so no role holds a privilege on it, and activities take their security from activitypointer (Microsoft Learn
 * "Activity Party (ActivityParty) table/entity reference", OwnershipType, and "Activity tables"). A navigation from another row
 * to the parties that name it (contact_activity_parties) is none.
 */
export const isOwnParties = (rel) => isPartyCollection(rel) && rel.to === 'activityid';

/**
 * Whether the parties of an activity ask for rights of their own beside those on the activity: Append and Append To when a
 * user changes them, and a table permission on activityparty when a portal visitor creates them. Recorded for an email only
 * (2027-01-01, two runs); the other activities ask for Write, and the portal does not store their parties.
 */
export const asksPartyRights = (logical) => logical === 'email';

/** The name of an activity's own collection of parties. */
export const partyCollection = (logical) => `${logical}_activity_parties`;

// The name of a party's row as the bind of its table, which a Web API body holds; `key` is the row's id or key text.
const partyBind = (store, logical, key) => ({
  [`partyid_${logical}@odata.bind`]: `/${store.resolveMapping(logical).entitySet}(${key})`,
});

// A party whose row is a stored or SDK reference ({ id, logical_name }), as a Web API body names it.
function boundParty(store, row) {
  const { partyid, ...party } = Object(row);
  if (partyid == null) return row;
  if (!partyid.logical_name || !partyid.id) return { ...party, partyid };
  return { ...party, ...partyBind(store, partyid.logical_name, partyid.id) };
}

/**
 * The columns of an activity with its party lists (from, to, cc and bcc of an email, as an SDK request names them) as the
 * collection of parties a Web API body holds. A list replaces the parties of its own type; a stored activity (`id`) keeps
 * its others.
 */
export function listedParties(store, logical, columns, id = null) {
  const lists = standardPartyLists(logical).filter((name) => Array.isArray(columns[name]));
  const collection = partyCollection(logical);
  const given = Array.isArray(columns[collection]) ? columns[collection] : null;
  if (!lists.length && !given) return columns;
  const replaced = partyListMasks(lists);
  const kept = (id && !given ? callerParties(store, id, logical) : [])
    .filter((party) => !replaced.has(Number(party.participationtypemask)))
    .map(({ partyid, participationtypemask, addressused }) =>
      boundParty(store, { partyid, participationtypemask, ...(addressused == null ? {} : { addressused }) }),
    );
  const named = lists.flatMap((name) => {
    const [participationtypemask] = partyListMasks([name]);
    // A party read from another activity becomes a row of this one.
    return columns[name].map(({ activitypartyid, activityid, ...party }) => ({
      ...boundParty(store, party),
      participationtypemask,
    }));
  });
  const others = Object.fromEntries(Object.entries(columns).filter(([name]) => !lists.includes(name)));
  return { ...others, [collection]: [...(given ?? []).map((party) => boundParty(store, party)), ...named, ...kept] };
}

/**
 * The body of a row as the Web API takes it, from the one a flow's Dataverse connector holds. The connector's "Activity
 * Parties" field is the collection of activitypointer (activitypointer_activity_parties), which an activity table holds under
 * its own name, and one property binds the row of a party, partyid@odata.bind, whatever its table.
 */
export function connectorPartyBody(store, logical, body) {
  const own = partyCollection(logical);
  const names = [...new Set([partyCollection('activitypointer'), own])].filter((name) => Array.isArray(body[name]));
  if (!names.length || !standardTableDef(logical)?.isActivity) return body;
  const parties = names.flatMap((name) => body[name]).map((party) => connectorParty(store, party));
  return { ...Object.fromEntries(Object.entries(body).filter(([name]) => !names.includes(name))), [own]: parties };
}
function connectorParty(store, party) {
  const bind = 'partyid@odata.bind';
  if (!party || typeof party !== 'object' || !Object.hasOwn(party, bind)) return party;
  const { [bind]: link, ...rest } = party;
  // An item whose row the flow leaves empty names none.
  if (link == null || link === '') return rest;
  const [, set, key] = /^\/?([a-z_]\w*)\((.+)\)$/i.exec(link) ?? [];
  const table = set && Object.values(store.state.mappings ?? {}).some((mapping) => mapping.entitySet === set);
  return table ? { ...rest, ...partyBind(store, store.resolveMapping(set).logicalName, key) } : party;
}

// A party of a type the option set holds (any type when Mirage has no option set for it) and, for an activity whose
// party-list columns have known types (`listed`), one of those or a platform party (Owner, Regarding).
const acceptedType = (party, accepted, listed) => {
  const mask = Number(party?.participationtypemask);
  if (accepted.length && !accepted.includes(mask)) return false;
  return !listed || listed.has(mask) || platformParty(party);
};
// A party names its row by a partyid bind (partyid_<table>@odata.bind) or a stored partyid lookup.
const PARTY_BIND = /^partyid(?:_\w+)?@odata\.bind$/;
const namesPartyRow = (party) => party.partyid != null || Object.keys(party).some((key) => PARTY_BIND.test(key));

/**
 * The parties a Web API create takes from an activity's collection of them. An activity with party-list columns (an
 * email's from, to, cc and bcc) reads the collection into them, and a party of no accepted participation type is dropped
 * (live cov12-writes/1797712228306 writes.r12-activity-upsert-create-with-parties.invalid-mask and .invalid-no-mask, with
 * their .post twins: the email keeps its Owner party alone). Any other activity (a task) creates each party as a row: a type
 * outside the option set is refused (.task.invalid-mask.post), then a party that names no row, whose partyobjecttypecode
 * stays empty (.task.party.post). `accepted` holds the participation types of the option set, `listed` those of the
 * activity's party-list columns (null when unknown).
 */
export function createdParties(parties, { partyLists, accepted, listed }) {
  if (partyLists) return parties.filter((party) => acceptedType(party, accepted, listed));
  for (const party of parties) {
    if (party?.participationtypemask != null && !acceptedType(party, accepted))
      throw new DataError(
        `A validation error occurred. The value ${party.participationtypemask} of 'participationtypemask' on record of type '${PARTY_TABLE}' is outside the valid range. Accepted Values: ${accepted.join(',')}`,
        400,
        'PicklistValueOutOfRange',
        { innerCode: '0x8004431a' },
      );
  }
  if (parties.some((party) => party && typeof party === 'object' && !namesPartyRow(party)))
    throw new DataError(
      "Attribute 'partyobjecttypecode' cannot be NULL. Source: RequiredFieldValidator.ValidateForCreate, Context: Field is null during Create operation",
      400,
      'InvalidRequest',
      { innerCode: '0x80040200' },
    );
  return parties;
}

/**
 * The parties a PATCH (an update or an upsert-create) keeps from an activity's collection of them: an activity with
 * party-list columns replaces its caller's parties with those of an accepted type (live cov12-writes/1797712228306
 * writes.r12-activity-upsert-create-with-parties and .invalid-mask, upsert-creates answering 204); for any other activity
 * the collection is a related row the PATCH refuses (.task.party and .task.invalid-mask: Deep update of navigation
 * properties is not allowed), null here.
 */
export const replacedParties = (parties, { partyLists, accepted, listed }) =>
  partyLists ? parties.filter((party) => acceptedType(party, accepted, listed)) : null;

/** The parties that an email created through the portal keeps of those a visitor sends: the platform drops an unknown type. */
export const sentParties = (logical, parties) =>
  parties.filter((party) => acceptedType(party, [], partyListMasks(standardPartyLists(logical))));
