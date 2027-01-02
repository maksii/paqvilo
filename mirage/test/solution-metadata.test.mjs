// @test-kind contract: solution metadata imports the FetchXML and view shapes that exported Solution XML designs, keeping text literal once.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  importSolutionMetadata,
  parseSolutionXml,
  systemFormSchemaFor,
  applySolutionMetadata,
} from '../lib/solution-metadata.mjs';
import { formCells, lookupModel } from '../lib/native-services.mjs';
import { approximateFormSchema } from '../lib/form-schema-fallback.mjs';
import { formattedValue, isDateOnlyField } from '../lib/dataverse-values.mjs';
import { parseXmlDocument } from '../lib/fetchxml-engine.mjs';
import { writeSolutionAssetEntries } from '../lib/dataverse-solution-assets.mjs';
import { makeTemporaryDirectory } from '../testing/owned-fixture.mjs';
async function fixture(t, files) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'solution-metadata-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [name, xml] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, xml);
  }
  return await fs.realpath(root);
}
const form = (title) =>
  `<forms xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><systemform><formid>{form-id}</formid><FormActivationState>1</FormActivationState><form><tabs><tab name="tab_1" id="tab-id"><labels><label description="General" languagecode="1033"/></labels><columns><column width="100%"><sections><section name="general" showlabel="true"><labels><label description="General &gt; label" languagecode="1033"/></labels><rows><row><cell showlabel="true"><labels><label description="${title}" languagecode="1033"/></labels><control id="name-control" datafieldname="fullname" disabled="false"/></cell></row></rows></section></sections></column></columns></tab></tabs></form><LocalizedNames><LocalizedName description="Portal edit" languagecode="1033"/></LocalizedNames></systemform></forms>`;
const entity =
  '<Entity><Name>contact</Name><EntityInfo><entity><attributes><attribute PhysicalName="fullname"><Name>fullname</Name><LogicalName>fullname</LogicalName><Type>nvarchar</Type><RequiredLevel>required</RequiredLevel><MaxLength>120</MaxLength><displaynames><displayname description="Name" languagecode="1033"/></displaynames></attribute></attributes></entity></EntityInfo></Entity>';

test('imported Solution date display preserves TimeZoneIndependent instant storage', async (t) => {
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity.replace(
      '</attributes>',
      '<attribute PhysicalName="scheduled"><Name>scheduled</Name><Type>datetime</Type><Format>date</Format><Behavior>3</Behavior></attribute></attributes>',
    ),
  });
  const metadata = await importSolutionMetadata(root),
    field = metadata.entities.contact.fields.scheduled;
  assert.equal(field.format, 'date');
  assert.equal(isDateOnlyField(field), false);
  assert.equal(formattedValue('2025-02-07T00:00:00Z', field), '2/7/2025');
});
test('selected metadata LCID localizes form fields, layout, tab matching and nested quick forms', async (t) => {
  const localized = (english, polish) =>
    `<labels><label description="${english}" languagecode="1033"/><label description="${polish}" languagecode="1045"/></labels>`;
  const xml = (id, title, fieldLabel, quick = '') =>
    `<systemform><formid>${id}</formid><FormActivationState>1</FormActivationState><form><tabs><tab name="tab-main">${localized('General', 'Ogólne')}<columns><column><sections><section name="section-main">${localized('Main section', 'Sekcja główna')}<rows><row><cell>${localized(fieldLabel, 'Pole ' + fieldLabel)}<control id="fullname" datafieldname="fullname"/></cell></row>${quick}</rows></section></sections></column></columns></tab></tabs></form><LocalizedNames><LocalizedName description="${title}" languagecode="1033"/><LocalizedName description="Formularz ${title}" languagecode="1045"/></LocalizedNames></systemform>`;
  const quick = `<row><cell>${localized('Quick form', 'Szybki formularz')}<control id="ContactQuick" datafieldname="fullname"><parameters><QuickForms>&lt;QuickForms&gt;&lt;QuickFormId entityname="contact"&gt;quick-form&lt;/QuickFormId&gt;&lt;/QuickForms&gt;</QuickForms></parameters></control></cell></row>`;
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/main/form.xml': xml('main-form', 'Main', 'Name', quick),
    'Entities/Contact/FormXml/quick/quick.xml': xml('quick-form', 'Quick', 'Quick name'),
  });
  const site = portal();
  site.forms[0].metadata = { adx_formid: 'main-form', adx_tabname: 'Ogólne' };
  const selected = await importSolutionMetadata(root, { portal: site, lcid: 1045 });
  const schema = selected.componentSchemas['basic-form'];
  assert.equal(selected.lcid, 1045);
  assert.equal(schema.formName, 'Formularz Main');
  assert.equal(schema.fields[0].label, 'Pole Name');
  assert.equal(schema.tabSelection.matched, 'label');
  assert.equal(schema.layout[0].label, 'Ogólne');
  assert.equal(schema.layout[0].columns[0].sections[0].label, 'Sekcja główna');
  const nested = schema.layout[0].columns[0].sections[0].rows.flat().find((cell) => cell.type === 'quickform');
  assert.equal(nested.label, 'Szybki formularz');
  assert.equal(nested.schema.title, 'Szybki formularz');
  assert.equal(nested.schema.fields[0].label, 'Pole Quick name');
  const fallback = await importSolutionMetadata(root, { portal: site, lcid: 1036 });
  assert.equal(
    fallback.componentSchemas['basic-form'].fields[0].label,
    'Name',
    'missing requested LCID keeps the first exported label fallback',
  );
});
test('an ineligible advanced-form step keeps its specific diagnostic and its parent unresolved summary', async (t) => {
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/quick/quick.xml': form('Name'),
  });
  const site = portal();
  site.forms = [];
  site.lists = [];
  site.advancedForms = [{ id: 'wizard', name: 'Wizard', metadata: { adx_startstep: 'step' } }];
  site.records = [
    {
      kind: 'advancedformstep',
      id: 'step',
      name: 'Step',
      adx_webform: 'wizard',
      adx_type: 100000001,
      adx_targetentitylogicalname: 'contact',
      adx_formid: 'form-id',
    },
  ];
  const metadata = await importSolutionMetadata(root, { portal: site });
  assert.deepEqual(
    metadata.diagnostics.filter((row) => row.id === 'step').map((row) => row.code),
    ['SYSTEMFORM_INELIGIBLE_TYPE'],
  );
  assert.deepEqual(
    metadata.diagnostics.filter((row) => row.id === 'wizard').map((row) => row.code),
    ['ADVANCEDFORM_UNRESOLVED'],
  );
});
const view =
  '<savedqueries><savedquery><savedqueryid>{view-id}</savedqueryid><layoutxml><grid><row><cell name="fullname" width="200"/></row></grid></layoutxml><fetchxml><fetch><entity name="contact"><attribute name="fullname"/></entity></fetch></fetchxml><LocalizedNames><LocalizedName description="Portal contacts" languagecode="1033"/></LocalizedNames></savedquery></savedqueries>';
