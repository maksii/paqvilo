// @test-kind contract: expectedBranch and worktreeSources (docs/configuration.md): what doctor, inspect, preflight and compare-profiles report about the checkouts of a site
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../lense/config.mjs';
import { resolveProjectConfig } from '../mirage/lib/project-settings.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';
import { gitIn } from './helpers/source-worktree.mjs';

const SITE = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];
const reported = ({ stdout }) => JSON.parse(stdout);

/** Makes `folder` a repository on `branch` with one commit, and answers its Git. */
function committed(folder, branch = 'main') {
  const git = (...args) => gitIn(folder, ...args);
  git('init', '-q', '-b', branch);
  git('add', '.');
  git('commit', '-qm', 'Initial');
  return git;
}

/** The portal export as a repository of its own on `branch`, with these expectations. */
function checkout(t, { branch = 'main', environment, profiles } = {}) {
  const catalogue = contosoCatalogue(
    {
      port: 0,
      ...(profiles ? { deploymentProfiles: { default: Object.keys(profiles).at(-1), profiles } } : {}),
    },
    { dev: { url: 'https://dev.example.test', ...(environment ? { expectedBranch: environment } : {}) } },
  );
  const portal = smallPortal(t, { catalogue });
  portal.write('dev.yml', { EnvironmentVariables: [] });
  return { ...portal, git: committed(portal.file('portal'), branch) };
}

test('a checkout on another branch than its environment expects is a warning of doctor, inspect and preflight with one text', async (t) => {
  const portal = checkout(t, { branch: 'feature/a', environment: ['main', 'release/*'] });
  const text = `Source checkout portal (${portal.file('portal')}) is on branch feature/a; environment dev expects main or release/*.`;
  const messages = [];
  for (const [command, gate] of [
    [['lense', 'doctor', '--json'], ['--strict']],
    [
      ['mirage', 'inspect'],
      ['--fail-on', 'warning'],
    ],
    [
      ['mirage', 'preflight', ...SITE, '--json'],
      ['--fail-on', 'warning'],
    ],
  ]) {
    const open = await portal.hosted(...command);
    assert.equal(open.status, 0, open.stdout + open.stderr);
    assert.match(open.stdout, /SOURCE_BRANCH_MISMATCH/, command.join(' '));
    messages.push(open.stdout.includes(JSON.stringify(text)));
    assert.equal((await portal.hosted(...command, ...gate)).status, 1, command.join(' '));
  }
  assert.deepEqual(messages, [true, true, true]);

  portal.git('switch', '-qc', 'release/2030.1');
  const strict = await portal.hosted('lense', 'doctor', '--strict', '--json');
  assert.equal(strict.status, 0, strict.stdout);
  assert.doesNotMatch(strict.stdout, /SOURCE_BRANCH_MISMATCH/);
});

test('a commit without a branch matches by the branches and tags that point at it', async (t) => {
  const portal = checkout(t, { environment: 'main' });
  portal.git('switch', '-q', '--detach');
  assert.doesNotMatch((await portal.hosted('lense', 'doctor', '--json')).stdout, /SOURCE_BRANCH_MISMATCH/);
  portal.git('commit', '-q', '--allow-empty', '-m', 'Next');
  assert.match((await portal.hosted('lense', 'doctor', '--json')).stdout, /is on no branch \(commit [0-9a-f]{12}\)/);
});

test('a deployment profile says which branch its values belong to, inherited and shown by compare-profiles', async (t) => {
  const portal = checkout(t, {
    profiles: {
      dev: { environmentVariables: 'dev.yml', expectedBranch: 'main' },
      staging: { extends: 'dev', expectedBranch: 'release/*' },
      next: { extends: 'staging' },
    },
  });
  for (const command of [
    ['lense', 'doctor', '--json'],
    ['mirage', 'inspect'],
    ['mirage', 'preflight', ...SITE, '--json'],
  ])
    assert.match(
      Object.values(await portal.hosted(...command)).join('\n'),
      /is on branch main; deployment profile next expects release\/\*\./,
      command.join(' '),
    );
  const compared = await portal.hosted('mirage', 'compare-profiles', ...SITE);
  assert.equal(compared.status, 0, compared.stdout + compared.stderr);
  assert.match(compared.stdout, /dev \(sources: main\)/);
  assert.match(compared.stdout, /staging extends dev \(sources: release\/\*\)/);
});

