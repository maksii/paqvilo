// @test-kind contract: corrections at real size: one entry for several variables or every profile, files that not everybody has, and the offline check (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { checkCorrections, createMirageContext } from '../api.mjs';
import { createSimulator } from '../server.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { correctionsHeader } from '../lib/corrections-report.mjs';
import { parseToolCommand } from '../tool-options.mjs';
import { hostedCli } from '../../test/helpers/cli-host.mjs';
import { correctedSolution } from './support/corrections-solution.mjs';
import { correctionsSite, entry, ID, siteRecords, variables } from './support/corrections-site.mjs';

const HEADER_LENGTH = 2000;
const local = (given) => entry({ purpose: 'local-only', ...given });
const dialog = { target: { contentsnippet: 'Site/SignIn/DialogEnabled' } };
const REFUSED = (message) => ({ code: 'InvalidCorrections', message });
const cliOf = (t, site) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/.test(key)));
  return (...args) => hostedCli(['mirage', 'corrections', ...args], { cwd: site.root, env, signal: t.signal });
};
const config = (site) => ({ config: path.join(site.root, 'paqvilo.config.yml'), site: 'contoso' });

async function checked(t, entries, options) {
  const site = await correctionsSite(t, options);
  await site.writeCorrections(entries);
  await site.catalogue();
  return { site, report: await checkCorrections(config(site)) };
}

test('expect: any holds for every value of a local-only entry, whatever each profile gives', async (t) => {
  const site = await correctionsSite(t);
  const any = local({ id: 'any', ...dialog, expect: 'any', set: 'mine' });
  for (const profile of [null, 'dev', 'test'])
    assert.equal((await site.load([any], { profile })).row('any').status, 'applied', String(profile));
  const status = async (given) => (await site.load([local({ id: 'any', expect: 'any', ...given })])).row('any').status;
  assert.equal(await status({ ...dialog, set: 'false' }), 'not-needed');
  assert.equal(await status({ target: { contentsnippet: 'Not/There' }, set: 'mine' }), 'target-missing');
});

test('expect: any is refused for an entry that says something about the source, and the text can still be meant', async (t) => {
  const site = await correctionsSite(t);
  for (const purpose of ['fixes-defect', 'matches-live'])
    await assert.rejects(
      site.load([entry({ purpose, evidence: 'Seen on dev', ...dialog, expect: 'any', set: 'mine' })]),
      REFUSED(/any.*local-only/),
      purpose,
    );
});

test('expect: any covers variables and connection references, and a flow needs its value', async (t) => {
  const { read } = await correctedSolution(t);
  const url = local({ id: 'url', target: { environmentVariable: 'x_ServiceUrl' }, expect: 'any', set: 'http://mine' });
  const mail = local({
    id: 'mail',
    changesAccess: true,
    target: { connectionReference: 'x_Mail' },
    expect: 'any',
    set: 'local-mail',
  });
  for (const profile of [null, 'dev', 'test']) {
    const { row, active } = await read([url, mail], { profile });
    assert.deepEqual([row('url').status, row('mail').status], ['applied', 'applied'], String(profile));
    assert.equal(active.environmentVariables.x_ServiceUrl, 'http://mine');
  }
  const flow = { target: { flow: 'Notify buyer' }, field: '/properties/definition/actions/Compose/inputs/to' };
  await assert.rejects(
    read([local({ id: 'to', ...flow, expect: 'any', set: 'test@example.com' })]),
    REFUSED(/not with flow.*\{ json: any \}/),
  );
});

test('--check reports an entry that expects the value of its own profile', async (t) => {
  const own = entry({ id: 'own', profiles: ['dev'], ...dialog, expect: { profile: 'dev' }, set: 'mine' });
  const { site, report } = await checked(t, [own]);
  assert.equal(report.ok, false);
  assert.deepEqual(report.stale, []);
  assert.deepEqual(
    report.findings.map(({ code, severity, correction }) => ({ code, severity, correction })),
    [{ code: 'CORRECTION_EXPECTS_OWN_PROFILE', severity: 'error', correction: 'own' }],
  );
  const { status, stdout } = await cliOf(t, site)('--check');
  assert.equal(status, 1);
  assert.match(stdout, /ERROR Correction own is for the profile dev/);
  await site.writeCorrections([{ ...own, expect: { profile: 'test' }, profiles: ['test', 'dev'] }]);
  assert.equal((await checkCorrections(config(site))).ok, false, 'one of several profiles');
  await site.writeCorrections([{ ...own, expect: 'dev' }]);
  assert.deepEqual((await checkCorrections(config(site))).findings, []);
});

