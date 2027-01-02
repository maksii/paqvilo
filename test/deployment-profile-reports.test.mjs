// @test-kind contract: the static inventories and analyze name the deployment profile they read with, and --fail-on of inspect and preflight decides by findings
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const CATALOGUE = `sites:
  orders:
    source: portal
    environments: { dev: https://orders-dev.example.com, staging: https://orders-staging.example.com }
    mirage:
      observed:
        loginPath: /SignIn
        profiles:
          staging: { loginPath: /staging-signin }
      deploymentProfiles:
        default: dev
        profiles:
          dev: { pages: profiles/dev.yml }
          staging: { extends: dev, pages: profiles/staging.yml }
`;
const TEMPLATE = (table) => `{% fetchxml rows %}<fetch><entity name="${table}" /></fetch>{% endfetchxml %}`;
const FILES = {
  'paqvilo.config.yml': CATALOGUE,
  'portal/website.yml': `adx_name: Orders\nadx_websiteid: ${id(100)}\n`,
  'portal/sitesetting.yml': [
    ['Webapi/x_order/enabled', 'true'],
    ['Webapi/x_order/fields', 'x_orderid,x_name,x_total'],
  ]
    .map(
      ([name, value], index) => `- adx_name: ${name}\n  adx_sitesettingid: ${id(index + 1)}\n  adx_value: "${value}"\n`,
    )
    .join(''),
  'portal/web-pages/home/Home.webpage.yml': `adx_name: Home\nadx_webpageid: ${id(20)}\nadx_partialurl: /\nadx_isroot: true\n`,
  'portal/web-templates/orders/Orders.webtemplate.yml': `adx_name: Orders\nadx_webtemplateid: ${id(10)}\n`,
  'portal/web-templates/orders/Orders.webtemplate.source.html': `${TEMPLATE('x_order')}\n<script>fetch('/_api/x_orders?$select=x_name,x_total');</script>\n`,
  'portal/deployment-profiles/own.deployment.yml': `adx_webtemplate:\n- adx_webtemplateid: ${id(10)}\n  adx_source: ${JSON.stringify(TEMPLATE('x_own') + TEMPLATE('x_two'))}\n`,
  'profiles/dev.yml': 'adx_sitesetting: []\n',
  'profiles/staging.yml': `adx_sitesetting:\n- adx_sitesettingid: ${id(2)}\n  adx_value: x_orderid,x_name\nadx_webtemplate:\n- adx_webtemplateid: ${id(10)}\n  adx_source: ${JSON.stringify(`${TEMPLATE('x_stage')}<script>fetch('/_api/x_stages?$select=x_name');</script>`)}\n`,
};

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'paq-profile-reports-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
for (const [name, text] of Object.entries(FILES)) {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
}
const SITE = ['--config', path.join(root, 'paqvilo.config.yml'), '--site', 'orders'];
const PORTAL = ['--portal', path.join(root, 'portal')];
function run(...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { status, stdout, stderr };
}
function json(...args) {
  const { stdout, stderr } = run(...args, '--json');
  assert.match(stdout, /^\s*\{/, stderr);
  return JSON.parse(stdout);
}

const INVENTORIES = [
  ['liquid-inventory', SITE],
  ['webapi-inventory', SITE],
  ['query-inventory', SITE],
  ['query-inventory', PORTAL],
];
for (const [tool, source] of INVENTORIES)
  test(`${tool} ${source[0]} says which deployment profile it read`, () => {
    const isSite = source === SITE;
    const siteDefault = isSite ? 'dev' : null;
    const plain = run('mirage', tool, ...source);
    assert.equal(plain.status, 0, plain.stderr);
    // A site is read as a start reads it; a folder alone has no profile.
    assert.match(
      plain.stdout,
      isSite ? /Deployment profile: dev, the site's default\n/ : /Deployment profile: none, the export as it is/,
    );
    assert.deepEqual(json('mirage', tool, ...source).deploymentProfile, { read: siteDefault, siteDefault });

    const bare = run('mirage', tool, ...source, '--bare');
    assert.match(bare.stdout, /Deployment profile: none, the export as it is/);
    assert.equal(bare.stdout.includes("the site's default is dev"), isSite);
    assert.deepEqual(json('mirage', tool, ...source, '--bare').deploymentProfile, {
      read: null,
      siteDefault,
      bare: true,
    });

    const name = source === SITE ? 'staging' : 'own';
    const chosen = run('mirage', tool, ...source, '--deployment-profile', name);
    assert.equal(chosen.status, 0, chosen.stderr);
    assert.match(chosen.stdout, new RegExp(`Deployment profile: ${name}\\n`));
    const report = json('mirage', tool, ...source, '--deployment-profile', name);
    assert.deepEqual(report.deploymentProfile, { read: name, siteDefault });
  });

test('an inventory with a profile counts the records of that profile', () => {
  const tables = (...args) => JSON.stringify(json('mirage', ...args));
  const blocks = (...args) => json('mirage', 'query-inventory', ...PORTAL, ...args).literalFetchXmlBlocks;
  assert.equal(blocks(), 1);
  assert.equal(blocks('--deployment-profile', 'own'), 2);
  assert.doesNotMatch(tables('webapi-inventory', ...SITE), /x_stages/);
  const staging = json('mirage', 'webapi-inventory', ...SITE, '--deployment-profile', 'staging');
  // The profile replaces the text of the file beside the record, so the request in that file is not sent.
  assert.deepEqual(Object.keys(staging.webApi.entitySets), ['x_stages']);
});

test('an unknown deployment profile fails and names the known ones', () => {
  const site = run('mirage', 'webapi-inventory', ...SITE, '--deployment-profile', 'stagin');
  assert.notEqual(site.status, 0);
  assert.match(site.stderr, /Unknown deployment profile "stagin"[\s\S]*staging/);
  const bare = run('mirage', 'query-inventory', ...PORTAL, '--deployment-profile', 'nope');
  assert.notEqual(bare.status, 0);
  assert.match(bare.stderr, /nope/);
});

test('analyze judges the field list of the chosen deployment profile', () => {
  const report = (...args) => {
    const [site] = json('analyze', ...SITE, '--fail-on', 'none', ...args).reports;
    const { coverage, findings } = site.analysis ?? site;
    return {
      profile: coverage.webApiFields.deploymentProfile,
      messages: findings.filter(({ ruleId }) => ruleId === 'PP-API-006').map(({ message }) => message),
    };
  };
  assert.deepEqual(report('--deployment-profile', 'dev'), { profile: 'dev', messages: [] });
  const staging = report('--deployment-profile', 'staging');
  assert.equal(staging.profile, 'staging');
  assert.equal(staging.messages.length, 1);
  assert.match(staging.messages[0], /x_total.*value of deployment profile staging/);
});

test('--fail-on fails inspect and preflight at a finding of its severity, --strict of preflight does not', () => {
  const file = path.join(root, 'redundant.config.yml');
  // The default behaviour, stated: one information finding, which counts as a hint.
  fs.writeFileSync(
    file,
    CATALOGUE.replace('loginPath: /SignIn', 'siteVisibility: public\n        customErrors: enabled'),
  );
  const source = ['--config', file, '--site', 'orders'];
  for (const command of ['inspect', 'preflight']) {
    const status = (...args) => run('mirage', command, ...source, ...args).status;
    assert.equal(status(), 0, command);
    assert.equal(status('--fail-on', 'none'), 0, command);
    assert.equal(status('--fail-on', 'error'), 0, command);
    assert.equal(status('--fail-on', 'hint'), 1, command);
    const { failOn } = json('mirage', command, ...source, '--fail-on', 'hint');
    assert.equal(failOn.severity, 'hint', command);
    assert.ok(failOn.findings > 0, command);
    assert.notEqual(status('--fail-on', 'often'), 0, command);
  }
  assert.equal(run('mirage', 'preflight', ...source, '--strict').status, 0);
  assert.match(run('mirage', 'dev', ...source, '--fail-on', 'hint').stderr, /--fail-on is not supported by mirage dev/);
});
