// @test-kind compatibility: the Web API requests Power Platform ToolBox sends for its tools (PowerPlatformToolBox/desktop-app f59cbca, src/main/managers/dataverseManager.ts and authManager.ts), answered by the documented contracts: OData 4.01 URL conventions (property paths) and Microsoft Learn's EntityMetadata, SecurityPrivilegeMetadata and ImportSolution references.
// PPTB builds every request itself (no SDK): the same headers on every call, Prefer always starting with
// return=representation, entity set names guessed from logical names and metadata paths from a fixed list. These tests
// replay those shapes; they do not prove a hosted environment answers the same way.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startGate, clientCredentialsToken } from '../test-sdk/harness.mjs';
import { privilegeId } from '../lib/dataverse-security.mjs';

// dataverseManager.ts makeHttpRequest: the headers of every Web API call.
const pptbHeaders = (token, body, prefer = []) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/json',
  'OData-MaxVersion': '4.0',
  'OData-Version': '4.0',
  'Content-Type': 'application/json; charset=utf-8',
  Prefer: ['return=representation', ...prefer].join(','),
  'Content-Length': String(body ? Buffer.byteLength(body) : 0),
});
// ENTITY_RELATED_METADATA_BASE_PATHS (src/common/types/dataverse.ts): the segments getEntityRelatedMetadata accepts.
const RELATED_PATHS = [
  'Attributes',
  'Keys',
  'ManyToOneRelationships',
  'OneToManyRelationships',
  'ManyToManyRelationships',
  'Privileges',
];
const PRIVILEGE_TYPES = ['Create', 'Read', 'Write', 'Delete', 'Assign', 'Share', 'Append', 'AppendTo'];

