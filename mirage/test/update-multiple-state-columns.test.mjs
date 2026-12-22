// @test-kind observation: recorded 2026-12-22, two runs: UpdateMultiple on the Dataverse Web API with statecode, statuscode and a text column spread over two entries, for two rows and for one row named twice, in both orders, with the stored row, modifiedon and the row version read before and after
import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createOrganizationBackend } from '../lib/organization-backend.mjs';
import { pluginCatalogue } from '../lib/exported-plugins.mjs';
import { sdkValueToRecord } from '../lib/local-organization-service.mjs';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { ownedFixture } from '../testing/owned-fixture.mjs';
import { startPortalAndDataverse } from './portal-dataverse-site-fixture.mjs';
import { ADMIN, readFixture } from './read-projection-fixture.mjs';
import { execute, pair, str, valueEl } from './support/soap-requests.mjs';

const text = { dataverseType: 'nvarchar' };
const option = (value, label, state) => ({ value, label, ...(state === undefined ? {} : { state }) });
const MAPPING = {
  logicalName: 'x_row',
  entitySet: 'x_rows',
  idColumn: 'x_rowid',
  nameColumn: 'x_name',
  relationships: {},
  fields: {
    x_name: text,
    x_note: text,
    statecode: { dataverseType: 'state', options: [option(0, 'Active'), option(1, 'Inactive')] },
    statuscode: {
      dataverseType: 'status',
      options: [option(1, 'Active', 0), option(2, 'Inactive', 1), option(3, 'Waiting', 0), option(4, 'Archived', 1)],
    },
  },
};

const TEXT = { x_name: 'text' };
const NOTE = { x_note: 'note' };
const INACTIVE = { statecode: 1 };
const INACTIVE_PAIR = { statecode: 1, statuscode: 2 };
const ACTIVE = { statecode: 0 };
const ACTIVE_PAIR = { statecode: 0, statuscode: 1 };
const reason = (statuscode) => ({ statuscode });
const WAITING = reason(3);

// The two refusals, by the entry whose row they name.
const wrongReason =
  (entry, value = 2, state = 'Active') =>
  (ids) =>
    `${value} is not a valid status code for state code x_rowState.${state} on x_row with Id ${ids[entry]}.`;
const noState = (entry) => (ids) => `-1 is not a valid state code on x_row with Id ${ids[entry]}.`;

// Two different rows: [the entries, the rows afterwards as [x_name, statecode, statuscode] or the refusal, the start].
const TWO_ROWS = [
  [[INACTIVE, reason(2)], wrongReason(1)],
  [[reason(2), INACTIVE], wrongReason(0)],
  [
    [INACTIVE, TEXT],
    [
      ['before', 1, 2],
      ['text', 0, 1],
    ],
  ],
  [
    [TEXT, INACTIVE],
    [
      ['text', 0, 1],
      ['before', 1, 2],
    ],
  ],
  [
    [INACTIVE_PAIR, TEXT],
    [
      ['before', 1, 2],
      ['text', 0, 1],
    ],
  ],
  [
    [TEXT, INACTIVE_PAIR],
    [
      ['text', 0, 1],
      ['before', 1, 2],
    ],
  ],
  [
    [INACTIVE, WAITING],
    [
      ['before', 1, 2],
      ['before', 0, 3],
    ],
  ],
  [
    [WAITING, INACTIVE],
    [
      ['before', 0, 3],
      ['before', 1, 2],
    ],
  ],
  [[reason(2), TEXT], wrongReason(0)],
  [[TEXT, reason(2)], wrongReason(1)],
];

