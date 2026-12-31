// @test-kind tooling: shared local Git repositories and loopback fixtures for toolkit tests.
// Builds a small paportal extract inside a temporary git repository.
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner

// Git exports GIT_DIR, GIT_INDEX_FILE and similar variables to hooks, and the pre-push hook runs these suites. Git
// commands that tests or the toolkit run in fixture repositories would otherwise read and write the toolkit repository.
for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key];

export const HOME_ID = '00000000-0000-0000-0000-000000000001';
export const SCRIPTS_ID = '00000000-0000-0000-0000-000000000002';
export const ABOUT_ID = '00000000-0000-0000-0000-000000000003';

export const FILES = {
  'website.yml': 'adx_name: Test\nadx_websiteid: 11111111-1111-1111-1111-111111111111\n',
  'web-pages/home/Home.webpage.yml': `adx_webpageid: ${HOME_ID}\nadx_partialurl: /\nadx_name: Home\n`,
  'web-pages/home/content-pages/Home.en-US.webpage.yml': `adx_webpageid: 00000000-0000-0000-0000-0000000000a1\nadx_rootwebpageid: ${HOME_ID}\nadx_partialurl: /\n`,
  'web-pages/home/content-pages/Home.en-US.webpage.custom_css.css':
    '.hero {\n  color: red;\n}\n.card {\n  margin: 0;\n}\n.footer {\n  padding: 1px;\n}\n',
  'web-pages/home/content-pages/Home.en-US.webpage.custom_javascript.js': '',
  'web-pages/scripts/Scripts.webpage.yml': `adx_webpageid: ${SCRIPTS_ID}\nadx_partialurl: scripts\nadx_parentpageid: ${HOME_ID}\n`,
  'web-pages/about/About.webpage.yml': `adx_webpageid: ${ABOUT_ID}\nadx_partialurl: about-us\nadx_parentpageid: ${HOME_ID}\n`,
  'web-pages/about/content-pages/About.en-US.webpage.custom_javascript.js':
    'console.log("about one");\nconsole.log("about two");\nconsole.log("about three");\n',
  'web-files/app.js': 'console.log("app");\n',
  'web-files/app.js.webfile.yml': `adx_name: app.js\nadx_partialurl: app.js\nadx_parentpageid: ${SCRIPTS_ID}\nfilename: app.js\nmimetype: text/javascript\n`,
  // served under another name than the file on disk, directly under home
  'web-files/Site-Logo': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'web-files/Site-Logo.webfile.yml': `adx_name: Site Logo\nadx_partialurl: Logo.svg\nadx_parentpageid: ${HOME_ID}\nfilename: logo-final.svg\nmimetype: image/svg+xml\n`,
  'web-files/orphan.png': 'x',
  'web-files/orphan.png.webfile.yml':
    'adx_name: orphan.png\nadx_partialurl: orphan.png\nadx_parentpageid: 99999999-9999-9999-9999-999999999999\n',
  'basic-forms/contact/Contact.basicform.yml': 'adx_name: Contact\n',
  'basic-forms/contact/Contact.basicform.custom_javascript.js':
    '$(document).ready(function () {\n  var price = "$1";\n  $("#name").attr("required", true);\n  $("#email").attr("required", true);\n  validate();\n});\n',
  'web-templates/header/Header.webtemplate.yml': 'adx_name: Header\n',
  'web-templates/header/Header.webtemplate.source.html':
    '<header class="site-header">\n  <a class="brand" href="/">{{ website.name }}</a>\n  {% if user %}\n  <span class="who">Signed in as {{ user.fullname }}</span>\n  {% endif %}\n  <nav class="main-nav">\n    <a href="/about-us">About us</a>\n  </nav>\n</header>\n',
  'content-snippets/footer-text/Footer-Text.en-US.contentsnippet.yml': 'adx_name: Footer/Text\n',
  'content-snippets/footer-text/Footer-Text.en-US.contentsnippet.value.html': 'All rights reserved by the agency.',
  'content-snippets/promo/Promo.en-US.contentsnippet.yml': 'adx_name: Promo\n',
  'content-snippets/promo/Promo.en-US.contentsnippet.value.html': 'Fresh promo text',
};

