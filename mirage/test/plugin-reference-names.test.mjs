// @test-kind observation: how Dataverse treats the table name of an EntityReference, recorded on 2026-12-22 with the same outcome over SOAP and in a sandbox plug-in
// Where a relationship has one possible target, the service looks the id up there and ignores the name, as long as the
// name is a table. A Customer lookup uses the name. Invented rows and relationship.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLR_SKIP } from './fixtures/clr-sdk.mjs';
import { clrId, clrSolution, presetPack } from './support/clr-solution.mjs';
import { envelope, entityValue, execute, pair, refValue, str, valueEl } from './support/soap-requests.mjs';
import { NS } from '../lib/dataverse-soap-xml.mjs';
import { DataStore } from '../lib/data.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const A = clrId(201), // an account
  A2 = clrId(202), // another account
  C = clrId(203), // a contact
  C2 = clrId(204), // the contact whose Customer lookup is written
  X = clrId(299); // no row
const LINK = 'x_account_contact';

const source = `
  // description: operation|table|id. The answer of a read back is left in accountnumber.
  public sealed class Probe : Step {
    protected override void Run(IPluginExecutionContext ctx, IOrganizationService svc) {
      var target = (Entity)ctx.InputParameters["Target"];
      var parts = (target.GetAttributeValue<string>("description") ?? "").Split('|');
      if (parts.Length != 3) return;
      var reference = new EntityReference(parts[1], Guid.Parse(parts[2]));
      var a = new Guid("${A}");
      var link = new Relationship("${LINK}");
      var related = new EntityReferenceCollection { reference };
      var written = new Entity("account") { Attributes = { { "name", "Written" }, { "primarycontactid", reference } } };
      if (parts[0].StartsWith("Update")) written.Id = a;
      switch (parts[0]) {
        case "Update": svc.Update(written); break;
        case "Create": written.Id = svc.Create(written); break;
        case "UpdateMultiple":
        case "CreateMultiple":
          var request = new OrganizationRequest(parts[0]);
          request["Targets"] = new EntityCollection(new[] { written }) { EntityName = "account" };
          var answer = svc.Execute(request);
          if (parts[0] == "CreateMultiple") written.Id = ((Guid[])answer.Results["Ids"])[0];
          break;
        case "Associate": svc.Associate("account", a, link, related); return;
        case "Disassociate": svc.Disassociate("account", a, link, related); return;
        case "Customer": svc.Update(new Entity("contact", new Guid("${C2}")) { Attributes = { { "parentcustomerid", reference } } }); return;
      }
      var stored = svc.Retrieve("account", written.Id, new Microsoft.Xrm.Sdk.Query.ColumnSet("primarycontactid")).GetAttributeValue<EntityReference>("primarycontactid");
      svc.Update(new Entity("account", target.Id) { Attributes = { { "accountnumber", stored.LogicalName } } });
    }
  }`;
const files = {
  'solution/Other/Relationships/Account.xml': `<EntityRelationships><EntityRelationship Name="${LINK}"><EntityRelationshipType>ManyToMany</EntityRelationshipType><FirstEntityName>account</FirstEntityName><SecondEntityName>contact</SecondEntityName><IntersectEntityName>${LINK}</IntersectEntityName></EntityRelationship></EntityRelationships>`,
  'pack.mjs': presetPack({
    tables: {
      account: [
        { accountid: A, name: 'A' },
        { accountid: A2, name: 'A2' },
      ],
      contact: [
        { contactid: C, lastname: 'C' },
        { contactid: C2, lastname: 'C2' },
      ],
    },
  }),
};

const relationship = `<relationship><a:PrimaryEntityRole i:nil="true"/><a:SchemaName>${LINK}</a:SchemaName></relationship>`;
const relate = (operation, table, id) =>
  envelope(
    `<${operation} xmlns="${NS.svc}"><entityName>account</entityName><entityId>${A}</entityId>${relationship}<relatedEntities><a:EntityReference><a:Id>${id}</a:Id><a:LogicalName>${table}</a:LogicalName><a:Name i:nil="true"/></a:EntityReference></relatedEntities></${operation}>`,
  );
