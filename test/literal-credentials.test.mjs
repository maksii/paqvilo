// @test-kind contract: what the static analysis reports as a literal credential of an export, and how a run fails on chosen rules
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeProject } from '../lense/analysis/index.mjs';
import { credentialForm, literalCredential, namesCredential } from '../lense/analysis/credentials.mjs';
import { analyzeDataverse } from '../lense/analysis/dataverse-rules.mjs';
import { analyzeFlows } from '../lense/analysis/flow-rules.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

// Invented, and put together here so that no scanner takes one for a real credential.
const KEY = ['Invented0Value1', 'For2This3Test4Only5x'].join('');
const PASSWORD = ['invented', 'Pass9'].join('-');
const SIGNED = `https://flows.example.test/workflows/orders/invoke?api-version=1&sv=1.0&sig=${KEY}`;
const KEYED = `https://functions.example.test/api/orders?code=${KEY}`;
const WEB_TOKEN = ['eyJhbGciOiJub25lIn0', 'eyJpc3MiOiJpbnZlbnRlZCJ9', 'aW52ZW50ZWQtc2lnbmF0dXJl'].join('.');
const PRIVATE_KEY = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----\nabc'].join(' ');
const BASIC = Buffer.from(`invented:${PASSWORD}`).toString('base64');

const LITERAL = 'a literal credential';
const entry = (file, value) => ({ file, text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) });
/** What an analysis adapter reports for the rules `ids`: the rule, the file and the detail of each finding. */
function findings(analyze, entries, ids, options) {
  const found = [];
  analyze(
    entries,
    (rule, source, _field, _offset, detail) => {
      if (ids.includes(rule)) found.push([rule, source.file, detail]);
    },
    options,
  );
  return found;
}

const variable = (name, body, type = '100000000') =>
  entry(
    `environmentvariabledefinitions/${name}/environmentvariabledefinition.xml`,
    `<environmentvariabledefinition schemaname="${name}">${body}<type>${type}</type></environmentvariabledefinition>`,
  );
const withDefault = (name, value, type) =>
  variable(name, `<defaultvalue>${value.replaceAll('&', '&amp;')}</defaultvalue>`, type);
const variables = (entries, options) =>
  findings(analyzeDataverse, entries, ['DV-ENV-001'], options).map(([, file, detail]) => [
    file.split('/').at(-1),
    detail,
  ]);

const workflow = ({ parameters, action = {}, inputs = {}, references, trigger = {} } = {}) => ({
  properties: {
    definition: {
      parameters,
      triggers: { manual: { type: 'Request', kind: 'Button', ...trigger } },
      actions: {
        Call: { type: 'Http', ...action, inputs: { uri: 'https://api.example.test', retryPolicy: {}, ...inputs } },
      },
    },
    connectionReferences: references,
  },
});
const CREDENTIAL_RULES = ['FLOW-SEC-002', 'FLOW-SEC-005'];
const flow = (parts) =>
  findings(analyzeFlows, [entry('Workflows/Orders.json', workflow(parts))], CREDENTIAL_RULES).map(
    ([rule, , detail]) => `${rule} ${detail}`,
  );

/** A portal with a Solution and a deployment profile that hold every shape of a literal credential. */
function exportedSecrets(t, { analysis, acceptedFindings } = {}) {
  const catalogue = contosoCatalogue({
    port: 0,
    solutionRoots: ['solution'],
    deploymentProfiles: {
      default: 'dev',
      profiles: { dev: { environmentVariables: ['deployment-profiles/DEV.json'] } },
    },
    ...(acceptedFindings && { acceptedFindings: 'accepted-findings.yml' }),
  });
  if (analysis) catalogue.sites.contoso.analysis = analysis;
  const portal = smallPortal(t, { catalogue });
  if (acceptedFindings) portal.write('accepted-findings.yml', { acceptedFindings });
  const put = ({ file, text }) => portal.write(`solution/${file}`, text);
  put(
    entry(
      'Other/Solution.xml',
      '<ImportExportXml><SolutionManifest><UniqueName>Invented</UniqueName><Version>1.0.0.0</Version></SolutionManifest></ImportExportXml>',
    ),
  );
  put(withDefault('x_CopyAppKey', KEY));
  put(withDefault('x_functionappsec', KEY));
  put(withDefault('x_exportapikey', KEY));
  put(
    entry('environmentvariabledefinitions/x_exportapikey/environmentvariablevalues.json', {
      environmentvariablevalues: { environmentvariablevalue: { iscustomizable: '1' } },
    }),
  );
  put(withDefault('x_StartFlowUrl', SIGNED));
  put(withDefault('x_FunctionUrl', KEYED));
  const parameter = (schemaName, defaultValue) => ({
    [`Value (${schemaName})`]: { defaultValue, type: 'String', metadata: { schemaName } },
  });
  put(
    entry(
      'Workflows/Orders.json',
      workflow({
        parameters: {
          ...parameter('x_ordersapikey', KEY),
          ...parameter('x_StartFlowUrl', SIGNED),
          ...parameter('x_FunctionUrl', KEYED),
        },
        action: { trackedProperties: { secret: KEY } },
        inputs: { headers: { 'x-functions-key': KEY } },
      }),
    ),
  );
  portal.write('deployment-profiles/DEV.json', {
    EnvironmentVariables: [
      { SchemaName: 'x_StartFlowUrl', Value: SIGNED },
      { SchemaName: 'x_ordersapikey', Value: KEY },
    ],
    ConnectionReferences: [],
  });
  return portal;
}
const PLACES = [
  ["Variable 'x_CopyAppKey', default value", LITERAL],
  ["Variable 'x_functionappsec', default value", LITERAL],
  ["Variable 'x_exportapikey', default value", LITERAL],
  ["Variable 'x_StartFlowUrl', default value", 'an address with a signature'],
  ["Variable 'x_FunctionUrl', default value", 'an address with a key'],
  ["Flow 'Orders', parameter 'Value (x_ordersapikey)', defaultValue", LITERAL],
  ["Flow 'Orders', parameter 'Value (x_StartFlowUrl)', defaultValue", 'an address with a signature'],
  ["Flow 'Orders', parameter 'Value (x_FunctionUrl)', defaultValue", 'an address with a key'],
  ["Flow 'Orders', action 'Call', trackedProperties.secret", LITERAL],
  ["Flow 'Orders', action 'Call', input inputs.headers.x-functions-key", LITERAL],
  ["Variable 'x_StartFlowUrl', value", 'an address with a signature'],
  ["Variable 'x_ordersapikey', value", LITERAL],
].map(([place, form]) => `${place}: ${form}.`);

