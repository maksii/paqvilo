// @test-kind contract: observed evidence is one text or one per setting, and values that change nothing are reported once
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { createSimulator } from '../server.mjs';
import { observedConfig } from '../lib/project-config.mjs';
import { evidenceFor, observedRedundancies } from '../lib/observed-settings.mjs';
import { applyObserved, signInPath } from '../lib/redirects.mjs';
import { observedText } from '../admin/observed-text.mjs';
import { runMirageCommand } from '../cli-command.mjs';
import { loadConfig } from '../../lense/config.mjs';
import { ownedClose } from '../testing/owned-fixture.mjs';
import { createFixture, tempDirSync, withoutToolkitEnvironment } from '../../test/fixture.mjs';

const REDUNDANT = 'OBSERVED_VALUE_REDUNDANT';
const MAP = {
  loginPath: '/SignIn',
  webApiInnerError: 'all-errors',
  evidence: { loginPath: ' seen on the test site ', webApiInnerError: 'failed write on the test site' },
};
const settingsOf = (observed) => observedRedundancies(observed).map((entry) => entry.setting);

test('evidence is one text for every setting, or one text for each', () => {
  const mapped = observedConfig(MAP);
  assert.deepEqual(mapped.evidence, {
    loginPath: 'seen on the test site',
    webApiInnerError: 'failed write on the test site',
  });
  assert.equal(evidenceFor(mapped, 'loginPath'), 'seen on the test site');
  assert.equal(evidenceFor(mapped, 'canvasDisplay'), null);
  // Normalising again changes nothing, as mirage init writes the accepted block back.
  assert.deepEqual(observedConfig(mapped), mapped);
  const single = observedConfig({ loginPath: '/SignIn', webApiInnerError: 'all-errors', evidence: ' one capture ' });
  assert.equal(single.evidence, 'one capture');
  assert.equal(evidenceFor(single, 'webApiInnerError'), 'one capture');
});

test('a mapping names every setting of the block and no other', () => {
  const block = { loginPath: '/SignIn', webApiInnerError: 'all-errors' };
  const refused = (evidence, pattern, extra = {}) =>
    assert.throws(() => observedConfig({ ...block, ...extra, evidence }), pattern);
  refused({ loginPath: 'seen' }, /observed\.evidence must name the observation behind webApiInnerError$/);
  refused({ loginPath: 'seen', webApiInnerError: ' ' }, /behind webApiInnerError$/);
  refused({ loginPath: 'seen', webApiInnerError: 7 }, /behind webApiInnerError$/);
  refused({}, /behind loginPath, webApiInnerError$/);
  refused(['seen'], /behind loginPath, webApiInnerError$/);
  const full = { loginPath: 'seen', webApiInnerError: 'seen' };
  refused({ ...full, loginPth: 'seen' }, /observed\.evidence\.loginPth names no setting of observed/);
  refused({ ...full, webApiAntiForgery: 'seen' }, /evidence\.webApiAntiForgery names no setting/);
  refused({ ...full, evidence: 'seen' }, /evidence\.evidence names no setting/);
  // A setting a site switches off keeps the entry a merged default mapping brings.
  const unset = observedConfig({
    ...block,
    webApiAntiForgery: null,
    evidence: { ...full, webApiAntiForgery: 'seen' },
  });
  assert.deepEqual(Object.keys(unset.evidence).sort(), ['loginPath', 'webApiInnerError']);
});

