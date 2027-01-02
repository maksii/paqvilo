// @test-kind contract: paqvilo mirage corrections lists the entries, fails for one that nothing needs, and writes the report for the owners of the portal (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { hostedCli } from '../../test/helpers/cli-host.mjs';
import { correctionsSite, DEFECT, entry, ID, LAYOUTS, REPAIRED, siteRecords } from './support/corrections-site.mjs';

const quotes = entry({
  id: 'quotes',
  reason: 'A title with a quotation mark ends the script.',
  target: { webtemplate: 'Orders - Reports' },
  replace: [{ find: DEFECT, with: REPAIRED }],
});
const done = entry({ id: 'done', target: { sitesetting: 'Orders/Mode' }, expect: 'full', set: 'simple' });
const onDev = entry({
  id: 'on-dev',
  target: { contentsnippet: ID.dialog },
  expect: { profile: 'dev' },
  set: { profile: 'test' },
});

async function project(t, entries, { layout, mirage, options } = {}) {
  const site = await correctionsSite(t, { layout, ...options });
  await site.writeCorrections(entries);
  await site.catalogue(mirage);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/.test(key)));
  const command = async (...args) => {
    const result = await hostedCli(['mirage', 'corrections', ...args], { cwd: site.root, env, signal: t.signal });
    return { ...result, json: () => JSON.parse(result.stdout) };
  };
  return { ...site, command };
}

test('the list shows every entry with its status for the active profile', async (t) => {
  const { command } = await project(t, [quotes, done, onDev]);
  const { status, stdout } = await command();
  assert.equal(status, 0);
  assert.match(stdout, /Deployment profile: dev\nCorrections: 2 applied \(2 fix defects\), 1 no longer needed/);
  assert.match(stdout, /applied +quotes {2}webtemplate Orders - Reports, source/);
  assert.match(stdout, /not-needed +done/);
  const report = (await command('--deployment-profile', 'test', '--json')).json();
  assert.equal(report.profile, 'test');
  assert.deepEqual(
    report.entries.map(({ status: found }) => found),
    ['applied', 'not-needed', 'not-needed'],
  );
});

test('--check fails for an entry that no profile needs, and names those that one profile does not need', async (t) => {
  const { command, writeCorrections } = await project(t, [quotes, done, onDev]);
  const { status, stdout } = await command('--check');
  assert.equal(status, 1);
  assert.match(stdout, /STALE done \(.*site\.yml\)/);
  assert.match(stdout, /on-dev: applied with dev; not-needed with test/);
  const report = (await command('--check', '--json')).json();
  assert.equal(report.ok, false);
  assert.deepEqual(report.profiles, ['dev', 'test']);
  assert.deepEqual(report.stale, ['done']);
  await writeCorrections([quotes, onDev]);
  const clean = await command('--check');
  assert.equal(clean.status, 0, clean.stdout);
  assert.match(clean.stdout, /Every correction is still needed/);
});

test('--check reads a start without a profile when none is the default', async (t) => {
  const plain = entry({ id: 'plain', target: { contentsnippet: ID.dialog }, expect: 'false', set: 'true' });
  const { command } = await project(t, [plain], { mirage: { deploymentProfiles: undefined } });
  assert.deepEqual((await command('--check', '--json')).json().profiles, [null]);
});

for (const layout of Object.keys(LAYOUTS))
  test(`--report names the exported file and line of each defect (${layout})`, async (t) => {
    const local = entry({ ...done, id: 'local', purpose: 'local-only', expect: 'simple', set: 'full' });
    const { command, root } = await project(t, [quotes, local, { ...done, id: 'stale', field: 'value' }], {
      layout,
    }).catch((error) => assert.fail(error));
    const { status, stderr } = await command('--report', 'out/defects.json');
    assert.notEqual(status, 0, 'two entries for one field');
    assert.match(stderr, /conflicts/);
    await fs.writeFile(path.join(root, 'corrections/site.yml'), JSON.stringify({ corrections: [quotes, local] }));
    assert.equal((await command('--report', 'out/defects.json')).status, 0);
    const report = JSON.parse(await fs.readFile(path.join(root, 'out/defects.json'), 'utf8'));
    assert.deepEqual(report.omitted, [{ id: 'local', reason: 'local-only' }]);
    const [item] = report.items;
    assert.equal(item.defect, quotes.defect);
    assert.equal(item.present, DEFECT);
    assert.equal(item.wanted, REPAIRED);
    const text = await fs.readFile(path.join(root, 'portal', item.file), 'utf8');
    if (layout === 'solution') return; // Its texts are escaped inside XML, so only the file is certain.
    assert.equal(text.split('\n')[item.line - 1], DEFECT);
  });