// @test-kind security: every literal credential of an export is reported with its place, and no output format holds any part of its value
test('each shape of a literal credential is reported in every format with its place and without its value', async (t) => {
  const portal = exportedSecrets(t);
  const site = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
  const text = await portal.hosted('analyze', ...site, '--fail-on', 'none');
  for (const place of PLACES) assert.ok(text.stdout.includes(place), place);
  assert.match(text.stdout, /WARNING \[DV-ENV-001\] deployment-profiles\/DEV\.json:5:\d+ \(value\)/);
  const json = await portal.hosted('analyze', ...site, '--json');
  const { analysis } = JSON.parse(json.stdout).reports[0];
  const reported = analysis.findings.filter(({ ruleId }) => ['DV-ENV-001', ...CREDENTIAL_RULES].includes(ruleId));
  assert.equal(reported.length, PLACES.length);
  assert.ok(reported.every(({ severity, line }) => severity === 'warning' && line > 0));
  assert.deepEqual(analysis.coverage.deploymentSettings, { files: 1, notRead: [] });
  const others = [
    await portal.hosted('analyze', ...site, '--summary'),
    await portal.hosted('analyze', ...site, '--fail-on-rule', 'DV-ENV-001', '--summary', '--json'),
    await portal.hosted('lense', 'doctor', ...site),
    await portal.hosted('lense', 'doctor', ...site, '--json'),
  ];
  for (const { stdout, stderr } of [text, json, ...others])
    for (const part of [KEY, KEY.slice(0, 12), KEY.slice(-12)]) assert.ok(!(stdout + stderr).includes(part));
});

// @test-kind security: a text that is a credential by its own form is recognised under any name, and the answer holds none of it
test('a credential is recognised by its form', () => {
  const forms = [
    [SIGNED, 'an address with a signature'],
    [`sv=1.0&sig=${KEY}`, 'a query with a signature'],
    [KEYED, 'an address with a key'],
    [`https://api.example.test/orders?subscription-key=${KEY}`, 'an address with a key'],
    [`https://api.example.test/orders?a=1&api-key=${KEY}`, 'an address with a key'],
    [`https://api.example.test/orders#access_token=${KEY}`, 'an address with a token'],
    [`https://invented:${PASSWORD}@api.example.test/orders`, 'an address with a password'],
    [`{"target":"${SIGNED}"}`, 'an address with a signature'],
    [`@concat('${KEYED}', '&a=1')`, 'an address with a key'],
    [`AccountName=invented;AccountKey=${KEY}==;`, 'a connection string with a key or password'],
    [`Endpoint=sb://x.example.test/;SharedAccessKey=${KEY}=`, 'a connection string with a key or password'],
    [`Server=db.example.test;User ID=invented;Password=${PASSWORD}`, 'a connection string with a key or password'],
    [`Bearer ${KEY}`, 'a bearer credential'],
    [`Basic ${BASIC}`, 'a basic credential'],
    [WEB_TOKEN, 'a JSON Web Token'],
    [PRIVATE_KEY, 'a private key'],
  ];
  for (const [value, form] of forms) {
    assert.equal(credentialForm(value), form, form);
    assert.ok(!value.includes(form));
  }
  const ordinary = [
    'https://shop.example.test/orders?code=NL&country=BE',
    'https://shop.example.test/orders?code=your-function-key-goes-here',
    'https://shop.example.test/orders?sig={signature}&code=<the key of the function>',
    "https://shop.example.test/orders?sig=@{parameters('signature')}",
    `https://shop.example.test/orders?tokenType=${KEY}&page=2`,
    'https://shop.example.test:8443/orders@home',
    'Server=db.example.test;Password=${DB_PASSWORD}',
    "@concat('Server=db.example.test;Password=', parameters('password'))",
    'Bearer authentication-is-required',
    'Basic authentication',
    'eyJ.is.short',
  ];
  assert.deepEqual(
    ordinary.map(credentialForm),
    ordinary.map(() => null),
  );
});

