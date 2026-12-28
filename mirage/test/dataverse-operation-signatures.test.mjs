// How the service reads a platform operation call before its message runs (dataverse-operation-signatures.mjs): the URI
// parser, the payload reader and the message's own required fields, in that order, and the context of a JSON answer.
// @test-kind observation: each rule follows recorded native Web API answers of operations-actions 1797468488595 and operations-functions 1797468188669
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore, emptyState } from '../lib/data.mjs';
import { readDataverseBody } from '../lib/dataverse-payload-reader.mjs';
import { dataverseError, parseFunctionParameters } from '../lib/dataverse-odata.mjs';
import {
  assertAliasValues,
  assertNoQueryFunction,
  assertOperationParameters,
  metadataCacheMiss,
  operationContext,
  platformSignature,
  unsupportedTable,
} from '../lib/dataverse-operation-signatures.mjs';

const thrown = (fn) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail('expected a refusal');
};
// The REQ_ID values and nosniff of the answer a refusal becomes.
const headersOf = (error) => {
  const { headers } = dataverseError(error, { requestId: 'r-1' });
  return { reqId: headers.REQ_ID, nosniff: headers['x-content-type-options'] ?? null };
};

const refusal = (fn) => {
  try {
    fn();
  } catch (error) {
    return { status: error.status, code: error.details?.innerCode, message: error.message };
  }
  assert.fail('expected a refusal');
};

const functionCall = (name, paramsText, query = '') => {
  const url = new URL(`https://org.example.test/api/data/v9.2/${name}(${paramsText})${query}`);
  const signature = platformSignature({ name, kind: 'function', binding: 'unbound' });
  const names = Object.keys(parseFunctionParameters(paramsText, url.searchParams));
  return () => {
    assertAliasValues(paramsText, url.searchParams);
    assertOperationParameters(signature, { method: 'GET', route: { kind: 'function' }, url, names, paramsText });
  };
};

const actionCall = (name, body) => {
  const signature = platformSignature({ name, kind: 'action', binding: 'unbound' });
  const payload = readDataverseBody(Buffer.from(JSON.stringify(body)), 'application/json', { set: '' });
  return () =>
    assertOperationParameters(signature, {
      method: 'POST',
      route: { kind: 'function', name },
      url: new URL(`https://org.example.test/api/data/v9.2/${name}`),
      payload,
      now: 0,
    });
};

test('a query function at the service root is no resource, whatever it is given', () => {
  assert.deepEqual(
    refusal(() => assertNoQueryFunction('LastXDays')),
    {
      status: 404,
      code: '0x80060888',
      message: "Resource not found for the segment 'LastXDays'.",
    },
  );
  assert.doesNotThrow(() => assertNoQueryFunction('WhoAmI'));
});

test('an alias value that goes on after its literal is a syntax error at the position after it', () => {
  const query = `?@p0=${encodeURIComponent("'abc'?$select=x")}`;
  assert.deepEqual(refusal(functionCall('CalculateTotalTimeIncident', 'IncidentId=@p0', query)), {
    status: 400,
    code: '0x80060888',
    message: "Syntax error at position 6 in ''abc'?$select=x'.",
  });
});

test('the declared required parameters are named before the message fields, and a partly named call finds no function', () => {
  // A call with no names reaches the message, which names its first missing non-nullable parameter.
  assert.equal(refusal(functionCall('RetrieveDuplicates', '')).code, '0x80040203');
  assert.match(refusal(functionCall('RetrieveDuplicates', '')).message, /'BusinessEntity'/);
  // A named call has to name every parameter not annotated optional, or the URI parser finds no such function.
  assert.deepEqual(refusal(functionCall('CheckIncomingEmail', "MessageId='m'")), {
    status: 404,
    code: '0x80060888',
    message: "Resource not found for the segment 'CheckIncomingEmail'.",
  });
});

test('a quoted literal binds to a string parameter only', () => {
  const quoted = refusal(functionCall('RetrieveMissingComponents', 'CustomizationFile=@p0', "?@p0='AA%3D%3D'"));
  assert.deepEqual(quoted, {
    status: 400,
    code: '0x80060888',
    message: "Expression of type 'Edm.String' cannot be converted to type 'Edm.Binary'.",
  });
  assert.doesNotThrow(functionCall('RetrieveMissingComponents', 'CustomizationFile=@p0', "?@p0=binary'AA'"));
});

