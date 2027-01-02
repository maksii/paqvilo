// @test-kind contract: preflight, corrections, inspect, analyze and doctor read the project file that a catalogue site links, as a start of the site does (mirage/docs/corrections.md, mirage/docs/hosted-comparison.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';
import { gitIn } from './helpers/source-worktree.mjs';

const SITE = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
const entry = (over = {}) => ({
  id: 'title',
  purpose: 'local-only',
  reason: 'A local title.',
  target: { webpage: 'Home' },
  field: 'title',
  expect: 'Home',
  set: 'Local home',
  ...over,
});

/** The site contoso, which links a project with the portal main; `mirage` are settings of the site itself. */
function linkedSite(t, { project = {}, mirage = {}, environment = {} } = {}) {
  const site = smallPortal(t, {
    catalogue: contosoCatalogue(
      { port: 0, project: 'mirage.project.yml', ...mirage },
      { dev: { url: 'https://dev.example.test', ...environment } },
    ),
  });
  site.write('mirage.project.yml', {
    version: 2,
    portals: [{ id: 'main', source: 'portal' }],
    solutions: [],
    ...project,
  });
  const command = (...args) => site.hosted('mirage', args[0], ...SITE, ...args.slice(1));
  const corrections = async () => JSON.parse((await command('corrections', '--json')).stdout).entries;
  return { ...site, command, corrections };
}
const output = ({ stdout, stderr }) => stdout + stderr;

test('preflight and corrections report the corrections of the linked project', async (t) => {
  const site = linkedSite(t, { project: { corrections: 'corrections.yml' } });
  site.write('corrections.yml', { corrections: [entry({ expect: 'A title of long ago' })] });
  assert.deepEqual(
    (await site.corrections()).map(({ id, status }) => [id, status]),
    [['title', 'source-changed']],
  );
  const preflight = await site.command('preflight', '--json');
  assert.equal(preflight.status, 0, output(preflight));
  assert.match(preflight.stdout, /CORRECTION_SOURCE_CHANGED/);
});

test('preflight refuses what is wrong in the linked project', async (t) => {
  const site = linkedSite(t, { project: { corrections: 'missing.yml' } });
  const refused = await site.command('preflight', '--json');
  assert.equal(refused.status, 2, output(refused));
  assert.match(output(refused), /missing\.yml/);
  site.write('mirage.project.yml', { version: 2, portals: [{ id: 'main', source: 'portal' }], nosuch: true });
  const invalid = await site.command('preflight', '--json');
  assert.equal(invalid.status, 2, output(invalid));
  assert.match(output(invalid), /nosuch/);
});

test('the linked project is entered at the portal of the site, and an option about a source leaves it out', async (t) => {
  const site = linkedSite(t, {
    project: {
      defaultPortal: 'other',
      portals: [
        { id: 'other', source: 'second' },
        { id: 'main', source: 'portal', corrections: 'corrections.yml' },
      ],
    },
  });
  fs.cpSync(site.file('portal'), site.file('second'), { recursive: true });
  site.write('corrections.yml', { corrections: [entry({ expect: 'A title of long ago' })] });
  const found = async (...args) => /CORRECTION_SOURCE_CHANGED/.test(output(await site.command('preflight', ...args)));
  assert.equal(await found('--json'), true);
  assert.equal(await found('--json', '--data-model', 'standard'), false);
  assert.equal((await site.corrections())[0].status, 'source-changed');
});

test('the settings of the site win over those of its project', async (t) => {
  const site = linkedSite(t, { project: { corrections: 'project.yml' }, mirage: { corrections: 'site.yml' } });
  site.write('project.yml', { corrections: [entry({ id: 'of-project' })] });
  site.write('site.yml', { corrections: [entry({ id: 'of-site' })] });
  assert.deepEqual(
    (await site.corrections()).map(({ id }) => id),
    ['of-site'],
  );
});

test('every check warns about a checkout on another branch than the environment expects', async (t) => {
  const site = linkedSite(t, { environment: { expectedBranch: 'main' } });
  gitIn(site.file('portal'), 'init', '-q', '-b', 'feature/orders');
  gitIn(site.file('portal'), 'add', '.');
  gitIn(site.file('portal'), 'commit', '-qm', 'Portal');
  for (const args of [['inspect'], ['preflight', '--json']]) {
    const result = await site.command(...args);
    assert.equal(result.status, 0, output(result));
    assert.match(output(result), /SOURCE_BRANCH_MISMATCH/, args[0]);
  }
});