const portal = () => ({
  forms: [
    {
      id: 'basic-form',
      name: 'Edit contact',
      entityName: 'contact',
      formName: 'Portal edit',
      metadata: { adx_tabname: 'General' },
    },
  ],
  lists: [
    {
      id: 'list',
      name: 'Contacts',
      entityName: 'contact',
      metadata: { adx_view: 'view-id' },
    },
  ],
  advancedForms: [],
  records: [],
});

for (const [name, groupType] of [
  ['main', 'main'],
  ['card', 'card'],
  ['unknown literal', 'future-source-type'],
  ['absent group type', undefined],
  ['standalone systemform', null],
]) {
  test(`form metadata takes the FormXml group directory as the type of ${name}`, async (t) => {
    const systemform = form('Name')
      .replace(/^<forms[^>]*>/, '')
      .replace(/<\/forms>$/, '');
    const xml =
      groupType === null
        ? systemform
        : `<forms${groupType === undefined ? '' : ` type="${groupType}"`}>${systemform}</forms>`;
    const root = await fixture(t, {
      'Entities/Contact/Entity.xml': entity,
      'Entities/Contact/FormXml/main/form.xml': xml,
    });
    const metadata = await importSolutionMetadata([root], { portal: portal() });
    assert.equal(metadata.forms.length, 1);
    // A document without a declared group type takes its FormXml/<group>/ directory (main here).
    assert.equal(metadata.forms[0].formType, groupType ?? 'main');
    if (groupType === 'card') {
      assert.equal(metadata.componentSchemas['basic-form'], undefined);
      assert.ok(metadata.diagnostics.some((item) => item.code === 'SYSTEMFORM_INELIGIBLE_TYPE'));
    } else assert.equal(metadata.componentSchemas['basic-form'].formId, 'form-id');
  });
}

test('mixed source form groups retain their types and select Main rather than earlier Card', async (t) => {
  const systemform = form('Name')
    .replace(/^<forms[^>]*>/, '')
    .replace(/<\/forms>$/, '');
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/main/forms.xml': `<FormXml><forms type="card">${systemform.replace('{form-id}', '{card-id}')}</forms><forms type="main">${systemform.replace('{form-id}', '{main-id}')}</forms></FormXml>`,
  });
  const metadata = await importSolutionMetadata([root], { portal: portal() });
  assert.deepEqual(
    metadata.forms.map(({ id, formType }) => ({ id, formType })),
    [
      { id: 'card-id', formType: 'card' },
      { id: 'main-id', formType: 'main' },
    ],
  );
  assert.equal(metadata.componentSchemas['basic-form'].formId, 'main-id');
});

for (const order of ['card-first', 'main-first'])
  test(`standalone numeric types select Main with ${order} source order`, async (t) => {
    const systemform = form('Name')
      .replace(/^<forms[^>]*>/, '')
      .replace(/<\/forms>$/, '');
    const typed = (id, type, column) =>
      systemform
        .replace('{form-id}', `{${id}}`)
        .replace('<formid>', `<type>${type}</type><formid>`)
        .replace('datafieldname="fullname"', `datafieldname="${column}"`);
    const rows = [typed('card-id', 11, 'createdon'), typed('main-id', 2, 'fullname')];
    if (order === 'main-first') rows.reverse();
    const root = await fixture(t, {
      'Entities/Contact/Entity.xml': entity,
      'Entities/Contact/FormXml/main/standalone.xml': `<FormXml>${rows.join('')}</FormXml>`,
    });
    const metadata = await importSolutionMetadata(root, { portal: portal() });
    // The FormXml/main/ directory types both documents; the numeric type still decides eligibility.
    const expected = [
      { id: 'card-id', systemFormType: 11, formType: 'main' },
      { id: 'main-id', systemFormType: 2, formType: 'main' },
    ];
    if (order === 'main-first') expected.reverse();
    assert.deepEqual(
      metadata.forms.map(({ id, systemFormType, formType }) => ({ id, systemFormType, formType })),
      expected,
    );
    assert.equal(metadata.componentSchemas['basic-form'].formId, 'main-id');
    assert.deepEqual(
      metadata.componentSchemas['basic-form'].fields.map((field) => field.name),
      ['fullname'],
    );
    assert.equal(
      metadata.diagnostics.some((item) => item.code === 'SYSTEMFORM_NAME_AMBIGUOUS'),
      false,
    );
  });

test('numeric form type overrides enclosing group and explicit Card cannot become an approximated form', async (t) => {
  const xml = form('Name').replace('<forms ', '<forms type="main" ').replace('<formid>', '<type>11</type><formid>');
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/main/card.xml': xml,
  });
  const definition = portal();
  definition.forms[0].metadata.adx_formid = 'form-id';
  const metadata = await importSolutionMetadata(root, { portal: definition });
  assert.equal(metadata.forms[0].systemFormType, 11);
  assert.equal(metadata.forms[0].formType, 'main');
  assert.equal(metadata.componentSchemas['basic-form'], undefined);
  assert.ok(metadata.diagnostics.some((item) => item.code === 'SYSTEMFORM_INELIGIBLE_TYPE'));
  assert.deepEqual(
    metadata.diagnostics.filter((item) => item.id === 'basic-form').map((item) => item.code),
    ['SYSTEMFORM_INELIGIBLE_TYPE'],
  );
  assert.equal(
    metadata.summary.unresolved,
    2,
    'the ineligible form and the separate missing list view each count once',
  );
  assert.equal(approximateFormSchema({ definition: definition.forms[0], portal: definition, metadata }), null);
});

test('a basic form referencing a Quick View emits only its specific ineligible diagnostic', async (t) => {
  const xml = form('Name').replace('<formid>', '<type>6</type><formid>');
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/quick/quick.xml': xml,
  });
  const definition = portal();
  definition.lists = [];
  const metadata = await importSolutionMetadata(root, { portal: definition });
  assert.deepEqual(
    metadata.diagnostics.filter((item) => item.id === 'basic-form').map((item) => item.code),
    ['SYSTEMFORM_INELIGIBLE_TYPE'],
  );
  assert.equal(metadata.summary.unresolved, 1);
  assert.equal(metadata.componentSchemas['basic-form'], undefined);
});

test('an earlier diagnostic cannot suppress an unresolved form reference', () => {
  const metadata = {
    diagnostics: [{ code: 'SYSTEMFORM_INELIGIBLE_TYPE', id: 'basic-form' }],
    forms: [],
    views: [],
    entities: {},
  };
  const result = applySolutionMetadata(portal(), metadata);
  assert.equal(
    result.diagnostics.filter((item) => item.code === 'SYSTEMFORM_UNRESOLVED' && item.id === 'basic-form').length,
    1,
  );
});

test('absent source and legacy untyped layouts retain their approximation behavior', async (t) => {
  const root = await fixture(t, { 'Entities/Contact/Entity.xml': entity });
  const definition = portal();
  const metadata = await importSolutionMetadata(root, { portal: definition });
  assert.equal(
    approximateFormSchema({ definition: definition.forms[0], portal: definition, metadata }).approximated,
    true,
  );
  metadata.forms = [{ id: 'legacy-id', entity: 'contact', name: 'Portal edit', active: true }];
  assert.equal(
    approximateFormSchema({ definition: definition.forms[0], portal: definition, metadata }).approximated,
    true,
  );
});

