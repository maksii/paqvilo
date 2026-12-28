// @test-kind compatibility: rows an organization service answers carry FormattedValues for their typed columns (https://learn.microsoft.com/power-apps/developer/data-platform/org-service/entity-operations-query-data#access-formatted-values); the texts are the ones this host's Web API answers
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { labelledSdkAnswer } from '../lib/plugin-sdk-labels.mjs';
import { DataStore } from '../lib/data.mjs';
import { clrId, clrSolution } from './support/clr-solution.mjs';

const ROW = clrId(900);
const KID = clrId(901);
const EURO = clrId(902);
const FORMATTED = '@OData.Community.Display.V1.FormattedValue';
const COLUMNS = [
  'accountid',
  'name',
  'statecode',
  'statuscode',
  'industrycode',
  'creditlimit',
  'creditlimit_base',
  'exchangerate',
  'creditonhold',
  'numberofemployees',
  'address1_latitude',
  'lastonholdtime',
  'createdon',
  'primarycontactid',
  'fax',
];
const source = `
  public class Read : Step { protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
    var id = ctx.PrimaryEntityId; var target = (Entity)ctx.InputParameters["Target"]; var mode = target.GetAttributeValue<string>("description"); if (mode == null) return;
    var columns = new Microsoft.Xrm.Sdk.Query.ColumnSet(new[] { ${COLUMNS.map((name) => `"${name}"`).join(', ')} });
    var query = new Microsoft.Xrm.Sdk.Query.QueryExpression("account") { ColumnSet = columns }; query.Criteria.AddCondition("accountid", Microsoft.Xrm.Sdk.Query.ConditionOperator.Equal, id);
    Entity row = null;
    if (mode == "retrieve") row = svc.Retrieve("account", id, columns);
    if (mode == "multiple") row = svc.RetrieveMultiple(query).Entities[0];
    if (mode == "execute") row = ((Microsoft.Xrm.Sdk.Messages.RetrieveResponse)svc.Execute(new Microsoft.Xrm.Sdk.Messages.RetrieveRequest { Target = new EntityReference("account", id), ColumnSet = columns })).Entity;
    if (mode == "related") {
      var kids = new RelationshipQueryCollection(); kids.Add(new Relationship("contact_customer_accounts"), new Microsoft.Xrm.Sdk.Query.QueryExpression("contact") { ColumnSet = new Microsoft.Xrm.Sdk.Query.ColumnSet("birthdate", "donotemail", "lastname") });
      row = ((Microsoft.Xrm.Sdk.Messages.RetrieveResponse)svc.Execute(new Microsoft.Xrm.Sdk.Messages.RetrieveRequest { Target = new EntityReference("account", id), ColumnSet = columns, RelatedEntitiesQuery = kids })).Entity.RelatedEntities.Values.Single().Entities[0]; }
    if (mode == "linked") row = svc.RetrieveMultiple(new Microsoft.Xrm.Sdk.Query.FetchExpression("<fetch><entity name='contact'><attribute name='donotemail' alias='mail' /><link-entity name='account' from='accountid' to='parentcustomerid' alias='a'><attribute name='creditonhold' /><attribute name='industrycode' /><attribute name='name' /></link-entity></entity></fetch>")).Entities[0];
    if (mode == "groups") row = svc.RetrieveMultiple(new Microsoft.Xrm.Sdk.Query.FetchExpression("<fetch aggregate='true'><entity name='account'><attribute name='numberofemployees' aggregate='sum' alias='total' /><attribute name='lastonholdtime' groupby='true' dategrouping='year' alias='year' /></entity></fetch>")).Entities[0];
    if (mode == "periods" || mode == "years") throw new InvalidPluginExecutionException(string.Join("\\n", svc.RetrieveMultiple(new Microsoft.Xrm.Sdk.Query.FetchExpression("<fetch aggregate='true'><entity name='account'><attribute name='accountid' aggregate='count' alias='rows' /><attribute name='lastonholdtime' groupby='true' dategrouping='" + (mode == "years" ? "fiscal-year" : "fiscal-period") + "' alias='period' /><order alias='period' /></entity></fetch>")).Entities.Where(e => e.Contains("period")).Select(e => ((AliasedValue)e["period"]).Value + "=" + e.FormattedValues["period"])));
    if (mode == "back") { row = svc.Retrieve("account", id, new Microsoft.Xrm.Sdk.Query.ColumnSet("industrycode", "creditonhold")); row.FormattedValues["industrycode"] = "Changed"; row["creditonhold"] = false; svc.Update(row); row = svc.Retrieve("account", id, new Microsoft.Xrm.Sdk.Query.ColumnSet("industrycode", "creditonhold")); }
    throw new InvalidPluginExecutionException(string.Join("\\n", row.FormattedValues.OrderBy(p => p.Key).Select(p => p.Key + "=" + p.Value)));
  } }`;

