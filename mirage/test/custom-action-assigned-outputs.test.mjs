// @test-kind observation: recorded 2026-12-22: the Web API answers of a custom process action whose designer steps assign an EntityReference output, alone and beside a string, with and without a row, and the errors of an empty text, of a missing input row and of full metadata; the Solution and its rows are invented, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { packSiteSimulator } from './plugin-fixture.mjs';
import { assignOutput, write } from './support/designer-steps.mjs';
import { clientCredentialsCall } from './support/web-api.mjs';

const id = (n) => `d0d00000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROW = id(1);
// No table holds a row with this id.
const MISSING = id(99);
const REFERENCE = 'mxs:EntityReference';
const TEXT = 'x:String';
const argument = (name, type, direction) =>
  `<x:Property Name="${name}" Type="${direction === 'Input' ? 'In' : 'Out'}Argument(${type})"><x:Property.Attributes><mxsw:ArgumentRequiredAttribute Value="False" /><mxsw:ArgumentTargetAttribute Value="False" /><mxsw:ArgumentDirectionAttribute Value="${direction}" /><mxsw:ArgumentEntityAttribute Value="${type === REFERENCE ? 'contact' : ''}" /></x:Property.Attributes></x:Property>`;
// An unbound action: its arguments as [name, type] and its steps.
const action = (n, name, { inputs, outputs, steps }) => ({
  [`solution/Workflows/${name}-${id(n)}.xaml.data.xml`]: `<Workflow WorkflowId="{${id(n)}}" Name="${name}"><Type>1</Type><StateCode>1</StateCode><Category>3</Category><PrimaryEntity>none</PrimaryEntity><UniqueName>${name}</UniqueName></Workflow>`,
  [`solution/Workflows/${name}-${id(n)}.xaml`]: `<Activity x:Class="XrmWorkflowInvented" xmlns="http://schemas.microsoft.com/netfx/2009/xaml/activities" xmlns:mxs="clr-namespace:Microsoft.Xrm.Sdk;assembly=Microsoft.Xrm.Sdk" xmlns:mxsw="clr-namespace:Microsoft.Xrm.Sdk.Workflow;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:mxswa="clr-namespace:Microsoft.Xrm.Sdk.Workflow.Activities;assembly=Microsoft.Xrm.Sdk.Workflow" xmlns:s="clr-namespace:System;assembly=mscorlib" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><x:Members>${inputs.map((item) => argument(...item, 'Input')).join('')}${outputs.map((item) => argument(...item, 'Output')).join('')}</x:Members><mxswa:Workflow>${steps}</mxswa:Workflow></Activity>`,
});

const rowFrom = (n) => assignOutput(n, 'Row', 'reference', { row: 'Item', table: 'contact', column: 'contactid' });
const textFrom = (n, from) => assignOutput(n, 'Text', 'string', from);
const files = {
  'portal/website.yml': 'adx_websiteid: contoso-site\nadx_name: Contoso',
  'portal/Home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true',
  'portal/Home.webpage.copy.html': '<p>Contoso</p>',
  'solution/Other/Solution.xml':
    '<ImportExportXml><SolutionManifest><UniqueName>ContosoActions</UniqueName><Version>1.0.0.0</Version><Publisher><UniqueName>contoso</UniqueName><CustomizationPrefix>x</CustomizationPrefix></Publisher></SolutionManifest></ImportExportXml>',
  ...action(11, 'ActOne', { inputs: [['Item', REFERENCE]], outputs: [['Row', REFERENCE]], steps: rowFrom(1) }),
  ...action(12, 'ActTwo', {
    inputs: [
      ['Item', REFERENCE],
      ['Name', TEXT],
    ],
    outputs: [
      ['Row', REFERENCE],
      ['Text', TEXT],
    ],
    steps: rowFrom(1) + textFrom(2, { argument: 'Name' }),
  }),
  ...action(13, 'ActColumn', {
    inputs: [
      ['Item', REFERENCE],
      ['Name', TEXT],
    ],
    outputs: [['Text', TEXT]],
    steps:
      write('Create', 'contact', 'lastname', 'Name') +
      textFrom(2, { row: 'Item', table: 'contact', column: 'lastname' }),
  }),
  ...action(14, 'ActValues', {
    inputs: [
      ['Flag', 'x:Boolean'],
      ['Count', 'x:Int32'],
      ['Day', 's:DateTime'],
      ['Rate', 'x:Decimal'],
      ['TypeName', TEXT],
    ],
    outputs: [
      ['OFlag', 'x:Boolean'],
      ['OCount', 'x:Int32'],
      ['ODay', 's:DateTime'],
      ['ORate', 'x:Decimal'],
    ],
    steps:
      assignOutput(1, 'OFlag', 'boolean', { argument: 'Flag' }) +
      assignOutput(2, 'OCount', 'integer', { argument: 'Count' }) +
      assignOutput(3, 'ODay', 'datetime', { argument: 'Day' }) +
      assignOutput(4, 'ORate', 'decimal', { argument: 'Rate' }) +
      write('Create', 'contact', 'lastname', 'TypeName'),
  }),
};

