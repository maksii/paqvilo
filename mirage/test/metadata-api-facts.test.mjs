// @test-kind contract: what the metadata API created or changed stays when the Solutions are imported again
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { zipOf } from '../lib/dataverse-solutions.mjs';
import {
  SOLUTION_FILES,
  admin,
  organization as callOrganization,
  solutionProject,
} from './support/solution-project.mjs';
import { grant, joinedViewSite } from './support/joined-view-site.mjs';

const TYPE = 'Microsoft.Dynamics.CRM.';
const MINUTE = 60_000;
const attribute = (name, type) =>
  `<attribute PhysicalName="${name}"><Type>${type}</Type><Name>${name}</Name><LogicalName>${name}</LogicalName></attribute>`;
const table = (name, attributes, keys = '') =>
  `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"><LocalizedNames><LocalizedName description="Source name" languagecode="1033"/><LocalizedName description="Quellname" languagecode="1031"/></LocalizedNames><attributes>${attributes}</attributes><EntitySetName>${name}s</EntitySetName>${keys}</entity></EntityInfo></Entity>`;
const nameKey = (column) =>
  `<EntityKeys><EntityKey Name="new_NameKey"><LogicalName>new_namekey</LogicalName><EntityKeyAttributes><AttributeName>${column}</AttributeName></EntityKeyAttributes></EntityKey></EntityKeys>`;
const itemColumns = (...names) =>
  names.reduce((all, name) => all + attribute(name, 'nvarchar'), attribute('new_itemid', 'primarykey'));
const FILES = {
  'portal/website.yml': 'adx_name: Contoso\nadx_websiteid: 11111111-1111-4111-8111-111111111111\n',
  ...SOLUTION_FILES,
  // One table of the Solution alone, and one the platform has too.
  'solution/Entities/new_item/Entity.xml': table('new_item', itemColumns('new_name'), nameKey('new_name')),
  'solution/Entities/account/Entity.xml': table('account', attribute('new_rank', 'nvarchar')),
};
const SOURCE_TABLES = ['new_item', 'account'];
// A preset with its own mapping of a Solution table.
const PACK = {
  id: 'invented',
  name: 'Invented',
  description: 'Invented rows',
  matches: () => true,
  presets: () => ({
    mapped: {
      name: 'Mapped',
      description: 'Maps an item',
      mappings: {
        new_item: { entitySet: 'new_items', idColumn: 'new_itemid', userConfigured: true, relationships: {} },
      },
      tables: { new_item: [] },
    },
  }),
};

async function project(t) {
  const site = await solutionProject(t, FILES);
  const time = { ahead: 0 };
  const start = (standalone, options = {}) =>
    site.start({ standalone, clock: () => Date.now() + time.ahead, ...options });
  const written = async () => (await fs.stat(site.stateFile, { bigint: true })).mtimeNs;
  return { ...site, time, start, written };
}

async function organization(...call) {
  const { status, json } = await callOrganization(...call);
  assert.ok(status < 300, `${call[1]} ${call[2]}: ${JSON.stringify(json)}`);
  return json;
}

const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
const definition = (name) => `EntityDefinitions(LogicalName='${name}')`;
const textColumn = (SchemaName, rest = {}) => ({
  '@odata.type': `${TYPE}StringAttributeMetadata`,
  SchemaName,
  MaxLength: 20,
  DisplayName: label(SchemaName),
  ...rest,
});
const flagColumn = {
  '@odata.type': `${TYPE}BooleanAttributeMetadata`,
  SchemaName: 'new_Flag',
  DefaultValue: true,
  DisplayName: label('Flag'),
  OptionSet: { TrueOption: { Value: 1, Label: label('Yes') }, FalseOption: { Value: 0, Label: label('No') } },
};
const tableLabelFile = (name, text, { property = 'DisplayName', language = 1033 } = {}) =>
  zipOf([
    {
      name: 'CrmFieldTranslations.xml',
      data: Buffer.from(
        `<CrmFieldTranslations><LocLabels><LocLabel ObjectType="table" Name="${name}" Property="${property}" languagecode="${language}" description="${text}" /></LocLabels></CrmFieldTranslations>`,
      ),
    },
  ]).toString('base64');