// @test-kind security: a hostile value of an export must not hold up the analysis
test('a long hostile value is read in linear time', () => {
  const encoded = (text) => `Basic ${Buffer.from(text).toString('base64')}`;
  const repeated = [
    '?',
    '&a',
    ';a=',
    'eyJ.',
    'Bearer ',
    '-----BEGIN ',
    'A ',
    '://',
    '@',
    '_a',
    '%',
    '[',
    '<',
    '${',
    '{{',
    '$(a',
    '__',
    'aB',
  ];
  const values = [
    // Every colon is a place where the user name could end, and the last character fits neither part.
    encoded(`${':'.repeat(400_000)}\u0001`),
    encoded(`a${'b:'.repeat(200_000)}\n`),
    `Basic ${'A'.repeat(400_000)}!`,
    ...repeated.map((part) => part.repeat(Math.floor(400_000 / part.length))),
  ];
  for (const value of values) {
    const started = performance.now();
    literalCredential(value, true);
    const took = performance.now() - started;
    assert.ok(took < 2000, `${value.slice(0, 20)}: ${took} ms`);
  }
});

// @test-kind unproven: which names stand for a credential is a judgement of the rules, not recorded behaviour
test('a name stands for a credential by its whole words', () => {
  const credentials = [
    ...['x_CopyAppKey', 'x_appkey', 'x_ApplicationKey', 'x_AdminKey', 'x_functionappsec', 'x_ClientSec', 'x_api_sec'],
    ...['x_SasToken', 'x_SasKey', 'x_Sas', 'x_DbPwd', 'x_dbpwd', 'x_Passwd', 'x_Passcode', 'x_ConnectionString'],
  ];
  const others = [
    ...['x_Secretariat', 'x_TokenLifetime', 'x_TranslationKey', 'x_AppKeywords', 'x_MapKey', 'x_TimeoutSec', 'x_Sec'],
    ...['x_AppSection', 'x_AppSecondary', 'x_Security', 'x_Sassafras', 'x_SasRegion', 'x_Password' + 'less', 'x_Code'],
  ];
  assert.deepEqual(
    credentials.filter((name) => !namesCredential(name)),
    [],
  );
  assert.deepEqual(others.filter(namesCredential), []);
});

test('a placeholder, a masked value, a switch and a reference are no literal credential', () => {
  const clear = [
    ...['${API_KEY}', '{{ api_key }}', '$(ApiKey)', '%API_KEY%', '#{ApiKey}#', '__ApiKey__', '<your key>', '[the key]'],
    ...['{0}', '<orders-api-key-2>', '${ORDERS_V2_KEY}', "@parameters('ApiKey')", 'orders-${API_KEY}'],
    ...['********', 'xxxxxxxx', 'true', 'No', '@Microsoft.KeyVault(VaultName=invented;SecretName=orders)'],
    '@Microsoft.KeyVault(SecretUri=https://invented.vault.azure.net/secrets/a)',
  ];
  assert.deepEqual(
    clear.filter((value) => literalCredential(value, true)),
    [],
  );
  for (const value of [
    'invented-secret-value',
    'correct horse battery staple',
    'Bearer invented-secret-value',
    PASSWORD,
    '["a","b"]',
  ])
    assert.equal(literalCredential(value, true), LITERAL);
  assert.equal(literalCredential(PASSWORD, false), null);
  const vault = 'https://invented.vault.azure.net/secrets/orders/0123456789abcdef';
  const entries = [
    withDefault('x_ApiKey', vault),
    withDefault('x_OtherApiKey', 'x_apikey'),
    withDefault('x_LastSecret', vault, '100000005'),
  ];
  assert.deepEqual(variables(entries), []);
});

// @test-kind security: an exemption must not hide a real secret
test('a text that only looks like a placeholder, a reference or a name is a literal credential', () => {
  const random = ['Zx9k', 'LmQ2'].join('');
  const literals = [
    ...[`[${random}!]`, `<${random}!>`, `{${random}}`, `%${random}%`, `__${random}__`, `#{${random}}#`, `$(${random})`],
    ...[`\${${random}}`, `Zx9\${kLmQ2`, 'a{{b9Zx', `${random}\${API_KEY}`, `{{${random}}}`],
    ...['orders-app-client-secret', 'Name of the secret', 'winter snow is my password', 'correct horse battery secret'],
    ...[`@Microsoft.KeyVault(${random})`, '@Microsoft.KeyVault(SecretUri=https://v.example.test/secrets/a)'],
  ];
  assert.deepEqual(
    literals.filter((value) => literalCredential(value, true) !== LITERAL),
    [],
  );
  for (const password of ['[abc]def', '<abc>9', '$(abc', '{ab'])
    assert.ok(credentialForm(`Server=db.example.test;Password=${password}`), password);
});

// @test-kind security: only an address on a domain of Key Vault is a reference to a secret
test('the address of a secret is a reference on the domains of Key Vault only', () => {
  const at = (host, rest = '') => [withDefault('x_ApiKey', `https://${host}/secrets/orders${rest}`)];
  for (const domain of ['vault.azure.net', 'vault.azure.cn', 'vault.usgovcloudapi.net'])
    assert.deepEqual(variables(at(`invented.${domain}`)), [], domain);
  for (const host of ['invented.vault.example.test', 'invented.vault.azure.net.example.test', 'vault.azure.net'])
    assert.equal(variables(at(host)).length, 1, host);
  assert.equal(variables(at('invented.vault.azure.net', `?sig=${KEY}`)).length, 1);
});