test('a checkout named for deployment files is checked even when it contains no portal or Solution', async (t) => {
  const portal = checkout(t, {
    environment: { '*': 'main', settings: 'stable' },
    profiles: {
      dev: { environmentVariables: ['dev.yml', 'settings/profiles/dev.yml'] },
      next: { extends: 'dev' },
    },
  });
  portal.write('settings/profiles/dev.yml', { EnvironmentVariables: [] });
  const git = committed(portal.file('settings'), 'preview');
  for (const command of [
    ['lense', 'doctor', '--json'],
    ['mirage', 'inspect'],
    ['mirage', 'preflight', ...SITE, '--json'],
  ]) {
    const report = await portal.hosted(...command);
    assert.equal(report.status, 0, report.stdout + report.stderr);
    assert.match(report.stdout, /Source checkout settings .*is on branch preview; environment dev expects stable\./);
  }
  git('switch', '-qc', 'stable');
  const strict = await portal.hosted('lense', 'doctor', '--strict', '--json');
  assert.equal(strict.status, 0, strict.stdout + strict.stderr);
  assert.doesNotMatch(strict.stdout, /SOURCE_BRANCH_MISMATCH/);
});

test('doctor still reports a project file that cannot be read, with the branch that the environment expects', async (t) => {
  const portal = checkout(t, { branch: 'feature/a', environment: 'main' });
  const environments = { dev: { url: 'https://dev.example.test', expectedBranch: 'main' } };
  portal.write('paqvilo.config.yml', contosoCatalogue({ port: 0, project: 'missing-project.yml' }, environments));
  const { status, stdout } = await portal.hosted('lense', 'doctor', '--json');
  assert.equal(status, 0, stdout);
  const [report] = reported({ stdout }).reports;
  assert.ok(report.mirage.errors.some(({ message }) => message.includes('missing-project.yml')));
  assert.ok(
    report.findings.some(({ code }) => code === 'SOURCE_BRANCH_MISMATCH'),
    stdout,
  );
});

test('a name of expectedBranch that is no checkout of the site is reported, and a wrong value is refused', async (t) => {
  const portal = checkout(t, { environment: { portal: 'main', solutions: 'main' } });
  assert.match(
    (await portal.hosted('lense', 'doctor', '--json')).stdout,
    /names solutions, which is no source checkout of this site/,
  );
  portal.write(
    'paqvilo.config.yml',
    contosoCatalogue({}, { dev: { url: 'https://dev.example.test', expectedBranch: 'a b' } }),
  );
  const refused = await portal.hosted('lense', 'doctor');
  assert.equal(refused.status, 1);
  assert.match(refused.stdout + refused.stderr, /expectedBranch must be a branch name/);
});

/** A configuration repository whose portal export lies beside its main checkout, and a linked worktree elsewhere. */
function linkedWorktree(t) {
  const portal = smallPortal(t);
  committed(portal.file('portal'));
  portal.write('main/paqvilo.config.yml', {
    sites: { contoso: { source: '../portal', environments: { dev: 'https://dev.example.test' }, mirage: { port: 0 } } },
  });
  const main = portal.file('main');
  committed(main);
  const linked = portal.file('trees/one');
  gitIn(main, 'worktree', 'add', '-qb', 'other', linked);
  return { ...portal, linked, config: path.join(linked, 'paqvilo.config.yml') };
}

test('a source missing in a linked worktree names the path of the main checkout, and is used only on request', async (t) => {
  const { hosted, linked, config, file } = linkedWorktree(t);
  const doctor = () => hosted('lense', 'doctor', '--config', config, '--json');
  const refused = await doctor();
  assert.equal(refused.status, 1);
  const [error] = [reported(refused)]
    .flatMap((report) => [report.error, ...(report.reports ?? []).flatMap((r) => r.errors)])
    .filter(Boolean);
  assert.ok(error.message.includes(file('portal')), error.message);
  assert.match(error.message, /worktreeSources: main-checkout/);

  fs.writeFileSync(path.join(linked, 'paqvilo.config.local.yml'), 'worktreeSources: main-checkout\n');
  const used = await doctor();
  assert.equal(used.status, 0, used.stdout);
  assert.match(used.stdout, /MAIN_CHECKOUT_SOURCE/);
  const inspected = await hosted('mirage', 'inspect', '--config', config);
  assert.equal(inspected.status, 0, inspected.stdout + inspected.stderr);
  assert.match(inspected.stdout, /MAIN_CHECKOUT_SOURCE/);

  // A source of the worktree itself is never replaced.
  fs.cpSync(file('portal'), file('trees/portal'), { recursive: true });
  assert.doesNotMatch((await doctor()).stdout, /MAIN_CHECKOUT_SOURCE/);
});

