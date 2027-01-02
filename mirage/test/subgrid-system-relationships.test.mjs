// @test-kind compatibility: Microsoft Learn, Dataverse connection, account, contact and task table references: a table with connections has <table>_connections1 and <table>_connections2 (connection.record1id, record2id), and a table with activities has <table>_Tasks (task.regardingobjectid)
import test from 'node:test';
import assert from 'node:assert/strict';
import { systemSubgridRelationship } from '../lib/dataverse-standard.mjs';
import { ticketSite, rowId } from './support/ticket-forms-site.mjs';

const FORM = rowId('7', 1);
const CUSTOMER = rowId('a', 1);
const TEXT = { dataverseType: 'nvarchar', maxLength: 100 };
const TABLES = {
  connection: { entitySet: 'connections', idColumn: 'connectionid', nameColumn: 'name', lookup: 'record1id' },
  task: { entitySet: 'tasks', idColumn: 'activityid', nameColumn: 'subject', lookup: 'regardingobjectid' },
};

/** The edit form of a customer with one subgrid of `target`; each customer has one related row, named after it. */
function customerSite(t, { target, relationship, relationships = {} }) {
  const { lookup, ...mapping } = TABLES[target];
  const { idColumn, nameColumn } = mapping;
  const cell = {
    id: 'Related',
    type: 'subgrid',
    relationship,
    entity: target,
    fields: [{ name: nameColumn, label: 'Name' }],
    fetchXml: `<fetch><entity name="${target}"><attribute name="${idColumn}"/><attribute name="${nameColumn}"/></entity></fetch>`,
  };
  return ticketSite(t, {
    liquid: '{% entityform name: "Customer" %}',
    schemas: {
      [FORM]: {
        entity: 'x_customer',
        mode: 100000001,
        fields: [{ name: 'x_name', label: 'Customer name' }],
        layout: [{ name: 'tab', columns: [{ sections: [{ name: 'main', rows: [[{ name: 'x_name' }], [cell]] }] }] }],
      },
    },
    files: {
      'Customer.basicform.yml': [
        `adx_entityformid: ${FORM}`,
        'adx_name: Customer',
        'adx_entityname: x_customer',
        'adx_mode: 100000001',
        'adx_entitysourcetype: 756150001',
        'adx_recordidquerystringparametername: id',
      ].join('\n'),
    },
    mutate: ({ mappings, tables, permissions }) => {
      mappings[target] = {
        ...mapping,
        fields: { [nameColumn]: TEXT, [lookup]: { dataverseType: 'lookup', targets: ['x_customer', 'contact'] } },
      };
      Object.assign(mappings.x_customer.relationships, relationships);
      tables[target] = tables.x_customer.map(({ x_customerid: id, x_name: name }, index) => ({
        [idColumn]: rowId('8', index + 1),
        [nameColumn]: `of ${name}`,
        [lookup]: { id, logical_name: 'x_customer' },
      }));
      permissions.push({ ...permissions[0], id: `member-${target}`, entity: target });
    },
  });
}

async function subgridNames({ page, api }, target) {
  const html = await page(`/?id=${CUSTOMER}`);
  assert.match(html, /Customer name/);
  const [layout] = JSON.parse(Buffer.from(/data-view-layouts="([^"]+)"/.exec(html)[1], 'base64').toString());
  const { status, text, json } = await api('/_services/entity-subgrid-data.json/site', 'POST', {
    base64SecureConfiguration: layout.Base64SecureConfiguration,
    sortExpression: '',
    search: '',
    page: 1,
    pageSize: 10,
    filter: null,
    metaFilter: null,
    entityName: 'x_customer',
    entityId: CUSTOMER,
  });
  assert.equal(status, 200, text);
  const { nameColumn } = TABLES[target];
  return json.Records.map(({ Attributes: cells }) => cells.find(({ Name: name }) => name === nameColumn).DisplayValue);
}

test('a subgrid of activities works where no source declares its relationship', async (t) => {
  const site = await customerSite(t, { target: 'task', relationship: 'x_customer_Tasks' });
  assert.deepEqual(await subgridNames(site, 'task'), ['of Contoso']);
});

test('a subgrid of connections lists the rows whose record1id is the record of the form', async (t) => {
  const relationship = 'x_customer_connections1';
  const site = await customerSite(t, {
    target: 'connection',
    relationship,
    // As the import derives it (solution-schema.test.mjs).
    relationships: {
      [relationship]: {
        entity: 'connection',
        from: 'x_customerid',
        to: 'record1id',
        many: true,
        schemaName: relationship,
        type: 'one-to-many',
        polymorphic: true,
      },
    },
  });
  assert.deepEqual(await subgridNames(site, 'connection'), ['of Contoso']);
});

// @test-kind contract: a relationship that neither a source nor the table reference has stays a refusal that names it
test('a subgrid with an unknown relationship is still refused', async (t) => {
  const site = await customerSite(t, { target: 'task', relationship: 'x_customer_chores' });
  assert.match(await site.page(`/?id=${CUSTOMER}`), /requires exported relationship x_customer_chores/);
});

test('the documented relationships resolve only for their own two tables', () => {
  const resolve = (table, relationship, target) =>
    systemSubgridRelationship({ table, idColumn: `${table}id`, relationship, target });
  assert.deepEqual(resolve('contact', 'Contact_Annotation', 'annotation'), {
    entity: 'annotation',
    from: 'contactid',
    to: 'objectid',
    many: true,
    schemaName: 'Contact_Annotation',
    type: 'one-to-many',
  });
  assert.equal(resolve('account', 'Account_Tasks', 'task').to, 'regardingobjectid');
  assert.equal(resolve('account', 'Contact_Annotation', 'annotation'), null);
  assert.equal(resolve('contact', 'Contact_Annotation', 'task'), null);
  assert.equal(resolve('x_order', 'x_order_Tasks', 'email'), null);
  assert.equal(resolve('x_order', 'x_order_Emails', 'email').from, 'x_orderid');
});
