// @test-kind contract: every report of a run says which corrections applied and which are no longer needed (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { hostedCli } from '../../test/helpers/cli-host.mjs';
import {
  correctionFindings,
  correctionRequirements,
  correctionsReport,
  targetText,
} from '../lib/corrections-report.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { preflight } from '../lib/preflight.mjs';
import { correctionsSite, DEFECT, entry, ID, REPAIRED } from './support/corrections-site.mjs';

const quotes = entry({
  id: 'quotes',
  target: { webtemplate: 'Orders - Reports' },
  replace: [{ find: DEFECT, with: REPAIRED }],
});
const fields = entry({
  id: 'fields',
  purpose: 'matches-live',
  defect: undefined,
  evidence: 'Seen on 2026-11-02.',
  target: { sitesetting: 'Webapi/x_order/fields' },
  include: ['x_status'],
  changesAccess: true,
});
const done = entry({ id: 'done', target: { sitesetting: 'Orders/Mode' }, expect: 'full', set: 'simple' });
const gone = entry({ id: 'gone', target: { contentsnippet: 'None' }, expect: 'a', set: 'b' });
const moved = entry({ id: 'moved', target: { contentsnippet: ID.titleEnglish }, expect: 'Order', set: 'All orders' });
const onTest = entry({
  id: 'on-test',
  profiles: ['test'],
  target: { contentsnippet: ID.dialog },
  expect: 'test',
  set: 'x',
});
const ALL = [quotes, fields, done, gone, moved, onTest];
const LINE =
  'Corrections: 2 applied (1 fixes a defect, 1 changes access), 1 no longer needed, 1 not matching the source, 1 without a record, 1 not selected';

async function project(t, entries = ALL, mirage) {
  const site = await correctionsSite(t);
  await site.writeCorrections(entries);
  await site.catalogue(mirage);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/.test(key)));
  const cli = async (...args) => {
    const result = await hostedCli(args, { cwd: site.root, env, signal: t.signal });
    return { ...result, json: () => JSON.parse(result.stdout) };
  };
  return { ...site, cli };
}
const statuses = ({ entries }) => Object.fromEntries(entries.map(({ id, status }) => [id, status]));
const STATUSES = {
  quotes: 'applied',
  fields: 'applied',
  done: 'not-needed',
  gone: 'target-missing',
  moved: 'source-changed',
  'on-test': 'not-selected',
};

test('the report has one line, the counts and a row for each entry, without portal values', async (t) => {
  const { load } = await correctionsSite(t);
  const { active, portal } = await load(ALL, { profile: 'dev' });
  const report = correctionsReport(active, portal);
  assert.equal(report.line, LINE);
  assert.deepEqual(report.applied, ['quotes', 'fields']);
  assert.deepEqual(statuses(report), STATUSES);
  assert.equal(report.entries[1].changesAccess, true);
  assert.ok(!JSON.stringify(report).includes(DEFECT), 'the values are in the report of the command only');
  assert.equal(correctionsReport(null).line, null);
});

test('each entry that no longer matches gives one warning with what to do', async (t) => {
  const { load } = await correctionsSite(t);
  const { active, portal } = await load(ALL, { profile: 'dev' });
  const report = correctionsReport(active, portal);
  assert.deepEqual(
    correctionFindings(report).map(({ code, correction, severity }) => [code, correction, severity]),
    [
      ['CORRECTION_NOT_NEEDED', 'done', 'warning'],
      ['CORRECTION_TARGET_MISSING', 'gone', 'warning'],
      ['CORRECTION_SOURCE_CHANGED', 'moved', 'warning'],
    ],
  );
  assert.match(
    correctionFindings(report)[0].message,
    /Correction done \(sitesetting Orders\/Mode, value\).*Delete the entry/,
  );
  assert.deepEqual(
    correctionRequirements(report).map(({ id, status }) => [id, status]),
    [
      ['correction:quotes', 'satisfied'],
      ['correction:fields', 'satisfied'],
      ['correction:done', 'missing'],
      ['correction:gone', 'missing'],
      ['correction:moved', 'missing'],
    ],
  );
  assert.equal(
    targetText({ table: 'webpage', record: 'Home', language: 'de-DE' }, 'copy'),
    'webpage Home (de-DE), copy',
  );
});

