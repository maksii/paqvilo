// @test-kind contract: an evidence text beside observed settings has no effect, and values that change nothing are reported once
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from '../../test/helpers/yaml.mjs';
import { createSimulator } from '../server.mjs';
import { OBSERVED_CHOICES, observedConfig } from '../lib/project-config.mjs';
import { observedRedundancies } from '../lib/observed-settings.mjs';
import { applyObserved, signInPath } from '../lib/redirects.mjs';
import { observedText } from '../admin/observed-text.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { loadConfig } from '../../lense/config.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { createFixture, tempDirSync, withoutToolkitEnvironment } from '../../test/fixture.mjs';

const REDUNDANT = 'OBSERVED_VALUE_REDUNDANT';
const UNUSED = 'CONFIG_EVIDENCE_UNUSED';
const MAP = {
  loginPath: '/login',
  webApiInnerError: 'dataverse-errors',
  evidence: { loginPath: ' seen on the test site ', webApiInnerError: 'failed write on the test site' },
};
const settingsOf = (observed) => observedRedundancies(observed).map((entry) => entry.setting);

test('one text, a text for each setting and no text give the same settings', () => {
  const settings = { loginPath: '/login', webApiInnerError: 'dataverse-errors' };
  const mapped = observedConfig(MAP);
  assert.deepEqual(mapped, settings);
  // Normalising again changes nothing, as mirage init writes the accepted block back.
  assert.deepEqual(observedConfig(mapped), mapped);
  assert.deepEqual(observedConfig({ ...settings, evidence: ' one capture ' }), settings);
  assert.deepEqual(observedConfig(settings), settings);
});

test('no form of the text refuses a block, and the settings beside it stay validated', () => {
  const block = { loginPath: '/login', webApiInnerError: 'dataverse-errors' };
  for (const evidence of [
    { loginPath: 'seen' },
    { loginPath: 'seen', webApiInnerError: ' ' },
    { loginPath: 'seen', webApiInnerError: 7 },
    { loginPth: 'seen', webApiAntiForgery: 'seen', evidence: 'seen' },
    {},
    ['seen'],
    ' ',
    null,
  ]) {
    assert.deepEqual(observedConfig({ ...block, evidence }), block, JSON.stringify(evidence));
    assert.throws(() => observedConfig({ ...block, loginPth: '/', evidence }), /Unknown observed key 'loginPth'/);
    assert.throws(() => observedConfig({ ...block, webApiInnerError: 'some', evidence }), /webApiInnerError must be/);
  }
  // A setting a site switches off is absent, whatever a merged default mapping brings.
  const evidence = { loginPath: 'seen', webApiAntiForgery: 'seen' };
  assert.deepEqual(observedConfig({ ...block, webApiAntiForgery: null, evidence }), block);
});

test('default values and values without an effect are reported, observations are not', () => {
  const defaults = [
    ['loginPath', '/SignIn'],
    ['webApiInnerError', 'all-errors'],
    // Defaults that are not the first listed choice.
    ['webApiAntiForgery', 'decryption-401'],
    ['nativeFormTransport', 'postback'],
    ['subgridLabelMarkup', 'sanitized'],
    ['powerBiOutput', 'placeholder'],
    ['richTextEmptyValue', 'absent'],
    ['richTextReadyEvent', 'absent'],
    ['hostDirectories', 'host-answers'],
    ['legacyJqueryUiScript', 'empty'],
    ['servicesAbout', 'status-page'],
    ['webApiFetchJoinFields', 'structural'],
    ['dataverseBulkTargetType', 'required'],
    ['siteVisibility', 'public'],
  ];
  for (const [key, value] of defaults) {
    const [finding, ...rest] = observedRedundancies(observedConfig({ [key]: value, evidence: 'seen' }));
    assert.deepEqual([finding?.code, finding?.severity, finding?.setting, rest.length], [REDUNDANT, 'info', key, 0]);
    assert.match(finding.message, /is the default/);
  }
  // Mirage reads none of these: each value an existing configuration may hold is accepted and reported, also the value
  // that asks for a behaviour no recorded site has.
  const withoutEffect = [
    'liquidFetchErrorMessage',
    'liquidFetchExecution',
    'modalFormShell',
    'modalFormWebsite',
    'portalFetchTextInequality',
    'webApiCountSegment',
    'webApiDateParsing',
    'webApiFetchAllAttributes',
    'webApiFetchNameAttributes',
    'webApiMutationPermissionText',
  ];
  for (const key of withoutEffect)
    for (const value of OBSERVED_CHOICES[key]) {
      const [finding, ...rest] = observedRedundancies(observedConfig({ [key]: value, evidence: 'seen' }));
      assert.deepEqual([finding?.code, finding?.severity, finding?.setting, rest.length], [REDUNDANT, 'info', key, 0]);
      assert.match(
        finding.message,
        new RegExp(`^observed\\.${key} "${value}" changes nothing: on every site .* Delete this setting\\.$`),
      );
    }
  assert.deepEqual(
    settingsOf(
      observedConfig({
        // The documented path differs by case from the default, so it is an observation.
        loginPath: '/signin',
        webApiAntiForgery: 'cookie-mismatch-403',
        nativeFormTransport: 'json',
        webApiGlobalPaging: 'maxpagesize',
        // corsPages requires a public site, so here the value is needed.
        siteVisibility: 'public',
        corsPages: ['/shared/'],
        bootstrapStylesheet: 'platform',
        evidence: 'seen',
      }),
    ),
    [],
  );
  // The content delivery network model keeps files of a site stated as public only.
  const network = (contentDeliveryNetwork) =>
    settingsOf(observedConfig({ siteVisibility: 'public', contentDeliveryNetwork, evidence: 'seen' }));
  assert.deepEqual(network('enabled'), []);
  assert.deepEqual(network('azure-front-door-static'), []);
  assert.deepEqual(network('disabled'), ['siteVisibility', 'contentDeliveryNetwork']);
});