async function changeColumns(sim, time) {
  for (const name of SOURCE_TABLES) {
    await organization(sim, 'POST', `${definition(name)}/Attributes`, textColumn('new_Later'));
    await organization(sim, 'POST', `${definition(name)}/Attributes`, flagColumn);
  }
  time.ahead += MINUTE;
  for (const name of SOURCE_TABLES)
    await organization(
      sim,
      'PUT',
      `${definition(name)}/Attributes(LogicalName='new_later')`,
      textColumn('new_Later', { LogicalName: 'new_later', MaxLength: 30 }),
    );
  await organization(sim, 'POST', 'GlobalOptionSetDefinitions', {
    '@odata.type': `${TYPE}OptionSetMetadata`,
    Name: 'new_choice',
    DisplayName: label('Choice'),
    OptionSetType: 'Picklist',
    IsGlobal: true,
    Options: [{ Value: 1, Label: label('One') }],
  });
  await organization(sim, 'POST', 'InsertOptionValue', { OptionSetName: 'new_choice', Value: 2, Label: label('Two') });
  await organization(sim, 'POST', 'ImportFieldTranslation', { TranslationFile: tableLabelFile('new_item', 'Article') });
  await organization(sim, 'POST', 'DeactivateEntityKey', NAME_KEY);
}

const NAME_KEY = { EntityLogicalName: 'new_item', EntityKeyLogicalName: 'new_namekey' };
const nameKeyOf = (sim) => organization(sim, 'GET', `${definition('new_item')}/Keys(LogicalName='new_namekey')`);

const itemAccounts = {
  '@odata.type': `${TYPE}ManyToManyRelationshipMetadata`,
  SchemaName: 'new_item_account',
  Entity1LogicalName: 'new_item',
  Entity2LogicalName: 'account',
  IntersectEntityName: 'new_item_account',
};

async function createTables(sim) {
  await organization(sim, 'POST', 'EntityDefinitions', {
    '@odata.type': `${TYPE}EntityMetadata`,
    SchemaName: 'new_Made',
    DisplayName: label('Made'),
    DisplayCollectionName: label('Mades'),
    OwnershipType: 'UserOwned',
    IsActivity: false,
    HasActivities: false,
    HasNotes: false,
    Attributes: [textColumn('new_Name', { IsPrimaryName: true })],
  });
  await organization(sim, 'POST', `${definition('new_made')}/Attributes`, textColumn('new_Code'));
  await organization(sim, 'POST', `${definition('new_made')}/Keys`, {
    '@odata.type': `${TYPE}EntityKeyMetadata`,
    SchemaName: 'new_CodeKey',
    DisplayName: label('Code'),
    KeyAttributes: ['new_code'],
  });
  for (const name of SOURCE_TABLES) {
    await organization(sim, 'POST', 'RelationshipDefinitions', {
      '@odata.type': `${TYPE}OneToManyRelationshipMetadata`,
      SchemaName: `new_${name}_made`,
      ReferencedEntity: name,
      ReferencingEntity: 'new_made',
      Lookup: {
        '@odata.type': `${TYPE}LookupAttributeMetadata`,
        SchemaName: `new_${name}Ref`,
        DisplayName: label(name),
      },
    });
  }
  await organization(sim, 'POST', 'RelationshipDefinitions', itemAccounts);
}

const expand = '$expand=Attributes,Keys,OneToManyRelationships,ManyToOneRelationships,ManyToManyRelationships';
async function definitions(sim, names) {
  const answers = {};
  for (const name of names) answers[name] = await organization(sim, 'GET', `${definition(name)}?${expand}`);
  answers.choices = await organization(sim, 'GET', 'GlobalOptionSetDefinitions');
  // Another start answers from another port.
  return JSON.parse(JSON.stringify(answers), (key, value) => (key === '@odata.context' ? undefined : value));
}
// The columns, keys, labels and choices, without the relationships of the tables the API created.
const columnsOf = ({ choices, ...tables }) => ({
  choices,
  ...Object.fromEntries(
    SOURCE_TABLES.map((name) => [
      name,
      { label: tables[name].DisplayName, columns: tables[name].Attributes, keys: tables[name].Keys },
    ]),
  ),
});
const defaultsOf = (sim) => SOURCE_TABLES.map((name) => sim.store.state.mappings[name].recordDefaults);

// The stamps of the columns and the translated label of a table.
const factsOf = (sim) =>
  JSON.parse(JSON.stringify(SOURCE_TABLES.map((name) => sim.store.state.mappings[name].dataverseMetadata)));

function assertStamped(answers, time) {
  for (const name of SOURCE_TABLES) {
    const column = answers[name].Attributes.find(({ LogicalName }) => LogicalName === 'new_later');
    assert.equal(column.IntroducedVersion, '1.0');
    assert.deepEqual([column.IsValidForForm, column.IsValidForGrid], [true, true]);
    assert.ok(Date.parse(column.CreatedOn) <= Date.now(), column.CreatedOn);
    assert.ok(Date.parse(column.ModifiedOn) - Date.parse(column.CreatedOn) >= time.ahead - 1000, column.ModifiedOn);
  }
}

