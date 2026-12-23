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

test(
  'inspect warns about FetchXML top in Liquid sources and portal scripts',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { write, run } = smallPortal(t);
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
    write(
      'portal/server-logic/x_total/x_total.serverlogic.yml',
      'adx_name: x_total\nadx_serverlogicid: 77777777-7777-4777-8777-777777777777\n',
    );
    write('portal/server-logic/x_total/x_total.js', `const q = '${query('top="1"')}';\n`);
    write('flows/x_flow.json', { fetchXml: query('top="1"') });

    const found = await topWarnings(run, '--source', 'portal');
    assert.deepEqual(
      found.map(({ file, line }) => `${file.split(/[\\/]portal[\\/]/)[1].replaceAll('\\', '/')}:${line}`).sort(),
      [
        'content-snippets/x_note/x_note.contentsnippet.value.html:2',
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
      by('value.html').message,
      /beside count or page, Liquid ignores it and \/_api\?fetchXml= fails\. Remove top\.$/,
    );

    // The report of a project lists them with its portal.
    write('mirage.project.yml', { version: 2, portals: [{ id: 'main', path: './portal' }] });
    assert.equal((await topWarnings(run, '--project', 'mirage.project.yml')).length, 6);
  },
);

test(
  'inspect says when the analysis budget leaves sources out of the check',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const { write, run } = smallPortal(t);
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