// @test-kind security: a credential inside JSON that is kept as text is reported, without its value
test('a text that holds JSON is read for the names of its members', () => {
  const form = 'JSON with a literal credential';
  for (const value of [
    { password: PASSWORD },
    { clientSecret: KEY },
    [{ settings: { auth: { appKeys: ['', PASSWORD] } } }],
    { name: 'apiKey', value: PASSWORD },
    { inner: JSON.stringify({ password: PASSWORD }) },
  ])
    assert.equal(credentialForm(JSON.stringify(value)), form);
  for (const value of [
    { password: '${DB_PASSWORD}', user: 'invented' },
    { password: { type: 'string', description: 'Of the user' } },
    { secretName: 'orders', tokenLifetime: '10' },
  ])
    assert.equal(credentialForm(JSON.stringify(value)), null);
  assert.deepEqual(variables([withDefault('x_Settings', JSON.stringify({ password: PASSWORD }), '100000003')]), [
    ['environmentvariabledefinition.xml', `Variable 'x_Settings', default value: ${form}.`],
  ]);
});

// @test-kind security: a key under an ordinary member name is told by its form, and no finding holds a part of it
test('a long random value under a name such as code is a key, and an ordinary code is none', () => {
  const form = 'JSON with a literal credential';
  const functionKey = `${KEY}${KEY.slice(0, 19)}==`;
  const urlSafe = ['aB3-x_9Zq7Lw2Rt5Yp8', 'Kd4Nf6Hs1Jg0Vc3Xb9Mz7Qe'].join('');
  const short = ['aB3x9Zq7Lw', '2Rt5Yp8Kd4'].join('');
  const beside = (members) => JSON.stringify({ endpoints: [{ name: 'Orders', path: '/api/orders', ...members }] });
  const url = 'https://functions.example.test';
  for (const value of [
    beside({ url, code: functionKey }),
    beside({ code: functionKey }),
    beside({ key: urlSafe }),
    beside({ sig: `/${urlSafe}=` }),
    beside({ host: 'functions.example.test', code: short }),
  ])
    assert.equal(credentialForm(value), form);
  const guid = '0f8Fad5b-d9Cb-469f-a165-70867728950E';
  const ordinary = [
    ...['NL', 'netherlands-and-overseas', '404', '20300131120000123456789012345678901', '1.24.3-beta.2', guid],
    ...['OrderStatusOfTheNetherlandsIn2030AndLater', 'ORDER_STATUS_2030_WITH_A_VERY_LONG_NAME', '${ORDERS_KEY}'],
    ...['Orders/Export2030/OfTheNetherlands/Region', 'the key Of 2030 is kept in the vault of the owner', ''],
  ];
  for (const member of ['code', 'key', 'sig'])
    for (const value of ordinary)
      assert.equal(credentialForm(beside({ url, [member]: value })), null, `${member}: ${value}`);
  assert.equal(credentialForm(beside({ code: short })), null, 'a shorter text counts only beside an address');
  assert.equal(credentialForm(beside({ url, name: functionKey })), null, 'another member is not judged by this form');

  const value = beside({ url, code: functionKey });
  const row = { EnvironmentVariables: [{ SchemaName: 'x_Endpoints', Value: value }] };
  const settingsFiles = [{ file: 'settings/DEV.json', text: JSON.stringify(row) }];
  const found = variables([withDefault('x_Endpoints', value, '100000003')], { settingsFiles });
  assert.deepEqual(found, [
    ['environmentvariabledefinition.xml', `Variable 'x_Endpoints', default value: ${form}.`],
    ['DEV.json', `Variable 'x_Endpoints', value: ${form}.`],
  ]);
  assert.deepEqual(flow({ inputs: { body: { url, code: functionKey, country: { code: 'NL' } } } }), [
    `FLOW-SEC-002 Flow 'Orders', action 'Call', input inputs.body.code: ${LITERAL}.`,
  ]);
});

// Key-shaped values from a repeated pattern.
const MIXED = `${'Ab1'.repeat(14)}Q`;
const HEX = '0a1b2c3d'.repeat(8);
const ENCODED = `${'Ab1'.repeat(13)}%2B%3D`;
// @test-kind security: one form of a key decides for a member, a name and value pair and a query parameter
test('a key under an ordinary name is told by the same form in a member, a pair and a query', () => {
  const places = [
    (name, value) => JSON.stringify({ [name]: value }),
    (name, value) => JSON.stringify([{ name, value }]),
    (name, value) => JSON.stringify({ key: name, value }),
    (name, value) => `https://api.example.test/orders?${name}=${value}`,
  ];
  for (const name of ['code', 'sig', 'signature'])
    for (const [index, place] of places.entries()) {
      for (const value of [MIXED, HEX, HEX.toUpperCase(), ENCODED, ENCODED.replaceAll('%', '%25')])
        assert.ok(credentialForm(place(name, value)), `${name}, place ${index}: ${value}`);
      for (const value of [
        ...[
          'ORDER-STATUS-CHANGED-2',
          '2030-01-31T00:00:00Z',
          '2030-01-31T00%3A00%3A00Z',
          'Orders-Export-20300131-Final',
        ],
        ...[
          'spring-2027',
          'page-0002',
          'required1',
          'The%20order%20Of%202030%20is%20closed',
          '%E0%A4%A',
          '1'.repeat(40),
        ],
      ])
        assert.equal(credentialForm(place(name, value)), null, `${name}, place ${index}: ${value}`);
    }
  assert.equal(credentialForm(JSON.stringify({ name: 'country', value: MIXED })), null, 'the name beside it decides');
  const { action, inputs } = { action: { type: 'SetVariable' }, inputs: { name: 'code', value: MIXED } };
  assert.deepEqual(flow({ action, inputs }), [
    `FLOW-SEC-002 Flow 'Orders', action 'Call', input inputs.value: ${LITERAL}.`,
  ]);
});

