// @test-kind tooling: release checks validate repository scripts and shipped documentation against temporary package trees.
import { makeTemporaryDirectorySync } from '../mirage/testing/owned-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectSyntheticEvidence, syntheticEvidencePath } from '../scripts/collect-evidence.mjs';
import {
  validateReleaseFiles,
  REQUIRED_RELEASE_FILES,
  checkPackageMetadata,
  checkDocumentation,
} from '../scripts/release-check.mjs';
import { npmCliPath } from '../scripts/npm-cli.mjs';
import { packedPackage } from '../scripts/npm-pack.mjs';
import { packageDependencyEvidence } from '../scripts/package-dependency-evidence.mjs';

test('the linked example lock tracks both runtime and development dependencies of the root package', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = new URL('../examples/company-operations/package-lock.json', import.meta.url);
  const linked = JSON.parse(fs.readFileSync(lock, 'utf8')).packages['../..'];
  assert.deepEqual(linked.dependencies, pkg.dependencies);
  assert.deepEqual(linked.devDependencies, pkg.devDependencies);
});

test('release requires the lightweight Lense command-help dependency', () => {
  const required = REQUIRED_RELEASE_FILES.map((path) => ({ path }));
  assert.ok(REQUIRED_RELEASE_FILES.includes('lense/cli-help.mjs'));
  assert.throws(
    () => validateReleaseFiles(required.filter((file) => file.path !== 'lense/cli-help.mjs')),
    /Required release file is missing: lense\/cli-help\.mjs/,
  );
});

test('distribution evidence preserves transitive version, integrity and layout differences', () => {
  const source = {
    packages: {
      '': { version: '1.0.0' },
      'node_modules/a': { version: '1.0.0', integrity: 'sha512-original' },
      'node_modules/b': { version: '2.0.0', integrity: 'sha512-same-version-original' },
      'node_modules/optional': { version: '1.0.0', optional: true },
    },
  };
  const consumer = {
    packages: {
      'node_modules/paqvilo': { version: '1.0.0', integrity: 'sha512-archive' },
      'node_modules/a': { version: '1.0.1', integrity: 'sha512-new-version' },
      'node_modules/b': { version: '2.0.0', integrity: 'sha512-same-version-new' },
      'node_modules/paqvilo/node_modules/c': { version: '3.0.0', integrity: 'sha512-nested' },
    },
  };
  const report = packageDependencyEvidence(source, consumer, 'paqvilo');
  assert.deepEqual(
    report.differences.map((entry) => entry.path),
    ['node_modules/a', 'node_modules/b', 'node_modules/optional', 'node_modules/paqvilo/node_modules/c'],
  );
  assert.equal(report.differences[0].consumer.integrity, 'sha512-new-version');
  assert.equal(report.differences[1].source.version, report.differences[1].consumer.version);
  assert.equal(report.differences[2].consumer, null);
  assert.equal(report.differences[3].source, null);
  assert.equal(report.toolkit.integrity, 'sha512-archive');
  assert.deepEqual(
    report.sourcePackages.map((entry) => entry.path),
    Object.keys(source.packages).slice(1),
  );
  assert.equal(report.consumerPackages.length, 4);
});

test('each required release path is listed once', () => {
  assert.equal(new Set(REQUIRED_RELEASE_FILES).size, REQUIRED_RELEASE_FILES.length);
});

test('release counts distinct archive entries whose GUID paths npm masks identically', () => {
  const required = REQUIRED_RELEASE_FILES.map((path) => ({ path }));
  const masked = { path: 'examples/project/solution/PluginAssemblies/PaqviloDemoPlugins-***/PaqviloDemoPlugins.dll' };
  assert.equal(validateReleaseFiles([...required, masked, masked]), required.length + 2);
});

