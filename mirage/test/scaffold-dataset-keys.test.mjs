// @test-kind contract: `data scaffold` and a start give every table the same primary key in either order, and two stated keys that differ are refused in both (mirage/docs/data-packs.md, "The primary key of a table")
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { scaffoldDataCommand } from '../lib/data-generation.mjs';
import { scaffoldData } from '../lib/scaffold-data.mjs';
import { datasetSequence } from './support/dataset-sequence.mjs';
import { recordId } from './support/hosted-site.mjs';

// A link table whose key is not `<table>id`, two tables that the Solution exports whole, and one that it exports without a key.
const LINK = 'x_itemgroups';
const LINK_KEY = 'x_itemgroupid';
const PARTIAL = 'x_shelf';
const TABLES = ['x_item', 'x_group', LINK, PARTIAL];
const ROWS = 2;

const attribute = (name, type, extra = '') =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><LogicalName>${name}</LogicalName>${extra}</attribute>`;
const NAME = attribute('x_name', 'nvarchar', '<RequiredLevel>required</RequiredLevel>');
const entity = (name, attributes) =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><attributes>${attributes}</attributes></entity></EntityInfo></Entity>`;
const solution = (link = '') =>
  `<ImportExportXml><Entities>${[
    entity('x_item', attribute('x_itemid', 'primarykey') + NAME),
    entity('x_group', attribute('x_groupid', 'primarykey') + NAME),
    entity(PARTIAL, NAME),
    link,
  ].join(
    '',
  )}</Entities><EntityRelationships><EntityRelationship Name="x_item_group"><EntityRelationshipType>ManyToMany</EntityRelationshipType><FirstEntityName>x_item</FirstEntityName><SecondEntityName>x_group</SecondEntityName><IntersectEntityName>${LINK}</IntersectEntityName></EntityRelationship></EntityRelationships></ImportExportXml>`;
const TEMPLATE = `{% fetchxml rows %}<fetch><entity name="x_item"><link-entity name="${LINK}" from="x_itemid" to="x_itemid" intersect="true"><link-entity name="x_group" from="x_groupid" to="x_groupid"/></link-entity></entity></fetch>{% endfetchxml %}{% fetchxml shelves %}<fetch><entity name="${PARTIAL}"/></fetch>{% endfetchxml %}`;

const linkRow = (key = LINK_KEY) => ({ [key]: recordId(1), x_itemid: recordId(2), x_groupid: recordId(3) });
const captured = (linkKey = LINK_KEY) => ({
  mappings: {
    [LINK]: { entitySet: 'x_itemgroupset', idColumn: linkKey },
    x_item: { entitySet: 'x_items', idColumn: 'x_itemid' },
  },
  tables: { [LINK]: [linkRow(linkKey)], x_item: [{ x_itemid: recordId(2), x_name: 'Captured' }] },
});
const SCAFFOLD = 'scaffold';
const START = 'start';
const ORDERS = [
  [SCAFFOLD, START],
  [START, SCAFFOLD, START],
];

/** Runs the steps on a new state. Answers the tables at the end and the last scaffold report. */
async function run(t, steps, { own, link, file = true } = {}) {
  const sequence = await datasetSequence(t, { d: { own } }, { others: TABLES });
  const { root } = sequence;
  const source = path.join(root, 'portal');
  const template = path.join(source, 'web-templates', 'links');
  await fs.mkdir(template, { recursive: true });
  await fs.writeFile(
    path.join(template, 'Links.webtemplate.yml'),
    `adx_webtemplateid: ${recordId(900)}\nadx_name: Links\n`,
  );
  await fs.writeFile(path.join(template, 'Links.webtemplate.source.html'), TEMPLATE);
  const solutionRoots = [path.join(root, 'solution.xml')];
  await fs.writeFile(solutionRoots[0], solution(link));
  const state = path.join(root, 'state.json');
  const result = {};
  for (const step of steps)
    if (step === START) await sequence.start(own ? [{ id: 'd', file }] : [], { solutionRoots });
    else {
      const before = await fs.readFile(state, 'utf8').catch(() => null);
      try {
        result.scaffold = await scaffoldDataCommand({ state, source, solutionRoots, rowsPerTable: ROWS });
      } catch (error) {
        assert.equal(await fs.readFile(state, 'utf8').catch(() => null), before, 'a refused scaffold writes nothing');
        throw error;
      }
    }
  // Mappings name the files of the Solution, and each run has a folder of its own.
  const tables = JSON.parse(JSON.stringify(sequence.kept.others).replaceAll(root, ''));
  return { ...result, tables };
}
const refused =
  (...texts) =>
  (error) => {
    assert.equal(error.code, 'DATASET_KEY_CONFLICT', error.message);
    for (const text of texts) assert.ok(error.message.includes(text), `${text} in: ${error.message}`);
    return true;
  };

