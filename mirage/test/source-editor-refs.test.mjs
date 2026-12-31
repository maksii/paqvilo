// @test-kind contract: Paqvilo's own source index works out the editor reference of a source (`ref`) while the index is built, from the files as they are then; a source has the reference as a plain property or has no such property, in every copy, with or without a cache, and whatever happens to the files afterwards.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { buildPortalSourceIndex, sourceEditorTarget } from '../lib/portal-source-index.mjs';
import { SourceIndexCache } from '../lib/source-index-cache.mjs';
import { settleFileTimes } from './support/file-times.mjs';

const PAGE = '44444444-2222-4333-8444-555555555555';
const SNIPPET = '55555555-2222-4333-8444-555555555555';
const PAGE_FILE = 'web-pages/home/Home.webpage.yml';
const PAGE_COPY = 'web-pages/home/Home.webpage.copy.html';
const SNIPPET_FILE = 'content-snippets/greeting.contentsnippet.yml';
const SNIPPET_VALUE = 'content-snippets/greeting.contentsnippet.value.html';

/** An invented export of one page and one snippet, the portal an import of it gives, and the files opened since `opens()`. */
function exported(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'paq-editor-refs-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  write(PAGE_FILE, `adx_webpageid: ${PAGE}\nadx_name: Home\nadx_title: Welcome\n`);
  write(PAGE_COPY, '<h1>Welcome</h1>');
  write(SNIPPET_FILE, `adx_contentsnippetid: ${SNIPPET}\nadx_name: Greeting\n`);
  write(SNIPPET_VALUE, '<p>Hello</p>');
  // The importer names where each text came from, so the index itself opens no file for it.
  const origins = (file, fields) =>
    Object.fromEntries(
      Object.entries(fields).map(([field, [value, name]]) => [
        field,
        { value, file: path.join(root, name), sidecar: name !== file },
      ]),
    );
  const portal = (sourceDir = root) => ({
    sourceDir,
    website: {},
    pages: [],
    templates: {},
    snippets: {},
    records: [
      {
        kind: 'webpage',
        id: PAGE,
        name: 'Home',
        title: 'Welcome',
        _file: path.join(root, PAGE_FILE),
        _fieldOrigins: origins(PAGE_FILE, {
          name: ['Home', PAGE_FILE],
          title: ['Welcome', PAGE_FILE],
          copy: ['<h1>Welcome</h1>', PAGE_COPY],
        }),
      },
      {
        kind: 'contentsnippet',
        id: SNIPPET,
        name: 'Greeting',
        _file: path.join(root, SNIPPET_FILE),
        _fieldOrigins: origins(SNIPPET_FILE, {
          name: ['Greeting', SNIPPET_FILE],
          value: ['<p>Hello</p>', SNIPPET_VALUE],
        }),
      },
    ],
  });
  const opened = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    opened.push(path.relative(root, String(file)).replaceAll('\\', '/'));
    return open(file, ...rest);
  });
  const opens = () => opened.splice(0);
  return { root, portal, write, opens };
}
const sourceOf = (index, recordId, field) => index.source({ id: recordId }, field);
const isAccessor = (source) => Boolean(Object.getOwnPropertyDescriptor(source, 'ref')?.get);
const ALL_FILES = [PAGE_FILE, PAGE_COPY, SNIPPET_FILE, SNIPPET_VALUE].sort();
// The reference of a source: its value, or that the source has no such property.
const shown = (source) => (Object.hasOwn(source, 'ref') ? source.ref : 'no property');
const references = (index) =>
  Object.fromEntries(
    [
      [PAGE, 'name'],
      [PAGE, 'title'],
      [PAGE, 'copy'],
      [SNIPPET, 'name'],
      [SNIPPET, 'value'],
    ].map(([recordId, field]) => [
      `${recordId === PAGE ? 'page' : 'snippet'}.${field}`,
      shown(sourceOf(index, recordId, field)),
    ]),
  );
const EVERY_REFERENCE = {
  'page.name': PAGE_FILE,
  'page.title': PAGE_FILE,
  'page.copy': PAGE_COPY,
  'snippet.name': SNIPPET_FILE,
  'snippet.value': SNIPPET_VALUE,
};

test('an index build opens each file once for the references of all its sources, and a read opens none', (t) => {
  const { portal, opens } = exported(t);
  const index = buildPortalSourceIndex({ portal: portal() });
  // The page file holds two sources (name and title): one open.
  assert.deepEqual(opens().sort(), ALL_FILES);
  for (const source of index.sources.values()) assert.equal(isAccessor(source), false, source.key);
  assert.deepEqual(references(index), EVERY_REFERENCE);
  assert.deepEqual(references(index), EVERY_REFERENCE);
  assert.deepEqual(opens(), []);
});

