// @test-kind contract: what Paqvilo's own content reload keeps between passes, so an edit does not repeat work for unchanged files and definitions
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModelDrivenMetadataIndex } from '../../lense/model-driven-metadata.mjs';
import { createCommittedMetadata } from '../lib/dataverse-solution-metadata.mjs';
import { sourceFingerprint } from '../lib/evidence.mjs';
import { buildPortalSourceIndex, buildPortalSourceIndexInSteps } from '../lib/portal-source-index.mjs';
import { SourceBytes, sourceDirectoryDigest } from '../lib/solution-cache.mjs';
import { SourceChanges } from '../lib/source-changes.mjs';
import { SourceIndexCache } from '../lib/source-index-cache.mjs';
import { settleFileTimes } from './support/file-times.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** A SourceBytes that records the files a digest had to open. */
function countedBytes(root) {
  const bytes = new SourceBytes(),
    begin = bytes.begin.bind(bytes),
    opened = [];
  bytes.begin = () => {
    const pass = begin();
    return {
      ...pass,
      recall(file, stamp) {
        const body = pass.recall(file, stamp);
        if (!body) opened.push(path.relative(root, file).replaceAll('\\', '/'));
        return body;
      },
    };
  };
  return { bytes, opened };
}

test('a repeated folder digest opens only the changed files and equals a digest of all files', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'paq-digest-bytes-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  for (let index = 0; index < 20; index++) write(`snippets/s${index}.html`, `text ${index}`);
  write('empty.txt', '');
  write('web-files/large.js', 'x'.repeat(100 * 1024));
  settleFileTimes(t);
  const { bytes, opened } = countedBytes(root);
  await sourceDirectoryDigest(root, { bytes });
  const digest = async () => {
    opened.length = 0;
    const value = await sourceDirectoryDigest(root, { inSteps: true, bytes });
    assert.equal(value, await sourceFingerprint(root));
    return [...opened];
  };
  write('snippets/s3.html', 'edited text');
  // A file over the size limit is read again each time.
  assert.deepEqual(await digest(), ['snippets/s3.html', 'web-files/large.js']);
  fs.rmSync(path.join(root, 'snippets/s4.html'));
  write('snippets/new.html', 'new');
  assert.deepEqual(await digest(), ['snippets/new.html', 'web-files/large.js']);
});

test('the effective metadata is read again only after a commit that can change it', () => {
  const base = {};
  let open = false,
    reads = 0;
  const store = { state: {}, revision: 1, inTransaction: () => open };
  const metadata = createCommittedMetadata({ store, read: () => ({ read: ++reads }) });
  const first = metadata.current(base);
  assert.equal(metadata.current(base), first);
  // A commit of its own that touches nothing the metadata uses.
  const carry = metadata.carrier();
  store.revision++;
  carry();
  assert.equal(metadata.current(base), first);
  // A commit by somebody else.
  store.revision++;
  assert.notEqual(metadata.current(base), first);
  // Its own commit after an unseen one does not make the old value valid again.
  store.revision++;
  const late = metadata.carrier();
  store.revision++;
  late();
  metadata.current(base);
  assert.equal(reads, 3);
  metadata.current({});
  assert.equal(reads, 4, 'other Solution metadata');
  store.state = {};
  metadata.current(base);
  assert.equal(reads, 5, 'a replaced state');
  open = true;
  metadata.current(base);
  metadata.current(base);
  assert.equal(reads, 7, 'an open transaction is never answered from the kept value');
});

const formId = '11111111-2222-4333-8444-555555555555';
const solutionMetadata = () => ({
  lcid: 1033,
  entities: { x_task: { label: 'Task', fields: { x_name: { name: 'x_name', type: 'string' } } } },
  forms: [
    {
      id: formId,
      entity: 'x_task',
      name: 'Main',
      xml: '<form><tabs><tab name="general"><columns><column><sections><section name="s"><rows><row><cell><control id="x_name" datafieldname="x_name"/></cell></row></rows></section></sections></column></columns></tab></tabs></form>',
    },
  ],
  views: [{ id: '22222222-2222-4333-8444-555555555555', entity: 'x_task', name: 'All', fields: [] }],
});

test('metadata indexes of one object share the definitions and nothing an index compiled', () => {
  const metadata = solutionMetadata();
  const first = createModelDrivenMetadataIndex({ metadata }, { sourceRevision: 'one', reuseDefinitions: true });
  const declared = first.counts();
  assert.ok(first.formControls(`form:${formId}`).length > 0);
  assert.ok(first.counts().components > declared.components);
  const second = createModelDrivenMetadataIndex({ metadata }, { sourceRevision: 'two', reuseDefinitions: true });
  assert.deepEqual(second.counts(), declared);
  assert.equal(second.sourceRevision, 'two');
  assert.equal(second.component('table:x_task'), first.component('table:x_task'));
  assert.deepEqual(second.formControls(`form:${formId}`), first.formControls(`form:${formId}`));
  // Without the option every index reads the object as it is now.
  metadata.views.push({ id: '33333333-2222-4333-8444-555555555555', entity: 'x_task', name: 'New', fields: [] });
  assert.equal(createModelDrivenMetadataIndex({ metadata }).counts().components, declared.components + 1);
});

