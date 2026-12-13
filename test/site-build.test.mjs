// @test-kind tooling: the site build script replaces stale output and retains only deliberate public files.
import { makeTemporaryDirectorySync } from '../mirage/testing/owned-fixture.mjs';
import { checkDocumentation } from '../scripts/release-check.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Pages links to the repository resolve in the current guides', () => {
  assert.doesNotThrow(() => checkDocumentation(root));
});

function fixture(t) {
  const directory = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-site-build-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const checkout = path.join(directory, 'checkout');
  fs.mkdirSync(path.join(checkout, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts/build-site.mjs'), path.join(checkout, 'scripts/build-site.mjs'));
  fs.cpSync(path.join(root, 'site'), path.join(checkout, 'site'), { recursive: true });
  fs.cpSync(path.join(root, 'docs/assets'), path.join(checkout, 'docs/assets'), { recursive: true });
  const run = () =>
    spawnSync(process.execPath, [path.join(checkout, 'scripts/build-site.mjs')], {
      cwd: directory,
      encoding: 'utf8',
      windowsHide: true,
      timeout: CLI_HANG_GUARD_MS,
    });
  return { directory, checkout, run };
}

test('site builds replace stale output and retain only deliberate public files', (t) => {
  const { checkout, run } = fixture(t);
  const output = path.join(checkout, 'dist/pages');
  fs.mkdirSync(path.join(output, 'obsolete'), { recursive: true });
  fs.writeFileSync(path.join(output, 'obsolete/private.txt'), 'stale generated output');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(output, 'obsolete')), false);
  assert.deepEqual(fs.readdirSync(output).sort(), [
    '.nojekyll',
    'assets',
    'coverage.html',
    'favicon.svg',
    'guide.html',
    'guide.js',
    'index.html',
    'media',
    'robots.txt',
    'sitemap.xml',
    'style.css',
  ]);
  assert.deepEqual(fs.readdirSync(path.join(output, 'assets')).sort(), ['social-preview.png']);
  for (const [built, original] of [
    ['favicon.svg', 'site/favicon.svg'],
    ['robots.txt', 'site/robots.txt'],
    ['sitemap.xml', 'site/sitemap.xml'],
    ['assets/social-preview.png', 'docs/assets/social-preview.png'],
  ])
    assert.ok(
      fs.readFileSync(path.join(output, built)).equals(fs.readFileSync(path.join(checkout, original))),
      `${built} retains the deliberate public source bytes`,
    );
  const media = fs.readdirSync(path.join(root, 'site/media')).sort();
  assert.deepEqual(fs.readdirSync(path.join(output, 'media')).sort(), media);
  // The site lives in the toolkit repository: WebP stills and short MP4 clips within the media budget.
  assert.ok(
    media.every(
      (name) =>
        ['00-lense-visual.webp', '00-mirage-visual.webp'].includes(name) ||
        /^[0-9]{2}[a-z]-[a-z0-9-]+\.(?:webp|mp4)$/.test(name),
    ),
    'media files are the two homepage illustrations or named <shot>-<name>.webp|mp4',
  );
  const size = (name) => fs.statSync(path.join(root, 'site/media', name)).size;
  assert.ok(media.reduce((total, name) => total + size(name), 0) <= 15 * 1024 * 1024, 'site/media stays within 15 MB');
  for (const clip of media.filter((name) => name.endsWith('.mp4')))
    assert.ok(size(clip) <= 1.2 * 1024 * 1024, `${clip} stays within 1.2 MB`);
});

test('site build rejects a broken in-page link', (t) => {
  const { checkout, run } = fixture(t);
  const guide = path.join(checkout, 'site/guide.html');
  fs.writeFileSync(guide, fs.readFileSync(guide, 'utf8').replace('</main>', '<a href="#no-such-section">x</a></main>'));
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Broken in-page link in guide\.html: #no-such-section/);
});

test('site build rejects a link to a missing section of another page', (t) => {
  const { checkout, run } = fixture(t);
  const home = path.join(checkout, 'site/index.html');
  fs.writeFileSync(
    home,
    fs.readFileSync(home, 'utf8').replace('</main>', '<a href="guide.html#no-such-section">x</a></main>'),
  );
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Broken cross-page link in index\.html: guide\.html#no-such-section/);
});

test('site checks use the published path for relative links, fragments and case-sensitive asset names', (t) => {
  const { checkout, run } = fixture(t);
  const guide = path.join(checkout, 'site/guide.html');
  const original = fs.readFileSync(guide, 'utf8');
  const build = (target) => {
    fs.writeFileSync(guide, original.replace('</main>', `<a href="${target}">link</a></main>`));
    return run();
  };
  for (const target of ['./coverage.html#absent', './#absent', 'Guide.html', '../', 'assets']) {
    const result = build(target);
    assert.notEqual(result.status, 0, target);
    assert.ok(result.stderr.includes(`link in guide.html: ${target}`), result.stderr);
  }
  const valid = build('./index.html?source=guide#st%61rt');
  assert.equal(valid.status, 0, valid.stderr);
});

for (const redirected of ['dist', 'dist/pages']) {
  test(`site build refuses a redirected ${redirected} directory`, (t) => {
    const { directory, checkout, run } = fixture(t);
    const external = path.join(directory, 'unrelated');
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, 'keep.txt'), 'unrelated data');
    const link = path.join(checkout, redirected);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must (?:stay|be a generated directory) inside this checkout/);
    assert.equal(fs.readFileSync(path.join(external, 'keep.txt'), 'utf8'), 'unrelated data');
    assert.equal(fs.existsSync(path.join(external, 'index.html')), false);
  });
}