test('default values and values without an effect are reported, observations are not', () => {
  const defaults = [
    ['loginPath', '/signin'],
    ['webApiInnerError', 'dataverse-errors'],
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
  const [noEffect] = observedRedundancies(
    observedConfig({ portalFetchTextInequality: 'include-explicit-null', evidence: 'seen' }),
  );
  assert.match(noEffect.message, /^observed\.portalFetchTextInequality .* changes nothing/);
  assert.deepEqual(
    settingsOf(
      observedConfig({
        // The documented path differs by case from the default, so it is an observation.
        loginPath: '/SignIn',
        webApiAntiForgery: 'cookie-mismatch-403',
        nativeFormTransport: 'json',
        webApiApply: 'rows-only',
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

test('the sign-in path carries the evidence of loginPath, and findings are added once', () => {
  const portal = { settings: {}, diagnostics: [] };
  const applied = applyObserved(portal, observedConfig({ ...MAP, portalFetchTextInequality: null }));
  assert.deepEqual(signInPath(applied), { path: '/SignIn', source: 'observed', evidence: 'seen on the test site' });
  const [login, ...others] = applied.diagnostics;
  assert.equal(login.evidence, 'seen on the test site');
  assert.match(login.message, /\(evidence: seen on the test site\)/);
  assert.deepEqual(others, []);
  const redundant = applyObserved(portal, observedConfig({ webApiInnerError: 'dataverse-errors', evidence: 'seen' }));
  assert.deepEqual(
    redundant.diagnostics.map((entry) => entry.code),
    [REDUNDANT],
  );
  assert.deepEqual(portal.diagnostics, []);
});

test('the Runtime state view, list and doctor show each setting with its own evidence', () => {
  const observed = observedConfig({
    loginPath: '/SignIn',
    headers: { page: { 'x-frame-options': 'SAMEORIGIN' } },
    evidence: { loginPath: 'sign-in capture', headers: 'page capture' },
  });
  const text = observedText(observed);
  assert.match(text, /loginPath \/SignIn \(evidence: sign-in capture\)/);
  assert.match(text, /headers \(page x-frame-options=SAMEORIGIN\) \(evidence: page capture\)/);
  assert.doesNotMatch(text, /\[object Object\]/);
  const single = observedConfig({ loginPath: '/SignIn', webApiInnerError: 'all-errors', evidence: 'one capture' });
  const line = 'loginPath /SignIn, webApiInnerError all-errors (evidence: one capture)';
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

test('preflight loads a mapping, names a missing setting and reports a default once', async (t) => {
  withoutToolkitEnvironment(t);
  const mapped = catalogue(t, MAP);
  const loaded = await preflight(mapped.config, mapped.work, '--json');
  assert.equal(loaded.code, 0, loaded.err);
  assert.deepEqual(
    JSON.parse(loaded.out).diagnostics.filter((entry) => entry.code === REDUNDANT),
    [],
  );

  const redundant = catalogue(t, { webApiInnerError: 'dataverse-errors', evidence: 'seen' });
  const report = JSON.parse((await preflight(redundant.config, redundant.work, '--json')).out);
  const findings = report.diagnostics.filter((entry) => entry.code === REDUNDANT);
  assert.deepEqual(
    findings.map(({ severity, setting }) => [severity, setting]),
    [['info', 'webApiInnerError']],
  );
  const printed = await preflight(redundant.config, redundant.work);
  assert.equal(printed.code, 0, printed.err);
  assert.equal(printed.out.split('observed.webApiInnerError "dataverse-errors" is the default').length, 2);

  const missing = catalogue(t, { ...MAP, evidence: { loginPath: 'seen' } });
  const refused = await preflight(missing.config, missing.work);
  assert.equal(refused.code, 2);
  assert.match(refused.err + refused.out, /observed\.evidence must name the observation behind webApiInnerError/);
});

test('a mapping of a site merges with a mapping in defaults.mirage.observed', async (t) => {
  withoutToolkitEnvironment(t);
  const { config } = catalogue(
    t,
    { loginPath: '/SignIn', evidence: { loginPath: 'site capture' } },
    { webApiInnerError: 'all-errors', evidence: { webApiInnerError: 'shared capture' } },
  );
  const { mirageConfig } = await loadConfig({ config, site: 'contoso', env: 'dev' }, {});
  assert.deepEqual(observedConfig(mirageConfig.observed).evidence, {
    loginPath: 'site capture',
    webApiInnerError: 'shared capture',
  });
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
        loginPath: '/SignIn',
        webApiInnerError: 'dataverse-errors',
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