const withId = (xml, id) =>
  xml.replace(
    '<a:LogicalName>account</a:LogicalName></b:value>',
    `<a:Id>${id}</a:Id><a:LogicalName>account</a:LogicalName></b:value>`,
  );
/** The same operations over SOAP. */
function soapRequest(operation, table, id) {
  const account = entityValue('account', [pair('name', str('Written')), pair('primarycontactid', refValue(table, id))]);
  switch (operation) {
    case 'Create':
      return ['Execute', execute('CreateRequest', 'Create', [pair('Target', account)])];
    case 'Update':
      return ['Execute', execute('UpdateRequest', 'Update', [pair('Target', withId(account, A))])];
    case 'UpdateMultiple': {
      const entity = withId(account, A).replace(/^<b:value[^>]*>|<\/b:value>$/g, '');
      const targets = `<a:Entities><a:Entity>${entity}</a:Entity></a:Entities><a:EntityName>account</a:EntityName>`;
      const parameter = pair('Targets', valueEl('a:EntityCollection', targets));
      return ['Execute', execute('OrganizationRequest', 'UpdateMultiple', [parameter])];
    }
    case 'Customer': {
      const contact = `<a:Attributes>${pair('parentcustomerid', refValue(table, id))}</a:Attributes><a:Id>${C2}</a:Id><a:LogicalName>contact</a:LogicalName>`;
      return ['Execute', execute('UpdateRequest', 'Update', [pair('Target', valueEl('a:Entity', contact))])];
    }
    default:
      return [operation, relate(operation, table, id)];
  }
}

/** Runs `operation` through the plug-in or SOAP; answers `{ ok }` or `{ code, message }`. */
async function setUp(t, transport) {
  const { app, call, soap } = await clrSolution(t, {
    source,
    types: ['Probe'],
    steps: [{ n: 30, type: 'Probe', entity: 'account' }],
    files,
    options: { preset: 'contoso' },
  });
  const rows = (table) => app.store.tableRows(table);
  const viaPlugin = async (operation, table, id) => {
    const response = await call('POST', 'accounts', { name: 'Probe', description: `${operation}|${table}|${id}` });
    if (response.status === 204) return { ok: true };
    const { error } = await response.json();
    return { code: error.code, message: error.message };
  };
  const viaSoap = async (operation, table, id) => {
    const [action, body] = soapRequest(operation, table, id);
    const response = await soap(action, body);
    const text = await response.text();
    if (response.ok) return { ok: true };
    const code = Number(/<(?:\w+:)?ErrorCode>(-?\d+)</.exec(text)?.[1]);
    return {
      code: '0x' + (code >>> 0).toString(16).padStart(8, '0'),
      message: /<faultstring[^>]*>([^<]*)</.exec(text)?.[1].replaceAll('&apos;', "'"),
    };
  };
  const run = transport === 'SOAP' ? viaSoap : viaPlugin;
  const account = (id) => rows('account').find((row) => row.accountid === id);
  return {
    app,
    rows,
    run,
    contactOf: (id = A) => {
      const value = account(id)?.primarycontactid;
      return value && { id: value.id, logical_name: value.logical_name };
    },
    links: () => rows(LINK).map((row) => row.contactid?.id ?? row.contactid),
  };
}

const CONTACT_C = { id: C, logical_name: 'contact' };
const missing = (table, id) => ({ code: '0x80040217', message: `Entity '${table}' With Id = ${id} Does Not Exist` });
const unknownTable = ({ code, message }) => {
  assert.equal(code, '0x80041102');
  assert.match(
    message,
    /^The entity with a name = 'x_nosuchtable' with namemapping = 'Logical' was not found in the MetadataCache\.LazyDynamicMetadataCache with version \d+ and timestamp \d+/,
  );
};

