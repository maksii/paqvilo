// @test-kind contract: local normalized record checks report evidence without resolving live configuration.
import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeRecords, recordRules } from '../lense/analysis/record-rules.mjs';

function setting(name, value, extra = {}) {
  return { kind: 'sitesetting', file: `${name}.yml`, line: 1, column: 1, fields: { name, value, ...extra } };
}

function role(id, fields = {}) {
  return { kind: 'webrole', id, file: `${id}.yml`, line: 1, column: 1, fields };
}

function findings(records) {
  const found = [];
  analyzeRecords(records, (id, record, field) => found.push({ id, file: record.file, field }));
  return found;
}

function ids(records) {
  return findings(records).map((finding) => finding.id);
}

test('record rule registry has unique IDs and actionable metadata', () => {
  assert.equal(new Set(recordRules.map((rule) => rule.id)).size, recordRules.length);
  for (const rule of recordRules) {
    assert.ok(['error', 'warning', 'hint'].includes(rule.severity));
    assert.ok(rule.title && rule.message && rule.remediation && rule.category && rule.confidence);
    assert.ok(rule.references.every((reference) => reference.startsWith('https://')));
  }
});

test('enabled Web API requires explicit columns or a view and supports both sources', () => {
  const enabled = setting('Webapi/sample_entry/enabled', 'True');
  assert.deepEqual(ids([enabled]), ['PP-API-002']);
  assert.deepEqual(ids([enabled, setting('Webapi/sample_entry/fields', 'sample_name')]), []);
  assert.deepEqual(ids([enabled, setting('Webapi/sample_entry/UseFieldsFromView', 'true')]), ['PP-API-003']);
  assert.deepEqual(
    ids([
      enabled,
      setting('Webapi/sample_entry/UseFieldsFromView', 'true'),
      setting('Webapi/sample_entry/fields', 'sample_name'),
    ]),
    ['PP-API-003'],
  );
  assert.deepEqual(ids([enabled, setting('Webapi/sample_entry/UseFieldsFromView', 'false')]), ['PP-API-002']);
});

test('wildcard configuration is reported without a suggested guessed replacement', () => {
  const wildcard = setting('Webapi/sample_entry/fields', ' * ');
  assert.deepEqual(findings([wildcard]), [{ id: 'PP-API-001', file: wildcard.file, field: 'value' }]);
  assert.deepEqual(ids([setting('Webapi/sample_entry/fields', 'sample_name,sample_code')]), []);
});

test('disabled, unknown and inactive settings do not establish missing fields', () => {
  assert.deepEqual(
    ids([
      setting('Webapi/sample_first/enabled', 'false'),
      setting('Webapi/sample_second/enabled', '1'),
      setting('Webapi/sample_third/enabled', 'true', { statecode: 1 }),
      setting('Webapi/sample_fourth/enabled', 'true', { source: 1 }),
    ]),
    ['PP-CONFIG-002', 'PP-CONFIG-002'],
  );
});

test('environment-backed companion settings keep the effective allowlist unresolved', () => {
  for (const extra of [{ source: 1 }, { environmentvariableid: 'sample-reference' }]) {
    assert.deepEqual(
      ids([setting('Webapi/sample_entry/enabled', 'true'), setting('Webapi/sample_entry/fields', '', extra)]),
      ['PP-CONFIG-002'],
    );
  }
  assert.deepEqual(
    ids([
      setting('Webapi/sample_entry/enabled', 'true'),
      setting('Webapi/sample_entry/UseFieldsFromView', '${SAMPLE_VIEW}'),
    ]),
    ['PP-CONFIG-002'],
  );
});

test('duplicate settings are unresolved even with matching literal values', () => {
  for (const second of ['sample_name', 'sample_other']) {
    assert.deepEqual(
      ids([
        setting('Webapi/sample_entry/enabled', 'true'),
        setting('Webapi/sample_entry/fields', 'sample_name'),
        { ...setting('Webapi/sample_entry/fields', second), file: 'duplicate.yml' },
      ]),
      ['PP-CONFIG-001', 'PP-CONFIG-001'],
    );
  }
});

