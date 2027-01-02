// @test-kind contract: a corrections file that is wrong, or could do more than it says, stops the start with the entry and the key (mirage/docs/corrections.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readCorrections, selectsProfile } from '../lib/corrections.mjs';
import { resolveCorrections } from '../lib/corrections-settings.mjs';
import { resolveDeploymentProfiles } from '../lib/deployment-profiles.mjs';
import { correctionsSite, entry, ID } from './support/corrections-site.mjs';

const snippet = { target: { contentsnippet: 'Site/SignIn/DialogEnabled' }, expect: 'false', set: 'true' };
const setting = (record) => ({ target: { sitesetting: record }, expect: 'a', set: 'b' });
const template = (replace) => ({ target: { webtemplate: 'Orders - Reports' }, replace });

async function reader(t) {
  const site = await correctionsSite(t);
  const profileConfig = resolveDeploymentProfiles(site.deploymentProfiles, site.root);
  const read = async (files = ['corrections/site.yml']) =>
    readCorrections(resolveCorrections(files, site.root), { profileConfig });
  return { ...site, read };
}

/** Each case is one entry, or a list of them, with the text its refusal must have. */
const refuses = (cases) => async (t) => {
  const site = await reader(t);
  for (const [title, given, message] of cases) {
    await site.writeCorrections([given].flat().map((item) => entry({ ...snippet, ...item })));
    await assert.rejects(site.read(), (error) => {
      assert.equal(error.code, 'InvalidCorrections', title);
      assert.match(error.message, message, title);
      return true;
    });
  }
};
const without = (key) => ({ [key]: undefined });

test(
  'an entry without its explanation is refused by id and key',
  refuses([
    ['no reason', without('reason'), /'sample' \(site\.yml\): needs a reason/],
    ['empty reason', { reason: '' }, /'sample'.*needs a reason/],
    ['no purpose', without('purpose'), /purpose must be matches-live, fixes-defect, local-only/],
    ['unknown purpose', { purpose: 'other' }, /purpose must be/],
    ['a defect without a link', without('defect'), /needs defect/],
    ['empty defect', { defect: '' }, /defect must be a text, a link or a number/],
    ['a claim about the live site without evidence', { purpose: 'matches-live' }, /needs evidence/],
  ]),
);

test(
  'an entry without a guard, with two changes or with none is refused',
  refuses([
    ['set without expect', { ...snippet, expect: undefined }, /set needs expect/],
    ['two changes', { active: true }, /needs exactly one of/],
    ['no change', { expect: undefined, set: undefined }, /needs exactly one of/],
    [
      'expect with replace',
      { ...template([{ find: 'a', with: 'b' }]), set: undefined },
      /expect does not go with replace/,
    ],
    ['an unknown key', { fields: 'x' }, /unknown key 'fields'/],
    [
      'a count of 0',
      { ...without('set'), expect: undefined, ...template([{ find: 'a', with: 'b', count: 0 }]) },
      /count must be/,
    ],
  ]),
);

test(
  'an entry must name one record',
  refuses([
    ['wildcard', { target: { contentsnippet: 'Site/*' } }, /a wildcard is not supported/],
    ['two tables', { target: { contentsnippet: 'a', webtemplate: 'b' } }, /exactly one table/],
    ['an unknown table', { target: { contentsnipet: 'a' } }, /unknown table 'contentsnipet'.*contentsnippet/],
    ['a language on a template', { target: { webtemplate: 'Main', language: 'en-US' } }, /target\.language/],
    ['the id of the record', { field: 'contentsnippetid' }, /cannot be the id/],
    ['statecode', { field: 'statecode' }, /use active/],
  ]),
);

// @test-kind security: a change of permissions, sign-in or Web API settings must say changesAccess
test(
  'an entry that changes access must say so',
  refuses([
    ['Web API setting', setting('Webapi/x_order/fields'), /'sample'.*changesAccess: true/],
    ['sign-in setting', setting('Authentication/Registration/Enabled'), /changesAccess: true/],
    [
      'table permission',
      { target: { tablepermission: 'Orders' }, field: 'read', expect: true, set: false },
      /changesAccess/,
    ],
    [
      'a rename to a Web API setting',
      { ...setting('Orders/Mode'), field: 'name', set: 'Webapi/x_order/enabled' },
      /changesAccess/,
    ],
  ]),
);

// @test-kind security: a setting named by its id is checked by the name of the record it finds
test('an access setting that is named by its id is refused when it is found', async (t) => {
  const { load } = await correctionsSite(t);
  const given = { target: { sitesetting: ID.fields }, expect: 'x_orderid,x_name', set: '*' };
  await assert.rejects(load([entry(given)]), /changes who may read or write/);
  const { row } = await load([entry({ ...given, changesAccess: true })]);
  assert.equal(row('sample').status, 'applied');
  assert.equal(row('sample').changesAccess, true);
});