describe('Power Platform ToolBox request shapes', () => {
  let gate, token;
  before(async () => {
    gate = await startGate();
    token = await clientCredentialsToken(gate);
  });
  after(() => gate?.close());

  const call = async (path, { method = 'GET', body, prefer } = {}) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const response = await fetch(`${gate.origin}/api/data/v9.2/${path}`, {
      method,
      headers: pptbHeaders(token, text, prefer),
      body: text,
    });
    const raw = await response.text();
    return { status: response.status, headers: response.headers, body: raw ? JSON.parse(raw) : {} };
  };

  it('answers the WhoAmI check PPTB makes on connect with a UserId', async () => {
    // authManager.ts validateEnvironmentAccess: only Authorization, Accept and the OData version headers.
    const response = await fetch(`${gate.origin}/api/data/v9.2/WhoAmI`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'OData-MaxVersion': '4.0',
        'OData-Version': '4.0',
      },
    });
    assert.equal(response.status, 200);
    assert.match((await response.json()).UserId, /^[0-9a-f-]{36}$/);
  });

  it('serves every metadata segment getEntityRelatedMetadata accepts, Privileges included', async () => {
    for (const segment of RELATED_PATHS) {
      const { status, body } = await call(`EntityDefinitions(LogicalName='widget')/${segment}`);
      assert.equal(status, 200, segment);
      assert.ok(Array.isArray(body.value), segment);
    }
  });

  it('writes a user-owned table privileges with their names, rights and the ids of the privilege rows', async () => {
    const { status, body } = await call(`EntityDefinitions(LogicalName='widget')?$select=LogicalName,Privileges`);
    assert.equal(status, 200);
    const privileges = body.Privileges;
    assert.deepEqual(privileges.map((item) => item.PrivilegeType).sort(), [...PRIVILEGE_TYPES].sort());
    const read = privileges.find((item) => item.PrivilegeType === 'Read');
    assert.equal(read.Name, 'prvReadWidget');
    assert.deepEqual(
      [read.CanBeBasic, read.CanBeLocal, read.CanBeDeep, read.CanBeGlobal],
      [true, true, true, true],
      'a user-owned table takes every depth',
    );
    const rows = await call(`privileges?$select=privilegeid,name&$filter=name eq 'prvReadWidget'`);
    assert.equal(rows.body.value[0].privilegeid, read.PrivilegeId);

    // The property path and its context, which takes no query option (live open26 privileges.*), and the same list in the
    // select-less definition.
    const path = await call(`EntityDefinitions(LogicalName='widget')/Privileges`);
    assert.match(path.body['@odata.context'], /\$metadata#EntityDefinitions\('widget'\)\/Privileges$/);
    assert.deepEqual(path.body.value, privileges);
    const selected = await call(`EntityDefinitions(LogicalName='widget')/Privileges?$select=Name`);
    assert.equal(selected.status, 400);
    assert.equal(selected.body.error.message, 'query parameters not supported on complex type.');
    assert.deepEqual((await call(`EntityDefinitions(LogicalName='widget')`)).body.Privileges, privileges);
    const listed = (await call('EntityDefinitions')).body.value.find((item) => item.LogicalName === 'widget');
    assert.deepEqual(listed.Privileges, privileges);
  });

  it('refuses a keyed or deeper Privileges path, and an unknown table', async () => {
    // A key after a list of values is a fault of the query syntax (live open27 path.023), and nothing but $count and
    // $value may follow the list (live open43 below.*.Options/Label, below.*.DisplayName/LocalizedLabels/Nothing).
    assert.equal((await call(`EntityDefinitions(LogicalName='widget')/Privileges(1)`)).status, 400);
    const deeper = await call(`EntityDefinitions(LogicalName='widget')/Privileges/Name`);
    assert.equal(deeper.status, 400);
    assert.match(
      deeper.body.error.message,
      /^The request URI is not valid\. Since the segment 'Privileges' refers to a collection,/,
    );
    assert.equal((await call(`EntityDefinitions(LogicalName='nosuchtable')/Privileges`)).status, 404);
  });

  it('keeps the organization-owned rights of a standard table', async () => {
    const { body } = await call(`EntityDefinitions(LogicalName='organization')/Privileges`);
    assert.ok(body.value.length > 0);
    assert.ok(body.value.every((item) => !['Assign', 'Share'].includes(item.PrivilegeType)));
    assert.ok(body.value.every((item) => item.CanBeBasic === false));
  });

  it('creates with Prefer return=representation and reads back through a FetchXML query with annotations', async () => {
    const created = await call('widgets', { method: 'POST', body: { name: 'Toolbox widget', quantity: 3 } });
    assert.equal(created.status, 201);
    const id = created.body.widgetid;
    assert.match(id, /^[0-9a-f-]{36}$/);
    const fetchXml = `<fetch><entity name="widget"><attribute name="name"/><attribute name="quantity"/><filter><condition attribute="widgetid" operator="eq" value="${id}"/></filter></entity></fetch>`;
    const found = await call(`widgets?fetchXml=${encodeURIComponent(fetchXml)}`, {
      prefer: ['odata.include-annotations="*"'],
    });
    assert.equal(found.status, 200);
    assert.equal(found.body.value[0].name, 'Toolbox widget');
    assert.equal(found.body.value[0]['quantity@OData.Community.Display.V1.FormattedValue'], '3');
    assert.equal((await call(`widgets(${id})`, { method: 'DELETE' })).status, 204);
  });

  it('downloads $metadata with the gzip Accept-Encoding PPTB sends', async () => {
    const response = await fetch(`${gate.origin}/api/data/v9.2/$metadata`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/xml', 'Accept-Encoding': 'gzip, deflate' },
    });
    assert.equal(response.status, 200);
    // fetch decodes a gzip or deflate body, as PPTB decompresses it.
    assert.match(await response.text(), /<edmx:Edmx /);
  });

  it('imports a solution with the ImportJobId PPTB passes and stamps the importjob row it polls', async () => {
    const publisher = await call('publishers', {
      method: 'POST',
      body: {
        uniquename: 'toolboxpub',
        friendlyname: 'Toolbox publisher',
        customizationprefix: 'tbx',
        customizationoptionvalueprefix: 10000,
      },
    });
    assert.equal(publisher.status, 201);
    const solution = await call('solutions', {
      method: 'POST',
      body: {
        uniquename: 'ToolboxInvented',
        friendlyname: 'Toolbox invented',
        version: '1.0.0.0',
        'publisherid@odata.bind': `/publishers(${publisher.body.publisherid})`,
      },
    });
    assert.equal(solution.status, 201);
    const exported = await call('ExportSolution', {
      method: 'POST',
      body: { SolutionName: 'ToolboxInvented', Managed: false },
    });
    assert.equal(exported.status, 200);

    const importJobId = randomUUID();
    // dataverseManager.ts deploySolution: ImportSolution with these parameters; the action answers 204 without a body.
    const imported = await call('ImportSolution', {
      method: 'POST',
      body: {
        CustomizationFile: exported.body.ExportSolutionFile,
        PublishWorkflows: false,
        OverwriteUnmanagedCustomizations: false,
        ImportJobId: importJobId,
      },
    });
    assert.equal(imported.status, 204);
    // getImportJobStatus: retrieve('importjob', id, [...]) with PPTB's guessed set name importjobs.
    const job = await call(
      `importjobs(${importJobId})?$select=importjobid,progress,completedon,startedon,data,solutionname,createdon,modifiedon`,
    );
    assert.equal(job.status, 200);
    assert.equal(job.body.importjobid, importJobId);
    assert.equal(job.body.progress, 100);
    assert.equal(job.body.solutionname, 'ToolboxInvented');
    for (const column of ['startedon', 'completedon', 'createdon', 'modifiedon'])
      assert.match(String(job.body[column]), /^\d{4}-\d{2}-\d{2}T/, column);
  });
});