test('settings are grouped by website and inactive duplicates are ignored', () => {
  assert.deepEqual(
    ids([
      setting('Webapi/sample_entry/enabled', 'true', { websiteid: 'site-a' }),
      setting('Webapi/sample_entry/fields', 'sample_name', { websiteid: 'site-b' }),
      setting('Webapi/sample_entry/enabled', 'false', { websiteid: 'site-a', statecode: '1' }),
    ]),
    ['PP-API-002'],
  );
});

test('explicit performance and security opt-outs have precise negative controls', () => {
  assert.deepEqual(
    ids([
      setting('Header/OutputCache/Enabled', 'false'),
      setting('Footer/OutputCache/Enabled', false),
      setting('Webapi/error/innererror', true),
      setting('Site/EnableDefaultHtmlEncoding', 'False'),
    ]),
    ['PP-PERF-001', 'PP-PERF-001', 'PP-SEC-001', 'PP-SEC-002'],
  );
  assert.deepEqual(
    ids([
      setting('Header/OutputCache/Enabled', 'true'),
      setting('Webapi/error/innererror', 'false'),
      setting('Site/EnableDefaultHtmlEncoding', 'true'),
    ]),
    [],
  );
});

// @test-kind security: reports contain only registry IDs and anchors, never literal credentials.
test('identity secret review excludes environment references and never exposes their values', () => {
  const secret = 'Invented-credential-9384';
  const result = findings([
    setting('Authentication/OpenIdConnect/Sample/ClientSecret', secret),
    setting('Authentication/Sample/AppSecret', '', {}),
    setting('Authentication/Sample/ConsumerSecret', secret, { source: 1 }),
    setting('Authentication/Other/ClientSecret', secret, { environmentvariableid: 'sample-ref' }),
    setting('Authentication/Placeholder/ClientSecret', '${SAMPLE_SECRET}'),
  ]);
  assert.equal(result.length, 4);
  assert.equal(result[0].id, 'PP-SEC-003');
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.deepEqual(
    result.slice(1).map((finding) => finding.id),
    ['PP-CONFIG-002', 'PP-CONFIG-002', 'PP-CONFIG-002'],
  );
});

const connection = 'AppInsights/ConnectionString';
const categories = 'AppInsights/EnabledTelemetryTypes';
const instrumentationKey = '00000000-0000-0000-0000-000000000001';
const insights = 'InstrumentationKey=' + instrumentationKey + ';IngestionEndpoint=https://ingest.invalid/';

test('Power Pages server telemetry needs both active settings on the same website in the same root', () => {
  const configured = setting(connection, insights, { websiteid: { id: 'SITE-A' } });
  const selected = setting(categories, 'All', { websiteid: 'site-a' });
  assert.deepEqual(ids([setting('Other/Setting', 'value')]), []);
  assert.deepEqual(ids([configured, selected, setting(categories, 'invalid', { statecode: 1 })]), []);
  assert.deepEqual(ids([configured, setting(categories, 'All', { websiteid: 'site-b' })]), ['PP-AI-001', 'PP-AI-001']);
  assert.deepEqual(ids([configured, { ...selected, rootId: 'other' }]), ['PP-AI-001', 'PP-AI-001']);
  assert.deepEqual(ids([selected, setting(connection, insights, { websiteid: 'site-a', statecode: '1' })]), [
    'PP-AI-001',
  ]);
  for (const missing of ['', '  ', null, undefined]) {
    assert.deepEqual(ids([setting(connection, missing), setting(categories, 'All')]), ['PP-AI-001']);
    assert.deepEqual(ids([setting(connection, insights), setting(categories, missing)]), ['PP-AI-001']);
  }
});