// @test-kind security: a secret does not belong in a corrections file, and the refusal does not repeat it
test('a secret written into an entry is refused without repeating it', async (t) => {
  const site = await reader(t);
  const secret = 'Zm9vYmFyMTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OT1A';
  await site.writeCorrections([
    entry({ ...setting('Authentication/OpenIdConnect/Local/ClientSecret'), set: secret, changesAccess: true }),
  ]);
  await assert.rejects(site.read(), (error) => {
    assert.match(error.message, /holds a secret as text/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
});

// @test-kind security: a corrections file and the files it names stay in the folder of the configuration, also through links
test('files outside the folder of the configuration are refused, also through a link', async (t) => {
  const site = await reader(t);
  const other = await correctionsSite(t);
  const outside = await other.write('outside.txt', 'true');
  await site.writeCorrections([
    entry({ ...snippet, set: { file: path.relative(path.join(site.root, 'corrections'), outside) } }),
  ]);
  await assert.rejects(site.read(), /'sample'.*outside the folder of the configuration/);
  await fs.symlink(outside, path.join(site.root, 'corrections/linked.txt'));
  await site.writeCorrections([entry({ ...snippet, set: { file: 'linked.txt' } })]);
  await assert.rejects(site.read(), /'sample'.*outside the folder of the configuration/);
  await other.writeCorrections([entry(snippet)]);
  await fs.symlink(path.join(other.root, 'corrections/site.yml'), path.join(site.root, 'corrections/other.yml'));
  await assert.rejects(site.read(['corrections/other.yml']), /other\.yml is outside the folder/);
});

test('two entries that change one field are refused, also when they name the record in two ways', async (t) => {
  const site = await reader(t);
  const first = entry({ ...snippet, id: 'first' });
  await site.writeCorrections([first, entry({ ...snippet, id: 'second', set: 'maybe' })]);
  await assert.rejects(site.read(), /'second'.*conflicts with 'first': both change value/);
  await site.writeCorrections([first, entry({ ...snippet, id: 'first' })]);
  await assert.rejects(site.read(), /the id is used twice/);
  await assert.rejects(
    site.load([first, entry({ ...snippet, id: 'second', target: { contentsnippet: ID.dialog } })]),
    /'second'.*conflicts with 'first'/,
  );
  const perProfile = [
    entry({ ...snippet, id: 'on-dev', profiles: ['dev'] }),
    entry({ ...snippet, id: 'on-test', profiles: ['test'] }),
  ];
  await site.writeCorrections(perProfile);
  assert.equal((await site.read()).entries.length, 2, 'entries for different profiles do not meet');
});

test('a profile that the site does not have is refused with the ones it has', async (t) => {
  const site = await reader(t);
  await site.writeCorrections([entry({ ...snippet, profiles: ['tset'] })]);
  await assert.rejects(site.read(), /'sample'.*profiles names 'tset'.*test/);
  await site.writeCorrections([entry({ ...snippet, set: { profile: 'staging' } })]);
  await assert.rejects(site.read(), /'sample'.*takes a value from the profile 'staging'/);
});

test('a file that is no corrections file is refused with its name', async (t) => {
  const site = await reader(t);
  const cases = {
    'corrections: [': /site\.yml is not valid JSON or YAML/,
    'other: []': /site\.yml must be an object with the one key corrections/,
    'corrections: {}': /site\.yml needs a list under corrections/,
    'corrections: [{ purpose: local-only }]': /entry 1 needs an id/,
  };
  for (const [text, message] of Object.entries(cases)) {
    await site.write('corrections/site.yml', text);
    await assert.rejects(site.read(), message);
  }
  await assert.rejects(site.read(['corrections/none.yml']), /none\.yml cannot be read \(ENOENT\)/);
});

test('the setting takes one file or a list, and refuses anything else', () => {
  assert.deepEqual(resolveCorrections('a.yml', '/w').files, [path.resolve('/w', 'a.yml')]);
  assert.equal(resolveCorrections(['a.yml', 'b.json'], '/w').files.length, 2);
  for (const value of ['a.txt', [], ['a.yml', 'a.yml'], [1]]) assert.throws(() => resolveCorrections(value, '/w'));
});

test('several files are read in the order of the setting', async (t) => {
  const site = await reader(t);
  await site.writeCorrections([entry({ ...snippet, id: 'shared' })]);
  await site.writeCorrections([entry({ ...setting('Orders/Mode'), id: 'own' })], 'corrections/own.yml');
  const { entries, files, revisions } = await site.read(['corrections/own.yml', 'corrections/site.yml']);
  assert.deepEqual(
    entries.map(({ id }) => id),
    ['own', 'shared'],
  );
  assert.equal(files.length, 2);
  assert.equal(revisions.size, 2);
});

test('an entry applies to the profiles it names, and to every one without any', () => {
  const config = { profiles: { dev: {}, test: {} } };
  assert.equal(selectsProfile({ profiles: ['dev'] }, config, 'dev'), true);
  assert.equal(selectsProfile({ profiles: ['dev'] }, config, 'test'), false);
  assert.equal(selectsProfile({ profiles: ['dev'] }, config, null), false);
  assert.equal(selectsProfile({}, config, null), true);
});