// @test-kind security: an ordinary query value is no credential, and a password or a token with the form of a key stays one
test('a query parameter counts by the form of its value unless its name has no other use', () => {
  const at = (query) => credentialForm(`https://shop.example.test/orders?${query}`);
  for (const query of [
    'invitation=spring-2027',
    'pageToken=page-0002',
    'token=required1',
    'invitationCode=ORDER-STATUS-2',
  ])
    assert.equal(at(query), null, query);
  for (const query of [
    ...[
      `invitation=${MIXED}`,
      `pageToken=${MIXED}`,
      `token=${HEX}`,
      `access_token=0.${MIXED}.${MIXED}`,
      'token=Zx9kLmQ2',
    ],
    ...[`password=${PASSWORD}`, 'api-key=required1', 'client_secret=spring-2027'],
  ])
    assert.ok(at(query), query);
});

// @test-kind security: a GUID is a credential under a name that means nothing else, and an ID under any other
test('a GUID counts under the name of a token or secret, not under key, sig, code, an ID or a paging token', () => {
  const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const places = {
    query: (name) => `https://api.example.test/orders?${name}=${guid}`,
    member: (name) => JSON.stringify({ [name]: guid }),
    pair: (name) => JSON.stringify([{ name, value: guid }]),
    'pair with a key': (name) => JSON.stringify({ key: name, value: guid }),
  };
  const credentials = [
    ...['token', 'access_token', 'id_token', 'refresh_token', 'accessToken', 'Token', 'sas'],
    ...['secret', 'client_secret', 'authToken', 'bearerToken', 'apiToken', 'apikey'],
  ];
  const others = [
    ...['key', 'sig', 'signature', 'code', 'invitation', 'id', 'pageToken', 'nextPageToken'],
    ...['continuationToken', 'skiptoken', '$skiptoken', 'deltatoken', 'page_token'],
  ];
  for (const [place, write] of Object.entries(places)) {
    for (const name of credentials) assert.ok(credentialForm(write(name)), `${place}: ${name}`);
    for (const name of others) assert.equal(credentialForm(write(name)), null, `${place}: ${name}`);
  }
  for (const beside of ['name', 'value'])
    assert.equal(credentialForm(JSON.stringify({ key: guid, [beside]: 'Orders' })), null, `key with a ${beside}`);
  for (const name of ['authToken', 'bearerToken', 'apiToken'])
    for (const [place, write] of Object.entries(places))
      assert.ok(credentialForm(write(name).replace(guid, MIXED)), `${place}: ${name} with a generated value`);
  assert.equal(credentialForm(JSON.stringify({ nextPageToken: 'page-0002' })), null);
  assert.ok(credentialForm(JSON.stringify({ nextPageToken: MIXED })), 'the form of a key counts under a paging name');
  assert.ok(credentialForm(`https://api.example.test/orders?key=${MIXED}`));
  assert.equal(credentialForm('https://api.example.test/orders?key=OrderStatus2030'), null);
});

test('a default value is judged beside each current value, also of a variable without its definition', () => {
  const values = (rows) => entry('deploymentSettings.json', { EnvironmentVariables: rows });
  const key = (Value) => ({ SchemaName: 'x_ApiKey', Value });
  const inDefinition = ['environmentvariabledefinition.xml', `Variable 'x_ApiKey', default value: ${LITERAL}.`];
  const inValue = ['deploymentSettings.json', `Variable 'x_ApiKey', value: ${LITERAL}.`];
  assert.deepEqual(variables([withDefault('x_ApiKey', KEY), values([key('')])]), [inDefinition]);
  assert.deepEqual(variables([withDefault('x_ApiKey', KEY), values([key('${API_KEY}')])]), [inDefinition]);
  assert.deepEqual(variables([withDefault('x_ApiKey', KEY), values([key(PASSWORD)])]), [inDefinition, inValue]);
  assert.deepEqual(variables([values([key(PASSWORD)])]), [inValue]);
});

test('a value row without a value leaves the default of a required variable in place', () => {
  const required = variable('x_Limit', '<isrequired>1</isrequired><defaultvalue>{broken</defaultvalue>', '100000003');
  const rows = entry('environmentvariabledefinitions/x_Limit/environmentvariablevalues.json', {
    environmentvariablevalues: { environmentvariablevalue: { iscustomizable: '1' } },
  });
  const found = findings(analyzeDataverse, [required, rows], ['DV-ENV-002', 'DV-ENV-003', 'DV-ENV-004']);
  assert.deepEqual(
    found.map(([rule]) => rule),
    ['DV-ENV-003'],
  );
});

