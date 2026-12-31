// @test-kind contract: paqvilo mirage inspect and paqvilo lense mirage inspect are one command (docs/cli.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';

const FORMS = [
  ['mirage', 'inspect'],
  ['lense', 'mirage', 'inspect'],
];

/** What both forms answer to these arguments, which must be the same to the byte. */
async function answer(run, ...args) {
  const [direct, lense] = await Promise.all(FORMS.map((form) => run(...form, ...args)));
  assert.deepEqual(direct, lense, args.join(' '));
  return direct;
}

test('one help text and one error document for both forms', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const { hosted: run, write } = smallPortal(t);
  write('broken.yml', 'version: 2\nbogus: 1\n');
  const linked = (project) => contosoCatalogue({ project }).sites.contoso;
  write('linked.yml', { sites: { gone: linked('gone.yml'), broken: linked('broken.yml') } });
  const help = await answer(run, '--help');
  assert.match(help.stdout, /--preset <name>\s+startup preset to check and report[^\n]*nothing\s+is applied/);
  for (const [args, code] of [
    [['--preset', 'nonexistent'], 'command_failed'],
    [['--site', 'other'], 'invalid_argument'],
    [['--headed'], 'unsupported_option'],
    [['--env', 'nope'], 'invalid_argument'],
    [['--config', 'missing.yml'], 'CONFIG_NOT_FOUND'],
    [['--config', 'broken.yml'], 'configuration_error'],
    [['--project', 'broken.yml'], 'configuration_error'],
    [['--project', 'broken.yml', '--config', 'paqvilo.config.yml'], 'configuration_error'],
    [['--config', 'linked.yml', '--site', 'broken'], 'configuration_error'],
    [['--config', 'linked.yml', '--site', 'gone'], 'configuration_error'],
  ]) {
    const { status, stdout } = await answer(run, ...args, '--json');
    const document = JSON.parse(stdout);
    assert.deepEqual([status, document.ok, document.error.code], [1, false, code], args.join(' '));
    assert.deepEqual(
      Object.keys(document).sort(),
      ['command', 'error', 'errors', 'offline', 'ok', 'schemaVersion', 'writesFiles'],
      args.join(' '),
    );
    const text = await answer(run, ...args);
    assert.equal(text.stderr, `${document.error.message}\n`);
  }
});

test(
  'given sources are reported beside a catalogue that cannot be used',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { hosted: run, write } = smallPortal(t);
    write('multi.yml', { version: 2, portals: [{ id: 'main', path: './portal' }] });
    const service = { mirage: { runtime: { kind: 'dataverse-api' } } };
    // Without a given source, a default site that has no portal is inspected itself; the other two cannot be used.
    for (const [catalogue, status, kind] of [
      ['sites: [\n', 1],
      [{ sites: { contoso: { source: 'portal' } } }, 1],
      [{ defaultSite: 'service', sites: { ...contosoCatalogue().sites, service } }, 0, 'dataverse-api'],
    ]) {
      write('paqvilo.config.yml', catalogue);
      for (const given of [
        ['--source', 'portal'],
        ['--project', 'multi.yml'],
      ])
        assert.equal((await answer(run, ...given, '--json')).status, 0, given.join(' '));
      const alone = await answer(run, '--json');
      assert.deepEqual([alone.status, JSON.parse(alone.stdout).runtime?.kind], [status, kind]);
    }
  },
);

test('a site with mirage.project reports that project', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const {
    directory,
    write,
    hosted: run,
  } = smallPortal(t, { catalogue: contosoCatalogue({ project: 'mirage.project.yml' }) });
  write('mirage.project.yml', { version: 2, portals: [{ id: 'main', path: './linked' }] });
  write('linked/website.yml', 'adx_name: Contoso\n');
  write(
    'linked/web-pages/home/Home.webpage.yml',
    'adx_isroot: true\nadx_name: Home\nadx_partialurl: /\nadx_webpageid: 55555555-5555-4555-8555-555555555555\n',
  );
  const linked = JSON.parse((await answer(run, '--json')).stdout);
  assert.equal(linked.configFile, path.join(directory, 'mirage.project.yml'));
  assert.deepEqual(
    linked.portals.map(({ sourceDir }) => sourceDir),
    [path.join(directory, 'linked')],
  );
  // An option that names a portal source inspects that source instead.
  const source = JSON.parse((await answer(run, '--source', 'portal', '--json')).stdout);
  assert.deepEqual([source.sourceDir, source.configFile], [path.join(directory, 'portal'), undefined]);
});

test('help lines of analyze and model-driven inspect say what the command does', async (t) => {
  const { hosted: run } = smallPortal(t);
  const [analyze, modelDriven] = await Promise.all([
    run('analyze', '--help'),
    run('lense', 'model-driven', 'inspect', '--help'),
  ]);
  assert.match(analyze.stdout, /--project FILE[^\n]*inherits from a catalogue\n\s+\(portals: \[\] in the project/);
  assert.match(modelDriven.stdout, /--path <urlpath>\s+app path to check; inspect opens no browser$/m);
});
