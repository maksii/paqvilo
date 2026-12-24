// @test-kind contract: Paqvilo-owned offline content diagnostics, not native runtime parity.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tempDirSync } from './fixture.mjs';
import { workerAnswer } from '../mirage/test/support/worker-answer.mjs';
import { analyzeContent, contentRules } from '../lense/analysis/content-rules.mjs';
import { analyzeProject } from '../lense/analysis/index.mjs';

const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner

function scan(text, kind = 'html') {
  const unit = {
    file: `invented.${kind}`,
    text,
    kind,
    line: 1,
    column: 1,
    exactLocation: true,
  };
  const findings = [];
  analyzeContent([unit], (id, source, _record, offset) => findings.push({ id, source, offset }));
  for (const finding of findings) {
    assert.equal(finding.source, unit);
    assert.ok(Number.isInteger(finding.offset) && finding.offset >= 0 && finding.offset < text.length);
    assert.ok(contentRules.some((rule) => rule.id === finding.id));
  }
  return findings;
}

test('HTML parsing identifies static image alternatives without flagging decorative, dynamic or inert images', () => {
  const text =
    '<!-- <img src="hidden"> -->\n<img src="missing">\n<img alt="">\n<img {{ imageAttributes }}>\n<template><img></template>\n<script>const example = "<img>";</script>';
  const findings = scan(text);
  assert.deepEqual(
    findings.map(({ id, offset }) => ({ id, offset })),
    [{ id: 'content.image-alt', offset: text.indexOf('<img src="missing">') }],
  );
});

test('only external executable scripts in an explicit head receive rendering hints', () => {
  const text =
    '<html><head><script src="blocking.js"></script><script defer src="deferred.js"></script><script async src="async.js"></script><script type="module" src="module.js"></script><script type="application/ld+json" src="data.json"></script></head><body><script src="body.js"></script></body></html>';
  assert.deepEqual(
    scan(text).map(({ id }) => id),
    ['content.blocking-head-script'],
  );
  assert.deepEqual(scan('<script src="fragment.js"></script>'), []);
});

test('FetchXML diagnostics distinguish explicit projection, bounds, aggregates and dynamic attributes', () => {
  const text =
    '<fetch count="10"><entity name="sample_item"><all-attributes /></entity></fetch>\n<fetch><entity name="sample_item"><attribute name="sample_title" /></entity></fetch>\n<fetch aggregate="true"><entity name="sample_item"><attribute name="sample_title" aggregate="count" /></entity></fetch>\n<fetch top="2"><entity name="sample_item" /></fetch>\n<fetch {{ queryOptions }}><entity name="sample_item" /></fetch>';
  assert.deepEqual(
    scan(text).map(({ id }) => id),
    ['content.fetchxml-all-attributes', 'content.fetchxml-unbounded'],
  );
});

test('Liquid loop hints preserve offsets and ignore comment, raw and HTML comment examples', () => {
  const text =
    '{% comment %}{% for ignored in ignored %}<fetch><entity /></fetch>{% endfor %}{% endcomment %}\n{% raw %}<fetch><entity /></fetch>{% endraw %}\n<!-- <fetch><entity /></fetch> -->\n{% for row in rows %}<fetch count="2"><entity><attribute name="sample_title" /></entity></fetch>{% endfor %}\n<fetch top="1"><entity /></fetch>';
  const findings = scan(text);
  assert.deepEqual(
    findings.map(({ id, offset }) => ({ id, offset })),
    [
      {
        id: 'content.fetchxml-in-loop',
        offset: text.indexOf('<fetch count="2">'),
      },
    ],
  );
});

test('Liquid whitespace-control tags and nested loops do not leak into later queries', () => {
  const text =
    '{%- for row in rows -%}{%- for cell in row -%}<fetch top="1"><entity /></fetch>{%- endfor -%}{%- endfor -%}<fetch top="1"><entity /></fetch>';
  assert.deepEqual(
    scan(text).map(({ id }) => id),
    ['content.fetchxml-in-loop'],
  );
});

test('FetchXML examples inside script, style and textarea bodies are not queries', () => {
  const text =
    '<script>const example = "<fetch><entity><all-attributes /></entity></fetch>";</script><style>.example { content: "<fetch><entity /></fetch>"; }</style><textarea><fetch><entity /></fetch></textarea>';
  assert.deepEqual(scan(text), []);
});