for (const file of [true, false])
  test(`a scaffold before or after the first start gives the same state with ${file ? 'a captured file' : 'a pack dataset'}`, async (t) => {
    const results = [];
    for (const steps of [...ORDERS, [SCAFFOLD, START, SCAFFOLD, START]])
      results.push(await run(t, steps, { own: captured(), file }));
    for (const { tables, scaffold } of results) {
      assert.deepEqual(tables, results[0].tables);
      assert.deepEqual(scaffold.report.linkTablesWithoutKey, [LINK]);
    }
    const { tables } = results[0];
    assert.equal(tables[LINK].mapping.idColumn, LINK_KEY);
    assert.deepEqual(tables[LINK].rows, [linkRow()], 'the scaffold adds no rows by a guessed key');
    assert.equal(tables.x_item.mapping.idColumn, 'x_itemid');
    assert.equal(tables.x_item.rows.length, ROWS + 1);
    assert.equal(tables.x_group.rows.length, ROWS);
    for (const name of ['x_item', 'x_group', PARTIAL])
      assert.ok(
        tables[name].rows.every((row) => row[`${name}id`]),
        name,
      );
  });

test('an ordinary table whose key no Solution states still gets rows, by `<table>id`', async (t) => {
  for (const steps of ORDERS) {
    const { tables } = await run(t, steps);
    assert.equal(tables[PARTIAL].mapping.idColumn, `${PARTIAL}id`);
    assert.equal(tables[PARTIAL].rows.length, ROWS);
    assert.deepEqual(tables[LINK].rows, []);
  }
});

test('a link table whose key the Solution states gets rows by that key', async (t) => {
  const link = entity(LINK, attribute(LINK_KEY, 'primarykey'));
  for (const steps of ORDERS) {
    const { tables, scaffold } = await run(t, steps, { own: captured(), link });
    assert.deepEqual(scaffold.report.linkTablesWithoutKey, []);
    assert.equal(tables[LINK].rows.length, ROWS + 1);
    assert.ok(tables[LINK].rows.every((row) => row[LINK_KEY]));
  }
  for (const steps of ORDERS)
    await assert.rejects(
      run(t, steps, { own: captured('x_otherid'), link }),
      refused(LINK, `'${LINK_KEY}'`, "'x_otherid'"),
    );
});

test('a dataset with another key than the scaffolded rows of an ordinary table is refused in either order', async (t) => {
  const own = {
    mappings: { [PARTIAL]: { entitySet: 'x_shelves', idColumn: 'x_otherid' } },
    tables: { [PARTIAL]: [{ x_otherid: recordId(4), x_name: 'Captured' }] },
  };
  for (const steps of ORDERS)
    await assert.rejects(run(t, steps, { own }), refused(PARTIAL, `'${PARTIAL}id'`, "'x_otherid'", "the dataset 'd'"));
});

// @test-kind contract: a scaffolded link row names a generated row on each side (mirage/docs/data-packs.md, "Generate data offline")
test('rows of a link table link the generated rows of its two tables, and there are none without both', () => {
  const plain = (name) => ({
    logicalName: name,
    primaryIdAttribute: `${name}id`,
    primaryIdSource: 'solution',
    attributes: {},
  });
  const scaffold = (named, [entity2, attribute1, attribute2], profile = 'smoke') => {
    const schema = {
      tables: {
        x_item: plain('x_item'),
        x_group: plain('x_group'),
        [LINK]: { ...plain(LINK), primaryIdAttribute: LINK_KEY, isIntersect: true },
      },
      relationships: {
        x_link: { type: 'many-to-many', intersectEntity: LINK, entity1: 'x_item', entity2, attribute1, attribute2 },
      },
      targets: {},
    };
    const source = [LINK, ...named].map((name) => `<entity name="${name}"/>`).join('');
    return scaffoldData({ portal: { templates: { a: { source } } }, schema, profile, rowsPerTable: 3 }).tables;
  };
  const ids = (rows, column) => rows.map((row) => row[column]);
  const both = ['x_group', 'x_itemid', 'x_groupid'];
  for (const profile of ['smoke', 'dev']) {
    const tables = scaffold(['x_item', 'x_group'], both, profile);
    assert.deepEqual(ids(tables[LINK], 'x_itemid'), ids(tables.x_item, 'x_itemid'));
    assert.deepEqual(ids(tables[LINK], 'x_groupid'), ids(tables.x_group, 'x_groupid'));
    assert.equal(new Set(ids(tables[LINK], LINK_KEY)).size, 3);
  }
  for (const named of [['x_item'], ['x_group'], []]) assert.deepEqual(scaffold(named, both)[LINK], []);
  // A table that is related to itself: each row to the next one, none to itself.
  const self = scaffold(['x_item'], ['x_item', 'x_itemidone', 'x_itemidtwo']);
  const items = ids(self.x_item, 'x_itemid');
  assert.deepEqual(
    self[LINK].map((row) => [row.x_itemidone, row.x_itemidtwo]),
    [items.slice(0, 2), items.slice(1)],
  );
});