test('global option-set references resolve labels across solution roots and unresolved choices remain explicit', async (t) => {
  const first = await fixture(t, {
    'OptionSets/choice.xml':
      '<optionset Name="shared_choice"><options><option value="172250000"><labels><label description="Yes" languagecode="1033"/></labels></option></options></optionset>',
  });
  const second = await fixture(t, {
    'Entities/Contact/Entity.xml': entity.replace(
      '<Type>nvarchar</Type>',
      '<Type>picklist</Type><OptionSetName>shared_choice</OptionSetName>',
    ),
    'Entities/Contact/FormXml/main/form.xml': form('Choice'),
  });
  const resolved = await importSolutionMetadata([first, second], {
    portal: portal(),
  });
  assert.deepEqual(resolved.entities.contact.fields.fullname.options, [{ value: 172250000, label: 'Yes' }]);
  assert.equal(resolved.componentSchemas['basic-form'].fields[0].type, 'number');
  assert.deepEqual(resolved.componentSchemas['basic-form'].fields[0].options, [{ value: 172250000, label: 'Yes' }]);
  assert.equal(
    resolved.entities.contact.fields.fullname.optionSetSource,
    await fs.realpath(path.join(first, 'OptionSets', 'choice.xml')),
  );
  const unresolved = await importSolutionMetadata(second, { portal: portal() });
  assert.deepEqual(unresolved.componentSchemas['basic-form'].fields[0].options, []);
  assert.equal(unresolved.diagnostics.filter((d) => d.code === 'SOLUTION_OPTIONSET_UNRESOLVED').length, 1);
});

test('native state and status choices retain their source-declared associations', async (t) => {
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity.replace(
      '</attributes>',
      '<attribute PhysicalName="statecode"><Name>statecode</Name><Type>state</Type><optionset><states><state value="0" defaultstatus="7" invariantname="Active"><labels><label description="Open" languagecode="1033"/></labels></state></states></optionset></attribute><attribute PhysicalName="statuscode"><Name>statuscode</Name><Type>status</Type><optionset><statuses><status value="7" state="0"><labels><label description="Pending" languagecode="1033"/></labels></status></statuses></optionset></attribute></attributes>',
    ),
  });
  const metadata = await importSolutionMetadata(root);
  assert.equal(metadata.entities.contact.fields.statecode.states[0].defaultStatus, 7);
  assert.equal(metadata.entities.contact.fields.statuscode.statuses[0].state, 0);
  assert.equal(metadata.entities.contact.fields.statecode.options[0].label, 'Open');
  assert.equal(metadata.entities.contact.fields.statuscode.options[0].label, 'Pending');
});

test('invisible native tabs do not add duplicate required bindings to portal forms', async (t) => {
  const base = form('Name');
  const tab = /<tab\b[\s\S]*?<\/tab>/.exec(base)[0];
  const hidden = tab.replace('name="tab_1"', 'name="tab_hidden" visible="false"');
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/main/{form-id}.xml': base.replace('</tabs>', hidden + '</tabs>'),
  });
  const site = portal();
  site.forms[0].metadata = {};
  const metadata = await importSolutionMetadata(root, { portal: site });
  const schema = metadata.componentSchemas['basic-form'];
  assert.equal(schema.layout.length, 1);
  assert.deepEqual(
    schema.fields.map((f) => f.name),
    ['fullname'],
  );
});

test('native audit and operation-specific immutable columns retain exported Dataverse write capabilities', async (t) => {
  const xml = entity.replace(
    '<MaxLength>120</MaxLength>',
    '<MaxLength>120</MaxLength><ValidForCreateApi>1</ValidForCreateApi><ValidForUpdateApi>0</ValidForUpdateApi>',
  );
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': xml,
    'Entities/Contact/FormXml/main/{form-id}.xml': form('Name'),
  });
  const site = portal();
  site.forms[0].mode = 100000001;
  const update = await importSolutionMetadata(root, { portal: site });
  assert.equal(update.componentSchemas['basic-form'].fields[0].validForUpdate, false);
  // Column validity stays on the field; the renderer applies it to the mode it renders.
  assert.equal(update.componentSchemas['basic-form'].fields[0].readOnly, false);
  site.forms[0].mode = 100000000;
  const create = await importSolutionMetadata(root, { portal: site });
  assert.equal(create.componentSchemas['basic-form'].fields[0].readOnly, false);
});

test('PAC advanced steps with omitted mode retain the platform Insert default', async (t) => {
  const root = await fixture(t, {
    'Solution/Entities/Contact/Entity.xml': entity,
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': form('Friendly name'),
  });
  const site = portal();
  site.advancedForms = [
    {
      id: 'wizard',
      name: 'Wizard',
      metadata: { adx_startstep: 'create-step' },
    },
  ];
  site.records = [
    {
      kind: 'advancedformstep',
      id: 'create-step',
      name: 'Create',
      adx_webform: 'wizard',
      adx_targetentitylogicalname: 'contact',
      adx_formname: 'Portal edit',
    },
  ];
  const result = await importSolutionMetadata(root, { portal: site });
  assert.equal(result.componentSchemas.wizard.steps[0].mode, 100000000);
});

test('PAC redirect step import does not invent a missing record query name', async (t) => {
  const root = await fixture(t, { 'Solution/Entities/Contact/Entity.xml': entity });
  const site = portal();
  site.pages = [{ id: 'done', url: '/done/' }];
  site.advancedForms = [{ id: 'wizard', name: 'Wizard', metadata: { adx_startstep: 'redirect' } }];
  site.records = [
    {
      kind: 'advancedformstep',
      id: 'redirect',
      adx_webform: 'wizard',
      adx_type: 100000003,
      adx_redirectwebpage: 'done',
      adx_redirecturlappendentityidquerystring: true,
    },
  ];
  const omitted = await importSolutionMetadata(root, { portal: site });
  assert.equal(omitted.componentSchemas.wizard.steps[0].recordQueryName, null);
  site.records[0].adx_redirecturlquerystringname = 'record';
  const named = await importSolutionMetadata(root, { portal: site });
  assert.equal(named.componentSchemas.wizard.steps[0].recordQueryName, 'record');
});