test('an optional entry without its file warns and applies once the file is there', async (t) => {
  const styles = local({
    id: 'styles',
    optional: true,
    target: { webfile: 'theme.css' },
    expect: 'any',
    set: { file: './own/theme.css' },
  });
  const { site, report } = await checked(t, [styles]);
  assert.equal(report.ok, true);
  assert.deepEqual(report.stale, []);
  assert.equal(report.entries[0].statuses[0].status, 'file-missing');
  assert.deepEqual(
    report.findings.map(({ code, severity }) => [code, severity]),
    [['CORRECTION_FILE_MISSING', 'warning']],
  );
  assert.match(report.findings[0].message, /own\/theme\.css does not exist/);
  const { stdout } = await cliOf(t, site)('--check');
  assert.match(stdout, /WARNING Correction styles is not applied/);
  assert.doesNotMatch(stdout, /Every correction is still needed/);

  const app = await createSimulator({
    sourceDir: site.sourceDir,
    projectRoot: site.root,
    stateFile: path.join(site.root, 'state/state.json'),
    corrections: resolveCorrections('corrections/site.yml', site.root),
    port: 0,
    watch: false,
  });
  site.onCleanup(() => app.close());
  const status = () => app.status().corrections;
  assert.match(status().line, /1 without the file it names/);
  assert.ok(app.state().diagnostics.some(({ code }) => code === 'CORRECTION_FILE_MISSING'));
  await site.write('corrections/own/theme.css', 'b { color: green }');
  await app.reload();
  assert.equal(status().entries[0].status, 'applied');
  assert.equal(await (await fetch(`${app.url}/theme.css`)).text(), 'b { color: green }');
  assert.deepEqual(status(), app.state({ summary: true }).status.corrections);
});

