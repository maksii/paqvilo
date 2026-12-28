// Messages that compare a stored lookup with an id find rows written through the ordinary Web API create, which stores a
// lookup as a reference, as well as rows a message or an import stored with the plain id.
// @test-kind contract: Paqvilo's own message handlers over both stored forms of a lookup; the platform has one form
import test from 'node:test';
import assert from 'node:assert/strict';
import { contractModuleFixture } from './contract-module-fixture.mjs';
import { EXTENSION } from '../lib/dataverse-misc-messages.mjs';

const ENGLISH = 'aaaaaaaa-0000-4000-8000-000000000001';
const GERMAN = 'aaaaaaaa-0000-4000-8000-000000000002';
const TYPE = (name) => ({ '@odata.type': `Microsoft.Dynamics.CRM.${name}` });

async function setup(t) {
  const fixture = await contractModuleFixture(t, { extension: EXTENSION });
  const { request, store } = fixture;
  const send = async (method, path, body) => {
    const response = await request(method, path, body);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const create = async (set, columns) => {
    const answer = await send('POST', `/${set}`, columns);
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return answer.body;
  };
  await store.transact(() => {
    (store.state.tables.languagelocale ??= []).push(
      { languagelocaleid: ENGLISH, name: 'English', code: 'en' },
      { languagelocaleid: GERMAN, name: 'German', code: 'de' },
    );
  });
  return { ...fixture, send, create };
}
const languageBind = (id) => ({ 'languagelocaleid@odata.bind': `/languagelocale(${id})` });
const article = (language, columns = {}) => ({
  title: 'Guide',
  islatestversion: true,
  isprimary: true,
  majorversionnumber: 1,
  minorversionnumber: 0,
  ...(language ? languageBind(language) : {}),
  ...columns,
});
const source = (id) => ({ ...TYPE('knowledgearticle'), knowledgearticleid: id });

test('SearchByTitleKbArticle finds an article whose subject was bound on create', async (t) => {
  const { send, create } = await setup(t);
  const subject = (await create('subjects', { title: 'Printers' })).subjectid;
  const other = (await create('subjects', { title: 'Screens' })).subjectid;
  await create('kbarticles', {
    title: 'Printer help',
    statecode: 1,
    statuscode: 1,
    'subjectid@odata.bind': `/subjects(${subject})`,
  });
  const search = async (id) =>
    (
      await send(
        'GET',
        `/kbarticles/Microsoft.Dynamics.CRM.SearchByTitleKbArticle(SearchText=@s,UseInflection=@u,Subject=@x)?@s='Printer'&@u=false&@x=${encodeURIComponent(JSON.stringify({ ...TYPE('subject'), subjectid: id }))}`,
      )
    ).body.value.length;
  assert.equal(await search(subject), 1);
  assert.equal(await search(other), 0);
});

test('an article is not translated into its own language, and a new version leaves one latest version per language', async (t) => {
  const { send, create, store } = await setup(t);
  const english = (await create('knowledgearticles', article(ENGLISH))).knowledgearticleid;
  const translate = (language) =>
    send('POST', '/CreateKnowledgeArticleTranslation', {
      Source: source(english),
      Language: { ...TYPE('languagelocale'), languagelocaleid: language },
      IsMajor: false,
    });
  const own = await translate(ENGLISH);
  assert.equal(own.status, 400);
  assert.equal(own.body.error.code, '0x80061403');
  // One German article is written as a row bound to its root, the other languages' rows below hold plain ids.
  await create(
    'knowledgearticles',
    article(GERMAN, {
      title: 'Anleitung',
      isprimary: false,
      'RootArticleId@odata.bind': `/knowledgearticles(${english})`,
    }),
  );
  const again = await translate(GERMAN);
  assert.equal(again.body.error.code, '0x80061403');
  const version = await send('POST', '/CreateKnowledgeArticleVersion', { Source: source(english), IsMajor: true });
  assert.equal(version.status, 200);
  const latest = (language) =>
    store.state.tables.knowledgearticle
      .filter((row) => (row.languagelocaleid?.id ?? row.languagelocaleid) === language && row.islatestversion)
      .map((row) => [row.title, row.majorversionnumber]);
  assert.deepEqual(latest(ENGLISH), [['Guide', 2]]);
  assert.deepEqual(latest(GERMAN), [['Anleitung', 1]]);
});

test('a new version clears only the rows of its language when the root is stored as a plain id', async (t) => {
  const { send, create, store } = await setup(t);
  const english = (await create('knowledgearticles', article(ENGLISH))).knowledgearticleid;
  const german = await send('POST', '/CreateKnowledgeArticleTranslation', {
    Source: source(english),
    Language: { ...TYPE('languagelocale'), languagelocaleid: GERMAN },
    IsMajor: false,
  });
  assert.equal(german.status, 200);
  const plain = (await create('knowledgearticles', article(null, { title: 'No language' }))).knowledgearticleid;
  await store.transact(() => {
    store.state.tables.knowledgearticle.find((row) => row.knowledgearticleid === plain).rootarticleid = english;
  });
  assert.equal(
    (await send('POST', '/CreateKnowledgeArticleVersion', { Source: source(english), IsMajor: true })).status,
    200,
  );
  assert.deepEqual(
    store.state.tables.knowledgearticle.map((row) => [row.majorversionnumber, row.islatestversion]),
    [
      [1, false],
      [1, true],
      [1, true],
      [2, true],
    ],
  );
});
