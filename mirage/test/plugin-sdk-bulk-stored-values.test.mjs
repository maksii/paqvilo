// @test-kind contract: a CLR UpdateMultiple authorizes the merged row but checks only the submitted values as a write, like a single Update
// Stored rows keep values a Target must not carry (labelled choice objects, lookups the caller cannot read). Changing
// another column of such a row succeeds in bulk as it does one at a time. Invented rows and identities only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrSolution, presetPack } from './support/clr-solution.mjs';
import { APPS, startSecuredOrganization } from './support/secured-reads.mjs';

const TYPED = '44444444-4444-4444-8444-444444444401';
const CONTROL = '44444444-4444-4444-8444-444444444402';
const source = `
  public sealed class BulkUpdate : Step {
    protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
      var target = (Entity)ctx.InputParameters["Target"];
      var id = Guid.Parse(target.GetAttributeValue<string>("accountnumber"));
      if (target.GetAttributeValue<string>("description") == "single") {
        svc.Update(new Entity("contact", id) { Attributes = { { "firstname", "SingleUpdated" } } });
      } else {
        var request = new OrganizationRequest("UpdateMultiple");
        request["Targets"] = new EntityCollection(new[] { new Entity("contact", id) { Attributes = { { "firstname", "BulkUpdated" } } } }) { EntityName = "contact" };
        svc.Execute(request);
      }
    }
  }`;

test(
  'a CLR UpdateMultiple changes one column of a row that stores a labelled choice',
  { skip: CLR_SKIP },
  async (t) => {
    const { app, call } = await clrSolution(t, {
      source,
      types: ['BulkUpdate'],
      steps: [{ n: 30, type: 'BulkUpdate', entity: 'account' }],
      files: {
        'pack.mjs': presetPack({
          tables: {
            contact: [
              { contactid: TYPED, firstname: 'Typed', lastname: 'Choice', gendercode: { value: 1, label: 'Male' } },
              { contactid: CONTROL, firstname: 'Plain', lastname: 'Choice', gendercode: 1 },
            ],
          },
        }),
      },
      options: { preset: 'contoso' },
    });
    const contact = (id) => app.store.tableRows('contact').find((row) => row.contactid === id);
    for (const [name, mode, id, expected] of [
      ['A1', 'single', TYPED, 'SingleUpdated'],
      ['A2', 'bulk', CONTROL, 'BulkUpdated'],
      ['A3', 'bulk', TYPED, 'BulkUpdated'],
    ]) {
      const response = await call('POST', 'accounts', { name, description: mode, accountnumber: id });
      assert.equal(response.status, 204, `${name}: ${await response.text()}`);
      assert.equal(contact(id).firstname, expected, name);
    }
    assert.deepEqual(contact(TYPED).gendercode, { value: 1, label: 'Male' });
  },
);

const USER = '10000000-0000-4000-8000-000000000001';
const REGION = '30000000-0000-4000-8000-000000000001';
// A widget row looking up a region the profile has no grant on; both columns and the choice are as a preset stores them.
function widgetService(t) {
  const store = new DataStore({
    state: {
      version: 1,
      mappings: {
        x_widget: {
          entitySet: 'x_widgets',
          idColumn: 'x_widgetid',
          fields: { x_name: { dataverseType: 'nvarchar' }, x_kind: { dataverseType: 'picklist' } },
          relationships: { x_regionid: { entity: 'x_region', from: 'x_regionid', to: 'x_regionid', many: false } },
        },
        x_region: { entitySet: 'x_regions', idColumn: 'x_regionid', fields: {} },
      },
      tables: {
        x_widget: [
          {
            x_widgetid: TYPED,
            x_name: 'Before',
            x_kind: { value: 1, label: 'One' },
            x_regionid: { id: REGION, logical_name: 'x_region' },
          },
        ],
        x_region: [{ x_regionid: REGION }],
      },
      plugins: [],
      permissions: [],
    },
  });
  ownedFixture(t).add(() => store.close());
  const service = localOrganizationService(store, {
    userId: USER,
    evidence: 'Invented widget service',
    grants: [{ entity: 'x_widget', operations: ['read', 'update'] }],
    bulkTables: [
      { entity: 'x_widget', tableType: 'standard', evidence: 'Invented availability', messages: ['UpdateMultiple'] },
    ],
  });
  const widget = () => store.tableRows('x_widget')[0];
  const bulk = async (attributes, awaitIo) =>
    service.bulk('updatemultiple', [{ $type: 'Entity', logicalName: 'x_widget', id: TYPED, attributes }], { awaitIo });
  return { service, widget, bulk };
}

