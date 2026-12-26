// A loopback Dataverse API over an invented item table and its child table, signed in as one System Administrator
// application, for the dataverse-b3 write tests. The item table has choices, a state and a status, a moment, one image,
// a self lookup, an owner, a currency with a money column and an alternate key.
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000e1';
const SECRET = 'PAQVILO_B3_WRITES_TEST_SECRET';
export const ITEM = '20000000-0000-4000-8000-0000000000e1';
export const OTHER = '20000000-0000-4000-8000-0000000000e2';
export const MISSING = '20000000-0000-4000-8000-0000000000ef';
export const CHILD = '30000000-0000-4000-8000-0000000000e1';
// A 1x1 PNG.
export const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const OPTIONS = [
  { value: 100000000, label: 'One' },
  { value: 100000001, label: 'Two' },
];

function fixtureState() {
  const state = emptyState();
  state.mappings.x_item = {
    logicalName: 'x_item',
    entitySet: 'x_items',
    idColumn: 'x_itemid',
    nameColumn: 'x_name',
    alternateKeys: [{ name: 'x_code_key', attributes: ['x_code'] }],
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_code: { dataverseType: 'nvarchar' },
      x_rank: { dataverseType: 'int' },
      x_choice: { dataverseType: 'picklist', options: OPTIONS },
      x_choices: { dataverseType: 'multiselectpicklist', options: OPTIONS },
      statecode: {
        dataverseType: 'state',
        options: [
          { value: 0, label: 'Active' },
          { value: 1, label: 'Inactive' },
        ],
      },
      statuscode: {
        dataverseType: 'status',
        options: [
          { value: 1, label: 'Active', state: 0 },
          { value: 2, label: 'Inactive', state: 1 },
        ],
      },
      x_when: { dataverseType: 'datetime' },
      x_pic: { dataverseType: 'image', canStoreFullImage: true },
      x_parentid: { dataverseType: 'lookup' },
      ownerid: { dataverseType: 'owner' },
      transactioncurrencyid: { dataverseType: 'lookup' },
      exchangerate: { dataverseType: 'decimal' },
      x_price: { dataverseType: 'money' },
    },
    relationships: {
      x_parent: { entity: 'x_item', many: false, from: 'x_parentid', to: 'x_itemid' },
      transactioncurrencyid: {
        entity: 'transactioncurrency',
        many: false,
        from: 'transactioncurrencyid',
        to: 'transactioncurrencyid',
      },
    },
  };
  state.mappings.x_child = {
    logicalName: 'x_child',
    entitySet: 'x_children',
    idColumn: 'x_childid',
    nameColumn: 'x_name',
    fields: {
      x_name: { dataverseType: 'nvarchar' },
      x_itemid: { dataverseType: 'lookup' },
      x_doc: { dataverseType: 'file', MaxSizeInKB: 64 },
      x_pic: { dataverseType: 'image', canStoreFullImage: true },
    },
    relationships: { x_item: { entity: 'x_item', many: false, from: 'x_itemid', to: 'x_itemid' } },
  };
  state.tables.x_item = [
    { x_itemid: ITEM, x_name: 'alpha', x_code: 'a-1', x_rank: 3, statecode: 0, statuscode: 1 },
    { x_itemid: OTHER, x_name: 'beta', x_code: 'b-1', statecode: 0, statuscode: 1 },
  ];
  state.tables.x_child = [{ x_childid: CHILD, x_name: 'kid' }];
  return state;
}

export async function start(t) {
  const client = await signedInDataverse(t, { app: APP, secret: SECRET, state: fixtureState() });
  const { api, store } = client;
  const send = jsonRequests(client);
  const row = (table, id) => store.state.tables[table].find((r) => r[`${table}id`] === id);
  return { api, store, send, row };
}

/** The error of an answer as [status, code, message]. */
export const fault = (answer) => [answer.status, answer.json?.error?.code, answer.json?.error?.message];
