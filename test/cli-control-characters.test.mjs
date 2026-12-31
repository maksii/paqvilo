// @test-kind security+contract: a name, message or path of a source reaches the terminal without control characters, in every text report; JSON keeps it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { summaryLines } from '../lense/findings.mjs';
import { printableText } from '../lense/printable.mjs';
import { runningLines } from '../lense/running-report.mjs';
import { diagnosticLines } from '../mirage/lib/source-report.mjs';
import { contosoCatalogue, smallPortal } from './helpers/small-portal.mjs';

const RED = String.fromCodePoint(0x1b) + '[31m';
const BELL = String.fromCodePoint(0x07);
const CSI = String.fromCodePoint(0x9b);
const NAME = `${RED}Invented${BELL}${CSI}`;
const SHOWN = '?[31mInvented??';
const controls = (text) =>
  [...text].filter((character) => character !== '\n' && /\p{Cc}/u.test(character)).map((c) => c.codePointAt(0));

test('text keeps its line breaks and loses every other control character', () => {
  assert.equal(printableText(`first ${NAME}\r\nsecond\tline`), `first ${SHOWN}\nsecond?line`);
});

test('a finding prints its message and path without control characters', () => {
  const error = { code: 'invented', file: `${NAME}.yml`, line: 3, message: `${NAME}\nsecond line` };
  const counts = { error: 1, warning: 0, hint: 0 };
  const [, line] = summaryLines({ counts, codes: { invented: 1 }, errors: [error], omittedErrors: 0 });
  assert.equal(line, `  ERROR [invented] ${SHOWN}.yml:3: ${SHOWN} second line`);
  const report = {
    summary: { diagnostics: {} },
    diagnostics: [{ severity: 'error', code: 'invented', message: NAME }],
  };
  assert.equal(diagnosticLines(report)[1], `  error invented - ${SHOWN}`);
});

test('a configuration that cannot be loaded is to be repaired before the restart', () => {
  const lines = runningLines({ configuration: { changed: true, loadable: false, settings: [] } });
  assert.equal(lines[1], 'configuration changed since start and can no longer be loaded: repair it, then restart');
});

// Escaped in YAML, so the file is valid and the name itself holds the characters.
const YAML_NAME = String.raw`\e[31mInvented\a\x9b`;
// Windows refuses these characters in a file name; elsewhere a path of an export can hold them.
const PATHS = process.platform !== 'win32';
const FILE = PATHS ? NAME : 'Invented';
const SITE = ['--config', 'paqvilo.config.yml', '--site', 'contoso'];

// [arguments, whether this report prints the invented name or, where a file can have it, path]
const REPORTS = [
  [['lense', 'list', '--config', 'paqvilo.config.yml'], false],
  [['lense', 'doctor', ...SITE, '--mirage'], PATHS],
  [['lense', 'doctor', ...SITE, '--mirage', '--summary'], false],
  [['lense', 'analyze', ...SITE], PATHS],
  [['lense', 'analyze', ...SITE, '--summary'], PATHS],
  [['lense', 'audit', ...SITE], false],
  [['lense', 'resources', ...SITE], PATHS],
  [['lense', 'map', ...SITE], false],
  [['mirage', 'preflight', ...SITE], false],
  [['mirage', 'preflight', ...SITE, '--summary'], false],
  [['mirage', 'bootstrap-report', ...SITE], false],
  [['mirage', 'bootstrap-report', ...SITE, '--summary'], false],
  [['mirage', 'liquid-inventory', ...SITE], true],
  [['mirage', 'liquid-inventory', ...SITE, '--summary'], true],
  [['mirage', 'webapi-inventory', ...SITE], true],
  [['mirage', 'query-inventory', '--portal', 'portal'], false],
  [['mirage', 'render-sweep', '--source', 'portal'], true],
  [['mirage', 'portal-matrix', '--config', 'paqvilo.config.yml', '--only', 'import', '--out', 'matrix'], false],
];

test('every text report of a source with control characters in its names prints none', async (t) => {
  const { hosted: run, write } = smallPortal(t, { catalogue: contosoCatalogue({ port: 0 }) });
  const template = (id, source) =>
    `adx_name: "${YAML_NAME} ${id}"\nadx_webtemplateid: ${id}2222-2222-4222-8222-222222222222\nadx_source: "${source}"\n`;
  write('portal/web-templates/a/A.webtemplate.yml', template('2222', `{% ${YAML_NAME} %}`));
  write(
    'portal/web-templates/b/B.webtemplate.yml',
    template(
      '3333',
      `{% include '${YAML_NAME}' %}{% fetchxml q %}<fetch><entity name='${YAML_NAME}'>{% endfetchxml %}`,
    ),
  );
  const page = `portal/web-pages/${FILE}/Bad.webpage`;
  write(
    `${page}.yml`,
    `adx_name: "${YAML_NAME}"\nadx_partialurl: "bad"\nadx_parentpageid: 44444444-4444-4444-8444-444444444444\nadx_webpageid: 55555555-5555-4555-8555-555555555555\n`,
  );
  write(`${page}.copy.html`, `{% include 'x' %}{% ${NAME} %}`);
  const role = (id) =>
    `- adx_anonymoususersrole: true\n  adx_name: "${YAML_NAME} ${id}"\n  adx_webroleid: ${id}2222-2222-4222-8222-222222222222\n`;
  write(`portal/${FILE}.webrole.yml`, role('6666') + role('7777'));
  write(
    'portal/sitesetting.yml',
    `- adx_name: "Webapi/${YAML_NAME}/fields"\n  adx_value: "*"\n  adx_sitesettingid: 77777777-6666-4666-8666-666666666666\n`,
  );
  for (const [args, named] of REPORTS)
    await t.test(args.join(' '), async () => {
      const { stdout, stderr } = await run(...args);
      assert.ok(stdout, stderr);
      assert.deepEqual([controls(stdout), controls(stderr)], [[], []]);
      // Static analysis writes an unsafe path with its escapes; the other reports replace the characters.
      if (named) assert.match(stdout, /(?:\?|\\u001b)\[31mInvented/);
    });
});
