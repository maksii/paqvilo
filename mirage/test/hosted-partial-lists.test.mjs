// @test-kind contract: what a capture cannot know is not readable and never a difference: a list that can lack records, and a hash of another key (mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { hostedSite, recordId } from './support/hosted-site.mjs';

const permission = (id, name) => ({
  adx_entitypermissionid: id,
  adx_entityname: name,
  adx_entitylogicalname: 'x_order',
  adx_scope: 756150000,
  adx_read: true,
  adx_write: false,
  adx_entitypermission_webrole: [],
});
const FIELDS = { entitylogicalname: 'x_order', scope: 756150000, read: true };
const NOT_LISTED = /may not read every record of this kind, so the hosted site can have it/;

/** A site with the permissions Orders and Items, of which the capture finds the first. */
function permissions(t, options) {
  const site = hostedSite(t, {
    records: [['tablepermission', recordId(1), 'Orders', { ...FIELDS, adx_entitypermission_webrole: [] }]],
    ...options,
  });
  for (const [number, name] of [
    [1, 'Orders'],
    [2, 'Items'],
  ])
    site.write(`portal/table-permissions/${name}.tablepermission.yml`, permission(recordId(number), name));
  return site;
}
const ofItems = ({ rows }) => rows.filter(({ recordId: id }) => id === recordId(2));

for (const [model, standard] of [
  ['enhanced', undefined],
  ['standard', {}],
]) {
  test(`a record that a partial list of the ${model} data model lacks is not readable, and no draft switches it off`, async (t) => {
    const site = permissions(t, { standard, depth: 'Basic' });
    const { notices } = await site.capture();
    assert.match(notices.join('\n'), /may not read every record of .*tablepermission/);
    site.write('mine.yml', {
      corrections: [
        {
          id: 'items-read',
          purpose: 'matches-live',
          reason: 'The hosted site lets everyone read them.',
          evidence: 'Seen on the hosted site.',
          changesAccess: true,
          target: { tablepermission: recordId(2) },
          field: 'write',
          expect: false,
          set: true,
        },
      ],
    });
    const catalogue = JSON.parse(fs.readFileSync(site.file('paqvilo.config.yml'), 'utf8'));
    catalogue.sites.contoso.mirage.corrections = 'mine.yml';
    site.write('paqvilo.config.yml', catalogue);
    const { comparison } = await site.compare('--draft', 'draft.yml');
    const rows = ofItems(comparison);
    assert.ok(rows.length);
    for (const row of rows) {
      assert.equal(row.result, 'not-readable');
      assert.match(row.why, NOT_LISTED);
    }
    assert.deepEqual(
      comparison.corrections.map(({ id, outcome }) => [id, outcome]),
      [['items-read', 'not-readable']],
    );
    assert.doesNotMatch(fs.readFileSync(site.file('draft.yml'), 'utf8'), /active: false/);
  });

  test(`a record that a whole list of the ${model} data model lacks is only here`, async (t) => {
    const site = permissions(t, { standard, depth: 'Global' });
    const { notices } = await site.capture();
    assert.doesNotMatch(notices.join('\n'), /may not read every record/);
    const { comparison } = await site.compare();
    assert.deepEqual(
      ofItems(comparison).map(({ result }) => result),
      ['local-only'],
    );
  });
}

test('a variable whose value the person may not read is not compared with its default', async (t) => {
  const variables = [{ name: 'x_Mode', hosted: null, defaultValue: 'default' }];
  const resultsWith = async (depth) => {
    const site = hostedSite(t, { records: [], variables, depth });
    site.write('portal/sitesetting.yml', [
      { adx_sitesettingid: recordId(1), adx_name: 'Orders/Mode', adx_source: 1, adx_envvar_schema: 'x_Mode' },
      { adx_sitesettingid: recordId(2), adx_name: 'Orders/More', adx_source: 1, adx_envvar_schema: 'x_More' },
    ]);
    const { capture } = await site.capture();
    const { comparison } = await site.compare();
    return {
      found: capture.variables.found,
      rows: comparison.rows.filter(({ kind }) => kind === 'environmentvariable'),
    };
  };
  const basic = await resultsWith('Basic');
  assert.deepEqual(
    basic.found.map(({ name, valueUnread }) => [name, valueUnread]),
    [['x_Mode', true]],
  );
  assert.ok(basic.rows.every(({ result }) => result === 'not-readable'));
  const global = await resultsWith('Global');
  assert.ok(global.found.every((variable) => !Object.hasOwn(variable, 'valueUnread')));
});

test('a secret that another key hashed is not readable, and differs only under its own key', async (t) => {
  const PAGES = { pages: { source: 'deployment-profiles/dev.yml' } };
  const secret = (value) => [['sitesetting', recordId(1), 'Orders/ApiPassword', { value }]];
  const records = secret('invented-secret-1');
  const site = hostedSite(t, {
    records,
    environments: { dev: 'https://dev.example.test', test: 'https://test.example.test' },
    mirage: { deploymentProfiles: { default: 'dev', profiles: { dev: PAGES, test: PAGES } } },
  });
  site.write('portal/sitesetting.yml', [
    { adx_sitesettingid: recordId(1), adx_name: 'Orders/ApiPassword', adx_value: 'invented-secret-1' },
  ]);
  const rowOf = async (env) => {
    const { stdout } = await site.hosted('mirage', 'compare-hosted', '--env', env, '--json');
    return JSON.parse(stdout).comparisons[0].rows.find(
      ({ kind, field }) => kind === 'sitesetting' && field === 'value',
    );
  };
  await site.capture({ env: 'test' });
  assert.equal((await rowOf('test')).result, 'equal');
  const key = site.file('.paqvilo/hosted-configuration/hash.key');
  fs.rmSync(key);
  assert.equal((await rowOf('test')).result, 'not-readable');
  records.splice(0, 1, ...secret('invented-secret-2'));
  const { file } = await site.capture();
  const row = await rowOf('test');
  assert.equal(row.result, 'not-readable');
  assert.match(row.why, /hash\.key.*take a new capture/);
  assert.equal((await rowOf('dev')).result, 'differs');
  // The capture names the key and does not hold it.
  const stored = fs.readFileSync(file, 'utf8');
  for (const encoding of ['hex', 'base64']) assert.ok(!stored.includes(fs.readFileSync(key).toString(encoding)));
});