test('--report writes Markdown with the line of a setting in a file of many', async (t) => {
  const mode = entry({ id: 'mode', target: { sitesetting: 'Orders/Mode' }, expect: 'simple', set: 'full' });
  const { command, root, sourceDir } = await project(t, [mode, quotes]);
  const { status, stdout } = await command('--report', 'defects.md');
  assert.equal(status, 0);
  assert.match(stdout, /Wrote 2 items/);
  const text = await fs.readFile(path.join(root, 'defects.md'), 'utf8');
  const line = Number(/sitesetting\.yml:(\d+)/.exec(text)[1]);
  const settings = (await fs.readFile(path.join(sourceDir, 'sitesetting.yml'), 'utf8')).split('\n');
  assert.match(settings[line - 1], /adx_value: simple/);
  assert.match(text, /## Defects/);
  assert.match(text, /- Defect: https:\/\/tracker\.example\.com\/items\/101/);
});

// @test-kind security: the report for others masks what looks like a secret in the portal's own values
test('--report masks a value that looks like a secret', async (t) => {
  const secret = 'Zm9vYmFyMTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OT1A';
  const records = siteRecords().map((item) =>
    item.id === ID.reports ? { ...item, texts: { source: `<script>\nconst key = '${secret}';\n</script>` } } : item,
  );
  const template = entry({
    id: 'template',
    target: { webtemplate: ID.reports },
    expect: { file: 'before.html' },
    set: 'nothing',
  });
  const { command, root, write } = await project(t, [template], { options: { records } });
  await write('corrections/before.html', `<script>\nconst key = '${secret}';\n</script>`);
  const result = await command('--report', 'out.md');
  const text = await fs.readFile(path.join(root, 'out.md'), 'utf8').catch(() => '');
  assert.ok(!(text + result.stdout + result.stderr).includes(secret));
  assert.match(text, /const key = '•••';/, result.stderr);
});

test('--report does not write into the sources, over an input or as another kind of file', async (t) => {
  const { command } = await project(t, [quotes]);
  for (const [file, message] of Object.entries({
    'portal/report.md': /outside portal and solution sources/,
    'corrections/site.json': null,
    'report.txt': /must name a \.md or \.json file/,
  })) {
    const { status, stderr } = await command('--report', file);
    assert.equal(status, message ? 1 : 0, file);
    if (message) assert.match(stderr, message);
  }
});

test('the modes do not mix, and a site without corrections says so', async (t) => {
  const { command, catalogue } = await project(t, [quotes]);
  assert.match((await command('--check', '--report', 'a.md')).stderr, /not both/);
  assert.match((await command('--check', '--deployment-profile', 'dev')).stderr, /read every profile/);
  await catalogue({ corrections: undefined });
  const none = await command('--json');
  assert.equal(none.status, 1);
  assert.match(none.stdout + none.stderr, /no corrections/);
});

test('a defect of the source is corrected until the portal team fixes it, and then the correction retires itself', async (t) => {
  const broken = `const title = "{{ 'The "new" report' }}";`;
  const repaired = String.raw`const title = "{{ 'The "new" report' | replace: '"', '\"' }}";`;
  const recordsWith = (line) =>
    siteRecords().map((item) =>
      item.id === ID.reports ? { ...item, texts: { source: item.texts.source.replace(DEFECT, () => line) } } : item,
    );
  const { command, root, sourceDir, writePortal, onCleanup } = await project(
    t,
    [{ ...quotes, replace: [{ find: broken, with: repaired }] }],
    { mirage: { deploymentProfiles: undefined } },
  );
  await writePortal(recordsWith(broken));
  const visit = async () => {
    const app = await createSimulator({
      sourceDir,
      projectRoot: root,
      stateFile: path.join(root, 'state/state.json'),
      solutionRoots: [],
      corrections: resolveCorrections('corrections/site.yml', root),
      port: 0,
      watch: false,
    });
    onCleanup(() => app.close());
    const response = await fetch(app.url);
    const page = await response.text();
    const { corrections } = app.state({ summary: true }).status;
    await app.close();
    return { page, header: response.headers.get('x-sim-corrections'), corrections };
  };
  const corrected = await visit();
  const right = String.raw`const title = "The \"new\" report";`;
  assert.ok(corrected.page.includes(right), 'the title has its escapes');
  assert.equal(corrected.header, 'quotes');
  assert.equal(corrected.corrections.entries[0].status, 'applied');
  assert.equal((await command('--check')).status, 0);

  await writePortal(recordsWith(repaired));
  const fixed = await visit();
  assert.ok(fixed.page.includes(right));
  assert.equal(fixed.header, null);
  assert.equal(fixed.corrections.entries[0].status, 'not-needed');
  assert.deepEqual(fixed.corrections.applied, []);
  const check = await command('--check');
  assert.equal(check.status, 1);
  assert.match(check.stdout, /STALE quotes/);
});