test('Liquid FetchXML bodies inside script and HTML comments run on the server and are checked', () => {
  const query =
    '{% fetchxml query %}<fetch><entity name="invented"><all-attributes /></entity></fetch>{% endfetchxml %}';
  const expected = ['content.fetchxml-all-attributes', 'content.fetchxml-unbounded'];
  assert.deepEqual(
    scan(`<script>${query}</script>`).map(({ id }) => id),
    expected,
  );
  assert.deepEqual(
    scan(`<!-- ${query} -->`).map(({ id }) => id),
    expected,
  );
  assert.deepEqual(scan('<script>const example = "<fetch><entity /></fetch>";</script>'), []);
});

test('nested and unfinished Liquid literal blocks cannot create findings', () => {
  assert.deepEqual(scan('{% comment %}{% comment %}<img>{% endcomment %}<img>{% endcomment %}'), []);
  assert.deepEqual(scan('{% manifest %}<img>{% endmanifest %}{% raw %}<fetch><entity /></fetch>'), []);
});

test('unfinished and nested query syntax does not fabricate a completed FetchXML query', () => {
  assert.deepEqual(scan('<fetch>'.repeat(20000)), []);
  assert.deepEqual(scan('<fetch'.repeat(20000)), []);
  assert.deepEqual(scan('{% for '.repeat(20000)), []);
  assert.deepEqual(scan('<fetch><fetch><entity /></fetch></fetch>'), []);
});

test('unclosed comments and inert regions remain excluded from query analysis', () => {
  assert.deepEqual(scan('<!--'.repeat(20000) + '<fetch><entity /></fetch>'), []);
  assert.deepEqual(scan('<script>'.repeat(20000) + '<fetch><entity /></fetch>'), []);
  assert.deepEqual(scan('<template><fetch><entity /></fetch></template>'), []);
  assert.deepEqual(scan('/*'.repeat(20000) + '@import "hidden.css"', 'css'), []);
});

// @test-kind security: Malformed source near the file budget must not repeatedly rescan the remaining input.
test('malformed query tags and long attribute whitespace finish within a bounded child process', () => {
  const module = new URL('../lense/analysis/content-rules.mjs', import.meta.url).href;
  const script = `const { analyzeContent } = await import(${JSON.stringify(module)});
    analyzeContent([{ file: 'invented.html', text: '<fetch>'.repeat(200000), kind: 'html' }], () => {});
    const malformed = '<fetch><entity><all-attributes' + ' '.repeat(150000) + '</entity></fetch>';
    analyzeContent([{ file: 'invented.html', text: malformed, kind: 'html' }], () => {});`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    timeout: CLI_HANG_GUARD_MS,
    maxBuffer: 4096,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
});

test('CSS imports ignore comments and quoted text while preserving exact source offsets', () => {
  const text = '/* @import "ignored.css"; */\n.example { content: "@import ignored"; }\n@import url("actual.css");';
  assert.deepEqual(
    scan(text, 'css').map(({ id, offset }) => ({ id, offset })),
    [{ id: 'content.css-import', offset: text.lastIndexOf('@import') }],
  );
  assert.deepEqual(scan('// @import "not-a-runtime-stylesheet"', 'js'), []);
});

test('content diagnostics metadata contains no customer text and keeps advisory rules distinct', () => {
  assert.equal(new Set(contentRules.map(({ id }) => id)).size, contentRules.length);
  for (const rule of contentRules) {
    assert.ok(['warning', 'hint'].includes(rule.severity));
    assert.ok(['high', 'medium'].includes(rule.confidence));
    assert.ok(rule.references.every((reference) => reference.startsWith('https://')));
  }
});

const analysisModule = new URL('../lense/analysis/index.mjs', import.meta.url).href;
const workerSource = `
  const { parentPort, workerData } = require('node:worker_threads');
  import(workerData.module).then(({ analyzeProject }) => {
    const report = analyzeProject(workerData.root, { failOn: 'none' });
    parentPort.postMessage({
      complete: report.complete,
      skipped: report.coverage.skipped,
      webContent: report.coverage.domains.find(({ domain }) => domain === 'web-content'),
    });
  });`;