test('a running Mirage applies the missing file as soon as somebody adds it', async (t) => {
  const site = await correctionsSite(t);
  const styles = { target: { webfile: 'theme.css' }, expect: 'any', set: { file: './theme.local.css' } };
  await site.writeCorrections([local({ id: 'styles', optional: true, ...styles })]);
  const app = await createSimulator({
    sourceDir: site.sourceDir,
    projectRoot: site.root,
    stateFile: path.join(site.root, 'state/state.json'),
    corrections: resolveCorrections('corrections/site.yml', site.root),
    port: 0,
    watch: true,
  });
  site.onCleanup(() => app.close());
  const status = () => app.status().corrections.entries[0].status;
  assert.equal(status(), 'file-missing');
  await site.write('corrections/theme.local.css', 'b { color: green }');
  while (status() !== 'applied') {
    t.signal.throwIfAborted();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(await (await fetch(`${app.url}/theme.css`)).text(), 'b { color: green }');
});

test('without optional a missing file stops the start, and optional needs a file', async (t) => {
  const site = await correctionsSite(t);
  const missing = local({ id: 'styles', target: { webfile: 'theme.css' }, expect: 'any', set: { file: './none.css' } });
  await assert.rejects(site.load([missing]), REFUSED(/none\.css/));
  await assert.rejects(site.load([local({ ...dialog, optional: true, expect: 'any', set: 'x' })]), REFUSED(/optional/));
});

// @test-kind security: what an entry opens never depends on whether somebody has its file
test('an optional entry cannot change access, with its file or without it', async (t) => {
  const site = await correctionsSite(t);
  const fields = {
    id: 'fields',
    target: { sitesetting: 'Webapi/x_order/fields' },
    expect: 'any',
    set: { file: './fields.txt' },
  };
  for (const present of [false, true]) {
    if (present) await site.write('corrections/fields.txt', '*');
    await assert.rejects(site.load([local({ ...fields, optional: true, changesAccess: true })]), REFUSED(/optional/));
    await assert.rejects(site.load([local({ ...fields, optional: true })]), REFUSED(/who may read or write/));
  }
  await assert.rejects(
    site.load([local({ ...dialog, optional: true, field: 'name', expect: 'any', set: { file: '../../outside.txt' } })]),
    REFUSED(/outside the folder/),
  );
});

test('one entry sets a list of variables, and each has its own status', async (t) => {
  const { site, report } = await checked(t, [
    local({
      id: 'services',
      target: undefined,
      targets: { environmentVariable: ['x_ServiceUrl', 'x_Region', 'x_None'] },
      expect: 'any',
      set: 'http://127.0.0.1',
    }),
  ]);
  const statuses = Object.fromEntries(report.entries.map(({ id, statuses: [{ status }] }) => [id, status]));
  assert.equal(statuses['services:x_ServiceUrl'], 'applied');
  assert.equal(statuses['services:x_None'], 'target-missing');
  assert.equal(report.entries.length, 3);
  assert.ok(report.entries.every(({ group }) => group === 'services'));
  assert.ok(report.stale.includes('services:x_None'), 'each is stale on its own');
  assert.match((await cliOf(t, site)()).stdout, /services:x_ServiceUrl/);
});

test('one entry declares a map of variables, each with what it states itself', async (t) => {
  const { read } = await correctedSolution(t);
  const { report, sources, active } = await read([
    entry({
      id: 'settings',
      target: undefined,
      targets: {
        environmentVariable: {
          x_PageSize: { create: { type: 'number', value: 20 } },
          x_Currency: { create: { value: 'EUR' } },
          x_Footer: null,
        },
      },
      create: { type: 'string' },
    }),
  ]);
  assert.deepEqual(
    report.entries.map(({ id, status }) => [id, status]),
    [
      ['settings:x_PageSize', 'applied'],
      ['settings:x_Currency', 'applied'],
      ['settings:x_Footer', 'applied'],
    ],
  );
  assert.ok(sources && active);
});

test('targets that cannot be meant are refused by name', async (t) => {
  const site = await correctionsSite(t);
  const refused = (given, message) =>
    assert.rejects(site.load([local({ target: undefined, expect: 'any', set: 'x', ...given })]), REFUSED(message));
  await refused({ targets: { environmentVariable: [] } }, /targets/);
  await refused({ targets: { environmentVariable: ['x_A', 'x_A'] } }, /names a variable twice/);
  await refused({ targets: { contentsnippet: ['A', 'B'] } }, /environmentVariable/);
  await refused({ targets: { environmentVariable: { x_A: { reason: 'own' } } } }, /reason/);
  await refused({ targets: { environmentVariable: ['x_A'] }, target: { environmentVariable: 'x_B' } }, /target/);
  await refused({}, /target/);
});

test('the environment variables of a catalogue site go over its corrections', async (t) => {
  const site = await correctionsSite(t);
  await site.write('profiles/dev.json', JSON.stringify(variables({ x_ServiceUrl: 'https://dev.example' })));
  await site.writeCorrections([
    local({ id: 'url', target: { environmentVariable: 'x_ServiceUrl' }, expect: 'any', set: 'http://corrected' }),
  ]);
  await site.catalogue({ environmentVariables: { X_SERVICEURL: 'http://mine' } });
  const mirage = await createMirageContext({ ...config(site), packs: [] });
  const app = await mirage.createSimulator({
    sourceDir: site.sourceDir,
    stateFile: path.join(site.root, 'state/state.json'),
    port: 0,
    watch: false,
  });
  site.onCleanup(() => app.close());
  const response = await fetch(`${app.url}/_sim/api/environment`, { headers: { 'x-sim-csrf': app.csrf } });
  assert.match(await response.text(), /"schemaName":"x_ServiceUrl"[^}]*"effectiveValue":"http:\/\/mine"/);
  assert.equal(app.status().corrections.entries[0].status, 'applied');
});

test('the tools that start a catalogue site themselves give it its environment variables', async (t) => {
  const definition = 'solution/environmentvariabledefinitions/x_Secret/environmentvariabledefinition.xml';
  const site = await correctionsSite(t, {
    files: {
      [definition]:
        '<environmentvariabledefinition schemaname="x_Secret"><displayname default="x_Secret"/><type>100000005</type></environmentvariabledefinition>',
    },
  });
  await site.writeCorrections([]);
  await site.catalogue({ environmentVariables: { x_secret: 'invented-plain-value' } });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/.test(key)));
  for (const args of [
    ['portal-matrix', '--sites', 'contoso'],
    ['render-sweep', '--site', 'contoso'],
  ]) {
    const { stdout, stderr } = await hostedCli(['mirage', ...args], { cwd: site.root, env, signal: t.signal });
    // Only a value that arrived can be refused, and the refusal never shows it.
    assert.match(stdout + stderr, /x_Secret requires a Key Vault secret reference/, args[0]);
    assert.doesNotMatch(stdout + stderr, /invented-plain-value/, args[0]);
  }
});

