// @test-kind contract: catalogue, personal and shell settings follow Paqvilo's designed CLI loading rules
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, loadCatalogue, resolveMirageConfig } from '../lense/config.mjs';
import { loadDevTargets } from '../lense/dev-targets.mjs';
import { setEnvLine, rememberSelection } from '../lense/commands/use.mjs';
import { resolveCatalogue } from '../lense/api.mjs';
import { pickSiteAndEnv } from '../lense/prompt.mjs';
import analyze from '../lense/commands/analyze.mjs';
import { tempDirSync } from './fixture.mjs';

const CATALOGUE = `
defaultSite: alpha
sites:
  alpha:
    source: portals/alpha
    defaultEnv: dev
    environments:
      dev: https://alpha-dev.example.com
      test:
        url: https://alpha-test.example.com/some/path
        baseline: origin/release/test
        scope: changed
        startPath: /home/
      prod:
        url: https://alpha.example.com
        caution: true
  beta:
    source: portals/beta
    environments:
      uat: https://beta-uat.example.com
    markup:
      baseline: origin/beta
defaults:
  scope: all
  markup:
    baseline: HEAD
browser:
  channel: msedge
  debugPort: 9222
`;

let dir;
let config;
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
beforeEach(() => {
  dir = tempDirSync('paqvilo-cfg-');
  config = path.join(dir, 'paqvilo.config.yml');
  write('paqvilo.config.yml', CATALOGUE);
  for (const site of ['alpha', 'beta', 'gamma'])
    fs.mkdirSync(path.join(dir, 'portals', site, 'web-files'), { recursive: true });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

// the shell's environment is passed in, so the developer's real PAQVILO_* variables do not leak into tests
const load = (opts = {}, shell = {}) => loadConfig({ config, ...opts }, shell);
const targets = (opts = {}, shell = {}) => loadDevTargets({ config, ...opts }, shell);

test('standalone source root resolves all portals in an independent worktree with CLI precedence', async () => {
  for (const root of ['shared-checkout', 'personal-checkout', 'shell-checkout', 'cli-checkout']) {
    for (const site of ['alpha', 'beta'])
      fs.mkdirSync(path.join(dir, root, 'portals', site, 'web-files'), { recursive: true });
  }
  write('paqvilo.config.local.yml', 'sourceRoot: shared-checkout\n');
  assert.equal((await load()).sourceDir, path.join(dir, 'shared-checkout', 'portals', 'alpha'));
  write('.env', 'PAQVILO_REPO=personal-checkout\n');
  assert.equal((await load()).sourceDir, path.join(dir, 'personal-checkout', 'portals', 'alpha'));
  const shell = { PAQVILO_REPO: 'shell-checkout' };
  assert.equal((await load({}, shell)).sourceDir, path.join(dir, 'shell-checkout', 'portals', 'alpha'));
  const selected = await targets({ repo: path.join(dir, 'cli-checkout'), portals: 'all' }, shell);
  assert.ok(selected.targets.every((cfg) => cfg.sourceDir.startsWith(path.join(dir, 'cli-checkout'))));
  assert.equal(selected.initial.sourceRoot, path.join(dir, 'cli-checkout'));
});

test('source root keeps absolute and named personal source paths independent and reports missing checkouts', async () => {
  write('paqvilo.config.local.yml', 'sourceRoot: not-present\n');
  await assert.rejects(load(), /not-present.*does not exist: create or clone the portal export there/);
  const personal = await load({}, { PAQVILO_ALPHA_SOURCE: 'portals/alpha' });
  assert.equal(personal.sourceDir, path.join(dir, 'portals', 'alpha'));
  write(
    'paqvilo.config.local.yml',
    `sourceRoot: not-present\nsites:\n  alpha:\n    source: ${JSON.stringify(path.join(dir, 'portals', 'alpha'))}\n`,
  );
  assert.equal((await load()).sourceDir, path.join(dir, 'portals', 'alpha'));
  write('paqvilo.config.local.yml', 'sourceRoot: false\n');
  await assert.rejects(load(), /sourceRoot must be a non-empty string/);
  await assert.rejects(
    load({ repo: '' }),
    /sourceRoot must be a non-empty string|repository root must be a non-empty path/,
  );
});

test('PAQVILO_SOURCE_ROOT follows shell and file precedence, with --repo and same-layer PAQVILO_REPO winning', () => {
  const resolved = (shell = {}, opts = {}) => loadCatalogue({ config, ...opts }, shell);
  write('.env', 'PAQVILO_SOURCE_ROOT=personal\n');
  assert.equal(resolved().sourceRoot, path.join(dir, 'personal'));
  assert.equal(resolved().provenance.sourceRoot, '.env');
  assert.equal(resolved({ PAQVILO_REPO: 'checkout' }).sourceRoot, path.join(dir, 'checkout'));
  write('.env', 'PAQVILO_REPO=personal\nPAQVILO_SOURCE_ROOT=other\n');
  assert.equal(resolved().sourceRoot, path.join(dir, 'personal'));
  const shell = { PAQVILO_SOURCE_ROOT: 'shell' };
  assert.equal(resolved(shell).sourceRoot, path.join(dir, 'shell'));
  assert.equal(resolved(shell).provenance.sourceRoot, 'shell');
  assert.equal(resolved({ ...shell, PAQVILO_REPO: 'preferred' }).sourceRoot, path.join(dir, 'preferred'));
  assert.equal(resolved(shell, { repo: 'explicit', cwd: dir }).sourceRoot, path.join(dir, 'explicit'));
});

test('with nothing chosen the catalogue defaults apply', async () => {
  const cfg = await load();
  assert.equal(cfg.siteName, 'alpha');
  assert.equal(cfg.envName, 'dev');
  assert.equal(cfg.origin, 'https://alpha-dev.example.com');
  assert.equal(cfg.sourceDir, path.join(dir, 'portals', 'alpha'));
  assert.equal(cfg.site.scope, 'all');
  assert.equal(cfg.site.markup.baseline, 'HEAD');
  assert.equal(cfg.caution, false);
  assert.deepEqual(cfg.chosen, { site: 'paqvilo.config.yml', env: 'paqvilo.config.yml' });
});

test('directory route globs can preserve file suffixes and nested segments', async () => {
  write(
    'paqvilo.config.local.yml',
    'defaults:\n  routes:\n    - {url: /assets/*.js, dir: build}\n    - {url: /nested/**/*.css, dir: styles}\n',
  );
  const cfg = await load();
  assert.deepEqual(cfg.site.routes, [
    { url: '/assets/*.js', dir: 'build' },
    { url: '/nested/**/*.css', dir: 'styles' },
  ]);
});

test('.env chooses site and environment', async () => {
  write('.env', 'PAQVILO_SITE=beta\nPAQVILO_ENV=uat\n');
  const cfg = await load();
  assert.equal(`${cfg.siteName}@${cfg.envName}`, 'beta@uat');
  assert.deepEqual(cfg.chosen, { site: '.env', env: '.env' });
  // a site's own settings win over the shared defaults
  assert.equal(cfg.site.markup.baseline, 'origin/beta');
});

// Windows PowerShell 5.1 writes UTF-16 for `>` and a byte order mark for `-Encoding utf8`.
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

test('.env is read without a byte order mark, and one saved as UTF-16 is refused by its name', async () => {
  const lines = 'PAQVILO_ENV=test\r\nPAQVILO_BROWSER=chrome\r\n';
  const settings = (text) => loadCatalogue({ config }, {}, text && ((file) => (file.endsWith('.env') ? text : null)));
  write('.env', lines);
  const expected = settings().settings.values;
  assert.deepEqual(expected, { PAQVILO_ENV: 'test', PAQVILO_BROWSER: 'chrome' });
  write('.env', '\uFEFF' + lines);
  assert.deepEqual(settings().settings.values, expected);
  assert.deepEqual(settings('\uFEFF' + lines).settings.values, expected, 'a supplied reader answers decoded text');
  assert.equal((await load()).envName, 'test');
  const refused = {
    code: 'configuration_error',
    message: `${path.join(dir, '.env')} is saved as UTF-16. Save it as UTF-8.`,
  };
  for (const bytes of [utf16(lines), utf16(lines).swap16(), utf16('')]) {
    write('.env', bytes);
    assert.throws(() => settings(), refused);
    assert.throws(() => settings(bytes.toString('utf8')), refused);
  }
});

test('a .env that Windows PowerShell 5.1 appended to in UTF-16 is refused by its name', () => {
  const file = path.join(dir, '.env');
  for (const text of ['PAQVILO_ENV=test\r\n', '']) {
    write('.env', Buffer.concat([Buffer.from(text), Buffer.from('PAQVILO_SITE=beta\r\n', 'utf16le')]));
    assert.throws(() => loadCatalogue({ config }, {}), {
      code: 'configuration_error',
      message: `${file} holds UTF-16 text or other NUL characters. Save it as UTF-8.`,
    });
  }
});

test('a Windows path in double quotes in .env keeps a part that starts with n, wherever it stands', () => {
  const paths = {
    PAQVILO_REPO: String.raw`D:\new checkout\exports`,
    PAQVILO_EDITOR: String.raw`C:\Program Files\Contoso\new editor\notes.exe`,
    PAQVILO_ALPHA_SOURCE: String.raw`D:\exports\new portal`,
    PAQVILO_BETA_SOURCE: String.raw`\new\exports`,
    PAQVILO_SOURCE_ROOT: String.raw`D:\exports\n`,
    PAQVILO_SOURCE: String.raw`..\n`,
    PAQVILO_USER_DATA_DIR: String.raw`\\contoso\new\n`,
    PAQVILO_PROFILE_DIR: String.raw`D:\\new\\n`,
  };
  const read = (quote) => {
    write(
      '.env',
      Object.entries(paths)
        .map(([key, value]) => `${key}=${quote}${value}${quote}\n`)
        .join(''),
    );
    return loadCatalogue({ config }, {}).settings.values;
  };
  assert.deepEqual(read("'"), paths);
  assert.deepEqual(read('"'), paths);
  // A real line break is one: it is dropped at an end, and no text of its own appears in its place.
  write('.env', 'PAQVILO_REPO="D:\\new\n"\nPAQVILO_BASELINE="a\nb"\n');
  assert.deepEqual(loadCatalogue({ config }, {}).settings.values, {
    PAQVILO_REPO: String.raw`D:\new`,
    PAQVILO_BASELINE: 'a\nb',
  });
});

test('precedence: command line > shell > .env > catalogue', async () => {
  write('.env', 'PAQVILO_ENV=test\nPAQVILO_SCOPE=all\n');
  assert.equal((await load()).envName, 'test');
  assert.equal((await load({}, { PAQVILO_ENV: 'prod' })).envName, 'prod');
  assert.equal((await load({ env: 'dev' }, { PAQVILO_ENV: 'prod' })).envName, 'dev');
  // scope: the environment says 'changed', .env says 'all', the command line has the last word
  assert.equal((await load()).site.scope, 'all');
  assert.equal((await load({ scope: 'changed' })).site.scope, 'changed');
});

test("an environment's own baseline, scope and start page apply unless overridden", async () => {
  const cfg = await load({ env: 'test' });
  assert.equal(cfg.origin, 'https://alpha-test.example.com');
  assert.equal(cfg.site.markup.baseline, 'origin/release/test');
  assert.equal(cfg.site.scope, 'changed');
  assert.equal(cfg.site.startPath, '/home/');
  const over = await load({ env: 'test', baseline: 'HEAD', path: '/x' }, { PAQVILO_SCOPE: 'all' });
  assert.equal(over.site.markup.baseline, 'HEAD');
  assert.equal(over.site.scope, 'all');
  assert.equal(over.site.startPath, '/x');
});

test('--site for another site than the remembered one uses that site’s default environment', async () => {
  write('.env', 'PAQVILO_SITE=beta\nPAQVILO_ENV=uat\n');
  const cfg = await load({ site: 'alpha' });
  assert.equal(`${cfg.siteName}@${cfg.envName}`, 'alpha@dev');
  assert.match(cfg.notes[0], /PAQVILO_ENV=uat was chosen for site "beta"/);
  // naming the remembered site keeps the remembered environment
  assert.equal((await load({ site: 'beta' })).envName, 'uat');
  // even when the other site has an environment of the same name
  write('.env', 'PAQVILO_SITE=alpha\nPAQVILO_ENV=test\n');
  write('paqvilo.config.local.yml', 'sites:\n  beta:\n    environments:\n      test: https://beta-test.example.com\n');
  assert.equal((await load({ site: 'beta' })).envName, 'uat');
});

test('a caution environment is flagged', async () => {
  assert.equal((await load({ env: 'prod' })).caution, true);
});

test("an environment names the export's deployment profile it is uploaded with", async () => {
  assert.equal((await load({ env: 'prod' })).environmentDeploymentProfile, null);
  write(
    'paqvilo.config.local.yml',
    'sites:\n  alpha:\n    environments:\n      prod: { url: https://alpha.example.com, deploymentProfile: prod-site }\n',
  );
  assert.equal((await load({ env: 'prod' })).environmentDeploymentProfile, 'prod-site');
  write(
    'paqvilo.config.local.yml',
    'sites:\n  alpha:\n    environments:\n      prod: { url: https://alpha.example.com, deploymentProfile: ../x }\n',
  );
  await assert.rejects(load({ env: 'prod' }), /deploymentProfile must name a deployment profile of the export/);
});

test('.env can add an environment, repoint a site, and add a whole site', async () => {
  fs.mkdirSync(path.join(dir, 'elsewhere', 'web-pages'), { recursive: true });
  write(
    '.env',
    [
      'PAQVILO_ALPHA_ENV_MY_SANDBOX=https://sandbox.example.com',
      'PAQVILO_ALPHA_SOURCE=elsewhere',
      'PAQVILO_GAMMA_SOURCE=portals/gamma',
      'PAQVILO_GAMMA_ENV_DEV=https://gamma-dev.example.com',
    ].join('\n'),
  );
  const sandbox = await load({ env: 'my-sandbox' });
  assert.equal(sandbox.origin, 'https://sandbox.example.com');
  assert.equal(sandbox.sourceDir, path.join(dir, 'elsewhere'));
  // the catalogue's environments of that site are still there
  assert.deepEqual(Object.keys(loadCatalogue({ config }, {}).sites.alpha.environments), [
    'dev',
    'test',
    'prod',
    'my-sandbox',
  ]);
  const gamma = await load({ site: 'gamma' });
  assert.equal(`${gamma.siteName}@${gamma.envName} ${gamma.origin}`, 'gamma@dev https://gamma-dev.example.com');
  // and it gets the shared defaults like any catalogue site
  assert.deepEqual(gamma.site.inline.kinds, [
    'page-js',
    'page-css',
    'basic-form-js',
    'advanced-form-step-js',
    'list-js',
  ]);
});

test('one-off URL and source', async () => {
  const cfg = await load({ url: 'https://anything.example.com/x', source: path.join(dir, 'portals', 'beta') });
  assert.equal(cfg.envName, 'custom');
  assert.equal(cfg.origin, 'https://anything.example.com');
  assert.equal(cfg.sourceDir, path.join(dir, 'portals', 'beta'));
});

test('browser and behaviour settings come from .env', async () => {
  write(
    '.env',
    'PAQVILO_BROWSER=chrome\nPAQVILO_DEBUG_PORT=0\nPAQVILO_LIVE_RELOAD=false\nPAQVILO_SOURCE_MAPS=no\nPAQVILO_HEADLESS=true\n',
  );
  const cfg = await load();
  assert.equal(cfg.browser.channel, 'chrome');
  assert.equal(cfg.browser.debugPort, null);
  assert.equal(cfg.browser.headless, true);
  assert.equal(cfg.liveReload, false);
  assert.equal(cfg.sourceMaps, false);
  assert.equal((await load({ 'debug-port': '9333' })).browser.debugPort, 9333);
});

test('agent access defaults to enabled and can be disabled with validated personal settings', async () => {
  assert.equal((await load()).agent.enabled, true);
  assert.equal((await load({}, { PAQVILO_AGENT: 'false' })).agent.enabled, false);
  await assert.rejects(load({}, { PAQVILO_AGENT: 'maybe' }), /PAQVILO_AGENT must be true or false/);
  write('paqvilo.config.local.yml', 'agent: { enabled: false }');
  assert.equal((await load()).agent.enabled, false);
});

test('a site without environments says which key to add, and a URL of the command line still works', async () => {
  const text = `Site "bare" has no environments. Add one under sites.bare.environments in ${config}.`;
  for (const environments of ['', '\n    environments: {}']) {
    write('paqvilo.config.local.yml', `sites:\n  bare:\n    source: portals/gamma${environments}\n`);
    await assert.rejects(load({ site: 'bare' }), { message: text, code: 'configuration_error' });
    await assert.rejects(load({ site: 'bare', env: 'dev' }), { message: text, code: 'invalid_argument' });
    await assert.rejects(pickSiteAndEnv(loadCatalogue({ config }, {}), { site: 'bare' }), { message: text });
    await assert.rejects(targets({ portals: 'all' }), { message: text });
    await assert.rejects(analyze(null, { config, site: 'bare', env: 'dev' }), { message: text });
    assert.equal((await load({ site: 'bare', url: 'https://bare.example.com' })).envName, 'custom');
  }
  write('paqvilo.config.local.yml', 'sites:\n  alpha:\n    defaultEnv: nope\n');
  await assert.rejects(load(), /(Unknown environment|defaultEnv).*"?nope/);
});

test('mistakes are explained', async () => {
  await assert.rejects(load({ site: 'nope' }), /Unknown site "nope"\. Known sites: alpha, beta/);
  await assert.rejects(load({ env: 'nope' }), /Unknown environment "nope" for site "alpha"\. Known: dev, test, prod/);
  await assert.rejects(load({ scope: 'some' }), /scope must be 'all' or 'changed'/);
  await assert.rejects(load({}, { PAQVILO_BROWSER: 'netscape' }), /browser must be/);
  await assert.rejects(load({}, { PAQVILO_LIVE_RELOAD: 'maybe' }), /PAQVILO_LIVE_RELOAD must be true or false/);
  await assert.rejects(load({}, { PAQVILO_SCOPEE: 'all' }), /Unknown setting PAQVILO_SCOPEE/);
  fs.rmSync(path.join(dir, 'portals', 'alpha'), { recursive: true });
  await assert.rejects(load(), /does not exist: create or clone the portal export there/);
  fs.mkdirSync(path.join(dir, 'portals', 'alpha'));
  await assert.rejects(load(), /does not look like a portal extract/);
  write('paqvilo.config.yml', 'sites: [unclosed');
  await assert.rejects(load(), /paqvilo\.config\.yml is not valid YAML/);
});

test('a catalogue that is not valid YAML is named with the parser code and position, without its content', async () => {
  write('paqvilo.config.yml', 'defaultSite: alpha\nsites:\n: invented-secret-value: [\n');
  await assert.rejects(load(), (error) => {
    assert.match(
      error.message,
      /^\S*paqvilo\.config\.yml is not valid YAML \([A-Z_]+ at line 3, column \d+\)\. Fix the file\.$/,
    );
    // The file is outside the working directory: its whole path is given.
    assert.ok(path.isAbsolute(error.message.split(' is not valid')[0]), error.message);
    assert.doesNotMatch(error.message, /invented-secret-value|:$/);
    return true;
  });
});

test('diagnostic switches in the shell are not taken for settings', async () => {
  assert.equal((await load({}, { PAQVILO_DEBUG: '1', PAQVILO_KEEP_TEMP: '1' })).siteName, 'alpha');
});

test('tool variables read by scripts, Mirage and Code Apps are not settings, and typos are still rejected', async () => {
  const toolVariables = {
    PAQVILO_XRM_SDK: 'C:/example/Microsoft.Xrm.Sdk.dll',
    PAQVILO_CLR_RUNTIME: 'dotnet',
    PAQVILO_PAC_EXECUTABLE: 'pac',
    PAQVILO_GIT_EXECUTABLE: 'git',
    PAQVILO_TOOL_CACHE: 'cache',
    PAQVILO_MIRAGE_URL: 'http://127.0.0.1:8787',
    PAQVILO_MIRAGE_NAME: 'regression feature/login',
    PAQVILO_CODE_APP: 'alpha-app',
    PAQVILO_CONTAINER_IMAGE: 'paqvilo:latest',
    PAQVILO_CONTAINER_PORT_FIRST: '8800',
    PAQVILO_CONTAINER_PORT_LAST: '8899',
    PAQVILO_CONTAINER_RELAY_PORTS: '8787,8800-8899',
    PAQVILO_CONTAINER_RELAY_LOG: '0',
  };
  assert.equal((await load({}, toolVariables)).siteName, 'alpha');
  await assert.rejects(load({}, { PAQVILO_SCOPEE: 'all' }), /Unknown setting PAQVILO_SCOPEE/);
});

test('per-site variables match declared site names, add no phantom site and reject an ambiguous match', () => {
  write(
    'mixed.yml',
    [
      'sites:',
      '  my_site:',
      '    source: portals/my_site',
      '    environments: { dev: https://my-site.example.com }',
      '  my-site2:',
      '    source: portals/my-site2',
      '    environments: { dev: https://my-site2.example.com }',
      '  Alpha:',
      '    source: portals/alpha',
      '    environments: { dev: https://alpha-mixed.example.com }',
    ].join('\n'),
  );
  const shell = {
    PAQVILO_MY_SITE_SOURCE: 'elsewhere/one',
    PAQVILO_MY_SITE2_SOURCE: 'elsewhere/two',
    PAQVILO_ALPHA_SOURCE: 'elsewhere/three',
  };
  const { sites } = loadCatalogue({ config: path.join(dir, 'mixed.yml') }, shell);
  assert.deepEqual(new Set(Object.keys(sites)), new Set(['my_site', 'my-site2', 'Alpha']));
  assert.equal(sites.my_site.sourceDir, path.join(dir, 'elsewhere', 'one'));
  assert.equal(sites['my-site2'].sourceDir, path.join(dir, 'elsewhere', 'two'));
  assert.equal(sites.Alpha.sourceDir, path.join(dir, 'elsewhere', 'three'));

  write(
    'clash.yml',
    'sites:\n  Alpha:\n    environments: { dev: https://alpha.example.com }\n  alpha:\n    environments: { dev: https://alpha-lower.example.com }\n',
  );
  assert.throws(
    () => loadCatalogue({ config: path.join(dir, 'clash.yml') }, { PAQVILO_ALPHA_SOURCE: 'elsewhere' }),
    /ALPHA matches more than one site/,
  );
});

test('paqvilo.config.local.yml adds to the catalogue', async () => {
  write('paqvilo.config.local.yml', 'sites:\n  alpha:\n    environments:\n      mine: https://mine.example.com\n');
  assert.equal((await load({ env: 'mine' })).origin, 'https://mine.example.com');
  assert.equal((await load()).envName, 'dev');
});

test('use: writes the choice into .env text without disturbing the rest', () => {
  const example = '# comment\n#PAQVILO_SITE=sample\n\n#PAQVILO_ENV=sandbox\nPAQVILO_SCOPE=changed\n';
  let text = setEnvLine(example, 'PAQVILO_SITE', 'second');
  text = setEnvLine(text, 'PAQVILO_ENV', 'test');
  assert.equal(text, '# comment\nPAQVILO_SITE=second\n\nPAQVILO_ENV=test\nPAQVILO_SCOPE=changed\n');
  assert.equal(setEnvLine(text, 'PAQVILO_SITE', 'third'), text.replace('second', 'third'));
  assert.equal(setEnvLine('A=1', 'PAQVILO_SITE', 'sample'), 'A=1\nPAQVILO_SITE=sample\n');
  assert.equal(setEnvLine('', 'PAQVILO_SITE', 'sample'), 'PAQVILO_SITE=sample\n');
});

test('configuration fails early for malformed schemas and unsafe identifiers', async () => {
  for (const [text, message] of [
    ['sites: []', /No sites in paqvilo.config.yml/],
    ['sites: { alpha: nope }', /sites.alpha must be a mapping/],
    ['liveReload: "false"', /liveReload must be true or false/],
    ['defaults: { inline: { minSimilarity: 2 } }', /minSimilarity must be between 0 and 1/],
    ['defaults: { inlien: {} }', /Unknown setting defaults.inlien/],
    ['defaults: { routes: [{url: /x, file: a, dir: b}] }', /must select exactly one of file, dir or passthrough/],
    ['sites: { "../escape": {source: portals/alpha} }', /site name must contain only letters/],
    ['sites: { alpha: { environments: { dev: { caution: "false" } } } }', /caution must be true or false/],
  ]) {
    write('paqvilo.config.local.yml', text);
    await assert.rejects(load(), message, text);
  }
});

test('URLs, start paths and debugger ports are validated before launching', async () => {
  for (const url of ['file:///tmp/site', 'javascript:alert(1)', 'ftp://example.com', 'https://user:secret@example.com'])
    await assert.rejects(load({ url }), /URL/);
  for (const value of ['@evil.example/', '//evil.example/', '/\\evil.example/', 'https://evil.example/'])
    await assert.rejects(load({ path: value }), /same-origin/);
  for (const port of ['-1', '65536', '1.5', 'Infinity'])
    await assert.rejects(load({ 'debug-port': port }), /port|Port/);
  assert.equal(
    (await load({ path: '/about?q=yes#section', 'debug-port': '65535' })).site.startPath,
    '/about?q=yes#section',
  );
  await assert.rejects(load({ headed: true, headless: true }), /cannot be used together/);
});

test('a local override can extend a shorthand environment and disable the debugger', async () => {
  write(
    'paqvilo.config.local.yml',
    'browser: { debugPort: null }\nsites: { alpha: { environments: { dev: { baseline: release } } } }',
  );
  const cfg = await load();
  assert.equal(cfg.origin, 'https://alpha-dev.example.com');
  assert.equal(cfg.site.markup.baseline, 'release');
  assert.equal(cfg.browser.debugPort, null);
});

test('an explicit environment wins over a remembered one-off URL', async () => {
  write('.env', 'PAQVILO_URL=https://old.example.com\n');
  assert.equal((await load({ env: 'dev' })).origin, 'https://alpha-dev.example.com');
  assert.equal((await load()).origin, 'https://old.example.com');
  assert.equal(
    (await load({ env: 'dev', url: 'https://explicit.example.com' })).origin,
    'https://explicit.example.com',
  );
});

test('use updates export, spacing and duplicate values while preserving CRLF', () => {
  assert.equal(
    setEnvLine('export PAQVILO_SITE = alpha\r\nPAQVILO_SITE=beta\r\nX=1\r\n', 'PAQVILO_SITE', 'gamma'),
    'PAQVILO_SITE=gamma\r\nPAQVILO_SITE=gamma\r\nX=1\r\n',
  );
  assert.equal(setEnvLine('X=1\r\n', 'PAQVILO_SITE', 'alpha'), 'X=1\r\nPAQVILO_SITE=alpha\r\n');
  assert.throws(() => setEnvLine('', 'PAQVILO_SITE', 'alpha\nINJECTED=true'), /Invalid/);
});

test('prototype names are never usable as site selections or environment additions', async () => {
  await assert.rejects(load({ site: 'constructor' }), /Unknown site/);
  await assert.rejects(load({ env: 'constructor' }), /Unknown environment/);
  await assert.rejects(load({}, { PAQVILO_CONSTRUCTOR_SOURCE: 'x' }), /Invalid configuration key|site name/);
  assert.equal(Object.source, undefined);
});

test('selecting a site cannot silently reuse a one-off source from another checkout', async () => {
  write('.env', `PAQVILO_SOURCE=${path.join(dir, 'portals', 'beta')}\n`);
  assert.equal((await load({ site: 'alpha' })).sourceDir, path.join(dir, 'portals', 'alpha'));
  assert.equal((await load({ env: 'dev' })).sourceDir, path.join(dir, 'portals', 'beta'));
});

test('remembered selections disable stale one-off target settings in the file', () => {
  const text = rememberSelection(
    'PAQVILO_URL=https://old.example.com\r\nexport PAQVILO_SOURCE = old\r\n',
    'beta',
    'test',
    'alpha',
  );
  assert.match(text, /# PAQVILO_URL=https:\/\/old.example.com/);
  assert.match(text, /# export PAQVILO_SOURCE = old/);
  assert.match(text, /PAQVILO_SITE=beta\r\nPAQVILO_ENV=test\r\n$/);
});

test('portal mode defaults to selected and follows CLI, shell and .env precedence', async () => {
  const selected = await targets();
  assert.equal(selected.mode, 'selected');
  assert.equal(selected.initial.portals, 'selected');
  assert.deepEqual(selected.targets, [selected.initial]);
  write('.env', 'PAQVILO_PORTALS=all\n');
  assert.equal((await load()).portals, 'all');
  assert.equal((await targets()).targets.length, 3);
  assert.equal((await targets({}, { PAQVILO_PORTALS: 'selected' })).targets.length, 1);
  assert.equal((await targets({ portals: 'all' }, { PAQVILO_PORTALS: 'selected' })).targets.length, 3);
  assert.equal((await targets({ portals: 'selected' }, { PAQVILO_PORTALS: 'all' })).targets.length, 1);
  for (const portals of ['', 'ALL', 'every']) await assert.rejects(targets({ portals }), /portals must be/);
});

test('all portal targets retain environment defaults, isolated settings and initial-only paths', async () => {
  write('.env', 'PAQVILO_SITE=beta\nPAQVILO_ENV=uat\nPAQVILO_START_PATH=/remembered-start/\n');
  const result = await targets({ portals: 'all', path: '/initial-only/' });
  assert.equal(result.initial.siteName, 'beta');
  assert.equal(result.initial.site.startPath, '/initial-only/');
  assert.equal(
    result.targets.find((cfg) => cfg.siteName === 'beta'),
    result.initial,
  );
  const testEnv = result.targets.find((cfg) => cfg.siteName === 'alpha' && cfg.envName === 'test');
  assert.equal(testEnv.site.startPath, '/home/');
  assert.equal(testEnv.site.scope, 'changed');
  assert.equal(testEnv.site.markup.baseline, 'origin/release/test');
  assert.equal(result.initial.site.markup.baseline, 'origin/beta');
  assert.equal(
    result.targets.some((cfg) => cfg.caution),
    false,
  );
  write('paqvilo.config.local.yml', 'includeCaution: true\n');
  assert.ok((await targets({ portals: 'all' })).targets.some((cfg) => cfg.envName === 'prod' && cfg.caution));
  testEnv.site.inline.enabled = false;
  testEnv.site.routes.push({ url: '/only-test', passthrough: true });
  const devEnv = result.targets.find((cfg) => cfg.siteName === 'alpha' && cfg.envName === 'dev');
  assert.equal(devEnv.site.inline.enabled, true);
  assert.deepEqual(devEnv.site.routes, []);
  const global = await targets(
    { portals: 'all', scope: 'all', baseline: 'explicit-ref' },
    { PAQVILO_SCOPE: 'changed', PAQVILO_BASELINE: 'shell-ref' },
  );
  assert.ok(global.targets.every((cfg) => cfg.site.scope === 'all' && cfg.site.markup.baseline === 'explicit-ref'));
  const shell = await targets({ portals: 'all' }, { PAQVILO_SCOPE: 'changed', PAQVILO_BASELINE: 'shell-ref' });
  assert.ok(shell.targets.every((cfg) => cfg.site.scope === 'changed' && cfg.site.markup.baseline === 'shell-ref'));
});

test('all portal coverage includes .env site/source/environment additions with one catalogue read and no network', async (t) => {
  write(
    '.env',
    'PAQVILO_PORTALS=all\nPAQVILO_ALPHA_SOURCE=portals/gamma\nPAQVILO_ALPHA_ENV_SANDBOX=https://sandbox.example.com\nPAQVILO_GAMMA_SOURCE=portals/gamma\nPAQVILO_GAMMA_ENV_EXTRA=https://gamma-extra.example.com\n',
  );
  const read = fs.readFileSync;
  const reads = [];
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    reads.push(String(file));
    return read(file, ...args);
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('target discovery must remain offline'));
  const result = await targets();
  assert.equal(result.targets.length, 5);
  assert.ok(
    result.targets
      .filter((cfg) => cfg.siteName === 'alpha')
      .every((cfg) => cfg.sourceDir === path.join(dir, 'portals', 'gamma')),
  );
  assert.equal(result.targets.find((cfg) => cfg.siteName === 'gamma').origin, 'https://gamma-extra.example.com');
  assert.equal(reads.filter((file) => file === config).length, 1);
  assert.equal(reads.filter((file) => file === path.join(dir, '.env')).length, 1);
});

test('all portal mode rejects every one-off URL/source conflict even when selection would ignore it', async () => {
  for (const option of [{ url: 'https://custom.example.com' }, { source: 'portals/gamma' }]) {
    await assert.rejects(
      targets({ portals: 'all', site: 'alpha', ...option }),
      /portals=all cannot be combined with --(?:url|source)/,
    );
  }
  for (const setting of [{ PAQVILO_URL: 'https://custom.example.com' }, { PAQVILO_SOURCE: 'portals/gamma' }]) {
    await assert.rejects(
      targets({ portals: 'all', site: 'alpha', env: 'dev' }, setting),
      /portals=all cannot be combined with PAQVILO_(?:URL|SOURCE)/,
    );
  }
  write('.env', 'PAQVILO_PORTALS=all\nPAQVILO_URL=https://custom.example.com\n');
  await assert.rejects(targets(), /PAQVILO_URL/);
  const selected = await targets({ portals: 'selected' });
  assert.equal(selected.initial.origin, 'https://custom.example.com');
  assert.equal(selected.targets.length, 1);
});

test('single-target configuration still allows one-off overrides with the all-portals browser profile setting', async () => {
  write('.env', 'PAQVILO_PORTALS=all\n');
  const cfg = await load({ url: 'https://custom.example.com', source: path.join(dir, 'portals', 'gamma') });
  assert.equal(cfg.portals, 'all');
  assert.equal(cfg.origin, 'https://custom.example.com');
  assert.equal(cfg.sourceDir, path.join(dir, 'portals', 'gamma'));
  const remembered = await load({}, { PAQVILO_URL: 'https://remembered.example.com', PAQVILO_SOURCE: 'portals/beta' });
  assert.equal(remembered.origin, 'https://remembered.example.com');
  assert.equal(remembered.sourceDir, path.join(dir, 'portals', 'beta'));
});

test('all portal mode rejects duplicate origins but defers unvisited source validation', async () => {
  write(
    'paqvilo.config.local.yml',
    'sites:\n  beta:\n    environments:\n      uat: https://ALPHA-DEV.example.com:443/another-path\n',
  );
  await assert.rejects(
    targets({ portals: 'all' }),
    (error) =>
      /Duplicate portal origin https:\/\/alpha-dev.example.com/.test(error.message) &&
      /alpha @ dev/.test(error.message) &&
      /beta @ uat/.test(error.message),
  );
  assert.equal((await targets()).targets.length, 1, 'selected mode does not arm other origins');
  write('paqvilo.config.local.yml', 'sites:\n  beta:\n    source: nonexistent-extract\n');
  assert.equal(
    (await targets({ portals: 'all' })).targets.length,
    3,
    'unused extracts do not prevent the working-day session',
  );
  await assert.rejects(targets({ portals: 'all', site: 'beta' }), /source of site "beta".*does not exist/);
  write('paqvilo.config.local.yml', 'sites:\n  empty:\n    source: portals/gamma\n');
  await assert.rejects(targets({ portals: 'all' }), /Site "empty" has no environments/);
});

test('catalogue chooses the default portal mode; personal and CLI choices still override it', async () => {
  write('paqvilo.config.local.yml', 'portals: all\n');
  assert.equal((await targets()).mode, 'all');
  assert.equal((await targets({ portals: 'selected' })).mode, 'selected');
  assert.equal((await targets({}, { PAQVILO_PORTALS: 'selected' })).mode, 'selected');
  write('paqvilo.config.local.yml', 'portals: typo\n');
  await assert.rejects(targets(), /portals must be/);
});

test('all portal mode does not silently replace an invalid initial site or environment', async () => {
  await assert.rejects(targets({ portals: 'all', site: 'missing' }), /Unknown site/);
  await assert.rejects(targets({ portals: 'all', env: 'missing' }), /Unknown environment/);
  write('.env', 'PAQVILO_SITE=missing\nPAQVILO_PORTALS=all\n');
  await assert.rejects(targets(), /Unknown site/);
});

test('browser channel and named profile follow CLI, shell, .env and YAML precedence', async () => {
  const base = await load();
  assert.equal(base.browser.profile, null);
  assert.equal(base.browser.userDataDir, null);
  assert.equal(base.browser.profileDirectory, null);
  write('paqvilo.config.local.yml', 'browser: { channel: chromium, profile: Team-Default, profileDir: profiles-base }');
  assert.equal((await load()).browser.profile, 'team-default');
  write('.env', 'PAQVILO_BROWSER=chrome\nPAQVILO_PROFILE=Personal-Work\n');
  const personal = await load();
  assert.equal(personal.browser.profile, 'personal-work');
  assert.equal(personal.browser.channel, 'chrome');
  const shell = { PAQVILO_BROWSER: 'msedge', PAQVILO_PROFILE: 'Shell_Profile' };
  assert.equal((await load({}, shell)).browser.profile, 'shell_profile');
  const explicit = await load({ browser: 'chromium', profile: 'CLI-Work' }, shell);
  assert.equal(explicit.browser.profile, 'cli-work');
  assert.equal(explicit.browser.channel, 'chromium');
  assert.equal(
    explicit.browser.profileDir,
    'profiles-base',
    'named identity does not replace the configured base directory',
  );
});

test('external user-data paths resolve by their configuration layer and preserve profile directory spaces', async () => {
  write('paqvilo.config.local.yml', 'browser: { userDataDir: yaml-browser, profileDirectory: Default }');
  assert.equal((await load()).browser.userDataDir, path.join(dir, 'yaml-browser'));
  write('.env', 'PAQVILO_USER_DATA_DIR=personal-browser\nPAQVILO_PROFILE_DIRECTORY="Profile 1"\n');
  const personal = await load();
  assert.equal(personal.browser.userDataDir, path.join(dir, 'personal-browser'));
  assert.equal(personal.browser.profileDirectory, 'Profile 1');
  const shell = { PAQVILO_USER_DATA_DIR: 'shell-browser', PAQVILO_PROFILE_DIRECTORY: 'Profile 2' };
  assert.equal((await load({}, shell)).browser.userDataDir, path.join(dir, 'shell-browser'));
  const explicit = await load({ 'user-data-dir': 'command-browser', 'profile-directory': 'Profile 3' }, shell);
  assert.equal(explicit.browser.userDataDir, path.resolve('command-browser'));
  assert.equal(explicit.browser.profileDirectory, 'Profile 3');
  const absolute = path.join(dir, 'absolute-browser');
  assert.equal((await load({ 'user-data-dir': absolute })).browser.userDataDir, absolute);
});

// @test-kind security: a profile selector cannot traverse out of the profile directory
test('profile selectors reject traversal, reserved names, controls and ambiguous settings', async () => {
  for (const profile of [
    '',
    '.',
    '..',
    '../outside',
    'a/b',
    'a\\b',
    'has spaces',
    'CON',
    'lpt9',
    'x'.repeat(65),
    'bad\nname',
  ]) {
    await assert.rejects(load({ profile }), /browser.profile/, `profile ${JSON.stringify(profile)}`);
  }
  for (const child of [
    '',
    '.',
    '..',
    '../outside',
    'a/b',
    'a\\b',
    'CON',
    'NUL.txt',
    'COM¹',
    'Profile 1.',
    'Profile 1 ',
    'bad:name',
    'bad?name',
    'bad\u007fname',
    'x'.repeat(256),
  ]) {
    await assert.rejects(
      load({ 'user-data-dir': 'browser-root', 'profile-directory': child }),
      /browser.profileDirectory/,
      `child ${JSON.stringify(child)}`,
    );
  }
  for (const root of ['', '   ', 'bad\u0000root', 'bad\nroot'])
    await assert.rejects(load({ 'user-data-dir': root }), /browser.userDataDir/);
  await assert.rejects(load({ 'profile-directory': 'Default' }), /requires browser.userDataDir/);
  await assert.rejects(load({ profile: 'work', 'user-data-dir': 'browser-root' }), /cannot be combined/);
  write('.env', 'PAQVILO_PROFILE=remembered\n');
  await assert.rejects(
    load({ 'user-data-dir': 'browser-root' }),
    /cannot be combined/,
    'CLI does not silently clear a different stored selector',
  );
  write('.env', 'PAQVILO_USER_DATA_DIR=remembered-root\n');
  await assert.rejects(load({ profile: 'work' }), /cannot be combined/);
  await assert.rejects(
    load({}, { PAQVILO_PROFILE_DIRECTORY: 'Profile 1 ' }),
    /browser.profileDirectory/,
    'shell directory spelling is not silently trimmed',
  );
  write('.env', 'PAQVILO_USER_DATA_DIR=remembered-root\nPAQVILO_PROFILE_DIRECTORY="Profile 1 "\n');
  await assert.rejects(load(), /browser.profileDirectory/, 'quoted .env directory spelling is not silently trimmed');
  write('.env', 'PAQVILO_PROFILE=" work "\n');
  await assert.rejects(load(), /browser.profile/, 'quoted profile names must satisfy the same validation as CLI names');
});

test('profile fields are schema checked and CDP attachment cannot ignore a resolved profile selection', async () => {
  for (const browser of [
    { profile: 12 },
    { profile: 'reserved space' },
    { userDataDir: true },
    { profileDirectory: ['Default'] },
    { profileDirectory: '..' },
  ]) {
    write('paqvilo.config.local.yml', JSON.stringify({ browser }));
    await assert.rejects(load(), /browser\./);
  }
  write('paqvilo.config.local.yml', 'browser: { cdpUrl: "http://127.0.0.1:9000", debugPort: null }');
  write('.env', 'PAQVILO_CDP_URL=http://127.0.0.1:9001\n');
  assert.equal((await load()).browser.cdpUrl, 'http://127.0.0.1:9001');
  assert.equal((await load({}, { PAQVILO_CDP_URL: 'http://127.0.0.1:9002' })).browser.cdpUrl, 'http://127.0.0.1:9002');
  assert.equal(
    (await load({ 'cdp-url': 'ws://127.0.0.1:9003/devtools/browser/id' })).browser.cdpUrl,
    'ws://127.0.0.1:9003/devtools/browser/id',
  );
  for (const selector of [
    { profile: 'work' },
    { 'user-data-dir': 'browser-root' },
    { 'user-data-dir': 'browser-root', 'profile-directory': 'Default' },
  ]) {
    await assert.rejects(load(selector), /browser.cdpUrl.*cannot be combined/);
  }
  await assert.rejects(load({ 'cdp-url': 'https://user:secret@example.com' }), /credentials/);
  // A channel names the running everyday browser, and a profile directory names the open profile to use in it.
  const everyday = await load({ 'cdp-url': 'msedge', 'profile-directory': 'Profile 5' });
  assert.equal(everyday.browser.cdpUrl, 'msedge');
  assert.equal(everyday.browser.profileDirectory, 'Profile 5');
  assert.equal(everyday.browser.userDataDir, null);
  write('.env', '');
  write('paqvilo.config.local.yml', 'browser: { cdpUrl: chrome, profileDirectory: Default, debugPort: null }');
  const personal = await load();
  assert.equal(personal.browser.cdpUrl, 'chrome');
  assert.equal(personal.browser.profileDirectory, 'Default');
  for (const unknown of ['firefox', 'edge', 'MSEDGE'])
    await assert.rejects(load({ 'cdp-url': unknown }), /browser.cdpUrl is not a URL/);
});

test('CDP selection cannot silently ignore an inherited or explicit launch debugger port', async () => {
  write('paqvilo.config.local.yml', 'browser: { cdpUrl: "http://127.0.0.1:9222" }');
  await assert.rejects(load(), /browser.debugPort.*cannot be combined with browser.cdpUrl/);
  assert.equal((await load({ 'debug-port': '0' })).browser.debugPort, null);
  assert.equal((await load({}, { PAQVILO_DEBUG_PORT: '0' })).browser.debugPort, null);
  for (const cdpUrl of ['http://127.0.0.1:9222', 'ws://127.0.0.1:9333/devtools/browser/invented']) {
    await assert.rejects(
      load({ 'cdp-url': cdpUrl, 'debug-port': '9222' }),
      /browser.debugPort.*cannot be combined with browser.cdpUrl/,
    );
  }
  write('paqvilo.config.local.yml', 'browser: { cdpUrl: "http://127.0.0.1:9333", debugPort: null }');
  assert.equal((await load()).browser.cdpUrl, 'http://127.0.0.1:9333');
  await assert.rejects(
    load({}, { PAQVILO_DEBUG_PORT: '9222' }),
    /browser.debugPort.*cannot be combined with browser.cdpUrl/,
  );
});

test('all portal targets share resolved browser choices without sharing mutable settings', async () => {
  const result = await targets({ portals: 'all', browser: 'chrome', profile: 'Team_Work' });
  assert.ok(result.targets.every((cfg) => cfg.browser.channel === 'chrome' && cfg.browser.profile === 'team_work'));
  result.targets[0].browser.profile = 'changed-one';
  assert.ok(result.targets.slice(1).every((cfg) => cfg.browser.profile === 'team_work'));
  const again = await targets({ portals: 'all', 'user-data-dir': 'profiles-root', 'profile-directory': 'Profile 1' });
  assert.ok(
    again.targets.every(
      (cfg) =>
        cfg.browser.profile === null &&
        cfg.browser.userDataDir === path.resolve('profiles-root') &&
        cfg.browser.profileDirectory === 'Profile 1',
    ),
  );
  assert.equal((await load()).browser.profile, null, 'resolution does not mutate defaults or the catalogue');
});

test('Mirage dataverse simulator settings resolve from the catalogue mirage key', async () => {
  write('paqvilo.config.local.yml', 'sites:\n  alpha:\n    mirage:\n      dataverse: { enabled: true }\n');
  assert.equal((await load()).mirageConfig.dataverse.enabled, true);
  write('paqvilo.config.local.yml', 'sites:\n  alpha:\n    mirage:\n      dataverse: { port: 70000 }\n');
  await assert.rejects(load(), /mirage\.dataverse\.port must be an integer/);
});

test('Mirage settings resolve projects and data packs from the catalogue folder and Solution roots from the checkout', async () => {
  for (const site of ['alpha', 'beta'])
    fs.mkdirSync(path.join(dir, 'checkout', 'portals', site, 'web-files'), { recursive: true });
  write(
    'paqvilo.config.local.yml',
    [
      'sourceRoot: checkout',
      'defaults:',
      '  mirage: { port: 0, preset: open-sandbox }',
      'sites:',
      '  alpha:',
      '    mirage:',
      '      project: mirage/alpha.project.yml',
      '      solutionRoots: [../solutions/Base, ../solutions/Business]',
      '      dataPacks: [packs/local/pack.mjs, { id: shared-pack, module: packs/shared/pack.mjs }]',
      '',
    ].join('\n'),
  );
  assert.deepEqual((await load()).mirageConfig, {
    project: path.join(dir, 'mirage', 'alpha.project.yml'),
    solutionRoots: [path.join(dir, 'solutions', 'Base'), path.join(dir, 'solutions', 'Business')],
    solutionOrder: 'derived',
    dataPacks: [
      { id: null, module: path.join(dir, 'packs', 'local', 'pack.mjs') },
      { id: 'shared-pack', module: path.join(dir, 'packs', 'shared', 'pack.mjs') },
    ],
    port: 0,
    preset: 'open-sandbox',
    observed: null,
  });
  assert.deepEqual(
    (await load({ site: 'beta' })).mirageConfig,
    {
      project: null,
      solutionRoots: [],
      solutionOrder: 'derived',
      dataPacks: [],
      port: 0,
      preset: 'open-sandbox',
      observed: null,
    },
    'defaults apply to every site',
  );
  for (const site of ['alpha', 'beta'])
    fs.mkdirSync(path.join(dir, 'worktree', 'portals', site, 'web-files'), { recursive: true });
  assert.deepEqual(
    (await load({ repo: path.join(dir, 'worktree') })).mirageConfig.solutionRoots,
    [path.join(dir, 'solutions', 'Base'), path.join(dir, 'solutions', 'Business')],
    'sibling roots follow the selected checkout',
  );
  write(
    'paqvilo.config.local.yml',
    'sourceRoot: checkout\ndefaults:\n  mirage: { port: 0, preset: open-sandbox }\nsites:\n  alpha:\n    mirage: null\n',
  );
  assert.deepEqual(
    (await load()).mirageConfig,
    {
      project: null,
      solutionRoots: [],
      solutionOrder: 'derived',
      dataPacks: [],
      port: null,
      preset: null,
      observed: null,
    },
    'a personal null clears inherited settings',
  );
  assert.equal((await load()).mirage, undefined, 'the resolved settings never collide with the Mirage-mode flag');
});

test('a Solution root takes the spelling of pluginAssemblySources, with the meaning of its string form', async (t) => {
  const root = tempDirSync('solution-root-spelling-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, 'paqvilo.config.yml');
  const read = (spelled) => {
    const roots = JSON.stringify([spelled('../solutions/Base'), '../solutions/Business']);
    fs.writeFileSync(
      config,
      `sourceRoot: checkout
defaults: { mirage: { solutionRoots: ${roots} } }
sites:
  alpha: { source: alpha, mirage: { solutionRoots: ${roots} } }
  beta: { source: beta }
  gamma: { source: gamma }
organizations:
  shared: { portals: [gamma], solutionRoots: ${roots} }
`,
    );
    return loadCatalogue({ config }, {});
  };
  const named = read((sourceRoot) => ({ sourceRoot }));
  assert.deepEqual(
    named,
    read((text) => text),
  );
  const { solutionRoots } = resolveMirageConfig(named.sites.alpha.mirage, {
    configDir: root,
    sourceRoot: named.sourceRoot,
  });
  // The checkout is the base in both spellings, not the folder of the catalogue.
  assert.deepEqual(
    solutionRoots,
    ['Base', 'Business'].map((name) => path.join(root, 'solutions', name)),
  );
  for (const refused of [{ sourceRoot: 1 }, { path: '../solutions' }, { sourceRoot: '../a', extra: true }])
    assert.throws(() => read(() => refused), /solutionRoots\[0\] must be a non-empty string/);
});

test('Mirage settings are schema checked', async () => {
  for (const text of [
    'defaults: { mirage: { unknown: 1 } }',
    'defaults: { mirage: { port: 70000 } }',
    'defaults: { mirage: { port: "8787" } }',
    'defaults: { mirage: [] }',
    'sites: { alpha: { mirage: { solutionRoots: ../solutions } } }',
    'sites: { alpha: { mirage: { solutionRoots: [1] } } }',
    'sites: { alpha: { mirage: { dataPacks: [{ id: Bad ID, module: pack.mjs }] } } }',
    'sites: { alpha: { mirage: { dataPacks: [{ path: pack.mjs }] } } }',
    'sites: { alpha: { mirage: { preset: "two words" } } }',
    'sites: { alpha: { mirage: { project: "" } } }',
  ]) {
    write('paqvilo.config.local.yml', text);
    await assert.rejects(load(), /mirage/, text);
  }
});

test('resolved catalogue reports effective paths and shell, env, local and catalogue provenance', async (t) => {
  const root = tempDirSync('paqvilo-resolved-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'portal'));
  const config = path.join(root, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    'sourceRoot: .\nsites:\n  synthetic:\n    source: portal\n    environments: { dev: https://synthetic.example.test }\n    mirage: { port: 8888 }\n',
  );
  let resolved = await resolveCatalogue({ config }, {});
  assert.equal(resolved.provenance.sourceRoot, 'catalogue');
  assert.equal(resolved.sites[0].sourceDir, path.join(root, 'portal'));
  assert.equal(resolved.sites[0].mirage.port, 8888);
  assert.equal(resolved.sites[0].mirage.stateFile, path.join(root, '.paqvilo/simulator/synthetic/state.json'));
  fs.writeFileSync(
    path.join(root, 'paqvilo.config.local.yml'),
    'sourceRoot: .\nsites:\n  synthetic:\n    mirage: { port: 8999 }\n',
  );
  resolved = await resolveCatalogue({ config }, {});
  assert.equal(resolved.provenance.sourceRoot, 'local config');
  assert.equal(resolved.sites[0].provenance.port, 'local config');
  assert.equal(resolved.sites[0].mirage.port, 8999);
  fs.writeFileSync(path.join(root, '.env'), 'PAQVILO_REPO=.\nPAQVILO_SYNTHETIC_SOURCE=portal\n');
  resolved = await resolveCatalogue({ config }, {});
  assert.equal(resolved.provenance.sourceRoot, '.env');
  assert.equal(resolved.sites[0].provenance.sourceDir, '.env');
  resolved = await resolveCatalogue({ config }, { PAQVILO_REPO: root });
  assert.equal(resolved.provenance.sourceRoot, 'shell');
});

test('an explicit catalogue does not probe an unrelated working directory or share mutable site settings', (t) => {
  const cwd = path.join(dir, 'unused');
  const lookups = t.mock.method(fs.realpathSync, 'native');
  const first = loadCatalogue({ config, cwd }, {});
  first.sites.alpha.environments.dev.url = 'https://changed.example.test';
  const second = loadCatalogue({ config, cwd }, {});
  assert.equal(second.sites.alpha.environments.dev.url, 'https://alpha-dev.example.com');
  assert.ok(!lookups.mock.calls.some(({ arguments: [file] }) => file === cwd));
});

test('a --config path typed in another letter case names the catalogue as its folder stores it', (t) => {
  const root = tempDirSync('paqvilo-config-case-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = path.join(root, 'Project', 'paqvilo.config.yml');
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(config, CATALOGUE);
  const typed = path.join(root, 'PROJECT', 'paqvilo.config.yml');
  if (!fs.existsSync(typed)) return t.skip('this file system tells letter cases apart');
  const catalogue = loadCatalogue({ config: typed }, {});
  assert.equal(catalogue.configFile, config);
  assert.equal(catalogue.configDir, path.dirname(config));
  assert.equal(loadCatalogue({ cwd: path.dirname(typed) }, {}).configFile, config, 'the same without --config');
});
