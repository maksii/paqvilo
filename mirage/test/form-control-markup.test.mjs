// @test-kind unproven: local model of platform form markup and multiselect behavior; no reproduced native capture cited.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent } from '../lib/platform.mjs';
import { webFormsForm } from '../lib/platform-manifest.mjs';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { boundedMarkup } from './support/bounded-markup.mjs';

// A contact form exercising one control of each kind.
const ID = 'c0000000-0000-4000-8000-000000000001';
const record = {
  contactid: ID,
  fullname: 'Ada',
  emailaddress1: 'ada@example.invalid',
  telephone1: '',
  description: 'Notes',
  notes: 'Fixed',
  preferred: 2,
  donotemail: false,
  parentcustomerid: { id: 'a0000000-0000-4000-8000-000000000001', logical_name: 'account', name: 'Org' },
  birthdate: '2020-01-02',
  regions: '1,3',
};
const fields = [
  { name: 'fullname', label: 'Full name', dataverseType: 'nvarchar', maxLength: 100, required: true },
  { name: 'emailaddress1', label: 'E-mail', dataverseType: 'nvarchar', format: 'email', maxLength: 100 },
  { name: 'telephone1', label: 'Phone', dataverseType: 'nvarchar', format: 'phone', maxLength: 50 },
  { name: 'description', label: 'Description', dataverseType: 'memo', maxLength: 2000, rowspan: 1 },
  { name: 'notes', label: 'Notes', dataverseType: 'memo', maxLength: 2000, rowspan: 2, readOnly: true },
  {
    name: 'preferred',
    label: 'Preferred',
    dataverseType: 'picklist',
    required: true,
    options: [
      { value: 1, label: 'Email' },
      { value: 2, label: 'Phone' },
    ],
  },
  {
    name: 'donotemail',
    label: 'Do not e-mail',
    dataverseType: 'boolean',
    controlClassId: '{3EF39988-22BB-4F0B-BBBE-64B5A3748AEE}',
    options: [
      { value: 0, label: 'Allow' },
      { value: 1, label: 'Do not allow' },
    ],
  },
  { name: 'parentcustomerid', label: 'Company', dataverseType: 'lookup', lookupTargets: ['account'] },
  {
    name: 'birthdate',
    label: 'Birthday',
    dataverseType: 'datetime',
    format: 'date',
    dateTimeBehavior: 'TimeZoneIndependent',
  },
  {
    name: 'regions',
    label: 'Regions',
    dataverseType: 'multiselectpicklist',
    options: [
      { value: 1, label: 'North' },
      { value: 2, label: 'East' },
      { value: 3, label: 'South' },
    ],
  },
];
const layout = [
  {
    name: 'general',
    columns: [
      {
        sections: [
          {
            name: 'details',
            label: 'Details',
            showLabel: true,
            rows: fields.map((field) => [{ name: field.name, label: field.label, rowspan: field.rowspan }]),
          },
          { name: '', label: '', showLabel: false, rows: [] },
        ],
      },
    ],
  },
];
async function render(
  mode,
  schema = { entity: 'contact', title: 'Contact', fields, layout },
  { settings, args, modal } = {},
) {
  const store = {
    resolveMapping: (entity) =>
      entity === 'account'
        ? { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name' }
        : {
            entitySet: 'contacts',
            idColumn: 'contactid',
            relationships: { parentcustomerid_account: { from: 'parentcustomerid', entity: 'account', many: false } },
          },
    get: async () => record,
    query: async () => ({ value: [] }),
  };
  const portal = {
    forms: [{ id: 'form', name: 'Contact', mode }],
    records: [],
    website: { id: 'site' },
    pages: [],
    settings,
  };
  const schemas = { form: schema };
  return renderComponent(
    'entityform',
    'form',
    { user: { id: 'current' }, request: { params: { id: ID } } },
    { portal, store, schemas, args, modal },
  );
}
const element = (html, pattern) => {
  const match = boundedMarkup(html).match(pattern);
  assert.ok(match, `missing ${pattern}`);
  return match[0];
};

// @test-kind contract: attached forms, modal forms and Bootstrap 5 keep their field-level read-only markup.
test('display-only lookup class handling stays scoped to an inline Bootstrap 3 edit form', async () => {
  const lookup = { name: 'relatedrecordid', label: 'Related record', dataverseType: 'lookup', readOnly: true };
  const schema = {
    entity: 'contact',
    title: 'Contact',
    fields: [lookup],
    layout: [{ name: 'general', columns: [{ sections: [{ name: 'details', rows: [[lookup]] }] }] }],
  };
  for (const options of [
    { args: { pp_page_control: true } },
    { modal: true },
    { settings: { 'Site/BootstrapV5Enabled': 'true' } },
  ]) {
    const html = await render(100000001, schema, options);
    assert.match(element(html, /<input [^>]*id="relatedrecordid_name"[^>]*>/), /class="[^"]+ readonly" readonly=""/);
  }
});

test('configured FormXml honors an authored one-row textarea while keeping its other default heights', async () => {
  const cells = [
    ['description', ' rowspan="1"'],
    ['notes', ' rowspan="3"'],
    ['extra', ''],
  ];
  const formXml = `<form>${cells.map(([name, attrs]) => `<cell${attrs}><control datafieldname="${name}"/></cell>`).join('')}</form>`;
  const html = await render(100000001, {
    entity: 'contact',
    formXml,
    fieldTypes: { description: { dataverseType: 'memo' }, notes: 'textarea', extra: 'textarea' },
  });
  assert.match(element(html, /<textarea [^>]*id="description"[^>]*>/), / rows="1"/);
  assert.match(element(html, /<textarea [^>]*id="notes"[^>]*>/), / rows="4"/);
  assert.match(element(html, /<textarea [^>]*id="extra"[^>]*>/), / rows="4"/);
});

test('an explicit layout cell supplies the one-row textarea span in a read-only Basic Form', async () => {
  const html = await render(100000002, {
    entity: 'contact',
    fields: [
      { name: 'description', format: 'TextArea' },
      { name: 'notes', type: 'textarea', rowspan: 1 },
    ],
    layout: [
      {
        columns: [{ sections: [{ rows: [[{ name: 'description', rowspan: 1 }], [{ name: 'notes', rowspan: 3 }]] }] }],
      },
    ],
  });
  assert.match(element(html, /<textarea [^>]*id="description"[^>]*>/), / rows="1"[^>]*readonly="readonly"/);
  assert.match(element(html, /<textarea [^>]*id="notes"[^>]*>/), / rows="4"[^>]*readonly="readonly"/);
});

test('edit form: string, e-mail, phone and memo boxes carry the platform handlers and required-field labels', async () => {
  const html = await render(100000001);
  const name = element(html, /<input [^>]*id="fullname"[^>]*>/);
  assert.match(name, / aria-required="true" title="Full name is a required field." aria-label="Full name"/);
  assert.match(name, / onkeypress="javascript:return LengthError\(this, event\);"/);
  const email = element(html, /<input [^>]*id="emailaddress1"[^>]*>/);
  assert.match(email, / type="email"/);
  assert.match(email, / ondblclick="launchEmail\(this.value\);"/);
  assert.match(email, / onkeypress="javascript:return LengthError/);
  const phone = element(html, /<input [^>]*id="telephone1"[^>]*>/);
  assert.match(phone, / type="text"/);
  assert.match(phone, / placeholder="Provide a telephone number"/);
  // Bootstrap 3 memo boxes honor an authored one-row cell and keep the LimitInput/LimitPaste handlers.
  const memo = element(html, /<textarea [^>]*id="description"[^>]*>/);
  assert.match(memo, / rows="1"/);
  assert.match(
    memo,
    / onkeydown="javascript:return LimitInput\(this, event\);" oninput="javascript:return LimitInput\(this, event\);" onpaste="javascript:return LimitPaste\(this, event\);"/,
  );
  assert.match(
    element(html, /<textarea [^>]*id="notes"[^>]*>/),
    / rows="4"[^>]*class="textarea form-control {2}readonly"[^>]*readonly="readonly"/,
  );
  // A field-level read-only cell has no validator container.
  assert.match(html, /<label for="notes" id="notes_label" class="field-label">Notes<\/label><\/div>/);
  // Option sets: an empty "Select" option, required="" on a required dropdown.
  const picklist = element(html, /<select [^>]*id="preferred"[^>]*>.*?<\/select>/);
  assert.match(
    picklist,
    /class="form-control picklist " onchange="setIsDirty\(this.id\);" required=""><option value="" label="Select" aria-label="Select"><\/option><option value="1">Email<\/option><option selected="selected" value="2">Phone<\/option>/,
  );
  // Section titles are h3 headings; an unnamed section has no data-name.
  assert.match(
    html,
    /<legend class="section-title"><h3>Details<\/h3><\/legend><table role="presentation" data-name="details"/,
  );
  assert.match(html, /<fieldset aria-label=""><table role="presentation" class="section">/);
  // Date columns state their solution DateTimeBehavior.
  assert.match(
    element(html, /<input [^>]*id="birthdate"[^>]*>/),
    / data-type="date"[^>]*data-behavior="TimeZoneIndependent"/,
  );
  // The panel keeps its default button handler.
  assert.match(
    html,
    /id="EntityFormPanel"[^>]*onkeypress="javascript:return WebForm_FireDefaultButton\(event, 'UpdateButton'\)"/,
  );
});

test('multi-select choice: the PCF host, its configuration and the JSON value; the view is filled in the browser', async () => {
  const html = await render(100000001);
  // Host with a stable 32-hex id, the configuration span and an empty view (the browser fills it).
  const host = element(
    html,
    /<div id="PcfControl_[0-9a-f]{32}" onchange="setIsDirty\(this\.id\);"><span id="regions_Container" class="flexbox"><span id="PcfControlConfig_regions" data-pcf-control="[^"]+" pcf-controlcontext="[^"]+"><\/span><div id="regions_ControlView" class="flexbox"><\/div><\/span><\/div>/,
  );
  const context = JSON.parse(
    /pcf-controlcontext="([^"]+)"/
      .exec(host)[1]
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&'),
  );
  assert.equal(context.ControlName, 'MscrmControls.MultiSelectPicklist.UpdMSPicklistControl');
  assert.deepEqual(
    context.ControlProperties.value_Options.map((option) => [option.Value, option.Label.UserLocalizedLabel.Label]),
    [
      [1, 'North'],
      [2, 'East'],
      [3, 'South'],
    ],
  );
  assert.equal(context.IsDisabled, false);
  assert.doesNotMatch(html, /msos-container|id="UpdMSPicklistControl/);
  // The server value is the platform's JSON array of the selected Values (the browser expands it).
  assert.match(
    html,
    /<input type="hidden" name="[^"]*\$regions" id="regions" value="\[\{&quot;Value&quot;:1\},\{&quot;Value&quot;:3\}\]">/,
  );
  // A read-only form disables the control (no onchange) and marks the container span read-only.
  const readOnly = await render(100000002);
  assert.match(
    readOnly,
    /<div id="PcfControl_[0-9a-f]{32}"><span id="regions_Container" class="flexbox" readonly="readonly">/,
  );
  assert.equal(JSON.parse(/pcf-controlcontext="([^"]+)"/.exec(readOnly)[1].replace(/&quot;/g, '"')).IsDisabled, true);
});