const lines = (text) => Object.fromEntries(text.split('\n').map((line) => line.split(/=(.*)/s).slice(0, 2)));

test('rows of an organization service carry the labels the Web API answers', { skip: CLR_SKIP }, async (t) => {
  const { call } = await clrSolution(t, {
    source,
    types: ['Read'],
    steps: [{ n: 50, type: 'Read', message: 'Update', entity: 'account' }],
  });
  const write = async (method, suffix, body) => {
    const response = await call(method, suffix, body);
    assert.equal(response.status, 204, await response.text());
  };
  await write('POST', 'contacts', { contactid: KID, lastname: 'Kid', birthdate: '2001-02-03', donotemail: true });
  await write('POST', 'accounts', {
    accountid: ROW,
    name: 'Contoso',
    industrycode: 1,
    creditlimit: -1234.5,
    creditonhold: true,
    numberofemployees: 1234,
    address1_latitude: 12.5,
    lastonholdtime: '2026-07-01T12:00:00Z',
    'primarycontactid@odata.bind': `/contacts(${KID})`,
  });
  await write('PATCH', `contacts(${KID})`, { 'parentcustomerid_account@odata.bind': `/accounts(${ROW})` });
  const labels = async (mode) => {
    const response = await call('PATCH', `accounts(${ROW})`, { description: mode });
    assert.equal(response.status, 400);
    return lines((await response.json()).error.message);
  };
  const select = COLUMNS.map((name) => (name === 'primarycontactid' ? '_primarycontactid_value' : name)).join(',');
  const annotated = async (suffix) => {
    const response = await call('GET', suffix, undefined, {
      Prefer: 'odata.include-annotations="*"',
    });
    const body = await response.json();
    return Object.fromEntries(
      Object.entries(body)
        // The currency comes with a money column there, selected or not.
        .filter(([key]) => key.endsWith(FORMATTED) && !key.startsWith('_transactioncurrencyid_value'))
        .map(([key, value]) => [key.split('@')[0].replace(/^_(.+)_value$/, '$1'), value]),
    );
  };
  const expected = () => annotated(`accounts(${ROW})?$select=${select}`);
  const web = await expected();
  assert.deepEqual(
    [web.statecode, web.industrycode, web.creditonhold, web.numberofemployees, web.creditlimit, web.primarycontactid],
    ['Active', 'Accounting', 'Yes', '1,234', '($1,234.50)', 'Kid'],
  );
  for (const mode of ['retrieve', 'multiple', 'execute']) assert.deepEqual(await labels(mode), web, mode);
  assert.deepEqual(await labels('related'), { birthdate: '2/3/2001', donotemail: 'Do Not Allow' });
  assert.deepEqual(await labels('linked'), {
    'a.creditonhold': 'Yes',
    'a.industrycode': 'Accounting',
    mail: 'Do Not Allow',
  });
  assert.deepEqual(await labels('groups'), { total: '1,234', year: '2,026' });
  await write('POST', 'accounts', { name: 'Earlier', lastonholdtime: '2025-07-01T12:00:00Z' });
  assert.deepEqual(
    await labels('periods'),
    { '2025-03': 'Quarter 3 FY2025', '2026-03': 'Quarter 3 FY2026' },
    'a fiscal period is grouped within its year',
  );
  assert.deepEqual(await labels('years'), { 2025: 'FY2025', 2026: 'FY2026' }, 'a fiscal year is no plain number');
  assert.deepEqual(
    await labels('back'),
    { creditonhold: 'No', industrycode: 'Accounting' },
    'an Update ignores the labels of its Target',
  );
  // An amount in another currency than the organization's.
  await write('POST', 'transactioncurrencies', {
    transactioncurrencyid: EURO,
    currencyname: 'Euro',
    isocurrencycode: 'EUR',
    currencysymbol: 'E',
    currencyprecision: 3,
    exchangerate: 2,
  });
  await write('PATCH', `accounts(${ROW})`, {
    creditlimit: 20,
    'transactioncurrencyid@odata.bind': `/transactioncurrencies(${EURO})`,
  });
  const euro = await expected();
  assert.match(euro.creditlimit, /^E20\.0+$/);
  assert.deepEqual(await labels('multiple'), euro);
});