test('rich text controls resolve their per-control managed configuration from systemform descriptions', async (t) => {
  const richForm = form('Narrative')
    .replace(
      'datafieldname="fullname" disabled="false"',
      'datafieldname="fullname" disabled="false" uniqueid="{rich-control}"',
    )
    .replace(
      '</tabs>',
      '</tabs><controlDescriptions><controlDescription forControl="{rich-control}"><customControl formFactor="0" name="MscrmControls.RichTextEditor.RichTextEditorControl"><parameters><value>fullname</value><configUrl static="true" type="SingleLine.URL">/WebResources/custom-rte.json</configUrl></parameters></customControl></controlDescription></controlDescriptions>',
    );
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/main/{form-id}.xml': richForm,
  });
  const result = await importSolutionMetadata(root, { portal: portal() });
  assert.deepEqual(result.componentSchemas['basic-form'].fields[0].richText, {
    name: 'MscrmControls.RichTextEditor.RichTextEditorControl',
    configUrl: '/WebResources/custom-rte.json',
    controlId: 'rich-control',
  });
});
test('native PCF bindings preserve desktop selection, static values and sibling form factors from exported FormXml', async (t) => {
  const customForm = form('Profile')
    .replace(
      'datafieldname="fullname" disabled="false"',
      'datafieldname="fullname" disabled="false" uniqueid="{pcf-control}"',
    )
    .replace(
      '</tabs>',
      '</tabs><controlDescriptions><controlDescription forControl="{pcf-control}"><customControl id="{4273edbd-ac1d-40d3-9fb2-095c621b552d}"><parameters><datafieldname>fullname</datafieldname></parameters></customControl><customControl name="tst_Synthetic.Editor" formFactor="0"><parameters><value type="SingleLine.Text">fullname</value><caption static="true" type="SingleLine.Text">Exported caption</caption><rows><complex/></rows></parameters></customControl><customControl name="tst_Synthetic.TabletEditor" formFactor="1"><parameters><value>fullname</value></parameters></customControl></controlDescription></controlDescriptions>',
    );
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/main/{form-id}.xml': customForm,
  });
  const result = await importSolutionMetadata(root, { portal: portal() });
  const field = result.componentSchemas['basic-form'].fields[0];
  assert.equal(field.codeComponent.name, 'tst_Synthetic.Editor');
  assert.equal(field.codeComponent.formFactor, '0');
  assert.equal(field.codeComponent.controlId, 'pcf-control');
  assert.equal(field.codeComponent.sourceFile, path.join(root, 'Entities/Contact/FormXml/main/{form-id}.xml'));
  assert.deepEqual(field.codeComponent.parameters.value, {
    kind: 'binding',
    column: 'fullname',
    type: 'SingleLine.Text',
  });
  assert.deepEqual(field.codeComponent.parameters.caption, {
    kind: 'static',
    value: 'Exported caption',
    type: 'SingleLine.Text',
  });
  assert.equal(field.codeComponent.parameters.rows.kind, 'unresolved');
  assert.deepEqual(field.codeComponent.boundAttributes, ['fullname']);
  assert.deepEqual(
    field.codeComponents.map((component) => component.name),
    ['tst_Synthetic.Editor', 'tst_Synthetic.TabletEditor'],
  );
  const mobileOnly = customForm.replace('formFactor="0"', 'formFactor="2"');
  await fs.writeFile(path.join(root, 'Entities/Contact/FormXml/main/{form-id}.xml'), mobileOnly);
  const second = await importSolutionMetadata(root, { portal: portal() });
  assert.equal(second.componentSchemas['basic-form'].fields[0].codeComponent, undefined);
  assert.equal(second.componentSchemas['basic-form'].fields[0].codeComponents.length, 2);
});

test('metadata-only save attributes and Web API column views import their actual table definitions', async (t) => {
  const contactEntity = entity.replace(
    '</attributes>',
    '<attribute PhysicalName="modifiedcontact"><LogicalName>modifiedcontact</LogicalName><Type>lookup</Type></attribute><attribute PhysicalName="creator"><LogicalName>creator</LogicalName><Type>lookup</Type></attribute></attributes>',
  );
  const accountEntity = entity.replace(/contact/g, 'account');
  const apiView = view
    .replace(/view-id/g, 'api-view')
    .replace(/contact/g, 'account')
    .replace('Portal accounts', 'Power Pages Web API Columns');
  const root = await fixture(t, {
    'Solution/Entities/Contact/Entity.xml': contactEntity,
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': form('Friendly name'),
    'Solution/Entities/Account/Entity.xml': accountEntity,
    'Solution/Entities/Account/SavedQueries/{api-view}.xml': apiView,
  });
  const site = portal();
  site.settings = { 'Webapi/account/UseFieldsFromView': 'true' };
  site.records = [
    {
      kind: 'basicformmetadata',
      adx_entityform: 'basic-form',
      adx_attributelogicalname: 'modifiedcontact',
      adx_setvalueonsave: true,
      adx_onsavetype: 100000002,
      adx_onsavefromattribute: 'contactid',
    },
  ];
  site.forms[0].metadata.adx_associatecurrentportaluser = true;
  site.forms[0].metadata.adx_portaluserlookupattribute = 'creator';
  site.advancedForms = [{ id: 'wizard', metadata: { adx_startstep: 'first' } }];
  site.records.push({
    kind: 'advancedformstep',
    id: 'first',
    name: 'First',
    adx_webform: 'wizard',
    adx_targetentitylogicalname: 'contact',
    adx_formname: 'Portal edit',
    adx_associatecurrentportaluser: true,
    adx_targetentityportaluserlookupattribute: 'creator',
  });
  const result = await importSolutionMetadata(root, { portal: site });
  assert.equal(result.componentSchemas['basic-form'].onSaveFields[0].name, 'modifiedcontact');
  assert.equal(
    result.componentSchemas['basic-form'].fields.some((f) => f.name === 'modifiedcontact'),
    false,
  );
  assert.equal(result.componentSchemas['basic-form'].currentUserAssociationField.name, 'creator');
  assert.equal(result.componentSchemas.wizard.steps[0].currentUserAssociationField.name, 'creator');
  assert.equal(result.views.find((view) => view.id === 'api-view').name, 'Power Pages Web API Columns');
  assert.equal(result.views.find((view) => view.id === 'api-view').entity, 'account');
});
// @test-kind unproven: an inactive basic form metadata row (statecode 1) is ignored wherever form metadata applies (portal-field.mjs formMetadataApplies), so its on-save value is not a save field and its editor binding needs no editor assets
test('an inactive basic form metadata row adds no on-save field and no rich text editor column', async (t) => {
  const root = await fixture(t, {
    'Solution/Entities/Contact/Entity.xml': entity.replace(
      '</attributes>',
      '<attribute PhysicalName="modifiedcontact"><LogicalName>modifiedcontact</LogicalName><Type>lookup</Type></attribute></attributes>',
    ),
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': form('Friendly name'),
  });
  const onSave = {
    kind: 'basicformmetadata',
    adx_entityform: 'basic-form',
    adx_attributelogicalname: 'modifiedcontact',
    adx_setvalueonsave: true,
    adx_onsavetype: 100000002,
    adx_onsavefromattribute: 'contactid',
  };
  const saveFields = async (records) => {
    const site = portal();
    site.records = records;
    return (await importSolutionMetadata(root, { portal: site })).componentSchemas['basic-form'].onSaveFields ?? [];
  };
  assert.equal((await saveFields([onSave])).length, 1);
  assert.deepEqual(await saveFields([{ ...onSave, statecode: 1 }]), []);
  const { captureRichTextAssets } = await import('../lib/richtext-assets.mjs');
  const live = { origin: 'https://portal.example.test', status: () => ({ connected: true }) };
  const schemas = {
    'basic-form': {
      fields: [{ name: 'x_body', richText: { name: 'MscrmControls.RichTextEditor.RichTextEditorControl' } }],
    },
  };
  const editor = {
    kind: 'basicformmetadata',
    adx_entityform: 'basic-form',
    adx_type: 100000000,
    adx_attributelogicalname: 'x_body',
    adx_controlstyle: 756150001,
  };
  assert.equal((await captureRichTextAssets(null, live, { schemas, portal: { records: [editor] } })).required, true);
  const inactive = await captureRichTextAssets(null, live, {
    schemas,
    portal: { records: [{ ...editor, adx_statecode: 1 }] },
  });
  assert.equal(inactive.skipped, 'NO_RICH_TEXT_FIELDS');
});