// @test-kind unproven+observation: the read-only markup is a local model; the lookup name box of a hosted Bootstrap 3 read-only basic form with enabled cells (2026-12 capture, raw server markup) carried readonly="readonly" without the readonly class.
test('read-only form: MakeControlsReadonly marks labels, validators, summary and controls; lists are disabled', async () => {
  const html = await render(100000002);
  assert.match(
    html,
    /<div id="EntityFormControl_form_EntityFormView" class="form-readonly entity-form" readonly="readonly">/,
  );
  assert.match(
    html,
    /<div id="ValidationSummaryEntityFormControl_form_EntityFormView" [^>]*role="alert" style="display:none;" readonly="readonly"><\/div>/,
  );
  assert.match(
    html,
    /<label for="fullname" id="fullname_label" class="field-label" readonly="readonly">Full name<\/label>/,
  );
  // Validators stay (read-only) and register with the page; the WebForms shell then submits through WebForm_OnSubmit.
  assert.match(html, /<span id="RequiredFieldValidatorfullname" style="display:none;" readonly="readonly">\*<\/span>/);
  assert.match(
    webFormsForm({ content: html }),
    /<form method="post" action="\/" onsubmit="javascript:return WebForm_OnSubmit\(\);" id="liquid_form">/,
  );
  // Text boxes: the attribute only; the "readonly" class stays field-level.
  const name = element(html, /<input [^>]*id="fullname"[^>]*>/);
  assert.match(name, / class="text form-control " /);
  assert.match(name, / readonly="readonly"/);
  assert.doesNotMatch(name, /aria-required/);
  assert.match(element(html, /<textarea [^>]*id="notes"[^>]*>/), /class="textarea form-control {2}readonly"/);
  // Dropdowns: aspNetDisabled, disabled and readonly, every option kept, no aria-disabled.
  const picklist = element(html, /<select [^>]*id="preferred"[^>]*>.*?<\/select>/);
  assert.match(
    picklist,
    /^<select name="[^"]*" id="preferred" class="aspNetDisabled form-control picklist " onchange="setIsDirty\(this.id\);" disabled="disabled" readonly="readonly"><option value="" label="Select" aria-label="Select"><\/option><option value="1">Email<\/option><option selected="selected" value="2">Phone<\/option><\/select>$/,
  );
  assert.doesNotMatch(html, /id="preferred_Value"/);
  const bool = element(html, /<select [^>]*id="donotemail"[^>]*>/);
  assert.match(
    bool,
    /class="aspNetDisabled form-control boolean-dropdown " onchange="setIsDirty\(this.id\);" disabled="disabled" readonly="readonly">/,
  );
  // The lookup name box is readonly="readonly" without the field-level "readonly" class (hosted Bootstrap 3
  // read-only basic form, cells not disabled); the server leaves the containers unfocusable
  // (the app bundle adds their tabindex for read-only lookups and option sets).
  assert.match(
    html,
    /<div class="control" data-logical-name="parentcustomerid"><div><input [^>]*class="text form-control lookup form-control " readonly="readonly"/,
  );
  assert.match(
    html,
    /<div class="control" data-logical-name="preferred"><div|<div class="control" data-logical-name="preferred"><select/,
  );
  assert.doesNotMatch(html, /data-logical-name="[^"]*" tabindex/);
  // Read-only date: the server renders the bound readonly="readonly" box alone (live response
  // body); crmentityformview-datetime.js builds the picker group in the browser.
  assert.match(
    html,
    /<input name="[^"]*\$birthdate" type="text" id="birthdate" class="datetime form-control " data-ui="datetimepicker" data-type="date" data-attribute="birthdate" data-behavior="TimeZoneIndependent" value="[^"]*" readonly="readonly"><\/div>/,
  );
  assert.doesNotMatch(html, /data-sim-date|_datepicker_description|class="datetimepicker"/);
  // No default button: no keypress handler, and an empty actions container.
  assert.doesNotMatch(html, /WebForm_FireDefaultButton/);
  assert.match(html, /<\/div><div class="actions"><\/div><\/div>/);
});