test('a linked worktree with its own portal finds the C# sources of a missing Solution beside the main checkout', async (t) => {
  const { config, file, linked } = linkedWorktree(t);
  fs.cpSync(file('portal'), file('trees/portal'), { recursive: true });
  fs.mkdirSync(file('solutions/src/tests'), { recursive: true });
  const pluginAssemblySources = {
    folders: ['../solutions/src', { sourceRoot: 'solutions/src' }],
    exclude: { sourceRoot: 'solutions/src/tests' },
    compare: 'content',
  };
  const catalogue = {
    ...contosoCatalogue({ solutionRoots: ['solutions'], pluginAssemblySources }),
    sourceRoot: '..',
    worktreeSources: 'main-checkout',
  };
  fs.writeFileSync(config, JSON.stringify(catalogue));
  const read = (options = {}, env = {}) => loadConfig({ config, ...options }, env);
  const selected = await read();
  assert.equal(selected.sourceDir, file('trees/portal'));
  assert.deepEqual(selected.mirageConfig.solutionRoots, [file('solutions')]);
  const expected = {
    folders: [file('trees/solutions/src'), file('solutions/src')],
    exclude: file('solutions/src/tests'),
    compare: 'content',
  };
  assert.deepEqual(selected.mirageConfig.pluginAssemblySources, expected);
  assert.ok(selected.mainCheckoutSources.some(({ to }) => to === file('solutions/src')));
  const standalone = await resolveProjectConfig(
    { version: 2, extends: './paqvilo.config.yml', site: 'contoso', runtime: { kind: 'dataverse-api' } },
    path.join(linked, 'api.yml'),
    { processEnv: {} },
  );
  assert.deepEqual(standalone.pluginAssemblySources, expected);

  const own = {
    ...expected,
    folders: Array(2).fill(file('trees/solutions/src')),
    exclude: file('trees/solutions/src/tests'),
  };
  for (const result of [await read({ repo: file('trees') }), await read({}, { PAQVILO_REPO: '..' })])
    assert.deepEqual(result.mirageConfig.pluginAssemblySources, own);
  fs.mkdirSync(file('trees/solutions/src/tests'), { recursive: true });
  assert.deepEqual((await read()).mirageConfig.pluginAssemblySources, own);
});

test('a linked worktree keeps the checkout named by the shell or .env, even when it or its sources are missing', async (t) => {
  const { config, file, linked } = linkedWorktree(t);
  const catalogue = { ...contosoCatalogue({ solutionRoots: ['solutions'] }), worktreeSources: 'main-checkout' };
  fs.writeFileSync(config, JSON.stringify(catalogue));
  fs.mkdirSync(file('solutions'));
  const read = (env) => loadConfig({ config }, env, { checkSource: false });

  // ../portal exists beside the main checkout alone.
  for (const key of ['PAQVILO_REPO', 'PAQVILO_SOURCE_ROOT']) {
    const missing = await read({ [key]: '../portal' });
    assert.equal(missing.sourceRoot, file('trees/portal'));
  }

  // The chosen root exists, but its portal and Solution exist only beside the main checkout.
  fs.writeFileSync(path.join(linked, '.env'), 'PAQVILO_REPO=..\n');
  const selected = await read({});
  assert.equal(selected.sourceRoot, file('trees'));
  assert.equal(selected.sourceDir, file('trees/portal'));
  assert.deepEqual(selected.mirageConfig.solutionRoots, [file('trees/solutions')]);
});

test('a missing source outside a linked worktree is reported as before', async (t) => {
  const portal = smallPortal(t);
  fs.rmSync(portal.file('portal'), { recursive: true });
  const { status, stdout, stderr } = await portal.hosted('lense', 'doctor');
  assert.equal(status, 1);
  assert.doesNotMatch(stdout + stderr, /main checkout|worktreeSources/);
});