// One row in every entry: [the entries, the row afterwards or the refusal, the start].
const ONE_ROW = [
  [
    [INACTIVE, TEXT],
    ['text', 0, 1],
  ],
  [[TEXT, INACTIVE], noState(0)],
  [
    [INACTIVE_PAIR, TEXT],
    ['text', 0, 1],
  ],
  [[TEXT, INACTIVE_PAIR], noState(0)],
  [
    [INACTIVE, WAITING],
    ['before', 0, 3],
  ],
  [[WAITING, INACTIVE], noState(0)],
  [[INACTIVE, reason(2)], wrongReason(0)],
  [[reason(2), INACTIVE], wrongReason(0)],
  [
    [ACTIVE, TEXT],
    ['text', 1, 2],
    [1, 2],
  ],
  // The earlier recordings of the same day.
  [
    [TEXT, { x_name: 'second' }],
    ['text', 0, 1],
  ],
  [
    [
      { ...TEXT, ...INACTIVE_PAIR },
      { x_name: 'second', ...ACTIVE_PAIR },
    ],
    ['text', 0, 1],
  ],
  [
    [
      { ...TEXT, ...ACTIVE_PAIR },
      { x_name: 'second', ...INACTIVE_PAIR },
    ],
    ['text', 1, 2],
  ],
  [
    [TEXT, INACTIVE_PAIR, NOTE],
    ['text', 0, 1],
  ],
  [
    [TEXT, reason(1)],
    ['text', 0, 1],
  ],
  [[TEXT, reason(2)], wrongReason(0)],
  [[INACTIVE_PAIR, reason(1)], wrongReason(0)],
  [[INACTIVE_PAIR, reason(2)], wrongReason(0)],
  [[reason(2)], wrongReason(0)],
  [[INACTIVE], ['before', 1, 2]],
  [[INACTIVE_PAIR], ['before', 1, 2]],
];

const START = [0, 1];
const rowId = (number, second) => `2000000${second ? 1 : 0}-0000-4000-8000-${String(number).padStart(12, '0')}`;
/** Every case has rows of its own, so one runtime serves the whole table. */
function casesOf(twoRows, oneRow) {
  const cases = [
    ...twoRows.map(([entries, expected, start]) => ({ entries, expected, start, kind: 'two rows' })),
    ...oneRow.map(([entries, expected, start]) => ({
      entries,
      expected: typeof expected === 'function' ? expected : [expected],
      start,
      kind: 'one row',
    })),
  ];
  return cases.map((item, number) => {
    const ids = item.entries.map((_, entry) => rowId(number, item.kind === 'two rows' && entry > 0));
    return { ...item, ids, name: `${item.kind}: ${JSON.stringify(item.entries)}` };
  });
}
const site = (cases) => ({
  mappings: { x_row: MAPPING },
  tables: {
    x_row: cases.flatMap(({ ids, start: [statecode, statuscode] = START }) =>
      [...new Set(ids)].map((x_rowid) => ({
        x_rowid,
        x_name: 'before',
        statecode,
        statuscode,
        modifiedon: '2026-01-01T00:00:00Z',
      })),
    ),
  },
});

/** Sends every case through `send(case)`, which answers the text of a refusal or null, and reads the rows it leaves. */
async function replay(cases, rows, send) {
  const read = (ids) => [...new Set(ids)].map((id) => structuredClone(rows().find((row) => row.x_rowid === id)));
  const seen = [];
  for (const item of cases) {
    const before = read(item.ids);
    const refusal = await send(item);
    const after = read(item.ids);
    const changed = (name) => after.map((row, index) => row[name] !== before[index][name]);
    seen.push({
      name: item.name,
      refusal,
      rows: after.map((row) => [row.x_name, row.statecode, row.statuscode]),
      modified: changed('modifiedon'),
      version: changed('versionnumber'),
      untouched: isDeepStrictEqual(after, before),
    });
  }
  return seen;
}
/** What a case leaves: a refusal keeps every row as it was, an accepted call stamps every row. */
const recorded = (cases) =>
  cases.map(({ name, ids, expected, start: state = START }) => {
    const refused = typeof expected === 'function';
    const rows = refused ? [...new Set(ids)].map(() => ['before', ...state]) : expected;
    const stamped = rows.map(() => !refused);
    return {
      name,
      refusal: refused ? expected(ids) : null,
      rows,
      modified: stamped,
      version: stamped,
      untouched: refused,
    };
  });

const start = (t, cases) => startPortalAndDataverse(t, { webApi: { x_row: 'x_name' }, initial: site(cases) });
const overWebApi = async (t, cases) => {
  const client = await start(t, cases);
  return replay(
    cases,
    () => client.rows('x_row'),
    async ({ ids, entries, name }) => {
      const answer = await client.organization('POST', 'x_rows/Microsoft.Dynamics.CRM.UpdateMultiple', {
        Targets: entries.map((entry, index) => ({
          '@odata.type': 'Microsoft.Dynamics.CRM.x_row',
          x_rowid: ids[index],
          ...entry,
        })),
      });
      if (answer.status === 204) return null;
      const { message } = JSON.parse(answer.text).error;
      assert.deepEqual(
        [answer.status, answer.text],
        [400, JSON.stringify({ error: { code: '0x80048408', message } })],
        name,
      );
      return message;
    },
  );
};