// @test-kind observation: a hosted Bootstrap 3 read-only basic form (2026-12 capture, raw server markup) rendered the name box of a lookup whose FormXml control is disabled="true" as class="text form-control lookup form-control " with readonly="readonly".
test('read-only form: a lookup its FormXml disables keeps only the readonly attribute', async () => {
  const original = fields.find((field) => field.name === 'parentcustomerid');
  original.readOnly = true;
  try {
    const html = await render(100000002);
    const nameBox = element(html, /<input [^>]*id="parentcustomerid_name"[^>]*>/);
    assert.match(nameBox, / class="text form-control lookup form-control " readonly="readonly"/);
    assert.doesNotMatch(nameBox, /class="[^"]*\breadonly\b/);
  } finally {
    delete original.readOnly;
  }
});

test('field-level read-only option set in an edit form keeps every option, aria-disabled and its value field', async () => {
  const original = fields.find((field) => field.name === 'preferred');
  original.readOnly = true;
  try {
    const html = await render(100000001);
    const picklist = element(html, /<select [^>]*id="preferred"[^>]*>.*?<\/select>/);
    assert.match(
      picklist,
      /class="readonly form-control picklist " onchange="setIsDirty\(this.id\);" disabled="disabled" aria-disabled="true"><option value="" label="Select" aria-label="Select"><\/option><option value="1">Email<\/option><option selected="selected" value="2">Phone<\/option>/,
    );
    assert.match(html, /<input type="hidden" name="[^"]*" id="preferred_Value" value="2">/);
    assert.doesNotMatch(html, /data-logical-name="preferred" tabindex/);
  } finally {
    delete original.readOnly;
  }
});