test('imports actual unpacked solution shapes and maps portal form tab and saved query', async (t) => {
  const root = await fixture(t, {
    'Solution/Entities/Contact/Entity.xml': entity,
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': form('Friendly name'),
    'Solution/Entities/Contact/SavedQueries/{view-id}.xml': view,
  });
  const result = await importSolutionMetadata(root, { portal: portal() });
  assert.equal(result.filesRead, 3);
  assert.equal(result.summary.resolved.forms, 1);
  const schema = result.componentSchemas['basic-form'];
  assert.equal(schema.formId, 'form-id');
  assert.equal(schema.fields[0].id, 'name-control');
  assert.equal(schema.fields[0].required, true);
  assert.equal(schema.fields[0].maxLength, 120);
  assert.equal(schema.layout[0].columns[0].sections[0].label, 'General > label');
  assert.match(result.componentSchemas.list.fetchXml, /<entity name="contact">/);
  assert.equal(result.componentSchemas.list.fields[0].width, 200);
  assert.match(result.fingerprint, /^[a-f\d]{64}$/);
  assert.deepEqual(result.diagnostics, []);
});

test('quick form bindings and subgrid metadata remain separate from editable payload fields', async (t) => {
  const xml = form('Name').replace(
    '</row>',
    '<cell showlabel="false"><control id="CustomerDetails" datafieldname="fullname"><parameters><QuickForms>&lt;QuickFormIds&gt;&lt;QuickFormId entityname="account"&gt;quick-form&lt;/QuickFormId&gt;&lt;/QuickFormIds&gt;</QuickForms></parameters></control></cell><cell><control id="Children" indicationOfSubgrid="true"><parameters><TargetEntityType>contact</TargetEntityType><RelationshipName>contact_children</RelationshipName><ViewId>view-id</ViewId><EnableQuickFind>true</EnableQuickFind><RecordsPerPage>4</RecordsPerPage></parameters></control></cell></row>',
  );
  const root = await fixture(t, {
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': xml,
    'Solution/Entities/Account/FormXml/quick/{quick-form}.xml': form('Quick name')
      .replace('{form-id}', '{quick-form}')
      .replace('Portal edit', 'Quick details'),
    'Solution/Entities/Contact/SavedQueries/{view-id}.xml': view,
  });
  const result = await importSolutionMetadata(root, { portal: portal() });
  const schema = result.componentSchemas['basic-form'];
  assert.equal(schema.fields.length, 1);
  const cells = schema.layout[0].columns[0].sections[0].rows[0];
  assert.equal(cells[1].type, 'quickform');
  assert.equal(cells[1].schema.fields[0].label, 'Quick name');
  assert.equal(cells[1].showLabel, false);
  assert.equal(cells[2].type, 'subgrid');
  assert.equal(cells[2].relationship, 'contact_children');
  assert.equal(cells[2].searchEnabled, true);
  assert.equal(cells[2].recordsPerPage, 4);
  assert.match(cells[2].fetchXml, /<entity name="contact">/);
});
test('explicit last root wins with recorded source layer conflict and no deployed inference', async (t) => {
  const first = await fixture(t, {
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': form('First'),
  });
  const last = await fixture(t, {
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': form('Second'),
  });
  const result = await importSolutionMetadata([first, last], {
    portal: portal(),
  });
  assert.equal(result.componentSchemas['basic-form'].fields[0].label, 'Second');
  assert.equal(
    result.diagnostics.find((d) => d.code === 'SOLUTION_LAYER_VARIANTS').selected,
    await fs.realpath(path.join(last, 'Solution/Entities/Contact/FormXml/main/{form-id}.xml')),
  );
});
test('an absent form tab falls back to the first visible tab; unknown declarations and malformed XML fail', async (t) => {
  const root = await fixture(t, {
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': form('Name'),
  });
  const p = portal();
  p.forms[0].metadata.adx_tabname = 'Absent';
  // Legacy tab selection: name, else label, else
  // the first visible tab; the fallback is reported.
  const result = await importSolutionMetadata(root, { portal: p });
  const schema = result.componentSchemas['basic-form'];
  assert.deepEqual(schema.tabSelection, { requested: 'Absent', matched: 'first-visible', tab: 'tab_1' });
  assert.deepEqual(
    schema.fields.map((field) => field.name),
    ['fullname'],
  );
  const fallback = result.diagnostics.find((d) => d.code === 'SYSTEMFORM_TAB_FALLBACK');
  assert.deepEqual(
    [fallback.id, fallback.formId, fallback.requested, fallback.tab],
    ['basic-form', 'form-id', 'Absent', 'tab_1'],
  );
  assert.ok(!result.diagnostics.some((d) => d.code === 'SYSTEMFORM_MAPPING_ERROR'));
  // A label match is not a fallback.
  p.forms[0].metadata.adx_tabname = 'General';
  const labelled = await importSolutionMetadata(root, { portal: p });
  assert.equal(labelled.componentSchemas['basic-form'].tabSelection.matched, 'label');
  assert.ok(!labelled.diagnostics.some((d) => d.code === 'SYSTEMFORM_TAB_FALLBACK'));
  // Without a visible tab nothing renders and the diagnostic says so.
  const hidden = await fixture(t, {
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': form('Name').replace(
      '<tab name="tab_1" id="tab-id">',
      '<tab name="tab_1" id="tab-id" visible="false">',
    ),
  });
  p.forms[0].metadata.adx_tabname = 'Absent';
  const none = await importSolutionMetadata(hidden, { portal: p });
  assert.equal(none.componentSchemas['basic-form'].tabSelection.matched, 'none');
  assert.match(none.diagnostics.find((d) => d.code === 'SYSTEMFORM_TAB_FALLBACK').message, /no visible tab/);
  assert.throws(() => parseSolutionXml('<!DOCTYPE x><x></x>'), /declarations/);
  assert.throws(() => parseSolutionXml('<x><y></x>'), /Malformed/);
});

test('several active systemforms with the form name: the first is used and the candidates are reported', async (t) => {
  const root = await fixture(t, {
    'Solution/Entities/Contact/FormXml/main/{form-a}.xml': form('First').replace('{form-id}', '{form-a}'),
    'Solution/Entities/Contact/FormXml/main/{form-b}.xml': form('Second').replace('{form-id}', '{form-b}'),
  });
  const result = await importSolutionMetadata(root, { portal: portal() });
  const schema = result.componentSchemas['basic-form'];
  const ambiguous = result.diagnostics.find((d) => d.code === 'SYSTEMFORM_NAME_AMBIGUOUS');
  assert.ok(ambiguous, JSON.stringify(result.diagnostics));
  assert.deepEqual(ambiguous.candidates.map((candidate) => candidate.formId).sort(), ['form-a', 'form-b']);
  assert.equal(ambiguous.formId, ambiguous.candidates[0].formId);
  assert.equal(schema.formId, ambiguous.formId);
  assert.equal(schema.fields[0].label, ambiguous.formId === 'form-a' ? 'First' : 'Second');
  // A form ID on the basic form selects the form without ambiguity.
  const p = portal();
  p.forms[0].metadata.adx_formid = 'form-b';
  const chosen = await importSolutionMetadata(root, { portal: p });
  assert.equal(chosen.componentSchemas['basic-form'].fields[0].label, 'Second');
  assert.ok(!chosen.diagnostics.some((d) => d.code === 'SYSTEMFORM_NAME_AMBIGUOUS'));
});