test('a nullable message field is still required by the message', () => {
  const body = { Target: { '@odata.type': 'Microsoft.Dynamics.CRM.account', accountid: crypto.randomUUID() } };
  assert.deepEqual(refusal(actionCall('GrantAccess', { ...body, PrincipalAccess: null })), {
    status: 400,
    code: '0x80040203',
    message: "Required field 'PrincipalAccess' is missing for RequestName='GrantAccess'",
  });
});

// @test-kind observation: operations-functions Rollup.empty, the first missing field in declaration order
test('a call without names reports the first missing field in declaration order', () => {
  assert.deepEqual(refusal(functionCall('Rollup', '')), {
    status: 400,
    code: '0x80040203',
    message: "Required field 'Target' is missing for RequestName='Rollup'",
  });
});

test('the context of an answer follows the declared return type', () => {
  const sets = { widget: 'widgets' };
  const context = (returns) => operationContext({ returns }, (logical) => sets[logical]);
  assert.equal(context('mscrm.WhoAmIResponse'), 'Microsoft.Dynamics.CRM.WhoAmIResponse');
  assert.equal(context('Collection(mscrm.TimeInfo)'), 'Collection(Microsoft.Dynamics.CRM.TimeInfo)');
  assert.equal(context('mscrm.widget'), 'widgets/$entity');
  assert.equal(context('Collection(mscrm.widget)'), 'widgets');
  assert.equal(context('Collection(mscrm.crmbaseentity)'), null);
  assert.equal(context('Edm.String'), null);
});

test('the refusals of an unknown table name the metadata cache with its version, and a table without a processor', () => {
  const store = new DataStore({ state: emptyState() });
  const lazy = metadataCacheMiss(store, 'gadget');
  assert.equal(lazy.details.innerCode, '0x80041102');
  assert.match(
    lazy.message,
    /^The entity with a name = 'gadget' with namemapping = 'Logical' was not found in the MetadataCache\.LazyDynamicMetadataCache with version (\d+) and timestamp \1$/,
  );
  assert.equal(
    metadataCacheMiss(store, 'gadget', { mapping: 'Platform', lazy: false }).message,
    "The entity with a name = 'gadget' with namemapping = 'Platform' was not found in the MetadataCache.",
  );
  assert.equal(
    unsupportedTable('Merge', 'gadget').message,
    "The 'Merge' method does not support entities of type 'gadget'. MessageProcessorCache returned MessageProcessor.Empty. ",
  );
});

test('a URI parser refusal answers one REQ_ID and no nosniff; the bound missing segment repeats REQ_ID', () => {
  const quoted = thrown(functionCall('RetrieveMissingComponents', 'CustomizationFile=@p0', "?@p0='AA%3D%3D'"));
  assert.deepEqual(headersOf(quoted), { reqId: 'r-1', nosniff: null });
  const syntax = thrown(
    functionCall('CalculateTotalTimeIncident', 'IncidentId=@p0', `?@p0=${encodeURIComponent("'abc'?$select=x")}`),
  );
  assert.deepEqual(headersOf(syntax), { reqId: 'r-1', nosniff: null });
  // The unbound form names the segment with a closing dot and one REQ_ID.
  assert.deepEqual(headersOf(thrown(() => assertNoQueryFunction('LastXDays'))), { reqId: 'r-1', nosniff: null });
  // An entity-bound call that names no declared parameter is the last path segment, without the dot, and repeats REQ_ID.
  const url = new URL(
    'https://org.example.test/api/data/v9.2/systemusers(00000000-0000-4000-8000-000000000001)/Microsoft.Dynamics.CRM.RetrieveUserQueues(contoso_unknown=@p0)?@p0=1',
  );
  const signature = platformSignature({
    name: 'RetrieveUserQueues',
    kind: 'function',
    binding: 'entity',
    entity: 'systemuser',
  });
  const bound = thrown(() =>
    assertOperationParameters(signature, {
      method: 'GET',
      route: { kind: 'boundFunction' },
      url,
      names: ['contoso_unknown'],
      paramsText: 'contoso_unknown=@p0',
    }),
  );
  assert.equal(
    bound.message,
    "Resource not found for the segment 'Microsoft.Dynamics.CRM.RetrieveUserQueues(contoso_unknown=@p0)'",
  );
  assert.deepEqual(headersOf(bound), { reqId: ['r-1', 'r-1'], nosniff: null });
});
