// @test-kind observation: recorded on the hosted site, code components on a basic edit form, two runs each: what a save with a refused, an empty or a malformed component value answers and stores
// A save of a form whose columns code components show. Invented control, loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { basicForm, formMetadata, rowId, ticketSite } from './support/ticket-forms-site.mjs';

const TICKET = rowId('d', 1);
const CONTROL = 'inv_Invented.Probe';
const component = (name, type) => ({
  name: CONTROL,
  boundAttributes: [name],
  parameters: { value: { kind: 'binding', column: name, type } },
});
const FIELDS = [
  ['x_name', 'text', 'Ticker', 'SingleLine.Text', { maxLength: 10 }],
  ['x_count', 'number', 'Count', 'Whole.None', { dataverseType: 'int', minimum: -100000, maximum: 100000 }],
  ['x_flag', 'boolean', 'Flag', 'TwoOptions', {}],
  ['x_other', 'boolean', 'Other', 'TwoOptions', { required: true }],
].map(([name, type, label, pcfType, more]) => ({
  name,
  type,
  label,
  codeComponent: component(name, pcfType),
  ...more,
}));

async function site(t, { otherMetadata = '' } = {}) {
  const solution = await makeTemporaryDirectory(path.join(os.tmpdir(), 'component-refused-'));
  ownedFixture(t).remove(() => fs.rm(solution, { recursive: true, force: true }));
  const control = path.join(solution, 'Controls', CONTROL);
  await fs.mkdir(control, { recursive: true });
  await fs.writeFile(
    path.join(control, 'ControlManifest.xml'),
    '<manifest><control namespace="Invented" constructor="Probe" version="1.0.0" control-type="standard"><property name="value" of-type-group="all" usage="bound"/><type-group name="all"><type>SingleLine.Text</type><type>Whole.None</type><type>TwoOptions</type></type-group><resources><code path="bundle.js" order="1"/></resources></control></manifest>',
  );
  await fs.writeFile(
    path.join(control, 'ControlManifest.xml.data.xml'),
    `<CustomControl><Name>${CONTROL}</Name></CustomControl>`,
  );
  await fs.writeFile(path.join(control, 'bundle.js'), '/* */');
  const portal = await ticketSite(t, {
    liquid: "{% entityform name: 'edit' %}",
    files: {
      'edit.basicform.yml': basicForm('edit', 'edit'),
      ...Object.fromEntries(
        FIELDS.map(({ name }, index) => [
          `${name}.basicformmetadata.yml`,
          formMetadata(
            rowId('f', index + 1),
            'edit',
            name,
            `adx_controlstyle: 756150001${name === 'x_other' ? otherMetadata : ''}`,
          ),
        ]),
      ),
    },
    schemas: { edit: { entity: 'x_ticket', mode: 100000001, fields: FIELDS } },
    options: { solutionRoots: [solution] },
    mutate: ({ mappings, tables }) => {
      mappings.x_ticket.fields.x_other.requiredLevel = 'applicationrequired';
      Object.assign(tables.x_ticket[0], { x_count: 5, x_flag: true, x_other: true });
    },
  });
  const route = `/?id=${TICKET}`;
  const stored = () => portal.rows('x_ticket').find((row) => row.x_ticketid === TICKET);
  const save = (values) => portal.submit('edit', 'UpdateButton', values, { route });
  const findings = async (code) =>
    (await (await fetch(`${portal.app.url}/_sim/api/diagnostics`)).json()).diagnostics.filter(
      (entry) => entry.code === code,
    );
  return { ...portal, route, stored, save, findings };
}

const hidden = (html, name) =>
  html
    .match(new RegExp(`<input type="hidden"[^>]*id="${name}"[^>]*>`))?.[0]
    .match(/\bvalue="([^"]*)"/)?.[1]
    .replaceAll('&quot;', '"');
const POSTED = { x_name: '"Short"', x_count: '7', x_flag: 'false', x_other: 'true' };

test('a save that Dataverse refuses shows the form with each hidden input as posted', async (t) => {
  const portal = await site(t);
  assert.equal(hidden(await portal.page(portal.route), 'x_count'), '5');
  const posted = { ...POSTED, x_name: `"${'n'.repeat(30)}"` };
  const refused = await portal.save(posted);
  assert.equal(refused.status, 200);
  assert.match(refused.html, /Ticker exceeds the maximum length of 10 characters\./);
  for (const name of ['x_name', 'x_count', 'x_flag']) assert.equal(hidden(refused.html, name), posted[name], name);
  assert.deepEqual([portal.stored().x_name, portal.stored().x_count], ['Ticket 1', 5]);
});

test('a component number outside the range is refused by the form', async (t) => {
  const portal = await site(t);
  const refused = await portal.save({ ...POSTED, x_count: '150000' });
  assert.equal(refused.status, 200);
  assert.match(refused.html, /Count must have a value between -100000 and 100000\./);
  assert.equal(portal.stored().x_count, 5);
});

test('an empty value of an application-required component column is saved as null', async (t) => {
  const portal = await site(t);
  const saved = await portal.save({ ...POSTED, x_name: '""', x_other: '""' });
  assert.equal(saved.status, 200);
  assert.match(saved.html, /Saved/);
  assert.deepEqual([portal.stored().x_name, portal.stored().x_other], [null, null]);
});

// @test-kind unproven: a requirement that the form metadata sets was not recorded for a component column, so it stays
test('a component column that the form itself requires is still asked for', async (t) => {
  const portal = await site(t, { otherMetadata: '\nadx_fieldisrequired: true' });
  const refused = await portal.save({ ...POSTED, x_other: '""' });
  assert.equal(refused.status, 200);
  assert.match(refused.html, /Other is a required field\./);
  assert.equal(portal.stored().x_other, true);
});

test('text on a component whole number answers the error page and a finding says why', async (t) => {
  const portal = await site(t);
  const refused = await portal.save({ ...POSTED, x_count: 'abc' });
  assert.equal(refused.status, 500);
  assert.equal(portal.stored().x_count, 5);
  const [finding] = await portal.findings('FORM_COMPONENT_VALUE_MALFORMED');
  assert.deepEqual([finding?.form, finding?.column], ['edit', 'x_count']);
});
