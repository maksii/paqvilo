// @test-kind contract: Paqvilo's own canvas PCF admission rules, exercised with invented manifests and controls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canvasPcfApps } from '../lib/canvas-pcf.mjs';
import { canvasSettings } from '../lib/canvas-source.mjs';
import { CANVAS_ASSETS } from '../lib/canvas-assets.mjs';
import { createCanvasApp } from '../lib/canvas-runtime.mjs';
import { createPowerFxEvaluator } from '../lib/canvas-power-fx.mjs';

const control = { name: 'Editor', control: 'CodeComponent', componentName: 'tst_Invented.Editor' };
const definition = {
  schemaName: 'tst_Invented.Editor',
  constructor: 'Invented.Editor',
  type: 'standard',
  properties: [{ name: 'Value', usage: 'bound', 'of-type': 'SingleLine.Text' }],
  events: [{ name: 'Saved' }],
  resources: [{ kind: 'code', url: '/__sim-static/pcf/invented/bundle.js' }],
};
const catalog = (entry = definition) => ({ controls: new Map([[entry.schemaName, entry]]) });
const canvasCodeComponent = (control, catalog, options) =>
  canvasPcfApps(
    [
      {
        uniqueName: 'invented',
        source: {
          app: { name: 'Invented' },
          screens: [{ name: 'Home', controls: [control] }],
          components: [],
          formulas: [],
          diagnostics: [],
        },
      },
    ],
    catalog,
    options,
  )[0].source.codeComponents[control.name];

test('Canvas PCF needs explicit trust, exact exported identity and supported manifest contracts', () => {
  assert.equal(canvasCodeComponent(control, catalog()).code, 'CANVAS_PCF_TRUST_REQUIRED');
  assert.equal(canvasCodeComponent(control, catalog(), { enabled: true }).admitted, true);
  assert.equal(
    canvasCodeComponent({ ...control, componentName: 'Other.Editor' }, catalog(), { enabled: true }).code,
    'CANVAS_PCF_MANIFEST_UNAVAILABLE',
  );
  assert.equal(
    canvasCodeComponent(control, catalog({ ...definition, dataset: true }), { enabled: true }).code,
    'CANVAS_PCF_DATASET_UNSUPPORTED',
  );
  assert.equal(
    canvasCodeComponent(control, catalog({ ...definition, features: [{ name: 'WebAPI', required: 'true' }] }), {
      enabled: true,
    }).code,
    'CANVAS_PCF_FEATURE_UNSUPPORTED',
  );
  assert.equal(
    canvasCodeComponent(
      control,
      catalog({ ...definition, properties: [{ name: '__proto__', usage: 'bound', 'of-type': 'SingleLine.Text' }] }),
      { enabled: true },
    ).code,
    'CANVAS_PCF_PROPERTY_UNSUPPORTED',
  );
  assert.equal(
    canvasCodeComponent(control, catalog({ ...definition, events: [{ name: 'constructor' }] }), { enabled: true }).code,
    'CANVAS_PCF_EVENT_UNSUPPORTED',
  );
});

// @test-kind contract: mirage/docs/canvas-apps.md: a trusted control without a declared local code resource is refused
test('Canvas PCF refuses a control whose code resource is missing or not a local exported resource', () => {
  for (const resources of [[], [{ kind: 'code', url: 'https://cdn.invalid/bundle.js' }]])
    assert.equal(
      canvasCodeComponent(control, catalog({ ...definition, resources }), { enabled: true }).code,
      'CANVAS_PCF_RESOURCE_UNAVAILABLE',
    );
});

test('Canvas PCF only admits virtual controls with exact local platform libraries', () => {
  const virtual = { ...definition, type: 'virtual', libraries: [{ name: 'React', version: '18.2.0' }] };
  assert.equal(canvasCodeComponent(control, catalog(virtual), { enabled: true }).code, 'PCF_VIRTUAL_UNSUPPORTED');
  const descriptor = canvasCodeComponent(control, catalog(virtual), {
    enabled: true,
    platformLibraries: [
      { name: 'React', version: '18.2.0', url: '/_apps/client/react.js' },
      { name: 'ReactDOM', version: '18.2.0', url: '/_apps/client/react-dom.js' },
    ],
  });
  assert.equal(descriptor.admitted, true);
  assert.equal(descriptor.platformLibraries.length, 2);
});

test('Canvas app descriptors preserve source and expose exact manifest output/event metadata', () => {
  const source = {
    app: { name: 'Invented' },
    screens: [{ name: 'Home', controls: [control] }],
    components: [],
    formulas: [],
    diagnostics: [],
  };
  const result = canvasPcfApps([{ uniqueName: 'invented', source }], catalog(), { enabled: true })[0];
  assert.equal(source.codeComponents, undefined);
  assert.deepEqual(result.source.codeComponents.Editor.events, ['Saved']);
  assert.deepEqual(result.source.codeComponents.Editor.properties, [
    { name: 'Value', usage: 'bound', ofType: 'SingleLine.Text', required: false },
  ]);
  assert.deepEqual(canvasSettings({ codeComponents: true }), { codeComponents: true });
  assert.throws(() => canvasSettings({ codeComponents: 'yes' }), /must be true or false/);
});

