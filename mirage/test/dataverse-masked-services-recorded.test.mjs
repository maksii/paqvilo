// @test-kind observation: the Organization service and a plug-in answer masked columns as the Web API does, recorded 2026-12-24, two runs
// Masked columns through SOAP and the plug-in service, and what a changed stored value changes for each kind of reader.
// Invented schema and values, loopback only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { envelope, NS } from '../lib/dataverse-soap-xml.mjs';
import { fetchExpression } from './support/secured-reads.mjs';
import { BOXES, PARTS, partId, startMaskedOrganization, storeValues } from './support/masked-columns.mjs';

let organization;
before(async () => {
  organization = await startMaskedOrganization('PAQ_MASKED_SERVICES');
});
after(() => organization?.close());

const q = encodeURIComponent;
const REFUSED = '0x80041155';
const fetchXml = (attributes, inner) => `<fetch ${attributes}><entity name="x_part">${inner}</entity></fetch>`;
const aggregateOf = (name, method, more = '') =>
  fetchXml('aggregate="true"', `<attribute name="${name}" alias="v" aggregate="${method}"${more}/>`);

const pair = (key, value) =>
  `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${value}</a:KeyValuePairOfstringanyType>`;
const soapBody = (xml, unmask) =>
  envelope(
    `<Execute xmlns="${NS.svc}"><request i:type="a:RetrieveMultipleRequest"><a:Parameters>${pair('Query', fetchExpression(xml))}${
      unmask ? pair('UnMaskedData', '<b:value i:type="c:boolean">true</b:value>') : ''
    }</a:Parameters><a:RequestName>RetrieveMultiple</a:RequestName></request></Execute>`,
  );
// The values of one column over SOAP, as [xsd type, text], or the fault.
async function overSoap(xml, name, { who = 'reader', unmask = false } = {}) {
  const { status, text } = await organization.soap(who, soapBody(xml, unmask));
  if (status !== 200)
    return { status, code: /-?\d{6,}|0x[0-9a-f]{8}/i.exec(/<(?:\w+:)?ErrorCode>([^<]*)/.exec(text)?.[1])?.[0], text };
  const attributes = text.split(/<(?:\w+:)?Entity>/).slice(1);
  return attributes.map((entity) => {
    const found = new RegExp(
      `<(?:\\w+:)?key>${name}</(?:\\w+:)?key><(?:\\w+:)?value[^>]*?type="\\w+:(\\w+)"[^>]*>(.*?)</(?:\\w+:)?KeyValuePairOfstringanyType>`,
    ).exec(entity);
    if (!found) return null;
    const inner =
      found[1] === 'AliasedValue' ? /<(?:\w+:)?Value[^>]*?type="\w+:(\w+)"[^>]*>([^<]*)/.exec(found[2]) : null;
    return inner ? [inner[1], inner[2]] : [found[1], found[2].replace(/<.*$/s, '')];
  });
}
// The entities of a plug-in's RetrieveMultiple, or its fault.
function inPlugin(xml, { who = 'reader', unmask = false, query = { $type: 'FetchExpression', query: xml } } = {}) {
  const profile = {
    userId: organization.users[who],
    evidence: 'invented masking test',
    grants: ['x_part', 'x_box'].map((entity) => ({ entity, operations: ['read'] })),
  };
  const values = { Query: query, ...(unmask ? { UnMaskedData: true } : {}) };
  try {
    return dispatchSdkCall({
      store: organization.store,
      profile,
      message: {
        method: 'Execute',
        userId: profile.userId,
        arguments: [
          {
            $type: 'OrganizationRequest',
            requestName: 'RetrieveMultiple',
            parameters: { $type: 'ParameterCollection', values },
          },
        ],
      },
    });
  } catch (error) {
    return { code: error.details?.innerCode ?? error.code, message: error.message };
  }
}