// @test-kind security: a variable from which an access setting takes its value is no way around the rule for optional
test('an optional entry cannot change a variable that decides access, with its file or without it', async (t) => {
  const site = await correctionsSite(t, {
    records: siteRecords().map((item) =>
      item.id === ID.fields
        ? { ...item, fields: { ...item.fields, source: 1, environmentvariable: 'x_Region', value: '' } }
        : item,
    ),
  });
  await site.write('profiles/dev.json', JSON.stringify(variables({ x_Region: 'x_name' })));
  await site.catalogue({ deploymentProfiles: { default: 'dev', ...site.deploymentProfiles } });
  const fields = { target: { environmentVariable: 'x_Region' }, expect: 'any', set: { file: './region.txt' } };
  const check = async (given) => {
    await site.writeCorrections([local({ id: 'region', ...fields, ...given })]);
    return checkCorrections(config(site));
  };
  await assert.rejects(check({ optional: true }), REFUSED(/who may read or write|changesAccess/));
  await site.write('corrections/region.txt', '*');
  await assert.rejects(check({ optional: true }), REFUSED(/who may read or write|changesAccess/));
});

test('the header stays within its limit and says how many ids it leaves out', () => {
  const ids = (length) => Array.from({ length }, (_, index) => `c${String(index).padStart(7, '0')}`);
  // Ids of 8 characters and separators of 2: exactly 2000 characters with a last id of 10.
  const full = [...ids(199), 'c123456789'];
  assert.equal(full.join(', ').length, HEADER_LENGTH);
  assert.equal(correctionsHeader(full), full.join(', '), 'at the limit nothing is cut');
  const over = correctionsHeader([...full.slice(0, -1), 'c1234567890']);
  assert.ok(over.length <= HEADER_LENGTH);
  for (const count of [201, 1500]) {
    const value = correctionsHeader(ids(count));
    assert.ok(value.length <= HEADER_LENGTH, String(value.length));
    const [, left] = /, \+(\d+) more$/.exec(value);
    assert.equal(value.split(', ').length - 1 + Number(left), count);
  }
});

test('checkCorrections returns what the command prints, for a site and for a project file', async (t) => {
  const { site, report } = await checked(t, [
    entry({ id: 'needed', ...dialog, profiles: ['dev'], expect: 'dev', set: 'mine' }),
    entry({ id: 'stale', target: { sitesetting: 'Orders/Mode' }, expect: 'other', set: 'full' }),
  ]);
  const cli = cliOf(t, site);
  assert.deepEqual(report, JSON.parse((await cli('--site', 'contoso', '--check', '--json')).stdout));
  assert.deepEqual([report.ok, report.stale], [false, ['stale']]);
  await site.write('mirage.project.yml', {
    version: 2,
    portals: [{ id: 'main', source: 'portal' }],
    solutions: ['solution'],
    corrections: 'corrections/site.yml',
  });
  const project = await checkCorrections({
    projectFile: path.join(site.root, 'mirage.project.yml'),
    portalId: 'main',
  });
  assert.deepEqual(
    project,
    JSON.parse((await cli('--project', 'mirage.project.yml', '--portal', 'main', '--check', '--json')).stdout),
  );
  await assert.rejects(checkCorrections({ ...config(site), profile: 'dev' }), /checkCorrections\(options\).*profile/);
});

test('--report without a file names the types it writes', () => {
  for (const args of [['--report'], ['--report', '--json']])
    assert.throws(() => parseToolCommand('corrections', args), /--report requires a value: .*\.md or \.json/);
});

test('a profile file beside named profiles is refused with the way that works', async (t) => {
  const site = await correctionsSite(t);
  const options = {
    sourceDir: site.sourceDir,
    projectRoot: site.root,
    stateFile: path.join(site.root, 'state/state.json'),
    port: 0,
    watch: false,
  };
  await assert.rejects(
    createSimulator({ ...options, deploymentProfiles: site.deploymentProfiles, deploymentProfile: 'test' }),
    /not both\. .*deploymentProfiles: \{ default: "test"/,
  );
  const app = await createSimulator({
    ...options,
    deploymentProfiles: { ...site.deploymentProfiles, default: 'test' },
  });
  site.onCleanup(() => app.close());
  assert.equal(app.portal.snippets['Site/SignIn/DialogEnabled'], 'test');
});