test('Pages identifies the release consistently in visible text, search metadata and the sitemap', () => {
  const read = (name) => fs.readFileSync(path.join(root, 'site', name), 'utf8');
  const version = read('index.html').match(/PAQVILO (\d+\.\d+\.\d+)/)?.[1];
  assert.ok(version, 'the home page identifies the documented release');
  const sitemap = read('sitemap.xml');
  const titles = new Set();
  for (const name of ['index.html', 'coverage.html', 'guide.html']) {
    const page = read(name);
    const url = new URL(name === 'index.html' ? '/' : name, 'https://paqvilo.dev/').href;
    assert.ok(sitemap.includes('<loc>' + url + '</loc>'), name);
    assert.ok(page.includes('rel="canonical" href="' + url + '"'), name);
    assert.ok(page.includes('property="og:url" content="' + url + '"'), name);
    const title = page.match(/<title>([^<]+)<\/title>/)?.[1];
    assert.ok(title && !titles.has(title), name);
    titles.add(title);
    assert.match(page, /name="description"\s+content="[^"]+"/);
    assert.equal(page.match(/<h1\b/g)?.length, 1, name);
    const ids = [...page.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    assert.equal(new Set(ids).size, ids.length, name);
    const metadata = JSON.parse(page.split('<script type="application/ld+json">')[1].split('</script>')[0]);
    assert.equal(metadata.url, url);
    assert.ok(metadata.description, name);
    assert.equal(metadata.image, 'https://paqvilo.dev/assets/social-preview.png');
    assert.ok(page.includes('property="og:image" content="' + metadata.image + '"'), name);
    assert.equal((metadata.about ?? metadata).softwareVersion, version, name);
    assert.equal(page.match(/<p class="eyebrow">[^<]*PAQVILO (\d+\.\d+\.\d+)/)?.[1], version, name);
    assert.match(page, /<a class="skip" href="#main" tabindex="0">/);
    assert.match(page, /<main id="main" tabindex="-1"/);
  }
});

test('all entry pages link to the CLI and direct demo arrivals can find the install step', () => {
  const read = (name) => fs.readFileSync(path.join(root, 'site', name), 'utf8');
  for (const name of ['index.html', 'coverage.html', 'guide.html']) {
    const nav = read(name).split('<nav aria-label="Main">')[1].split('</nav>')[0];
    assert.ok(nav.includes('href="https://github.com/maksii/paqvilo/blob/main/docs/cli.md"'), name);
    // Derive the accessible name from the visible text. The external-link arrow is decorative.
    const label = nav.match(/<a href="[^"]+\/docs\/cli\.md"\s*>(.*?)<\/a/s)?.[1];
    assert.equal(
      label,
      'CLI<span class="cli-detail">&nbsp;reference</span><span aria-hidden="true">&nbsp;↗</span>',
      name,
    );
  }
  const demo = read('guide.html').split('<article class="task" id="demo">')[1].split('</article>')[0];
  assert.ok(demo.includes('href="#install"'));
  assert.ok(read('index.html').includes('href="https://github.com/maksii/paqvilo/blob/main/docs/getting-started.md"'));
});

test('the guide connects setup, checkout selection and local data changes to their instructions', () => {
  const guide = fs.readFileSync(path.join(root, 'site', 'guide.html'), 'utf8');
  for (const [task, target] of [
    ['project', 'docs/getting-started.md'],
    ['sources', 'docs/configuration.md#choose-an-existing-checkout-for-each-environment'],
    ['sim', 'mirage/docs/sim-administration.md#data-presets'],
  ]) {
    const article = guide.split(`<article class="task" id="${task}">`)[1]?.split('</article>')[0];
    assert.ok(article?.includes(`href="https://github.com/maksii/paqvilo/blob/main/${target}"`), task);
  }
});

test('code and tables reflow without extra keyboard stops, even without JavaScript', () => {
  const guide = fs.readFileSync(path.join(root, 'site', 'guide.html'), 'utf8');
  const blocks = [...guide.matchAll(/<pre\b[^>]*>/g)];
  assert.ok(blocks.length > 0);
  const labels = new Set();
  for (const [tag] of blocks) {
    assert.doesNotMatch(tag, /\btabindex=/);
    assert.match(tag, /role="group"/);
    assert.match(tag, /aria-label="[^"]+"/);
    labels.add(tag.match(/aria-label="([^"]+)"/)[1]);
  }
  assert.equal(labels.size, blocks.length, 'each copy button can name its own command or example');
  const coverage = fs.readFileSync(path.join(root, 'site', 'coverage.html'), 'utf8');
  const tables = [...coverage.matchAll(/<div class="table-wrap"[^>]*>/g)];
  assert.equal(tables.length, 2);
  for (const [tag] of tables) assert.doesNotMatch(tag, /\btabindex=/);
  const css = fs.readFileSync(path.join(root, 'site', 'style.css'), 'utf8');
  assert.match(css, /\.cmd pre\s*\{[^}]*white-space:\s*pre-wrap/);
  assert.match(css, /\.doc \.cmd code\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.matrix tr\s*\{[^}]*display:\s*block/);
  assert.doesNotMatch(css, /\.(?:cmd pre|table-wrap)\s*\{[^}]*overflow(?:-x)?:\s*(?:auto|scroll)/);
});

test('the guide keeps numbered tour explanations accessible without its script', () => {
  const guide = fs.readFileSync(path.join(root, 'site', 'guide.html'), 'utf8');
  const spots = [...guide.matchAll(/<a\s+class="spot[^"]*"[^>]*>/g)];
  assert.ok(spots.length > 0);
  for (const [spot] of spots) {
    assert.match(spot, /href="#[^"]+"/);
    assert.match(spot, /aria-label="[^"]*[a-z]/i);
  }
});