test('a value that states the default of an earlier version is kept, and one finding names the recorded answer', () => {
  const observed = observedConfig({ webApiReadResponse: 'local' });
  assert.equal(observed.webApiReadResponse, 'local');
  const [finding, ...rest] = observedRedundancies(observed);
  assert.deepEqual(
    [finding.code, finding.severity, finding.setting, rest.length],
    ['OBSERVED_VALUE_FORMER_DEFAULT', 'info', 'webApiReadResponse', 0],
  );
  assert.match(finding.message, /earlier versions\. The recorded sites answer "jsonnet-indented"/);
});

test('the sign-in path and its finding name no text, and findings are added once', () => {
  const portal = { settings: {}, diagnostics: [] };
  const applied = applyObserved(portal, observedConfig({ ...MAP, portalFetchTextInequality: null }));
  assert.deepEqual(signInPath(applied), { path: '/login', source: 'observed' });
  const [login, ...others] = applied.diagnostics;
  assert.equal(login.code, 'LOGIN_PATH_OBSERVED');
  assert.match(login.message, /the observed sign-in path \/login is used\.$/);
  assert.doesNotMatch(JSON.stringify(login), /evidence|seen on the test site/);
  assert.deepEqual(others, []);
  const redundant = applyObserved(portal, observedConfig({ webApiInnerError: 'all-errors', evidence: 'seen' }));
  assert.deepEqual(
    redundant.diagnostics.map((entry) => entry.code),
    [REDUNDANT],
  );
  assert.deepEqual(portal.diagnostics, []);
});

test('the Runtime state view, list and doctor show each setting without a text', () => {
  const observed = observedConfig({
    loginPath: '/login',
    headers: { page: { 'x-frame-options': 'SAMEORIGIN' } },
    evidence: { loginPath: 'sign-in capture', headers: 'page capture' },
  });
  const text = observedText(observed);
  assert.equal(text, 'loginPath /login, headers (page x-frame-options=SAMEORIGIN)');
  const single = observedConfig({ loginPath: '/login', webApiInnerError: 'dataverse-errors', evidence: 'one capture' });
  const line = 'loginPath /login, webApiInnerError dataverse-errors';
  assert.equal(observedText(single), line);
});