test('telemetry checks distinguish unsupported categories and malformed Azure Monitor connection strings', () => {
  const configured = setting(connection, insights);
  const selected = setting(categories, 'Requests, Traces, Dependencies, Exceptions, AuthEvents');
  assert.deepEqual(ids([configured, selected]), []);
  assert.deepEqual(ids([configured, setting(categories.toLowerCase(), ' requests, traces ')]), []);
  assert.deepEqual(
    ids([
      setting(connection, 'EndpointSuffix=ai.example.test;InstrumentationKey=' + instrumentationKey + ';'),
      selected,
    ]),
    [],
  );
  for (const bad of [
    instrumentationKey,
    'InstrumentationKey=bad',
    insights + ';broken',
    insights + ';' + insights,
    insights + 'x'.repeat(4096),
  ]) {
    assert.deepEqual(ids([setting(connection, bad), selected]), ['PP-AI-002']);
  }
  for (const bad of ['PageViews', 'Requests,,Dependencies', 'Traces,Unknown', 'All,Traces']) {
    assert.deepEqual(ids([configured, setting(categories, bad)]), ['PP-AI-003']);
  }
});

test('unresolved, duplicate and externally bound telemetry settings do not establish an invalid pair', () => {
  const selected = setting(categories, 'AuthEvents');
  const configured = setting(connection, insights);
  for (const external of [
    setting(connection, '${EXAMPLE_CONNECTION}'),
    setting(connection, 'InstrumentationKey=%EXAMPLE_KEY%'),
    setting(connection, 'stale', { source: 1 }),
    setting(connection, { expression: 'external' }),
  ])
    assert.deepEqual(ids([external, selected]), ['PP-CONFIG-002']);
  assert.deepEqual(ids([configured, setting(categories, '', { environmentvariableid: 'sample' })]), ['PP-CONFIG-002']);
  assert.deepEqual(ids([configured, selected, setting(categories.toUpperCase(), 'Unknown')]), [
    'PP-CONFIG-001',
    'PP-CONFIG-001',
  ]);
});

// @test-kind security: storage account credentials are reported separately from ingestion identifiers and placeholders.
test('Power Pages storage connection strings warn only for literal account keys', () => {
  for (const name of ['WebFiles/CloudStorageAccount', 'FileStorage/CloudStorageAccount']) {
    assert.deepEqual(ids([setting(name, 'AccountName=test;AccountKey=invented==')]), ['PP-SEC-005']);
    assert.deepEqual(ids([setting(name.toLowerCase(), ' accountKEY = invented== ;AccountName=test')]), ['PP-SEC-005']);
    assert.deepEqual(ids([setting(name, 'AccountKey=${SAMPLE_STORAGE_KEY}')]), ['PP-CONFIG-002']);
    assert.deepEqual(ids([setting(name, 'AccountKey=@Microsoft.KeyVault(Example)')]), ['PP-CONFIG-002']);
    assert.deepEqual(ids([setting(name, '', { source: '1' })]), ['PP-CONFIG-002']);
    const mixed = setting(name, 'AccountName=${ACCOUNT};AccountKey=invented==');
    assert.deepEqual(ids([mixed]), ['PP-SEC-005', 'PP-CONFIG-002']);
    assert.deepEqual(ids([mixed, setting(name, 'AccountKey=%EXAMPLE_KEY%')]), [
      'PP-SEC-005',
      'PP-CONFIG-001',
      'PP-CONFIG-001',
    ]);
    for (const value of [
      'AccountName=test',
      'AccountKey= ;AccountName=test',
      'UseDevelopmentStorage=true',
      'OtherAccountKey=example',
    ]) {
      assert.deepEqual(ids([setting(name, value)]), []);
    }
  }
});

test('default web roles are counted per website and ignore inactive records', () => {
  assert.deepEqual(
    ids([
      role('one', { websiteid: 'a', anonymoususersrole: true, authenticatedusersrole: true }),
      role('two', { websiteid: 'a', anonymoususersrole: 'true', authenticatedusersrole: 'true' }),
      role('other-site', { websiteid: 'b', anonymoususersrole: true }),
      role('inactive', { websiteid: 'b', anonymoususersrole: true, statecode: 1 }),
    ]),
    ['PP-ROLE-001', 'PP-ROLE-001', 'PP-ROLE-002', 'PP-ROLE-002'],
  );
});

test('repeated representation of one role is not a duplicate default identity', () => {
  assert.deepEqual(
    ids([
      role('sample-id', { anonymoususersrole: true }),
      { ...role('SAMPLE-ID', { anonymoususersrole: true }), file: 'representation.yml' },
    ]),
    [],
  );
});