test('the settings files of a profile are read as JSON and YAML, and an unreadable one is named', () => {
  const rows = `EnvironmentVariables:\n  - SchemaName: x_Hidden\n    Value: ${PASSWORD}\n`;
  const definition = variable('x_Hidden', '', '100000005');
  const settingsFiles = [
    { file: 'settings/dev.yml', text: rows },
    { file: 'settings/broken.json', text: '{' },
    { file: 'settings/missing.json', text: null },
  ];
  assert.deepEqual(variables([definition], { settingsFiles }), [
    ['dev.yml', `Variable 'x_Hidden', value: ${LITERAL}.`],
  ]);
  const unread = ['settings/broken.json', 'settings/missing.json', 'settings/other.json'];
  settingsFiles.push({ file: unread[2], text: '{"Variables":[]}' });
  const { settingsNotRead } = analyzeDataverse([], () => {}, { settingsFiles });
  assert.deepEqual(settingsNotRead, unread);
  assert.deepEqual(
    findings(analyzeDataverse, [], ['DV-SOURCE-001'], { settingsFiles }).map(([, file]) => file),
    unread,
  );
});

// @test-kind security: a value file that no deployment profile names holds secrets just as a named one does
test('a value file beside those of a profile is read, and no other file there', async (t) => {
  const acceptedFindings = [accepted('DV-ENV-001', 'deployment-profiles/UAT.json', 2)];
  const portal = exportedSecrets(t, { acceptedFindings });
  const secret = (SchemaName) => ({ SchemaName, Value: PASSWORD });
  const rows = { EnvironmentVariables: [secret('x_OtherApiKey'), secret('x_ThirdApiKey')] };
  portal.write('deployment-profiles/UAT.json', rows);
  portal.write('deployment-profiles/schema.json', {
    EnvironmentVariables: { SchemaName: 'x_ApiKey', Value: PASSWORD },
  });
  portal.write('deployment-profiles/list.json', { EnvironmentVariables: [{ name: 'x_ApiKey', Value: PASSWORD }] });
  portal.write('deployment-profiles/broken.json', '{ "EnvironmentVariables": [');
  portal.write('deployment-profiles/older/PROD.json', rows);
  const result = await portal.hosted('analyze', ...SITE, '--fail-on', 'none', '--json');
  const [report] = JSON.parse(result.stdout).reports;
  const { findings, coverage } = report.analysis;
  assert.equal(report.acceptedFindings[0].status, 'accepted', 'one entry with a count accepts the file');
  const files = findings.filter(({ file }) => file.startsWith('deployment-profiles/')).map(({ file }) => file);
  assert.deepEqual([...new Set(files)].toSorted(), ['deployment-profiles/DEV.json', 'deployment-profiles/UAT.json']);
  assert.deepEqual(coverage.deploymentSettings, { files: 2, notRead: [] });
  assert.ok(!result.stdout.includes(PASSWORD));
});

test('a settings file inside a source root is reported once', (t) => {
  const portal = smallPortal(t);
  const settings = { EnvironmentVariables: [{ SchemaName: 'x_ApiKey', Value: PASSWORD }] };
  const file = portal.write('portal/deploymentSettings.json', settings);
  const text = JSON.stringify(settings);
  const report = analyzeProject(portal.file('portal'), {
    settingsFiles: [{ file: 'portal/deploymentSettings.json', path: file, text }],
  });
  assert.equal(report.findings.filter(({ ruleId }) => ruleId === 'DV-ENV-001').length, 1);
});

test('a flow is read for literals in its requests, child flow inputs, parameters and connection references', () => {
  const place = (rule, where, form = LITERAL) => `${rule} Flow 'Orders', ${where}: ${form}.`;
  const input = (where, form) => place('FLOW-SEC-002', `action 'Call', input inputs.${where}`, form);
  assert.deepEqual(flow({ inputs: { queries: { code: KEY, country: 'NL' } } }), [input('queries.code')]);
  assert.deepEqual(flow({ inputs: { queries: { code: 'NL' } } }), []);
  assert.deepEqual(
    flow({ inputs: { authentication: { type: 'ActiveDirectoryOAuth', clientId: 'invented', secret: PASSWORD } } }),
    [input('authentication.secret')],
  );
  assert.deepEqual(flow({ inputs: { headers: { 'x-api-key': PASSWORD, accept: 'text/html' } } }), [
    input('headers.x-api-key'),
  ]);
  assert.deepEqual(flow({ inputs: { body: [{ target: SIGNED }] } }), [
    input('body[0].target', 'an address with a signature'),
  ]);
  const child = { action: { type: 'Workflow' }, inputs: { body: { appKey: PASSWORD, tokenLifetime: '10' } } };
  assert.deepEqual(flow(child), [input('body.appKey')]);
  assert.deepEqual(
    flow({
      parameters: { hidden: { type: 'SecureString', defaultValue: PASSWORD }, $connections: { defaultValue: {} } },
    }),
    [place('FLOW-SEC-005', "parameter 'hidden', defaultValue")],
  );
  assert.deepEqual(flow({ references: { shared: { connection: { apiKey: PASSWORD } } } }), [
    place('FLOW-SEC-005', 'connection reference shared.connection.apiKey'),
  ]);
  const dynamic = "@parameters('hidden')";
  const computed = {
    parameters: { x_ApiKey: { type: 'String', defaultValue: '' } },
    action: { trackedProperties: { secret: dynamic, order: 'invented' } },
    inputs: { headers: { 'x-api-key': dynamic }, queries: { code: dynamic } },
  };
  assert.deepEqual(flow(computed), []);
});