// The metadata writes behind PPTB's createEntityDefinition, createAttribute, createRelationship, createGlobalOptionSet,
// updateRelationship and deleteRelationship, on a table made through the API.
describe('Power Platform ToolBox metadata writes', () => {
  let gate, token;
  const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
  before(async () => {
    gate = await startGate();
    token = await clientCredentialsToken(gate);
  });
  after(() => gate?.close());
  const callAt = async (target, path, { method = 'GET', body, prefer, headers = {} } = {}) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const response = await fetch(`${target.gate.origin}/api/data/v9.2/${path}`, {
      method,
      headers: { ...pptbHeaders(target.token, text, prefer), ...headers },
      body: text,
    });
    const raw = await response.text();
    return { status: response.status, headers: response.headers, body: raw ? JSON.parse(raw) : {} };
  };
  const call = (path, options) => callAt({ gate, token }, path, options);
  const ok = async (path, options) => {
    const result = await call(path, options);
    assert.ok(
      result.status < 300,
      `${options?.method ?? 'GET'} ${path}: ${result.status} ${JSON.stringify(result.body)}`,
    );
    return result;
  };
  const levelSet = async () =>
    `/GlobalOptionSetDefinitions(${(await ok("GlobalOptionSetDefinitions(Name='tbx_level')?$select=MetadataId")).body.MetadataId})`;
  const entityIdOf = (headers) => /\(([0-9a-f-]{36})\)$/i.exec(headers.get('odata-entityid'))[1];

  before(async () => {
    await ok('GlobalOptionSetDefinitions', {
      method: 'POST',
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.OptionSetMetadata',
        Name: 'tbx_level',
        DisplayName: label('Level'),
        OptionSetType: 'Picklist',
        IsGlobal: true,
        Options: [
          { Value: 100, Label: label('Low') },
          { Value: 200, Label: label('High') },
        ],
      },
    });
    await ok('EntityDefinitions', {
      method: 'POST',
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
        SchemaName: 'tbx_project',
        DisplayName: label('Project'),
        DisplayCollectionName: label('Projects'),
        OwnershipType: 'UserOwned',
        HasActivities: false,
        HasNotes: false,
        IsActivity: false,
        Attributes: [
          {
            '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
            SchemaName: 'tbx_name',
            IsPrimaryName: true,
            MaxLength: 100,
            DisplayName: label('Name'),
            RequiredLevel: { Value: 'None' },
          },
        ],
      },
    });
    await ok(`EntityDefinitions(LogicalName='tbx_project')/Attributes`, {
      method: 'POST',
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.PicklistAttributeMetadata',
        SchemaName: 'tbx_stage',
        DisplayName: label('Stage'),
        RequiredLevel: { Value: 'None' },
        OptionSet: {
          '@odata.type': 'Microsoft.Dynamics.CRM.OptionSetMetadata',
          IsGlobal: false,
          OptionSetType: 'Picklist',
          Options: [
            { Value: 1, Label: label('Draft') },
            { Value: 2, Label: label('Live') },
          ],
        },
      },
    });
    await ok(`EntityDefinitions(LogicalName='tbx_project')/Attributes`, {
      method: 'POST',
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.PicklistAttributeMetadata',
        SchemaName: 'tbx_level',
        DisplayName: label('Level'),
        RequiredLevel: { Value: 'None' },
        // Bound by MetadataId, the form the service reads (live cov2-operations-defs 1797636574826 def-create-picklist-bound-to-global-choice: a Name key answers 500).
        'GlobalOptionSet@odata.bind': await levelSet(),
      },
    });
  });

  it('writes the formatted value of choice columns made through the API, local and global, in reads and FetchXML', async () => {
    const created = await ok('tbx_projects', {
      method: 'POST',
      body: { tbx_name: 'Alpha', tbx_stage: 2, tbx_level: 200 },
    });
    const id = created.body.tbx_projectid;
    const formatted = '@OData.Community.Display.V1.FormattedValue';
    const read = await ok(`tbx_projects(${id})?$select=tbx_stage,tbx_level`, {
      prefer: ['odata.include-annotations="*"'],
    });
    assert.equal(read.body[`tbx_stage${formatted}`], 'Live');
    assert.equal(read.body[`tbx_level${formatted}`], 'High');
    const fetchXml = `<fetch><entity name="tbx_project"><attribute name="tbx_stage"/><attribute name="tbx_level"/><filter><condition attribute="tbx_projectid" operator="eq" value="${id}"/></filter></entity></fetch>`;
    const fetched = await ok(`tbx_projects?fetchXml=${encodeURIComponent(fetchXml)}`, {
      prefer: ['odata.include-annotations="*"'],
    });
    assert.equal(fetched.body.value[0][`tbx_stage${formatted}`], 'Live');
    assert.equal(fetched.body.value[0][`tbx_level${formatted}`], 'High');

    // InsertOptionValue on the local column is read back as the next label.
    await ok('InsertOptionValue', {
      method: 'POST',
      body: { EntityLogicalName: 'tbx_project', AttributeLogicalName: 'tbx_stage', Value: 3, Label: label('Closed') },
    });
    await ok(`tbx_projects(${id})`, { method: 'PATCH', body: { tbx_stage: 3 } });
    const updated = await ok(`tbx_projects(${id})?$select=tbx_stage`, { prefer: ['odata.include-annotations="*"'] });
    assert.equal(updated.body[`tbx_stage${formatted}`], 'Closed');
  });

  // @test-kind observation: the recorded native ImportSolution with an empty payload names ImportJobId among the required parameters, so the import sends one
  it('writes the formatted value of choice columns that a Solution import brings, local and global', async () => {
    const publisher = await ok('publishers', {
      method: 'POST',
      body: {
        uniquename: 'tbxchoicepub',
        friendlyname: 'Toolbox choice publisher',
        customizationprefix: 'tbx',
        customizationoptionvalueprefix: 10001,
      },
    });
    await ok('solutions', {
      method: 'POST',
      body: {
        uniquename: 'ToolboxChoices',
        friendlyname: 'Toolbox choices',
        version: '1.0.0.0',
        'publisherid@odata.bind': `/publishers(${publisher.body.publisherid})`,
      },
    });
    // PPTB's createEntityDefinition and createAttribute pass the solution as MSCRM.SolutionUniqueName.
    const inSolution = { 'MSCRM.SolutionUniqueName': 'ToolboxChoices' };
    await ok('EntityDefinitions', {
      method: 'POST',
      headers: inSolution,
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.EntityMetadata',
        SchemaName: 'tbx_ticket',
        DisplayName: label('Ticket'),
        DisplayCollectionName: label('Tickets'),
        OwnershipType: 'UserOwned',
        HasActivities: false,
        HasNotes: false,
        IsActivity: false,
        Attributes: [
          {
            '@odata.type': 'Microsoft.Dynamics.CRM.StringAttributeMetadata',
            SchemaName: 'tbx_name',
            IsPrimaryName: true,
            MaxLength: 100,
            DisplayName: label('Name'),
            RequiredLevel: { Value: 'None' },
          },
        ],
      },
    });
    await ok(`EntityDefinitions(LogicalName='tbx_ticket')/Attributes`, {
      method: 'POST',
      headers: inSolution,
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.PicklistAttributeMetadata',
        SchemaName: 'tbx_state',
        DisplayName: label('State'),
        RequiredLevel: { Value: 'None' },
        OptionSet: {
          '@odata.type': 'Microsoft.Dynamics.CRM.OptionSetMetadata',
          IsGlobal: false,
          OptionSetType: 'Picklist',
          Options: [
            { Value: 1, Label: label('Open') },
            { Value: 2, Label: label('Resolved') },
          ],
        },
      },
    });
    await ok(`EntityDefinitions(LogicalName='tbx_ticket')/Attributes`, {
      method: 'POST',
      headers: inSolution,
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.PicklistAttributeMetadata',
        SchemaName: 'tbx_priority',
        DisplayName: label('Priority'),
        RequiredLevel: { Value: 'None' },
        // Bound by MetadataId, the form the service reads (live cov2-operations-defs 1797636574826 def-create-picklist-bound-to-global-choice: a Name key answers 500).
        'GlobalOptionSet@odata.bind': await levelSet(),
      },
    });
    // The global set is a component of its own (type 9); without it the import misses a dependency.
    const level = await ok("GlobalOptionSetDefinitions(Name='tbx_level')?$select=MetadataId");
    await ok('AddSolutionComponent', {
      method: 'POST',
      body: {
        ComponentId: level.body.MetadataId,
        ComponentType: 9,
        SolutionUniqueName: 'ToolboxChoices',
        AddRequiredComponents: false,
      },
    });
    const exported = await ok('ExportSolution', {
      method: 'POST',
      body: { SolutionName: 'ToolboxChoices', Managed: false },
    });

    const target = { gate: await startGate() };
    after(() => target.gate.close());
    target.token = await clientCredentialsToken(target.gate);
    const imported = await callAt(target, 'ImportSolution', {
      method: 'POST',
      body: {
        CustomizationFile: exported.body.ExportSolutionFile,
        PublishWorkflows: false,
        OverwriteUnmanagedCustomizations: false,
        ImportJobId: '7b7b7b7b-0000-4000-8000-000000000001',
      },
    });
    assert.equal(imported.status, 204, JSON.stringify(imported.body));
    const created = await callAt(target, 'tbx_tickets', {
      method: 'POST',
      body: { tbx_name: 'Imported', tbx_state: 2, tbx_priority: 100 },
      prefer: ['odata.include-annotations="*"'],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const formatted = '@OData.Community.Display.V1.FormattedValue';
    assert.equal(created.body[`tbx_state${formatted}`], 'Resolved');
    assert.equal(created.body[`tbx_priority${formatted}`], 'Low');
    const read = await callAt(target, `tbx_tickets(${created.body.tbx_ticketid})?$select=tbx_state,tbx_priority`, {
      prefer: ['odata.include-annotations="*"'],
    });
    assert.equal(read.body[`tbx_state${formatted}`], 'Resolved');
    assert.equal(read.body[`tbx_priority${formatted}`], 'Low');
  });

  it('reads, updates and deletes RelationshipDefinitions by MetadataId and by the SchemaName key', async () => {
    const oneToMany = await ok('RelationshipDefinitions', {
      method: 'POST',
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata',
        SchemaName: 'tbx_widget_x_project',
        ReferencedEntity: 'widget',
        ReferencedAttribute: 'widgetid',
        ReferencingEntity: 'tbx_project',
        Lookup: {
          '@odata.type': 'Microsoft.Dynamics.CRM.LookupAttributeMetadata',
          SchemaName: 'tbx_widgetid',
          DisplayName: label('Widget'),
          RequiredLevel: { Value: 'None' },
        },
      },
    });
    const id = entityIdOf(oneToMany.headers);
    for (const key of [id, "SchemaName='tbx_widget_x_project'"]) {
      const plain = await ok(`RelationshipDefinitions(${key})?$select=SchemaName`);
      assert.equal(plain.body.SchemaName, 'tbx_widget_x_project', key);
      assert.equal(plain.body.MetadataId, id, key);
      const cast = await ok(
        `RelationshipDefinitions(${key})/Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata?$select=SchemaName,ReferencingEntity`,
      );
      assert.equal(cast.body.ReferencingEntity, 'tbx_project', key);
    }
    // A cast to the other relationship type is not this relationship.
    assert.equal(
      (await call(`RelationshipDefinitions(${id})/Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata`)).status,
      404,
    );

    const definition = (await ok(`RelationshipDefinitions(${id})/Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata`))
      .body;
    definition.CascadeConfiguration = { ...definition.CascadeConfiguration, Delete: 'Cascade' };
    await ok("RelationshipDefinitions(SchemaName='tbx_widget_x_project')", { method: 'PUT', body: definition });
    const updated = await ok(
      `RelationshipDefinitions(SchemaName='tbx_widget_x_project')/Microsoft.Dynamics.CRM.OneToManyRelationshipMetadata?$select=CascadeConfiguration`,
    );
    assert.equal(updated.body.CascadeConfiguration.Delete, 'Cascade');

    assert.equal(
      (await call("RelationshipDefinitions(SchemaName='tbx_widget_x_project')", { method: 'DELETE' })).status,
      204,
    );
    assert.equal((await call(`RelationshipDefinitions(${id})`)).status, 404);
    assert.equal((await call("RelationshipDefinitions(SchemaName='tbx_nosuch')", { method: 'DELETE' })).status, 404);
  });

  // @test-kind observation: online-behaviour-parity list-bh-notelinks facts and facts2 (2026-12-25): the definitions of many-to-many tables list no privilege.
  it('lets System Administrator read through the intersect of an N:N made through the API, which has no privileges', async () => {
    await ok('RelationshipDefinitions', {
      method: 'POST',
      body: {
        '@odata.type': 'Microsoft.Dynamics.CRM.ManyToManyRelationshipMetadata',
        SchemaName: 'tbx_project_gadget',
        Entity1LogicalName: 'tbx_project',
        Entity2LogicalName: 'gadget',
        IntersectEntityName: 'tbx_project_gadget',
      },
    });
    const project = (await ok('tbx_projects', { method: 'POST', body: { tbx_name: 'Linked' } })).body.tbx_projectid;
    const gadget = (await ok('gadgets', { method: 'POST', body: { name: 'Gear' } })).body.gadgetid;
    await ok(`tbx_projects(${project})/tbx_project_gadget/$ref`, {
      method: 'POST',
      body: { '@odata.id': `${gate.origin}/api/data/v9.2/gadgets(${gadget})` },
    });
    const fetchXml = `<fetch><entity name="tbx_project"><attribute name="tbx_name"/><filter><condition attribute="tbx_projectid" operator="eq" value="${project}"/></filter><link-entity name="tbx_project_gadget" from="tbx_projectid" to="tbx_projectid" intersect="true"><link-entity name="gadget" from="gadgetid" to="gadgetid" alias="g"><attribute name="name"/></link-entity></link-entity></entity></fetch>`;
    const linked = await ok(`tbx_projects?fetchXml=${encodeURIComponent(fetchXml)}`);
    assert.deepEqual(
      linked.body.value.map((row) => row['g.name']),
      ['Gear'],
    );

    const own = async () =>
      (await ok("privileges?$select=name&$filter=contains(name,'tbx_project_gadget')")).body.value.length;
    assert.equal(await own(), 0);

    // A state of an earlier release has them; they go with the relationship.
    const { store } = gate;
    await store.transact(() => {
      const { privilege, roleprivileges } = store.state.tables;
      const [row] = privilege;
      const privilegeid = privilegeId(
        store.state.tables.organization[0].organizationid,
        'prvReadtbx_project_gadget',
        store,
      );
      privilege.push({ ...row, privilegeid, name: 'prvReadtbx_project_gadget' });
      roleprivileges.push({
        ...roleprivileges[0],
        roleprivilegeid: '99999999-0000-4000-8000-000000000001',
        privilegeid: { id: privilegeid, logical_name: 'privilege' },
      });
    });
    assert.equal(await own(), 1);
    await ok("RelationshipDefinitions(SchemaName='tbx_project_gadget')", { method: 'DELETE' });
    assert.equal(await own(), 0);
    assert.ok(!store.state.tables.roleprivileges.some((row) => row.roleprivilegeid.startsWith('99999999-')));
  });
});
