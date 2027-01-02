// @test-kind contract: PP-API-006 compares the literal Web API requests of page code with the field lists of an invented site.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeProject } from '../lense/analysis/index.mjs';
import { analysisFindingLines, analyzeConfigured, printAnalysisCoverage } from '../lense/commands/analyze.mjs';
import { settingsProfile } from '../lense/analysis/settings-profile.mjs';
import { resolveDeploymentProfiles } from '../mirage/lib/deployment-profiles.mjs';
import { webApiPolicy } from '../mirage/lib/webapi-policy.mjs';

const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const SETTINGS = {
  'Webapi/x_order/enabled': 'true',
  'Webapi/x_order/fields': 'x_orderid,x_name,x_region,_x_region_value,x_Region,x_status',
  'Webapi/x_customer/fields': 'x_customerid,x_name',
  'Webapi/x_line/enabled': 'true',
  'Webapi/x_line/fields': 'x_lineid,x_name',
  'Webapi/x_open/enabled': 'true',
  'Webapi/x_open/fields': '*',
  'Webapi/x_closed/enabled': 'false',
  'Webapi/x_closed/fields': 'x_name',
  'Webapi/x_view/enabled': 'true',
  'Webapi/x_view/fields': 'x_name',
  'Webapi/x_view/UseFieldsFromView': 'true',
};
/** The list of orders holds a lookup by its logical name only, which enables no read of its _value. */
const LOGICAL = { ...SETTINGS, 'Webapi/x_order/fields': 'x_orderid,x_customer' };
const relationship = (name, from, column, navigation, to) =>
  `<EntityRelationship Name="${name}"><EntityRelationshipType>OneToMany</EntityRelationshipType><ReferencingEntityName>${from}</ReferencingEntityName><ReferencedEntityName>${to}</ReferencedEntityName><ReferencingAttributeName>${column}</ReferencingAttributeName><EntityRelationshipRoles><EntityRelationshipRole><NavigationPropertyName>${navigation}</NavigationPropertyName><RelationshipRoleType>1</RelationshipRoleType></EntityRelationshipRole></EntityRelationshipRoles></EntityRelationship>`;
const SOLUTION = `<ImportExportXml><Entities><Entity><Name>x_order</Name><EntityInfo><entity Name="x_order"><attributes><attribute PhysicalName="x_lastname"><Type>nvarchar</Type></attribute></attributes><EntitySetName>x_orders</EntitySetName></entity></EntityInfo></Entity></Entities><EntityRelationships>${relationship('x_order_customer', 'x_order', 'x_customer', 'x_Customer', 'x_customer')}${relationship('x_order_line', 'x_line', 'x_order', 'x_Order', 'x_order')}</EntityRelationships></ImportExportXml>`;