test('mirage inspect reports the corrections, their warnings and the records that the profile changes', async (t) => {
  const { cli } = await project(t);
  const result = await cli('mirage', 'inspect', '--site', 'contoso', '--json');
  assert.equal(result.status, 0, result.stderr);
  const report = result.json();
  assert.equal(report.corrections.line, LINE);
  assert.deepEqual(statuses(report.corrections), STATUSES);
  const text = JSON.stringify(report);
  assert.match(text, /CORRECTION_NOT_NEEDED/);
  assert.match(JSON.stringify(report.profileChanges), new RegExp(ID.dialog), 'the snippet that the dev profile sets');
});

test('every command reads the facts, profiles and corrections of a catalogue site that links a project', async (t) => {
  const site = await project(t, [entry({ ...onTest, id: 'shared' })], {
    project: 'mirage.project.yml',
    solutionRoots: undefined,
    dataModel: 'enhanced',
    deploymentProfiles: {
      default: 'test',
      profiles: { test: { pages: 'profiles/test.yml' }, dev: { pages: 'profiles/dev.yml' } },
    },
  });
  await site.write('corrections/portal.yml', { corrections: [entry({ ...onTest, id: 'portal' })] });
  const portals = {
    'without its own': {},
    'with its own': {
      corrections: 'corrections/portal.yml',
      deploymentProfiles: { default: 'dev', profiles: { dev: { pages: 'profiles/dev.yml' } } },
    },
  };
  for (const [title, own] of Object.entries(portals)) {
    const portal = { id: 'main', path: 'portal', ...own };
    await site.write('mirage.project.yml', {
      version: 1,
      project: { id: 'orders' },
      defaultPortal: 'main',
      portals: [portal],
    });
    const report = async (...command) => {
      const result = await site.cli(...command, '--site', 'contoso', '--json');
      assert.ok(result.stdout.startsWith('{'), `${command.join(' ')}: ${result.stderr}`);
      return result.json();
    };
    const applied = [{ id: 'shared', status: 'applied' }];
    const listed = ({ entries }) => entries.map(({ id, status }) => ({ id, status }));
    const [inspected] = (await report('mirage', 'inspect')).portals;
    assert.equal(inspected.profileSelection.profile, 'test', title);
    assert.equal(inspected.dataModel, 'enhanced', title);
    assert.deepEqual(listed(inspected.corrections), applied, title);
    assert.deepEqual(listed((await report('mirage', 'preflight')).corrections), applied, title);
    assert.deepEqual(listed(await report('mirage', 'corrections')), applied, title);
    assert.deepEqual(listed((await report('mirage', 'bootstrap-report')).inputs.corrections), applied, title);
    const { profiles } = await report('mirage', 'compare-profiles');
    assert.deepEqual(profiles.map(({ id }) => id).toSorted(), ['dev', 'test'], title);
    const doctor = JSON.stringify(await report('lense', 'doctor', '--mirage'));
    assert.match(doctor, /site\.yml"\],"configured":1/, title);
  }
});

test('mirage inspect takes the switch', async (t) => {
  const { cli } = await project(t);
  const applied = async (value) =>
    (await cli('mirage', 'inspect', '--site', 'contoso', '--json', '--corrections', value)).json().corrections;
  assert.deepEqual((await applied('faithful')).applied, ['fields']);
  const none = await applied('none');
  assert.deepEqual(none.applied, []);
  assert.match(none.line, /^Corrections \(none\): 0 applied/);
  const refused = await cli('mirage', 'inspect', '--site', 'contoso', '--json', '--corrections', 'some');
  assert.equal(refused.status, 1);
  assert.match(refused.stdout + refused.stderr, /all.*faithful.*none/);
});

test('a site without corrections has no such section', async (t) => {
  const { cli } = await project(t, [], { corrections: undefined });
  const report = (await cli('mirage', 'inspect', '--site', 'contoso', '--json')).json();
  assert.equal(report.corrections, undefined);
});

test('mirage preflight reports the switch and fails under --strict for an entry that is no longer needed', async (t) => {
  const { cli, writeCorrections } = await project(t);
  const run = (...args) => cli('mirage', 'preflight', '--site', 'contoso', ...args);
  const report = (await run('--json')).json();
  const rows = report.requirements.filter(({ kind }) => kind === 'correction');
  assert.equal(rows.length, 5);
  assert.equal(report.corrections.line, LINE);
  assert.notEqual((await run('--strict', '--json')).status, 0);
  assert.match((await run()).stdout, /Corrections: 2 applied/);
  await writeCorrections([quotes, fields]);
  const strict = (await run('--strict', '--json')).json();
  assert.ok(
    strict.requirements.filter(({ kind }) => kind === 'correction').every(({ status }) => status === 'satisfied'),
  );
});

test('preflight as a function reads the pinned switch of the state', async (t) => {
  const site = await correctionsSite(t);
  await site.writeCorrections([quotes]);
  const run = (corrections) =>
    preflight({
      sourceDir: site.sourceDir,
      projectRoot: site.root,
      solutionRoots: [],
      corrections: { ...resolveCorrections('corrections/site.yml', site.root), ...corrections },
    });
  assert.deepEqual((await run()).corrections.applied, ['quotes']);
  assert.deepEqual((await run({ apply: 'none' })).corrections.applied, []);
});

test('bootstrap-report and a sweep of the pages say which corrections applied', async (t) => {
  const { cli } = await project(t);
  const bootstrap = (await cli('mirage', 'bootstrap-report', '--site', 'contoso', '--json')).json();
  assert.equal(bootstrap.inputs.corrections.line, LINE);
  const sweep = (...args) => cli('mirage', 'render-sweep', '--site', 'contoso', '--json', ...args);
  const all = (await sweep()).json();
  assert.equal(all.corrections.line, LINE);
  assert.deepEqual(statuses(all.corrections), STATUSES);
  const none = (await sweep('--corrections', 'none')).json();
  assert.equal(none.corrections.apply, 'none');
  assert.deepEqual(none.corrections.applied, []);
});

test('the inventories count the corrected portal and name the entry of each corrected item', async (t) => {
  const request = "fetch('/_api/x_orders?$select=x_name');";
  const called = entry({
    id: 'called',
    target: { webpage: ID.homeEnglish },
    field: 'customjavascript',
    replace: [{ find: 'window.home = 1;', with: `${request} {{ x_unknown.title }} {% x_bogus %}` }],
  });
  const variable = entry({
    id: 'variable',
    target: { environmentVariable: 'x_Region' },
    expect: null,
    set: 'north',
  });
  const { cli } = await project(t, [...ALL, called, variable]);
  const read = async (tool, ...args) => (await cli('mirage', tool, '--site', 'contoso', '--json', ...args)).json();
  for (const tool of ['liquid-inventory', 'webapi-inventory', 'query-inventory']) {
    const { corrections } = await read(tool);
    assert.equal(corrections.apply, 'all', tool);
    assert.deepEqual(corrections.applied, ['quotes', 'fields', 'called'], tool);
    assert.equal(corrections.entries.find(({ id }) => id === 'moved').status, 'source-changed', tool);
    assert.equal(corrections.notRead, 1, tool);
    const { stdout } = await cli('mirage', tool, '--site', 'contoso');
    assert.match(stdout, /^Corrections: 3 applied: quotes \(webtemplate Orders - Reports, source\); fields /m, tool);
    assert.match(stdout, /^Corrections that change nothing: done \(/m, tool);
    const bare = await read(tool, '--bare');
    assert.deepEqual(bare.corrections.applied, [], tool);
    assert.equal(bare.deploymentProfile.read, null, tool);
    assert.match((await cli('mirage', tool, '--site', 'contoso', '--bare')).stdout, /^Corrections: none applied/m);
    assert.deepEqual((await read(tool, '--corrections', 'faithful')).corrections.applied, ['fields'], tool);
    const both = await cli('mirage', tool, '--site', 'contoso', '--bare', '--corrections', 'all');
    assert.match(both.stderr, /--bare reads the export as it is/, tool);
    const portal = await cli('mirage', tool, '--portal', 'portal', '--corrections', 'all');
    assert.match(portal.stderr, /--corrections needs --site/, tool);
  }

  const liquid = await read('liquid-inventory', '--sources');
  assert.deepEqual(
    liquid.sourceList.filter(({ correctedBy }) => correctedBy).map((item) => item.correctedBy),
    ['called', 'quotes'],
  );
  assert.equal(liquid.syntaxErrors[0].correctedBy, 'called');
  assert.equal(liquid.objects.find(({ name }) => name === 'x_unknown').examples[0].correctedBy, 'called');
  const bareLiquid = await read('liquid-inventory', '--bare');
  assert.deepEqual([bareLiquid.syntaxErrors, bareLiquid.undefinedObjects.includes('x_unknown')], [[], false]);

  const webApi = await read('webapi-inventory');
  assert.equal(webApi.webApi.entitySets.x_orders, 1);
  assert.deepEqual(webApi.webApi.settings.corrected, [{ name: 'Webapi/x_order/fields', correctedBy: 'fields' }]);
  const bareWebApi = await read('webapi-inventory', '--bare');
  assert.equal(bareWebApi.webApi.entitySets.x_orders, undefined);
  assert.equal(bareWebApi.webApi.settings.corrected, undefined);

  const queries = await read('query-inventory');
  const corrected = queries.sources.filter(({ correctedBy }) => correctedBy);
  assert.deepEqual(
    corrected.map(({ name, correctedBy }) => [name, correctedBy]),
    [['Orders - Reports', 'quotes']],
  );
  assert.notEqual(queries.sourceFingerprint, (await read('query-inventory', '--bare')).sourceFingerprint);
});

test('an inventory of a site reads the profile and the corrections of its linked project', async (t) => {
  const { cli, write, deploymentProfiles } = await project(t, ALL, {
    project: 'mirage.project.yml',
    solutionRoots: undefined,
    deploymentProfiles: undefined,
    corrections: undefined,
  });
  await write('mirage.project.yml', {
    version: 2,
    portals: [
      {
        id: 'orders',
        path: 'portal',
        deploymentProfiles: { default: 'dev', ...deploymentProfiles },
        corrections: 'corrections/site.yml',
      },
    ],
  });
  for (const tool of ['liquid-inventory', 'webapi-inventory', 'query-inventory']) {
    const report = (await cli('mirage', tool, '--site', 'contoso', '--json')).json();
    assert.deepEqual(report.deploymentProfile, { read: 'dev', siteDefault: 'dev' }, tool);
    assert.deepEqual(report.corrections.applied, ['quotes', 'fields'], tool);
  }
});

test('an inventory of --portal says that it reads the export without the corrections', async (t) => {
  const { cli } = await project(t);
  for (const tool of ['liquid-inventory', 'webapi-inventory', 'query-inventory']) {
    const { stdout } = await cli('mirage', tool, '--portal', path.join('portal'), '--json');
    assert.match(stdout, /corrections of the project are not applied/, tool);
  }
});

test('lense doctor --mirage checks the corrections for every profile', async (t) => {
  const { cli, writeCorrections } = await project(t, [quotes]);
  const doctor = () => cli('lense', 'doctor', '--site', 'contoso', '--mirage', '--json');
  const good = await doctor();
  assert.match(good.stdout, /"corrections"/);
  await writeCorrections([entry({ ...quotes, reason: '' })]);
  const bad = await doctor();
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout, /'quotes'[^"]*needs a reason/);
});
