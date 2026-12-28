// @test-kind security: a damaged file of a record that protects something refuses the import instead of opening what it protects
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSimulator } from '../api.mjs';
import { importPortal } from '../fixtures.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RULE = 'page-rules/members.webpagerule.yml';
const rule = `adx_webpageaccesscontrolruleid: ${guid(30)}
adx_name: Members
adx_right: 2
adx_scope: 1
adx_webpageid: ${guid(20)}
adx_webpageaccesscontrolrule_webrole:
- ${guid(71)}
`;
const page = (n, partialUrl) => `adx_webpageid: ${guid(n)}
adx_name: ${partialUrl}
adx_partialurl: ${partialUrl}
adx_isroot: true
adx_copy: <p>Content of ${partialUrl}</p>
${n === 10 ? '' : `adx_parentpageid: ${guid(10)}\n`}`;
const SITE = {
  'website.yml': `adx_websiteid: ${guid(1)}\nadx_name: Contoso\n`,
  'webrole.yml': `- adx_name: Members\n  adx_webroleid: ${guid(71)}\n`,
  'web-pages/home/Home.webpage.yml': page(10, '/'),
  'web-pages/members/Members.webpage.yml': page(20, 'members'),
  [RULE]: rule,
  // The other rule keeps the kind in the portal: a damaged file is noticed by itself, not by a kind that is gone.
  'page-rules/home.webpagerule.yml': rule.replace(guid(30), guid(31)).replace(guid(20), guid(10)).replace('2', '1'),
};
const DAMAGE = {
  'conflict markers': (text) => `<<<<<<< HEAD\n${text}=======\n${text}>>>>>>> other\n`,
  'a tab': (text) => `${text}\tadx_description: x\n`,
  'no bytes': () => '',
  'only a comment': () => '# later\n',
  'a cut-off key': () => 'adx_webpageaccesscon',
};

async function folder(t, files) {
  const root = await fs.realpath(await makeTemporaryDirectory(path.join(os.tmpdir(), 'paqvilo-protective-')));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), text);
  };
  for (const [file, text] of Object.entries(files)) await write(file, text);
  return { root, write };
}
const refusal =
  (file, code = 'PORTAL_SOURCE_INVALID') =>
  (error) => {
    assert.equal(error.code, code);
    assert.equal(error.status, 409);
    assert.ok(error.message.includes(file), error.message);
    assert.doesNotMatch(error.message, /\n/);
    return true;
  };

test('a running portal keeps a page closed while its rule file is damaged, and reads the repaired file', async (t) => {
  const { root, write } = await folder(t, SITE);
  const app = await createSimulator({ sourceDir: root, watch: false });
  ownedFixture(t).add(() => app.close());
  const visit = async () => {
    const response = await fetch(`${app.url}/members/`, { redirect: 'manual' });
    return [response.status, (await response.text()).includes('Content of members')];
  };
  assert.deepEqual(await visit(), [302, false]);
  for (const [name, damage] of Object.entries(DAMAGE)) {
    await write(RULE, damage(rule));
    // To a running portal a file that was emptied just now is one that is still being written.
    const code = damage(rule) ? undefined : 'PORTAL_SOURCE_READ_FAILED';
    await assert.rejects(app.reload(), refusal(path.join(root, RULE), code), name);
    assert.deepEqual(await visit(), [302, false], name);
    await assert.rejects(createSimulator({ sourceDir: root, watch: false }), refusal(path.join(root, RULE)), name);
  }
  await write(RULE, rule.replace('adx_right: 2', 'adx_right: 1'));
  await app.reload();
  assert.deepEqual(await visit(), [200, true]);
});

test('every kind that protects something is refused, in one file per record and in a list', async (t) => {
  for (const [file, text] of [
    ['columnpermissionprofile.yml', `- adx_columnpermissionprofileid: ${guid(40)}\n  adx_name: Staff\n`],
    ['staff.columnpermission.yml', `adx_columnpermissionid: ${guid(41)}\nadx_name: Email\n`],
    ['publishingstate.yml', `- adx_publishingstateid: ${guid(42)}\n  adx_name: Draft\n  adx_isvisible: false\n`],
    ['websitelanguage.yml', `- adx_websitelanguageid: ${guid(43)}\n  adx_name: English\n`],
    // A site in the enhanced data model and one with short keys use the same files.
    ['webpagerule.yml', `- mspp_webpageaccesscontrolruleid: ${guid(44)}\n  mspp_webpageid: ${guid(20)}\n`],
    ['short.webpagerule.yml', `id: ${guid(45)}\nwebpageid: ${guid(20)}\n`],
  ]) {
    const { root, write } = await folder(t, { ...SITE, [file]: text });
    await importPortal(root);
    for (const damage of Object.values(DAMAGE)) {
      await write(file, damage(text));
      await assert.rejects(importPortal(root), refusal(path.join(root, file)), file);
    }
    // A list without records is a complete file.
    await write(file, '[]\n');
    await importPortal(root);
  }
});