// The worker keeps a pathological analysis out of the test process. It ends by itself after its answer; the helper
// forces it only when the test is aborted while it is still running, so a normal run never terminates an exiting worker.
async function analyzeInWorker(t, root) {
  return workerAnswer(workerSource, { eval: true, workerData: { module: analysisModule, root }, signal: t.signal });
}

test('markup with more than 1000 unmatched open elements is skipped with a budget reason and an incomplete web-content domain', async (t) => {
  const root = tempDirSync('paq-html-budget-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'deep.html'), '<div>'.repeat(50000));
  const summary = await analyzeInWorker(t, root);
  assert.deepEqual(summary.skipped, [{ file: 'deep.html', reason: 'html-structure-budget' }]);
  assert.equal(summary.webContent.complete, false);
  assert.equal(summary.complete, false);
  assert.deepEqual(
    scan('<div>'.repeat(200) + '<img>').map(({ id }) => id),
    ['content.image-alt'],
  );
});

// @test-kind contract: docs/static-analysis.md: a FetchXML query of a portal source bounded only by top is unbounded.
test('top bounds no query of a portal source', () => {
  const query = (attributes) => `<fetch ${attributes}><entity name="sample_item" /></fetch>`;
  const text = [
    query('top="2"'),
    query('top="{{ n }}"'),
    query('top="2" count="3"'),
    query('top="2" aggregate="true"'),
    query('top="2" {{ paging }}'),
  ].join('\n');
  const found = (unit, portal) => {
    const findings = [];
    analyzeContent(
      [unit],
      (id, source, field, offset, detail) => findings.push({ id, offset, detail }),
      new Set(portal),
    );
    return findings.filter(({ id }) => id === 'content.fetchxml-unbounded');
  };
  const html = { file: 'invented.html', kind: 'html', text };
  const offsets = [0, text.indexOf(query('top="{{ n }}"'))];
  assert.deepEqual(
    found(html, [html]).map(({ offset }) => offset),
    offsets,
  );
  assert.match(found(html, [html])[0].detail, /the portal never applies/i);
  // Outside a portal top still bounds the result, as Dataverse applies it.
  assert.deepEqual(found(html, []), []);
  const script = { file: 'invented.js', kind: 'js', text: `const q = '${query('top="2"')}';` };
  assert.equal(found(script, [script]).length, 1);
  assert.deepEqual(found(script, []), []);
});

test('analyze takes the portal sources from the portal root and leaves other sources as they were', (t) => {
  const directory = tempDirSync('paqvilo-contoso-');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), content);
  };
  const query = `<fetch top="2"><entity name="x_row" /></fetch>`;
  write('portal/website.yml', 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n');
  write('portal/web-files/x_app.js', `const q = '${query}';\n`);
  write('portal/server-logic/x_total/x_total.serverlogic.yml', 'adx_name: x_total\n');
  write('portal/server-logic/x_total/x_total.js', `const q = '${query}';\n`);
  // The component layout of a Solution: a web file is served, the script of a server logic is not.
  const parts = [
    ['a', 3, 'x_page'],
    ['b', 35, 'x_total.sl'],
  ];
  for (const [id, type, name] of parts) {
    const folder = `portal/powerpagecomponents/${id}`;
    const mimetype = type === 3 ? 'text/javascript' : 'application/octet-stream';
    write(
      `${folder}/powerpagecomponent.xml`,
      `<powerpagecomponent><powerpagecomponenttype>${type}</powerpagecomponenttype><filecontent mimetype="${mimetype}">${name}</filecontent></powerpagecomponent>`,
    );
    write(`${folder}/filecontent/${name}`, `const q = '${query}';\n`);
  }
  write('tool/x_tool.js', `const q = '${query}';\n`);
  write('tool/x_view.html', query);
  const unbounded = (options) =>
    analyzeProject(undefined, options)
      .findings.filter(({ ruleId }) => ruleId === 'content.fetchxml-unbounded')
      .map(({ file }) => file.split('/').at(-1));
  const roots = (kind) => ({
    sourceRoots: [
      { path: path.join(directory, 'portal'), id: 'one', kind },
      { path: path.join(directory, 'tool'), id: 'two', kind: 'code-app' },
    ],
  });
  // A configured portal root, and an export named with --source, which its website record identifies.
  assert.deepEqual(unbounded(roots('portal')).toSorted(), ['x_app.js', 'x_page']);
  assert.deepEqual(unbounded(roots('source')).toSorted(), ['x_app.js', 'x_page']);
});