test('Canvas PCF defaults preserve Power Fx expressions and type scalar literal defaults', () => {
  const property = (name, ofType, extra) => ({ name, usage: 'input', 'of-type': ofType, ...extra });
  const descriptor = canvasCodeComponent(
    control,
    catalog({
      ...definition,
      properties: [
        property('Count', 'Whole.None', { 'default-value': '3' }),
        property('Enabled', 'TwoOptions', { 'default-value': 'false' }),
        property('Width', 'Whole.None', { 'default-value': '99', 'pfx-default-value': 'Parent.Width / 2' }),
      ],
    }),
    { enabled: true },
  );
  assert.equal(descriptor.admitted, true);
  assert.equal(descriptor.properties[0].defaultValue, 3);
  assert.equal(descriptor.properties[1].defaultValue, false);
  assert.equal(descriptor.properties[2].defaultFormula, 'Parent.Width / 2');
  assert.equal(descriptor.properties[2].defaultValue, undefined);
  assert.equal(
    canvasCodeComponent(
      control,
      catalog({ ...definition, properties: [property('Bad', 'Whole.None', { 'default-value': 'bad' })] }),
      { enabled: true },
    ).code,
    'CANVAS_PCF_DEFAULT_UNSUPPORTED',
  );
});

const objectOutput = {
  ...definition,
  properties: [
    { name: 'Schema', usage: 'input', 'of-type': 'SingleLine.Text', hidden: 'true' },
    { name: 'Data', usage: 'output', 'of-type': 'Object', 'default-value': '' },
  ],
  propertyDependencies: [{ input: 'Schema', output: 'Data', 'required-for': 'schema' }],
};

// @test-kind compatibility+security: Microsoft Learn PCF object-output sample uses a declared schema input and output dependency. Manifest trust is still required.
test('Canvas PCF admits a trusted Object output only with its declared schema dependency', () => {
  const admit = (entry) => canvasCodeComponent(control, catalog(entry), { enabled: true });
  assert.equal(canvasCodeComponent(control, catalog(objectOutput)).code, 'CANVAS_PCF_TRUST_REQUIRED');
  const entry = admit(objectOutput);
  assert.equal(entry.admitted, true);
  assert.deepEqual(entry.properties[1], {
    name: 'Data',
    usage: 'output',
    ofType: 'Object',
    required: false,
    schemaInput: 'Schema',
  });
  const [input, output] = objectOutput.properties;
  for (const changes of [
    { propertyDependencies: [] },
    { propertyDependencies: [{ input: 'Other', output: 'Data', 'required-for': 'schema' }] },
    { propertyDependencies: [...objectOutput.propertyDependencies, ...objectOutput.propertyDependencies] },
    { properties: [input, input, output] },
    { properties: [input, output, output] },
    { properties: [input, output, { ...output, usage: 'input', 'of-type': 'SingleLine.Text' }] },
    { properties: [input, { ...output, usage: 'bound' }] },
    { properties: [input, { ...output, usage: 'input' }] },
    { properties: [{ ...input, usage: 'output' }, output] },
  ])
    assert.equal(admit({ ...objectOutput, ...changes }).code, 'CANVAS_PCF_PROPERTY_UNSUPPORTED');
});

// @test-kind security+contract: a Canvas action accepts bounded JSON from declared Object outputs, and failures leave the original value intact
test('Canvas PCF object outputs are readable by Power Fx and invalid values cannot change the app', async () => {
  const source = {
    tree: { screens: [{ name: 'Home', controls: [control] }] },
    codeComponents: { Editor: canvasCodeComponent(control, catalog(objectOutput), { enabled: true }) },
    formulas: [{ owner: 'Editor', property: 'OnChange', text: '=Set(caption, Editor.Data.details.Name)' }],
  };
  const app = createCanvasApp({ app: { uniqueName: 'objects', source }, evaluator: createPowerFxEvaluator() });
  await app.start();
  const send = (Data) => app.act({ action: 'codecomponent', control: 'Editor', values: { Data } });
  const data = { details: { Name: 'Invented' }, rows: [{ Count: 2, Valid: true }] };
  const result = await send(data);
  assert.equal(result.snapshot.variables.caption, 'Invented');
  assert.deepEqual(result.snapshot.screens[0].controls[0].properties.Data, data);
  for (const bad of [
    7,
    'x',
    { rows: [Infinity] },
    { details: { constructor: 'bad' } },
    { rows: Array(5000).fill(true) },
  ])
    await assert.rejects(send(bad), { code: 'CanvasInputInvalid' });
  data.details.Name = 'Changed outside the app';
  assert.equal(app.snapshot().screens[0].controls[0].properties.Data.details.Name, 'Invented');
});

test('Canvas source revisions include enums and media bytes and reuse unchanged preparation', () => {
  const source = {
    app: { name: 'Invented' },
    screens: [{ name: 'Home', controls: [] }],
    components: [],
    formulas: [],
    diagnostics: [],
    enums: { 'State (Invented)': { Active: 0 } },
  };
  const entries = [{ uniqueName: 'invented', source }],
    components = catalog();
  const first = canvasPcfApps(entries, components)[0];
  assert.equal(canvasPcfApps(entries, components)[0], first);
  source.enums = { 'State (Invented)': { Active: 1 } };
  const second = canvasPcfApps(entries, components)[0];
  assert.notEqual(second.source.revision, first.source.revision);
  source[CANVAS_ASSETS] = new Map([['logo.png', { type: 'image/png', data: Buffer.from('private-media-marker') }]]);
  const third = canvasPcfApps(entries, components)[0];
  source[CANVAS_ASSETS] = new Map([['logo.png', { type: 'image/png', data: Buffer.from('two') }]]);
  assert.notEqual(canvasPcfApps(entries, components)[0].source.revision, third.source.revision);
  assert.equal(JSON.stringify(third.source).includes('private-media-marker'), false);
});
