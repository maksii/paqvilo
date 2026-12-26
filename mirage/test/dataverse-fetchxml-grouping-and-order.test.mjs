// @test-kind observation: direct Dataverse v9.2 GETs in sl-dec21 sl-deep-b2fbd334-2 and sl-deep-861c88ff-b
// (2026-12-21). Each test names the recorded steps. Tables, keys and values here are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchXml, queryRulesApi } from './support/dataverse-query-rules.mjs';

const text = 'x'.repeat(2000);
const all = 'odata.include-annotations="*"';
const cookie = '@Microsoft.Dynamics.CRM.fetchxmlpagingcookie';
const fetchPath = (body, attrs) => 'widgets?' + fetchXml(body, attrs);
const grouped = (name, grouping) => {
  const date = grouping == null ? '' : ` dategrouping="${grouping}"`;
  return fetchPath(
    `<attribute name="${name}" groupby="true" alias="d"${date}/><attribute name="widgetid" aggregate="count" alias="n"/>`,
    ' aggregate="true"',
  );
};

async function reads(t) {
  const { get } = await queryRulesApi(t, {
    configure(state) {
      state.mappings.widget.fields.note = { dataverseType: 'memo' };
      state.tables.widget = state.tables.widget.slice(0, 2).map((row, qty) => ({
        ...row,
        qty,
        note: text + qty,
        createdon: '2025-01-01T00:00:00Z',
        createdby: '30000000-0000-4000-8000-000000000099',
        statecode: 0,
      }));
    },
  });
  return (path, size) => get(path, { Prefer: size == null ? all : `${all},odata.maxpagesize=${size}` });
}

function refused(answer, code, message, status = 400) {
  assert.equal(answer.status, status);
  assert.equal(answer.json.error.code, code);
  assert.equal(answer.json.error.message, message);
}

// sl-dec21 sl-deep-48260c84-8 and sl-deep-689c955f-5, direct and conversion with all annotations.
test('only the conversion service annotates the missing date grouping refusal', async (t) => {
  const get = await reads(t);
  const path = grouped('createdon');
  const xml = new URLSearchParams(path.split('?')[1]).get('fetchXml');
  const direct = await get(path);
  const conversion = await get(`FetchXmlToQueryExpression(FetchXml=@x)?@x='${encodeURIComponent(xml)}'`);
  for (const answer of [direct, conversion]) refused(answer, '0x80041135', "Invalid value '' for dategrouping");
  assert.deepEqual(Object.keys(direct.json.error), ['code', 'message']);
  const details = [
    'ApiExceptionSourceKey',
    'ApiStepKey',
    'ApiDepthKey',
    'ApiActivityIdKey',
    'ApiPluginSolutionNameKey',
    'ApiStepSolutionNameKey',
    'ApiExceptionCategory',
    'ApiExceptionMessageName',
    'ApiExceptionHttpStatusCode',
  ];
  assert.deepEqual(Object.keys(conversion.json.error), [
    'code',
    'message',
    ...details.map((name) => '@Microsoft.PowerApps.CDS.ErrorDetails.' + name),
    '@Microsoft.PowerApps.CDS.HelpLink',
    '@Microsoft.PowerApps.CDS.InnerError.Message',
  ]);
  const error = conversion.json.error;
  const detail = (name) => error['@Microsoft.PowerApps.CDS.ErrorDetails.' + name];
  assert.equal(detail('ApiExceptionSourceKey'), 'Plugin/Microsoft.Crm.ObjectModel.QueryService');
  assert.equal(detail('ApiExceptionCategory'), 'ClientError');
  assert.equal(detail('ApiExceptionMessageName'), 'QueryBuilderInvalidDateGrouping');
  assert.equal(detail('ApiExceptionHttpStatusCode'), '400');
  assert.equal(
    error['@Microsoft.PowerApps.CDS.HelpLink'],
    'http://go.microsoft.com/fwlink/?LinkID=398563&error=Microsoft.Crm.CrmException%3a80041135&client=platform',
  );
});

// date-null, date-, date-bogus, date-fiscalperiod, date-fiscal-period and date-quarter.
test('a grouped datetime needs a date grouping, including the hyphen in fiscal-period', async (t) => {
  const get = await reads(t);
  for (const grouping of [null, '', 'bogus', 'fiscalperiod']) {
    refused(
      await get(grouped('createdon', grouping)),
      '0x80041135',
      `Invalid value '${grouping ?? ''}' for dategrouping`,
    );
  }
  for (const [grouping, type] of [
    ['fiscal-period', 'string'],
    ['quarter', 'number'],
  ]) {
    const answer = await get(grouped('createdon', grouping));
    assert.equal(answer.status, 200);
    assert.deepEqual(
      answer.json.value.map(({ d, n }) => [typeof d, n]),
      [[type, 2]],
    );
  }
});

