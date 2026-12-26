// @test-kind observation: the background-operation status monitor over loopback HTTP checked against the live cov9-cross (run 1797673239750), cov10-cross (run 1797697671590) and cov11-cross (run 1797705353232) recordings, step ids per test; invented schema, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { install as installCustomApis } from '../lib/dataverse-customapi.mjs';
import { signedInDataverse } from './support/signed-in-dataverse.mjs';

const APP = '10000000-0000-4000-8000-0000000000d9';
const SECRET = 'PAQVILO_BACKGROUND_MONITOR_TEST_SECRET';
const API = '50000000-0000-4000-8000-0000000000d9';
const UNKNOWN = '00000000-0000-0000-0000-0000000000b9';

function fixtureState() {
  const state = emptyState();
  state.tables.customapi = [
    { customapiid: API, uniquename: 'x_Mirror', name: 'x_Mirror', bindingtype: 0, isfunction: false, isprivate: false },
  ];
  state.tables.customapirequestparameter = [
    { customapirequestparameterid: API, customapiid: API, uniquename: 'Text', type: 10, isoptional: true },
  ];
  // String, Decimal and StringArray outputs; the handler sets the first two and leaves the array unset.
  state.tables.customapiresponseproperty = ['TextReply:10', 'AmountReply:2', 'StringsReply:11'].map((entry, index) => {
    const [uniquename, type] = entry.split(':');
    return {
      customapiresponsepropertyid: `60000000-0000-4000-8000-00000000000${index}`,
      customapiid: API,
      uniquename,
      type: Number(type),
    };
  });
  return state;
}

// A call with Text "hold" runs until the test releases it, so the monitor can be read while the operation runs.
let release = () => {};
const held = () => new Promise((resolve) => (release = resolve));
const mirror = async (ctx) => {
  if (ctx.inputs.Text === 'hold') await held();
  if (ctx.inputs.Text === 'fail') throw new Error('Invented controlled failure');
  return { outputs: { TextReply: ctx.inputs.Text, AmountReply: 0 } };
};