async function start(t) {
  const dir = await makeTemporaryDirectory(path.join(os.tmpdir(), 'assigned-outputs-'));
  ownedFixture(t).remove(() => fs.rm(dir, { recursive: true, force: true }));
  const app = await packSiteSimulator(dir, files, '', {
    port: 0,
    dataPacks: [],
    dataverse: { enabled: true, port: 0 },
  });
  ownedFixture(t).add(() => app.close());
  const application = await fetch(`${app.url}/_sim/api/dataverse/applications`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-sim-csrf': app.csrf },
    body: JSON.stringify({ appId: id(9), displayName: 'Contoso caller', roles: ['System Administrator'] }),
  });
  const { secret } = await application.json();
  const call = await clientCredentialsCall(app.dataverse, id(9), secret);
  const send = async (method, suffix, body, headers) => {
    const response = await call(method, suffix, body, headers);
    return [response.status, await response.text()];
  };
  const [status, text] = await send('POST', 'contacts', { contactid: ROW, lastname: 'Contoso' });
  assert.equal(status, 204, text);
  const names = async () =>
    JSON.parse((await send('GET', 'contacts?$select=lastname'))[1]).value.map((row) => row.lastname);
  const failure = async (name, body, headers) => {
    const [refused, answer] = await send('POST', name, body, headers);
    const { code, message } = JSON.parse(answer).error;
    return [refused, code, message];
  };
  return { send, names, failure, metadata: `${app.dataverse.origin}/api/data/v9.2/$metadata` };
}
const item = (contactid) => ({ '@odata.type': 'Microsoft.Dynamics.CRM.contact', contactid });

test('a reference the steps assign as the only output answers the row with only its key', async (t) => {
  const { send, metadata } = await start(t);
  assert.deepEqual(await send('POST', 'x_ActOne', { Item: item(ROW) }), [
    200,
    `{"@odata.context":"${metadata}#contacts/$entity","contactid":"${ROW}"}`,
  ]);
  assert.deepEqual(await send('POST', 'x_ActOne', {}), [204, ''], 'nothing to assign');
});

test('a reference the steps assign beside a string is a row under its name', async (t) => {
  const { send, metadata } = await start(t);
  const context = `"@odata.context":"${metadata}#Microsoft.Dynamics.CRM.x_ActTwoResponse"`;
  assert.deepEqual(await send('POST', 'x_ActTwo', { Item: item(ROW), Name: 'Contoso' }), [
    200,
    `{${context},"Text":"Contoso","Row":{"contactid":"${ROW}"}}`,
  ]);
  assert.deepEqual(await send('POST', 'x_ActTwo', { Name: 'Contoso' }), [
    200,
    `{${context},"Text":"Contoso","Row":null}`,
  ]);
});

test('a text output without a text and an input row that does not exist fail the action', async (t) => {
  const { failure } = await start(t);
  const empty = [400, '0x80040265', 'Object reference not set to an instance of an object.'];
  assert.deepEqual(await failure('x_ActTwo', { Item: item(ROW) }), empty);
  const missing = [400, '0x80040265', `Entity 'contact' With Id = ${MISSING} Does Not Exist`];
  assert.deepEqual(await failure('x_ActOne', { Item: item(MISSING) }), missing);
  assert.deepEqual(await failure('x_ActTwo', { Item: item(MISSING), Name: 'Contoso' }), missing);
});

test('full metadata fails for a reference beside another output', async (t) => {
  const { failure } = await start(t);
  const headers = { accept: 'application/json;odata.metadata=full' };
  assert.deepEqual(await failure('x_ActTwo', { Item: item(ROW), Name: 'Contoso' }, headers), [
    500,
    '0x0',
    "Unable to cast object of type 'Microsoft.OData.Edm.EdmUnknownEntitySet' to type 'Microsoft.OData.Edm.IEdmEntitySet'.",
  ]);
});

// @test-kind unproven: a text read from a column of the input row follows the recorded forms; the rollback is that of every failing step
test('a text is read from the row an argument names, and its failure undoes the steps before it', async (t) => {
  const { send, names, failure } = await start(t);
  const [status, text] = await send('POST', 'x_ActColumn', { Item: item(ROW), Name: 'first' });
  assert.deepEqual([status, JSON.parse(text).Text], [200, 'Contoso']);
  assert.equal((await failure('x_ActColumn', { Name: 'second' }))[0], 400);
  assert.deepEqual((await names()).sort(), ['Contoso', 'first']);
});

// @test-kind unproven: the casts of the other argument types are the designer's own markup; no recording shows their answers
test('the steps assign the other argument types with their casts', async (t) => {
  const { send, names } = await start(t);
  const [status, text] = await send('POST', 'x_ActValues', {
    Flag: true,
    Count: 7,
    Day: '2026-12-22T10:00:00Z',
    Rate: 1.5,
    TypeName: 'an argument named as the variable the designer declares',
  });
  assert.equal(status, 200, text);
  const { OFlag, OCount, ODay, ORate } = JSON.parse(text);
  assert.deepEqual([OFlag, OCount, ODay, ORate], [true, 7, '2026-12-22T10:00:00Z', 1.5]);
  assert.ok((await names()).includes('an argument named as the variable the designer declares'));
});