// @test-kind contract: explicit date parts combine years unless a year is grouped, and date extrema require no unit.
test('a custom datetime groups by part across years while min and max retain the whole instant', async (t) => {
  const dates = ['2025-01-01T00:00:00Z', '2026-01-01T00:00:00Z'];
  const { get } = await queryRulesApi(t, {
    configure(state) {
      state.tables.widget = dates.map((stamp, index) => ({ ...state.tables.widget[index], stamp }));
    },
  });
  refused(await get(grouped('stamp')), '0x80041135', "Invalid value '' for dategrouping");
  for (const part of ['week', 'month', 'quarter'])
    assert.deepEqual((await get(grouped('stamp', part))).json.value, [{ d: 1, n: 2 }], part);
  const years = (await get(grouped('stamp', 'year'))).json.value;
  assert.deepEqual(
    years.toSorted((a, b) => a.d - b.d),
    [
      { d: 2025, n: 1 },
      { d: 2026, n: 1 },
    ],
  );
  for (const [index, operation] of ['min', 'max'].entries()) {
    const path = fetchPath(`<attribute name="stamp" alias="d" aggregate="${operation}"/>`, ' aggregate="true"');
    assert.deepEqual((await get(path)).json.value, [{ d: dates[index] }], operation);
  }
});

// order-createdby, order-_createdby_value, group-statecode, group-createdby and orderlink.
test('lookup ordering requires the scalar property while FetchXML can group lookups and choices', async (t) => {
  const get = await reads(t);
  const by = (key) => get('widgets?$select=qty&$orderby=' + key);
  refused(
    await by('createdby'),
    '0x80060888',
    'The $orderby expression must evaluate to a single value of primitive type.',
  );
  const ordered = await by('_createdby_value');
  assert.equal(ordered.status, 200);
  assert.deepEqual(
    ordered.json.value.map((row) => row.qty),
    [0, 1],
  );
  for (const [name, type] of [
    ['createdby', 'string'],
    ['statecode', 'number'],
  ]) {
    const answer = await get(grouped(name));
    assert.equal(answer.status, 200);
    assert.deepEqual(
      answer.json.value.map(({ d, n }) => [typeof d, n]),
      [[type, 2]],
    );
  }
  const link =
    '<link-entity name="systemuser" from="systemuserid" to="createdby" link-type="matchfirstrowusingcrossapply"><order attribute="fullname"/></link-entity>';
  refused(
    await get(fetchPath('<attribute name="qty"/>' + link)),
    '0x80041121',
    "MatchFirstRowUsingCrossApply doesn't support order clause inside linkentity expression.",
  );
});

// distinct.
test('distinct keeps both 2001-character memo values differing only at their last character', async (t) => {
  const get = await reads(t);
  const distinct = await get(fetchPath('<attribute name="note"/>', ' distinct="true"'));
  assert.equal(distinct.status, 200);
  assert.deepEqual(distinct.json.value.map((row) => row.note).sort(), [text + '0', text + '1']);
});

// max-, max-0, max--1, max-1, max-5000 and max-nonint.
test('a FetchXML page without count uses the preferred size and starts at the first row', async (t) => {
  const get = await reads(t);
  const path = fetchPath('<attribute name="qty"/><order attribute="qty"/>', ' page="2"');
  assert.equal((await get(path, '')).status, 500);
  refused(await get(path, 'nonint'), '0x80060888', 'Prefer Odata.maxpagesize value should be 32 bit integer.', 405);
  for (const size of [0, -1, 1, 5000]) {
    const { status, json } = await get(path, size);
    assert.equal(status, 200);
    assert.deepEqual(
      json.value.map((row) => row.qty),
      size === 1 ? [0] : [0, 1],
    );
    assert.equal(Boolean(json[cookie]), size === 1);
    assert.equal(Object.hasOwn(json, '@Microsoft.Dynamics.CRM.morerecords'), size === 1);
    assert.equal(Object.hasOwn(json, '@odata.nextLink'), false);
  }
});

// alias1 and alias2.
test('an aliased order column yields a usable FetchXML paging cookie without selecting the column twice', async (t) => {
  const get = await reads(t);
  const ordered = '<attribute name="qty" alias="ord"/><order attribute="qty"/>';
  const first = await get(fetchPath(ordered, ' count="1" page="1"'));
  assert.equal(first.status, 200);
  assert.deepEqual(
    first.json.value.map((row) => row.ord),
    [0],
  );
  const encoded = /pagingcookie="([^"]+)"/.exec(first.json[cookie])[1];
  const escaped = decodeURIComponent(decodeURIComponent(encoded))
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  const next = await get(fetchPath(ordered, ` count="1" page="2" paging-cookie="${escaped}"`));
  assert.equal(next.status, 200);
  assert.deepEqual(
    next.json.value.map((row) => row.ord),
    [1],
  );
  assert.equal(Object.hasOwn(next.json, cookie), false);
});