const NAMES = [...SOURCE_TABLES, 'new_made'];
const PORTAL_STEPS = {
  reload: (sim) => admin(sim, 'POST', '/reload'),
  variables: (sim) => admin(sim, 'PATCH', '/environment/variables', { values: { x_url: 'https://contoso.example' } }),
  preset: (sim) => sim.applyPreset('empty-local'),
  import: async (sim) => admin(sim, 'POST', '/state/import', await admin(sim, 'GET', '/state/export')),
};
const STANDALONE_STEPS = { reload: (sim) => sim.reload(), variables: PORTAL_STEPS.variables };

for (const [standalone, steps] of [
  [false, PORTAL_STEPS],
  [true, STANDALONE_STEPS],
]) {
  const host = standalone ? 'standalone' : 'portal';

  // Every step has a project of its own: the first import after a change is the one that lost it.
  for (const step of [...Object.keys(steps), 'restart'])
    test(`${host}: ${step} keeps the facts of what the metadata API made`, async (t) => {
      const site = await project(t);
      let sim = await site.start(standalone);
      await changeColumns(sim, site.time);
      await createTables(sim);
      const before = await definitions(sim, NAMES);
      const defaults = defaultsOf(sim);
      const facts = factsOf(sim);
      assert.deepEqual(facts[0].labels, { DisplayName: { 1033: 'Article' } });
      assertStamped(before, site.time);
      assert.equal(before.new_item.Keys[0].EntityKeyIndexStatus, 'Failed');
      if (step === 'restart') {
        await sim.close();
        sim = await site.start(standalone);
      } else await steps[step](sim);
      assert.deepEqual(await definitions(sim, NAMES), before);
      assert.deepEqual(defaultsOf(sim), defaults);
      assert.deepEqual(factsOf(sim), facts);
      // From here on unchanged sources cause no write.
      await sim.reload();
      const saved = await site.written();
      await sim.reload();
      assert.equal(await site.written(), saved);
      assert.deepEqual(await definitions(sim, NAMES), before);
    });

  test(`${host}: a changed source keeps the facts, and a table it no longer defines too`, async (t) => {
    const site = await project(t);
    const sim = await site.start(standalone, { watch: true });
    await changeColumns(sim, site.time);
    await createTables(sim);
    const before = await definitions(sim, NAMES);
    const reloaded = async (done) => {
      for (let attempt = 0; !done() && attempt < 400; attempt++) await new Promise((next) => setTimeout(next, 25));
      assert.ok(done(), 'the edit was reloaded');
    };
    const stamped = (answers, name) =>
      answers[name].Attributes.filter(({ LogicalName }) => ['new_later', 'new_flag'].includes(LogicalName));
    await site.write({
      'solution/Entities/new_item/Entity.xml': table('new_item', itemColumns('new_name', 'new_more')),
    });
    await reloaded(() => sim.store.state.mappings.new_item.fieldMetadata?.new_more);
    const edited = await definitions(sim, NAMES);
    assert.deepEqual(stamped(edited, 'new_item'), stamped(before, 'new_item'));
    assert.deepEqual(edited.new_item.ManyToManyRelationships, before.new_item.ManyToManyRelationships);

    await fs.rm(path.join(site.root, 'solution/Entities/account'), { recursive: true });
    await reloaded(() => !sim.store.state.mappings.account.metadataSources);
    const removed = await definitions(sim, NAMES);
    assert.deepEqual(stamped(removed, 'account'), stamped(before, 'account'));
    const custom = (answers) =>
      ['OneToManyRelationships', 'ManyToManyRelationships'].flatMap((kind) =>
        answers.account[kind].filter(({ SchemaName }) => ['new_account_made', 'new_item_account'].includes(SchemaName)),
      );
    assert.equal(custom(before).length, 2);
    assert.deepEqual(custom(removed), custom(before));
  });

  test(`${host}: a deleted column leaves no facts, and one made again has its own`, async (t) => {
    const site = await project(t);
    const sim = await site.start(standalone);
    const columns = `${definition('new_item')}/Attributes`;
    const read = () => organization(sim, 'GET', `${columns}(LogicalName='new_later')`);
    await organization(sim, 'POST', columns, textColumn('new_Later'));
    const first = await read();
    await organization(sim, 'DELETE', `${columns}(LogicalName='new_later')`);
    await sim.reload();
    assert.equal(sim.store.state.dataverse.tableFacts.new_item, undefined);
    assert.equal(sim.store.state.mappings.new_item.dataverseMetadata?.attributes?.new_later, undefined);
    site.time.ahead += MINUTE;
    await organization(sim, 'POST', columns, textColumn('new_Later'));
    const second = await read();
    assert.ok(Date.parse(second.CreatedOn) > Date.parse(first.CreatedOn));
    await sim.reload();
    assert.deepEqual(await read(), second);
  });

  test(`${host}: a column added to a standard table has a number of its own, never used again`, async (t) => {
    const site = await project(t);
    let sim = await site.start(standalone);
    const columns = `${definition('account')}/Attributes`;
    const numbers = async () => {
      const { value } = await organization(sim, 'GET', `${columns}?$select=LogicalName,ColumnNumber`);
      return Object.fromEntries(
        value
          .filter(({ LogicalName }) => LogicalName.startsWith('new_'))
          .map(({ LogicalName, ColumnNumber }) => [LogicalName, ColumnNumber]),
      );
    };
    const source = (...names) =>
      site.write({
        'solution/Entities/account/Entity.xml': table(
          'account',
          names.map((name) => attribute(name, 'nvarchar')).join(''),
        ),
      });
    const file = { '@odata.type': `${TYPE}FileAttributeMetadata`, SchemaName: 'new_File', DisplayName: label('File') };
    assert.deepEqual(await numbers(), { new_rank: 10_001 });
    await organization(sim, 'POST', columns, textColumn('new_One'));
    await organization(sim, 'POST', columns, file);
    await organization(sim, 'DELETE', `${columns}(LogicalName='new_one')`);
    await organization(sim, 'POST', columns, textColumn('new_One'));
    const created = { new_file: 10_004, new_file_name: null, new_one: 10_005 };
    assert.deepEqual(await numbers(), { ...created, new_rank: 10_001 });
    // A column that the source takes away and brings back keeps its number.
    await source('new_level');
    await sim.reload();
    assert.deepEqual(await numbers(), { ...created, new_level: 10_006 });
    await source('new_level', 'new_rank');
    await sim.reload();
    const all = { ...created, new_level: 10_006, new_rank: 10_001 };
    assert.deepEqual(await numbers(), all);
    const written = await site.written();
    await sim.reload();
    assert.equal(await site.written(), written);
    await sim.close();
    sim = await site.start(standalone);
    assert.deepEqual(await numbers(), all);
    if (!standalone) {
      await admin(sim, 'POST', '/reset');
      assert.deepEqual(await numbers(), all);
    }
  });

  test(`${host}: the description that a Solution gives a table and its columns is served and translated`, async (t) => {
    const site = await project(t);
    const text = (words) => `<Descriptions><Description description="${words}" languagecode="1033"/></Descriptions>`;
    const described = table(
      'new_item',
      itemColumns('new_name') +
        attribute('new_doc', 'file').replace('</attribute>', `${text('The document')}</attribute>`),
    ).replace('<attributes>', `${text('What is stored')}<attributes>`);
    await site.write({ 'solution/Entities/new_item/Entity.xml': described });
    const sim = await site.start(standalone);
    const read = async (route) =>
      (await organization(sim, 'GET', definition('new_item') + route)).Description.LocalizedLabels.map(
        ({ LanguageCode, Label }) => [LanguageCode, Label],
      );
    assert.deepEqual(await read(''), [[1033, 'What is stored']]);
    assert.deepEqual(await read("/Attributes(LogicalName='new_doc')"), [[1033, 'The document']]);
    for (const [language, words] of [
      [1031, 'Was gespeichert ist'],
      [1033, 'Changed'],
    ])
      await organization(sim, 'POST', 'ImportFieldTranslation', {
        TranslationFile: tableLabelFile('new_item', words, { property: 'Description', language }),
      });
    await sim.reload();
    assert.deepEqual(await read(''), [
      [1031, 'Was gespeichert ist'],
      [1033, 'Changed'],
    ]);
  });

  test(`${host}: a lookup changed twice goes with its relationships and can be made again`, async (t) => {
    const site = await project(t);
    const sim = await site.start(standalone);
    await createTables(sim);
    await organization(sim, 'POST', 'EntityDefinitions', {
      '@odata.type': `${TYPE}EntityMetadata`,
      SchemaName: 'new_Log',
      DisplayName: label('Log'),
      DisplayCollectionName: label('Logs'),
      OwnershipType: 'UserOwned',
      TableType: 'Elastic',
      IsActivity: false,
      HasActivities: false,
      HasNotes: false,
      Attributes: [textColumn('new_Name', { IsPrimaryName: true })],
    });
    const lookup = {
      '@odata.type': `${TYPE}LookupAttributeMetadata`,
      SchemaName: 'new_Ref',
      LogicalName: 'new_ref',
      DisplayName: label('Reference'),
    };
    const relationship = (target) => ({
      '@odata.type': `${TYPE}OneToManyRelationshipMetadata`,
      SchemaName: `new_made_${target}`,
      ReferencedEntity: target,
      ReferencingEntity: 'new_made',
    });
    const toMany = (action, targets) => () =>
      organization(sim, 'POST', action, {
        OneToManyRelationships: targets.map((target) => relationship(target)),
        Lookup: lookup,
      });
    const toOne = (target) => () =>
      organization(sim, 'POST', 'RelationshipDefinitions', { ...relationship(target), Lookup: lookup });
    const column = `${definition('new_made')}/Attributes(LogicalName='new_ref')`;
    const relationshipOf = (target) => `RelationshipDefinitions(SchemaName='new_made_${target}')`;
    const statuses = (routes) =>
      Promise.all(routes.map(async (route) => (await callOrganization(sim, 'GET', route)).status));
    for (const [targets, create] of [
      [['new_item'], toOne('new_item')],
      [['new_log'], toOne('new_log')],
      [['account', 'contact'], toMany('CreateCustomerRelationships', ['account', 'contact'])],
      [['new_item', 'account'], toMany('CreatePolymorphicLookupAttribute', ['new_item', 'account'])],
    ]) {
      const routes = [column, column.replace('new_ref', 'new_refpid'), ...targets.map(relationshipOf)];
      const change = async () => {
        await create();
        for (const text of ['Once', 'Twice'])
          await organization(sim, 'PUT', column, { ...lookup, DisplayName: label(text) });
      };
      await change();
      await organization(sim, 'DELETE', relationshipOf(targets[0]));
      await sim.reload();
      if (targets.length > 1) {
        assert.deepEqual((await organization(sim, 'GET', column)).Targets, targets.slice(1));
        await organization(sim, 'DELETE', column);
      }
      assert.deepEqual(
        await statuses(routes),
        routes.map(() => 404),
        targets.join(),
      );
      await change();
      await organization(sim, 'DELETE', column);
      assert.deepEqual(
        await statuses(routes),
        routes.map(() => 404),
        targets.join(),
      );
    }
  });

  // @test-kind observation: columns made, changed and deleted on account in a developer organization, 2026-12-24, three runs (numbers, versions of the named solution, members that a PUT changes)
  test(`${host}: a column added to account is described and numbered like the organization's`, async (t) => {
    const site = await project(t);
    const sim = await site.start(standalone);
    await organization(sim, 'POST', 'publishers', {
      publisherid: '44444444-4444-4444-8444-444444444444',
      uniquename: 'contoso',
      friendlyname: 'Contoso',
      customizationprefix: 'new',
      customizationoptionvalueprefix: 10_000,
    });
    await organization(sim, 'POST', 'solutions', {
      uniquename: 'new_parts',
      friendlyname: 'Parts',
      version: '2.3.4.5',
      'publisherid@odata.bind': '/publishers(44444444-4444-4444-8444-444444444444)',
    });
    const columns = `${definition('account')}/Attributes`;
    const read = (name) => organization(sim, 'GET', `${columns}(LogicalName='${name}')/${TYPE}StringAttributeMetadata`);
    await organization(sim, 'POST', columns, textColumn('new_One', { MaxLength: 100 }), {
      'MSCRM.SolutionUniqueName': 'new_parts',
    });
    const first = await read('new_one');
    assert.deepEqual(
      [first.IntroducedVersion, first.ColumnNumber, first.DatabaseLength, first.Settings, first.FormulaDefinition],
      ['2.3.4.5', 10_002, 200, [], ''],
    );
    const { '@odata.context': _context, ...body } = first;
    for (const [MaxLength, changes] of [
      [150, { MaxLength: 150, DatabaseLength: 300 }],
      [150, {}],
    ]) {
      const before = await read('new_one');
      site.time.ahead += MINUTE;
      const type = `#${TYPE}StringAttributeMetadata`;
      await organization(sim, 'PUT', `${columns}(LogicalName='new_one')`, { ...body, '@odata.type': type, MaxLength });
      const after = await read('new_one');
      assert.ok(after.ModifiedOn > before.ModifiedOn);
      assert.deepEqual(after, { ...before, ...changes, ModifiedOn: after.ModifiedOn });
    }
    // The lower one, the highest one, the same name again.
    const steps = [
      ['new_one', 'new_Two', 10_003],
      ['new_two', 'new_Three', 10_004],
      ['new_three', 'new_Three', 10_005],
    ];
    for (const [gone, SchemaName, number] of steps) {
      await organization(sim, 'DELETE', `${columns}(LogicalName='${gone}')`);
      await organization(sim, 'POST', columns, textColumn(SchemaName));
      const { ColumnNumber, IntroducedVersion } = await read(SchemaName.toLowerCase());
      assert.deepEqual([ColumnNumber, IntroducedVersion], [number, '1.0']);
    }
  });

  // @test-kind observation: PUT of the labels of a standard table (base language 1033, 1031 provisioned) in a developer organization, 2026-12-24, two runs with 61 equal answers
  test(`${host}: a PUT of a standard table changes its labels by the rules of the organization`, async (t) => {
    const site = await project(t);
    const labels = (tag, item, text) =>
      `<${tag}><${item} description="${text}" languagecode="1033"/><${item} description="${text} DE" languagecode="1031"/></${tag}>`;
    await site.write({
      'solution/Entities/fax/Entity.xml': table('fax', '').replace(
        /<LocalizedNames>.*<\/LocalizedNames>/,
        labels('LocalizedNames', 'LocalizedName', 'Fax') + labels('Descriptions', 'Description', 'About'),
      ),
    });
    const sim = await site.start(standalone);
    const read = async () => {
      const { '@odata.context': _context, ...answer } = await organization(sim, 'GET', definition('fax'));
      return answer;
    };
    const textsOf = ({ LocalizedLabels }) =>
      Object.fromEntries(LocalizedLabels.map(({ LanguageCode, Label }) => [LanguageCode, Label]));
    const original = await read();
    assert.equal(original.IsManaged, true);
    const labelsOf = (texts) => ({
      LocalizedLabels: Object.entries(texts).map(([code, Label]) => ({ Label, LanguageCode: Number(code) })),
    });
    let last = original;
    for (const [merge, sent, name, description] of [
      [true, { 1031: 'DE' }, ['DE', 'DE'], ['About', 'DE']],
      [true, { 1033: 'EN' }, ['EN', 'DE'], ['EN', 'DE']],
      [true, { 1036: 'FR' }, ['FR', 'DE'], ['EN', 'DE']],
      [false, { 1031: 'DE2', 1033: 'EN2' }, ['EN2', 'DE2'], ['EN2', 'DE2']],
      [false, { 1033: 'EN3' }, ['EN3', 'Fax DE'], ['EN3', 'About DE']],
      [false, { 1031: 'DE3' }, ['DE3', 'DE3'], ['EN3', 'DE3']],
      [false, { 1033: 'EN4', 1036: 'FR4' }, ['EN4', 'Fax DE'], ['EN4', 'About DE']],
      [false, { 1036: 'FR5' }, ['FR5', 'Fax DE'], ['EN4', 'About DE']],
    ]) {
      const change = { DisplayName: labelsOf(sent), Description: labelsOf(sent) };
      const headers = merge ? { 'MSCRM.MergeLabels': 'true' } : {};
      await organization(sim, 'PUT', definition('fax'), { ...last, ...change }, headers);
      const answer = await read();
      const expected = ([base, german]) => ({ 1031: german, 1033: base });
      assert.deepEqual(textsOf(answer.DisplayName), expected(name), JSON.stringify(sent));
      assert.deepEqual(textsOf(answer.Description), expected(description), JSON.stringify(sent));
      assert.equal(answer.DisplayName.UserLocalizedLabel.Label, name[0]);
      assert.deepEqual(
        { ...answer, DisplayName: null, Description: null },
        { ...last, DisplayName: null, Description: null },
      );
      last = answer;
    }
    await sim.reload();
    assert.deepEqual(await read(), last);
    await organization(sim, 'PUT', definition('fax'), original);
    assert.deepEqual(await read(), original);
    // Fax has notes (live list-bg-enhanced c-look entities, 2026-12-25, two runs).
    assert.equal(original.HasNotes, true);
    const refused = await callOrganization(sim, 'PUT', definition('fax'), { ...original, HasNotes: false });
    assert.equal(refused.status, 400);
  });

  test(`${host}: a state saved by an earlier version keeps the facts its mappings still have`, async (t) => {
    const site = await project(t);
    let sim = await site.start(standalone);
    await changeColumns(sim, site.time);
    const before = await definitions(sim, SOURCE_TABLES);
    // An earlier version kept them on the mapping alone.
    await sim.store.transact(() => {
      delete sim.store.state.dataverse.tableFacts;
    });
    await sim.close();
    sim = await site.start(standalone);
    const after = await definitions(sim, SOURCE_TABLES);
    for (const name of SOURCE_TABLES) assert.deepEqual(after[name].Attributes, before[name].Attributes);
    assert.deepEqual(after.new_item.Keys, before.new_item.Keys);
  });

  test(`${host}: the message filters of an N:N relationship come and go with it`, async (t) => {
    const site = await project(t);
    const sim = await site.start(standalone);
    const filters = () =>
      organization(sim, 'GET', "sdkmessagefilters?$filter=primaryobjecttypecode eq 'new_item_account'").then(
        ({ value }) => value,
      );
    assert.deepEqual(await filters(), []);
    await organization(sim, 'POST', 'RelationshipDefinitions', itemAccounts);
    const created = await filters();
    assert.equal(created.length, 1);
    const saved = await site.written();
    await sim.reload();
    assert.deepEqual(await filters(), created);
    assert.equal(await site.written(), saved, 'the first reload of unchanged sources writes nothing');
    await organization(sim, 'DELETE', "RelationshipDefinitions(SchemaName='new_item_account')");
    assert.deepEqual(await filters(), []);
  });

  test(`${host}: a translated table label replaces the source's one of its language`, async (t) => {
    const site = await project(t);
    const sim = await site.start(standalone);
    const translate = (...file) =>
      organization(sim, 'POST', 'ImportFieldTranslation', { TranslationFile: tableLabelFile(...file) });
    const id = '33333333-3333-4333-8333-333333333333';
    await organization(sim, 'POST', 'accounts', { name: 'Contoso', accountid: id });
    await organization(sim, 'POST', 'annotations', {
      annotationid: id,
      'objectid_account@odata.bind': `/accounts(${id})`,
    });
    const labelsOf = async (name) => {
      const { DisplayName, DisplayCollectionName } = await organization(sim, 'GET', definition(name));
      return {
        names: Object.fromEntries(DisplayName.LocalizedLabels.map(({ LanguageCode, Label }) => [LanguageCode, Label])),
        name: DisplayName.UserLocalizedLabel.Label,
        collection: DisplayCollectionName.UserLocalizedLabel.Label,
      };
    };
    const names = { 1031: 'Quellname', 1033: 'Source name' };
    for (const name of SOURCE_TABLES) {
      const { collection } = await labelsOf(name);
      // Another language adds a label and leaves the others.
      await translate(name, 'Nom', { language: 1036 });
      assert.deepEqual(await labelsOf(name), { names: { ...names, 1036: 'Nom' }, name: 'Source name', collection });
      await translate(name, 'Article');
      await translate(name, 'Articles', { property: 'DisplayCollectionName' });
      const translated = { names: { ...names, 1033: 'Article', 1036: 'Nom' }, name: 'Article', collection: 'Articles' };
      assert.deepEqual(await labelsOf(name), translated);
      await sim.reload();
      assert.deepEqual(await labelsOf(name), translated);
    }
    const note = await organization(sim, 'GET', `annotations(${id})?$select=objecttypecode`, undefined, {
      prefer: 'odata.include-annotations="*"',
    });
    assert.equal(note['objecttypecode@OData.Community.Display.V1.FormattedValue'], 'Article');
  });

  test(`${host}: a key that is active again, or that the source changes, does not stay deactivated`, async (t) => {
    const site = await project(t);
    const sim = await site.start(standalone);
    await organization(sim, 'POST', 'new_items', { new_name: 'One' });
    const byKey = async () => (await callOrganization(sim, 'GET', "new_items(new_name='One')")).status;
    await organization(sim, 'POST', 'DeactivateEntityKey', NAME_KEY);
    await sim.reload();
    assert.equal(await byKey(), 400);
    await organization(sim, 'POST', 'ReactivateEntityKey', NAME_KEY);
    // The index job of the key runs on its own.
    let active = await nameKeyOf(sim);
    const done = () => active.EntityKeyIndexStatus === 'Active' && !active.AsyncJob.startsWith('00000000-');
    for (let attempt = 0; !done() && attempt < 400; attempt++) {
      await new Promise((next) => setTimeout(next, 25));
      active = await nameKeyOf(sim);
    }
    assert.ok(done(), JSON.stringify(active));
    await sim.reload();
    assert.deepEqual(await nameKeyOf(sim), active);
    assert.equal(await byKey(), 200);

    await organization(sim, 'POST', 'DeactivateEntityKey', NAME_KEY);
    const file = 'solution/Entities/new_item/Entity.xml';
    for (const column of ['new_more', 'new_name']) {
      await site.write({ [file]: table('new_item', itemColumns('new_name', 'new_more'), nameKey(column)) });
      await sim.reload();
      const { KeyAttributes, EntityKeyIndexStatus } = await nameKeyOf(sim);
      assert.deepEqual([KeyAttributes, EntityKeyIndexStatus], [[column], 'Active']);
    }
  });
}

