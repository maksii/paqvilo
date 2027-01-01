// @test-kind contract: when Mirage parses a script web file to tell a JSON payload from a script is Paqvilo's own design: only a text that can be JSON is decoded and parsed, and every text that parses is still found
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { mayBeJsonText } from '../lib/text-scanning.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const parses = (bytes) => {
  try {
    JSON.parse(bytes.toString('utf8'));
    return true;
  } catch {
    return false;
  }
};

test('every text that JSON.parse accepts may be JSON, and what a script starts with may not', () => {
  // Each byte as the first one, behind nothing, JSON white space, other white space and a byte order mark.
  const heads = [[], [0x20], [0x09, 0x0a, 0x0d], [0x0b], [0x0c], [0xc2, 0xa0], [0xef, 0xbb, 0xbf]];
  const tails = ['', '{}', '[1]', '1', '.5', 'rue', 'alse', 'ull', 'true', ' null', '"a"', '-1', 'e1'];
  let refused = 0;
  for (const head of heads)
    for (let first = -1; first < 256; first++)
      for (const tail of tails) {
        const bytes = Buffer.concat([Buffer.from(head), Buffer.from(first < 0 ? [] : [first]), Buffer.from(tail)]);
        if (mayBeJsonText(bytes)) continue;
        refused++;
        assert.equal(
          parses(bytes),
          false,
          `refused, but JSON.parse accepts ${JSON.stringify(bytes.toString('latin1'))}`,
        );
      }
  assert.ok(refused > 10_000, 'most first bytes start no JSON text');
  for (const text of ['{"a":1}', ' \t\r\n[1]', '"text"', '-1', '0', 'true', 'false', 'null', '12 '])
    assert.equal(mayBeJsonText(Buffer.from(text)), true, text);
  for (const text of [
    '',
    '   ',
    '// comment\n{}',
    '/* comment */ []',
    '(function () {})();',
    "'use strict';",
    'window.site = 1;',
    'import "./a.js";',
    'var a = 1;',
    'function f() {}',
    'new Thing();',
    'try {} catch {}',
    '\uFEFF{"a":1}',
    '\u00a0{}',
    '+1',
    '.5',
    'NaN',
  ])
    assert.equal(mayBeJsonText(Buffer.from(text)), false, text);
});

test('a script web file is not parsed as JSON, and a JSON payload under a script name is served as before', async (t) => {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-static-script-json-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const sources = {
    'site.js': 'window.site = 1;\n',
    'data.js': '{"site": 1}\n',
    'spaced.js': '\r\n\t [1, 2]\n',
    'marked.js': '\uFEFF{"site": 1}\n',
    'named.js': 'null\n',
  };
  const files = {
    'website.yml': 'adx_websiteid: a0000000-0000-4000-8000-000000000001\nadx_name: Contoso\n',
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_title: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: home\n',
    'home.pagetemplate.yml':
      'adx_pagetemplateid: home\nadx_webtemplateid: home\nadx_usewebsiteheaderandfooter: false\n',
    'home.webtemplate.yml': 'adx_webtemplateid: home\nadx_name: home\n',
    'home.webtemplate.source.html': '<h1>{{ page.title }}</h1>',
    ...sources,
    ...Object.fromEntries(
      Object.keys(sources).map((name, index) => [
        `${name}.webfile.yml`,
        `adx_webfileid: a0000000-0000-4000-8000-00000000020${index}\nadx_name: ${name}\nadx_partialurl: ${name}\nadx_parentpageid: home\nfilename: ${name}\nmimetype: text/javascript\n`,
      ]),
    ),
  };
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(dir, name), source);
  const app = await createSimulator({ sourceDir: dir, port: 0, watch: false });
  ownedFixture(t).add(() => app.close());
  // The parses of a file's own text while it is requested.
  const request = async (name) => {
    let parsed = 0;
    const parse = JSON.parse;
    const counting = t.mock.method(JSON, 'parse', function (text, ...rest) {
      if (text === sources[name]) parsed++;
      return parse.call(this, text, ...rest);
    });
    try {
      const response = await fetch(`${app.url}/${name}`);
      const body = Buffer.from(await response.arrayBuffer()).toString('utf8');
      return { status: response.status, parsed, authored: body === sources[name], vary: response.headers.get('vary') };
    } finally {
      counting.mock.restore();
    }
  };
  const script = await request('site.js');
  assert.deepEqual({ status: script.status, parsed: script.parsed }, { status: 200, parsed: 0 });
  // A byte order mark starts no JSON text: the file is a script, as it was when JSON.parse refused it.
  const marked = await request('marked.js');
  assert.deepEqual(marked, { ...script, parsed: 0 });
  // A JSON payload is parsed once and served as authored, without what a script gets for the debugger.
  for (const name of ['data.js', 'spaced.js', 'named.js']) {
    const payload = await request(name);
    assert.deepEqual(
      { status: payload.status, parsed: payload.parsed, authored: payload.authored },
      { status: 200, parsed: 1, authored: true },
      name,
    );
  }
  assert.equal(script.authored, false, 'a script is served with its source name for the debugger');
});