// [query, what M and U get, what U gets with UnMaskedData, R, H]
const NUMBERS = [
  ['min', '-**', -12, 0, 0],
  ['max', '****', 1234, 0, 0],
  ['sum', '****', 1472, 0, 0],
  ['avg', '***', 245, 0, 0],
  ['count', '*', 7, '*', 7],
  ['countcolumn', '*', 6, '*', 0],
];

test('SOAP masks amounts, counts and rows as strings and clears them with their own types', async () => {
  const typed = (value) => [[typeof value === 'number' ? 'int' : 'string', String(value)]];
  for (const [method, masked, clear, ruled, hidden] of NUMBERS) {
    const read = (kind, options) => overSoap(aggregateOf(`x_whole_${kind}`, method), 'v', options);
    for (const kind of ['m', 'o', 'u']) assert.deepEqual(await read(kind), typed(masked), `${kind} ${method}`);
    assert.deepEqual(await read('m', { unmask: true }), typed(masked), method);
    assert.deepEqual(await read('u', { unmask: true }), typed(clear), method);
    assert.deepEqual(await read('m', { who: 'admin', unmask: true }), typed(clear), method);
    assert.deepEqual([await read('r'), await read('h')], [typed(ruled), typed(hidden)], method);
  }
  const rows = (kind) => fetchXml('', `<attribute name="x_whole_${kind}"/><order attribute="x_whole_${kind}"/>`);
  const masks = [null, '-**', '*', '**', '**', '**', '****'].map((value) => value && ['string', value]);
  assert.deepEqual(await overSoap(rows('m'), 'x_whole_m'), masks);
  assert.deepEqual(
    await overSoap(rows('u'), 'x_whole_u', { unmask: true }),
    [null, -12, 7, 45, 99, 99, 1234].map((value) => value && ['int', String(value)]),
  );
});

test('a condition on a masked column is the same fault over SOAP and in a plug-in', async () => {
  const condition = (kind) =>
    fetchXml(
      '',
      `<attribute name="x_name"/><filter><condition attribute="x_whole_${kind}" operator="eq" value="99"/></filter>`,
    );
  for (const kind of ['m', 'o', 'r'])
    for (const unmask of [false, true]) {
      const fault = await overSoap(condition(kind), 'x_name', { unmask });
      assert.equal(fault.status, 500, kind);
      assert.match(
        fault.text,
        /Filtering on masked attributes without the read unmasked column permission is not allowed/,
      );
      assert.equal(inPlugin(condition(kind), { unmask }).code, REFUSED, kind);
    }
  assert.equal((await overSoap(condition('u'), 'x_name')).length, 2);
  assert.equal((await overSoap(condition('h'), 'x_name')).length, 0);
});

test('a plug-in gets masked amounts, counts, groups and distinct rows, and a share counts in its row', () => {
  const text = (xml, options) => JSON.stringify(inPlugin(xml, options));
  const value = (xml, options) => /"\$type":"AliasedValue".*?"value":("[^"]*"|-?\d+)/.exec(text(xml, options))?.[1];
  for (const [method, masked, clear, ruled, hidden] of NUMBERS) {
    const xml = (kind) => aggregateOf(`x_whole_${kind}`, method);
    assert.equal(value(xml('m')), JSON.stringify(masked), text(xml('m')));
    assert.equal(value(xml('u'), { unmask: true }), JSON.stringify(clear), method);
    assert.equal(value(xml('r')), JSON.stringify(ruled), method);
    assert.equal(value(xml('h')), JSON.stringify(hidden), method);
  }
  for (const method of ['min', 'max', 'sum', 'avg']) {
    assert.equal(value(aggregateOf('x_whole_r', method), { who: 'sharing' }), '"**"', method);
    assert.equal(value(aggregateOf('x_whole_h', method), { who: 'sharing' }), '99', method);
  }
  for (const kind of ['m', 'r', 'h'])
    assert.equal(inPlugin(aggregateOf(`x_text_${kind}`, 'max')).code, '0x8004112f', kind);
});