test('a saved query FetchXML held in CDATA imports to the same FetchXML as its entity-escaped markup', async (t) => {
  // Both saved queries carry the same FetchXML: an `&amp;` value and a `&lt;` value, each read literally once.
  const fetchXml =
    '<fetch><entity name="contact"><attribute name="fullname"></attribute><filter><condition attribute="fullname" operator="eq" value="a &amp; b"></condition><condition attribute="fullname" operator="ne" value="a &lt; b"></condition></filter></entity></fetch>';
  const viewFetch = '<fetchxml><fetch><entity name="contact"><attribute name="fullname"/></entity></fetch></fetchxml>';
  const savedQuery = (fetchxmlElement) => view.replace(viewFetch, () => fetchxmlElement);
  const importedFetchXml = async (xml) => {
    const root = await fixture(t, { 'Solution/Entities/Contact/SavedQueries/{view-id}.xml': xml });
    return (await importSolutionMetadata(root, { portal: portal() })).componentSchemas.list.fetchXml;
  };
  // The text form is the same FetchXML escaped as character data, so one reader decode yields it.
  const escapedText = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const conditionValues = (node) =>
    node.name === 'condition' ? [node.attrs.value] : node.children.flatMap(conditionValues);
  const fromCdata = await importedFetchXml(savedQuery(`<fetchxml><![CDATA[${fetchXml}]]></fetchxml>`));
  const fromEscaped = await importedFetchXml(savedQuery(`<fetchxml>${fetchXml}</fetchxml>`));
  const fromText = await importedFetchXml(savedQuery(`<fetchxml>${escapedText(fetchXml)}</fetchxml>`));
  assert.equal(fromCdata, fetchXml);
  assert.equal(fromEscaped, fetchXml);
  assert.equal(fromText, fetchXml);
  for (const imported of [fromCdata, fromEscaped, fromText]) {
    const fetch = parseXmlDocument(imported, { root: 'fetch' });
    assert.equal(fetch.name, 'fetch');
    assert.deepEqual(conditionValues(fetch), ['a & b', 'a < b']);
  }
});

test('quick form dependencies come from XML elements, including single-quoted nested forms', async (t) => {
  const form = `<systemform><formid>profile</formid><form><parameters>
    <QuickForms>&lt;QuickFormIds&gt;&lt;QuickFormId entityname='x_single'&gt;a&lt;/QuickFormId&gt;&lt;/QuickFormIds&gt;</QuickForms>
    <QuickForms>&lt;QuickForms&gt;&lt;QuickFormId entityname=&quot;x_encoded&quot;/&gt;&lt;/QuickForms&gt;</QuickForms>
    <QuickForms><QuickFormId entityname="x_direct"/></QuickForms>
    <QuickForms><![CDATA[<QuickForms><QuickFormId entityname='x_cdata'/></QuickForms>]]></QuickForms>
    <QuickForms>&lt;NotQuickFormId entityname="x_wrong"/&gt;</QuickForms>
    <description>&lt;QuickFormId entityname="x_text"/&gt;</description>
    <!-- <QuickFormId entityname="x_comment"/> -->
  </parameters></form></systemform>`;
  for (const root of [
    await fixture(t, { 'Entities/x_person/FormXml/main/profile.xml': form }),
    await fixture(t, {
      'Entities/x_person/Entity.xml': `<Entity><Name>x_person</Name><FormXml>${form}</FormXml></Entity>`,
    }),
  ]) {
    const metadata = await importSolutionMetadata(root, { entities: ['x_person'] });
    assert.deepEqual(metadata.requestedTables, ['x_person', 'x_single', 'x_encoded', 'x_direct', 'x_cdata']);
  }
});

test('filtered metadata follows cyclic view and table references across Solution formats', async (t) => {
  const loose = {};
  const yaml = { 'solutions/Choice/solution.yml': 'UniqueName: Choice' };
  const entities = [];
  for (const [name, group, link, target] of [
    ['x_parent', 'main', 'DefaultViewId', 'line-view'],
    ['x_line', 'quick', 'TargetEntityType', 'x_region'],
    ['x_region', 'main', 'TargetEntityType', 'x_parent'],
    ['x_unused', 'card', 'TargetEntityType', 'x_missing'],
  ]) {
    const table = (body) =>
      `<Entity><Name>${name}</Name><EntityInfo><entity Name="${name}"/></EntityInfo>${body}</Entity>`;
    const forms = `<forms type="${group}"><systemform><formid>${name}</formid><form><parameters><${link}>${target}</${link}></parameters></form></systemform></forms>`;
    const view = '<savedquery><savedqueryid>line-view</savedqueryid></savedquery>';
    const queries = name === 'x_line' ? `<SavedQueries>${view}</SavedQueries>` : '';
    entities.push(table(`<FormXml>${forms}</FormXml>${queries}`));
    loose[`Entities/${name}/Entity.xml`] = table('');
    loose[`Entities/${name}/FormXml/main/${name}.xml`] = forms;
    yaml[`entities/${name}/entity.yml`] = `Name: ${name}`;
    yaml[`entities/${name}/formxml/main/${name}.yml`] = JSON.stringify({
      forms: { '@type': group, systemform: { formid: name, form: { parameters: { [link]: target } } } },
    });
    if (queries) {
      loose['Entities/x_line/SavedQueries/alternate-file.XML'] = view;
      yaml['entities/x_line/savedqueries/line-view.yml'] = 'savedqueryid: line-view';
    }
  }
  const packed = `<ImportExportXml><Entities>${entities.join('')}</Entities></ImportExportXml>`;
  const archive = writeSolutionAssetEntries([{ name: 'customizations.xml', data: Buffer.from(packed) }]);
  const archiveRoot = await fixture(t, { 'packed.zip': archive });
  for (const root of [
    await fixture(t, loose),
    await fixture(t, { 'Other/Customizations.xml': packed }),
    path.join(archiveRoot, 'packed.zip'),
    await fixture(t, yaml),
  ]) {
    const metadata = await importSolutionMetadata(root, { entities: ['x_parent'] });
    assert.deepEqual(metadata.requestedTables, ['x_parent', 'x_line', 'x_region'], root);
    assert.deepEqual(Object.keys(metadata.entities).sort(), ['x_line', 'x_parent', 'x_region'], root);
    assert.deepEqual(
      metadata.views.map((view) => view.id),
      ['line-view'],
      root,
    );
    assert.deepEqual(
      Object.fromEntries(metadata.forms.map((row) => [row.entity, row.formType])),
      {
        x_parent: 'main',
        x_line: 'quick',
        x_region: 'main',
      },
      root,
    );
  }
});

