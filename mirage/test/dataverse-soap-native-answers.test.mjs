// @test-kind observation: read-only Organization Service captures from a Dataverse developer environment (2026-12-04), one per message; the tables and rows below are invented
// The SOAP answers .NET SDK clients read without a converter: metadata constants, typed FetchXML rows and query messages.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clientCredentialsToken, gateState, startGate } from '../test-sdk/harness.mjs';
import { NS, envelope } from '../lib/dataverse-soap-xml.mjs';

const GADGET = '10000000-0000-4000-8000-000000000001';
const WIDGET = '20000000-0000-4000-8000-000000000001';
const OTHER = '20000000-0000-4000-8000-000000000002';
const FLOW = '30000000-0000-4000-8000-000000000001';
const SOLUTION = '40000000-0000-4000-8000-000000000001';
const EMPTY = '00000000-0000-0000-0000-000000000000';
const esc = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const string = (value) => `<b:value i:type="c:string">${esc(value)}</b:value>`;
const guid = (value) => `<b:value i:type="e:guid">${value}</b:value>`;
const pair = (key, value) =>
  `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</a:KeyValuePairOfstringanyType>`;
const entity = (logical, id, attributes) =>
  `<a:Attributes>${attributes}</a:Attributes><a:EntityState i:nil="true"/><a:FormattedValues/><a:Id>${id}</a:Id>` +
  `<a:KeyAttributes/><a:LogicalName>${logical}</a:LogicalName><a:RelatedEntities/>`;

function fixtureState() {
  const state = gateState();
  state.mappings.widget.fields.owninggroup = { dataverseType: 'uniqueidentifier' };
  state.mappings.widget.fields.iscustomizable = { dataverseType: 'managedproperty' };
  state.tables.widget = [
    { widgetid: WIDGET, name: 'First', quantity: 3, category: 2, owninggroup: OTHER, iscustomizable: true },
    { widgetid: OTHER, name: 'Second', quantity: 4, category: 1, owninggroup: OTHER, iscustomizable: false },
  ];
  state.tables.gadget = [{ gadgetid: GADGET, name: 'Part', widgetid: WIDGET }];
  return state;
}

