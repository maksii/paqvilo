// @test-kind contract: a guided edit changes the setting it names and keeps every other setting, comment and line of the file.
import { makeTemporaryDirectory, ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { configDocument } from '../lense/setup/config-edit.mjs';
import { SetupStore } from '../lense/setup/store.mjs';

const CATALOGUE = 'paqvilo.config.yml';
const PERSONAL = 'paqvilo.config.local.yml';
const set = (at, value) => ({ op: 'set', path: at, value });
const setYaml = (at, yaml) => ({ op: 'set', path: at, yaml });
const remove = (at) => ({ op: 'delete', path: at });
const dataOf = (text) => YAML.parse(text, { merge: true });

/** A setup session over the given files, with a guided save that answers the written text. */
async function session(t, files, options = {}) {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-setup-edit-'));
  ownedFixture(t).remove(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(directory, name), text);
  const project = options.project && path.join(directory, options.project);
  const store = new SetupStore({ directory, project, processEnv: {} });
  const read = (name) => fs.readFile(path.join(directory, name), 'utf8');
  return {
    directory,
    store,
    read,
    async save(operations, { layer = 'shared', file = options.project ?? CATALOGUE } = {}) {
      const { revision } = await store.files();
      const answer = await store.save({ revision, layer, operations });
      return { answer, text: await read(file) };
    },
  };
}
/** The lines of `after` that are not in `before`, and the other way round. */
function changedLines(before, after) {
  const [left, right] = [before.split('\n'), after.split('\n')];
  return { gone: left.filter((line) => !right.includes(line)), added: right.filter((line) => !left.includes(line)) };
}

const MERGED = `defaultSite: customer
sites:
  customer: &portal
    source: customer
    environments: { dev: https://customer.contoso.com }
    mirage:
      port: 8787 # registered redirect
      solutionRoots: [core, extensions]
      dataverse: { enabled: true, port: 8790 }
  partner:
    # as the customer portal
    <<: *portal
    source: partner
`;

test('an edit below a merge key keeps what the site inherits', async (t) => {
  const { save } = await session(t, { [CATALOGUE]: MERGED });
  const { answer, text } = await save([set(['sites', 'partner', 'mirage', 'port'], 8788)]);
  const { sites } = dataOf(text);
  assert.deepEqual(sites.partner.mirage, { ...sites.customer.mirage, port: 8788 });
  assert.equal(sites.customer.mirage.port, 8787);
  assert.equal(sites.partner.source, 'partner');
  assert.equal(answer.sharedChanges, undefined);
  const { gone } = changedLines(MERGED, text);
  assert.deepEqual(gone, [], 'the text around the edit stays');
});

test('removing a setting that a merge key supplies removes it for this site only', async (t) => {
  const { save } = await session(t, { [CATALOGUE]: MERGED });
  const { text } = await save([remove(['sites', 'partner', 'mirage'])]);
  const { sites } = dataOf(text);
  assert.equal(Object.hasOwn(sites.partner, 'mirage'), false);
  assert.deepEqual(sites.partner, { environments: sites.customer.environments, source: 'partner' });
  assert.equal(sites.customer.mirage.port, 8787);
});

test('an edit through an alias changes its own copy, and an edit of the anchored part names what changes with it', async (t) => {
  const { save } = await session(t, {
    [CATALOGUE]: `sites:
  web:
    source: web
    mirage: &preview
      port: 0
      preset: demo
  shop:
    source: shop
    mirage: *preview # as web
`,
  });
  const anchored = await save([set(['sites', 'web', 'mirage', 'preset'], 'full')]);
  assert.equal(dataOf(anchored.text).sites.shop.mirage.preset, 'full');
  assert.deepEqual(anchored.answer.sharedChanges, ['sites.shop.mirage.preset']);
  const own = await save([set(['sites', 'shop', 'mirage', 'port'], 8788)]);
  const { sites } = dataOf(own.text);
  assert.deepEqual(sites.shop.mirage, { port: 8788, preset: 'full' });
  assert.deepEqual(sites.web.mirage, { port: 0, preset: 'full' });
  assert.match(own.text, /# as web/);
  assert.equal(own.answer.sharedChanges, undefined);
});

test('removing or replacing an anchored part leaves its other users their settings', async (t) => {
  for (const edit of [remove(['sites', 'customer']), set(['sites', 'customer'], { source: 'new', environments: {} })]) {
    const { save } = await session(t, { [CATALOGUE]: MERGED });
    const { text } = await save([set(['defaultSite'], 'partner'), edit]);
    assert.deepEqual(dataOf(text).sites.partner, { ...dataOf(MERGED).sites.partner }, edit.op);
  }
});

for (const [name, evidence] of Object.entries({
  folded: '>-\n      Captured on\n      two accounts.',
  plain: 'Captured on\n      two accounts.',
  'literal that starts with a comment sign': '|\n      # Captured\n      on two accounts.',
  quoted: '"Captured on\n      two accounts."',
}))
  test(`a list without extra indentation accepts edits beside a multi-line value: ${name}`, async (t) => {
    const file = 'mirage.project.yml';
    const source = `version: 2
port: 1
portals:
- id: web
  source: .
  observed:
    evidence: ${evidence}
    loginPath: /signin
`;
    const { save } = await session(t, { [file]: source }, { project: file });
    const { text } = await save([set(['port'], 2)]);
    assert.equal(text, source.replace('port: 1', 'port: 2'));
  });

test('a block text with an indentation indicator keeps its content in a file with four spaces', async (t) => {
  const file = 'mirage.project.yml';
  const source = `version: 2
port: 1
portals:
    - id: web
      source: .
      observed:
          evidence: |4
                  Captured
              on two accounts.
`;
  const { save } = await session(t, { [file]: source }, { project: file });
  const { text } = await save([set(['port'], 2)]);
  assert.deepEqual(dataOf(text), { ...dataOf(source), port: 2 });
});

test('an anchored setting without a value can be filled; its aliases stay empty', async (t) => {
  const { save } = await session(t, {
    [CATALOGUE]: 'sites:\n  web:\n    source: .\n    mirage: &later\n  shop:\n    source: .\n    mirage: *later\n',
  });
  const { text } = await save([set(['sites', 'web', 'mirage', 'port'], 0)]);
  assert.deepEqual(dataOf(text).sites, {
    web: { source: '.', mirage: { port: 0 } },
    shop: { source: '.', mirage: null },
  });
});

test('files and settings without a value are empty, not invalid', async (t) => {
  const shared =
    'sites:\n  web:\n    source: .\n    environments: { dev: https://web.contoso.com }\n    mirage: # later\n';
  for (const personal of ['', '# port: 1\n', '---\n# nothing yet\n']) {
    const { store, save } = await session(t, { [CATALOGUE]: shared, [PERSONAL]: personal });
    const snapshot = await store.snapshot();
    assert.equal(snapshot.sites.length, 1, JSON.stringify(personal));
    assert.equal(
      snapshot.findings.some((item) => /mapping/.test(item.message)),
      false,
    );
    const local = await save([set(['sites', 'web', 'mirage', 'port'], 8790)], { layer: 'personal', file: PERSONAL });
    assert.equal(dataOf(local.text).sites.web.mirage.port, 8790);
    for (const comment of personal.match(/#.*/g) ?? []) assert.ok(local.text.includes(comment), comment);
    const { text } = await save([set(['sites', 'web', 'mirage', 'port'], 8789)]);
    assert.equal(dataOf(text).sites.web.mirage.port, 8789);
    assert.match(text, /mirage:\s+# later\n/);
  }
});

test('a configuration saved as UTF-16 is refused by name', () => {
  const text = Buffer.from('\uFEFF{"version":1}', 'utf16le').toString('utf8');
  assert.throws(() => configDocument(text, 'Shared configuration'), {
    status: 400,
    message: 'Shared configuration is saved as UTF-16. Save it as UTF-8.',
  });
  assert.deepEqual(configDocument('\uFEFF{"version":1}', 'Shared configuration').raw, { version: 1 });
});

test('a template fills a settings file that holds comments only', async (t) => {
  const { store, read } = await session(t, { [CATALOGUE]: '# Contoso portals\r\n' });
  const before = await store.snapshot();
  assert.equal(before.layers.shared.exists, false);
  assert.ok(before.findings.some((item) => item.code === 'missing-config'));
  await store.save({ revision: before.revision, layer: 'shared', template: 'power-pages', values: { id: 'web' } });
  const text = await read(CATALOGUE);
  assert.ok(text.startsWith('# Contoso portals\r\n'));
  assert.equal(/[^\r]\n/.test(text), false, 'one kind of line ending');
  assert.ok(dataOf(text).sites.web);
});

test('a number or a truth value as a name is the entry of that name', async (t) => {
  const source = `sites:
  2024: # yearly event
    source: .
    environments:
      1: https://event.contoso.com # REAL DATA
`;
  const { save } = await session(t, { [CATALOGUE]: source });
  const { text } = await save([
    set(['sites', '2024', 'mirage', 'port'], 0),
    set(['sites', '2024', 'environments', '1', 'caution'], true),
  ]);
  assert.deepEqual(dataOf(text).sites, {
    2024: {
      source: '.',
      environments: { 1: { url: 'https://event.contoso.com', caution: true } },
      mirage: { port: 0 },
    },
  });
  assert.match(text, /2024:\s+# yearly event\n/);
  assert.match(text, /# REAL DATA/);
  assert.equal(text.match(/2024/g).length, 1);
});

test('two entries that differ only in quotation marks refuse the edit and leave the file', async (t) => {
  const source = 'sites:\n  2024: { source: a }\n  "2024": { source: b }\n';
  const { save, read } = await session(t, { [CATALOGUE]: source });
  await assert.rejects(save([set(['sites', '2024', 'startPath'], '/x')]), /two entries named 2024/);
  assert.equal(await read(CATALOGUE), source);
});

test('edits keep the comment of a value and of the list items that stay', async (t) => {
  const source = `sites:
  web:
    source: .
    environments: { dev: https://web.contoso.com }
    mirage:
      port: 1 # fixed: registered redirect
      solutionRoots:
        # tables first
        - core # shared
        # then the portal
        - portal # ours
`;
  const { save } = await session(t, { [CATALOGUE]: source });
  const { text } = await save([
    set(['sites', 'web', 'mirage', 'port'], 2),
    set(['sites', 'web', 'mirage', 'solutionRoots'], ['portal', 'core', 'extra']),
  ]);
  assert.match(text, /port: 2 # fixed: registered redirect/);
  assert.match(text, /# then the portal\n\s+- portal # ours\n\s+# tables first\n\s+- core # shared\n\s+- extra\n/);
});

test('a changed list entry keeps the comments of the entry with the same leading setting', async (t) => {
  const source = `sites:
  web:
    source: .
    routes:
      - url: /a # first
        file: ./a.js
      - url: /b # second
        file: ./b.js # built
`;
  const { save } = await session(t, { [CATALOGUE]: source });
  const { text } = await save([
    set(
      ['sites', 'web', 'routes'],
      [
        { file: './b2.js', url: '/b' },
        { url: '/c', file: './c.js' },
        { url: '/a', file: './a.js' },
      ],
    ),
  ]);
  assert.match(text, /- file: \.\/b2\.js # built\n\s+url: \/b # second\n/);
  assert.match(text, /- url: \/c\n\s+file: \.\/c\.js\n\s+- url: \/a # first\n/);
});

test('a YAML field keeps the comments typed with it', async (t) => {
  const { save } = await session(t, { [CATALOGUE]: 'sites:\n  web:\n    source: .\n    mirage: { port: 0 }\n' });
  const yaml = '# tables first\n- core\n# then the portal\n- portal # ours\n';
  const { text } = await save([setYaml(['sites', 'web', 'mirage', 'solutionRoots'], yaml)]);
  assert.deepEqual(dataOf(text).sites.web.mirage.solutionRoots, ['core', 'portal']);
  for (const comment of ['# tables first', '# then the portal', '# ours']) assert.ok(text.includes(comment), comment);
});

test('an edit keeps the indentation, line endings and byte order mark of the file', async (t) => {
  const lines = `\uFEFFsites:
    web:
        source: .
        environments:
            dev: 'https://web.contoso.com'
        mirage:
            port: 1
            solutionRoots:
                - core
                - portal
        description: >-
            Two lines
            of text.
`;
  for (const source of [lines, lines.replaceAll('\n', '\r\n')]) {
    const { save } = await session(t, { [CATALOGUE]: source.replace(/ {8}description[^]*/, '') });
    const { text } = await save([set(['sites', 'web', 'mirage', 'port'], 2)]);
    assert.equal(text, source.replace(/ {8}description[^]*/, '').replace('port: 1', 'port: 2'));
  }
});

test('the ignore rules a save adds use the line endings of the ignore file', async (t) => {
  const { save, read } = await session(t, {
    [CATALOGUE]: 'sites:\n  web: { source: . }\n',
    '.gitignore': 'node_modules/\r\ndist/\r\n',
  });
  await save([set(['sites', 'web', 'startPath'], '/x')]);
  const ignores = await read('.gitignore');
  assert.match(ignores, /\/\.paqvilo\/\r\n/);
  assert.equal(/[^\r]\n/.test(ignores), false);
});

test('a JSON project keeps its indentation and line endings', async (t) => {
  const file = 'mirage.project.json';
  const text = JSON.stringify({ version: 2, port: 1, runtime: { kind: 'dataverse-api' } }, null, '\t') + '\n';
  const source = text.replaceAll('\n', '\r\n');
  const { save } = await session(t, { [file]: source }, { project: file });
  assert.equal((await save([set(['port'], 2)])).text, source.replace('"port": 1', '"port": 2'));
});

test('a setting below a single value is refused in plain words', async (t) => {
  const source = 'sites:\n  web:\n    source: .\n    startPath: /\n';
  const { save, read } = await session(t, { [CATALOGUE]: source });
  await assert.rejects(
    save([set(['sites', 'web', 'startPath', 'x'], 1)]),
    /sites\.web\.startPath holds a single value.*Settings file/,
  );
  assert.equal(await read(CATALOGUE), source);
});