test('lookup DefaultViewId imports its dependent table and preserves the exact saved query', async (t) => {
  const lookupForm = form('Country').replace(
    'disabled="false"/>',
    'disabled="false"><parameters><DefaultViewId>{country-view}</DefaultViewId></parameters></control>',
  );
  const countryView = view
    .replaceAll('view-id', 'country-view')
    .replaceAll('contact', 'country')
    .replaceAll('fullname', 'shortname');
  const root = await fixture(t, {
    'Entities/contact/Entity.xml': entity,
    'Entities/contact/FormXml/main/{form-id}.xml': lookupForm,
    'Entities/country/SavedQueries/{country-view}.xml': countryView,
  });
  const p = portal();
  p.lists = [];
  const result = await importSolutionMetadata(root, { portal: p });
  const field = result.componentSchemas['basic-form'].fields[0];
  assert.equal(field.lookupView.entity, 'country');
  assert.equal(field.lookupView.id, 'country-view');
  assert.equal(field.lookupView.fields[0].name, 'shortname');
  assert.match(field.lookupView.fetchXml, /<entity name="country">/);
});

test('a lookup control with related records filtering imports its relationship and dependent column', async (t) => {
  const related = (parameters) =>
    form('Country').replace('disabled="false"/>', `disabled="false"><parameters>${parameters}</parameters></control>`);
  const imported = async (parameters) => {
    const root = await fixture(t, {
      'Entities/contact/Entity.xml': entity,
      'Entities/contact/FormXml/main/{form-id}.xml': related(parameters),
    });
    const p = portal();
    p.lists = [];
    return (await importSolutionMetadata(root, { portal: p })).componentSchemas['basic-form'].fields[0];
  };
  const field = await imported(
    '<AllowFilterOff>false</AllowFilterOff><FilterRelationshipName>sample_country_region</FilterRelationshipName>' +
      '<DependentAttributeName>contact.sample_regionid</DependentAttributeName><DependentAttributeType>sample_region</DependentAttributeType>',
  );
  assert.deepEqual(field.lookupRelatedFilter, {
    relationship: 'sample_country_region',
    entity: 'sample_region',
    attribute: 'sample_regionid',
    allowFilterOff: false,
  });
  assert.equal((await imported('<AllowFilterOff>true</AllowFilterOff>')).lookupRelatedFilter, undefined);
});

// @test-kind unproven: a lookup control with the view picker enabled offers its other AvailableViewIds beside the default view; a portal script that selects a non-default view by name in the lookup dialog relies on it. No recorded capture.
test('lookup AvailableViewIds join the default view unless the view picker is disabled', async (t) => {
  const parameters = (picker) =>
    `<parameters><DisableViewPicker>${picker}</DisableViewPicker><DefaultViewId>{country-view}</DefaultViewId><AvailableViewIds>{other-view},{country-view},{contact-view},{missing-view}</AvailableViewIds></parameters>`;
  const countryView = (id, name) =>
    view
      .replaceAll('view-id', id)
      .replaceAll('contact', 'country')
      .replaceAll('fullname', 'shortname')
      .replace('Portal countrys', name);
  const lookup = async (picker) => {
    const root = await fixture(t, {
      'Entities/contact/Entity.xml': entity,
      'Entities/contact/FormXml/main/{form-id}.xml': form('Country').replace(
        'disabled="false"/>',
        `disabled="false">${parameters(picker)}</control>`,
      ),
      'Entities/contact/SavedQueries/{contact-view}.xml': view.replaceAll('view-id', 'contact-view'),
      'Entities/country/SavedQueries/{country-view}.xml': countryView('country-view', 'Default countries'),
      'Entities/country/SavedQueries/{other-view}.xml': countryView('other-view', 'Other countries'),
    });
    const p = portal();
    p.lists = [];
    const metadata = await importSolutionMetadata(root, { portal: p });
    const field = metadata.componentSchemas['basic-form'].fields[0];
    const store = {
      resolveMapping: (name) =>
        name === 'country'
          ? { entitySet: 'countries', idColumn: 'countryid' }
          : { entitySet: 'contacts', idColumn: 'contactid' },
    };
    const model = lookupModel({
      portal: { forms: [{ id: 'basic-form', name: 'Edit contact', mode: 100000000 }], records: [] },
      // The fixture column is text; bind it as a lookup to the country table for the dialog model.
      schemas: {
        'basic-form': {
          ...metadata.componentSchemas['basic-form'],
          entity: 'contact',
          fields: [{ ...field, type: 'lookup', lookupTargets: ['country'] }],
        },
      },
      metadata,
      store,
      kind: 'entityform',
      formId: 'basic-form',
      field: 'fullname',
    });
    return { field, views: model.views.map((v) => [v.id, v.name]) };
  };
  const enabled = await lookup('false');
  assert.deepEqual(
    enabled.field.lookupOtherViews.map((v) => v.id),
    ['other-view'],
  );
  assert.deepEqual(enabled.views, [
    ['country-view', 'Default countries'],
    ['other-view', 'Other countries'],
  ]);
  const disabled = await lookup('true');
  assert.equal(disabled.field.lookupOtherViews, undefined);
  assert.deepEqual(disabled.views, [['country-view', 'Default countries']]);
});

test('notes cells without datafieldname survive exported systemform parsing', async (t) => {
  const notes =
    '<row><cell colspan="2"><labels><label description="Related notes" languagecode="1033"/></labels><control id="notescontrol" classid="{06375649-C143-495E-A496-C962E5B4488E}"/></cell></row>';
  const root = await fixture(t, {
    'Entities/contact/Entity.xml': entity,
    'Entities/contact/FormXml/main/{form-id}.xml': form('Name').replace('</rows>', notes + '</rows>'),
  });
  const metadata = await importSolutionMetadata(root, { portal: portal() });
  const cell = formCells(metadata.componentSchemas['basic-form']).find((c) => c.type === 'notes');
  assert.equal(cell.id, 'notescontrol');
  assert.equal(cell.label, 'Related notes');
  assert.equal(cell.colspan, 2);
  assert.equal(metadata.componentSchemas['basic-form'].fields.length, 1);
});

// @test-kind unproven: a notescontrol with DefaultTabId ActivitiesTab is the activity timeline, as the open-sourced portal code reads it (FormXmlCellMetadata) and Learn's "Default tab: Activities" timeline step describes; no native capture.
test('a notes cell keeps the timeline default tab of its control parameters', async (t) => {
  const timeline =
    '<row><cell><labels><label description="Timeline" languagecode="1033"/></labels><control id="notescontrol" classid="{06375649-C143-495E-A496-C962E5B4488E}"><parameters><DefaultTabId>ActivitiesTab</DefaultTabId></parameters></control></cell></row>';
  const root = await fixture(t, {
    'Entities/contact/Entity.xml': entity,
    'Entities/contact/FormXml/main/{form-id}.xml': form('Name').replace('</rows>', timeline + '</rows>'),
  });
  const metadata = await importSolutionMetadata(root, { portal: portal() });
  const cell = formCells(metadata.componentSchemas['basic-form']).find((c) => c.type === 'notes');
  assert.equal(cell.defaultTab, 'ActivitiesTab');
});