describe('Organization Service answers as captured', () => {
  let gate, token;
  before(async () => {
    gate = await startGate({ state: fixtureState() });
    token = await clientCredentialsToken(gate);
  });
  after(() => gate?.close());

  const soap = async (operation, body) => {
    const response = await fetch(`${gate.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: `${NS.svc}/IOrganizationService/${operation}`,
      },
      body: envelope(body),
    });
    const text = await response.text();
    assert.equal(response.status, 200, /<faultstring[^>]*>([^<]*)/.exec(text)?.[1]);
    return text;
  };
  const execute = (name, parameters) =>
    soap(
      'Execute',
      `<svc:Execute><svc:request i:type="a:OrganizationRequest"><a:Parameters>${parameters}</a:Parameters><a:RequestId i:nil="true"/>` +
        `<a:RequestName>${name}</a:RequestName></svc:request></svc:Execute>`,
    );
  const fetchRows = (xml) =>
    soap(
      'RetrieveMultiple',
      `<svc:RetrieveMultiple><svc:query i:type="a:FetchExpression"><a:Query>${esc(xml)}</a:Query></svc:query></svc:RetrieveMultiple>`,
    );
  const metadata = async (logical) =>
    execute(
      'RetrieveEntity',
      pair(
        'EntityFilters',
        '<b:value i:type="h:EntityFilters" xmlns:h="http://schemas.microsoft.com/xrm/2011/Metadata">Entity Attributes</b:value>',
      ) +
        pair('LogicalName', string(logical)) +
        pair('MetadataId', guid(EMPTY)) +
        pair('RetrieveAsIfPublished', '<b:value i:type="c:boolean">true</b:value>'),
    );

  it('writes attribute type, format and behavior names as a bare constant value', async () => {
    const text = await metadata('widget');
    assert.match(text, /<(\w+):AttributeTypeName[^>]*><(\w+):Value>StringType<\/\2:Value><\/\1:AttributeTypeName>/);
    assert.doesNotMatch(text, /<\w+:ExtensionData/);
  });

  it('names the derived contract of state and status options', async () => {
    const text = await metadata('widget');
    assert.match(text, /i:type="\w+:StateOptionMetadata"/);
    assert.match(text, /i:type="\w+:StatusOptionMetadata"/);
  });

  it('names and identifies the local choice of every choice column', async () => {
    const text = await metadata('account');
    const sets = text.match(/<(\w+):OptionSet[ >].*?<\/\1:OptionSet>/gs).filter((set) => /:IsGlobal>false</.test(set));
    assert.ok(sets.length > 5);
    for (const set of sets) {
      assert.match(set, /:Name>account_\w+</);
      assert.match(set, /:MetadataId>[0-9a-f-]{36}</);
    }
  });

  it('answers the cluster mode and the customizable flag of standard and platform tables', async () => {
    const flag = async (logical) => {
      const text = await metadata(logical);
      assert.match(text, /:ClusterMode>Local</, logical);
      const table = text.replace(/<(\w+):Attributes>.*<\/\1:Attributes>/s, '');
      const found = /:IsCustomizable[ >].*?:IsCustomizable>/s.exec(table)[0];
      return [/:CanBeChanged>(\w+)</, /:Value>(\w+)</].map((pattern) => pattern.exec(found)[1]);
    };
    assert.deepEqual(await flag('account'), ['false', 'true']);
    assert.deepEqual(await flag('webresource'), ['false', 'false']);
  });

  it('wraps linked and renamed columns in an AliasedValue typed by its own column', async () => {
    const text = await fetchRows(
      '<fetch><entity name="gadget"><attribute name="name" alias="label"/><link-entity name="widget" from="widgetid"' +
        ' to="widgetid" alias="w"><attribute name="category"/><attribute name="owninggroup"/></link-entity></entity></fetch>',
    );
    const aliased = (key) =>
      new RegExp(`<b:key>${key}</b:key><b:value i:type="a:AliasedValue">(.*?)</b:value>`).exec(text)?.[1] ?? '';
    assert.match(aliased('label'), /AttributeLogicalName>name<.*EntityLogicalName>gadget<.*c:string">Part</);
    assert.match(aliased('w.category'), /EntityLogicalName>widget<.*a:OptionSetValue"><a:Value>2</);
    assert.match(aliased('w.owninggroup'), new RegExp(`e:guid">${OTHER}<`));
  });

  it('answers an aggregate as an int in a row without an id', async () => {
    const text = await fetchRows(
      '<fetch aggregate="true"><entity name="widget"><attribute name="widgetid" alias="n" aggregate="count"/></entity></fetch>',
    );
    assert.match(text, /<b:key>n<\/b:key><b:value i:type="a:AliasedValue">.*?c:int">2</);
    assert.match(text, new RegExp(`<a:Id>${EMPTY}</a:Id>`));
  });

  it('types a managed property column as BooleanManagedProperty', async () => {
    const text = await fetchRows(
      `<fetch><entity name="widget"><attribute name="iscustomizable"/><filter><condition attribute="widgetid" operator="eq" value="${WIDGET}"/></filter></entity></fetch>`,
    );
    assert.match(
      text,
      /i:type="a:BooleanManagedProperty"><a:CanBeChanged>true<\/a:CanBeChanged><a:ManagedPropertyLogicalName>iscustomizableanddeletable<\/a:ManagedPropertyLogicalName><a:Value>true</,
    );
  });

  it('reads all attributes of a table with an unreadable column distinctly', async () => {
    const text = await fetchRows('<fetch distinct="true"><entity name="solution"><all-attributes/></entity></fetch>');
    assert.match(text, /<a:EntityName>solution</);
  });

  it('converts FetchXML to a typed QueryExpression and back', async () => {
    const fetchXml =
      '<fetch top="5"><entity name="widget"><attribute name="name"/><filter type="or"><condition attribute="quantity"' +
      ' operator="eq" value="3"/><condition attribute="name" operator="eq" value="Second"/></filter></entity></fetch>';
    const text = await execute('FetchXmlToQueryExpression', pair('FetchXml', string(fetchXml)));
    const query = /<b:key>Query<\/b:key><b:value i:type="a:QueryExpression">(.*?)<\/b:value>/s.exec(text)[1];
    // The single filter is the criteria itself, not a filter inside an And.
    assert.match(query, /<a:Criteria>.*<a:FilterOperator>Or<\/a:FilterOperator><a:Filters><\/a:Filters><\/a:Criteria>/);
    assert.match(query, /<f:anyType i:type="c:int">3</);
    assert.match(query, /<a:TopCount>5</);

    const back = await execute(
      'QueryExpressionToFetchXml',
      pair('Query', `<b:value i:type="a:QueryExpression">${query}</b:value>`),
    );
    const xml = /<b:key>FetchXml<\/b:key><b:value[^>]*>(.*?)<\/b:value>/s.exec(back)[1];
    assert.match(xml, /filter type=(?:"|&quot;)or/);
    assert.match(xml, /attribute name=(?:"|&quot;)name/);
    assert.match(xml, /attribute=(?:"|&quot;)quantity/);
  });

  // @test-kind compatibility: Plugin Trace Viewer sends FetchXML Builder a joined query and accepts the converted result.
  it('converts an aliased outer join with a GUID list and an explicit default order mode', async () => {
    const fetchXml =
      '<fetch distinct="false" useraworderby="false" no-lock="false" top="100" mapping="logical">' +
      '<entity name="widget"><attribute name="owninggroup"/>' +
      '<filter type="and"><condition attribute="owninggroup" operator="in">' +
      `<value>${OTHER}</value><value>{${WIDGET}}</value></condition></filter>` +
      '<order attribute="owninggroup" descending="false"/>' +
      '<link-entity name="gadget" to="widgetid" from="widgetid" link-type="outer" alias="step">' +
      '<attribute name="name"/></link-entity></entity></fetch>';
    const text = await execute('FetchXmlToQueryExpression', pair('FetchXml', string(fetchXml)));
    assert.match(text, /<a:Operator>In<\/a:Operator>/);
    assert.ok(text.includes(`<f:anyType i:type="e:guid">${OTHER}</f:anyType>`));
    assert.ok(text.includes(`<f:anyType i:type="e:guid">${WIDGET}</f:anyType>`));
    assert.match(text, /<a:EntityAlias>step<\/a:EntityAlias><a:JoinOperator>LeftOuter<\/a:JoinOperator>/);
    assert.match(text, /<a:LinkFromEntityName>widget<.*<a:LinkToEntityName>gadget</);
    assert.match(text, /<a:OrderType>Ascending</);
    assert.match(text, /<a:TopCount>100</);
  });

  // @test-kind compatibility: original SDK clients send typed ConditionExpression.Values to QueryExpressionToFetchXml
  it('keeps typed condition values in FetchXML converted from an SDK query', async () => {
    const item = (type, text) => `<f:anyType i:type="${type}">${text}</f:anyType>`;
    const condition = (column, operator, values) =>
      `<a:ConditionExpression><a:AttributeName>${column}</a:AttributeName><a:Operator>${operator}</a:Operator>` +
      `<a:Values>${values}</a:Values></a:ConditionExpression>`;
    const criteria =
      condition('name', 'Equal', item('c:string', 'Typed &amp; original #')) +
      condition('quantity', 'In', item('c:int', 0) + item('c:int', 3)) +
      condition('widgetid', 'Equal', item('e:guid', WIDGET)) +
      condition(
        'ownerid',
        'Equal',
        item('a:EntityReference', `<a:Id>${OTHER}</a:Id><a:LogicalName>team</a:LogicalName>`),
      ) +
      condition('category', 'Equal', item('a:OptionSetValue', '<a:Value>2</a:Value>')) +
      condition('price', 'GreaterThan', item('a:Money', '<a:Value>14.99</a:Value>')) +
      condition('iscustomizable', 'Equal', item('c:boolean', false));
    const query =
      '<a:Criteria><a:Conditions>' + criteria + '</a:Conditions></a:Criteria><a:EntityName>widget</a:EntityName>';
    const back = await execute(
      'QueryExpressionToFetchXml',
      pair('Query', `<b:value i:type="a:QueryExpression">${query}</b:value>`),
    );
    const xml = /<b:key>FetchXml<\/b:key><b:value[^>]*>(.*?)<\/b:value>/s.exec(back)[1].replaceAll('&quot;', '"');
    assert.match(xml, /attribute="name" operator="eq" value="Typed &amp;amp; original #"/);
    assert.match(xml, /&lt;value&gt;0&lt;\/value&gt;&lt;value&gt;3&lt;\/value&gt;/);
    assert.ok(xml.includes(`attribute="widgetid" operator="eq" value="{${WIDGET}}"`), xml);
    assert.ok(xml.includes(`attribute="ownerid" operator="eq" value="{${OTHER}}"`), xml);
    assert.match(xml, /attribute="category" operator="eq" value="2"/);
    assert.match(xml, /attribute="price" operator="gt" value="14\.99"/);
    assert.match(xml, /attribute="iscustomizable" operator="eq" value="0"/);
  });

  it('answers the deprecated ExecuteFetch with a resultset', async () => {
    const text = await execute(
      'ExecuteFetch',
      pair(
        'FetchXml',
        string(`<fetch><entity name="gadget"><attribute name="name"/><attribute name="widgetid"/></entity></fetch>`),
      ),
    );
    const set = /<b:key>FetchXmlResult<\/b:key><b:value[^>]*>(.*?)<\/b:value>/s.exec(text)[1];
    assert.match(set, /^&lt;resultset morerecords=(?:"|&quot;)0/);
    assert.match(set, /&lt;name(?:>|&gt;)Part&lt;\/name/);
    assert.ok(set.includes(`{${WIDGET}}`.toUpperCase()), set);
  });

  it('answers record counts and user privileges as their typed collections', async () => {
    const counts = await execute(
      'RetrieveTotalRecordCount',
      pair('EntityNames', '<b:value i:type="f:ArrayOfstring"><f:string>widget</f:string></b:value>'),
    );
    assert.match(counts, /i:type="x9:EntityRecordCountCollection".*<b:key>widget<\/b:key><b:value>2<\/b:value>/);

    const me = /<b:key>UserId<\/b:key><b:value[^>]*>([^<]+)</.exec(await execute('WhoAmI', ''))[1];
    const privileges = await execute('RetrieveUserPrivileges', pair('UserId', guid(me)));
    assert.match(privileges, /<g:RolePrivilege><g:BusinessUnitId>.*?<g:PrivilegeName>prv\w+</);
  });

  // @test-kind compatibility: the .NET SDK serialises an unset Entity.Id as the empty guid; original XrmToolBox tools set only the primary key attribute
  it('updates the row a primary key attribute names when Entity.Id is empty', async () => {
    const attributes = (id, name) => pair('widgetid', guid(id)) + pair('name', string(name));
    await soap(
      'Update',
      `<svc:Update><svc:entity>${entity('widget', EMPTY, attributes(WIDGET, 'Renamed'))}</svc:entity></svc:Update>`,
    );
    const rows = entity('widget', EMPTY, attributes(OTHER, 'Bulk'));
    await execute(
      'UpdateMultiple',
      pair(
        'Targets',
        `<b:value i:type="a:EntityCollection"><a:Entities><a:Entity>${rows}</a:Entity></a:Entities><a:EntityName>widget</a:EntityName></b:value>`,
      ),
    );
    assert.deepEqual(
      gate.store.tableRows('widget').map((row) => row.name),
      ['Renamed', 'Bulk'],
    );
  });

  // @test-kind contract: a flow created as a record is a solution component before any Solution import names it
  it('adds a component that exists only as a record to a solution', async () => {
    await gate.store.transact(() => {
      const publisher = gate.store.tableRows('publisher')[0]?.publisherid ?? null;
      gate.store.state.tables.solution.push({
        solutionid: SOLUTION,
        uniquename: 'sample',
        friendlyname: 'Sample',
        version: '1.0',
        ismanaged: false,
        publisherid: publisher,
      });
      (gate.store.state.tables.workflow ??= []).push({ workflowid: FLOW, name: 'Flow', category: 5, type: 1 });
    });
    await execute(
      'AddSolutionComponent',
      pair('ComponentId', guid(FLOW)) +
        pair('ComponentType', '<b:value i:type="c:int">29</b:value>') +
        pair('SolutionUniqueName', string('sample')) +
        pair('AddRequiredComponents', '<b:value i:type="c:boolean">false</b:value>'),
    );
    const row = gate.store.tableRows('solutioncomponent').find((item) => item.objectid === FLOW);
    assert.equal(row?.solutionid, SOLUTION);
  });
});