/** A catalogue with one invented site whose observed block is given; `defaults` fills defaults.mirage.observed. */
function catalogue(t, observed, defaults) {
  const portal = createFixture();
  const work = tempDirSync('paqvilo-evidence-');
  t.after(() => {
    portal.cleanup();
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const config = path.join(work, 'paqvilo.config.yml');
  fs.writeFileSync(
    config,
    YAML.stringify({
      sourceRoot: work,
      defaultSite: 'contoso',
      ...(defaults ? { defaults: { mirage: { observed: defaults } } } : {}),
      sites: {
        contoso: {
          source: portal.dir,
          environments: { dev: 'https://contoso-dev.example.invalid' },
          mirage: { observed },
        },
      },
    }),
  );
  return { config, work, portal };
}

async function preflight(config, work, ...flags) {
  const text = { out: '', err: '' };
  const stream = (name) => ({ write: (chunk) => (text[name] += chunk) });
  const code = await runMirageCommand(['preflight', '--config', config, '--site', 'contoso', ...flags], {
    stdout: stream('out'),
    stderr: stream('err'),
    cwd: work,
  });
  return { code, ...text };
}

test('preflight loads a mapping, reports the texts once and reports a default once', async (t) => {
  withoutToolkitEnvironment(t);
  const mapped = catalogue(t, MAP);
  const loaded = await preflight(mapped.config, mapped.work, '--json');
  assert.equal(loaded.code, 0, loaded.err);
  const { diagnostics } = JSON.parse(loaded.out);
  assert.deepEqual(
    diagnostics.filter((entry) => entry.code === REDUNDANT),
    [],
  );
  assert.deepEqual(
    diagnostics.filter((entry) => entry.code === UNUSED).map(({ severity, places }) => [severity, places]),
    [['info', ['observed']]],
  );

  const redundant = catalogue(t, { webApiInnerError: 'all-errors', evidence: 'seen' });
  const report = JSON.parse((await preflight(redundant.config, redundant.work, '--json')).out);
  const findings = report.diagnostics.filter((entry) => entry.code === REDUNDANT);
  assert.deepEqual(
    findings.map(({ severity, setting }) => [severity, setting]),
    [['info', 'webApiInnerError']],
  );
  const printed = await preflight(redundant.config, redundant.work);
  assert.equal(printed.code, 0, printed.err);
  assert.equal(printed.out.split('observed.webApiInnerError "all-errors" is the default').length, 2);

  assert.equal(printed.out.split('The evidence text has no effect in observed.').length, 2);

  const without = catalogue(t, { loginPath: '/SignIn' });
  const clean = await preflight(without.config, without.work, '--json');
  assert.equal(clean.code, 0, clean.err);
  assert.doesNotMatch(clean.out, /evidence text/);
});

test('the settings of a site merge with those of defaults.mirage.observed, whatever their texts', async (t) => {
  withoutToolkitEnvironment(t);
  const { config } = catalogue(
    t,
    { loginPath: '/login', evidence: { loginPath: 'site capture' } },
    { webApiInnerError: 'dataverse-errors', evidence: { webApiInnerError: 'shared capture' } },
  );
  const { mirageConfig } = await loadConfig({ config, site: 'contoso', env: 'dev' }, {});
  assert.deepEqual(observedConfig(mirageConfig.observed), {
    loginPath: '/login',
    webApiInnerError: 'dataverse-errors',
  });
});

test('a default that replaces another value of defaults.mirage.observed is not reported', async (t) => {
  withoutToolkitEnvironment(t);
  const observed = { redirect301: 'temporary', webApiInnerError: 'all-errors' };
  const reported = async (defaults) => {
    const { config, work } = catalogue(t, observed, defaults);
    const { mirageConfig } = await loadConfig({ config, site: 'contoso', env: 'dev' }, {});
    const { out } = await preflight(config, work, '--json');
    const printed = JSON.parse(out).diagnostics.filter(({ code }) => code === REDUNDANT);
    const settings = settingsOf(observedConfig(mirageConfig.observed));
    assert.deepEqual(printed.map(({ setting }) => setting).sort(), settings.sort());
    return settings;
  };
  assert.deepEqual(await reported(undefined), ['redirect301', 'webApiInnerError']);
  assert.deepEqual(await reported({ redirect301: 'temporary' }), ['redirect301', 'webApiInnerError']);
  assert.deepEqual(await reported({ redirect301: 'configured' }), ['webApiInnerError']);
  assert.deepEqual(await reported({ redirect301: 'configured', webApiInnerError: 'dataverse-errors' }), []);
});

test('a runtime lists one information diagnostic for a default value, also after a reload', async (t) => {
  withoutToolkitEnvironment(t);
  const portal = createFixture();
  t.after(() => portal.cleanup());
  const app = ownedClose(
    t,
    await createSimulator({
      sourceDir: portal.dir,
      watch: false,
      observed: {
        loginPath: '/login',
        webApiInnerError: 'all-errors',
        evidence: { loginPath: 'sign-in capture', webApiInnerError: 'failed write' },
      },
    }),
  );
  const redundant = async () => {
    const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
    return diagnostics.filter((entry) => entry.code === REDUNDANT).map((entry) => [entry.severity, entry.setting]);
  };
  assert.deepEqual(await redundant(), [['info', 'webApiInnerError']]);
  await app.reload();
  assert.deepEqual(await redundant(), [['info', 'webApiInnerError']]);
});

test('a standalone runtime reports a default value too', async (t) => {
  withoutToolkitEnvironment(t);
  const app = ownedClose(
    t,
    await createSimulator({
      runtime: { kind: 'dataverse-api' },
      watch: false,
      observed: { dataverseErrorStacks: 'diagnostic', evidence: 'seen' },
    }),
  );
  const { diagnostics } = await (await fetch(`${app.url}/_sim/api/diagnostics`)).json();
  assert.deepEqual(
    diagnostics.filter((entry) => entry.code === REDUNDANT).map((entry) => [entry.severity, entry.setting]),
    [['info', 'dataverseErrorStacks']],
  );
});
