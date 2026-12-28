// @test-kind contract: how the render trace records text that is printed again (captures) and what it proves past its interval limit
import test from 'node:test';
import assert from 'node:assert/strict';
import { LiquidContext, LiquidEngine } from '../lib/liquid-engine.mjs';
import {
  RENDER_INTERVAL_LIMIT,
  appendRenderFragment,
  applyRenderEdits,
  applyScriptNonces,
  createRenderBuffer,
  createRenderTrace,
  renderFragment,
  setRecordSources,
  transformRenderFragment,
  withPlatformRegion,
  withPlatformTags,
} from '../lib/render-provenance.mjs';

const platform = { component: { kind: 'platform-shell', key: 'platform-shell:test', name: 'Test' } };
/** Renders `text` as the exported source `main`, with `limit` intervals; `values` are the page's data. */
async function rendered(text, { values = {}, limit, filters = {} } = {}) {
  const source = { id: 'main', text };
  const engine = new LiquidEngine({ filters });
  const context = new LiquidContext(engine, { environment: values });
  context.provenance = createRenderTrace({ renderId: 'test', limits: limit ? { intervals: limit } : {} });
  const buffer = createRenderBuffer(context);
  await engine.parse(text, source).renderInto(context, buffer);
  return { fragment: renderFragment(buffer), buffer, context, index: { sources: new Map([['main', source]]) } };
}
const nonces = ({ fragment, index }) => applyScriptNonces({ fragment, index, nonce: 'N', pending: 'data-pending' });

test('text that a capture prints again keeps the source, records and place of each part', async () => {
  const items = [{ name: 'one' }, { name: 'two' }];
  setRecordSources(items[0], [{ sourceRefId: 'record-one' }]);
  setRecordSources(items[1], [{ sourceRefId: 'record-two' }]);
  const text =
    '{% for item in items %}{% capture out %}\n{{ out }}<li>{{ item.name }}</li>{% endcapture %}{% endfor %}<ul>{{ out }}</ul><script>go()</script>';
  const result = await rendered(text, { values: { items } });
  const { fragment } = result;
  assert.equal(fragment.text, '<ul>\n\n<li>one</li><li>two</li></ul><script>go()</script>');
  for (const span of fragment.intervals.filter((item) => item.mapping === 'literal'))
    assert.equal(text.slice(span.sourceSpan.start, span.sourceSpan.end), fragment.text.slice(span.start, span.end));
  const recordsOf = (needle) => {
    const at = fragment.text.indexOf(needle);
    return fragment.intervals
      .filter((span) => span.start <= at && span.end > at)
      .map((span) => span.recordContexts?.map((record) => record.sourceRefId));
  };
  // The first item was printed again while the second one was rendered.
  assert.deepEqual(recordsOf('one'), [['record-one', 'record-two']]);
  assert.deepEqual(recordsOf('two'), [['record-two']]);
  assert.deepEqual(
    fragment.marks.map((mark) => [
      fragment.text.slice(mark.start, mark.end),
      mark.records.map((record) => record.sourceRefId).join(),
    ]),
    [
      ['\n', 'record-two'],
      ['\n', 'record-one,record-two'],
      ['<li>', 'record-one,record-two'],
      ['one', 'record-one,record-two'],
      ['</li>', 'record-one,record-two'],
      ['<li>', 'record-two'],
      ['two', 'record-two'],
      ['</li>', 'record-two'],
    ],
  );
  assert.match(nonces(result).html, /<script nonce="N">go\(\)/);
});

test('a capture that appends to itself copies its intervals once, for the text that is used', () => {
  const context = { provenance: createRenderTrace({ renderId: 'test' }) };
  const span = {
    start: 0,
    end: 1,
    sourceRefId: 'main',
    sourceSpan: { start: 0, end: 1 },
    mapping: 'literal',
    invocationId: 1,
  };
  const turns = 20000;
  let fragment = { text: 'x', intervals: [span] };
  const started = performance.now();
  for (let turn = 0; turn < turns; turn++) {
    const buffer = createRenderBuffer(context);
    appendRenderFragment(buffer, fragment);
    appendRenderFragment(buffer, { text: 'y', intervals: [span] });
    fragment = renderFragment(buffer);
  }
  const { intervals } = fragment;
  // Copying every interval on every turn took more than 20 s.
  assert.ok(performance.now() - started < 5000, 'the turns do not copy what is already captured');
  assert.equal(intervals.length, turns + 1);
  assert.deepEqual([intervals[0].start, intervals[0].end, intervals.at(-1).start], [0, 1, turns]);
});

const ROWS = '{% for n in (1..200) %}<td>{{ n }}</td>{% endfor %}';
test('the limit leaves room for a page of 5000 rows with 40 outputs', () => {
  // Per row: each output, the text between two outputs, and the text before the first and after the last one.
  assert.ok(RENDER_INTERVAL_LIMIT > 5000 * (2 * 40 + 1));
});