// @test-kind security: a registered RetrieveMultiple step changes nothing about the masks a plug-in gets
test('a RetrieveMultiple step on the table leaves the rows of a plug-in masked', () => {
  const { store } = organization;
  const { pluginPipeline, pluginPipelineActive } = store;
  const query = {
    $type: 'QueryExpression',
    entityName: 'x_part',
    columnSet: { $type: 'ColumnSet', columns: ['x_name', 'x_whole_m'] },
  };
  const reads = () => [
    inPlugin(fetchXml('', '<attribute name="x_name"/><attribute name="x_whole_m"/>')),
    inPlugin(aggregateOf('x_whole_m', 'max')),
    inPlugin(null, { query }),
  ];
  const plain = reads();
  const service = localOrganizationService(store, {
    userId: organization.users.reader,
    evidence: 'invented masking test',
    grants: [{ entity: 'x_part', operations: ['read'] }],
  });
  const rows = () => service.query('x_part', { $select: 'x_name,x_whole_m', $orderby: 'x_name' }).value;
  const listed = rows().map((row) => row.x_whole_m);
  assert.equal(listed[0], '****');
  let steps = 0;
  store.pluginPipelineActive = ({ operation }) => operation === 'retrievemultiple';
  store.pluginPipeline = ({ operation }) => void (operation === 'retrievemultiple' && steps++);
  try {
    for (const [index, answer] of reads().entries()) {
      const text = JSON.stringify(answer.results.EntityCollection.entities);
      assert.match(text, /"\*{4}"/);
      assert.doesNotMatch(text, /1234/);
      assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(plain[index].results.EntityCollection.entities)));
    }
    assert.deepEqual(
      rows().map((row) => row.x_whole_m ?? null),
      listed,
    );
  } finally {
    Object.assign(store, { pluginPipeline, pluginPipelineActive });
  }
  assert.ok(steps > 0);
});

// Every query of a kind: what a reader can ask of the own and the related column.
const QUERIES = (kind) => {
  const [number, text] = [`x_whole_${kind}`, `x_text_${kind}`];
  const fetched = (attributes, inner) => `x_parts?fetchXml=${q(fetchXml(attributes, inner))}`;
  const link = (inner) => `<link-entity name="x_box" from="x_boxid" to="x_box" alias="b">${inner}</link-entity>`;
  const applied = (steps) => `x_parts?$apply=${q(steps)}`;
  return [
    `x_parts?$select=x_name,${number},${text}&$orderby=${number},${text},x_name`,
    `x_parts?$select=x_name&$filter=${q(`${number} eq 99 or ${text} eq 'B-45'`)}`,
    ...['eq 500', 'gt 25', 'ne 500'].map(
      (test) => `x_parts?$select=x_name&$orderby=x_name&$filter=${q(`x_box/${number} ${test}`)}`,
    ),
    `x_parts?$select=x_name&$orderby=x_name&$filter=${q(`contains(x_box/${text},'5')`)}`,
    `x_boxes?$select=x_name&$orderby=x_name&$filter=${q(`x_parts/any(p:p/${number} eq 99)`)}`,
    `x_boxes?$select=x_name&$orderby=x_name&$filter=${q(`x_parts/all(p:p/${number} eq 99)`)}`,
    `x_parts?$select=x_name&$orderby=x_box/${number},x_name`,
    ...['min', 'max', 'sum', 'average', 'countdistinct'].map((method) =>
      applied(`aggregate(${number} with ${method} as v)`),
    ),
    applied(`groupby((${number}),aggregate($count as n))`),
    applied(`groupby((x_box/${number}),aggregate($count as n))`),
    applied(`filter(x_box/${number} eq 500)/aggregate($count as n)`),
    fetched('', `<attribute name="x_name"/><order attribute="${number}"/><order attribute="x_name"/>`),
    fetched(
      'count="2" page="2"',
      `<attribute name="x_name"/><order attribute="${number}"/><order attribute="x_name"/>`,
    ),
    fetched('', `<attribute name="x_name"/>${link(`<order attribute="${number}"/>`)}<order attribute="x_name"/>`),
    fetched('distinct="true"', `<attribute name="${number}"/>`),
    ...['min', 'max', 'sum', 'avg', 'count', 'countcolumn'].flatMap((method) => [
      fetched('aggregate="true"', `<attribute name="${number}" alias="v" aggregate="${method}"/>`),
      fetched('aggregate="true"', link(`<attribute name="${number}" alias="v" aggregate="${method}"/>`)),
    ]),
    fetched(
      'aggregate="true"',
      `<attribute name="${number}" alias="g" groupby="true"/><attribute name="x_partid" alias="n" aggregate="count"/>`,
    ),
  ];
};
const answersOf = async (who, routes) => {
  const answers = [];
  for (const route of routes) {
    const { status, text } = await organization.call(who, 'GET', route);
    answers.push([route, status, text.replaceAll(/W\/\\"\d+\\"/g, '')]);
  }
  return answers;
};
const CLEAR = /1234|1472|A-123|B-45|X-5|7531|Q-888/;