const CHOICES = new Set(['statecode', 'statuscode']);
const overSoap = async (t, cases) => {
  const client = await start(t, cases);
  const attribute = ([name, value]) =>
    pair(name, CHOICES.has(name) ? valueEl('a:OptionSetValue', `<a:Value>${value}</a:Value>`) : str(value));
  const entity = (entry, id) =>
    `<a:Entity><a:Attributes>${Object.entries(entry).map(attribute).join('')}</a:Attributes>` +
    `<a:Id>${id}</a:Id><a:LogicalName>x_row</a:LogicalName></a:Entity>`;
  return replay(
    cases,
    () => client.rows('x_row'),
    async ({ ids, entries, name }) => {
      const list = entries.map((entry, index) => entity(entry, ids[index])).join('');
      const targets = valueEl(
        'a:EntityCollection',
        `<a:Entities>${list}</a:Entities><a:EntityName>x_row</a:EntityName>`,
      );
      const answer = await client.soap(
        'Execute',
        execute('OrganizationRequest', 'UpdateMultiple', [pair('Targets', targets)]),
      );
      if (answer.status === 200) return null;
      const code = /<ErrorCode>(-?\d+)<\/ErrorCode>/.exec(answer.text)?.[1];
      assert.deepEqual([answer.status, Number(code)], [500, 0x80048408 | 0], `${name}: ${answer.text}`);
      return /<Message>([^<]*)<\/Message>/.exec(answer.text)?.[1];
    },
  );
};

const sdkEntity = (entry, id) => ({
  $type: 'Entity',
  logicalName: 'x_row',
  id,
  attributes: Object.fromEntries(
    Object.entries(entry).map(([name, value]) => [
      name,
      CHOICES.has(name) ? { $type: 'OptionSetValue', value } : value,
    ]),
  ),
});
/** Sends a case as the UpdateMultiple of a plug-in's IOrganizationService. */
const sdkCaller = (store) => {
  const { systemuserid: userId } = store.state.tables.systemuser.find(
    (row) => String(row.applicationid ?? '').toLowerCase() === ADMIN,
  );
  const evidence = 'Invented fixture';
  const profile = {
    userId,
    evidence,
    grants: [{ entity: 'x_row', operations: ['read', 'update'] }],
    bulkTables: [{ entity: 'x_row', tableType: 'standard', evidence, messages: ['UpdateMultiple'] }],
  };
  return ({ ids, entries }) => {
    const entities = entries.map((entry, index) => sdkEntity(entry, ids[index]));
    const collection = { $type: 'EntityCollection', entityName: 'x_row', entities };
    try {
      dispatchSdkCall({ store, profile, message: { userId, method: 'UpdateMultiple', arguments: [collection] } });
      return null;
    } catch (error) {
      assert.equal(error.details?.innerCode, '0x80048408', error.stack);
      return error.message;
    }
  };
};
const overSdk = async (t, cases) => {
  const { store } = await readFixture(t, site(cases));
  return replay(cases, () => store.state.tables.x_row, sdkCaller(store));
};

test('Web API: one rule gives every recorded answer and stored row', async (t) => {
  const cases = casesOf(TWO_ROWS, ONE_ROW);
  assert.deepEqual(await overWebApi(t, cases), recorded(cases));
});

// @test-kind contract: IOrganizationService runs the message of the Web API, so the recorded rows and refusals apply to it
test('IOrganizationService: the same answers and rows', async (t) => {
  const cases = casesOf(TWO_ROWS, ONE_ROW);
  assert.deepEqual(await overSdk(t, cases), recorded(cases));
});

// @test-kind contract: SOAP runs the message of the Web API, so the recorded rows and refusals apply to it
test('SOAP: the same answers and rows', async (t) => {
  const cases = casesOf(TWO_ROWS, ONE_ROW);
  assert.deepEqual(await overSoap(t, cases), recorded(cases));
});