for (const transport of ['plug-in', 'SOAP'])
  test(
    `a ${transport} write of a lookup with one target ignores the table name of the reference`,
    { skip: CLR_SKIP },
    async (t) => {
      const { app, rows, run, contactOf } = await setUp(t, transport);
      // The SOAP endpoint answers UpdateMultiple only.
      const bulk = transport === 'SOAP' ? ['UpdateMultiple'] : ['UpdateMultiple', 'CreateMultiple'];
      for (const operation of ['Update', 'Create', ...bulk]) {
        const updates = operation.startsWith('Update');
        const written = () => rows('account').filter((row) => row.name === 'Written' && row.accountid !== A);
        for (const table of ['contact', 'account', 'systemuser']) {
          const label = `${operation} ${table}:C`;
          await app.store.transact(() => {
            delete rows('account').find((row) => row.accountid === A).primarycontactid;
          });
          const before = written().length;
          assert.deepEqual(await run(operation, table, C), { ok: true }, label);
          if (!updates) assert.equal(written().length, before + 1, label);
          assert.deepEqual(contactOf(updates ? A : written().at(-1).accountid), CONTACT_C, label);
          if (transport === 'plug-in')
            assert.equal(rows('account').findLast((row) => row.name === 'Probe').accountnumber, 'contact', label);
        }
        const count = rows('account').length;
        for (const [table, id] of [
          ['contact', X],
          ['account', X],
          ['account', A2],
        ])
          assert.deepEqual(await run(operation, table, id), missing('Contact', id), `${operation} ${table}:${id}`);
        unknownTable(await run(operation, 'x_nosuchtable', C));
        assert.equal(rows('account').length, count, `${operation} wrote nothing`);
        if (updates) assert.deepEqual(contactOf(), CONTACT_C);
      }
    },
  );

for (const transport of ['plug-in', 'SOAP'])
  test(
    `a ${transport} Associate and Disassociate of a many-to-many relationship ignore the table name`,
    { skip: CLR_SKIP },
    async (t) => {
      const { run, links } = await setUp(t, transport);
      assert.deepEqual(await run('Disassociate', 'contact', C), { ok: true }, 'an unlinked row');
      for (const table of ['contact', 'account', 'systemuser']) {
        assert.deepEqual(await run('Associate', table, C), { ok: true }, table);
        assert.deepEqual(links(), [C], table);
        assert.deepEqual(await run('Disassociate', table, C), { ok: true }, table);
        assert.deepEqual(links(), [], table);
      }
      for (const [table, id] of [
        ['contact', X],
        ['account', X],
        ['account', A2],
      ])
        assert.deepEqual(await run('Associate', table, id), missing('Contact', id), `${table}:${id}`);
      assert.deepEqual(links(), []);
      assert.deepEqual(await run('Associate', 'contact', C), { ok: true });
      assert.deepEqual(await run('Disassociate', 'account', A2), missing('Contact', A2));
      assert.deepEqual(links(), [C], 'the link is kept');
    },
  );

// @test-kind unproven: assumed to answer as the recorded lookup write does; a many-to-many request with an unknown table name was not recorded
test('an Associate and a Disassociate refuse a name that is no table', { skip: CLR_SKIP }, async (t) => {
  const { run, links } = await setUp(t, 'SOAP');
  unknownTable(await run('Associate', 'x_nosuchtable', C));
  assert.deepEqual(links(), []);
  assert.deepEqual(await run('Associate', 'contact', C), { ok: true });
  unknownTable(await run('Disassociate', 'x_nosuchtable', C));
  assert.deepEqual(links(), [C]);
});