for (const without of [false, true])
  test(`portal: ${without ? 'an import without mappings' : 'a reset'} keeps the facts of the columns, labels and choices it keeps`, async (t) => {
    const site = await project(t);
    const sim = await site.start(false);
    await changeColumns(sim, site.time);
    const before = await definitions(sim, SOURCE_TABLES);
    const defaults = defaultsOf(sim);
    const facts = factsOf(sim);
    assert.deepEqual(facts[0].labels, { DisplayName: { 1033: 'Article' } });
    if (without) {
      const { mappings: _mappings, ...state } = await admin(sim, 'GET', '/state/export');
      await admin(sim, 'POST', '/state/import', state);
    } else await admin(sim, 'POST', '/reset');
    const after = await definitions(sim, SOURCE_TABLES);
    assertStamped(after, site.time);
    assert.deepEqual(columnsOf(after), columnsOf(before));
    assert.deepEqual(defaultsOf(sim), defaults);
    assert.deepEqual(factsOf(sim), facts);
  });

test('portal: a preset that maps a Solution table itself keeps the facts and relationships of the metadata API', async (t) => {
  const site = await project(t);
  const sim = await site.start(false, { packs: [PACK] });
  await changeColumns(sim, site.time);
  await createTables(sim);
  const before = sim.store.snapshot().mappings.new_item;
  await sim.applyPreset('mapped');
  const after = sim.store.snapshot().mappings.new_item;
  assert.equal(after.userConfigured, true);
  assert.deepEqual(after.relationships, before.relationships);
  assert.deepEqual(after.dataverseMetadata.attributes, before.dataverseMetadata.attributes);
});