test('hidden sections keep an empty place; subgrid and web resource cells resolve by control class; lookup views carry their query type', async (t) => {
  const base = form('Name');
  const sections = `<section name="secret" visible="false" showlabel="true"><labels><label description="Secret" languagecode="1033"/></labels><rows><row><cell><labels><label description="Hidden name" languagecode="1033"/></labels><control id="hidden-name" datafieldname="fullname"/></cell></row></rows></section><section name="extras" showlabel="true"><labels><label description="Extras" languagecode="1033"/></labels><rows><row><cell rowspan="4"><labels><label description="Related" languagecode="1033"/></labels><control id="related_grid" classid="{E7A81278-8635-4D9E-8D4D-59480B391C5B}"><parameters><TargetEntityType>contact</TargetEntityType><ViewId>{view-id}</ViewId><RelationshipName>contact_children</RelationshipName></parameters></control></cell></row><row><cell showlabel="false" rowspan="2"><labels><label description="Logo" languagecode="1033"/></labels><control id="WebResource_logo" classid="{9FDF5F91-88B1-47F4-AD53-C11EFC01A01D}"><parameters><Url>acme_logo.svg</Url><Scrolling>no</Scrolling><Border>true</Border></parameters></control></cell></row></rows></section>`;
  const lookupView = view.replace(
    '<savedqueryid>{view-id}</savedqueryid>',
    '<savedqueryid>{lookup-view}</savedqueryid><isdefault>1</isdefault><querytype>64</querytype>',
  );
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/main/{form-id}.xml': base.replace(
      '</section></sections>',
      `</section>${sections}</sections>`,
    ),
    'Entities/Contact/SavedQueries/{view-id}.xml': view,
    'Entities/Contact/SavedQueries/{lookup-view}.xml': lookupView,
  });
  const site = portal();
  site.forms[0].metadata = {};
  const metadata = await importSolutionMetadata(root, { portal: site });
  const schema = metadata.componentSchemas['basic-form'];
  const [general, hidden, extras] = schema.layout[0].columns[0].sections;
  assert.equal(general.name, 'general');
  assert.deepEqual(hidden, { name: 'secret', hidden: true, rows: [] });
  assert.deepEqual(
    extras.rows.map((row) => row[0].type),
    ['subgrid', 'webresource'],
  );
  assert.equal(extras.rows[0][0].relationship, 'contact_children');
  assert.deepEqual(
    {
      url: extras.rows[1][0].url,
      scrolling: extras.rows[1][0].scrolling,
      border: extras.rows[1][0].border,
      showLabel: extras.rows[1][0].showLabel,
      rowspan: extras.rows[1][0].rowspan,
    },
    { url: 'acme_logo.svg', scrolling: 'no', border: true, showLabel: false, rowspan: 2 },
  );
  const views = Object.fromEntries(metadata.views.map((item) => [item.id, item]));
  assert.deepEqual([views['lookup-view'].queryType, views['lookup-view'].isDefault], [64, true]);
  assert.deepEqual([views['view-id'].queryType, views['view-id'].isDefault], [0, false]);
});

test('saved query layout cells marked ishidden are not grid columns', async (t) => {
  const hidden = view.replace(
    '<cell name="fullname" width="200"/>',
    '<cell name="fullname" width="200"/><cell name="fax" ishidden="1" width="100"/>',
  );
  const root = await fixture(t, {
    'Solution/Entities/Contact/Entity.xml': entity,
    'Solution/Entities/Contact/FormXml/main/{form-id}.xml': form('Friendly name'),
    'Solution/Entities/Contact/SavedQueries/{view-id}.xml': hidden,
  });
  const result = await importSolutionMetadata(root, { portal: portal() });
  assert.deepEqual(
    result.componentSchemas.list.fields.map((field) => field.name),
    ['fullname'],
  );
});

test('a control naming a target table and a view is a dataset subgrid without the subgrid class (Contact ActionCards)', async (t) => {
  const cards =
    '<row><cell showlabel="false" rowspan="6"><labels><label description="Assistant" languagecode="1033"/></labels><control id="ActionCards" classid="{F9A8A302-114E-466A-B582-6771B2AE0D92}"><parameters><ViewId>{view-id}</ViewId><RelationshipName /><TargetEntityType>contact</TargetEntityType><RecordsPerPage>4</RecordsPerPage></parameters></control></cell></row>';
  const root = await fixture(t, {
    'Entities/contact/Entity.xml': entity,
    'Entities/contact/FormXml/main/{form-id}.xml': form('Name').replace('</rows>', cards + '</rows>'),
    'Entities/contact/SavedQueries/{view-id}.xml': view.replace(
      '<cell name="fullname" width="200"/>',
      '<cell name="fullname"/><cell name="firstname" disableSorting="1"/>',
    ),
  });
  const metadata = await importSolutionMetadata(root, { portal: portal() });
  const cell = formCells(metadata.componentSchemas['basic-form']).find((c) => c.id === 'ActionCards');
  // Layout cells without a width are zero-width columns; disableSorting="1" disables the sort.
  assert.deepEqual(
    cell.fields.map((field) => [field.name, field.widthless === true, field.sortDisabled === true]),
    [
      ['fullname', true, false],
      ['firstname', true, true],
    ],
  );
  assert.deepEqual(
    {
      type: cell.type,
      entity: cell.entity,
      relationship: cell.relationship,
      showLabel: cell.showLabel,
      rowspan: cell.rowspan,
      recordsPerPage: cell.recordsPerPage,
    },
    { type: 'subgrid', entity: 'contact', relationship: '', showLabel: false, rowspan: 6, recordsPerPage: 4 },
  );
  assert.match(cell.fetchXml, /<entity name="contact">/);
});

test('systemFormSchemaFor selects the Main systemform of a table and form name, not a same-named card form', async (t) => {
  const systemform = form('Name')
    .replace(/^<forms[^>]*>/, '')
    .replace(/<\/forms>$/, '');
  const typed = (id, type, column) =>
    systemform
      .replace('{form-id}', `{${id}}`)
      .replace('<formid>', `<type>${type}</type><formid>`)
      .replace('datafieldname="fullname"', `datafieldname="${column}"`);
  const root = await fixture(t, {
    'Entities/Contact/Entity.xml': entity,
    'Entities/Contact/FormXml/main/standalone.xml': `<FormXml>${typed('card-id', 11, 'createdon')}${typed('main-id', 2, 'fullname')}</FormXml>`,
  });
  const metadata = await importSolutionMetadata(root, { portal: { ...portal(), forms: [] } });
  // A multistep step's reference read-only form: a synthetic definition with the table and form name only.
  const schema = systemFormSchemaFor(
    {
      id: 'ReadOnlyFormView_contact',
      name: 'ReadOnlyFormView_contact',
      entityName: 'contact',
      formName: 'Portal edit',
      metadata: {},
    },
    metadata,
  );
  assert.equal(schema.formId, 'main-id');
  assert.deepEqual(
    formCells(schema)
      .map((cell) => cell.name)
      .filter(Boolean),
    ['fullname'],
  );
  assert.equal(systemFormSchemaFor({ entityName: 'contact', formName: 'Other form', metadata: {} }, metadata), null);
});
