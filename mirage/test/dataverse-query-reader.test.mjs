// @test-kind unproven: Local HTTP query reader and parser models; no native recording is replayed by these tests.
import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { dataverseSettings } from '../lib/dataverse-settings.mjs';
import { observedConfig } from '../lib/project-config.mjs';
import { startDataverseApi } from '../lib/dataverse-api.mjs';
import { parseODataExpression, parseOrderBy } from '../lib/odata-query.mjs';
import { WIDGET, queryRulesApi } from './support/dataverse-query-rules.mjs';
const APP = '10000000-0000-4000-8000-000000000001',
  ID = '20000000-0000-4000-8000-000000000001';
async function queryReader(t, observed) {
  const variable = 'PAQVILO_QUERY_DIAGNOSTIC_TEST_SECRET';
  process.env[variable] = 'Invented native query test secret';
  t.after(() => delete process.env[variable]);
  const state = emptyState();
  state.mappings.sample = {
    logicalName: 'sample',
    entitySet: 'samples',
    idColumn: 'sampleid',
    nameColumn: 'name',
    fields: {
      name: { dataverseType: 'nvarchar' },
      writeonly: { dataverseType: 'nvarchar', validForRead: false, validForCreate: true },
      credential: { dataverseType: 'nvarchar', validForRead: false, validForCreate: true, validForUpdate: true },
      iscredentialset: { dataverseType: 'bit', validForRead: true },
      retired: { dataverseType: 'nvarchar', validForRead: false, validForCreate: false, validForUpdate: false },
      privateinput: {
        dataverseType: 'nvarchar',
        validForRead: false,
        validForCreate: true,
        dataverseMetadata: { IsValidODataAttribute: false },
      },
      quantity: { dataverseType: 'int' },
      priority: {
        dataverseType: 'picklist',
        options: [
          { value: 1, label: 'Zebra' },
          { value: 2, label: 'Amber' },
        ],
      },
      enabled: { dataverseType: 'bit' },
      stamp: { dataverseType: 'datetime' },
      parentid: { dataverseType: 'lookup', target: 'sample' },
    },
    relationships: {
      parent: {
        entity: 'sample',
        from: 'parentid',
        many: false,
        to: 'sampleid',
        type: 'lookup',
      },
    },
  };
  state.tables.sample = [
    {
      sampleid: ID,
      name: 'Unchanged',
      quantity: 1,
      enabled: true,
      stamp: '2020-01-01T00:00:00Z',
    },
  ];
  const store = await new DataStore({ state }).init(),
    server = await startDataverseApi({
      observed,
      store,
      change: (fn) => fn(),
      settings: dataverseSettings({
        enabled: true,
        applications: [
          {
            appId: APP,
            displayName: 'Invented query client',
            secretEnvironmentVariable: variable,
            roles: ['System Administrator'],
          },
        ],
      }),
      log() {},
    });
  ownedFixture(t).add(() => server.close());
  const auth = await fetch(server.authority + '/oauth2/v2.0/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: APP,
      client_secret: process.env[variable],
      scope: server.origin + '/.default',
    }),
  });
  assert.equal(auth.status, 200);
  const token = (await auth.json()).access_token;
  return { server, store, token };
}

// @test-kind observation: repeated direct Dataverse Web API choice continuations on 2026-12-15, asc and desc, page sizes 1 to 3, with the choice selected and omitted.
test('observed HTTP choice cursors filter by label and sort the surviving rows by numeric value', async (t) => {
  const { server, store, token } = await queryReader(t);
  const rows = store.tableRows('sample');
  rows[0].name = 'D';
  rows.push(
    { sampleid: ID.slice(0, -1) + '2', name: 'A', priority: 1 },
    { sampleid: ID.slice(0, -1) + '3', name: 'B', priority: 2 },
    { sampleid: ID.slice(0, -1) + '4', name: 'G', priority: 1 },
  );
  async function pages(direction, size, selected = false) {
    const headers = { authorization: 'Bearer ' + token, prefer: 'odata.maxpagesize=' + size };
    const url =
      server.origin +
      '/api/data/v9.2/samples?$select=name' +
      (selected ? ',priority' : '') +
      '&$orderby=priority ' +
      direction +
      ',name desc';
    const first = await (await fetch(url, { headers })).json();
    const next = await (await fetch(first['@odata.nextLink'], { headers })).json();
    const names = (page) => page.value.map((row) => row.name).join('');
    return [names(first), names(next), !!next['@odata.nextLink']];
  }
  assert.deepEqual(await pages('asc', 2), ['DG', 'AB', false]);
  assert.deepEqual(await pages('desc', 2), ['BG', 'AD', false]);
  assert.throws(() => observedConfig({ dataverseChoiceCursor: 'label' }), /evidence/);
  store.setObserved(observedConfig({ dataverseChoiceCursor: 'label', evidence: 'Invented paging fixture' }));
  for (const selected of [true, false]) {
    assert.deepEqual(await pages('asc', 1, selected), ['D', 'G', true]);
    assert.deepEqual(await pages('asc', 2, selected), ['DG', 'A', false]);
    assert.deepEqual(await pages('asc', 3, selected), ['DGA', '', false]);
    assert.deepEqual(await pages('desc', 1, selected), ['B', 'D', false]);
    assert.deepEqual(await pages('desc', 2, selected), ['BG', 'BA', true]);
    assert.deepEqual(await pages('desc', 3, selected), ['BGA', 'BD', false]);
  }
});