const store = () =>
  new DataStore({
    state: {
      mappings: {
        x_item: {
          entitySet: 'x_items',
          idColumn: 'x_itemid',
          fields: {
            x_itemid: { dataverseType: 'uniqueidentifier' },
            x_name: { dataverseType: 'nvarchar' },
            x_tags: {
              dataverseType: 'multiselectpicklist',
              options: [
                { value: 1, label: 'Red' },
                { value: 2, label: 'Blue' },
              ],
            },
            x_rate: { dataverseType: 'decimal', precision: 3 },
            x_done: { dataverseType: 'bit' },
          },
        },
      },
      tables: { x_item: [{ x_itemid: ROW, x_name: 'Stored', x_rate: 5, x_done: true }] },
    },
  });
const item = (attributes, more = {}) => ({ $type: 'Entity', logicalName: 'x_item', id: ROW, attributes, ...more });

test('a label comes from the answered value, never from the stored row, and a label already set stays', () => {
  const tags = {
    $type: 'OptionSetValueCollection',
    values: [1, 2].map((value) => ({ $type: 'OptionSetValue', value })),
  };
  const labelled = labelledSdkAnswer(
    store(),
    item({ x_name: '####', x_tags: tags, x_done: false, x_rate: { $type: 'Decimal', value: '1234.5' } }),
  );
  assert.deepEqual(labelled.formattedValues, { x_tags: 'Red; Blue', x_done: 'No', x_rate: '1,234.500' });
  assert.equal(labelledSdkAnswer(store(), item({ x_name: null, x_rate: null })).formattedValues, undefined);
  const mocked = item({ x_done: true }, { formattedValues: { x_done: 'Mocked' } });
  assert.deepEqual(labelledSdkAnswer(store(), mocked).formattedValues, { x_done: 'Mocked' });
  assert.equal(labelledSdkAnswer(store(), null), null);
});

test('the column definitions are read once for an answer, whatever its number of rows', () => {
  const owner = store();
  let reads = 0;
  owner.recordPipeline = {
    readFields: (logical) => {
      reads++;
      return owner.resolveMapping(logical).fields;
    },
  };
  const rows = Array.from({ length: 200 }, () => item({ x_done: true, x_rate: { $type: 'Decimal', value: '1' } }));
  const answer = labelledSdkAnswer(owner, { $type: 'EntityCollection', entityName: 'x_item', entities: rows });
  assert.equal(answer.entities.at(-1).formattedValues.x_done, 'Yes');
  assert.equal(reads, 1);
});