// @test-kind security: what a caller cannot read never shows in an answer; no recording states it for these other values
test('answers over a hidden column do not depend on its values, and a masked reader never gets a clear one', async () => {
  const changed = {
    boxes: { ...BOXES, B1: [21, 'Q-1'], B3: [500, 'X-5'] },
    parts: { ...PARTS, P1: [3, 'Q-888', 'B1', 'a'], P3: [7531, 'B-45', 'B2', 'a'], P4: [99, 'K', 'B2', 'b'] },
  };
  const readers = [
    ['reader', 'r'],
    ['reader', 'h'],
  ];
  const before = [];
  for (const [who, kind] of readers) before.push(await answersOf(who, QUERIES(kind)));
  const shared = [await answersOf('sharing', QUERIES('r')), await answersOf('sharing', QUERIES('h'))];
  const masked = await answersOf('reader', [...QUERIES('m'), ...QUERIES('o'), ...QUERIES('u')]);
  await storeValues(organization, changed);
  try {
    for (const [index, [who, kind]] of readers.entries())
      assert.deepEqual(await answersOf(who, QUERIES(kind)), before[index], kind);
    // P2 keeps its shared values, the only ones this caller reads.
    assert.deepEqual(await answersOf('sharing', QUERIES('r')), shared[0]);
    assert.deepEqual(await answersOf('sharing', QUERIES('h')), shared[1]);
    masked.push(...(await answersOf('reader', [...QUERIES('m'), ...QUERIES('o'), ...QUERIES('u')])));
  } finally {
    await storeValues(organization);
  }
  const names = /"(?:@odata|x_name|x_partid|x_boxid)[^,}]*|https?:[^"]*/g;
  for (const [route, , text] of masked) assert.doesNotMatch(text.replaceAll(names, ''), CLEAR, route);
});