// @test-kind observation: repeated direct Dataverse Web API reads on 2026-12-15 with omitted integer, text, choice and date order columns, reversing sort and following the next link.
test('HTTP ordering uses numeric choice values and includes sort columns present on the first row of each page', async (t) => {
  const { server, store, token } = await queryReader(t);
  const rows = store.tableRows('sample');
  rows[0].priority = 1;
  rows.push(
    { sampleid: ID.slice(0, -1) + '2', name: 'Second', quantity: 2, priority: 2 },
    { sampleid: ID.slice(0, -1) + '3', name: 'Missing' },
  );
  const headers = { authorization: 'Bearer ' + token, prefer: 'odata.maxpagesize=1' };
  const url = server.origin + '/api/data/v9.2/samples?$select=name&$orderby=quantity';
  const first = await (await fetch(url, { headers })).json();
  assert.equal(first.value[0].name, 'Missing');
  assert.equal(Object.hasOwn(first.value[0], 'quantity'), false);
  const cookie = new URL(first['@odata.nextLink']).searchParams.get('$skiptoken');
  assert.match(decodeURIComponent(decodeURIComponent(cookie)), /<quantity lastnull="1" firstnull="1" \/>/);
  const next = await (await fetch(first['@odata.nextLink'], { headers })).json();
  assert.equal(next.value[0].quantity, 1);
  assert.match(next['@odata.context'], /#samples\(name\)$/);
  const sorted = await (
    await fetch(url.replace('quantity', 'priority desc'), { headers: { authorization: headers.authorization } })
  ).json();
  assert.deepEqual(
    sorted.value.map((row) => [row.name, row.priority]),
    [
      ['Second', 2],
      ['Unchanged', 1],
      ['Missing', null],
    ],
  );
  rows[1].stamp = '2020-01-02T00:00:00Z';
  rows[1].enabled = false;
  for (const [order, expected] of [
    ['stamp desc', '<stamp last="2020-01-02T00:00:00+00:00"'],
    ['priority desc', '<priorityname last="Amber"'],
    ['enabled desc', '<enabledname last="Yes"'],
  ]) {
    const result = await (await fetch(url.replace('quantity', order), { headers })).json();
    const token = new URL(result['@odata.nextLink']).searchParams.get('$skiptoken');
    assert.ok(decodeURIComponent(decodeURIComponent(token)).includes(expected), order);
  }
  rows[0].name = "A's";
  const page = await (await fetch(url.replace('quantity', 'name'), { headers })).json();
  assert.match(new URL(page['@odata.nextLink']).searchParams.get('$skiptoken'), /A%27s/);
  const multi = await (
    await fetch(url.replace('name&', 'name%2Cquantity&') + '%20asc%2Cname%20desc', { headers })
  ).json();
  assert.match(multi['@odata.nextLink'], /\$select=name,quantity&\$orderby=quantity%20asc,name%20desc&/);
});

// @test-kind observation: two direct Dataverse Web API reads per limit on 2026-12-15 with four isolated rows, maxpagesize two and $top one through five.
test('Dataverse $top caps the entire collection across next links while $count reports all matches', async (t) => {
  const { server, store, token } = await queryReader(t);
  for (const n of [2, 3, 4]) store.tableRows('sample').push({ sampleid: ID.slice(0, -1) + n, quantity: n });
  for (const top of [1, 2, 3, 4, 5]) {
    const headers = { authorization: 'Bearer ' + token, prefer: 'odata.maxpagesize=2' };
    const url = server.origin + '/api/data/v9.2/samples?$select=quantity&$orderby=quantity&$count=true&$top=' + top;
    const response = await fetch(url, { headers });
    assert.equal(response.headers.get('preference-applied'), top <= 2 ? null : headers.prefer);
    const first = await response.json();
    assert.equal(first['@odata.count'], 4);
    assert.deepEqual(
      first.value.map((row) => row.quantity),
      top === 1 ? [1] : [1, 2],
    );
    const next = first['@odata.nextLink'];
    if (top <= 2) assert.equal(next, undefined);
    else {
      assert.equal(new URL(next).searchParams.get('$top'), String(top));
      const second = await (await fetch(next, { headers })).json();
      assert.equal(second['@odata.count'], 4);
      assert.deepEqual(
        second.value.map((row) => row.quantity),
        top === 3 ? [3] : [3, 4],
      );
      assert.equal(second['@odata.nextLink'], undefined);
    }
  }
});

// @test-kind observation: direct Web API FetchXML GETs over four owned rows, repeated on 2026-12-15, including negative comparisons, invalid counts and annotation order.
test('Dataverse HTTP FetchXML applies signed count parsing and includes stored nulls on negative filters', async (t) => {
  const { server, store, token } = await queryReader(t);
  store.tableRows('sample').push({ sampleid: ID.slice(0, -1) + '2', quantity: null, stamp: null, name: null });
  const read = async (attrs, filter = '', prefer) => {
    const xml = `<fetch ${attrs}><entity name="sample"><attribute name="sampleid"/><filter>${filter}</filter></entity></fetch>`;
    const response = await fetch(server.origin + '/api/data/v9.2/samples?fetchXml=' + encodeURIComponent(xml), {
      headers: { authorization: 'Bearer ' + token, ...(prefer ? { prefer } : {}) },
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  for (const count of ['0', '-1', '-2147483648']) {
    const result = await read(`count="${count}"`);
    assert.equal(result.status, 200);
    assert.equal(result.body.value.length, 2);
  }
  const second = await read('count="0" page="2" returntotalrecordcount="true"');
  assert.deepEqual(second.body.value, []);
  assert.ok(second.body['@odata.context'].endsWith('#samples'));
  assert.equal(second.body['@odata.count'], 2);
  for (const count of ['abc', '1.5', '2147483648', '']) {
    const result = await read(`count="${count}"`);
    assert.equal(result.status, 400);
    assert.deepEqual(result.body.error, {
      code: '0x80040203',
      message: `Parameter with name ${count} is not a valid SQL parameter as it does not begin with '@'`,
    });
  }
  const conflict = await read('count="0" top="1"');
  assert.deepEqual(conflict.body.error, {
    code: '0x80040203',
    message: "The top attribute can't be specified with paging attribute count",
  });
  for (const condition of [
    '<condition attribute="stamp" operator="ne" value="2020-01-01T00:00:00Z"/>',
    '<condition attribute="quantity" operator="not-in"><value>1</value></condition>',
    '<condition attribute="name" operator="not-like" value="Unch%"/>',
  ]) {
    const result = await read('', condition);
    assert.deepEqual(
      result.body.value.map((row) => row.sampleid),
      [ID.slice(0, -1) + '2'],
    );
  }
  const prefer = 'odata.include-annotations="Microsoft.Dynamics.CRM.*"';
  const page = await read('count="1"', '', prefer);
  assert.equal(page.headers.get('preference-applied'), prefer);
  assert.equal(page.body['@Microsoft.Dynamics.CRM.totalrecordcount'], -1);
  assert.equal(page.body['@Microsoft.Dynamics.CRM.totalrecordcountlimitexceeded'], false);
  assert.deepEqual(
    Object.keys(page.body).map((key) => key.split('.').at(-1)),
    [
      'context',
      'totalrecordcount',
      'totalrecordcountlimitexceeded',
      'globalmetadataversion',
      'fetchxmlpagingcookie',
      'morerecords',
      'value',
    ],
  );
});

// @test-kind observation: repeated direct Web API FetchXML pages on 2026-12-15 changed context order with the first row's nulls and the authored attribute order.
test('FetchXML context lists populated attributes first, including the implicit key', async (t) => {
  const { server, store, token } = await queryReader(t);
  store.tableRows('sample').push({ sampleid: ID.slice(0, -1) + '2', quantity: null, name: 'Other' });
  for (const [descending, columns] of [
    [false, 'name,sampleid,quantity'],
    [true, 'name,quantity,sampleid'],
  ]) {
    const xml = `<fetch><entity name="sample"><attribute name="name"/><attribute name="quantity"/><order attribute="quantity" descending="${descending}"/></entity></fetch>`;
    const response = await fetch(server.origin + '/api/data/v9.2/samples?fetchXml=' + encodeURIComponent(xml), {
      headers: { authorization: 'Bearer ' + token },
    });
    const body = await response.json();
    assert.equal(new URL(body['@odata.context']).hash, `#samples(${columns})`);
  }
});

// @test-kind observation: the native $filter answers recorded on 2026-12-17: not over a comparison selects rows, not over a bare Boolean column is refused
test('HTTP native query reader retains qualified parser positions and unary Negate statuses without changing rows', async (t) => {
  const { server, store, token } = await queryReader(t);
  const initial = JSON.stringify(store.state.tables.sample),
    request = (params) =>
      fetch(server.origin + '/api/data/v9.2/samples?' + new URLSearchParams({ $select: 'sampleid', ...params }), {
        headers: { authorization: 'Bearer ' + token },
      });
  const cases = [
    ['$filter', 'quantity eq', 400, "Expression expected at position 11 in 'quantity eq'."],
    ['$filter', 'quantity eq ', 400, "Expression expected at position 12 in 'quantity eq '."],
    ['$filter', '(quantity eq )', 400, "Expression expected at position 13 in '(quantity eq )'."],
    ['$filter', '(quantity eq 1', 400, "')' or operator expected at position 14 in '(quantity eq 1'."],
    ['$filter', ' (quantity eq 1', 400, "')' or operator expected at position 15 in ' (quantity eq 1'."],
    ['$filter', '((quantity eq 1)', 400, "')' or operator expected at position 16 in '((quantity eq 1)'."],
    ['$filter', '(quantity eq 1 ', 400, "')' or operator expected at position 15 in '(quantity eq 1 '."],
    ['$filter', '(quantity eq 12', 400, "')' or operator expected at position 15 in '(quantity eq 12'."],
    [
      '$filter',
      '((quantity eq 1) and (quantity eq 2)',
      400,
      "')' or operator expected at position 36 in '((quantity eq 1) and (quantity eq 2)'.",
    ],
    ['$filter', 'not enabled', 400, 'The expression is invalid'],
    ['$filter', 'sampleid eq not-a-guid', 400, "Syntax error at position 18 in 'sampleid eq not-a-guid'."],
    ['$filter', 'sampleid eq bad-guid', 400, "Syntax error at position 16 in 'sampleid eq bad-guid'."],
    ['$orderby', 'name sideways', 400, "Syntax error at position 13 in 'name sideways'."],
    ['$orderby', 'name sideways ', 400, "Syntax error at position 13 in 'name sideways '."],
    ['$orderby', 'name asc sideways', 400, "Syntax error at position 17 in 'name asc sideways'."],
    ['$orderby', 'name asc, quantity sideways', 400, "Syntax error at position 27 in 'name asc, quantity sideways'."],
    ['$filter', 'quantity eq -quantity', 501, 'The "Negate" operator isn\'t supported.'],
    ['$filter', '-quantity lt 0', 501, 'The "Negate" operator isn\'t supported.'],
    ['$filter', 'quantity eq -(quantity)', 501, 'The "Negate" operator isn\'t supported.'],
    ['$filter', 'quantity eq -(1)', 501, 'The "Negate" operator isn\'t supported.'],
    ['$filter', 'quantity eq -null', 501, 'The "Negate" operator isn\'t supported.'],
    [
      '$filter',
      'name eq -name',
      400,
      "A unary operator with an incompatible type was detected. Found operand type 'Edm.String' for operator kind 'Negate'.",
    ],
    [
      '$filter',
      'enabled eq -enabled',
      400,
      "A unary operator with an incompatible type was detected. Found operand type 'Edm.Boolean' for operator kind 'Negate'.",
    ],
    [
      '$filter',
      'stamp eq -stamp',
      400,
      "A unary operator with an incompatible type was detected. Found operand type 'Edm.DateTimeOffset' for operator kind 'Negate'.",
    ],
    [
      '$filter',
      'sampleid eq -sampleid',
      400,
      "A unary operator with an incompatible type was detected. Found operand type 'Edm.Guid' for operator kind 'Negate'.",
    ],
    [
      '$filter',
      'quantity eq +quantity',
      400,
      "Syntax error: character '+' is not valid at position 12 in 'quantity eq +quantity'.",
    ],
    ...[
      ['-2147483648', 'Edm.Int32'],
      ['2147483648', 'Edm.Int64'],
      ['1.5', 'Edm.Single'],
      ['0.1', 'Edm.Single'],
      ['1e2', 'Edm.Single'],
    ].map(([literal, type]) => [
      '$filter',
      `name eq ${literal}`,
      400,
      `A binary operator with incompatible types was detected. Found operand types 'Edm.String' and '${type}' for operator kind 'Equal'.`,
    ]),
    ...[
      ['quantity eq @', "Syntax error at position 13 in 'quantity eq @'."],
      ['@', "Syntax error at position 1 in '@'."],
      ['quantity eq @ ', "Syntax error: character ' ' is not valid at position 13 in 'quantity eq @ '."],
      ['quantity eq @1', "Syntax error: character '1' is not valid at position 13 in 'quantity eq @1'."],
      ['quantity eq @@v', "Syntax error: character '@' is not valid at position 13 in 'quantity eq @@v'."],
    ].map(([filter, message]) => ['$filter', filter, 400, message]),
    ...[
      ['1', 'Edm.Int32'],
      ['1.5', 'Edm.Single'],
      ['1L', 'Edm.Int64'],
      ['1m', 'Edm.Decimal'],
      ['1e2', 'Edm.Single'],
      ['2147483648', 'Edm.Int32'],
      ['2147483649', 'Edm.Int64'],
      ['9223372036854775808', 'Edm.Int64'],
      ['9223372036854775809', 'Edm.Decimal'],
      ['0.1', 'Edm.Single'],
      ['1.2345678', 'Edm.Double'],
      ['1.23456789', 'Edm.Double'],
      ['0.10000000000000001', 'Edm.Decimal'],
      ['1e100', 'Edm.Double'],
      ['1d', 'Edm.Double'],
      ['1f', 'Edm.Single'],
      ['79228162514264337593543950335', 'Edm.Decimal'],
      ['79228162514264337593543950336', 'Edm.Double'],
      ['10000000000000000000', 'Edm.Single'],
      ['18446744073709551616', 'Edm.Decimal'],
      ['10000000000000000000000000000', 'Edm.Double'],
    ].map(([literal, type]) => [
      '$filter',
      `quantity eq --${literal}`,
      400,
      `Unrecognized '${type}' literal '--${literal}' at '12' in 'quantity eq --${literal}'.`,
    ]),
    ['$filter', 'quantity eq ---1', 400, "Unrecognized 'Edm.Int32' literal '--1' at '13' in 'quantity eq ---1'."],
    ['$filter', 'quantity eq - -1', 400, "Unrecognized 'Edm.Int32' literal '--1' at '12' in 'quantity eq - -1'."],
    ['$filter', 'quantity eq --1e400', 400, "Numeric string '-1e400' is not a valid Int32/Int64/Double/Decimal."],
    ['$filter', 'quantity eq --quantity', 501, 'The "Negate" operator isn\'t supported.'],
    ...['1', '0', '-1', 'abc'].map((value) => ['$skip', value, 400, 'Skip Clause is not supported in CRM']),
  ];
  for (const [option, value, status, message] of cases)
    await t.test(option + ' ' + value, async () => {
      const response = await request({ [option]: value });
      assert.equal(response.status, status);
      const error = (await response.json()).error;
      assert.equal(error.code, status === 501 ? '0x8006088a' : '0x80060888');
      assert.equal(error.message, message);
    });
  // Accepted filters still select by value: a negative literal is not read as its absolute value.
  for (const [filter, aliases, expected] of [
    ['quantity eq -1', {}, []],
    ['quantity eq @v', { '@v': '-1' }, []],
    ['quantity ne -1', {}, [ID]],
    ['quantity gt -2', {}, [ID]],
    ['quantity eq null', {}, []],
    ['not (quantity eq -1)', {}, [ID]],
  ]) {
    const response = await request({ $filter: filter, ...aliases });
    assert.equal(response.status, 200, filter);
    assert.deepEqual(
      (await response.json()).value.map((row) => row.sampleid),
      expected,
      filter,
    );
  }
  for (const rows of [store.state.tables.sample, []]) {
    store.state.tables.sample = rows;
    for (const [filter, aliases, expectedStatus, cause] of [
      ['quantity eq -parent/quantity', {}, 501, /Negate.*isn't supported/],
      ["quantity eq -contains(name,'x')", {}, 400, /Found operand type 'Edm.Boolean' for operator kind 'Negate'/],
      ['quantity eq -@v', { '@v': '1' }, 501, /Negate.*isn't supported/],
      ['quantity eq -missing', {}, 400, /Could not find a property named 'missing'/],
      ['quantity eq -@v', { '@v': 'missing' }, 400, /Could not find a property named 'missing'/],
    ]) {
      const response = await request({ $filter: filter, ...aliases });
      assert.equal(response.status, expectedStatus, filter);
      const error = (await response.json()).error;
      assert.match(error.message, cause, filter);
    }
  }
  store.state.tables.sample = JSON.parse(initial);
  for (const [method, body, set] of [
    ['PATCH', '{bad', ''],
    ['POST', '{"name":', 'samples'],
    ['PATCH', '{"name":"unfinished', ''],
  ]) {
    const response = await fetch(server.origin + '/api/data/v9.2/samples' + (method === 'PATCH' ? `(${ID})` : ''), {
      method,
      body,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
    });
    assert.equal(response.status, 400);
    const error = (await response.json()).error;
    assert.equal(error.code, '0x80048d19');
    assert.equal(
      error.message,
      `Error identified in Payload provided by the user for Entity :'${set}', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : System.ArgumentException: Stream was not readable.`,
    );
    assert.equal(Object.hasOwn(error, 'cause'), false);
    assert.equal(Object.hasOwn(error, 'stack'), false);
  }
  assert.equal(JSON.stringify(store.state.tables.sample), initial);
});

test('default and strict SDK/portal parser calls retain existing unsupported syntax diagnostics', () => {
  for (const strictEdm of [false, true])
    assert.throws(
      () =>
        parseODataExpression('quantity eq -quantity', {
          strictEdm,
          columnDefinition: () => ({ dataverseType: 'int' }),
        }),
      (error) => error.status === 400 && error.message === 'Unsupported OData filter near -quantity',
    );
  assert.throws(
    () => parseODataExpression('quantity eq'),
    (error) => error.message === 'Incomplete OData filter',
  );
  assert.throws(
    () => parseOrderBy('name sideways'),
    (error) => error.message === 'Unsupported order name sideways',
  );
  for (const filter of ['quantity eq @', 'quantity eq --1'])
    assert.throws(
      () => parseODataExpression(filter),
      (error) => error.status === 400 && error.message.startsWith('Unsupported OData filter near '),
    );
});

test('invalid adjacent minus chains remain bounded errors rather than recursive stack failures', () => {
  assert.throws(
    () =>
      parseODataExpression('quantity eq ' + '-'.repeat(10000) + '1', {
        nativeSyntax: true,
        strictEdm: true,
        columnDefinition: () => ({ dataverseType: 'int' }),
      }),
    (error) => error.status === 400 && error.message === 'Recursion depth exceeded allowed limit.',
  );
  assert.throws(
    () =>
      parseODataExpression('quantity eq ' + '-'.repeat(10000) + 'quantity', {
        nativeSyntax: true,
        strictEdm: true,
        columnDefinition: () => ({ dataverseType: 'int' }),
      }),
    (error) => error.status === 400 && error.message === 'Recursion depth exceeded allowed limit.',
  );
});

// @test-kind observation: Direct Dataverse Web API on 2026-12-15, grouping lookup values, unknown columns, root and linked keys with and without an aggregate order.
test('HTTP $apply binds group keys before aggregate order expressions', async (t) => {
  const metadataId = '10000000-0000-4000-8000-000000000020';
  const { server, token } = await queryReader(
    t,
    observedConfig({
      dataverseAttributeErrorContexts: { sample: { organizationIndex: 4, metadataId } },
      evidence: 'Invented group key diagnostic context',
    }),
  );
  const aggregate = 'aggregate(quantity with sum as total,$count as n)';
  async function check(apply, order, status, code, message) {
    const params = new URLSearchParams({ $apply: 'filter(quantity gt 0)/' + apply });
    if (order) params.set('$orderby', order);
    const response = await fetch(server.origin + '/api/data/v9.2/samples?' + params, {
      headers: { authorization: 'Bearer ' + token },
    });
    assert.equal(response.status, status, params.toString());
    assert.deepEqual(await response.json(), { error: { code, message } }, params.toString());
  }
  const aliasError = [501, '0x8006088a', 'The query node SingleValueOpenPropertyAccess is not supported'];
  const lookupError = [
    400,
    '0x80041103',
    `'sample' entity doesn't contain attribute with Name = '_parentid_value' and NameMapping = 'Platform' (look up attribute by name is case-sensitive).orgIndex: 4, id: ${metadataId}, logicalName: sample`,
  ];
  await check('groupby((_parentid_value))', null, ...lookupError);
  for (const order of [null, 'total desc', 'absent']) {
    await check(`groupby((_parentid_value),${aggregate})`, order, ...lookupError);
    await check(
      `groupby((missing),${aggregate})`,
      order,
      400,
      '0x80060888',
      "Could not find a property named 'missing' on type 'Microsoft.Dynamics.CRM.sample'.",
    );
  }
  for (const key of ['quantity', 'name', 'parent/name']) {
    const group = `groupby((${key}),${aggregate})`;
    await check(group, 'total desc', ...aliasError);
    await check(group, key, 400, '0x80041134', 'An alias is required for an order clause for an aggregate Query.');
    await check(
      group,
      'absent',
      400,
      '0x80060888',
      "$apply/groupby grouping expression 'absent' must evaluate to a property access value.",
    );
  }
  await check(aggregate, 'total desc', ...aliasError);
});

// @test-kind observation: Direct Dataverse Web API on 2026-12-15, organization-owned grouping with bare, scalar and related keys and sum and count aliases.
test('HTTP $apply projects root keys before aggregates and linked keys after them', async (t) => {
  const { server, store, token } = await queryReader(t);
  store.tableRows('sample')[0].parentid = { id: ID, logical_name: 'sample' };
  const headers = { authorization: 'Bearer ' + token };
  async function read(params) {
    const response = await fetch(server.origin + '/api/data/v9.2/samples?' + new URLSearchParams(params), { headers });
    const body = await response.json();
    assert.equal(response.status, 200, body.error?.message);
    return body.value;
  }
  assert.ok((await read({}))[0]._organizationid_value);
  assert.deepEqual(await read({ $apply: 'groupby((quantity))' }), [{ quantity: 1 }]);
  for (const [key, result] of [
    ['quantity', { quantity: 1, total: 1, n: 1 }],
    ['name', { name: 'Unchanged', total: 1, n: 1 }],
    ['parent/name', { total: 1, n: 1, sample_name: 'Unchanged' }],
  ]) {
    const rows = await read({
      $apply: `filter(quantity gt 0)/groupby((${key}),aggregate(quantity with sum as total,$count as n))`,
    });
    assert.deepEqual(rows, [result]);
    assert.deepEqual(Object.keys(rows[0]), Object.keys(result));
  }
});

// @test-kind security: A hidden input with an is...set flag may only expose the presence flag, even to an administrator.
test('selecting a write-only credential gives the same read refusal whether present or absent', async (t) => {
  const { server, store, token } = await queryReader(t);
  const row = store.tableRows('sample')[0];
  const get = (column) =>
    fetch(server.origin + '/api/data/v9.2/samples?$select=' + column, {
      headers: { authorization: 'Bearer ' + token },
    });
  for (const present of [false, true]) {
    if (present) row.credential = 'invented-hidden-input';
    const denied = await get('name,credential');
    assert.equal(denied.status, 400);
    const { error } = await denied.json();
    assert.deepEqual(error, {
      code: '0x80041a08',
      message: 'Retrieve can only return columns that are valid for read.  Column : credential. Entity : sample',
    });
    assert.ok(!JSON.stringify(error).includes('invented-hidden-input'));
    const allowed = await get('iscredentialset');
    assert.equal(allowed.status, 200);
    const { value } = await allowed.json();
    assert.equal(value[0].iscredentialset, present);
    assert.ok(!Object.hasOwn(value[0], 'credential'));
  }
  const summary = await fetch(server.origin + '/api/data/v9.2/samples?$apply=aggregate($count%20as%20n)', {
    headers: { authorization: 'Bearer ' + token },
  });
  assert.equal(summary.status, 200);
  const { value } = await summary.json();
  assert.equal(value[0].n, 1);
  assert.ok(!Object.hasOwn(value[0], 'credential'));
  assert.ok(!Object.hasOwn(value[0], 'iscredentialset'));
});

// @test-kind observation: Direct read selection on 2026-12-15 distinguished 17 write-only OData columns from undiscoverable attributes.
test('a write-only OData column gives the read refusal and stays out of projection', async (t) => {
  const { server, store, token } = await queryReader(t);
  store.tableRows('sample')[0].writeonly = 'hidden';
  const get = (column) =>
    fetch(server.origin + '/api/data/v9.2/samples?$select=' + column, {
      headers: { authorization: 'Bearer ' + token },
    });
  for (const column of ['writeonly', 'retired', 'privateinput', 'nosuchfield']) {
    const response = await get(column);
    assert.equal(response.status, 400);
    const { error } = await response.json();
    if (column === 'writeonly') {
      assert.equal(error.code, '0x80041a08');
      assert.equal(
        error.message,
        'Retrieve can only return columns that are valid for read.  Column : writeonly. Entity : sample',
      );
    } else assert.equal(error.code, '0x80060888');
  }
  const all = await get('*');
  assert.equal(all.status, 200);
  assert.equal((await all.json()).value[0].writeonly, undefined);
});

// @test-kind observation: Direct Dataverse Web API on 2026-12-15, root and linked sum alias collisions, repeated linked path and distinct alias controls.
test('HTTP $apply rejects aggregate names that overwrite group keys and duplicate linked keys', async (t) => {
  const { server, store, token } = await queryReader(t);
  store.tableRows('sample')[0].parentid = { id: ID, logical_name: 'sample' };
  const request = (key, alias) =>
    fetch(
      server.origin +
        '/api/data/v9.2/samples?' +
        new URLSearchParams({
          $apply: `filter(quantity gt 0)/groupby((${key}),aggregate(quantity with sum as ${alias}))`,
        }),
      { headers: { authorization: 'Bearer ' + token } },
    );
  for (const [path, alias] of [
    ['name', 'name'],
    ['parent/name', 'sample_name'],
  ]) {
    const control = await request(path, 'total');
    assert.equal(control.status, 200);
    assert.deepEqual((await control.json()).value, [{ [alias]: 'Unchanged', total: 1 }]);
    const collision = await request(path, alias);
    assert.equal(collision.status, 400);
    assert.deepEqual(await collision.json(), {
      error: { code: '0x80041130', message: `${alias} is not a unique alias` },
    });
  }
  const repeated = await request('parent/name,parent/name', 'total');
  assert.equal(repeated.status, 400);
  assert.deepEqual(await repeated.json(), { error: { code: '0x80040216', message: 'An unexpected error occurred.' } });
});

// @test-kind observation: Direct Dataverse Web API on 2026-12-17, a group key two lookups away beside one or alone answers the platform's null reference.
test('HTTP $apply refuses a group key behind two lookups', async (t) => {
  const { server, store, token } = await queryReader(t);
  store.tableRows('sample')[0].parentid = { id: ID, logical_name: 'sample' };
  const params = new URLSearchParams({ $apply: 'groupby((parent/name,parent/parent/name))' });
  const result = await fetch(server.origin + '/api/data/v9.2/samples?' + params, {
    headers: { authorization: 'Bearer ' + token },
  });
  assert.equal(result.status, 500);
  assert.deepEqual(await result.json(), {
    error: { code: '0x0', message: 'Object reference not set to an instance of an object.' },
  });
});

// @test-kind contract: HTTP metadata for a one-sided mapping must name the single navigation resolved by reads.
test('HTTP metadata declares the navigable side of a mapped self lookup', async (t) => {
  const { server, store, token } = await queryReader(t);
  const other = ID.slice(0, -1) + '2';
  const rows = store.tableRows('sample');
  rows[0].parentid = { id: other, logical_name: 'sample' };
  rows.push({ sampleid: other, name: 'Parent' });
  const read = async (path) => {
    const response = await fetch(server.origin + '/api/data/v9.2/' + path, {
      headers: { authorization: 'Bearer ' + token },
    });
    assert.equal(response.status, 200, path);
    return response;
  };
  const xml = await (await read('$metadata')).text();
  assert.ok(xml.includes('<NavigationProperty Name="parent" Type="mscrm.sample" Nullable="false">'));
  assert.ok(xml.includes('<ReferentialConstraint Property="_parentid_value" ReferencedProperty="sampleid" />'));
  assert.ok(xml.includes('<NavigationPropertyBinding Path="parent" Target="samples" />'));
  assert.ok(xml.includes('<NavigationProperty Name="sample_parent" Type="Collection(mscrm.sample)"'));
  assert.ok(xml.includes('<NavigationPropertyBinding Path="sample_parent" Target="samples" />'));
  const key = 'samples(' + ID + ')';
  const row = await (await read(key + '?$select=_parentid_value&$expand=parent($select=name)')).json();
  assert.equal(row._parentid_value, other);
  assert.equal(row.parent.name, 'Parent');
  assert.equal((await (await read(key + '/parent?$select=name')).json()).name, 'Parent');
});

// @test-kind contract: A mapped self lookup's CSDL collection and a single-target field's CSDL navigation must both reach the related rows over HTTP.
test('HTTP reads follow the declared self lookup and its one-sided collection without adding write routes', async (t) => {
  const { server, store, token } = await queryReader(t);
  const { sample: mapping } = store.state.mappings;
  mapping.fields.mentorid = { dataverseType: 'lookup', targets: ['sample'] };
  const rows = store.tableRows('sample'),
    child = ID.slice(0, -1) + '2',
    unrelated = ID.slice(0, -1) + '3';
  rows.push(
    {
      sampleid: child,
      name: 'Child',
      parentid: { id: ID, logical_name: 'sample' },
      mentorid: { id: ID, logical_name: 'sample' },
    },
    { sampleid: unrelated, name: 'Unrelated' },
  );
  const initial = structuredClone({ rows, mapping });
  const base = server.origin + '/api/data/v9.2/';
  const request = (path, method = 'GET', body) =>
    fetch(base + path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const read = async (path) => {
    const res = await request(path);
    assert.equal(res.status, 200, path);
    return res.json();
  };
  const metadata = await (await request('$metadata')).text();
  for (const name of ['mentorid', 'sample_parent'])
    assert.ok(metadata.includes('<NavigationPropertyBinding Path="' + name + '" Target="samples" />'));
  const parent = 'samples(' + ID + ')',
    leaf = 'samples(' + child + ')';
  const nested = await read(
    parent + '?$select=name&$expand=sample_parent($select=name;$expand=mentorid($select=name))',
  );
  assert.deepEqual(
    nested.sample_parent.map((row) => [row.name, row.mentorid.name]),
    [['Child', 'Unchanged']],
  );
  assert.deepEqual(
    (await read(parent + '/sample_parent?$select=name')).value.map((row) => row.name),
    ['Child'],
  );
  assert.equal(await read(parent + '/sample_parent/$count'), 1);
  assert.deepEqual((await read(parent + '/sample_parent/$ref')).value, [{ '@odata.id': base + leaf }]);
  const linked = await read(leaf + '?$select=_mentorid_value&$expand=mentorid($select=name)');
  assert.equal(linked._mentorid_value, ID);
  assert.equal(linked.mentorid.name, 'Unchanged');
  assert.equal((await read(leaf + '/mentorid?$select=name')).name, 'Unchanged');
  assert.equal((await read(leaf + '/mentorid/$ref'))['@odata.id'], base + parent);
  for (const nav of ['parent', 'mentorid'])
    assert.equal((await request(leaf + '/' + nav + '/$value')).status, 405, nav);
  assert.equal((await request(parent + '/mentorid')).status, 204);
  assert.deepEqual((await read(leaf + '/sample_parent')).value, []);
  for (const [status, path, method, body] of [
    [400, parent + '/sample_parent/$ref', 'POST', { '@odata.id': base + 'samples(' + unrelated + ')' }],
    [404, leaf + '/mentorid/$ref', 'DELETE'],
    [404, leaf + '/mentorid/$ref', 'PUT', { '@odata.id': base + 'samples(' + unrelated + ')' }],
    [400, parent, 'PATCH', { sample_parent: [{ name: 'Unexpected' }] }],
  ])
    assert.equal((await request(path, method, body)).status, status, method + ' ' + path);
  for (const identity of [{}, { dataverse: true }, { dataverse: true, dataverseWebApi: true }])
    assert.deepEqual(store.relationshipsFor(mapping, identity), initial.mapping.relationships);
  assert.deepEqual({ rows: store.tableRows('sample'), mapping: store.state.mappings.sample }, initial);
});

// @test-kind contract: Explicit roles win over generated names. Conflicting partners, scalar collisions and multiple targets stay unresolved.
test('HTTP inferred self lookup reads refuse ambiguous declarations', async (t) => {
  const { server, store, token } = await queryReader(t);
  const mapping = store.state.mappings.sample;
  const parent = mapping.relationships.parent;
  mapping.fields.otherid = { dataverseType: 'lookup', targets: ['sample'] };
  mapping.fields.conflicting = { dataverseType: 'lookup', targets: ['sample', 'contact'] };
  mapping.fields.unreadable = { ...mapping.fields.otherid, validForRead: false };
  mapping.fields.unpublished = { ...mapping.fields.otherid, dataverseMetadata: { IsValidODataAttribute: false } };
  mapping.fields.unmapped = { dataverseType: 'lookup', target: 'sample' };
  mapping.relationships.other = { ...parent, from: 'otherid', partner: 'sample_parent' };
  const read = async (nav) => {
    const response = await fetch(
      server.origin + '/api/data/v9.2/samples(' + ID + ')?$expand=' + nav + '($select=name)',
      { headers: { authorization: 'Bearer ' + token } },
    );
    return [response.status, await response.json()];
  };
  for (const nav of ['sample_parent', 'conflicting', 'otherid', 'unreadable', 'unpublished', 'unmapped'])
    assert.equal((await read(nav))[0], 400, nav);
  Object.assign(mapping.relationships.other, { partner: 'second', schemaName: 'Sample_Parent' });
  assert.equal((await read('second'))[0], 400);
  assert.equal((await read('sample_parent'))[0], 400);
  delete mapping.relationships.other;
  mapping.fields.sample_parent = { dataverseType: 'nvarchar' };
  assert.equal((await read('sample_parent'))[0], 400);
  delete mapping.fields.sample_parent;
  mapping.relationships.sample_parent = { ...parent, from: 'otherid' };
  const [status, result] = await read('sample_parent');
  assert.equal(status, 200);
  assert.equal(result.sample_parent, null);
});

// @test-kind contract: Collection-only mappings expose their single lookup under the exact CSDL partner or column name.
test('HTTP reads follow a self collection back to its owner by the advertised lookup', async (t) => {
  const { server, store, token } = await queryReader(t);
  const mapping = store.state.mappings.sample;
  const role = { entity: 'sample', many: true, from: 'sampleid', to: 'mentorid', partner: 'mentor' };
  mapping.fields.mentorid = { dataverseType: 'lookup', targets: ['sample'] };
  mapping.fields.tutorid = { dataverseType: 'lookup', targets: ['sample'] };
  mapping.relationships.mentees = role;
  mapping.relationships.students = { entity: 'sample', many: true, from: 'sampleid', to: 'tutorid' };
  const child = ID.slice(0, -1) + '2',
    parent = { id: ID, logical_name: 'sample' };
  store.tableRows('sample').push({ sampleid: child, name: 'Child', mentorid: parent, tutorid: parent });
  const initial = structuredClone({ mapping, rows: store.tableRows('sample') });
  const base = server.origin + '/api/data/v9.2/';
  const fetchPath = (path, method = 'GET') =>
    fetch(base + path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    });
  const leaf = 'samples(' + child + ')';
  const read = async (suffix) => {
    const response = await fetchPath(leaf + suffix);
    assert.equal(response.status, 200, suffix);
    return response.json();
  };
  const xml = await (await fetchPath('$metadata')).text();
  for (const [nav, column] of [
    ['mentor', 'mentorid'],
    ['tutorid', 'tutorid'],
  ]) {
    assert.ok(xml.includes('<NavigationPropertyBinding Path="' + nav + '" Target="samples" />'));
    assert.equal((await read('/' + nav + '?$select=name')).name, 'Unchanged');
    assert.equal((await read('/' + nav + '/$ref'))['@odata.id'], base + 'samples(' + ID + ')');
    const row = await read('?$select=_' + column + '_value&$expand=' + nav + '($select=name)');
    assert.equal(row[nav].name, 'Unchanged');
    assert.equal(row['_' + column + '_value'], ID);
    for (const segment of ['$value', 'name', 'mentor'])
      assert.equal((await fetchPath(leaf + '/' + nav + '/' + segment)).status, 405);
    assert.equal((await fetchPath(leaf + '/' + nav + '/unknown')).status, 404);
    assert.equal((await fetchPath(leaf + '/' + nav + '/$ref', 'DELETE')).status, 404);
  }
  const expand = async (name) => (await fetchPath(leaf + '?$expand=' + name + '($select=name)')).status;
  assert.equal(await expand('mentorid'), 400);
  assert.deepEqual({ mapping: store.state.mappings.sample, rows: store.tableRows('sample') }, initial);
  mapping.relationships.duplicate = { ...role, to: 'tutorid' };
  assert.equal(await expand('mentor'), 400);
  assert.equal(await expand('tutorid'), 400);
  delete mapping.relationships.duplicate;
  role.from = 'name';
  assert.equal(await expand('mentor'), 400);
  role.from = 'sampleid';
  mapping.fields.mentor = { dataverseType: 'nvarchar' };
  assert.equal(await expand('mentor'), 400);
});

// @test-kind security: Nested read exclusions must protect normal and raw reads, query operands and aggregates.
test('HTTP enforces nested read exclusions and preserves explicit visibility overrides', async (t) => {
  const { server, store, token } = await queryReader(t);
  const { fields } = store.state.mappings.sample;
  const hidden = { validForRead: false };
  const visible = { IsValidForRead: true };
  fields.first = { dataverseType: 'nvarchar', columnMetadata: hidden };
  fields.second = { dataverseType: 'nvarchar', validForRead: true, dataverseMetadata: { IsValidForRead: false } };
  fields.allowed = { dataverseType: 'nvarchar', columnMetadata: hidden, dataverseMetadata: visible };
  fields.denied = { dataverseType: 'nvarchar', validForRead: false, dataverseMetadata: visible };
  fields.visibleid = { dataverseType: 'lookup', targets: ['sample'] };
  fields.hiddenid = { ...fields.visibleid, dataverseMetadata: { IsValidForRead: false } };
  const pointer = { id: ID, logical_name: 'sample' };
  Object.assign(store.tableRows('sample')[0], {
    first: 'concealed',
    second: 'concealed',
    allowed: 'Visible',
    denied: 'concealed',
    visibleid: pointer,
    hiddenid: pointer,
  });
  const read = (path) =>
    fetch(server.origin + '/api/data/v9.2/samples' + path, {
      headers: { authorization: 'Bearer ' + token, prefer: 'odata.include-annotations="*"' },
    });
  for (const column of ['first', 'second', 'denied', '_hiddenid_value']) {
    for (const path of [
      '?$select=' + column,
      '(' + ID + ')?$select=' + column,
      '?$orderby=' + column,
      '?$filter=' + column + ' eq null',
    ]) {
      const response = await read(path);
      assert.equal(response.status, 400, path);
      assert.equal((await response.json()).error.code, '0x80060888', path);
    }
  }
  for (const path of [
    '(' + ID + ')/first',
    '(' + ID + ')/second/$value',
    '?$expand=hiddenid',
    '?$apply=groupby((first))',
  ]) {
    const response = await read(path);
    assert.equal(response.status, path.endsWith('/first') ? 404 : 400, path);
    assert.doesNotMatch(await response.text(), /concealed/);
  }
  const xml =
    '<fetch aggregate="true"><entity name="sample"><attribute name="second" alias="g" groupby="true"/></entity></fetch>';
  assert.equal((await read('?fetchXml=' + encodeURIComponent(xml))).status, 400);
  for (const path of ['?$select=*', '?$select=sampleid,allowed,_visibleid_value']) {
    const response = await read(path);
    assert.equal(response.status, 200);
    const {
      value: [row],
    } = await response.json();
    assert.equal(row.sampleid, ID);
    assert.equal(row._visibleid_value, ID);
    assert.equal(row.allowed, 'Visible');
    assert.doesNotMatch(JSON.stringify(row), /concealed|hiddenid|"(?:first|second|denied)"/);
  }
});

// @test-kind observation: recorded live on 2026-12-17 (dec17 run q17w-s7 s.grammar.filter.73, .75, p.single.148), on an invented schema.
test('a literal with an OData 3 prefix is refused, and links are answered without metadata', async (t) => {
  const { get } = await queryRulesApi(t);
  for (const [column, literal, at] of [
    ['widgetid', `guid'${WIDGET(1)}'`, 12],
    ['stamp', "datetime'2026-12-17T10:00:00'", 9],
  ]) {
    const filter = `${column} eq ${literal}`;
    const { status, json } = await get(`widgets?$select=name&$filter=${encodeURIComponent(filter)}`);
    assert.equal(status, 400);
    assert.equal(json.error.code, '0x80060888');
    assert.equal(json.error.message, `Unrecognized 'Edm.String' literal '${literal}' at '${at}' in '${filter}'.`);
  }
  const links = await get(`widgets(${WIDGET(1)})/widget_parts/$ref`, {
    Accept: 'application/json;odata.metadata=none',
  });
  assert.equal(links.status, 200);
  assert.deepEqual(Object.keys(links.json), ['value']);
  for (const link of links.json.value) assert.match(link['@odata.id'], /\/parts\([0-9a-f-]{36}\)$/);
});
