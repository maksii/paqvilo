// @test-kind contract: mirage/docs/bootstrap-and-sources.md: which FetchXML with top mirage inspect names, and where it does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { smallPortal } from './helpers/small-portal.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { portalFetchTopFindings } from '../mirage/lib/portal-fetch-top.mjs';

const query = (attributes) => `<fetch ${attributes}><entity name="x_row"><attribute name="x_name"/></entity></fetch>`;
const block = (attributes) => `{% fetchxml rows %}\n${query(attributes)}\n{% endfetchxml %}\n`;

/** [file, line] of each warning about top, in file order; the report itself succeeds. */
async function topWarnings(run, ...args) {
  const { status, stdout } = await run('mirage', 'inspect', ...args, '--json');
  const report = JSON.parse(stdout);
  assert.deepEqual([status, report.ok, report.errors], [0, true, []], report.error?.message);
  const diagnostics = [...report.diagnostics, ...(report.portals?.[0].diagnostics ?? [])];
  return diagnostics.filter((item) => item.code === 'PORTAL_FETCHXML_TOP_IGNORED');
}

/** Writes a web file with its record; `fields` replace those of a script whose URL and attachment end in .js. */
function webFile(write, name, content, fields = {}) {
  const record = { adx_partialurl: 'x.js', filename: 'x.js', mimetype: 'text/javascript', ...fields };
  const lines = Object.entries(record).map(([key, value]) => `${key}: ${value}\n`);
  write(`portal/web-files/${name}`, content);
  write(`portal/web-files/${name}.webfile.yml`, `adx_name: ${name}\n${lines.join('')}`);
}
const unnamed = { adx_partialurl: 'x', filename: 'x', mimetype: 'application/octet-stream' };

// @test-kind contract: docs/static-analysis.md, "Bounded local inventory": the metadata names the type of a web file without a known extension
test(
  'inspect and analyze read a script whose web file has no extension',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { write, hosted: run } = smallPortal(t);
    const script = `const q = '${query('top="1"')}';\n`;
    webFile(write, 'Orders.js', script);
    webFile(write, 'Orders-Script', script);
    // Each source of the type alone, in the order in which they count.
    webFile(write, 'By name', script, { ...unnamed, filename: 'x.mjs', mimetype: 'image/png' });
    webFile(write, 'By type v1.2', script, { ...unnamed, mimetype: 'application/x-javascript; charset=utf-8' });
    webFile(write, 'By url', script, { ...unnamed, adx_partialurl: 'x.js' });
    // Not scripts, or files of which nothing is known.
    webFile(write, 'Styles', `/* ${query('top="1"')} */ a { color: red }`, { ...unnamed, mimetype: 'text/css' });
    webFile(write, 'Picture', `\0${script}`, { ...unnamed, mimetype: 'image/png' });
    webFile(write, 'Binary', `\0${script}`, unnamed);
    webFile(write, 'Notes', script, { ...unnamed, mimetype: 'text/plain' });
    write('portal/web-files/Loose', script);
    const found = async () =>
      (await topWarnings(run, '--source', 'portal')).map(({ file }) => file.split(/[\\/]/).at(-1));
    const scripts = ['By name', 'By type v1.2', 'By url', 'Orders-Script', 'Orders.js'];
    assert.deepEqual((await found()).toSorted(), scripts);
    const [{ analysis: analyzed }] = JSON.parse((await run('analyze', '--source', 'portal', '--json')).stdout).reports;
    const unbounded = analyzed.findings.filter(({ ruleId }) => ruleId === 'content.fetchxml-unbounded');
    assert.deepEqual(unbounded.map(({ file }) => file.split('/').at(-1)).toSorted(), scripts);
    assert.deepEqual([analyzed.complete, analyzed.coverage.skipped], [true, []]);

    // Text of which nothing names the type is reported by both.
    webFile(write, 'Mystery', script, unnamed);
    const { stdout } = await run('mirage', 'inspect', '--source', 'portal', '--json');
    const [untyped] = JSON.parse(stdout).diagnostics.filter(({ code }) => code === 'PORTAL_FETCHXML_CHECK_INCOMPLETE');
    assert.match(untyped.message, /did not read web-files\/Mystery: neither its name nor its metadata names a type/);
    const [{ analysis: incomplete }] = JSON.parse(
      (await run('analyze', '--source', 'portal', '--json')).stdout,
    ).reports;
    assert.deepEqual(incomplete.coverage.skipped, [{ file: 'web-files/Mystery', reason: 'unknown-web-file-type' }]);
    assert.equal(incomplete.complete, false);
  },
);