/** What the "online" portal returns for the home page of the fixture above. */
export const ONLINE_HOME = [
  '<!DOCTYPE html>',
  '<html><head>',
  '<link href="/scripts/app.js" rel="preload">',
  '<style type="text/css">.hero {',
  '  color: red;',
  '}',
  '.card {',
  '  margin: 0;',
  '}',
  '.footer {',
  '  padding: 1px;',
  '}</style>',
  '</head><body>',
  '<header class="site-header">',
  '  <a class="brand" href="/">Test Portal</a>',
  '  ',
  '  <span class="who">Signed in as Ada Lovelace</span>',
  '  ',
  '  <nav class="main-nav">',
  '    <a href="/about-us">About us</a>',
  '  </nav>',
  '</header>',
  '<script type="application/json">{"keep":"me"}</script>',
  '<form><script type="text/javascript">$(document).ready(function () {',
  '  var price = "$1";',
  '  $("#name").attr("required", true);',
  '  $("#email").attr("required", true);',
  '  validate();',
  '});</script></form>',
  '<footer>All rights reserved by the agency.</footer>',
  '</body></html>',
  '',
].join('\r\n');

export function git(cwd, ...args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  // No detached auto-maintenance: it writes .git/objects/maintenance.lock while tests copy the repository.
  execFileSync(
    'git',
    [
      '-c',
      'core.autocrlf=false',
      '-c',
      'core.hooksPath=',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'maintenance.auto=false',
      '-c',
      'gc.auto=0',
      // A deep TEMP (self-hosted runners) plus the fixture's paths can exceed 260 characters on Windows.
      '-c',
      'core.longpaths=true',
      ...args,
    ],
    { cwd, env, stdio: 'ignore', windowsHide: true, timeout: CLI_HANG_GUARD_MS },
  );
}

/**
 * A new temporary directory by its real path. os.tmpdir() can be an 8.3 short name on Windows
 * (C:\Users\RUNNER~1\...) or reached through a link, while the toolkit resolves real paths before
 * comparing them; whether short names exist depends on the runner, so always resolve.
 */
export function tempDirSync(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * Makes `dir` a Git repository without starting Git: the entries Git asks of a `.git` folder before it takes it for one
 * (a HEAD that names a branch, objects and refs). A `.git` folder without them is no repository, and Git looks above it.
 */
export function emptyRepository(dir) {
  const folder = path.join(dir, '.git');
  for (const name of ['objects', 'refs']) fs.mkdirSync(path.join(folder, name), { recursive: true });
  fs.writeFileSync(path.join(folder, 'HEAD'), 'ref: refs/heads/main\n');
}

export async function tempDir(prefix) {
  return fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix)));
}

/**
 * An empty folder of the test's own to be the project folder of a Mirage whose sources lie elsewhere:
 * `createSimulator({ projectRoot })`. A Mirage that is given none takes the folder the process runs from, which for a
 * test is a checkout: it would read the developer's .env and catalogue as its project's, and keep its files in the
 * .paqvilo folder that the developer's own runtimes use. Removed with the test, after what the test started has closed.
 */
export function privateProjectRoot(t) {
  const directory = tempDirSync('paqvilo-project-root-');
  ownedFixture(t).remove(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return directory;
}

/**
 * Removes the developer's or runner's PAQVILO_* variables for one test. In-process APIs such as
 * createMirageContext read the process environment as the CLI does, so a shell's PAQVILO_REPO or
 * PAQVILO_PORTALS would otherwise change what a test resolves.
 */
export function withoutToolkitEnvironment(t) {
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('PAQVILO_')) continue;
    delete process.env[key];
    t.after(() => {
      process.env[key] = value;
    });
  }
}

/**
 * Serves `handle` on loopback until the test ends and returns its origin. A failed assertion in the handler ends its
 * request at once instead of after the client's deadline; the failure is reported with the test, which fails on the
 * request or, if the client tolerates that, when the server closes.
 */