test('a source index built with a cache equals one built without, also for the build after it', () => {
  const metadata = solutionMetadata();
  const portal = (title) => ({
    sourceDir: null,
    website: {},
    pages: [],
    templates: {},
    snippets: {},
    records: [
      { kind: 'webpage', id: '44444444-2222-4333-8444-555555555555', name: 'Home', title, copy: 'x'.repeat(3000) },
      { kind: 'contentsnippet', id: '55555555-2222-4333-8444-555555555555', name: 'Greeting', value: 'Hello' },
    ],
  });
  const plain = (index) => [index.sourceRevision, [...index.sources.values()], [...index.records.keys()]];
  const cache = new SourceIndexCache();
  for (const title of ['Welcome', 'Welcome', 'Changed'])
    assert.deepEqual(
      plain(buildPortalSourceIndex({ portal: portal(title), metadata, cache })),
      plain(buildPortalSourceIndex({ portal: portal(title), metadata })),
    );
  const pass = cache.begin();
  for (const text of ['', 'short', 'long '.repeat(1000)]) {
    assert.equal(pass.hash(text), sha256(text));
    assert.equal(pass.hash(text), sha256(text));
  }
});

test('overlapping passes over kept files neither see nor lose what the other one works on', () => {
  const bytes = new SourceBytes();
  const fill = (pass, text) => pass.keep('a.html', 'stamp', Buffer.from(text));
  const start = bytes.begin();
  fill(start, 'kept');
  start.finish();
  const [first, second] = [bytes.begin(), bytes.begin()];
  assert.equal(String(first.recall('a.html', 'stamp')), 'kept');
  assert.equal(String(second.recall('a.html', 'stamp')), 'kept');
  assert.equal(second.recall('a.html', 'other stamp'), undefined);
  first.finish();
  assert.equal(String(bytes.begin().recall('a.html', 'stamp')), 'kept');

  const file = import.meta.filename,
    cache = new SourceIndexCache();
  const [early, late] = [cache.begin(), cache.begin()];
  early.remember(file, 'ref', 'early');
  assert.equal(late.recall(file, 'ref'), undefined);
  late.remember(file, 'ref', 'late');
  late.finish();
  assert.equal(early.recall(file, 'ref'), 'early');
});

test('a pass relies on kept files only while every change since the last complete pass is known', () => {
  const root = path.resolve('/contoso/portal'),
    file = path.join(root, 'a.html'),
    built = path.join(root, 'bin', 'b.html');
  const changes = new SourceChanges(root),
    reader = changes.reader();
  const listing = [file];
  const relies = (pass) => [pass.unchanged(file, 'stamp'), pass.sameListing(listing), pass.stillAbsent(file)];
  const pass = (succeeded = true) => {
    const started = reader.begin(),
      result = relies(started);
    started.end(succeeded);
    return result;
  };
  const nothing = [false, false, false],
    everything = [true, true, true];
  pass();
  assert.deepEqual(pass(), nothing, 'no watcher');
  changes.listen((name) => name.includes(`${path.sep}bin${path.sep}`));
  assert.deepEqual(pass(), nothing, 'the first pass after the watcher is ready');
  assert.deepEqual(pass(), everything);

  changes.note('change', file.toUpperCase().replace(root.toUpperCase(), root));
  assert.deepEqual(pass(), [false, true, true], 'the changed file, in another case');
  assert.deepEqual(pass(), everything);
  for (const [event, name] of [
    ['add', file],
    ['unlink', file],
    ['unlinkDir', root],
    ['change', path.resolve('/contoso/other/a.html')],
  ]) {
    changes.note(event, name);
    assert.deepEqual(pass(), nothing, `${event} ${name}`);
    assert.deepEqual(pass(), everything);
  }
  for (let index = 0; index < 200; index++) changes.note('change', path.join(root, `${index}.html`));
  assert.deepEqual(pass(), nothing, 'more changes than a watcher reports reliably');

  assert.deepEqual(pass(false), everything);
  assert.deepEqual(pass(), nothing, 'after a failed pass');
  reader.begin();
  assert.deepEqual(pass(), nothing, 'after a pass that never ended');
  assert.deepEqual(pass(), everything);

  const [first, second] = [reader.begin(), reader.begin()];
  assert.deepEqual(relies(second), nothing, 'beside another pass');
  second.end(true);
  first.end(true);
  assert.deepEqual(pass(), nothing, 'the first of two passes ended last');
  const during = reader.begin();
  changes.unknown();
  during.end(true);
  assert.deepEqual(pass(), nothing, 'an unknown change during the pass');

  const last = reader.begin();
  assert.equal(last.unchanged(built, 'stamp'), false, 'a file the watcher does not report');
  assert.equal(last.sameListing([file, built]), false);
  assert.equal(last.unchanged(path.resolve('/contoso/other.html'), 'stamp'), false, 'a file outside the folder');
});

test('an index build gives other work a turn after each record, however many there are', async (t) => {
  // Each look at the clock is a full slice later.
  let now = 0;
  t.mock.method(performance, 'now', () => (now += 1000));
  const turns = async (count) => {
    const portal = {
      sourceDir: null,
      website: {},
      pages: [],
      templates: {},
      snippets: {},
      records: Array.from({ length: count }, (_, index) => ({ kind: 'webpage', id: `page-${index}`, title: 'x' })),
    };
    let seen = 0,
      running = true;
    const turn = () => {
      seen++;
      if (running) setImmediate(turn);
    };
    setImmediate(turn);
    await buildPortalSourceIndexInSteps({ portal, metadata: solutionMetadata() });
    running = false;
    return seen;
  };
  assert.ok((await turns(20)) >= 20);
  assert.ok((await turns(200)) >= 200);
});