test(
  'inspect warns about FetchXML top in Liquid sources and portal scripts',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { write, hosted: run } = smallPortal(t);
    const record = (folder, name, type, id) =>
      write(`portal/${folder}/${name}/${name}.${type}.yml`, `adx_name: ${name}\nadx_${type}id: ${id}\n`);
    record('web-templates', 'x_list', 'webtemplate', '55555555-5555-4555-8555-555555555555');
    write('portal/web-templates/x_list/x_list.webtemplate.source.html', `<ul></ul>\n${block('top="5"')}`);
    // A top built with Liquid counts; so does one in an inline script of a page, and one in an HTML comment that runs.
    write(
      'portal/web-pages/home/Home.webpage.copy.html',
      `${block('top="{{ n }}"')}<script>\nvar q = '${query('top="3"')}';\n</script>\n<!--\n${block("top='2'")}-->\n`,
    );
    record('content-snippets', 'x_note', 'contentsnippet', '66666666-6666-4666-8666-666666666666');
    write('portal/content-snippets/x_note/x_note.contentsnippet.value.html', block('count="2" top="9"'));
    write(
      'portal/web-files/x_app.js',
      `const q =\n  '<fetch top="' + limit + '">' +\n  '<entity name="x_row"/></fetch>';\n`,
    );

    // Nothing of this is sent with a top, or the portal does not run it.
    write(
      'portal/web-templates/x_list/x_other.webtemplate.source.html',
      [
        block('count="5"'),
        `{% comment %}${block('top="1"')}{% endcomment %}`,
        `<!-- ${query('top="1"')} -->`,
        '<a href="/_api/x_rows?$top=5">five</a>',
      ].join('\n'),
    );
    write(
      'portal/web-files/x_odata.js',
      `// ${query('top="1"')}\n/*\n * ${query('top="1"')}\n */\nfetch('/_api/x_rows?$top=5');\n`,
    );
    // The code of a server logic counts, its comment does not.
    write(
      'portal/server-logic/x_total/x_total.serverlogic.yml',
      'adx_name: x_total\nadx_serverlogicid: 77777777-7777-4777-8777-777777777777\n',
    );
    write(
      'portal/server-logic/x_total/x_total.js',
      `// ${query('top="1"')}\nconst q = '${query('top="1"')}';\nconst p = '${query('top="1" count="2"')}';\n`,
    );
    write('flows/x_flow.json', { fetchXml: query('top="1"') });

    const found = await topWarnings(run, '--source', 'portal');
    assert.deepEqual(
      found.map(({ file, line }) => `${file.split(/[\\/]portal[\\/]/)[1].replaceAll('\\', '/')}:${line}`).sort(),
      [
        'content-snippets/x_note/x_note.contentsnippet.value.html:2',
        'server-logic/x_total/x_total.js:2',
        'server-logic/x_total/x_total.js:3',
        'web-files/x_app.js:2',
        'web-pages/home/Home.webpage.copy.html:2',
        'web-pages/home/Home.webpage.copy.html:5',
        'web-pages/home/Home.webpage.copy.html:9',
        'web-templates/x_list/x_list.webtemplate.source.html:3',
      ],
    );
    const by = (name) => found.find(({ file }) => file.endsWith(name));
    assert.equal(by('x_app.js').severity, 'warning');
    assert.equal(
      by('x_app.js').message,
      'web-files/x_app.js line 2: the portal ignores the top attribute of FetchXML and returns all matching rows. Use count, or OData $top on /_api.',
    );
    assert.match(
      found.findLast(({ file }) => file.endsWith('x_total.js')).message,
      /beside count or page, the read of a server logic fails\. Remove top\.$/,
    );
    assert.match(
      by('value.html').message,
      /beside count or page, Liquid ignores it and \/_api\?fetchXml= fails\. Remove top\.$/,
    );

    // The report of a project lists them with its portal.
    write('mirage.project.yml', { version: 2, portals: [{ id: 'main', path: './portal' }] });
    assert.equal((await topWarnings(run, '--project', 'mirage.project.yml')).length, 8);
  },
);

