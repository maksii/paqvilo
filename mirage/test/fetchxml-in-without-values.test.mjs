// @test-kind observation: recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each signed in and two not signed in: a condition with operator="in" and no value
import test from 'node:test';
import assert from 'node:assert/strict';
import { grant, id, openPathSite, ref } from './support/permission-path-site.mjs';

const FAILED = 'Liquid error: Exception has been thrown by the target of an invocation.';
const fetchOf = (condition) =>
  `<fetch mapping="logical"><entity name="x_row"><attribute name="x_name" /><order attribute="x_name" /><filter>${condition}</filter></entity></fetch>`;
const NO_VALUE = {
  number: ['x_number', '<condition attribute="x_number" operator="in"></condition>'],
  lookup: ['x_link', '<condition attribute="x_link" operator="in"></condition>'],
  short: ['x_number', '<condition attribute="x_number" operator="in" />'],
};
const WITH_VALUE = {
  'number-value': ['<condition attribute="x_number" operator="in"><value>1</value></condition>', ['row 1']],
  'lookup-value': [
    `<condition attribute="x_link" operator="in"><value>${id('21')}</value></condition>`,
    ['row 1', 'row 3'],
  ],
};
const page = (condition) =>
  `START{% fetchxml q %}${fetchOf(condition)}{% endfetchxml %}AFTER ROWS[{{ q.results.entities | size }}]{% for r in q.results.entities %} R[{{ r.x_name }}]{% endfor %} ERROR[{{ q.error }}] XML[{{ q.xml | escape }}]END`;

function openSite(t) {
  const roles = ['Member', 'Anonymous Users'];
  const state = {
    mappings: {
      contact: { entitySet: 'contacts', idColumn: 'contactid' },
      x_target: { entitySet: 'x_targets', idColumn: 'x_targetid', nameColumn: 'x_name' },
      x_row: {
        entitySet: 'x_rows',
        idColumn: 'x_rowid',
        nameColumn: 'x_name',
        fields: {
          x_name: { dataverseType: 'nvarchar' },
          x_number: { dataverseType: 'int' },
          x_link: { dataverseType: 'lookup', targets: ['x_target'] },
        },
      },
    },
    tables: {
      contact: [{ contactid: id('0c') }],
      x_target: [{ x_targetid: id('21') }, { x_targetid: id('22') }],
      x_row: [1, 2, 3].map((n) => ({
        x_rowid: id(`1${n}`),
        x_name: `row ${n}`,
        x_number: n,
        x_link: ref(n === 2 ? '22' : '21', 'x_target'),
      })),
    },
    permissions: [grant('row', 'x_row', 'global', { roles })],
  };
  const sources = [...Object.entries(NO_VALUE).map(([name, [, condition]]) => [name, condition])];
  for (const [name, [condition]] of Object.entries(WITH_VALUE)) sources.push([name, condition]);
  return openPathSite(t, state, {
    columns: { x_row: 'x_rowid,x_name,x_number,x_link' },
    liquid: Object.fromEntries(sources.map(([name, condition]) => [name, page(condition)])),
    roles,
    files: {
      'anonymous.webrole.yml': `adx_webroleid: ${id('97')}\nadx_name: Anonymous Users\nadx_anonymoususersrole: true`,
      'inner.sitesetting.yml': 'adx_name: Webapi/error/innererror\nadx_value: true',
    },
  });
}

test('a condition "in" without a value fails where a page uses the rows, and the Web API refuses it', async (t) => {
  const site = await openSite(t);
  for (const signedIn of [true, false]) {
    for (const [name, [column, condition]] of Object.entries(NO_VALUE)) {
      const text = await site.text(`/${name}/`, { signedIn });
      // The tag prints nothing, and each use of the rows prints the text once.
      assert.ok(text.startsWith(`STARTAFTER ROWS[${FAILED}]${FAILED} ERROR[] XML[&lt;fetch`), text);
      assert.match(text, new RegExp(`attribute=&quot;${column}&quot; operator=&quot;in&quot; /&gt;`));
      const { status, body } = await site.api(`x_rows?fetchXml=${encodeURIComponent(fetchOf(condition))}`, {
        signedIn,
      });
      assert.deepEqual(
        [status, body.error.code, body.error.cdscode, body.error.innererror.code],
        [400, '9004010D', '0x80040203', '0x80040203'],
        name,
      );
      const told = `The value passed for ConditionOperator.In is empty. Attribute Name: ${column}, Attribute Id: `;
      assert.ok(body.error.innererror.message.startsWith(told), body.error.innererror.message);
    }
    for (const [name, [condition, rows]] of Object.entries(WITH_VALUE)) {
      const text = await site.text(`/${name}/`, { signedIn });
      const shown = rows.map((row) => ` R[${row}]`).join('');
      assert.ok(text.startsWith(`STARTAFTER ROWS[${rows.length}]${shown} ERROR[]`), text);
      const { body } = await site.api(`x_rows?fetchXml=${encodeURIComponent(fetchOf(condition))}`, { signedIn });
      assert.deepEqual(
        body.value.map((row) => row.x_name),
        rows,
      );
    }
  }
});
