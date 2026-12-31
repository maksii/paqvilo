// @test-kind contract: docs/cli.md and mirage/docs/persona-catalog.md: which catalogue inspect --source reads, and its check of every startup profile's defaultPersona.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';
import { boundedCommand, SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const bin = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const FORMS = [
  ['mirage', 'inspect'],
  ['lense', 'mirage', 'inspect'],
];
const BUDGET = { timeout: SCENARIO_HANG_GUARD_MS };
const shell = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PAQVILO_')));

const solution = (name) =>
  `<ImportExportXml><SolutionManifest><UniqueName>${name}</UniqueName><Version>1.0.0.0</Version><Managed>0</Managed><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher><RootComponents></RootComponents></SolutionManifest></ImportExportXml>`;

/**
 * [exit status, report] of inspect with these arguments, the same for both forms. The tests read the report: `run` is
 * the portal's `hosted` (helpers/cli-host.mjs); test/cli-host.test.mjs compares both forms with processes of their own.
 */
async function inspect(run, ...args) {
  const [direct, lense] = await Promise.all(FORMS.map((form) => run(...form, ...args, '--json')));
  assert.deepEqual(direct, lense, args.join(' '));
  return [direct.status, JSON.parse(direct.stdout)];
}
const selection = ([status, report]) =>
  status ? [status, report.error] : [status, report.solutionLayers?.length, report.startupPreset?.from];

test('inspect --source does not read the catalogue of the working directory', BUDGET, async (t) => {
  const catalogue = contosoCatalogue({ solutionRoots: ['catalogued'], preset: 'open-sandbox' });
  const { directory, write, hosted: run } = smallPortal(t, { catalogue });
  write('catalogued/Other/Solution.xml', solution('Catalogued'));
  write('given/Other/Solution.xml', solution('Given'));
  assert.deepEqual(selection(await inspect(run, '--source', 'portal')), [0, 0, null]);
  assert.deepEqual(selection(await inspect(run, '--source', 'portal', '--solution-root', 'given')), [0, 1, null]);
  // A named site keeps its Solutions and preset, with the given folder as its export.
  for (const named of [
    ['--site', 'contoso'],
    ['--env', 'local'],
    ['--config', 'paqvilo.config.yml'],
  ])
    assert.deepEqual(selection(await inspect(run, ...named, '--source', 'portal')), [0, 1, 'catalogue'], named[0]);
  // So does a variable of the shell that selects a site or an environment.
  for (const [name, value] of [
    ['PAQVILO_SITE', 'contoso'],
    ['PAQVILO_ENV', 'local'],
  ]) {
    const env = { ...shell, [name]: value };
    const args = [bin, 'mirage', 'inspect', '--source', 'portal', '--json'];
    const { status, stdout } = await boundedCommand(t, process.execPath, args, { cwd: directory, env });
    assert.deepEqual(selection([status, JSON.parse(stdout)]), [0, 1, 'catalogue'], name);
  }

  // Nothing of that catalogue is read: a Solution of it that cannot be parsed, its personal file and the selection that
  // `lense use` saved beside it no longer matter.
  write('catalogued/Other/Solution.xml', '<ImportExportXml><SolutionManifest>');
  const parsed = async (...args) =>
    (await inspect(run, ...args))[1].diagnostics.some((item) => item.code === 'SOLUTION_XML_RECOVERED');
  assert.equal(await parsed('--site', 'contoso', '--source', 'portal'), true);
  assert.equal(await parsed('--source', 'portal'), false);
  write('.env', 'PAQVILO_SITE=invented\n');
  write('paqvilo.config.local.yml', 'sites: [unterminated\n');
  assert.deepEqual(selection(await inspect(run, '--source', 'portal')), [0, 0, null]);
  write('paqvilo.config.yml', 'sites: [unterminated\n');
  assert.deepEqual(selection(await inspect(run, '--source', 'portal')), [0, 0, null]);
  // A folder that is no export is refused as in a folder without a catalogue.
  write('empty/readme.txt', 'nothing');
  const [status, report] = await inspect(run, '--source', 'empty');
  assert.deepEqual([status, report.error.code], [1, 'source_not_portal_extract']);
});

const persona = (key) => ({
  version: 1,
  groups: [{ id: 'staff', label: 'Staff' }],
  personas: [{ key, contactId: '22222222-2222-4222-8222-222222222222', label: key, group: 'staff' }],
});
const PACK = `const persona = ${persona};
export default {
  id: 'contoso-people',
  name: 'Contoso people',
  description: 'Invented people',
  matches: () => true,
  presets: () => ({ 'contoso-team': { personaCatalog: persona('from-preset') } }),
  dataset: () => ({ personaCatalog: persona('from-dataset') }),
  personaCatalog: persona('alice'),
};
`;
const profileSite = (profiles, mirage = {}) => contosoCatalogue({ dataPacks: ['people.mjs'], profiles, ...mirage });
const startupWarnings = (report) =>
  report.diagnostics.filter((item) => item.code === 'STARTUP_PERSONA_UNCHECKED').map((item) => item.profile);

test('inspect refuses a startup profile whose defaultPersona no start declares, as serve does', BUDGET, async (t) => {
  const { write, hosted: run } = smallPortal(t, {
    catalogue: contosoCatalogue({ profiles: { team: { defaultPersona: 'x' } } }),
  });
  const [status, report] = await inspect(run, '--site', 'contoso');
  assert.deepEqual([status, report.ok, report.error.code], [1, false, 'configuration_error']);
  assert.equal(
    report.error.message,
    'Startup profile team: defaultPersona: Unknown persona "x". No personas are configured.',
  );
  const serve = await run('mirage', 'serve', '--site', 'contoso', '--profile', 'team', '--port', '0', '--json');
  assert.equal(serve.status, 1, serve.stderr);
  assert.equal(JSON.parse(serve.stdout).error.message, report.error.message);

  write('people.mjs', PACK);
  write('paqvilo.config.yml', profileSite({ base: { defaultPersona: 'alise' }, team: { extends: 'base' } }));
  const [, mistyped] = await inspect(run, '--site', 'contoso');
  assert.equal(
    mistyped.error.message,
    'Startup profile base: defaultPersona: Unknown persona "alise". Closest keys: alice. Available personas: alice.',
  );
});

test('inspect resolves a lazy preset persona with the matched pack operator', BUDGET, async (t) => {
  const profiles = { team: { preset: 'contoso-team', defaultPersona: 'alice' } };
  const { write, hosted: run } = smallPortal(t, { catalogue: profileSite(profiles) });
  const extensions = new URL('../mirage/lib/extensions.mjs', import.meta.url).href;
  write(
    'people.mjs',
    `import { expressionOperator, registerExpressionOperators } from ${JSON.stringify(extensions)};
const persona = ${persona};
registerExpressionOperators('legacy', { personaKey: () => 'other' });
export default {
  id: 'contoso-people',
  name: 'Contoso people',
  description: 'Invented people',
  matches: () => true,
  expressionOperators: { personaKey: () => 'alice' },
  presets: () => ({
    'contoso-team': {
      name: 'Team',
      createOwned: () => ({ personaCatalog: persona(expressionOperator('personaKey')()) }),
    },
  }),
};`,
  );
  const [status, report] = await inspect(run, '--site', 'contoso');
  assert.deepEqual([status, report.ok], [0, true], report.error?.message);
  assert.deepEqual(startupWarnings(report), []);
});

test('inspect checks all profiles of one site against one saved revision', BUDGET, async (t) => {
  const { runMirageCommand } = await import('../mirage/cli-command.mjs');
  const { StateStorage } = await import('../mirage/lib/state-storage.mjs');
  const { directory, write } = smallPortal(t, {
    catalogue: contosoCatalogue({ profiles: { first: { defaultPersona: 'one' }, second: { defaultPersona: 'two' } } }),
  });
  const save = (key) => write('.paqvilo/simulator/contoso/state.json', { personaCatalog: persona(key) });
  const file = save('one');
  const load = StateStorage.prototype.load;
  let reads = 0;
  t.mock.method(StateStorage.prototype, 'load', async function (...args) {
    const state = await load.apply(this, args);
    if (this.file === file) {
      reads++;
      if (reads === 1) save('two');
    }
    return state;
  });
  const check = async () => {
    let stdout = '';
    const status = await runMirageCommand(['inspect', '--site', 'contoso', '--json'], {
      cwd: directory,
      stdout: { write: (text) => (stdout += text) },
    });
    return [status, JSON.parse(stdout).error?.message];
  };
  assert.deepEqual(await check(), [
    1,
    'Startup profile second: defaultPersona: Unknown persona "two". Available personas: one.',
  ]);
  assert.equal(reads, 1);
  assert.deepEqual(await check(), [
    1,
    'Startup profile first: defaultPersona: Unknown persona "one". Available personas: two.',
  ]);
  assert.equal(reads, 2);
  write('people.mjs', PACK);
  write('paqvilo.config.yml', profileSite({ team: { defaultPersona: 'alice' } }));
  assert.deepEqual(await check(), [0, undefined]);
  assert.equal(reads, 2, 'a persona declared by a pack needs no saved state');
});

test('inspect knows the personas of packs, presets, datasets and the saved state', BUDGET, async (t) => {
  const { write, hosted: run } = smallPortal(t);
  write('people.mjs', PACK);
  const profiles = {
    pack: { defaultPersona: 'alice' },
    preset: { preset: 'contoso-team', defaultPersona: 'from-preset' },
    dataset: { datasets: [{ id: 'team', pack: 'contoso-people' }], defaultPersona: 'from-dataset' },
  };
  write('paqvilo.config.yml', profileSite(profiles));
  const [status, report] = await inspect(run, '--site', 'contoso');
  assert.deepEqual([status, report.ok, startupWarnings(report)], [0, true, []], report.error?.message);

  // A saved state holds its own personas, and a bootstrap preset is not applied to it again.
  write('.paqvilo/simulator/contoso/state.json', { personaCatalog: persona('saved') });
  write('paqvilo.config.yml', profileSite({ saved: { defaultPersona: 'saved' } }));
  assert.equal((await inspect(run, '--site', 'contoso'))[0], 0);
  write('paqvilo.config.yml', profileSite({ preset: profiles.preset }));
  const [, kept] = await inspect(run, '--site', 'contoso');
  assert.match(kept.error.message, /Unknown persona "from-preset"\. Available personas: alice, saved\./);

  // A source that only a start can read makes the persona unknown, not wrong.
  const later = { datasets: [{ id: 'team', pack: 'absent-pack' }], defaultPersona: 'later' };
  write('paqvilo.config.yml', profileSite({ later }));
  const [unchecked, warned] = await inspect(run, '--site', 'contoso');
  assert.deepEqual([unchecked, warned.ok, startupWarnings(warned)], [0, true, ['later']], warned.error?.message);

  // The report of a project checks them too.
  write('mirage.project.yml', { version: 2, portals: [{ id: 'main', path: './portal' }] });
  write('paqvilo.config.yml', profileSite({ team: { defaultPersona: 'nope' } }, { project: 'mirage.project.yml' }));
  const [refused, project] = await inspect(run, '--site', 'contoso');
  assert.deepEqual([refused, project.error.code], [1, 'configuration_error'], project.error?.message);
});

// Its persona is in the catalogue of a pack that matches the portal Alpha alone; its contact comes with the preset.
const CONTACT = '22222222-2222-4222-8222-222222222222';
const CONTACTS_PACK = `export default {
  id: 'contoso-contacts',
  name: 'Contoso contacts',
  description: 'Invented contacts',
  matches: () => true,
  presets: () => ({
    'contoso-team': {
      name: 'Team',
      mappings: { contact: { idColumn: 'contactid', entitySet: 'contacts' } },
      tables: { contact: [{ contactid: '${CONTACT}', fullname: 'Alice' }] },
      permissions: [],
    },
  }),
};
`;
const ALPHA_PACK = `export default {
  id: 'contoso-alpha',
  name: 'Contoso Alpha',
  description: 'Invented people of one portal',
  matches: ({ portal }) => portal.website?.name === 'Alpha',
  presets: () => ({}),
  personaCatalog: ${JSON.stringify(persona('alice'))},
};
`;

test('inspect refuses a default persona only when no selected portal of the project has it', BUDGET, async (t) => {
  const { write, run, hosted } = smallPortal(t);
  write('contacts.mjs', CONTACTS_PACK);
  write('alpha.mjs', ALPHA_PACK);
  for (const [id, name] of [
    ['alpha', 'Alpha'],
    ['beta', 'Beta'],
  ]) {
    write(`${id}/website.yml`, `adx_name: ${name}\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n`);
    write(
      `${id}/web-pages/home/Home.webpage.yml`,
      'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_webpageid: 44444444-4444-4444-8444-444444444444\n',
    );
  }
  const portals = [
    { id: 'alpha', path: './alpha' },
    { id: 'beta', path: './beta' },
  ];
  write('mirage.project.yml', { version: 2, defaultPortal: 'alpha', portals });
  const catalogue = (defaultPersona) =>
    contosoCatalogue({
      project: 'mirage.project.yml',
      dataPacks: ['contacts.mjs', 'alpha.mjs'],
      profiles: { team: { preset: 'contoso-team', defaultPersona } },
    });
  write('paqvilo.config.yml', catalogue('alice'));
  const target = ['--project', 'mirage.project.yml', '--site', 'contoso'];

  // A start of the profile with the portal that has the persona runs, one with the other portal is refused. The
  // runtime that starts is a process of its own, and so are the commands that start and stop it.
  const start = (portal) =>
    run('mirage', 'start', ...target, '--portal', portal, '--profile', 'team', '--port', '0', '--json');
  const started = await start('alpha');
  if (started.status === 0) await run('mirage', 'stop', ...target, '--portal', 'alpha', '--json');
  assert.equal(started.status, 0, started.stdout);
  assert.equal((await start('beta')).status, 1);

  const findings = ([status, report]) => [
    status,
    report.error?.message ??
      report.diagnostics
        .filter((item) => item.code.startsWith('STARTUP_PERSONA_'))
        .map(({ code, portal }) => `${code} ${portal}`),
  ];
  const refusal = 'Startup profile team: defaultPersona: Unknown persona "alice". No personas are configured.';
  assert.deepEqual(findings(await inspect(hosted, ...target)), [0, ['STARTUP_PERSONA_UNKNOWN_IN_PORTAL beta']]);
  assert.deepEqual(findings(await inspect(hosted, ...target, '--portal', 'alpha')), [0, []]);
  assert.deepEqual(findings(await inspect(hosted, ...target, '--portal', 'beta')), [1, refusal]);
  // A persona that no portal has is refused without --portal too.
  write('paqvilo.config.yml', catalogue('nobody'));
  const [status, message] = findings(await inspect(hosted, ...target));
  assert.equal(status, 1);
  assert.match(message, /^Startup profile team: defaultPersona: Unknown persona "nobody"\./);
});
