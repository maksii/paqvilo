// @test-kind contract: the labels, options and field attributes that portal lists, forms and quick views take from metadata and records.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createSimulator } from '../server.mjs';
import { DataStore } from '../lib/data.mjs';
import { renderComponent } from '../lib/platform.mjs';
import { schemaFromFormXml } from '../lib/native-form-fields.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';

const ID = 'e0000000-0000-4000-8000-000000000001';
const SITE = '5f000000-0000-4000-8000-000000000001';

for (const v5 of ['true', 'false'])
  test(`a list filter group offers every option (Bootstrap 5: ${v5})`, async () => {
    const list = '5b000000-0000-4000-8000-000000000001',
      view = '5c000000-0000-4000-8000-000000000001';
    const conditions = Array.from({ length: 9 }, (_, index) => ({
      attribute: 'region',
      operator: 'eq',
      value: index + 1,
      uiname: `Region ${index + 1}`,
      'adx.id': String(index),
    }));
    const filters = [{ type: 'or', 'adx.id': '1', 'adx.uiname': 'Region', 'adx.uitype': 'picklistset', conditions }];
    const { html } = await renderComponent(
      'entitylist',
      'Widgets',
      { user: { id: 'current' }, request: { url: 'http://localhost/widgets/' }, key: 'Widgets' },
      {
        portal: {
          website: { id: SITE },
          websiteLanguages: [{ lcid: 1033, isDefault: true }],
          pages: [],
          settings: { 'Site/BootstrapV5Enabled': v5 },
          lists: [
            {
              id: list,
              name: 'Widgets',
              entityName: 'widget',
              metadata: {
                adx_entitylistid: list,
                adx_name: 'Widgets',
                adx_entityname: 'widget',
                adx_view: view,
                adx_filter_enabled: true,
                adx_filter_definition: JSON.stringify({ entity: { name: 'widget', filters } }),
              },
            },
          ],
        },
        metadata: {
          entities: { widget: { fields: { name: { name: 'name', dataverseType: 'nvarchar', label: 'Name' } } } },
          views: [
            {
              id: view,
              entity: 'widget',
              name: 'V',
              fetchXml: '<fetch><entity name="widget"><attribute name="name"/></entity></fetch>',
              fields: [{ name: 'name', width: 100 }],
            },
          ],
        },
        store: { resolveMapping: () => ({ entitySet: 'widgets', idColumn: 'widgetid', nameColumn: 'name' }) },
        schemas: {},
        args: { key: 'Widgets' },
      },
    );
    const labels = [...html.matchAll(/<input type="checkbox" name="1" value="\d"[^<>]*> (Region \d)/g)];
    assert.deepEqual(
      labels.map(([, label]) => label),
      conditions.map((condition) => condition.uiname),
    );
  });

test('a dropdown lookup names each record by the text of its first view column', async () => {
  const team = 'e0000000-0000-4000-8000-000000000002';
  const store = await new DataStore({
    state: {
      mappings: {
        team: { entitySet: 'teams', idColumn: 'teamid', nameColumn: 'name' },
        person: {
          entitySet: 'people',
          idColumn: 'personid',
          nameColumn: 'name',
          fields: {
            name: { dataverseType: 'nvarchar' },
            level: { dataverseType: 'picklist', options: [{ value: 3, label: 'Senior' }] },
            teamid: { dataverseType: 'lookup' },
          },
          relationships: { person_team: { entity: 'team', from: 'teamid', to: 'teamid', many: false } },
        },
        thing: {
          entitySet: 'things',
          idColumn: 'thingid',
          nameColumn: 'title',
          relationships: { thing_person: { entity: 'person', from: 'personref', to: 'personid', many: false } },
        },
      },
      tables: {
        team: [{ teamid: team, name: 'North' }],
        person: [
          {
            personid: 'e0000000-0000-4000-8000-000000000003',
            name: 'Ann',
            level: 3,
            teamid: { id: team, logical_name: 'team', name: 'North' },
          },
        ],
        thing: [{ thingid: ID, title: 'x' }],
      },
      settings: { permissionMode: 'permissive' },
    },
  }).init();
  const attributes = ['personid', 'name', 'teamid', 'level'].map((name) => `<attribute name="${name}"/>`).join('');
  for (const [first, expected] of [
    ['teamid', 'North'],
    ['level', 'Senior'],
    ['name', 'Ann'],
  ]) {
    const html = await renderComponent(
      'entityform',
      'form',
      { user: { id: 'current' }, request: { params: { id: ID } } },
      {
        portal: {
          forms: [{ id: 'form', name: 'Thing', mode: 100000001 }],
          website: { id: 'site' },
          pages: [],
          records: [
            {
              kind: 'basicformmetadata',
              adx_entityform: 'form',
              adx_type: 100000000,
              adx_attributelogicalname: 'personref',
              adx_controlstyle: 756150000,
            },
          ],
        },
        store,
        metadata: {
          views: [
            {
              entity: 'person',
              id: 'v',
              queryType: 64,
              isDefault: true,
              fetchXml: `<fetch><entity name="person">${attributes}</entity></fetch>`,
              fields: [{ name: first }, { name: 'name' }],
            },
          ],
        },
        schemas: {
          form: {
            entity: 'thing',
            title: 'Thing',
            fields: [{ name: 'personref', label: 'Person', dataverseType: 'lookup', lookupTargets: ['person'] }],
          },
        },
      },
    );
    const options = [...html.matchAll(/<option([^<>]*)>([^<]*)<\/option>/g)].filter(([, attributes]) =>
      attributes.includes('value="e0'),
    );
    assert.deepEqual(
      options.map(([, , label]) => label),
      [expected],
      first,
    );
  }
});