test('a damaged file of another kind stays a finding, and an empty one is reported too', async (t) => {
  const { root, write } = await folder(t, { ...SITE, 'Search.sitesetting.yml': DAMAGE['a tab']('adx_name: Search\n') });
  await write('Footer.contentsnippet.yml', '');
  await write('web-files/notes.yml', '');
  const { diagnostics } = await importPortal(root);
  const found = (code) => diagnostics.filter((item) => item.code === code).map((item) => path.basename(item.file));
  assert.deepEqual(found('invalid-yaml'), ['Search.sitesetting.yml']);
  assert.deepEqual(found('empty-record-file'), ['Footer.contentsnippet.yml']);
});

test('several damaged files are named, and an incomplete rule without its page is reported', async (t) => {
  const { root, write } = await folder(t, SITE);
  // Cut off before the page ID, and inside it.
  const start = rule.indexOf('adx_webpageid');
  for (const [length, problem] of [
    [start, /names no web page/],
    [start + 'adx_webpageid: 00000000-0000'.length, /names the web page 00000000-0000, which the export does not hold/],
  ]) {
    await write(RULE, rule.slice(0, length));
    const { diagnostics } = await importPortal(root);
    const found = diagnostics.filter((item) => item.code === 'PAGE_RULE_WITHOUT_PAGE');
    assert.deepEqual(
      found.map(({ ruleId, file }) => [ruleId, file]),
      [[guid(30), path.join(root, RULE)]],
    );
    assert.match(found[0].message, problem);
  }
  await write(RULE, '');
  await write('page-rules/home.webpagerule.yml', '');
  await assert.rejects(importPortal(root), (error) => {
    for (const file of [RULE, 'page-rules/home.webpagerule.yml'])
      assert.ok(error.message.includes(path.join(root, file)), error.message);
    assert.equal(error.diagnostics.length, 2);
    return true;
  });
});

const component = (n, type, name, content) =>
  `<powerpagecomponent powerpagecomponentid="${guid(n)}"><content>${JSON.stringify(content)}</content><name>${name}</name>` +
  `<powerpagecomponenttype>${type}</powerpagecomponenttype><powerpagesiteid><powerpagesiteid>${guid(1)}</powerpagesiteid></powerpagesiteid></powerpagecomponent>\n`;
const componentFile = (n) => `powerpagecomponents/${guid(n)}/powerpagecomponent.xml`;

test('an unpacked Solution refuses the same damage, also when the type of the component is cut off', async (t) => {
  const languages = 'powerpagesitelanguages.xml';
  const { root, write } = await folder(t, {
    [componentFile(10)]: component(10, 2, 'Home', { isroot: true, partialurl: '/' }),
    [componentFile(30)]: component(30, 10, 'Members', { right: 2, webpageid: guid(10) }),
    [componentFile(50)]: component(50, 9, 'Search', { value: 'true' }),
  });
  await importPortal(root);
  const original = component(30, 10, 'Members', { right: 2, webpageid: guid(10) });
  for (const text of [
    DAMAGE['conflict markers'](original),
    original.replace('"right":2', '"right":'),
    original.slice(0, original.indexOf('<powerpagecomponenttype>') + 25),
    '',
  ]) {
    await write(componentFile(30), text);
    await assert.rejects(importPortal(root), refusal(path.join(root, componentFile(30))), text);
  }
  await write(componentFile(30), original);
  await write(languages, '<powerpagesitelanguages><powerpagesitelanguage>');
  await assert.rejects(importPortal(root), refusal(path.join(root, languages)));
  await fs.rm(path.join(root, languages));
  await write(componentFile(50), component(50, 9, 'Search', {}).replace('{}', '{broken'));
  const { diagnostics } = await importPortal(root);
  assert.ok(diagnostics.some((item) => item.code === 'invalid-enhanced-content'));
});