function site(t, files, settings = SETTINGS) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'paq-webapi-fields-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = Object.entries(settings).map(
    ([name, value], index) =>
      `- adx_name: ${name}\n  adx_sitesettingid: ${id(index + 1)}\n  adx_value: ${JSON.stringify(value)}\n`,
  );
  const all = {
    'portal/website.yml': `adx_name: Orders\nadx_websiteid: ${id(100)}\n`,
    'portal/sitesetting.yml': rows.join(''),
    'solution/customizations.xml': SOLUTION,
    ...files,
  };
  for (const [name, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

const SCRIPT = 'portal/web-files/orders.js';
function analyse(root, profile = null) {
  const report = analyzeProject(undefined, {
    failOn: 'none',
    sourceRoots: [
      { path: path.join(root, 'portal'), id: 'portal', kind: 'portal' },
      { path: path.join(root, 'solution'), id: 'solution', kind: 'solution' },
    ],
    settingsProfile: profile,
  });
  const findings = report.findings.filter(({ ruleId }) => ruleId === 'PP-API-006');
  return { findings, coverage: report.coverage.webApiFields, report };
}
const script = (t, text, settings) => analyse(site(t, { [SCRIPT]: text }, settings));
const columns = ({ message }) => /column: (.*?); setting/.exec(message)[1];

test('a request names GET where its call reads by default, and no method where that is not certain', (t) => {
  const url = "'/_api/x_orders?$select=x_total'";
  const methods = (code) => script(t, code).findings[0].requests[0].methods;
  for (const code of [
    `$.ajax({ url: ${url} });`,
    `jQuery.ajax({ url: ${url}, headers: { accept: 'application/json' }, success: show });`,
    `$.ajax(${url});`,
    `$.ajax(${url}, { dataType: 'json' });`,
    `$.get(${url});`,
    `$.getJSON(${url}, show);`,
    `fetch(${url});`,
    `window.fetch(${url}, { headers: {} });`,
    `const address = ${url}; $.ajax({ url: address });`,
  ])
    assert.deepEqual(methods(code), ['GET'], code);
  for (const code of [
    `send(${url});`,
    `webapi.safeAjax({ url: ${url} });`,
    `$.ajax({ url: ${url}, type: method });`,
    `$.ajax({ url: ${url}, ...options });`,
    `$.ajax({ url: ${url}, [name]: 'PATCH' });`,
    `fetch(${url}, options);`,
    `const request = { url: ${url} };`,
  ])
    assert.deepEqual(methods(code), [], code);
  assert.deepEqual(methods(`$.ajax({ url: ${url}, type: 'DELETE' });`), ['DELETE']);
  // What is compared stays as it was: without a query, a call that states no method is not judged.
  const { findings, coverage } = script(t, "$.ajax({ url: '/_api/x_orders(' + id + ')' });", LOGICAL);
  assert.deepEqual([findings.length, coverage.reasons['method-not-known']], [0, 1]);
});

const READ = [
  ['$select', "fetch('/_api/x_orders?$select=x_name,x_total')", 'x_total ($select)'],
  [
    '$filter',
    "fetch('/_api/x_orders?$select=x_name&$filter=x_total gt 5 and x_name eq \\'x_other\\'')",
    'x_total ($filter)',
  ],
  ['a $filter function', "fetch(`/_api/x_orders?$filter=contains(x_note,'${text}')`)", 'x_note ($filter)'],
  ['$orderby', "fetch('/_api/x_orders?$orderby=createdon desc,x_name')", 'createdon ($orderby)'],
  [
    'a lookup listed by its logical name',
    "fetch('/_api/x_orders?$select=_x_customer_value')",
    '_x_customer_value ($select)',
    LOGICAL,
  ],
  ['nested $select', "fetch('/_api/x_orders?$expand=x_Customer($select=x_name,x_phone)')", 'x_phone ($select)'],
  ['a path in $filter', "fetch('/_api/x_orders?$filter=x_Customer/x_phone eq 1')", 'x_phone ($filter)'],
  [
    'a read without $select',
    "$.ajax({ type: 'GET', url: '/_api/x_orders(' + id + ')' })",
    '_x_customer_value (a read without $select)',
    LOGICAL,
  ],
  [
    'FetchXML',
    'fetch(`/_api/x_orders?fetchXml=<fetch><entity name="x_order"><attribute name="x_name"/><order attribute="createdon"/><filter><condition attribute="x_code" operator="eq" value="1"/></filter></entity></fetch>`)',
    'createdon (fetchXml), x_code (fetchXml)',
  ],
];
for (const [name, source, expected, settings] of READ)
  test(`a read names an unlisted column: ${name}`, (t) => {
    const { findings, coverage } = script(t, `\n${source};\n`, settings);
    assert.deepEqual(findings.map(columns), [expected]);
    assert.equal(findings[0].line, 2);
    assert.match(findings[0].file, /web-files\/orders\.js$/);
    assert.equal(coverage.requests, 1);
  });

const WRITE = [
  [
    'an object in the call',
    "webapi.safeAjax({ type: 'POST', url: '/_api/x_orders', data: JSON.stringify({ x_name: 'a', 'x_total': 1 }) });",
    'x_total (body)',
  ],
  [
    'fetch with options',
    "fetch('/_api/x_orders(' + id + ')', { method: 'PATCH', body: JSON.stringify({ x_total: 1 }) });",
    'x_total (body)',
  ],
  [
    'a client method and variables',
    "const url = `/_api/x_orders(${id})`; const row = { x_name: 'a' }; row.x_total = 1; row['x_Owner@odata.bind'] = `/contacts(${c})`; Client.Send(Client._patch, url, row, done);",
    'x_total (body), x_Owner (body)',
  ],
  [
    'constants for the table and the name',
    "const table = 'x_order'; const column = 'x_Owner'; function save(id) { const row = {}; row[`${column}@odata.bind`] = '/contacts(1)'; Client.Send('POST', `/_api/${table}s`, row); }",
    'x_Owner (body)',
  ],
  ['a helper of the site', "service.createRow('/_api/x_orders', { x_name: 'a', x_total: 2 });", 'x_total (body)'],
  [
    'a link',
    "Client.Send(Client._post, `/_api/x_orders(${id})/x_order_part/$ref`, { '@odata.id': `/_api/x_parts(${p})` });",
    { relationships: ['x_order_part'] },
  ],
  [
    'a column of its own',
    "$.ajax({ type: 'PUT', url: `/_api/x_orders(${id})/x_photo`, data: JSON.stringify({ value: v }) });",
    'x_photo (body)',
  ],
];
for (const [name, source, expected] of WRITE)
  test(`a write sends an unlisted column: ${name}`, (t) => {
    const { findings } = script(t, source);
    if (typeof expected === 'string') assert.deepEqual(findings.map(columns), [expected]);
    else {
      assert.deepEqual([findings[0].columns, findings[0].relationships], [[], expected.relationships]);
      assert.match(findings[0].message, /Table: x_order; relationship: x_order_part \(\$ref\); setting/);
    }
  });

test('each branch sends its own columns', (t) => {
  const source = `function save(kind, row) {
    const body = {};
    let url;
    if (kind === 1) { body.x_total = 1; url = '/_api/x_orders'; }
    else if (kind === 2) { body.x_amount = 1; url = '/_api/x_lines'; }
    else { url = ''; }
    Client.Send(Client._post, url, body);
  }`;
  const found = script(t, source).findings.map(({ message }) => /Table: (\w+); column: (\w+)/.exec(message).slice(1));
  assert.deepEqual(found, [
    ['x_order', 'x_total'],
    ['x_line', 'x_amount'],
  ]);
});

const FINE = [
  ['listed columns', "fetch('/_api/x_orders?$select=x_name,_x_region_value&$filter=x_status eq 1&$orderby=x_name')"],
  ['a lookup by the name its _value lists', "fetch('/_api/x_orders?$filter=x_region ne null')"],
  ['a bind listed as sent', "Client.Send('POST', '/_api/x_orders', { 'x_Region@odata.bind': '/x_regions(1)' })"],
  ['every column listed', "fetch('/_api/x_opens?$select=x_any')"],
  ['a table that is not enabled', "fetch('/_api/x_closeds?$select=x_any')"],
  ['columns of a view', "fetch('/_api/x_views?$select=x_any')"],
  ['a comment', "// fetch('/_api/x_orders?$select=x_total')\n/* fetch('/_api/x_orders?$select=x_total') */"],
  [
    'the address of a record',
    "Client.Send('POST', '/_api/x_lines', { x_name: 'a', '@odata.id': '/_api/x_orders(1)' })",
  ],
  ['a string in a filter', "fetch(`/_api/x_orders?$filter=x_name eq 'x_total eq 1'`)"],
  ['another service', "fetch('/_api/cloudflow/v1.0/trigger/1')"],
];
for (const [name, source] of FINE)
  test(`no finding for ${name}`, (t) => assert.deepEqual(script(t, source).findings, []));

const SKIPPED = [
  ['table-built-at-run-time', 'fetch(`/_api/${set}?$select=x_total`)'],
  ['query-built-at-run-time', "fetch('/_api/x_orders?$select=' + list)"],
  ['fetchxml-built-at-run-time', 'fetch(`/_api/x_orders?fetchXml=${query}`)'],
  ['body-built-at-run-time', "Client.Send('POST', '/_api/x_orders', row)"],
  ['path-built-at-run-time', "Client.Send('PUT', `/_api/x_orders(1)/${column}`, value)"],
  ['method-not-known', "run('/_api/x_orders', { x_total: 1 })"],
  ['route-not-checked', "fetch('/_api/x_orders(1)/x_photo/$value')"],
  ['table-not-known', "fetch('/_api/x_unknowns?$select=x_total')"],
  ['related-table-not-known', "fetch('/_api/x_orders?$expand=x_Other($select=x_total)')"],
  ['table-not-enabled', "fetch('/_api/x_closeds?$select=x_total')"],
  ['every-column-listed', "fetch('/_api/x_opens?$select=x_total')"],
  ['columns-from-view', "fetch('/_api/x_views?$select=x_total')"],
  [
    'display-name-column',
    'fetch(`/_api/x_orders?fetchXml=<fetch><entity name="x_order"><attribute name="x_statusname"/></entity></fetch>`)',
  ],
];
for (const [reason, source] of SKIPPED)
  test(`a request is skipped and counted: ${reason}`, (t) => {
    const { findings, coverage } = script(t, source);
    assert.deepEqual(findings, []);
    assert.deepEqual(coverage.reasons, { [reason]: 1 });
    assert.equal(coverage.requests, 1);
    assert.equal(coverage.checked, 0);
  });

test('the literal part of a request is checked when another part is built at run time', (t) => {
  const { findings, coverage } = script(t, "fetch('/_api/x_orders?$select=x_total&$filter=' + filter)");
  assert.deepEqual(findings.map(columns), ['x_total ($select)']);
  assert.equal(coverage.partlyChecked, 1);
  assert.deepEqual(coverage.reasons, { 'query-built-at-run-time': 1 });
});

test('an option that is built at run time is counted, and an encoded name is read', (t) => {
  for (const source of [
    "fetch('/_api/x_orders?' + new URLSearchParams({ $select: 'x_total' }))",
    "fetch('/_api/x_orders?$top=5&' + options)",
    'fetch(`/_api/x_orders?${name}=x_total`)',
  ]) {
    const { findings, coverage } = script(t, source);
    assert.deepEqual(findings, [], source);
    assert.deepEqual([coverage.requests, coverage.checked], [1, 0], source);
    assert.deepEqual(coverage.reasons, { 'query-built-at-run-time': 1 }, source);
  }
  const encoded = script(t, "fetch('/_api/x_orders?%24select=x_total&%24top=5')");
  assert.deepEqual(encoded.findings.map(columns), ['x_total ($select)']);
  const listed = script(t, "fetch('/_api/x_orders(1)?%24select=x_orderid')", LOGICAL);
  assert.deepEqual(listed.findings, [], 'it is no read without $select');
  const fetchXml = script(t, 'fetch(`/_api/x_orders?fetchXml=<fetch><entity name="x_order"/></fetch>&${x}`)');
  assert.deepEqual(fetchXml.findings, []);
});

test('the address of a named host is counted and not compared with the lists of this site', (t) => {
  for (const address of [
    "'https://other.example/_api/x_orders?$select=x_total'",
    '`//other.example:81/_api/x_orders?$select=x_total`',
  ]) {
    const { findings, coverage } = script(t, `fetch(${address})`);
    assert.deepEqual(findings, [], address);
    assert.deepEqual(coverage.reasons, { 'absolute-address': 1 }, address);
    assert.equal(coverage.checked, 0, address);
  }
  const own = script(t, 'fetch(`${location.origin}/_api/x_orders?$select=x_total`)');
  assert.deepEqual(own.findings.map(columns), ['x_total ($select)']);
});

test('an alias of $apply in $orderby is no column, while $filter beside it still is', (t) => {
  const apply = '$apply=groupby((x_name),aggregate($count as total))';
  const { findings, coverage } = script(t, `fetch('/_api/x_orders?${apply}&$orderby=total desc')`);
  assert.deepEqual(findings, []);
  assert.deepEqual(coverage.reasons, { 'apply-not-checked': 1 });
  const filtered = script(t, `fetch('/_api/x_orders?${apply}&$filter=x_total eq 1')`);
  assert.deepEqual(filtered.findings.map(columns), ['x_total ($filter)']);
});

test('a setting that an export leaves open, a repeated one and a table without a list are not judged', (t) => {
  const request = "fetch('/_api/x_orders?$select=x_total')";
  const open = script(t, request, { ...SETTINGS, 'Webapi/x_order/fields': '${FIELDS}' });
  assert.deepEqual(open.coverage.reasons, { 'setting-not-resolved': 1 });
  const none = script(t, request, { 'Webapi/x_order/enabled': 'true' });
  assert.deepEqual(none.coverage.reasons, { 'no-field-list': 1 });
  assert.deepEqual([...open.findings, ...none.findings], []);
});

test('a page template and a snippet are read, and their comments are not', (t) => {
  const root = site(t, {
    'portal/web-templates/orders/Orders.webtemplate.source.html': `<!-- <script>fetch('/_api/x_orders?$select=x_gone')</script> -->
{% comment %}<script>fetch('/_api/x_orders?$select=x_gone')</script>{% endcomment %}
<p>Don't</p>
<script>
  fetch('/_api/x_orders?$select=x_total');
</script>`,
    'portal/content-snippets/orders-url/Orders-Url.contentsnippet.value.html': '/_api/x_orders?$select=x_name,x_code',
  });
  const [finding, ...others] = analyse(root).findings;
  assert.deepEqual(others, []);
  assert.equal(columns(finding), 'x_total ($select), x_code ($select)');
  assert.deepEqual(
    finding.requests.map((request) => [path.basename(request.file), request.line, request.columns]),
    [
      ['Orders.webtemplate.source.html', 5, ['x_total']],
      ['Orders-Url.contentsnippet.value.html', 1, ['x_code']],
    ],
  );
});

test('the requests of a table share one finding, with every name once and one correction entry', (t) => {
  const { findings, report } = script(
    t,
    `fetch('/_api/x_orders?$select=x_total,x_code');
Client.Send('POST', '/_api/x_orders', { x_total: 1 });
Client.Send('POST', \`/_api/x_orders(\${id})/x_order_part/$ref\`, { '@odata.id': '/_api/x_parts(1)' });
fetch('/_api/x_lines?$select=x_amount');`,
  );
  assert.equal(findings.length, 2);
  const [orders, lines] = findings;
  assert.match(
    orders.message,
    /Table: x_order; column: x_total \(\$select, body\), x_code \(\$select\); relationship: x_order_part \(\$ref\); setting:/,
  );
  assert.deepEqual([orders.columns, orders.relationships], [['x_total', 'x_code'], ['x_order_part']]);
  assert.deepEqual(
    orders.requests.map(({ line, columns: names, relationships }) => [line, names, relationships]),
    [
      [1, ['x_total', 'x_code'], []],
      [2, ['x_total'], []],
      [3, [], ['x_order_part']],
    ],
  );
  assert.equal(orders.message.match(/id: x-order-fields/g).length, 1);
  assert.match(
    orders.message,
    /asks for x_total and x_code, and for the relationship x_order_part, .*include: \[x_total, x_code, x_order_part\]/,
  );
  assert.match(lines.message, /id: x-line-fields/);
  assert.equal(report.counts.warning, 2);
  const text = analysisFindingLines(orders, []).join('\n');
  assert.match(text, /request \S*orders\.js:3:\d+: x_order_part \(relationship\)/);
});

test('two tables that lack the same name in one request have a finding each', (t) => {
  const { findings } = script(t, "fetch('/_api/x_orders?$select=x_phone&$expand=x_Customer($select=x_phone)')");
  assert.deepEqual(findings.map(({ table }) => table).toSorted(), ['x_customer', 'x_order']);
});

const FLOW = '/_api/cloudflow/v1.0/trigger/1';
const TEXT = "'/_api/x_orders?$select=x_total'";
const SENT_TO_FLOW = [
  ['in the body of a fetch', `fetch('${FLOW}', { method: 'POST', body: JSON.stringify({ query: ${TEXT} }) });`],
  ['in the data of $.ajax', `const flow = '${FLOW}'; $.ajax({ url: flow, data: { query: ${TEXT} } });`],
  ['as an argument', `Client.Send('POST', '${FLOW}', { query: ${TEXT} });`],
  ['through a variable', `const body = { query: ${TEXT} }; body.kind = 1; Client.Send('POST', '${FLOW}', body);`],
  [
    'to the address of an HTTP trigger',
    `fetch('https://example.logic.azure.com/workflows/1/triggers/manual/paths/invoke', { body: ${TEXT} });`,
  ],
];
for (const [name, source] of SENT_TO_FLOW)
  test(`a text that only goes to a flow is no request: ${name}`, (t) => {
    const { findings, coverage } = script(t, source);
    assert.deepEqual(findings, []);
    assert.deepEqual([coverage.requests, coverage.sentToFlow], [0, 1]);
  });

for (const [name, source] of [
  ['in the body of a fetch', `fetch('/export', { method: 'POST', body: JSON.stringify({ query: ${TEXT} }) });`],
  ['in the data of $.ajax', `$.ajax({ url: 'https://export.example.test/run', data: { query: ${TEXT} } });`],
  ['in a column of a row', `$.ajax({ type: 'POST', url: '/_api/x_queries', data: { x_text: ${TEXT} } });`],
])
  test(`a text that is only data for another address is no request: ${name}`, (t) => {
    const { findings, coverage } = script(t, source);
    assert.deepEqual(findings, []);
    assert.deepEqual([coverage.sentToFlow, coverage.sentAsData], [0, 1]);
  });

const HOLDER = (use, held = "exportText: {{ snippets['Order Export'] }}") =>
  `<script>var Shop = { ${held}, names: '/names' };\nopen(Shop.names);\n${use}</script>`;
const sentFromSnippet = (t, { template, value = TEXT, files = {} }) =>
  analyse(
    site(t, {
      'portal/content-snippets/s5/s5.contentsnippet.yml': `adx_name: Order Export\nadx_contentsnippetid: ${id(5)}\nadx_value: ${JSON.stringify(value)}\n`,
      'portal/web-templates/Scripts/Scripts.webtemplate.yml': `adx_name: Scripts\nadx_webtemplateid: ${id(6)}\n`,
      'portal/web-templates/Scripts/Scripts.webtemplate.source.html': template,
      'portal/web-templates/Layout/Layout.webtemplate.yml': `adx_name: Layout\nadx_webtemplateid: ${id(7)}\n`,
      'portal/web-templates/Layout/Layout.webtemplate.source.html': "{% include 'Scripts' %}",
      ...files,
    }),
  );
const TO_FLOW = `shell.send({ type: 'POST', url: '${FLOW}', data: JSON.stringify({ query: String(Shop.exportText) }) });`;
for (const [name, given] of [
  ['as an entry of an object', { template: HOLDER(TO_FLOW) }],
  ['read by its name in brackets', { template: HOLDER(TO_FLOW.replace('.exportText', "['exportText']")) }],
  [
    'between quotes',
    { template: HOLDER(TO_FLOW, `exportText: "{{ snippets['Order Export'] }}"`), value: TEXT.slice(1, -1) },
  ],
  ['by another source', { template: HOLDER(''), files: { [SCRIPT]: TO_FLOW } }],
])
  test(`a snippet whose text only goes to a flow is no request: ${name}`, (t) => {
    const { findings, coverage } = sentFromSnippet(t, given);
    assert.deepEqual([findings, coverage.sentToFlow], [[], 1]);
  });
for (const [name, given] of [
  ['that a request uses later', { template: HOLDER(`${TO_FLOW}\nfetch(Shop.exportText);`) }],
  ['that another source requests', { template: HOLDER(TO_FLOW), files: { [SCRIPT]: 'fetch(Shop.exportText);' } }],
  ['whose object is passed on', { template: HOLDER(`${TO_FLOW}\nrun(Shop);`) }],
  [
    'that is also kept under another name',
    { template: HOLDER(`${TO_FLOW}\nconst url = Shop.exportText;\nfetch(url);`) },
  ],
  ['that a page writes elsewhere too', { template: `${HOLDER(TO_FLOW)}<p>{{ snippets['Order Export'] }}</p>` }],
])
  test(`a finding stays for a snippet ${name}`, (t) => {
    const { findings, coverage } = sentFromSnippet(t, given);
    assert.deepEqual([findings.map(({ columns: names }) => names), coverage.sentToFlow], [[['x_total']], 0]);
  });

const NOT_ONLY_SENT = [
  ['a request in the callback of a flow', `$.ajax({ url: '${FLOW}', success() { fetch(${TEXT}); } });`],
  ['a request after a flow', `fetch('${FLOW}').then(() => fetch(${TEXT}));`],
  ['a request whose answer goes to a flow', `fetch('${FLOW}', { body: await fetch(${TEXT}) });`],
  ['a text that is also requested', `const url = ${TEXT}; fetch('${FLOW}', { body: url }); fetch(url);`],
  ['a text sent to an unknown address', `fetch(address, { body: ${TEXT} });`],
  ['a text in a batch', `fetch('/_api/$batch', { method: 'POST', body: ${TEXT} });`],
  ['a text for server logic', `$.ajax({ url: '/_api/serverlogics/orders', data: { query: ${TEXT} } });`],
  ['an address beside a body', `$.ajax({ url: ${TEXT}, data: { kind: '/orders' } });`],
  ['a text sent to an address with a built part', `fetch('/_api/' + route, { body: ${TEXT} });`],
];
for (const [name, source] of NOT_ONLY_SENT)
  test(`a finding stays for ${name}`, (t) => {
    const { findings, coverage } = script(t, source);
    assert.deepEqual([findings.map(({ columns: names }) => names), coverage.sentToFlow], [[['x_total']], 0]);
  });

test('a finding names the setting, a correction entry and who has to change the site', (t) => {
  const [finding] = script(t, "fetch('/_api/x_orders?$select=x_orderdate')").findings;
  assert.equal(finding.severity, 'warning');
  assert.match(finding.message, /Table: x_order; column: x_orderdate \(\$select\); setting: Webapi\/x_order\/fields\./);
  assert.match(
    finding.message,
    /purpose: fixes-defect, .*changesAccess: true, target: \{ sitesetting: Webapi\/x_order\/fields \}, include: \[x_orderdate\]/,
  );
  assert.match(finding.remediation, /portal's owner must add the column .* on the site/);
  assert.match(finding.remediation, /changes the local run only/);
});

test('the value of the selected deployment profile decides', (t) => {
  const root = site(t, {
    [SCRIPT]: "fetch('/_api/x_orders?$select=x_name,x_total')",
    'dev.yml': `adx_sitesetting:\n  - adx_sitesettingid: ${id(2)}\n    adx_value: x_name,x_total\n`,
    'test.json': JSON.stringify({ adx_sitesetting: [{ adx_name: 'Webapi/x_order/fields', adx_value: 'x_total' }] }),
    'off.yml': `adx_sitesetting:\n  - adx_sitesettingid: ${id(1)}\n    adx_value: 'false'\n`,
    'module.mjs': 'throw new Error("not run");',
  });
  const deploymentProfiles = resolveDeploymentProfiles(
    {
      default: 'dev',
      profiles: {
        dev: { pages: 'dev.yml' },
        test: { pages: 'test.json' },
        staging: { extends: 'dev', pages: 'off.yml' },
        computed: { pages: 'module.mjs' },
      },
    },
    root,
  );
  const cfg = { mirageConfig: { deploymentProfiles }, envName: 'live' };
  const select = (name, over = {}) => analyse(root, settingsProfile({ ...cfg, ...over }, null, name));
  assert.deepEqual(select(undefined).findings, []);
  assert.equal(select(undefined).coverage.deploymentProfile, 'dev');
  const byEnvironment = select(undefined, { envName: 'Test' });
  assert.equal(byEnvironment.coverage.deploymentProfile, 'test');
  assert.match(byEnvironment.findings[0].message, /column: x_name .*value of deployment profile test/);
  assert.deepEqual(select('staging').coverage.reasons, { 'table-not-enabled': 1 });
  const computed = select('computed');
  assert.deepEqual(computed.coverage.profileFilesNotRead, ['module.mjs']);
  assert.equal(computed.findings.length, 1);
  assert.throws(() => select('tset'), /Unknown deployment profile "tset".*Close matches: test/);
  assert.throws(() => settingsProfile({}, null, 'dev'), /configures none/);
});

test('the analysis of a configuration says what it compared and which profile it read', (t) => {
  const root = site(t, {
    [SCRIPT]: "fetch('/_api/x_orders?$select=x_name'); fetch(`/_api/${set}`);",
    'module.mjs': '',
  });
  const deploymentProfiles = resolveDeploymentProfiles({ profiles: { dev: { pages: 'module.mjs' } } }, root);
  const cfg = {
    sourceDir: path.join(root, 'portal'),
    sourceRoot: root,
    configDir: root,
    envName: 'dev',
    mirageConfig: { deploymentProfiles },
  };
  const { analysis, labelRoots } = analyzeConfigured(cfg, 'none');
  const lines = [];
  printAnalysisCoverage(analysis, labelRoots, (line) => lines.push(line));
  const text = lines.join('\n');
  assert.match(
    text,
    /requests in page code: 2, compared with the field lists 1, in part 0, skipped 1 \(deployment profile dev\)/,
  );
  assert.match(text, /not compared: table-built-at-run-time 1/);
  assert.match(text, /NOT READ: module\.mjs of deployment profile dev/);
});

const bindTo = (name) =>
  `fetch('/_api/x_orders', { method: 'POST', body: JSON.stringify({ ${name}: '/x_customers(1)' }) });`;
const ordersList = (fields) => ({ ...SETTINGS, 'Webapi/x_order/fields': fields });
const reportsOf = ({ report }) => report.findings.filter(({ ruleId }) => /^PP-API-00[56]$/.test(ruleId));
/** The reports of both rules about bound names: `[rule, text]`. */
const ofNames = (result) =>
  reportsOf(result).map(({ ruleId, message }) => [ruleId, /Listed: .*(?=\.$)|column: .*?(?=;)/.exec(message)[0]]);

test('a bound name that is put together is compared like one that is written out', (t) => {
  for (const code of [
    bindTo("'x_Owner@odata.bind'"),
    `const name = 'x_Owner'; ${bindTo('[`${name}@odata.bind`]')}`,
    bindTo("['x_Owner' + '@odata.bind']"),
  ]) {
    const found = script(t, code, ordersList('x_orderid,x_owner'));
    assert.deepEqual(ofNames(found), [['PP-API-005', 'Listed: x_owner; sent: x_Owner']], code);
  }
});

test('a name in another letter case is left to PP-API-005 only when that rule reports it', (t) => {
  const code = bindTo("'x_Owner@odata.bind'");
  // PP-API-005 leaves out a name that another list of the site holds exactly, and a list with a star.
  const elsewhere = { ...ordersList('x_orderid,x_owner'), 'Webapi/x_line/fields': 'x_lineid,x_Owner' };
  assert.deepEqual(ofNames(script(t, code, elsewhere)), [['PP-API-006', 'column: x_Owner (body)']]);
  const star = ordersList('x_orderid,x_owner,*');
  assert.deepEqual(ofNames(script(t, code, star)), [['PP-API-006', 'column: x_Owner (body)']]);
});

test('a letter case that only the selected deployment profile has is reported', (t) => {
  const code = bindTo("'x_Owner@odata.bind'");
  const root = site(t, { [SCRIPT]: code }, ordersList('x_orderid,x_Owner'));
  const profile = (value) => ({
    profile: 'qa',
    settings: [{ id: id(2), name: '', fields: { value } }],
    unread: [],
  });
  assert.deepEqual(ofNames(analyse(root)), []);
  assert.deepEqual(ofNames(analyse(root, profile('x_orderid,x_Owner'))), []);
  const changed = analyse(root, profile('x_orderid,x_owner'));
  assert.deepEqual(ofNames(changed), [['PP-API-006', 'column: x_Owner (body)']]);
  assert.match(changed.findings[0].message, /value of deployment profile qa/);
});

test('a written name needs the list entry that the local Web API asks for', (t) => {
  const mapping = {
    logicalName: 'x_order',
    entitySet: 'x_orders',
    idColumn: 'x_orderid',
    relationships: { x_customer: { entity: 'x_customer', from: 'x_customer', many: false } },
  };
  const isAccepted = (fields, reference) => {
    const portal = {
      settings: { 'Webapi/x_order/enabled': 'true', 'Webapi/x_order/fields': fields },
      webApiIdentity: {},
      webApiEntities: { x_order: { fields: { x_customer: { dataverseType: 'lookup' } } } },
    };
    const store = { resolveMapping: () => mapping, fieldDefinition: () => undefined };
    const policy = webApiPolicy(portal, store, 'x_order', { wildcard: 'allowed' });
    try {
      policy.assertWrite({ 'x_customer@odata.bind': '/x_customers(1)' }, 'update', { reference });
      return true;
    } catch (error) {
      assert.deepEqual([error.status, error.code], [403, 'WebApiFieldNotEnabled']);
      return false;
    }
  };
  const link = "Client.Send('PUT', `/_api/x_orders(${id})/x_customer/$ref`, { '@odata.id': '/_api/x_customers(1)' });";
  for (const [fields, accepted] of [
    ['x_orderid,_x_customer_value', false],
    ['x_orderid,_x_customer_value,*', false],
    ['x_orderid,X_Customer', false],
    ['x_orderid,x_customer', true],
  ])
    for (const [code, reference] of [
      [bindTo("'x_customer@odata.bind'"), false],
      [link, true],
    ]) {
      assert.equal(isAccepted(fields, reference), accepted, fields);
      assert.equal(reportsOf(script(t, code, ordersList(fields))).length, accepted ? 0 : 1, `${fields}: ${code}`);
    }
});

test('a write to a custom activity is held against its own list, a read of a common column against that of activities', (t) => {
  const ACTIVITY =
    '<ImportExportXml><Entities><Entity><Name>x_visit</Name><EntityInfo><entity Name="x_visit"><attributes><attribute PhysicalName="x_code"><Type>nvarchar</Type></attribute></attributes><EntitySetName>x_visits</EntitySetName><IsActivity>1</IsActivity></entity></EntityInfo></Entity></Entities></ImportExportXml>';
  const settingsOf = (own, common) => ({
    'Webapi/x_visit/enabled': 'true',
    'Webapi/x_visit/fields': own,
    'Webapi/activitypointer/fields': common,
  });
  const reported = (code, own, common) => {
    const files = { [SCRIPT]: code, 'solution/customizations.xml': ACTIVITY };
    return reportsOf(analyse(site(t, files, settingsOf(own, common)))).map(({ ruleId, setting }) => [ruleId, setting]);
  };
  const isWritten = (own, common, body) => {
    const mapping = { logicalName: 'x_visit', entitySet: 'x_visits', idColumn: 'activityid', relationships: {} };
    const portal = {
      settings: settingsOf(own, common),
      webApiIdentity: {},
      webApiEntities: { x_visit: { isActivity: true, fields: { x_code: {}, subject: {} } } },
    };
    const store = { resolveMapping: () => mapping, fieldDefinition: () => undefined };
    try {
      webApiPolicy(portal, store, 'x_visit').assertWrite(body, 'update');
      return true;
    } catch (error) {
      assert.deepEqual([error.status, error.code], [403, 'WebApiFieldNotEnabled']);
      return false;
    }
  };
  const write = `fetch('/_api/x_visits(${id(1)})', { method: 'PATCH', body: JSON.stringify({ subject: 'A' }) });`;
  const read = "fetch('/_api/x_visits?$select=x_code,subject');";
  for (const [own, common, accepted] of [
    ['x_code,subject', 'activityid', true],
    ['x_code', 'activityid,subject', false],
  ]) {
    assert.equal(isWritten(own, common, { subject: 'A' }), accepted, own);
    assert.deepEqual(reported(write, own, common), accepted ? [] : [['PP-API-006', 'Webapi/x_visit/fields']], own);
  }
  assert.deepEqual(reported(read, 'x_code', 'activityid,subject'), []);
  assert.deepEqual(reported(read, 'x_code,subject', 'activityid'), [['PP-API-006', 'Webapi/activitypointer/fields']]);
  // The letter case of a bound common column is compared with the list of the table too.
  const bind = `fetch('/_api/x_visits', { method: 'POST', body: JSON.stringify({ 'RegardingObjectId@odata.bind': '/x_orders(1)' }) });`;
  assert.deepEqual(
    reported(bind, 'x_code,regardingobjectid', 'activityid').map(([rule]) => rule),
    ['PP-API-005'],
  );
});