test('a self-closing FormXml cell does not lend its attributes to the next field', () => {
  const cell = (visible) =>
    `<cell id="c"${visible}><control id="salary" datafieldname="salary"/></cell><cell id="d"><control id="name" datafieldname="name"/></cell>`;
  for (const [spacer, own, hidden] of [
    ['<cell id="s" visible="false"/>', '', false],
    ['<cell id="s" userspacer="true"/>', ' visible="false"', true],
    ['<cell id="s" userspacer="true" />', ' visible="false"', true],
  ]) {
    const { fields } = schemaFromFormXml(`<form><row>${spacer}${cell(own)}</row></form>`, { entity: 'x' });
    assert.deepEqual(
      fields.map((field) => [field.name, field.hidden]),
      [
        ['salary', hidden],
        ['name', false],
      ],
    );
  }
});

test('a dialog title with an ampersand reads the same in its heading, title and label', async () => {
  const settings = { Actions: [{ Type: 'DeleteAction' }], DeleteDialog: { Title: 'Delete Q&A "now"' } };
  const html = await renderComponent(
    'entityform',
    'form',
    { user: {}, request: { params: { id: ID } } },
    {
      portal: {
        forms: [{ id: 'form', name: 'P', mode: 100000001, metadata: { adx_settings: JSON.stringify(settings) } }],
        website: { id: 'site' },
        pages: [],
        records: [],
      },
      store: {
        resolveMapping: () => ({
          entitySet: 'people',
          idColumn: 'personid',
          nameColumn: 'name',
          logicalName: 'person',
        }),
        get: async () => ({ personid: ID, name: 'A' }),
      },
      metadata: {},
      schemas: { form: { entity: 'person', fields: [{ name: 'name', label: 'Name' }] } },
    },
  );
  const title = 'Delete Q&amp;A &quot;now&quot;';
  const tagOf = (section) => section.slice(0, section.indexOf('>'));
  const dialog = html.split('<section').find((section) => tagOf(section).includes('class="modal fade modal-delete'));
  assert.ok(tagOf(dialog).includes(` aria-label="${title}"`), tagOf(dialog));
  const heading = dialog.slice(dialog.indexOf('<h1'), dialog.indexOf('</h1>'));
  assert.ok(heading.endsWith(` title="${title}">${title}`), heading);
});

test('a quick view shows a global choice label and follows the language of its host page', async (t) => {
  const field = (name, dataverseType) => ({ name, label: name, dataverseType });
  const app = await createSimulator({
    sourceDir: path.join(import.meta.dirname, 'fixtures/form-findings-portal'),
    watch: false,
    initial: {
      mappings: {
        person: {
          entitySet: 'people',
          idColumn: 'personid',
          nameColumn: 'name',
          fields: {
            colour: { dataverseType: 'picklist', globalOptionSet: 'x_colours' },
            amount: { dataverseType: 'decimal', precision: 1 },
          },
        },
        sample: { entitySet: 'samples', idColumn: 'sampleid', nameColumn: 'title' },
      },
      tables: { person: [{ personid: ID, name: 'Ann', colour: 7, amount: 1234.5 }], sample: [] },
      dataverse: {
        globalOptionSets: {
          x_colours: {
            name: 'x_colours',
            type: 'picklist',
            displayLabels: { 1033: 'Colours' },
            options: [{ value: 7, labels: { 1033: 'Teal', 1031: 'Petrol' } }],
          },
        },
      },
      settings: { permissionMode: 'permissive' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { roles: [] },
        live: {},
        endpoints: [],
        componentSchemas: {
          new: {
            entity: 'sample',
            fields: [],
            layout: [
              {
                columns: [
                  {
                    sections: [
                      {
                        rows: [
                          [
                            {
                              type: 'quickform',
                              id: 'quick',
                              entity: 'person',
                              lookup: 'personref',
                              schema: {
                                fields: [field('colour', 'picklist'), { ...field('amount', 'decimal'), precision: 1 }],
                              },
                            },
                          ],
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });
  ownedFixture(t).add(() => app.close());
  const quick = async (query) => {
    const url = `/_portal/quickform-template-path/${SITE}?entityid=${ID}&entityname=person&controlid=quick${query}`;
    const html = await (await fetch(app.url + url)).text();
    return {
      language: /<html lang="([^"]*)"/.exec(html)?.[1],
      colour: /<option selected="selected"[^>]*value="7"[^>]*>([^<]*)/.exec(html)?.[1],
      amount: /<input[^>]*value="([^"]*)"[^>]*id="amount"/.exec(html)?.[1],
    };
  };
  assert.deepEqual(await quick(''), { language: 'en-US', colour: 'Teal', amount: '1,234.5' });
  assert.deepEqual(await quick('&lang=de-DE'), { language: 'de-DE', colour: 'Petrol', amount: '1.234,5' });
});