test(
  'inspect says when the analysis budget leaves sources out of the check',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { write, hosted: run } = smallPortal(t);
    const catalogue = (limits) => ({
      sites: {
        contoso: {
          source: 'portal',
          defaultEnv: 'local',
          environments: { local: 'http://127.0.0.1:8787' },
          ...(limits ? { analysis: { limits } } : {}),
        },
      },
    });
    write('portal/web-files/x_big.js', `const q = '${query('top="1"')}';\n${'// invented\n'.repeat(60)}`);
    write('mirage.project.yml', { version: 2, portals: [{ id: 'main', path: './portal' }] });
    const codes = async (...args) => {
      const { status, stdout } = await run('mirage', 'inspect', '--site', 'contoso', ...args, '--json');
      const report = JSON.parse(stdout);
      assert.equal(status, 0, report.error?.message);
      return [...report.diagnostics, ...(report.portals?.[0].diagnostics ?? [])].filter((item) =>
        item.code.startsWith('PORTAL_FETCHXML_'),
      );
    };

    write('paqvilo.config.yml', catalogue());
    assert.deepEqual(
      (await codes()).map(({ code }) => code),
      ['PORTAL_FETCHXML_TOP_IGNORED'],
    );
    // The budget of the site in the catalogue applies, to the report of its project too.
    write('paqvilo.config.yml', catalogue({ fileBytes: 300 }));
    for (const args of [[], ['--project', 'mirage.project.yml']]) {
      const [incomplete, ...others] = await codes(...args);
      assert.deepEqual(
        [others, incomplete.code, incomplete.severity, incomplete.skipped],
        [[], 'PORTAL_FETCHXML_CHECK_INCOMPLETE', 'warning', 1],
      );
      assert.match(
        incomplete.message,
        /at least 1 left out at the fileBytes ceiling .* raise sites\.<id>\.analysis\.limits\.fileBytes \(up to \d+\)/,
      );
    }
    // A count ceiling stops the walk: what was not counted is not claimed.
    write('paqvilo.config.yml', catalogue({ files: 1 }));
    const [stopped] = await codes();
    assert.match(stopped.message, /at least \d+ left out at the files ceiling/);
  },
);

test('the check of top reads a file with many queries once, however its lines are', (t) => {
  const { file, write } = smallPortal(t);
  const COUNT = 400;
  for (const [separator, lineOf] of [
    ['\n', (index) => index * 2 + 1],
    [' ', () => 1],
  ]) {
    const text = `${query('top="1"')}${separator}/* invented */${separator}`.repeat(COUNT);
    write('portal/web-files/x_many.js', text);
    // The characters that the searches for a line break are given.
    let searched = 0;
    for (const method of ['split', 'lastIndexOf']) {
      const original = String.prototype[method];
      t.mock.method(String.prototype, method, function (...args) {
        if (args[0] === '\n') searched += this.length;
        return original.apply(this, args);
      });
    }
    const found = portalFetchTopFindings({ sourceDir: file('portal') });
    t.mock.restoreAll();
    assert.deepEqual(
      found.map(({ line }) => line),
      Array.from({ length: COUNT }, (_, index) => lineOf(index)),
    );
    assert.ok(searched < text.length * 10, `${searched} characters searched in a file of ${text.length}`);
  }
});
