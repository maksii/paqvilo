// @test-kind contract: how often the model-driven metadata index checks a Solution source file is Paqvilo's own design: once for one projection, again for the next, and once for the render intervals of one component
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModelDrivenMetadataIndex } from '../../lense/model-driven-metadata.mjs';
import { modelDrivenKey } from '../lib/model-driven/provenance-registry.mjs';
import { platformComponentIntervals } from '../lib/component-provenance.mjs';
import { makeTemporaryDirectorySync } from '../testing/owned-fixture.mjs';

/** A metadata index of invented web resources: `first.js` and `second.js` name one file, `other.js` another. */
function resources(t) {
  const dir = makeTemporaryDirectorySync(path.join(os.tmpdir(), 'paqvilo-source-reads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shared = path.join(dir, 'shared.js'),
    other = path.join(dir, 'other.js');
  fs.writeFileSync(shared, 'window.shared = 1;\n');
  fs.writeFileSync(other, 'window.other = 1;\n');
  const index = createModelDrivenMetadataIndex({
    resources: [
      { name: 'tst_/first.js', sourceFile: shared },
      { name: 'tst_/second.js', sourceFile: shared },
      { name: 'tst_/other.js', sourceFile: other },
    ],
  });
  const keys = ['tst_/first.js', 'tst_/second.js', 'tst_/other.js'].map((name) => modelDrivenKey('resource', name));
  // Every check of a source file opens it: the opens of each file while `run` runs.
  const opens = (run) => {
    const count = { shared: 0, other: 0 };
    const open = fs.openSync;
    const counting = t.mock.method(fs, 'openSync', function (file, ...rest) {
      const name = path.basename(String(file), '.js');
      if (name in count) count[name]++;
      return open.call(this, file, ...rest);
    });
    try {
      return { result: run(), count };
    } finally {
      counting.mock.restore();
    }
  };
  return { index, keys, shared, other, opens };
}

test('each query checks its files again, and one projection checks each file once', (t) => {
  const { index, keys, opens } = resources(t);
  const apart = opens(() => keys.map((key) => index.sourceRefsFor([key])));
  assert.deepEqual(apart.count, { shared: 2, other: 1 }, 'three queries: a check for each');
  assert.deepEqual(
    apart.result.map((refs) => refs.map((ref) => ref.componentKey)),
    keys.map((key) => [key]),
  );

  const together = opens(() => index.withSourceReads(() => keys.map((key) => index.sourceRefsFor([key]))));
  assert.deepEqual(together.count, { shared: 1, other: 1 }, 'one projection: one check of each file');
  assert.deepEqual(together.result, apart.result, 'the same source references');

  // A projection inside another one is part of it, and its end does not end the outer one.
  const nested = opens(() =>
    index.withSourceReads(() => [
      index.withSourceReads(() => index.sourceRefsFor([keys[0]])),
      index.sourceRefsFor([keys[1]]),
      index.sourceRefsForForm('form:none'),
    ]),
  );
  assert.deepEqual(nested.count, { shared: 1, other: 0 });
  assert.deepEqual(nested.result, [apart.result[0], apart.result[1], []]);

  assert.deepEqual(
    opens(() => index.sourceRefsFor([keys[0]])).count,
    { shared: 1, other: 0 },
    'the next query checks again',
  );
});

test('a projection ends when its function returns or throws, and the next one sees a changed file', (t) => {
  const { index, keys, shared, opens } = resources(t);
  const revision = () => index.sourceRefsFor([keys[0]])[0].contentRevision;
  const before = revision();
  const during = index.withSourceReads(() => {
    const first = revision();
    fs.writeFileSync(shared, 'window.shared = 2; // changed while the projection ran\n');
    return [first, revision()];
  });
  assert.deepEqual(during, [before, before], 'one projection names one version of a file');
  const after = revision();
  assert.notEqual(after, before, 'the query after it reads the file as it is now');

  assert.throws(() =>
    index.withSourceReads(() => {
      revision();
      throw new Error('stopped');
    }),
  );
  assert.deepEqual(opens(() => [revision(), revision()]).count, { shared: 2, other: 0 }, 'no admission is left open');
  // A function that awaits has left the projection at its first await.
  const pending = index.withSourceReads(async () => {
    await null;
    return opens(() => [revision(), revision()]).count;
  });
  return pending.then((count) => assert.deepEqual(count, { shared: 2, other: 0 }));
});

test('the render intervals of one component check each source file once, and the next component checks again', (t) => {
  const { index: metadataIndex, keys, opens } = resources(t);
  // A source index as the resolver of lib/component-provenance.mjs reads it: every reference of the metadata index is known.
  const index = { metadataIndex, sources: { has: () => true } };
  const html = '<p>first</p><p>second</p><p>other</p>';
  const explicit = keys.map((key, position) => {
    const start = html.indexOf('<p>', position ? html.indexOf(['second', 'other'][position - 1]) : 0);
    return { start, end: start + 3, tag: 'p', mapping: 'platform', component: { kind: 'resource', key } };
  });
  const expected = keys.map((key) => metadataIndex.sourceRefsFor([key]).map((ref) => ref.id));
  const intervals = opens(() => platformComponentIntervals({ html, explicit, index }));
  assert.deepEqual(intervals.count, { shared: 1, other: 1 });
  assert.deepEqual(
    intervals.result.filter((span) => span.component?.kind === 'resource').map((span) => span.sourceRefIds),
    expected,
  );
  const again = opens(() => platformComponentIntervals({ html, explicit, index }));
  assert.deepEqual(again.count, { shared: 1, other: 1 }, 'another component is another projection');
  assert.deepEqual(again.result, intervals.result);
  // An index without a metadata index (a test double, a portal without Solutions) is read as it is.
  assert.deepEqual(
    platformComponentIntervals({ html, explicit, index: { componentSourceIds: (key) => [`source of ${key}`] } })
      .filter((span) => span.component?.kind === 'resource')
      .map((span) => span.sourceRefIds),
    keys.map((key) => [`source of ${key}`]),
  );
});
