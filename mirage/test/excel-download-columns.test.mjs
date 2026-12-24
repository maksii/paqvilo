// @test-kind security: the request of an Excel download names the columns and their types, so the file may hold no more than the data request of the same grid answers; invented rows and names
import test from 'node:test';
import assert from 'node:assert/strict';
import { readSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { VISITOR, WEBSITE, id, join, joinedViewSite, view } from './support/joined-view-site.mjs';

const WHOLE_NUMBER = 5; // the metadata AttributeType of a whole number
const claimed = (LogicalName, AttributeType = WHOLE_NUMBER) => ({
  LogicalName,
  Name: LogicalName,
  Type: 0,
  Metadata: { AttributeType },
});
const secured = (dataverseType) => ({ dataverseType, columnMetadata: { isSecured: true } });
const KIND_OPTIONS =
  '<optionset Name="x_kind"><OptionSetType>picklist</OptionSetType><options><option value="7"><labels><label description="Open" languagecode="1033"/></labels></option></options></optionset>';
const attributes = [
  ['x_refid', 'primarykey'],
  ['x_name', 'nvarchar'],
  ['x_code', 'nvarchar'],
  ['x_rank', 'int'],
  ['x_kind', 'picklist', KIND_OPTIONS],
  ['x_salary', 'int', '<IsSecured>1</IsSecured>'],
  ['x_hidden', 'int'],
];
const entityXml = `<Entity><Name>x_ref</Name><EntityInfo><entity><attributes>${attributes
  .map(
    ([name, type, more = '']) =>
      `<attribute PhysicalName="${name}"><Name>${name}</Name><LogicalName>${name}</LogicalName><Type>${type}</Type>${more}<displaynames><displayname description="${name}" languagecode="1033"/></displaynames></attribute>`,
  )
  .join('')}</attributes></entity></EntityInfo></Entity>`;

const shown = ['x_code', 'x_rank', 'x_kind', 'x_salary'];
const body = `${shown.map((name) => `<attribute name="${name}"/>`).join('')}${join('x_case', 'outer', '<attribute name="x_name"/><attribute name="x_count"/>')}`;
const listed = view(body, { columns: ['x_name', ...shown, 'j.x_count'] });

/** The mapped user of the visitor may read the secured column; a portal read stays masked. */
async function letReadMasked({ app }) {
  const { store } = app;
  const identity = { id: VISITOR, contactId: VISITOR, roles: ['Member'] };
  await store.portalAuthorization.prepare(identity);
  const user = store.tableRows('systemuser').find((row) => row.systemmanagedusertype === 1);
  await store.transact(() => {
    const { tables } = store.state;
    const profile = { id: id('b3'), logical_name: 'fieldsecurityprofile' };
    tables.fieldsecurityprofile.push({ fieldsecurityprofileid: profile.id, name: 'Readers' });
    tables.fieldpermission.push({
      fieldpermissionid: id('b4'),
      fieldsecurityprofileid: profile,
      entityname: 'x_ref',
      attributelogicalname: 'x_salary',
      canread: 4,
      cancreate: 0,
      canupdate: 0,
      canreadunmasked: 0,
    });
    tables.systemuserprofiles.push({
      systemuserprofileid: id('b5'),
      systemuserid: { id: user.systemuserid, logical_name: 'systemuser' },
      fieldsecurityprofileid: profile,
    });
  });
}

/** A site with a list and a subgrid of the same view; x_hidden is in no view and x_salary has a masking rule. */
async function downloadSite(t, { enhanced = false } = {}) {
  const site = await joinedViewSite(t, {
    enhanced,
    views: { refs: listed },
    subgrids: { Refs: { view: listed, relationship: 'x_item_refs' } },
    files: { 'solution/Entities/x_ref/Entity.xml': entityXml },
    edit({ mappings, tables }) {
      Object.assign(mappings.x_ref.fields, {
        x_code: { dataverseType: 'nvarchar' },
        x_rank: { dataverseType: 'int' },
        x_kind: { dataverseType: 'picklist' },
        x_salary: secured('int'),
        x_hidden: { dataverseType: 'int' },
      });
      mappings.x_case.fields.x_count = { dataverseType: 'int' };
      for (const [index, row] of tables.x_ref.entries())
        Object.assign(row, {
          x_code: `004${index}`,
          x_rank: 1500 + index,
          x_kind: 7,
          x_salary: 123450 + index,
          x_hidden: 987650 + index,
        });
      for (const [index, row] of tables.x_case.entries()) row.x_count = 2500 + index;
      tables.maskingrule = [
        { maskingruleid: id('b1'), name: 'r', regularexpression: '.(?=.{2})', maskedcharacter: '*' },
      ];
      tables.attributemaskingrule = [
        {
          attributemaskingruleid: id('b2'),
          entityname: 'x_ref',
          attributelogicalname: 'x_salary',
          maskingruleid: { id: id('b1'), logical_name: 'maskingrule' },
        },
      ];
    },
  });
  if (enhanced) await letReadMasked(site);
  return site;
}

const GRIDS = {
  list: { page: '/refs-list/', selector: 'class="entity-grid', service: 'entity-grid-data.json' },
  subgrid: { page: `/item/?id=${id('11')}`, selector: 'id="Refs"', service: 'entity-subgrid-data.json' },
};

/** The answers of one grid: `columns` of its layout, `row` F1 of the data request and `cells(columns)` of F1 in the file. */
async function gridOf({ app, get }, kind) {
  const { page, selector, service } = GRIDS[kind];
  const html = (await get(page)).body;
  const encoded = /data-view-layouts="([^"]*)"/.exec(html.slice(html.indexOf(selector)))[1];
  const [layout] = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  const { cookieHeader: cookie } = app.signIn(VISITOR, { roles: ['Member'] });
  const post = async (name, request) => {
    const response = await fetch(`${app.url}/_services/${name}/${WEBSITE}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', __RequestVerificationToken: app.portalToken },
      body: JSON.stringify({ base64SecureConfiguration: layout.Base64SecureConfiguration, ...request }),
    });
    assert.equal(response.status, 200, name);
    return response.json();
  };
  const { Records } = await post(service, { page: 1, pageSize: 10 });
  const attribute = (record, name) => record.Attributes.find(({ Name }) => Name === name)?.DisplayValue;
  const row = Records.find((record) => attribute(record, 'x_name') === 'F1');
  return {
    columns: layout.Columns,
    text: (name) => attribute(row, name),
    async cells(columns) {
      const { sessionKey } = await post('download-as-excel', {
        columns: [claimed('x_name', 14), ...columns],
        viewName: 'Refs',
      });
      const file = await fetch(`${app.url}/_services/download-as-excel/${WEBSITE}?key=${sessionKey}`, {
        headers: { cookie },
      });
      const sheet = readSolutionAssetEntries(Buffer.from(await file.arrayBuffer()))
        .find(({ name }) => name === 'xl/worksheets/sheet1.xml')
        .data.toString('utf8');
      const [xml] = sheet.match(/<row [^>]*>(?:(?!<\/row>).)*>F1<(?:(?!<\/row>).)*<\/row>/);
      const found = new Map(
        [...xml.matchAll(/<c r="([A-Z])\d+"( t="inlineStr")?>(.*?)<\/c>/g)].map(([, letter, inline, content]) => {
          const [, value] = /<(?:t|v)(?: [^>]*)?>([^<]*)</.exec(content);
          return [letter, inline ? value : Number(value)];
        }),
      );
      return columns.map((_, index) => found.get(String.fromCharCode(66 + index)));
    },
  };
}

for (const kind of Object.keys(GRIDS)) {
  test(`the Excel download of a ${kind} has no value of a column that its rows do not hold`, async (t) => {
    const grid = await gridOf(await downloadSite(t), kind);
    assert.equal(grid.text('x_hidden'), undefined);
    assert.deepEqual(await grid.cells([claimed('x_hidden'), claimed('x_rank')]), [undefined, 1500]);
  });

  test(`the Excel download of a ${kind} shows a column that is claimed to be a number as the ${kind} does`, async (t) => {
    const grid = await gridOf(await downloadSite(t), kind);
    const names = ['x_code', 'x_kind'];
    // A workbook has no cell for an empty value (recorded 2026-12-24, two runs).
    assert.deepEqual(
      await grid.cells(names.map((name) => claimed(name))),
      names.map((name) => grid.text(name) || undefined),
    );
    assert.deepEqual(
      names.map((name) => grid.text(name)),
      ['0040', 'Open'],
    );
  });

  for (const enhanced of [false, true])
    test(`the Excel download of a ${kind} shows a masked whole number as the ${kind} does, ${enhanced ? 'enhanced' : 'standard'} model`, async (t) => {
      const grid = await gridOf(await downloadSite(t, { enhanced }), kind);
      const [salary] = await grid.cells([claimed('x_salary')]);
      assert.ok(grid.text('x_salary'), 'the grid shows a text for the masked column');
      assert.equal(salary, grid.text('x_salary'));
      assert.notEqual(salary, 123450);
    });
}

test('the Excel download of a list has a number cell for the number of the list and of a joined table', async (t) => {
  const grid = await gridOf(await downloadSite(t), 'list');
  assert.equal(grid.text('j.x_count'), '2,500');
  assert.deepEqual(await grid.cells([claimed('x_rank'), claimed('j.x_count')]), [1500, 2500]);
});

// @test-kind unproven: how a hosted list shows a masked whole number is not recorded; Mirage shows the text of the masking rule
test('a list and its downloads show the text of the masking rule for a masked whole number', async (t) => {
  for (const enhanced of [false, true]) {
    const site = await downloadSite(t, { enhanced });
    const grid = await gridOf(site, 'list');
    assert.equal(grid.text('x_salary'), '****50');
    assert.deepEqual(await grid.cells([claimed('x_salary')]), ['****50']);
    assert.match(await site.download('refs'), /^"F1","0040","1,500","Open","\*{4}50",/m);
  }
});