async function start(t) {
  const { api, token } = await signedInDataverse(t, {
    app: APP,
    secret: SECRET,
    state: fixtureState(),
    extensions: [
      ...EXTENSIONS,
      {
        name: 'customapi',
        install: (host) => installCustomApis(host, { handlers: new Map([['x_mirror', { handler: mirror }]]) }),
      },
    ],
  });
  const send = async (method, url, { bearer = true, headers = {}, body } = {}) => {
    const response = await fetch(/^https?:/.test(url) ? url : `${api.origin}${url}`, {
      method,
      headers: { 'accept-encoding': 'identity', ...(bearer ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body,
    });
    return { status: response.status, headers: response.headers, text: method === 'HEAD' ? '' : await response.text() };
  };
  const queue = async (text = 'r9') => {
    const queued = await send('POST', '/api/data/v9.2/x_Mirror', {
      headers: { 'content-type': 'application/json', prefer: 'respond-async' },
      body: JSON.stringify({ Text: text }),
    });
    assert.equal(queued.status, 202, queued.text);
    return queued.headers.get('location');
  };
  const settled = async (location) => {
    for (let n = 0; n < 200; n++) {
      const read = await send('GET', location);
      if (read.text.includes('"backgroundOperationStateCode": 3')) return read;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error('the operation did not complete');
  };
  return { send, queue, settled };
}

const plain = (answer) => {
  assert.equal(answer.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(answer.headers.get('odata-version'), null);
  assert.equal(answer.headers.get('x-ms-ratelimit-burst-remaining-xrm-requests'), null);
};

// Live cov9-cross cross.background-status-monitor-get (and .accept-json-only, .later).
test('the monitor answers indented JSON: the outputs as the operation set them, then the state and status', async (t) => {
  const { queue, settled } = await start(t);
  const read = await settled(await queue());
  assert.equal(read.status, 200);
  plain(read);
  assert.equal(
    read.text,
    '{\r\n  "TextReply": "r9",\r\n  "AmountReply": 0.0,\r\n  "StringsReply": null,\r\n  "backgroundOperationStateCode": 3,\r\n  "backgroundOperationStatusCode": 30\r\n}',
  );
});

// Live cov9-cross cross.background-status-monitor-get.unknown-id, .malformed-id, .head, .options, .post;
// cross.background-status-monitor-delete and .unknown-id.
test('the monitor refuses an unknown or malformed id, other methods and the cancel of a completed operation', async (t) => {
  const { send, queue, settled } = await start(t);
  const location = await queue();
  await settled(location);
  const unknown = `/api/backgroundoperation/${UNKNOWN}`;
  const missing = '{\r\n  "message": "Did not find background operation record."\r\n}';
  for (const method of ['GET', 'DELETE']) {
    const answer = await send(method, unknown);
    assert.deepEqual([answer.status, answer.text], [404, missing]);
    plain(answer);
  }
  const malformed = await send('GET', '/api/backgroundoperation/not-a-guid');
  assert.deepEqual([malformed.status, malformed.text], [400, '{"Message":"The request is invalid."}']);
  for (const method of ['HEAD', 'OPTIONS', 'POST']) {
    const answer = await send(
      method,
      location,
      method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {},
    );
    assert.equal(answer.status, 405, method);
    assert.equal(answer.headers.get('allow'), 'GET,DELETE,OPTIONS,GET,HEAD,POST');
    if (method !== 'HEAD')
      assert.equal(answer.text, `{"Message":"The requested resource does not support http method '${method}'."}`);
  }
  const cancel = await send('DELETE', location);
  assert.equal(cancel.status, 409);
  assert.equal(
    cancel.text,
    '{\r\n  "message": "Canceling background operation is not allowed after it is in terminal state."\r\n}',
  );
});

// Live cov9-cross cross.background-status-monitor-get.early (0/0) and cross.background-status-monitor-delete.fresh.after (2/20).
test('the monitor of an operation that has not completed names Retry-After: 120; a completed one does not', async (t) => {
  const { send, queue, settled } = await start(t);
  const location = await queue('hold');
  let running;
  for (let n = 0; n < 200 && !running?.text.includes('"backgroundOperationStateCode": 2'); n++) {
    running = await send('GET', location);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(running.status, 200);
  assert.match(running.text, /"backgroundOperationStateCode": 2/);
  assert.equal(running.headers.get('retry-after'), '120');
  release();
  const done = await settled(location);
  assert.equal(done.headers.get('retry-after'), null);
});

const ROW_SELECT =
  '$select=backgroundoperationstatecode,backgroundoperationstatuscode,outputparameters,errorcode,errormessage,retrycount';
const rowOf = async (send, location) => {
  const id = location.split('/').pop();
  const read = await send('GET', `/api/data/v9.2/backgroundoperations(${id})?${ROW_SELECT}`);
  assert.equal(read.status, 200, read.text);
  return JSON.parse(read.text);
};

// Live cov10-cross 1797697671590 cross.background-cancel-before-start.row-later: {"Key":"AmountReply","Value":0.0}.
test('the row keeps the decimal point of a Decimal output in its output parameters', async (t) => {
  const { send, queue, settled } = await start(t);
  const location = await queue('r10');
  await settled(location);
  const row = await rowOf(send, location);
  assert.equal(
    row.outputparameters,
    '[{"Key":"TextReply","Value":"r10"},{"Key":"AmountReply","Value":0.0},{"Key":"StringsReply","Value":null}]',
  );
});

// Live cov10-cross 1797697671590 cross.background-operation-failure-monitor (and .coded, .inner, .unhandled), .row and
// .row-later: after its first attempt fails the operation waits for its retry Locked and In Progress (2/20), with no error
// members on the monitor or the row.
test('a failed attempt waits for its retry Locked and In Progress, without error members', async (t) => {
  const { send, queue } = await start(t);
  const location = await queue('fail');
  let row;
  for (let n = 0; n < 200 && !(row?.retrycount >= 1); n++) {
    row = await rowOf(send, location);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(row.retrycount >= 1);
  assert.deepEqual(
    [row.backgroundoperationstatecode, row.backgroundoperationstatuscode, row.errorcode, row.errormessage],
    [2, 20, null, null],
  );
  const monitor = await send('GET', location);
  assert.equal(monitor.text, '{\r\n  "backgroundOperationStateCode": 2,\r\n  "backgroundOperationStatusCode": 20\r\n}');
  assert.equal(monitor.headers.get('retry-after'), '120');
});

// Live cov10-cross 1797697671590 cross.background-monitor-cors-preflight and .delete: a preflight without a token answers
// 200 with the requested headers and an hour's lifetime, naming only a method a browser has to ask for.
test('a CORS preflight on the monitor answers as the Web API preflight does', async (t) => {
  const { send, queue } = await start(t);
  const location = await queue('hold');
  t.after(() => release());
  for (const [method, allowed] of [
    ['GET', null],
    ['DELETE', 'DELETE'],
  ]) {
    const answer = await send('OPTIONS', location, {
      bearer: false,
      headers: {
        origin: 'https://example.invalid',
        'access-control-request-method': method,
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    assert.equal(answer.status, 200, method);
    assert.equal(answer.text, '');
    assert.equal(answer.headers.get('access-control-allow-origin'), '*');
    assert.equal(answer.headers.get('access-control-allow-headers'), 'authorization,content-type');
    assert.equal(answer.headers.get('access-control-allow-methods'), allowed);
    assert.equal(answer.headers.get('access-control-max-age'), '3600');
    assert.equal(answer.headers.get('odata-version'), null);
  }
});

const operationRows = async (send) => {
  const read = await send('GET', '/api/data/v9.2/backgroundoperations?$select=backgroundoperationid');
  assert.equal(read.status, 200, read.text);
  return JSON.parse(read.text).value;
};

// Live cov11-cross 1797705353232 cross.respond-async-invalid-parameters (.odata-type and the other bodies): a request the
// reader refuses is refused with Prefer: respond-async exactly as without it, and no background operation is created.
test('a respond-async call with invalid input is refused at once, as without the preference, with no operation', async (t) => {
  const { send } = await start(t);
  for (const body of [{ Unknown: 1 }, { '@odata.type': '#Microsoft.Dynamics.CRM.x_thing', Text: 'r11' }]) {
    const post = (prefer) =>
      send('POST', '/api/data/v9.2/x_Mirror', {
        headers: { 'content-type': 'application/json', ...prefer },
        body: JSON.stringify(body),
      });
    const queued = await post({ prefer: 'respond-async' });
    const plainAnswer = await post({});
    assert.equal(queued.status, 400, queued.text);
    assert.deepEqual([queued.status, queued.text], [plainAnswer.status, plainAnswer.text]);
    assert.equal(queued.headers.get('location'), null);
    assert.equal(queued.headers.get('preference-applied'), null);
  }
  assert.deepEqual(await operationRows(send), []);
});

const PART =
  'POST /api/data/v9.2/x_Mirror HTTP/1.1\r\nContent-Type: application/json\r\nPrefer: respond-async\r\n\r\n{"Text":"r11"}\r\n';
const HTTP_PART = `Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: 1\r\n\r\n${PART}`;

// Live cov11-cross 1797705353232 cross.respond-async-in-batch-part, .changeset and .json: a batch part's own
// Prefer: respond-async is not applied; the part runs at once and answers 200 with its output.
test('a batch part with Prefer: respond-async runs at once, in a change set and as a JSON batch item too', async (t) => {
  const { send } = await start(t);
  const plainBatch = `--b\r\n${HTTP_PART}--b--\r\n`;
  const changeSet = `--b\r\nContent-Type: multipart/mixed; boundary=c\r\n\r\n--c\r\n${HTTP_PART}--c--\r\n--b--\r\n`;
  const answers = [
    await send('POST', '/api/data/v9.2/$batch', {
      headers: { 'content-type': 'multipart/mixed; boundary=b' },
      body: plainBatch,
    }),
    await send('POST', '/api/data/v9.2/$batch', {
      headers: { 'content-type': 'multipart/mixed; boundary=b' },
      body: changeSet,
    }),
    await send('POST', '/api/data/v9.2/$batch', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requests: [
          {
            id: '1',
            method: 'POST',
            url: 'x_Mirror',
            headers: { 'Content-Type': 'application/json', Prefer: 'respond-async' },
            body: { Text: 'r11' },
          },
        ],
      }),
    }),
  ];
  for (const answer of answers) {
    assert.equal(answer.status, 200, answer.text);
    assert.match(answer.text, /HTTP\/1\.1 200 OK/);
    assert.match(answer.text, /"TextReply":"r11"/);
    assert.doesNotMatch(answer.text, /202 Accepted|Preference-Applied|backgroundoperation/i);
  }
  assert.deepEqual(await operationRows(send), []);
});