/** A temporary checkout with the root guides and ignore entries the documentation check requires. */
function documentationRoot(t, prefix) {
  const root = makeTemporaryDirectorySync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, text) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  for (const name of ['README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'SECURITY.md', 'mirage/README.md'])
    write(name, '# Guide\n');
  write('.gitignore', '.env\npaqvilo.config.local.yml\n');
  return { root, write };
}

test('release checks nested user guides and example documentation links', (t) => {
  const { root, write } = documentationRoot(t, 'paqvilo-doc-links-');
  write('mirage/docs/baseline/rerun.md', '[Input](./scenario%20inputs.md#fields)');
  assert.throws(() => checkDocumentation(root), /Broken documentation link.*rerun\.md/);
  write('mirage/docs/baseline/scenario inputs.md', '# Fields\n');
  write('examples/project/deployment/README.md', '[Site](../../../missing.md)');
  assert.throws(() => checkDocumentation(root), /Broken documentation link.*README\.md/);
  write('missing.md', '# Site\n');
  write('mirage/docs/node_modules/private/README.md', '[Ignore](absent.md)');
  assert.doesNotThrow(() => checkDocumentation(root));
});

test('documentation fragments follow the target guide and exclude headings inside code fences', (t) => {
  const { root, write } = documentationRoot(t, 'paqvilo-doc-fragments-');
  write('docs/other guide.md', '## Use `a.b` (now!)\r\n## Use a.b now\r\n~~~md\r\n## Old title\r\n~~~\r\n');
  const source = 'docs/index.md';
  const check = (link) => {
    write(source, '# Home\n\n````sh\n# Hidden\n````\n\n' + link);
    checkDocumentation(root);
  };
  check('[This page](#home) [Other](other%20guide.md#use-ab-now) [Again](other%20guide.md#use-ab-now%2D1)');
  check('[Off-site](https://docs.example/test.md#missing) [Code](../.gitignore#L1)');
  assert.throws(() => check('[Wrong file](other%20guide.md#home)'), /docs\/index\.md.*other%20guide\.md#home/);
  assert.throws(() => check('[Missing](#old-heading)'), /docs\/index\.md.*#old-heading/);
  assert.throws(() => check('[Fence](#hidden)'), /docs\/index\.md.*#hidden/);
  assert.throws(() => check('[Fence](other%20guide.md#old-title)'), /docs\/index\.md.*#old-title/);
  assert.throws(() => check('[Third](other%20guide.md#use-ab-now-2)'), /docs\/index\.md.*#use-ab-now-2/);
  write('docs/next.md', '# One\n# One-1\n# [One](#one) ###\n');
  check('[Second](next.md#one-2)');
});

test('documentation links inside fences stay examples and checks resume after the fence', (t) => {
  const { root, write } = documentationRoot(t, 'paqvilo-doc-fences-');
  const example = '~~~~md\n[Not a link](#missing)\n~~~\n[Still code](missing.md)\n~~~~\n';
  write('README.md', '```md\n[Example](#example)\n```\n' + example);
  checkDocumentation(root);
  write('README.md', example + '[Broken](#missing)');
  assert.throws(() => checkDocumentation(root), /Broken documentation fragment in README\.md: #missing/);
});

test('example guide sections resolve even when checking Pages without a package list', (t) => {
  const { root, write } = documentationRoot(t, 'paqvilo-doc-example-');
  write('examples/implicit-grant/README.md', '## Run on localhost');
  write('README.md', '[Run](examples/implicit-grant/README.md#run-on-localhost)');
  assert.doesNotThrow(() => checkDocumentation(root));
  write('examples/implicit-grant/README.md', '## Renamed');
  assert.throws(() => checkDocumentation(root), /Broken documentation fragment.*run-on-localhost/);
});

test('Pages checks repository guide files and both HTML quote styles offline', (t) => {
  const { root, write } = documentationRoot(t, 'paqvilo-repo-guides-');
  const guide = 'https://github.com/maksii/paqvilo/blob/main/docs/guide.md';
  write('site/guide.html', `<a href="${guide}">Guide</a>`);
  assert.throws(() => checkDocumentation(root), /Broken documentation link in site\/guide\.html: .*guide\.md/);
  write('docs/guide.md', '# Guide');
  write('site/guide.html', `<a href="${guide}?plain=1#L1">Source line</a>`);
  checkDocumentation(root);
  write('site/guide.html', `<a href = '${guide}#guide'>Guide</a><a href='https://example.org/missing.md'>Other</a>`);
  checkDocumentation(root);
  write('site/guide.html', `<a href='${guide}#missing'>Guide</a>`);
  assert.throws(() => checkDocumentation(root), /site\/guide\.html.*guide\.md#missing/);
});

test('Pages links to sections of the repository guides resolve against the checkout', (t) => {
  const { root, write } = documentationRoot(t, 'paqvilo-site-fragments-');
  const link = 'https://github.com/maksii/paqvilo/blob/main/README.md#guide';
  write('site/guide.html', `<a href="${link}">Guide</a>`);
  checkDocumentation(root);
  write('README.md', '# Renamed guide');
  assert.throws(() => checkDocumentation(root), /site\/guide\.html.*README\.md#guide/);
});

test('release rejects shipped guides that link to repository-only files', (t) => {
  const { root, write } = documentationRoot(t, 'paqvilo-doc-shipped-');
  const shipped = [
    'README.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'mirage/README.md',
    'docs/guide.md',
    'docs/other.md',
    'examples/project/README.md',
  ];
  write('.github/workflows/ci.yml', 'name: CI\n');
  write('docs/other.md', '# Other\n');
  write('examples/project/README.md', '# Project\n');
  write('docs/guide.md', '[CI](../.github/workflows/ci.yml)');
  assert.throws(
    () => checkDocumentation(root, shipped),
    /Documentation link in docs\/guide\.md links to a file that is not shipped: \.\.\/\.github\/workflows\/ci\.yml/,
  );
  write('docs/guide.md', '[CI](https://github.com/maksii/paqvilo/blob/main/.github/workflows/ci.yml)');
  assert.doesNotThrow(() => checkDocumentation(root, shipped));
  write('docs/guide.md', '[Other](other.md)\n[Project](../examples/project/)');
  assert.doesNotThrow(() => checkDocumentation(root, shipped));
});

test('release rejects evidence ledgers and test receipts among shipped guides', (t) => {
  const { root, write } = documentationRoot(t, 'paqvilo-doc-ledgers-');
  write('docs/guide.md', '# Guide\n\nA calendar view from 2026-01-01 and a receipt ID returned by the collector.\n');
  assert.doesNotThrow(() => checkDocumentation(root));
  for (const [name, text] of [
    ['docs/lense-ux-inventory.md', '# Function grades\n'],
    ['docs/lense-ux-review.md', '# Interaction review\n'],
    ['docs/mirage-admin-ux-review.md', '# Scores\n'],
    ['docs/consumer-feedback.md', '# Consumer\n'],
    ['mirage/docs/startup-receipt.md', '# Startup\n'],
    [
      'docs/timeouts.md',
      '| File | Git blob |\n| --- | --- |\n| `a.mjs` | `a23dc1fcbe74aec9c4d52e4f710b29d8d7629ba6` |\n',
    ],
    ['docs/startup.md', 'Local Windows / Node 24 x64 results on 2026-10-28:\n'],
    ['mirage/docs/browser.md', 'Local verification on 2026-10-28: Windows, Edge.\n'],
  ]) {
    write(name, text);
    assert.throws(() => checkDocumentation(root), new RegExp('Evidence ledger or receipt.*' + path.basename(name)));
    fs.rmSync(path.join(root, name));
  }
  assert.doesNotThrow(() => checkDocumentation(root));
});

test('release allowlist includes Mirage runtime and excludes tests, state, profiles and live evidence', () => {
  const required = REQUIRED_RELEASE_FILES.map((path) => ({ path }));
  assert.equal(validateReleaseFiles(required), required.length);
  for (const name of ['examples/project/portal/site.local.yml', 'examples/project/solution/Other/api.local.json'])
    assert.throws(() => validateReleaseFiles([...required, { path: name }]), /Personal settings file in the release/);
  assert.equal(
    validateReleaseFiles([
      ...required,
      { path: 'examples/company-operations/portal-harness/native-capture.mjs' },
      { path: 'examples/company-operations/plugins/mirage-runtime.mjs' },
    ]),
    required.length + 2,
  );
  assert.equal(
    validateReleaseFiles([
      ...required,
      { path: 'examples/company-operations/plugins/test/collector-worker-lifecycle.test.mjs' },
    ]),
    required.length + 1,
  );
  assert.throws(
    () =>
      validateReleaseFiles([
        ...required,
        { path: 'examples/company-operations/plugins/test/collector-worker-live.test.mjs' },
      ]),
    /Unexpected release file/,
  );
  assert.equal(
    validateReleaseFiles([
      ...required,
      { path: 'examples/project/solution/PluginAssemblies/PaqviloDemoPlugins-***/PaqviloDemoPlugins.dll' },
    ]),
    required.length + 1,
  );
  assert.throws(
    () =>
      validateReleaseFiles([
        ...required,
        { path: 'examples/project/solution/PluginAssemblies/PaqviloDemoPlugins-***/Unreviewed.dll' },
      ]),
    /Unexpected release file/,
  );
  for (const file of [
    'mirage/admin/unreviewed.png',
    'mirage/admin/Unreviewed.mjs',
    'mirage/admin/nested/unreviewed.mjs',
    'lense/setup/unreviewed.js',
    'lense/setup/unreviewed.svg',
    '.env',
    '.paqvilo/agents/session.json',
    'profiles/Default/Cookies',
    'live.png',
    'docs/assets/live.png',
    'docs/assets/private.svg',
    'lense/../../secret.mjs',
    'mirage/test/server.test.mjs',
    'mirage/test-browser/admin.test.mjs',
    'examples/company-operations/test/temporary-cleanup-live.test.mjs',
    'mirage/node_modules/liquidjs/index.js',
    'mirage/.paqvilo/state.json',
    'mirage/packs/customer/pack.mjs',
    'mirage/lib/arbitrary-plugin.cs',
    'mirage/lib/plugin-clr-host.exe',
    'mirage/lib/Microsoft.Xrm.Sdk.dll',
  ]) {
    assert.throws(() => validateReleaseFiles([...required, { path: file }]), /Unexpected release file/);
  }
  assert.throws(() => validateReleaseFiles(required.slice(1)), /Required release file/);
  for (const requiredPath of [
    'lense/setup/favicon.svg',
    'mirage/admin/shell-menu.js',
    'mirage/lib/model-driven/icons.mjs',
    'mirage/lib/model-driven/control-descriptors.mjs',
    'mirage/lib/model-driven/providers.mjs',
    'mirage/lib/standalone-runtime.mjs',
    'mirage/docs/standalone-organization.md',
    'lense/model-driven-actions.mjs',
    'lense/model-driven-action-runner.mjs',
    'lense/model-driven-actions-ui.mjs',
    'lense/model-driven-identity.mjs',
    'lense/model-driven-commands.mjs',
    'docs/model-driven-actions.md',
    'lense/model-driven-panel.mjs',
    'lense/model-driven-native-comparison.mjs',
    'lense/model-driven-targets.mjs',
    'lense/owned-page-binding.mjs',
    'examples/company-operations/test/temporary-cleanup.test.mjs',
  ])
    assert.throws(
      () => validateReleaseFiles(required.filter((file) => file.path !== requiredPath)),
      /Required release file/,
    );
  for (const file of [
    'mirage/lib/model-driven/unreviewed.mjs',
    'mirage/lib/model-driven/reference.json',
    'mirage/lib/model-driven/screenshot.png',
  ])
    assert.throws(() => validateReleaseFiles([...required, { path: file }]), /Unexpected release file/);
  assert.throws(
    () => validateReleaseFiles([...required, { path: 'lense/LICENSE-unreviewed.txt' }]),
    /Unexpected release file/,
  );
  for (const file of [
    'examples/company-operations/.paqvilo/dataverse/connection.json',
    'examples/company-operations/.paqvilo/dataverse/remote-plan.json',
    'lense/dataverse/private-credential.json',
    'examples/company-operations/plugins/bin/QueryObservation.dll',
    'examples/company-operations/plugins/obj/assets.json',
    'examples/company-operations/forms/native-live-export.xml',
    'examples/company-operations/portal-security/actual-tester-overlay.json',
    'examples/company-operations/portal-harness/native-capture.json',
    'examples/company-operations/portal-harness/native-connection.mjs',
    'examples/company-operations/plugins/mirage-native-captures.json',
  ]) {
    assert.throws(() => validateReleaseFiles([...required, { path: file }]), /Unexpected release file/);
  }
});

test('release includes only the named Code Apps example assets', () => {
  const paths = [
    'examples/project/code-app/app.js',
    'examples/project/code-app/index.html',
    'examples/project/code-app/mirage.mjs',
    'examples/project/code-app/power.config.json',
    'examples/project/code-app/server.mjs',
    'examples/project/code-app/solution/Other/Solution.xml',
    'examples/project/code-app/solution/Entities/x_item/Entity.xml',
  ];
  const required = REQUIRED_RELEASE_FILES.map((path) => ({ path }));
  assert.equal(validateReleaseFiles(required), required.length);
  for (const path of paths) {
    assert.ok(REQUIRED_RELEASE_FILES.includes(path), `${path} must be packaged`);
    assert.throws(() => validateReleaseFiles(required.filter((file) => file.path !== path)), /Required release file/);
  }
  for (const path of [
    'examples/project/code-app/unreviewed.js',
    'examples/project/code-app/.env',
    'examples/project/code-app/credentials.json',
    'examples/project/code-app/.paqvilo/evidence.json',
    'examples/project/code-app/solution/Entities/private/Entity.xml',
    'examples/project/code-app/screenshot.png',
  ]) {
    assert.throws(() => validateReleaseFiles([...required, { path }]), /Unexpected release file/);
  }
});

test('release requires the public Code Apps integration and workbench assets', () => {
  const required = REQUIRED_RELEASE_FILES.map((path) => ({ path }));
  for (const path of [
    'mirage/lib/code-apps-client.js',
    'mirage/lib/code-apps-client.d.ts',
    'mirage/lib/code-apps-sdk.js',
    'mirage/lib/code-apps-sdk.d.ts',
    'mirage/lib/code-apps-vite.mjs',
    'mirage/lib/code-apps-vite.d.ts',
    'mirage/lib/code-apps-workbench.mjs',
    'mirage/lib/code-apps-workbench.js',
    'mirage/lib/code-apps-workbench.css',
    'lense/code-app-dev-servers.mjs',
    'lense/code-app-dev-wrapper.mjs',
    'lense/child-groups-watchdog.mjs',
  ]) {
    assert.ok(REQUIRED_RELEASE_FILES.includes(path));
    assert.throws(() => validateReleaseFiles(required.filter((file) => file.path !== path)), /Required release file/);
  }
  assert.throws(
    () => validateReleaseFiles([...required, { path: 'mirage/lib/unreviewed.d.ts' }]),
    /Unexpected release file/,
  );
});

// @test-kind tooling: a package without the declarations of an entry point gives its imports the type any
test('release requires the type declarations of every public entry point', () => {
  const { exports: entries } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const declarations = Object.entries(entries)
    .filter(([subpath]) => subpath !== './package.json' && !subpath.includes('*'))
    .map(([subpath, entry]) => {
      assert.equal(Object.keys(entry)[0], 'types', `${subpath} must name its declarations first`);
      return entry.types.slice('./'.length);
    });
  assert.ok(declarations.length > 8);
  const required = REQUIRED_RELEASE_FILES.map((path) => ({ path }));
  for (const path of declarations) {
    assert.ok(fs.existsSync(new URL(`../${path}`, import.meta.url)), path);
    assert.ok(REQUIRED_RELEASE_FILES.includes(path), `${path} must be packaged`);
    assert.throws(() => validateReleaseFiles(required.filter((file) => file.path !== path)), /Required release file/);
  }
  for (const path of ['mirage/unreviewed.d.mts', 'lense/unreviewed.d.mts'])
    assert.throws(() => validateReleaseFiles([...required, { path }]), /Unexpected release file/);
});

// @test-kind tooling: the allowlist is only as good as what npm really packs, and a declaration that imports a missing one is any
test('the packed files hold every declaration of the entry points and what it imports', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const packed = spawnSync(process.execPath, [npmCliPath(), 'pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(packed.status, 0, packed.stderr);
  const files = new Set(packedPackage(packed.stdout).files.map((file) => file.path));
  const { exports: entries } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const declarations = new Set(
    Object.values(entries).flatMap(({ types }) => (types && !types.includes('*') ? [types.slice('./'.length)] : [])),
  );
  assert.ok(declarations.size > 5);
  for (const file of declarations) {
    assert.ok(files.has(file), `${file} is not in the package`);
    // A set visits what is added while it is walked: the imports of imports too.
    for (const [, specifier] of fs.readFileSync(path.join(root, file), 'utf8').matchAll(/from '(\.[^']+)'/g))
      declarations.add(path.posix.join(path.posix.dirname(file), specifier).replace(/(?<!\.d)\.(m?)[jt]s$/, '.d.$1ts'));
  }
});

test('the package names its GitHub repository, which npm provenance requires', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.doesNotThrow(() => checkPackageMetadata(pkg));
  for (const repository of [undefined, {}, { url: '' }, { url: 'https://example.com/repo' }])
    assert.throws(() => checkPackageMetadata({ repository }), /repository\.url/);
});

test('release requires the metadata reader and the separately loaded metadata and CLR worker assets', () => {
  const files = REQUIRED_RELEASE_FILES.map((path) => ({ path }));
  for (const file of [
    'mirage/lib/file-stamps.mjs',
    'mirage/lib/file-stamps-worker.mjs',
    'mirage/lib/plugin-clr-pool-worker.mjs',
    'mirage/lib/plugin-clr-worker.mjs',
    'mirage/lib/plugin-clr-worker-monitor.mjs',
  ]) {
    assert.ok(REQUIRED_RELEASE_FILES.includes(file));
    assert.throws(
      () => validateReleaseFiles(files.filter((entry) => entry.path !== file)),
      /Required release file is missing/,
    );
  }
});

test('CI collects only synthetic outputs and ignores profile/token/live files and links', (t) => {
  const state = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'pp-ci-evidence-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const write = (name, text) => {
    const file = path.join(state, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  // Round evidence is collected under the run's own name, as browser tests write it; the bare name is not collected.
  const evidence = syntheticEvidencePath(state, 'extended-round', 'multipart.json');
  const collected = path.relative(state, evidence).replaceAll('\\', '/');
  fs.writeFileSync(evidence, '{"synthetic":true}');
  write('extended-round/multipart.json', 'NOT-COLLECTED');
  write('extended-round/private.session.json', 'PRIVATE');
  write('agents/session.json', 'PRIVATE');
  // An allowlisted name behind the linked folder below: only the link check keeps it out.
  write('agents/acceptance.run-1.json', 'PRIVATE');
  write('profiles/Default/Cookies', 'PRIVATE');
  write('audit/live.png', 'PRIVATE');
  write('extended-round/applications-layout-fixture.png', 'PROJECT-OWNED');
  write('workspace-poc/after.json', 'PROJECT-OWNED');
  fs.symlinkSync(
    path.join(state, 'agents'),
    path.join(state, 'multi-portal-round'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const result = collectSyntheticEvidence(state);
  assert.deepEqual(result.files, [collected]);
  assert.deepEqual(fs.readdirSync(result.output).sort(), ['extended-round', 'manifest.json']);
  assert.equal(fs.readFileSync(path.join(result.output, result.files[0]), 'utf8'), '{"synthetic":true}');
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.output, 'manifest.json'), 'utf8')).synthetic, true);
});

// Manifests declare the project's own AGPL licence, which LICENSE covers; they are not third-party data.
const projectManifests = new Set(['package.json', 'package-lock.json', 'paqvilo-lock.json', 'mirage/package.json']);

// Directory names that .npmignore excludes at any depth: local state and build output are never shipped.
const unshippedDirectories = new Set(['node_modules', '.paqvilo', '.git', 'obj', 'out', 'coverage']);

// JSON files the package ships, found by walking the package.json "files" entries under the .npmignore directory rules.
function shippedJsonFiles(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const found = [];
  const visit = (relative) => {
    const absolute = path.join(root, relative);
    if (fs.statSync(absolute).isDirectory()) {
      for (const entry of fs.readdirSync(absolute))
        if (!unshippedDirectories.has(entry)) visit(path.posix.join(relative, entry));
    } else if (relative.endsWith('.json') && !projectManifests.has(relative)) found.push(relative);
  };
  for (const entry of pkg.files) if (!entry.includes('*')) visit(entry.replace(/\/$/, ''));
  return found;
}

test('every shipped JSON data file that declares a licence is named in NOTICE with its licence text', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const notice = fs.readFileSync(path.join(root, 'NOTICE'), 'utf8');
  const declared = shippedJsonFiles(root).flatMap((relative) => {
    const data = JSON.parse(fs.readFileSync(path.join(root, relative), 'utf8'));
    const licence = data.licence ?? data.license;
    return licence === undefined ? [] : [{ relative, licence }];
  });
  assert.ok(
    declared.some((entry) => entry.relative === 'mirage/lib/dataverse-standard-tables.json'),
    'the walk reaches the shipped Dataverse reference data',
  );
  for (const { relative, licence } of declared) {
    const text = `licenses/${licence.toLowerCase()}.txt`;
    assert.ok(notice.includes(relative), `NOTICE names ${relative}`);
    assert.ok(notice.includes(text), `NOTICE points to ${text} for ${relative}`);
    assert.ok(fs.existsSync(path.join(root, text)), `${text} exists`);
  }
});
