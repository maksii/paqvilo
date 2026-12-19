// @test-kind observation: the background-operation status monitor over loopback HTTP checked against the live cov9-cross recording (run 1797673239750), step ids per test; invented schema, not replay cases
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
