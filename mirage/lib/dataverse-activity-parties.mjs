// The parties of an activity as the platform keeps them beside the ones a caller writes: an email's resolved addresses and
// its sender and recipient columns, and a Web API PATCH that replaces the parties through the activity's collection of them.
// Live cov9-writes/1797673579065 writes.r9-email-draft-with-activity-parties (create, .parties, .patch-parties,
// .parties-after, .patch-parties.read).

import { DataError } from './data-error.mjs';

const PARTY_TABLE = 'activityparty';
const OWNER = 9;
const REGARDING = 8;
// The parties an email's sender and recipient columns are read from: From (1) and To (2).
const FROM = 1;
const TO = 2;
// The masks of a message's addressees (From, To, Cc, Bcc): a resolved party of one carries its address.
const ADDRESSED = new Set([1, 2, 3, 4]);
// The column a party table's address is read from (live .parties: the calling user's From party carries its
// internalemailaddress; live cov10-writes/1797692952815 writes.r10-email-party-resolved-record.parties: an account's and
// a contact's To and Cc parties carry their emailaddress1).
const PARTY_ADDRESS = { systemuser: 'internalemailaddress', account: 'emailaddress1', contact: 'emailaddress1' };
// The tables whose rows carry sender and torecipients columns (an email's).
const ADDRESS_COLUMNS = { email: { sender: FROM, torecipients: TO } };

const lower = (value) => String(value ?? '').toLowerCase();
const idOf = (value) => lower(value?.id ?? value);
const partiesOf = (store, id) =>
  (store.state.tables?.[PARTY_TABLE] ?? []).filter((party) => idOf(party.activityid) === lower(id));

// The address of a resolved party: its own addressused, else the party row's address column.
function addressOf(store, party) {
  if (party.addressused != null) return party.addressused;
  const logical = party.partyid?.logical_name;
  const column = PARTY_ADDRESS[logical];
  if (!column) return null;
  const mapping = store.state.mappings?.[logical];
  const row = mapping ? store.findByKey(mapping, idOf(party.partyid)) : null;
  return row?.[column] ?? null;
}

/**
 * An email's parties after a write: each resolved addressee party carries its address, and the email's sender and
 * torecipients columns name its From and To addresses (each To address followed by ';', as recorded): those a create
 * leaves empty, all of them with `replace`. Other tables are left as they are.
 */
export function stampActivityAddresses(store, logical, row, idColumn, { replace = false } = {}) {
  const columns = ADDRESS_COLUMNS[logical];
  if (!columns || !row) return;
  const parties = partiesOf(store, row[idColumn]);
  for (const party of parties)
    if (party.addressused == null && party.partyid && ADDRESSED.has(Number(party.participationtypemask)))
      party.addressused = addressOf(store, party);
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
export const callerParties = (store, id) => partiesOf(store, id).filter((party) => !platformParty(party));

/** Whether a navigation of an activity is its collection of parties (<activity>_activity_parties). */
export const isPartyCollection = (rel) => rel?.many === true && !rel.intersect && rel.entity === PARTY_TABLE;

// A party of a type the option set holds (any type when Mirage has no option set for it).
const acceptedType = (party, accepted) => !accepted.length || accepted.includes(Number(party?.participationtypemask));
// A party names its row by a partyid bind (partyid_<table>@odata.bind) or a stored partyid lookup.
const PARTY_BIND = /^partyid(?:_\w+)?@odata\.bind$/;
const namesPartyRow = (party) => party.partyid != null || Object.keys(party).some((key) => PARTY_BIND.test(key));

/**
 * The parties a Web API create takes from an activity's collection of them. An activity with party-list columns (an
 * email's from, to, cc and bcc) reads the collection into them, and a party of no accepted participation type is dropped
 * (live cov12-writes/1797712228306 writes.r12-activity-upsert-create-with-parties.invalid-mask and .invalid-no-mask, with
 * their .post twins: the email keeps its Owner party alone). Any other activity (a task) creates each party as a row: a type
 * outside the option set is refused (.task.invalid-mask.post), then a party that names no row, whose partyobjecttypecode
 * stays empty (.task.party.post). `accepted` holds the participation types of the option set.
 */
export function createdParties(parties, { partyLists, accepted }) {
  const known = (party) => acceptedType(party, accepted);
  if (partyLists) return parties.filter(known);
  for (const party of parties) {
    if (party?.participationtypemask != null && !known(party))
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
export const replacedParties = (parties, { partyLists, accepted }) =>
  partyLists ? parties.filter((party) => acceptedType(party, accepted)) : null;