test('past the interval limit the rest of the text is one opaque interval, and the policy says so', async () => {
  const whole = await rendered(`${ROWS}<script>go()</script>`);
  assert.equal(whole.fragment.complete, true);
  assert.equal(nonces(whole).scriptPolicy.limited, undefined);
  const cut = await rendered(`<script>first()</script>${ROWS}<script>go()</script>`, { limit: 100 });
  assert.equal(cut.fragment.complete, false);
  assert.equal(cut.fragment.intervals.length, 101);
  const last = cut.fragment.intervals.at(-1);
  assert.equal(last.opaque, true);
  assert.equal(last.start, cut.fragment.intervals.at(-2).end);
  assert.equal(last.end, cut.fragment.text.length);
  const decided = nonces(cut);
  assert.match(decided.html, /<script nonce="N">first\(\)/, 'text before the limit is proved as ever');
  assert.match(decided.html, /<script data-pending>go\(\)/);
  assert.equal(decided.scriptPolicy.limited, true);
  // An edit inside the opaque text (a script the host adds) splits it and keeps both parts opaque.
  const at = last.start + 10;
  const edited = applyRenderEdits(cut.fragment, [{ start: at, end: at, text: '<hr>' }]);
  assert.deepEqual(
    edited.intervals.filter((span) => span.opaque).map((span) => [span.start, span.end]),
    [
      [last.start, at],
      [at + 4, last.end + 4],
    ],
  );
});

test('the policy names the limit only when a script is withheld for it', async () => {
  const values = { data: '<script>stolen()</script>' };
  const before = nonces(await rendered(`{{ data }}${ROWS}`, { limit: 100, values }));
  assert.equal(before.scriptPolicy.withheld.length, 1);
  assert.equal(before.scriptPolicy.limited, undefined, 'data wrote the script, before the limit');
  const both = nonces(await rendered(`{{ data }}${ROWS}<b onclick="go()">x</b>`, { limit: 100, values }));
  assert.equal(both.scriptPolicy.withheld.length, 2);
  assert.equal(both.scriptPolicy.limited, true);
});

test('a capture that passes the limit is opaque where it is printed', async () => {
  for (const text of [
    `{% capture all %}${ROWS}{% endcapture %}{{ all }}<script>go()</script>`,
    '{% capture all %}<b>{{ data }}</b>{% endcapture %}{% for n in (1..10) %}{% capture all %}{{ all }}{{ all }}{% endcapture %}{% endfor %}{{ all }}<script>go()</script>',
  ]) {
    const result = await rendered(text, { limit: 100, values: { data: 'x' } });
    assert.equal(result.fragment.complete, false);
    assert.ok(result.fragment.intervals.length <= 101);
    assert.equal(result.fragment.intervals.at(-1).end, result.fragment.text.length);
    assert.match(nonces(result).html, /<script data-pending>go\(\)/);
  }
});

// @test-kind security: script markup that data writes past the interval limit never gets the nonce of the page, in a platform region or an embedding script included
test('past the limit no text passes for text of the platform', async () => {
  const data = '<script>stolen()</script>';
  for (const text of [
    `${ROWS}{{ data }}`,
    `{% capture part %}${ROWS}{{ data }}{% endcapture %}{{ part }}`,
    `${ROWS}<b title="{{ data }}">{{ data }}</b>`,
  ]) {
    const result = await rendered(text, { limit: 50, values: { data } });
    const bound = { ...result, fragment: withPlatformTags(result.fragment, platform) };
    for (const decided of [nonces(result), nonces(bound)]) {
      assert.doesNotMatch(decided.html, /nonce="N"/);
      assert.equal(decided.scriptPolicy.nonced, 0);
    }
  }
});

// @test-kind security: a change of the document by the host does not make the unknown text around it platform text
test('text past the limit stays unknown when the host changes a part of it', async () => {
  const data = '<script>stolen()</script>';
  const { fragment, index } = await rendered(`${ROWS}<i></i>{{ data }}`, { limit: 50, values: { data } });
  const { start } = fragment.intervals.at(-1);
  for (const [from, to] of [
    ['<i></i>', '<i>added</i>'],
    ['<i></i>', ''],
    [fragment.text.slice(start - 3, start + 3), ''],
  ]) {
    const changed = transformRenderFragment(fragment, fragment.text.split(from).join(to));
    assert.equal(changed.intervals.at(-1).end, changed.text.length);
    const decided = nonces({ fragment: withPlatformTags(changed, platform), index });
    assert.doesNotMatch(decided.html, /nonce="N"/, from);
  }
});

// @test-kind security: a value that closes the platform's own script and opens another one gets no nonce, whether the limit falls before or inside the region
test('a platform region that passes the limit binds none of its tags', async () => {
  for (const limit of [3, 5, 7, 9, 11, 200]) {
    const trace = createRenderTrace({ renderId: 'test', limits: { intervals: limit } });
    const context = { provenance: trace };
    Object.assign(trace, {
      source: { id: 'main' },
      invocation: { id: 1 },
      node: { span: { start: 0, end: 5 }, mapping: 'derived' },
    });
    const buffer = createRenderBuffer(context);
    buffer.push('a', 'b');
    const markup = (text) => {
      const { source } = trace;
      trace.source = null;
      buffer.push(text);
      trace.source = source;
    };
    await withPlatformRegion(context, buffer, platform, async () => {
      markup('<p></p><script>var a = "');
      buffer.push('1', '2', '</script><script>stolen()</script>');
      markup('";</script>');
    });
    const decided = nonces({
      fragment: withPlatformTags(renderFragment(buffer), platform),
      index: { sources: new Map() },
    });
    assert.doesNotMatch(decided.html, /nonce="N"/, `limit ${limit}`);
  }
});