for (const transport of ['plug-in', 'SOAP'])
  test(`a ${transport} write of a Customer lookup uses the table name`, { skip: CLR_SKIP }, async (t) => {
    const { rows, run } = await setUp(t, transport);
    const customer = () => rows('contact').find((row) => row.contactid === C2).parentcustomerid;
    for (const [table, id] of [
      ['contact', C],
      ['account', A2],
    ]) {
      assert.deepEqual(await run('Customer', table, id), { ok: true });
      assert.deepEqual({ id: customer().id, table: customer().logical_name }, { id, table });
    }
    assert.deepEqual(await run('Customer', 'account', C), missing('Account', C));
    assert.deepEqual(await run('Customer', 'account', X), missing('Account', X));
    const invalidParent = {
      code: '0x80040205',
      message: 'Creating Entity with an invalid parent. Entity: Contact, ReferencingAttribute:parentcustomerid',
    };
    assert.deepEqual(await run('Customer', 'contact', A2), { code: '0x80040503', message: 'Contact does not exist.' });
    assert.deepEqual(await run('Customer', 'systemuser', C), invalidParent);
    assert.equal(customer().id, A2, 'the value is unchanged');
  });

/** The service a trusted JavaScript handler gets, with explicit grants. */
function handlerService(t, readable = ['x_region', 'x_widget']) {
  const lookup = (from, entity, to) => ({ entity, from, to, many: false });
  const store = new DataStore({
    state: {
      version: 1,
      mappings: {
        x_widget: {
          entitySet: 'x_widgets',
          idColumn: 'x_widgetid',
          fields: { x_name: { dataverseType: 'nvarchar' } },
          relationships: {
            x_regionid: lookup('x_regionid', 'x_region', 'x_regionid'),
            // The export has one of the tables this column can point at.
            regardingobjectid_x_region: lookup('regardingobjectid', 'x_region', 'x_regionid'),
          },
        },
        x_region: { entitySet: 'x_regions', idColumn: 'x_regionid', fields: {} },
      },
      tables: { x_widget: [{ x_widgetid: A, x_name: 'Before' }], x_region: [{ x_regionid: C }] },
      plugins: [],
      permissions: [],
    },
  });
  ownedFixture(t).add(() => store.close());
  const service = localOrganizationService(store, {
    userId: clrId(100),
    evidence: 'Invented widget service',
    grants: [
      { entity: 'x_widget', operations: ['create', 'update'] },
      ...readable.map((entity) => ({ entity, operations: ['read'] })),
    ],
  });
  return { service, widget: () => store.tableRows('x_widget').find((row) => row.x_widgetid === A) };
}

test('the service of a JavaScript handler looks a reference up in the one target of its lookup', (t) => {
  const { service, widget } = handlerService(t);
  service.update('x_widget', A, { x_regionid: { id: C, logical_name: 'x_widget' } });
  assert.deepEqual(
    { id: widget().x_regionid.id, table: widget().x_regionid.logical_name },
    { id: C, table: 'x_region' },
  );
  assert.throws(() => service.update('x_widget', A, { x_regionid: { id: A, logical_name: 'x_widget' } }), {
    message: `Entity 'x_region' With Id = ${A} Does Not Exist`,
    details: { id: A, innerCode: '0x80040217' },
  });
  assert.throws(() => service.update('x_widget', A, { x_regionid: { id: C, logical_name: 'x_nosuchtable' } }), {
    message: /^The entity with a name = 'x_nosuchtable'/,
  });
  assert.equal(widget().x_regionid.id, C);
});

// @test-kind security: the read grant checked is the one of the table the row is in
test('a reference with the name of a readable table does not reach a row of an unreadable one', (t) => {
  const { service, widget } = handlerService(t, ['x_widget']);
  assert.throws(() => service.update('x_widget', A, { x_regionid: { id: C, logical_name: 'x_widget' } }), {
    code: 'LocalBackendPermissionDenied',
    status: 403,
  });
  assert.equal(widget().x_regionid, undefined);
});

// @test-kind contract: an export can hold one of several targets of a platform column, which does not make it the only one (https://learn.microsoft.com/power-apps/developer/data-platform/webapi/multitable-lookup)
test('a regarding column of which the export has one target keeps the name of the reference', (t) => {
  const { service } = handlerService(t);
  assert.throws(() => service.update('x_widget', A, { regardingobjectid: { id: C, logical_name: 'x_widget' } }), {
    message: `Entity 'x_widget' With Id = ${C} Does Not Exist`,
  });
});