test('inspect judges a correction of an application user of the site as preflight does', async (t) => {
  const site = linkedSite(t, {
    mirage: {
      corrections: 'corrections.yml',
      dataverse: {
        enabled: true,
        applications: [
          {
            appId: '00000000-0000-4000-8000-0000000000aa',
            displayName: 'Order functions',
            roles: ['System Administrator'],
          },
        ],
      },
    },
  });
  site.write('corrections.yml', {
    corrections: [
      {
        id: 'least',
        purpose: 'local-only',
        reason: 'Fewer roles.',
        changesAccess: true,
        target: { applicationUser: 'Order functions' },
        expect: ['Basic User'],
        set: ['Reader'],
      },
    ],
  });
  for (const args of [['inspect'], ['preflight', '--json']]) {
    const result = await site.command(...args);
    assert.equal(result.status, 0, output(result));
    assert.match(output(result), /CORRECTION_SOURCE_CHANGED/, args[0]);
    assert.doesNotMatch(output(result), /"status": "pending"/, args[0]);
  }
});

for (const word of ['none', 'faithful'])
  test(`analyze and doctor name corrections: ${word} of a project, which a start refuses`, async (t) => {
    const site = linkedSite(t, { project: { corrections: word } });
    for (const args of [['analyze', '--json'], ['analyze'], ['lense', 'doctor', '--json']]) {
      const result = await site.hosted(...args);
      assert.match(output(result), /names the corrections files, not/, args.join(' '));
    }
    assert.equal((await site.command('preflight', '--json')).status, 2);
  });

// @test-kind security: a configuration cannot lift the rule that corrections and accepted findings lie in its folder
test('a configuration cannot name a file outside its folder in the form that the code uses', async (t) => {
  const site = linkedSite(t);
  const catalogue = fs.readFileSync(site.file('paqvilo.config.yml'), 'utf8');
  const outside = smallPortal(t).write('outside.yml', { corrections: [entry()], acceptedFindings: [] });
  const lifted = { files: [outside], root: '/' };
  const project = { version: 2, portals: [{ id: 'main', source: 'portal' }], solutions: [] };
  const portal = (settings) => ({ ...project, portals: [{ id: 'main', source: 'portal', ...settings }] });
  for (const key of ['corrections', 'acceptedFindings']) {
    site.write('paqvilo.config.yml', catalogue);
    for (const file of [{ ...project, [key]: lifted }, portal({ [key]: lifted })]) {
      site.write('mirage.project.yml', file);
      const refused = await site.command('preflight', '--json');
      assert.equal(refused.status, 2, output(refused));
      assert.match(output(refused), new RegExp(`${key} must name one YAML or JSON file`));
    }
    site.write('mirage.project.yml', project);
    site.write('paqvilo.config.yml', contosoCatalogue({ port: 0, [key]: lifted }));
    const refused = await site.command('preflight', '--json');
    assert.equal(refused.status, 2, output(refused));
    assert.match(output(refused), new RegExp(`${key} must name one YAML or JSON file`));
  }
});

test('doctor compares a linked project with the hosted site, or says why not', async (t) => {
  const deploymentProfiles = {
    default: 'dev',
    profiles: { dev: { pages: { source: 'deployment-profiles/dev.yml' } } },
  };
  const site = linkedSite(t, { project: { portals: [{ id: 'main', source: 'portal', deploymentProfiles }] } });
  site.write('portal/deployment-profiles/dev.yml', {});
  const doctor = async () => output(await site.hosted('lense', 'doctor', '--mirage'));
  assert.match(await doctor(), /hosted configuration: .*never captured/s);
  site.write('mirage.project.yml', { version: 2, nosuch: true });
  assert.match(await doctor(), /hosted configuration: not compared/);
});

test('doctor reads the profiles and corrections that a linked Dataverse project inherits from another site', async (t) => {
  const site = linkedSite(t);
  const url = { target: { environmentVariable: 'x_Url' }, field: undefined, expect: 'any', set: 'http://127.0.0.1:9/' };
  site.write('corrections.yml', { corrections: [entry(url)] });
  const deploymentProfiles = { default: 'a', profiles: { a: { environmentVariables: 'missing.json' } } };
  const catalogue = contosoCatalogue({ port: 0, project: 'mirage.project.yml' });
  const shop = { source: 'portal', environments: { local: 'http://127.0.0.1:8788' } };
  catalogue.sites.shop = { ...shop, mirage: { deploymentProfiles, corrections: 'corrections.yml' } };
  site.write('paqvilo.config.yml', catalogue);
  const project = { version: 2, extends: './paqvilo.config.yml', site: 'shop', runtime: { kind: 'dataverse-api' } };
  const mirageOf = async (own) => {
    site.write('mirage.project.yml', { ...project, ...own });
    const { stdout } = await site.hosted('lense', 'doctor', ...SITE, '--json');
    return JSON.parse(stdout).reports[0].mirage;
  };
  const inherited = await mirageOf({});
  assert.deepEqual(
    inherited.deploymentProfiles.profiles.map(({ id, valid }) => [id, valid]),
    [['a', false]],
  );
  assert.equal(inherited.corrections.files.length, 1);
  const own = await mirageOf({ deploymentProfiles: {}, corrections: null });
  assert.deepEqual([own.deploymentProfiles.profiles, own.corrections], [[], null]);
});