test('aggregate records without IDs retain distinct source identities', () => {
  const first = { ...role('', { anonymoususersrole: true }), file: 'roles.yml', line: 2, column: 1 };
  const second = { ...first, line: 8 };
  assert.deepEqual(ids([first, second]), ['PP-ROLE-001', 'PP-ROLE-001']);
});

test('normalized ID fields and website lookups preserve identity and site isolation', () => {
  assert.deepEqual(
    ids([
      role('', { id: 'one', websiteid: { id: 'site-a' }, anonymoususersrole: true }),
      { ...role('', { id: 'ONE', websiteid: { id: 'SITE-A' }, anonymoususersrole: true }), file: 'other.yml' },
      role('', { id: 'two', websiteid: { id: 'site-b' }, anonymoususersrole: true }),
    ]),
    [],
  );
});

test('mixed wildcard tokens warn without matching asterisk-like column strings', () => {
  assert.deepEqual(ids([setting('Webapi/sample_entry/fields', 'sample_name, *')]), ['PP-API-004']);
  assert.deepEqual(ids([setting('Webapi/sample_entry/fields', 'sample_name,sample_*')]), []);
});

test('unknown view flags and non-string field values remain unresolved', () => {
  for (const companion of [
    setting('Webapi/sample_entry/UseFieldsFromView', 'unknown'),
    setting('Webapi/sample_entry/fields', { expression: 'external' }),
  ]) {
    assert.deepEqual(ids([setting('Webapi/sample_entry/enabled', 'true'), companion]), ['PP-CONFIG-002']);
  }
});

test('duplicate views suppress missing-column and published-view conclusions', () => {
  assert.deepEqual(
    ids([
      setting('Webapi/sample_entry/enabled', 'true'),
      setting('Webapi/sample_entry/UseFieldsFromView', 'true'),
      { ...setting('Webapi/sample_entry/UseFieldsFromView', 'false'), file: 'other.yml' },
    ]),
    ['PP-CONFIG-001', 'PP-CONFIG-001'],
  );
});

// @test-kind observation: hosted session F1 (2026-11-26, summary-F1.md AUTH-02e): the security role generated for a Custom Access permission dropped its link-entity joins on a disposable site and a partially migrated one.
test('a Custom Access permission filtered through joins is reported as widened on the hosted site', () => {
  const permission = (id, fields) => ({
    kind: 'tablepermission',
    id,
    file: `${id}.tablepermission.yml`,
    line: 1,
    column: 1,
    fields,
  });
  const joined =
    '<fetch><entity name="sample_item"><link-entity name="contact" from="contactid" to="sample_contactid"/></entity></fetch>';
  assert.deepEqual(findings([permission('custom', { scope: 756150005, permissionfetchxml: joined })]), [
    { id: 'PP-PERM-001', file: 'custom.tablepermission.yml', field: 'permissionfetchxml' },
  ]);
  assert.deepEqual(
    ids([
      permission('root-only', {
        scope: '756150005',
        permissionfetchxml:
          '<fetch><entity name="sample_item"><filter><condition attribute="sample_name" operator="eq" value="x"/></filter></entity></fetch>',
      }),
      permission('global', { scope: 756150000, permissionfetchxml: joined }),
      permission('inactive', { scope: 756150005, permissionfetchxml: joined, statecode: 1 }),
    ]),
    [],
  );
});

// @test-kind observation: hosted session F1 (2026-11-26, summary-F1.md AUTH-03c, runs a2 and b2): with Webapi/mspp_webrole enabled, /_api/mspp_webroles returned the web roles of every site in the environment and columns outside the fields list.
test('an enabled web role table is reported as a hosted disclosure', () => {
  assert.deepEqual(ids([setting('Webapi/mspp_webrole/enabled', 'true')]), ['PP-SEC-004', 'PP-API-002']);
  assert.deepEqual(
    ids([setting('Webapi/mspp_webrole/enabled', 'true'), setting('Webapi/mspp_webrole/fields', 'mspp_name')]),
    ['PP-SEC-004'],
  );
  assert.deepEqual(ids([setting('Webapi/mspp_webrole/enabled', 'false')]), []);
});