// @test-kind security: no recording of these paging cookies; one with the stored values would show them, one written by the caller would test a guess
test('a page ordered by a masked column has no stored value in its cookie and takes no guess from one', async () => {
  const inner = '<attribute name="x_name"/><order attribute="x_whole_m"/>';
  const read = async (attributes) => {
    const response = await fetch(
      `${organization.transport.origin}/api/data/v9.2/x_parts?fetchXml=${q(fetchXml(attributes, inner))}`,
      { headers: { authorization: `Bearer ${organization.tokens.reader}`, prefer: 'odata.include-annotations="*"' } },
    );
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return {
      text,
      names: JSON.parse(text)
        .value.map((row) => row.x_name)
        .join(' '),
    };
  };
  const first = await read('count="2" page="1"');
  assert.equal(first.names, 'P4 P5');
  assert.doesNotMatch(decodeURIComponent(decodeURIComponent(first.text)), /x_whole_m (?:first|last)|last="-?\d/);
  const KEY = `{${partId('P5')}}`;
  const guess = (value) =>
    `count="2" page="2" paging-cookie="${`<cookie page="1"><x_whole_m last="${value}" first="${value}" /><x_partid last="${KEY}" first="${KEY}" /></cookie>`
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')}"`;
  assert.equal((await read(guess(8))).names, 'P3 P7');
  assert.equal((await read(guess(500))).names, 'P3 P7');
});

// @test-kind security: no recording of these paging cookies; an order that only a step puts on a masked column shows its stored values there
test('a RetrieveMultiple step that orders by a masked column puts no stored value in a paging cookie', async (t) => {
  const { store } = organization;
  const { pluginPipeline, pluginPipelineActive } = store;
  t.after(() => Object.assign(store, { pluginPipeline, pluginPipelineActive }));
  // A bound of an ordered column with a value, however often its quotes are escaped.
  const SHOWN = /<x_(?:whole|text)_\w [^>]*(?:last|first)=(?:[\\"&]|quot;|amp;)+[\w-]/;
  let order;
  let place = '</entity>';
  store.pluginPipelineActive = ({ operation }) => operation === 'retrievemultiple';
  store.pluginPipeline = ({ operation, stage, query }) => {
    if (operation === 'retrievemultiple' && stage === 20)
      query.query = query.query.replace(/<order [^>]*>/, '').replace(place, `${order}${place}`);
  };
  const asked = fetchXml(
    'count="1" page="1"',
    '<attribute name="x_name"/><order attribute="x_name"/><link-entity name="x_box" from="x_boxid" to="x_box"></link-entity>',
  );
  const decoded = (text) => decodeURIComponent(decodeURIComponent(text));
  const paths = {
    'Web API': async () => {
      const answer = await organization.call('reader', 'GET', `x_parts?fetchXml=${q(asked)}`);
      return decoded(JSON.stringify(answer));
    },
    SOAP: async () => decoded((await organization.soap('reader', soapBody(asked))).text),
    'plug-in': async () => JSON.stringify(inPlugin(asked)),
  };
  // A row without a value comes first, so each order is descending.
  for (const [path, read] of Object.entries(paths))
    await t.test(path, async () => {
      for (const name of ['x_whole_m', 'x_text_m', 'x_whole_r', 'x_whole_h']) {
        for (place of ['</entity>', '</link-entity>']) {
          order = `<order attribute="${name}" descending="true"/>`;
          const answer = await read();
          assert.match(answer, /P\d/, `${order}${place}`);
          assert.doesNotMatch(answer, SHOWN, `${order}${place}`);
        }
      }
      // The cookie of an order on a column without security keeps its values.
      place = '</entity>';
      order = '<order attribute="x_name" descending="true"/>';
      assert.match(await read(), /<x_name last=\\*(?:"|&quot;|&amp;quot;)P7/);
    });
});

// @test-kind contract: the finding names the column a masked reader tests through a relationship, once per read
test('a condition that tests a masked column through a relationship is reported', async () => {
  const found = [];
  const { fieldSecurity } = organization.api;
  assert.equal(typeof fieldSecurity.reportTested, 'function');
  const original = fieldSecurity.reportTested;
  fieldSecurity.reportTested = (...entry) => found.push(entry);
  try {
    const ask = (kind) =>
      organization.call('reader', 'GET', `x_parts?$select=x_name&$filter=${q(`x_box/x_whole_${kind} eq 1`)}`);
    for (const kind of ['m', 'o', 'u', 'r', 'h']) await ask(kind);
  } finally {
    fieldSecurity.reportTested = original;
  }
  assert.deepEqual(
    found,
    ['m', 'o'].map((kind) => ['x_part', 'x_box', `x_whole_${kind}`]),
  );
});