export async function loopbackServer(t, handle) {
  const failures = [];
  const server = http.createServer((req, res) =>
    handle(req, res).catch((error) => {
      failures.push(error);
      t.diagnostic(`fixture server: ${error.stack}`);
      res.destroy();
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  ownedFixture(t).add(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (failures.length) throw failures[0];
  });
  return `http://127.0.0.1:${server.address().port}`;
}

// <owner's process ID>-<what the files hold>, and a suffix while it is built.
const TEMPLATE = 'paqvilo-test-run-template-';
// The runner of the test files, for one of them; a process that runs by itself owns its repository.
const TEMPLATE_OWNER = process.env.NODE_TEST_CONTEXT ? process.ppid : process.pid;
const TEMPLATE_WATCHER = fileURLToPath(new URL('./helpers/run-template-watcher.mjs', import.meta.url));
const TEMPLATE_NAME = /^paqvilo-test-run-template-(\d+)-[0-9a-f]{12}(?:-\w{6})?$/;
const remove = (directory) => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Starts the process that removes `shared` when the owner of the run has ended. No file of a run knows that it is the
 * last one, and an interrupted run runs no exit handler: the watcher is a process of its own, outside the run, that
 * asks for the owner. It holds nothing of the run: no stream, no variable that makes Node write a report when it ends.
 */
function removeWithOwner(shared, temporary) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^NODE_/i.test(key)));
  const watcher = spawn(process.execPath, [TEMPLATE_WATCHER, String(TEMPLATE_OWNER), shared], {
    cwd: temporary,
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  // Without a watcher the repository stays until a later run removes it.
  watcher.on('error', () => {});
  watcher.unref();
}

let template;
/**
 * The committed fixture repository, built once per test run: creating it takes three Git processes. The test files of
 * a run are processes of one runner. The first of them that finishes the repository puts it in place under the
 * runner's process ID, and the others copy from there. It is removed when the runner has ended (removeWithOwner); what
 * a run that was ended together with its watcher left is removed by a later run.
 */
function templateRepository() {
  if (template) return template;
  const temporary = fs.realpathSync.native(os.tmpdir());
  const content = createHash('sha256').update(JSON.stringify(FILES)).digest('hex').slice(0, 12);
  const name = `${TEMPLATE}${TEMPLATE_OWNER}-${content}`;
  const shared = path.join(temporary, name);
  // It is renamed into place whole, so the one that is there is complete.
  if (fs.existsSync(shared)) return (template = path.join(shared, 'repository'));
  for (const entry of fs.readdirSync(temporary)) {
    const runner = Number(TEMPLATE_NAME.exec(entry)?.[1]);
    if (!runner || runner === TEMPLATE_OWNER || running(runner)) continue;
    try {
      remove(path.join(temporary, entry));
    } catch {
      /* another run removes it, or the next one does */
    }
  }
  const container = fs.mkdtempSync(path.join(temporary, `${name}-`));
  const dir = path.join(container, 'repository');
  for (const [rel, text] of Object.entries(FILES)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-q', '-m', 'baseline');
  try {
    fs.renameSync(container, shared);
  } catch {
    // Another file of the run was first, or the folder is held just now: this process keeps the one it built.
    process.once('exit', () => remove(container));
    return (template = fs.existsSync(shared) ? path.join(shared, 'repository') : dir);
  }
  removeWithOwner(shared, temporary);
  return (template = path.join(shared, 'repository'));
}

export function createFixture() {
  // The repository gets a parent folder of its own: Solution root discovery scans the repository's siblings,
  // which would otherwise be every other folder in the temp folder. Each fixture is an independent copy of the
  // committed template, including its .git directory.
  const container = tempDirSync('paqvilo-test-');
  const dir = path.join(container, path.basename(container));
  fs.cpSync(templateRepository(), dir, { recursive: true });
  return {
    dir,
    file: (rel) => path.join(dir, rel),
    write: (rel, content) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    },
    read: (rel) => fs.readFileSync(path.join(dir, rel), 'utf8'),
    /** makes the current state of the files the baseline */
    commit: () => {
      git(dir, 'add', '-A');
      git(dir, '-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '-q', '-m', 'more');
    },
    /** runs one Git command in the fixture repository (a branch, a tag, a checkout) */
    git: (...args) => git(dir, ...args),
    cleanup: () => fs.rmSync(container, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

export const SITE = {
  webFiles: { enabled: true, exclude: [] },
  inline: {
    enabled: true,
    kinds: ['page-js', 'page-css', 'basic-form-js', 'advanced-form-step-js', 'list-js'],
    minSimilarity: 0.5,
    injectMissingPageBlocks: true,
  },
  markup: { enabled: true, kinds: ['web-template', 'content-snippet', 'page-copy', 'page-summary'], baseline: 'HEAD' },
  scope: 'all',
  routes: [],
};
