// @test-kind contract: source inspection takes the export's Pages records and a configured profile's Pages patches only when the profile maps a Pages file; invented fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDirSync } from './fixture.mjs';

const BIN = fileURLToPath(new URL('../bin/paqvilo.mjs', import.meta.url));
const PAGE_ID = '22222222-2222-4222-8222-222222222222';

function project(t, { profile, environment = 'https://contoso-dev.example.invalid' }) {
  const root = tempDirSync('paqvilo-resources-profile-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = {
    'paqvilo.config.yml': `sourceRoot: .
sites:
  contoso:
    source: portal
    mirage:
      deploymentProfiles:
        default: dev
        profiles:
          dev: ${profile}
    environments:
      dev: ${environment}
`,
    'dev.settings.json': '{ "EnvironmentVariables": [] }',
    'dev.pages.yml': `adx_webpage:\n  - adx_webpageid: ${PAGE_ID}\n    adx_copy: "{{ snippets['Patched'] }}"\n`,
    'portal/website.yml': 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
    'portal/web-pages/Home.webpage.yml': `adx_webpageid: ${PAGE_ID}\nadx_name: Home\nadx_partialurl: /\n`,
    'portal/content-snippets/Patched.contentsnippet.yml':
      'adx_contentsnippetid: 33333333-3333-4333-8333-333333333333\nadx_name: Patched\n',
    'portal/content-snippets/Patched.contentsnippet.value.html': 'Patched text\n',
  };
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
  return root;
}

const resources = (root) =>
  new Promise((resolve) => {
    const args = [BIN, 'lense', 'resources', '--config', 'paqvilo.config.yml', '--site', 'contoso', '--env', 'dev'];
    execFile(process.execPath, [...args, '--page', '/', '--json'], { cwd: root }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? 0, stdout, stderr }),
    );
  });
const snippets = (stdout) =>
  JSON.parse(stdout)
    .resources.filter((row) => row.kind === 'content-snippet')
    .map((row) => row.name);

test('a profile without a Pages file is inspected from the export alone', async (t) => {
  const run = await resources(project(t, { profile: '{ environmentVariables: dev.settings.json }' }));
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).pageInspection.page.id, PAGE_ID);
  assert.deepEqual(snippets(run.stdout), [], 'the Pages patch is not applied');
});

test('a profile with a Pages file is inspected with its patches', async (t) => {
  const profile = '{ environmentVariables: dev.settings.json, pages: dev.pages.yml }';
  const run = await resources(project(t, { profile }));
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(snippets(run.stdout), ['Patched']);
});

test('an explicit profile that only the configuration declares is inspected with its patches', async (t) => {
  const root = project(t, {
    profile: '{ pages: dev.pages.yml }',
    environment: '{ url: https://contoso-dev.example.invalid, deploymentProfile: dev }',
  });
  const run = await resources(root);
  assert.equal(run.code, 0, `${run.stdout}${run.stderr}`);
  assert.deepEqual(snippets(run.stdout), ['Patched']);
});

test("an environment's explicit profile that the export lacks still fails and names it", async (t) => {
  const root = project(t, {
    profile: '{ environmentVariables: dev.settings.json }',
    environment: '{ url: https://contoso-dev.example.invalid, deploymentProfile: missing }',
  });
  const run = await resources(root);
  assert.equal(run.code, 1);
  assert.match(`${run.stdout}${run.stderr}`, /Deployment profile 'missing' is absent in the export/);
});