test('a reference is the one the file gives, at the place it always had among the properties', (t) => {
  const { root, portal } = exported(t);
  const index = buildPortalSourceIndex({ portal: portal() });
  const held = [...index.sources.values()].filter((source) => sourceEditorTarget(source));
  assert.equal(held.length, 5);
  for (const source of held) {
    const keys = Object.keys(source);
    assert.deepEqual(keys.slice(-2), ['sourceRevision', 'ref']);
    const target = sourceEditorTarget(source);
    const copyBefore = { ...source };
    assert.equal(copyBefore.ref, path.relative(root, target.file).replaceAll('\\', '/'));
    assert.equal(source.ref, copyBefore.ref);
    assert.deepEqual(Object.getOwnPropertyDescriptor(source, 'ref'), {
      value: copyBefore.ref,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    assert.deepEqual(Object.keys(source), keys);
    assert.deepEqual({ ...source }, copyBefore);
    assert.equal(JSON.stringify(source), JSON.stringify(copyBefore));
  }
});

test('a reference is the state of the file when the index was built: a later edit, removal or restore changes none', (t) => {
  const { root, portal, write } = exported(t);
  // Built on files that hold their sources, then the files change.
  const held = buildPortalSourceIndex({ portal: portal() });
  write(PAGE_COPY, '<h1>Changed</h1>');
  fs.rmSync(path.join(root, SNIPPET_VALUE));
  assert.deepEqual(references(held), EVERY_REFERENCE, 'the first read after the edit');
  assert.deepEqual(references(held), EVERY_REFERENCE);

  // Built on a file that differs and a file that is gone, then both are as the import read them.
  const lacking = buildPortalSourceIndex({ portal: portal() });
  const lacked = { ...EVERY_REFERENCE, 'page.copy': 'no property', 'snippet.value': 'no property' };
  write(PAGE_COPY, '<h1>Welcome</h1>');
  write(SNIPPET_VALUE, '<p>Hello</p>');
  assert.deepEqual(references(lacking), lacked, 'the first read after the restore');
  for (const [recordId, field] of [
    [PAGE, 'copy'],
    [SNIPPET, 'value'],
  ]) {
    const source = sourceOf(lacking, recordId, field);
    assert.equal(source.ref, undefined);
    assert.equal('ref' in source, false);
    assert.equal(Object.keys(source).at(-1), 'sourceRevision');
  }
  assert.deepEqual(references(buildPortalSourceIndex({ portal: portal() })), EVERY_REFERENCE, 'a build afterwards');
});

test('a source without a reference has no such property in any copy, the first one included', (t) => {
  const { portal, write } = exported(t);
  write(PAGE_COPY, '<h1>Other</h1>');
  const index = buildPortalSourceIndex({ portal: portal() });
  const source = sourceOf(index, PAGE, 'copy');
  assert.equal(Object.keys(source).includes('ref'), false);
  assert.equal('ref' in source, false);
  // The ways the callers of the index copy a source: spread, rest, structuredClone and JSON.
  const { text: _text, file: _file, sourceDir: _root, ...first } = source;
  const { text: _again, file: _same, sourceDir: _dir, ...second } = source;
  const copies = [first, second, { ...source }, structuredClone(source), { ...source }, structuredClone(first)];
  for (const [at, copy] of copies.entries()) {
    assert.equal(Object.hasOwn(copy, 'ref'), false, `copy ${at}`);
    assert.equal(isAccessor(copy), false, `copy ${at}`);
  }
  assert.deepEqual(first, second);
  assert.deepEqual(copies[2], copies[4]);
  assert.deepEqual(copies[3], copies[4]);
  assert.equal(JSON.stringify(first), JSON.stringify(second));

  const copied = new Map(index.snapshot().map((ref) => [`${ref.recordId}:${ref.fieldPath}`, ref]));
  for (const [key, ref] of [
    [`${PAGE}:copy`, false],
    [`${PAGE}:title`, PAGE_FILE],
    [`${SNIPPET}:name`, SNIPPET_FILE],
    [`${SNIPPET}:value`, SNIPPET_VALUE],
  ]) {
    const snapshot = copied.get(key);
    assert.equal(Object.hasOwn(snapshot, 'ref'), ref !== false, key);
    assert.equal(snapshot.ref, ref === false ? undefined : ref, key);
    assert.equal(Object.getOwnPropertyDescriptor(snapshot, 'ref')?.get, undefined);
  }
});

test('a reference is a property of the source like any other: it can be assigned before anything read it', (t) => {
  const { portal } = exported(t);
  const index = buildPortalSourceIndex({ portal: portal() });
  const source = sourceOf(index, PAGE, 'copy');
  source.ref = 'web-pages/elsewhere.html';
  assert.equal(source.ref, 'web-pages/elsewhere.html');
  assert.deepEqual(Object.keys(source).slice(-2), ['sourceRevision', 'ref']);
});

test('a source without a file to open has no reference', () => {
  const index = buildPortalSourceIndex({
    portal: {
      sourceDir: null,
      website: {},
      pages: [],
      templates: {},
      snippets: {},
      records: [{ kind: 'contentsnippet', id: SNIPPET, name: 'Greeting', value: 'Hello' }],
    },
  });
  assert.ok(index.sources.size > 0);
  for (const source of index.sources.values()) {
    assert.equal(Object.hasOwn(source, 'ref'), false);
    assert.equal(Object.keys(source).at(-1), 'sourceRevision');
  }
});

test('a cache keeps every reference of a build, and the next build sets them without opening a file', (t) => {
  const { portal, opens } = exported(t);
  settleFileTimes(t);
  const cache = new SourceIndexCache();
  const first = buildPortalSourceIndex({ portal: portal(), cache });
  assert.deepEqual(opens().sort(), ALL_FILES);
  assert.deepEqual(references(first), EVERY_REFERENCE);

  const second = buildPortalSourceIndex({ portal: portal(), cache });
  assert.deepEqual(opens(), []);
  assert.deepEqual(references(second), EVERY_REFERENCE);
  for (const source of second.sources.values()) assert.equal(isAccessor(source), false, source.key);
  assert.deepEqual([...second.sources.values()], [...first.sources.values()]);
});

test('a build from a cache and a build without one give equal sources, also where the cache knows there is no reference', (t) => {
  const { portal, write, opens } = exported(t);
  write(PAGE_COPY, '<h1>Other</h1>');
  settleFileTimes(t);
  const cache = new SourceIndexCache();
  const first = buildPortalSourceIndex({ portal: portal(), cache });
  assert.equal(shown(sourceOf(first, PAGE, 'copy')), 'no property');
  opens();
  const warm = buildPortalSourceIndex({ portal: portal(), cache });
  assert.deepEqual(opens(), [], 'the cache answered every reference, the missing one too');
  const cold = buildPortalSourceIndex({ portal: portal() });
  // Compared before any reference of either index is read, and again afterwards.
  assert.equal(isDeepStrictEqual([...warm.sources.values()], [...cold.sources.values()]), true);
  assert.deepEqual([...warm.sources.values()], [...cold.sources.values()]);
  assert.deepEqual(references(warm), references(cold));
  assert.deepEqual(
    [...warm.sources.values()].map((source) => Object.keys(source)),
    [...cold.sources.values()].map((source) => Object.keys(source)),
  );
  assert.deepEqual(warm.snapshot(), cold.snapshot());
});

test('a build that fails while it works out a reference throws, and the next build answers every reference', (t) => {
  const { root, portal } = exported(t);
  settleFileTimes(t);
  const cache = new SourceIndexCache();
  // The source folder as the project spells it (not its real path), so the one path.relative that names a reference is
  // told apart from the ones that check a file.
  const spelled = root + path.sep;
  const relative = path.relative;
  let failures = 1;
  t.mock.method(path, 'relative', (from, to) => {
    if (from === spelled && failures-- > 0) throw new TypeError('invented failure while a reference is worked out');
    return relative(from, to);
  });
  assert.throws(() => buildPortalSourceIndex({ portal: portal(spelled), cache }), /invented failure/);
  // Nothing of the failed build stays behind: the same portal and the same cache answer as a first build does.
  for (const build of ['the next build', 'the one after it']) {
    const index = buildPortalSourceIndex({ portal: portal(spelled), cache });
    for (const source of index.sources.values()) assert.equal(isAccessor(source), false, source.key);
    assert.deepEqual(references(index), EVERY_REFERENCE, build);
    assert.deepEqual(references(index), EVERY_REFERENCE, build);
  }
  assert.deepEqual(references(buildPortalSourceIndex({ portal: portal(spelled) })), EVERY_REFERENCE);
});