// @test-kind contract: the metadata of the table names the state of every status reason, an added one included
test('an added status reason belongs to the state its metadata names', async (t) => {
  const two = [
    [[reason(4), TEXT], wrongReason(0, 4)],
    [
      [reason(4), TEXT],
      [
        ['before', 1, 4],
        ['text', 1, 2],
      ],
      [1, 2],
    ],
    [[WAITING, TEXT], wrongReason(0, 3, 'Inactive'), [1, 2]],
    [
      [{ statecode: 1, statuscode: 4 }, TEXT],
      [
        ['before', 1, 4],
        ['text', 0, 1],
      ],
    ],
  ];
  const one = [
    [[INACTIVE, reason(4)], wrongReason(0, 4)],
    [
      [ACTIVE, reason(4)],
      ['before', 1, 4],
      [1, 2],
    ],
    [[ACTIVE, WAITING], wrongReason(0, 3, 'Inactive'), [1, 2]],
  ];
  const cases = casesOf(two, one);
  assert.deepEqual(await overWebApi(t, cases), recorded(cases));
  assert.deepEqual(await overSdk(t, cases), recorded(cases));
});

// @test-kind unproven: a reason alone before another column of the same row was not recorded; the rule that explains the recorded cases checks and writes it as it does in the last entry
test('a reason alone in the first entry is checked and written too', async (t) => {
  const cases = casesOf(
    [],
    [
      [
        [WAITING, TEXT],
        ['text', 0, 3],
      ],
      [[reason(2), TEXT], wrongReason(0)],
    ],
  );
  assert.deepEqual(await overWebApi(t, cases), recorded(cases));
  assert.deepEqual(await overSdk(t, cases), recorded(cases));
});

// @test-kind contract: an UpdateMultiple step reads every entry and an Update step the columns of its own entry, not the merged row, from both callers; a state that is not applied stays in the Target of its entry
test('the steps see the state columns of each entry', async (t) => {
  const cases = casesOf([[[INACTIVE_PAIR, TEXT]]], [[[INACTIVE_PAIR, TEXT]], [[INACTIVE_PAIR, ACTIVE_PAIR]]]);
  const step = (n, message, stage) => ({
    id: `5000000${n}-0000-4000-8000-000000000001`,
    enabled: true,
    entity: 'x_row',
    message,
    stage,
    rank: 1,
    mode: 0,
    supportedDeployment: 0,
    filteringAttributes: [],
    images: [],
    typeName: 'Invented.Observer',
    assemblyId: 'invented',
  });
  const steps = [
    step(1, 'UpdateMultiple', 10),
    step(2, 'Update', 10),
    step(3, 'UpdateMultiple', 40),
    step(4, 'Update', 40),
  ];
  const seen = [];
  const columns = (record) =>
    Object.fromEntries(
      ['x_name', 'statecode', 'statuscode']
        .filter((name) => Object.hasOwn(record, name))
        .map((name) => [name, record[name]]),
    );
  const observe = ({ stage, target, targets }) =>
    void seen.push([stage, targets ? targets.map((entity) => columns(sdkValueToRecord(entity))) : columns(target)]);
  const handlers = new Map(steps.map(({ id }) => [id, observe]));
  const items = pluginCatalogue({ plugins: { steps }, handlers, overrides: {}, runtimes: new Map() });
  const overHttp =
    ({ request }) =>
    async ({ ids, entries }) => {
      const answer = await request('POST', '/x_rows/Microsoft.Dynamics.CRM.UpdateMultiple', {
        Targets: entries.map((entry, index) => ({
          '@odata.type': 'Microsoft.Dynamics.CRM.x_row',
          x_rowid: ids[index],
          ...entry,
        })),
      });
      return answer.status === 204 ? null : answer.text();
    };
  for (const [caller, sender] of [
    ['Web API', overHttp],
    ['IOrganizationService', ({ store }) => sdkCaller(store)],
  ]) {
    const f = await readFixture(t, site(cases));
    const backend = await createOrganizationBackend({ store: f.store, items: () => items, handlers });
    ownedFixture(t).add(() => backend.close());
    const send = sender(f);
    for (const item of cases) {
      seen.length = 0;
      assert.equal(await send(item), null, `${caller}: ${item.name}`);
      assert.deepEqual(
        seen,
        [10, 40].flatMap((stage) => [[stage, item.entries], ...item.entries.map((entry) => [stage, entry])]),
        `${caller}: ${item.name}`,
      );
    }
  }
});