async function loadMultiSelectHost() {
  const source = await readFile(new URL('../lib/multiselect-compat.js', import.meta.url), 'utf8');
  const window = { document: { readyState: 'complete', querySelectorAll: () => [] } };
  window.window = window;
  vm.runInNewContext(source, window);
  return window;
}

test('the multi-select host stamps its launch point only on a first render with a selection; postbacks type the delete buttons', async () => {
  const window = await loadMultiSelectHost();
  const { render } = window.__ppMultiSelectHost;
  const context = {
    ControlId: 'colours',
    ControlName: 'MscrmControls.MultiSelectPicklist.UpdMSPicklistControl',
    ControlProperties: {
      value_DisplayName: 'Colours',
      value_Options: [
        { Value: 1, Label: { UserLocalizedLabel: { Label: 'Red' } } },
        { Value: 2, Label: { UserLocalizedLabel: { Label: 'Blue' } } },
      ],
    },
  };
  const first = render(context, ['1']);
  assert.match(first, /style="width: 100%;" data-lp-id="UpdMSPicklistControl\|UpdMSPicklistControl\|undefined">/);
  assert.match(first, /aria-label="Remove Red">/);
  assert.doesNotMatch(render(context, []), /data-lp-id/);
  // The postback flag comes from the configuration script of the form wrapper holding the control,
  // not from a nested element whose id shares the wrapper prefix.
  const control = {};
  const script = (holds, postback) => ({
    parentElement: { contains: (element) => holds && element === control },
    textContent: JSON.stringify(postback ? { postback: true } : {}),
  });
  window.document.querySelectorAll = () => [script(false, true), script(true, true)];
  assert.equal(window.__ppMultiSelectHost.postbackPage(control), true);
  window.document.querySelectorAll = () => [script(true, false)];
  assert.equal(window.__ppMultiSelectHost.postbackPage(control), false);
  const postback = render(context, ['1'], true);
  assert.doesNotMatch(postback, /data-lp-id/);
  assert.match(postback, /aria-label="Remove Red" type="button">/);
});

test('a disabled multi-select without a selection is marked both disabled and empty', async () => {
  const window = await loadMultiSelectHost();
  const context = {
    ControlId: 'colours',
    ControlName: 'MscrmControls.MultiSelectPicklist.UpdMSPicklistControl',
    IsDisabled: true,
    ControlProperties: {
      value_DisplayName: 'Colour column',
      value_Options: [{ Value: 1, Label: { UserLocalizedLabel: { Label: 'Red' } } }],
    },
  };
  const html = window.__ppMultiSelectHost.render(context, []);
  assert.match(html, /class="msos-container msos-disabled msos-none-selected"/);
  assert.match(html, /aria-label="Selected values for Colour column"/);
});