// @test-kind security: a literal credential in any member of a flow is reported with its place only
test('connector parameters, flow variables, lists and nested members are read for literals', () => {
  const input = (parts, where) =>
    assert.deepEqual(flow(parts), [`FLOW-SEC-002 Flow 'Orders', action 'Call', input inputs.${where}: ${LITERAL}.`]);
  const connector = (parameters) => ({ action: { type: 'OpenApiConnection' }, inputs: { parameters } });
  input(connector({ 'body/password': PASSWORD }), 'parameters.body/password');
  input(connector({ 'item/x_apikey': PASSWORD, 'item/name': 'invented' }), 'parameters.item/x_apikey');
  const variableOf = (type, inputs) => ({ action: { type }, inputs });
  input(
    variableOf('InitializeVariable', { variables: [{ name: 'apiKey', type: 'string', value: PASSWORD }] }),
    'variables[0].value',
  );
  input(variableOf('SetVariable', { name: 'apiKey', value: PASSWORD }), 'value');
  assert.deepEqual(flow(variableOf('SetVariable', { name: 'country', value: PASSWORD })), []);
  assert.deepEqual(flow(variableOf('SetVariable', { name: 'apiKey', value: "@parameters('key')" })), []);
  const child = (body) => ({ action: { type: 'Workflow' }, inputs: { body } });
  input(child({ auth: { appKey: PASSWORD } }), 'body.auth.appKey');
  input(child({ appKeys: [PASSWORD] }), 'body.appKeys[0]');
  const setting = (parts, where) =>
    assert.deepEqual(flow(parts), [`FLOW-SEC-005 Flow 'Orders', ${where}: ${LITERAL}.`]);
  setting(
    { parameters: { x_apikey: { type: 'Array', defaultValue: [PASSWORD] } } },
    "parameter 'x_apikey', defaultValue[0]",
  );
  setting(
    { parameters: { hidden: { type: 'SecureObject', defaultValue: { one: PASSWORD } } } },
    "parameter 'hidden', defaultValue.one",
  );
  setting({ action: { trackedProperties: { secret: [PASSWORD] } } }, "action 'Call', trackedProperties.secret[0]");
});

// @test-kind security: a place is made of names, and a name that is itself a credential is masked in it
test('a credential that is used as a name is masked in the place of a finding', () => {
  const masked = flow({
    parameters: { [KEY]: { type: 'SecureString', defaultValue: PASSWORD } },
    inputs: { body: { [KEY]: { password: PASSWORD }, [SIGNED]: { password: PASSWORD } } },
    references: { [`Of ${KEY}`]: { apiKey: PASSWORD } },
  });
  assert.equal(masked.length, 4);
  for (const detail of masked) {
    assert.ok(detail.includes('<key>'), 'the name is masked');
    for (const part of [KEY.slice(0, 12), KEY.slice(-12), PASSWORD]) assert.ok(!detail.includes(part));
  }
  const [named] = flow({ inputs: { body: { ProcessOrdersV2ForAllCustomers: { password: PASSWORD } } } });
  assert.match(named, /inputs\.body\.ProcessOrdersV2ForAllCustomers\.password/);
  const [[, detail]] = variables([withDefault(KEY, SIGNED)]);
  assert.equal(detail, "Variable '<key>', default value: an address with a signature.");
});

test('a Logic App resource is read for the values of its parameters, not for template expressions', () => {
  const resource = {
    type: 'Microsoft.Logic/workflows',
    name: 'orders',
    properties: {
      definition: workflow().properties.definition,
      parameters: { apiKey: { value: PASSWORD }, otherApiKey: { value: "[parameters('key')]" } },
    },
  };
  const found = findings(analyzeFlows, [entry('deployment.json', { resources: [resource] })], CREDENTIAL_RULES);
  assert.deepEqual(
    found.map(([rule, , detail]) => [rule, detail]),
    [['FLOW-SEC-005', `Flow 'orders', parameter 'apiKey', value: ${LITERAL}.`]],
  );
});

const SITE = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
const accepted = (code, file, count) => ({
  ...{ id: `known-${code.toLowerCase()}-${count}`, code, file, count },
  reason: 'The owner replaces it.',
  defect: 'https://tracker.example.test/items/7',
});

test('a run fails on the chosen rules whatever --fail-on is, and the option replaces those of the site', async (t) => {
  const portal = exportedSecrets(t, { analysis: { failOnRules: ['FLOW-SEC-005'] } });
  const configured = await portal.hosted('analyze', ...SITE, '--json');
  assert.equal(configured.status, 1);
  assert.deepEqual(JSON.parse(configured.stdout).reports[0].analysis.failOnRules, ['FLOW-SEC-005']);
  const none = await portal.hosted(
    'analyze',
    ...SITE,
    '--fail-on',
    'none',
    '--fail-on-rule',
    'DV-ENV-001,FLOW-SEC-002',
  );
  assert.equal(none.status, 1);
  assert.match(none.stdout, /\(fail on none and on DV-ENV-001, FLOW-SEC-002\)/);
  const other = await portal.hosted('analyze', ...SITE, '--fail-on-rule', 'DV-ENV-004');
  assert.equal(other.status, 0, other.stdout);
  const cleared = await portal.hosted('analyze', ...SITE, '--fail-on-rule', 'none', '--json');
  assert.equal(cleared.status, 0, cleared.stdout);
  assert.equal('failOnRules' in JSON.parse(cleared.stdout).reports[0].analysis, false);
  const doctor = JSON.parse((await portal.hosted('lense', 'doctor', ...SITE, '--json')).stdout);
  assert.ok(doctor.checks.includes('analysis'));
  assert.ok(doctor.reports[0].errors.some(({ code }) => code === 'analysis_failed'));
});

