// @test-kind contract: the examples of the guides work as they are written: their commands succeed and their settings select what the text says
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { smallPortal } from './helpers/small-portal.mjs';
import { createPortalRenderer } from '../mirage/lib/liquid.mjs';
import { correctionsSite } from '../mirage/test/support/corrections-site.mjs';
import { loadProjectConfig } from '../mirage/lib/project-config.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { hostedCli } from './helpers/cli-host.mjs';
import { ID, siteRecords } from '../mirage/test/support/corrections-site.mjs';
import { correctedSolution } from '../mirage/test/support/corrections-solution.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
const section = (text, heading) => text.slice(text.indexOf(`\n## ${heading}\n`) + 1).split('\n## ')[0];
const blocks = (text, language) =>
  [...text.matchAll(/^```(\w+)\n(.*?)^```/gms)].filter((match) => match[1] === language).map((match) => match[2]);

test('the data generate example runs with the pack next to it', { timeout: SCENARIO_HANG_GUARD_MS }, async (t) => {
  const { file, write, run } = smallPortal(t);
  fs.rmSync(file('portal'), { recursive: true });
  fs.rmSync(file('paqvilo.config.yml'));
  const text = section(read('mirage/docs/data-packs.md'), 'Generate data offline');
  write('pack/pack.mjs', blocks(text, 'js')[0]);
  const command = blocks(text, 'sh')[0]
    .split('\n')
    .find((line) => line.startsWith('paqvilo mirage data generate '));
  const generate = async (...more) => {
    const { status, stdout, stderr } = await run(...command.split(' ').slice(1), ...more);
    assert.equal(status, 0, stdout + stderr);
    return JSON.parse(stdout).rows.sample_item;
  };
  assert.deepEqual(await generate(), { added: 2, alreadyPresent: 0 });
  assert.deepEqual(await generate('--count', 'items=20'), { added: 18, alreadyPresent: 2 }, 'as the text says');
});

test('the corrections example applies, and its repaired script holds any title', async (t) => {
  const [settings, entries] = blocks(section(read('mirage/docs/corrections.md'), 'Example'), 'yaml').map((text) =>
    parse(text),
  );
  assert.equal(settings.sites.sample.mirage.corrections, 'corrections/site.yml');
  const site = await correctionsSite(t);
  const { row, portal } = await site.load(entries.corrections);
  assert.deepEqual(
    entries.corrections.map(({ id }) => [id, row(id).status]),
    [
      ['report-title-quotes', 'applied'],
      ['order-status-column', 'applied'],
      ['sign-in-dialog', 'not-selected'],
    ],
  );
  assert.equal(portal.settings['Webapi/x_order/fields'], 'x_orderid,x_name,x_status');
  const renderer = createPortalRenderer({ ...portal, pages: [] });
  const source = /const title.*/.exec(portal.templates['Orders - Reports'].source)[0];
  for (const title of ['Plain', 'The "new" one', String.raw`C:\new\"x"`, '</script><b>', "it's & more"]) {
    const script = await renderer.renderString(source, { report: { x_title: title } });
    assert.doesNotMatch(script, /<\/script/, title);
    assert.equal(vm.runInNewContext(`${script} title`), title);
  }
});

test('the Functions companion example keeps the log that its text reads the address from', async (t) => {
  const text = section(read('mirage/docs/azure-functions.md'), 'Run it with Mirage');
  const { write } = smallPortal(t);
  const example = parse(blocks(text, 'yaml')[0]);
  const project = await loadProjectConfig(
    write('mirage.project.yml', { version: 2, runtime: { kind: 'dataverse-api' }, ...example }),
  );
  const [service] = project.companionServices;
  assert.equal(service.logFile, true);
  assert.ok(text.includes(`\`.paqvilo/mirage/companions/${service.name}.log\``));
  const [, line] = /`(Functions host ready at )http/.exec(text);
  assert.ok(read('mirage/functions-host.mjs').includes(line), 'the host prints this line');
});

test('each catalogue example with a portal has an environment, which every command selects one of', () => {
  let checked = 0;
  for (const file of fs.globSync(['docs/*.md', 'mirage/docs/*.md'], { cwd: root }))
    for (const block of blocks(read(file), 'yaml').filter((text) => /^sites:/m.test(text)))
      for (const [name, site] of Object.entries(parse(block).sites)) {
        if (!site.source && site.mirage?.runtime) continue;
        checked++;
        assert.ok(Object.keys(site.environments ?? {}).length, `${file}: site ${name}`);
      }
  assert.ok(checked > 5, `${checked} sites checked`);
});

test('every correction of the guide applies to a site that has what its text describes', async (t) => {
  const recordId = (digit) => `0000000${digit}-3333-4333-8333-333333333333`;
  const added = (kind, id, name, fields = {}, texts = {}) => ({ kind, id, name, fields, texts });
  const records = siteRecords().map((record) =>
    record.id === ID.permission
      ? { ...record, fields: { ...record.fields, entitypermission_webrole: [recordId(1), recordId(2)] } }
      : record,
  );
  const service = '<script>\n// service: start\nconst service = "https://dev.example.com";\n// service: end\n</script>';
  records.push(
    added('webrole', recordId(1), 'Order Readers'),
    added('webrole', recordId(2), 'Order Editors'),
    added('webtemplate', recordId(3), 'Orders - Export', {}, { source: service }),
  );
  const mailVariables = Object.fromEntries(
    ['x_OrderMail', 'x_ReportMail'].map((name) => [
      `solution/environmentvariabledefinitions/${name}/environmentvariabledefinition.xml`,
      `<environmentvariabledefinition schemaname="${name}"><displayname default="${name}"/><type>100000000</type><defaultvalue>yes</defaultvalue></environmentvariabledefinition>`,
    ]),
  );
  const site = await correctedSolution(t, {
    records,
    files: { 'profiles/dev.yml': { adx_contentsnippet: [] }, ...mailVariables },
  });
  const examples = blocks(read('mirage/docs/corrections.md'), 'yaml').filter((text) => /^corrections:/m.test(text));
  const files = [];
  for (const text of examples) {
    const [, file] = /^# (corrections\/\S+\.yml)$/m.exec(text);
    await site.write(file, text);
    files.push(file);
  }
  assert.deepEqual(files, [
    'corrections/site.yml',
    'corrections/hosted-only.yml',
    'corrections/orders.yml',
    'corrections/solution.yml',
    'corrections/mail.yml',
    'corrections/order-settings.yml',
    'corrections/own-styles.yml',
  ]);
  const application = { appId: recordId(4), displayName: 'Order functions', roles: ['System Administrator'] };
  await site.catalogue({ corrections: files, dataverse: { applications: [application] } });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PAQVILO|GIT)_/.test(key)));
  const { status, stdout, stderr } = await hostedCli(['mirage', 'corrections', '--check', '--json'], {
    cwd: site.root,
    env,
    signal: t.signal,
  });
  assert.equal(status, 0, stdout + stderr);
  const { entries } = JSON.parse(stdout);
  assert.equal(entries.length, 22);
  const waiting = entries.filter(({ appliedFor }) => !appliedFor.length);
  assert.deepEqual(
    waiting.map(({ id, pending }) => [id, pending]),
    [
      ['pat-edits-orders', true],
      ['own-styles', undefined],
    ],
    JSON.stringify(entries, null, 1),
  );
});