test('a relationship that the Solution now defines replaces the one the metadata API made', async (t) => {
  const site = await project(t);
  const sim = await site.start(true);
  await createTables(sim);
  await site.write({
    'solution/Other/Relationships.xml':
      '<EntityRelationships><EntityRelationship Name="new_item_account"><EntityRelationshipType>ManyToMany</EntityRelationshipType><FirstEntityName>new_item</FirstEntityName><SecondEntityName>account</SecondEntityName><IntersectEntityName>new_item_account</IntersectEntityName></EntityRelationship></EntityRelationships>',
  });
  await sim.reload();
  const { value } = await organization(sim, 'GET', `${definition('new_item')}/ManyToManyRelationships`);
  assert.equal(value.filter(({ SchemaName }) => SchemaName === 'new_item_account').length, 1);
});

// @test-kind observation: column metadata of contact in hosted entity-grid-data answers (platform columns 1, 18, 26, 76, 78 of version 5.0.0.0, dated 1900-01-01; one column of a solution above 10000)
test('a portal list describes the columns of contact with number, dates, version and flags', async (t) => {
  const columns = ['fullname', 'jobtitle', 'x_level'];
  const site = await joinedViewSite(t, {
    views: {
      people: {
        root: 'contact',
        columns,
        fetchXml: `<fetch><entity name="contact">${['contactid', 'statecode', ...columns].map((name) => `<attribute name="${name}"/>`).join('')}</entity></fetch>`,
      },
    },
    files: { 'solution/Entities/contact/Entity.xml': table('contact', attribute('x_level', 'nvarchar')) },
    edit(state) {
      state.permissions.push(grant('people', 'contact', 'global'));
      state.mappings.contact.dataverseMetadata = { attributes: { x_level: { ColumnNumber: 10_071 } } };
      for (const name of ['jobtitle', 'x_level']) {
        state.mappings.contact.fields[name] = { dataverseType: 'nvarchar', label: name };
        for (const row of state.tables.contact) row[name] = 'One';
      }
    },
  });
  const { body } = await site.list('people');
  const facts = Object.fromEntries(
    body.Records[0].Attributes.map(({ Name, AttributeMetadata: column }) => [
      Name,
      [
        column.ColumnNumber,
        column.CreatedOn,
        column.ModifiedOn,
        column.IntroducedVersion,
        column.IsValidForForm,
        column.IsValidForGrid,
      ],
    ]),
  );
  const start = '/Date(-2208988800000)/';
  const platform = (number, shown) => [number, start, start, '5.0.0.0', shown, shown];
  assert.deepEqual(
    [facts.contactid, facts.jobtitle, facts.fullname, facts.statecode],
    [platform(1, false), platform(18, true), platform(26, true), platform(76, true)],
  );
  assert.equal(facts.x_level[0], 10_071);
});