for (const awaitIo of [false, true]) {
  const drive = awaitIo ? 'awaited' : 'synchronous';
  test(`an unchanged lookup to a table the caller cannot read stays out of a ${drive} UpdateMultiple`, async (t) => {
    const { service, widget, bulk } = widgetService(t);
    service.update('x_widget', TYPED, { x_name: 'Single' });
    assert.equal(widget().x_name, 'Single');
    await bulk({ x_name: 'Bulk' }, awaitIo);
    assert.equal(widget().x_name, 'Bulk');
    assert.equal(widget().x_regionid.id, REGION);
    assert.deepEqual(widget().x_kind, { value: 1, label: 'One' });
  });

  // @test-kind security: a submitted value keeps the checks a stored one no longer gets
  test(`a ${drive} UpdateMultiple still refuses a nested object or an unreadable lookup in its Target`, async (t) => {
    const { widget, bulk } = widgetService(t);
    const before = structuredClone(widget());
    await assert.rejects(bulk({ x_name: 'Deep', x_kind: { value: 1, label: 'One' } }, awaitIo), {
      code: 'LocalOrganizationServiceUnsupported',
    });
    await assert.rejects(
      bulk({ x_regionid: { $type: 'EntityReference', logicalName: 'x_region', id: REGION } }, awaitIo),
      { code: 'LocalBackendPermissionDenied', status: 403 },
    );
    assert.deepEqual(widget(), before);
  });
}

test('a Web API UpdateMultiple asks AppendTo only for the lookups it writes, as a PATCH does', async (t) => {
  const organization = await startSecuredOrganization({
    envPrefix: 'PAQVILO_BULK_STORED',
    apps: APPS,
    mappings: {
      x_widget: {
        logicalName: 'x_widget',
        entitySet: 'x_widgets',
        idColumn: 'x_widgetid',
        fields: {
          x_name: { dataverseType: 'nvarchar' },
          x_region: { dataverseType: 'lookup' },
          ownerid: { dataverseType: 'lookup' },
        },
        relationships: {
          x_region: { entity: 'x_region', from: 'x_region', to: 'x_regionid', many: false },
        },
      },
      // A Basic User reads an organization-owned table but cannot append to it.
      x_region: {
        logicalName: 'x_region',
        entitySet: 'x_regions',
        idColumn: 'x_regionid',
        ownership: 'OrganizationOwned',
        fields: { x_name: { dataverseType: 'nvarchar' } },
      },
    },
  });
  ownedFixture(t).add(() => organization.close());
  const { call } = organization;
  const region = await call('admin', 'POST', 'x_regions', { x_name: 'North' });
  assert.equal(region.status, 201, region.text);
  const widget = await call('basic', 'POST', 'x_widgets', { x_name: 'Before' });
  assert.equal(widget.status, 201, widget.text);
  const id = widget.body.x_widgetid,
    bind = { 'x_region@odata.bind': `/x_regions(${region.body.x_regionid})` };
  const bound = await call('admin', 'PATCH', `x_widgets(${id})`, bind);
  assert.equal(bound.status, 200, bound.text);
  const bulk = (values) =>
    call('basic', 'POST', 'x_widgets/Microsoft.Dynamics.CRM.UpdateMultiple', {
      Targets: [{ '@odata.type': 'Microsoft.Dynamics.CRM.x_widget', x_widgetid: id, ...values }],
    });
  assert.equal((await call('basic', 'PATCH', `x_widgets(${id})`, { x_name: 'Single' })).status, 200);
  const changed = await bulk({ x_name: 'Bulk' });
  assert.equal(changed.status, 204, changed.text);
  const read = await call('basic', 'GET', `x_widgets(${id})`);
  assert.equal(read.body.x_name, 'Bulk');
  assert.equal(read.body._x_region_value, region.body.x_regionid);
  const refused = await bulk(bind);
  assert.equal(refused.status, 403, refused.text);
});