test('known findings that are accepted by count pass the chosen rule, and one more fails it', async (t) => {
  const portal = exportedSecrets(t, {
    analysis: { failOnRules: ['DV-ENV-001'] },
    acceptedFindings: [
      accepted('DV-ENV-001', 'deployment-profiles/DEV.json', 2),
      accepted('DV-ENV-001', 'environmentvariabledefinition.xml', 5),
    ],
  });
  const known = await portal.hosted('analyze', ...SITE);
  assert.equal(known.status, 0, known.stdout);
  portal.write(
    'solution/environmentvariabledefinitions/x_NewApiKey/environmentvariabledefinition.xml',
    withDefault('x_NewApiKey', PASSWORD).text,
  );
  const more = await portal.hosted('analyze', ...SITE, '--json');
  assert.equal(more.status, 1);
  const codes = JSON.parse(more.stdout).reports[0].errors.map(({ code }) => code);
  assert.deepEqual(
    codes.toSorted((a, b) => a.localeCompare(b)),
    ['ACCEPTED_FINDING_EXCEEDED', 'analysis_failed'],
  );
});

test('a file that a chosen rule cannot read fails the run and is named', async (t) => {
  const portal = exportedSecrets(t);
  const settings = 'deployment-profiles/DEV.json';
  const definition = 'solution/environmentvariabledefinitions/x_Broken/environmentvariabledefinition.xml';
  const workflowFile = 'solution/Workflows/Broken.json';
  const good = { EnvironmentVariables: [] };
  const repaired = {
    [settings]: good,
    [definition]: variable('x_Broken', '').text,
    [workflowFile]: workflow(),
  };
  // Rules without a finding here, so that only the unreadable file can fail the run.
  const run = (rule, failOn = 'none') =>
    portal.hosted('analyze', ...SITE, '--fail-on', failOn, '--fail-on-rule', rule, '--json');
  const analysisOf = ({ stdout }) => JSON.parse(stdout).reports[0].analysis;
  portal.write(settings, good);
  assert.equal((await run('DV-ENV-004')).status, 0);
  const broken = [
    [settings, `${JSON.stringify(good)}\n,`, 'DV-ENV-004'],
    [definition, '<environmentvariabledefinition schemaname="x_Broken">', 'DV-ENV-004'],
    [workflowFile, '{', 'FLOW-SEC-004'],
    [workflowFile, { clientdata: '{' }, 'FLOW-SEC-004'],
    [workflowFile, { properties: { definition: { triggers: {}, actions: [] } } }, 'FLOW-SEC-004'],
  ];
  for (const [file, text, rule] of broken) {
    portal.write(file, text);
    const result = await run(rule);
    assert.equal(result.status, 1, `${file} ${rule}`);
    const analysis = analysisOf(result);
    assert.equal(analysis.complete, false);
    assert.ok(
      analysis.findings.some(
        (finding) => finding.file.endsWith(file.split('/').at(-1)) && /-(?:SOURCE|DEF)-001$/.test(finding.ruleId),
      ),
    );
    const shown = await portal.hosted('analyze', ...SITE, '--fail-on', 'none', '--fail-on-rule', rule);
    assert.match(shown.stdout, /INCOMPLETE/);
    assert.equal((await run('none')).status, 0, 'a run that gates nothing only reports it');
    portal.write(file, repaired[file]);
  }
});

test('a rule that does not exist is refused, in the option, the settings and the API', async (t) => {
  const portal = exportedSecrets(t, { analysis: { failOnRules: ['DV-ENV-01'] } });
  const configured = await portal.hosted('analyze', ...SITE);
  assert.equal(configured.status, 1);
  assert.match(configured.stdout, /sites\.contoso\.analysis\.failOnRules names the unknown analysis rule/);
  const option = await portal.hosted('analyze', ...SITE, '--fail-on-rule', 'DV-ENV-1', '--json');
  assert.equal(JSON.parse(option.stdout).error.code, 'invalid_argument');
  assert.throws(() => analyzeProject(portal.file('portal'), { failOnRules: ['x'] }), /unknown analysis rule "x"/);
  assert.throws(() => analyzeProject(portal.file('portal'), { failOnRules: 'DV-ENV-001' }), /must be a list/);
});

test('preflight fails on a chosen finding code and refuses an analysis rule, which it never reports', async (t) => {
  const portal = smallPortal(t);
  const preflight = (codes) => portal.hosted('mirage', 'preflight', ...SITE, '--json', '--fail-on-rule', codes);
  const found = await preflight('DATA_MODEL_NOT_DECLARED,INVENTED_CODE');
  assert.equal(found.status, 1, found.stderr);
  assert.deepEqual(JSON.parse(found.stdout).failOnRules, { DATA_MODEL_NOT_DECLARED: 1, INVENTED_CODE: 0 });
  assert.equal((await preflight('INVENTED_CODE')).status, 0);
  const refused = await preflight('DV-ENV-001');
  assert.equal(refused.status, 2);
  assert.match(refused.stdout + refused.stderr, /is an analysis rule/);
});
