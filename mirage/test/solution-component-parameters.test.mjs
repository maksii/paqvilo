// @test-kind contract: Learn "ImportSolution action" (ComponentParameters, entities to overwrite values from the solution, for environment variable values and connection references) and "Work with solutions by using the Dataverse SDK"; what Dataverse answers to an entity it cannot use is not recorded
// The environment variable values and connections that an import request gives beside its Solution file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { solutionImportJob } from '../lib/dataverse-solutions.mjs';
import { IN_CONTOSO, id, organization, withSolution } from './support/solution-organization.mjs';

const VARIABLE = 'xx_Limit';
const REFERENCE = 'xx_mail';
const CONNECTOR = '/providers/Microsoft.PowerApps/apis/shared_office365';
const crm = (table, row) => ({ '@odata.type': `Microsoft.Dynamics.CRM.${table}`, ...row });
const value = (text, extra = {}) => crm('environmentvariablevalue', { schemaname: VARIABLE, value: text, ...extra });
const connection = (connectionid, extra = {}) =>
  crm('connectionreference', { connectionreferencelogicalname: REFERENCE, connectionid, ...extra });

/** A Solution file with a variable, with a value when `held` is one, and a connection reference. */
async function solutionFile(t, held) {
  const source = await withSolution(t);
  const definition = { schemaname: VARIABLE, displayname: 'Limit', type: 100000000, defaultvalue: '5' };
  await source.call(
    ...['POST', 'environmentvariabledefinitions', { environmentvariabledefinitionid: id('20'), ...definition }],
    ...[204, IN_CONTOSO],
  );
  if (held !== undefined) {
    const bind = { 'EnvironmentVariableDefinitionId@odata.bind': `/environmentvariabledefinitions(${id('20')})` };
    await source.call('POST', 'environmentvariablevalues', { value: held, ...bind }, 204, IN_CONTOSO);
  }
  const reference = { connectionreferencelogicalname: REFERENCE, connectionreferencedisplayname: 'Mail' };
  await source.call('POST', 'connectionreferences', { ...reference, connectorid: CONNECTOR }, 204, IN_CONTOSO);
  return async (managed = false, version = '1.2.0.0') => {
    await source.call('PATCH', `solutions(${id('2')})`, { version });
    const { ExportSolutionFile } = await source.call(
      ...['POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: managed }, 200],
    );
    return ExportSolutionFile;
  };
}
const request = (CustomizationFile, ComponentParameters) => ({
  ...{ CustomizationFile, OverwriteUnmanagedCustomizations: false, PublishWorkflows: false },
  ...{ ImportJobId: id('90'), ...(ComponentParameters ? { ComponentParameters } : {}) },
});
async function present(org) {
  const list = async (route) => (await org.call('GET', route, undefined, 200)).value;
  const references = await list('connectionreferences');
  return {
    values: (await list('environmentvariablevalues')).map((row) => row.value),
    references: references.map((row) => [
      ...[row.connectionreferencelogicalname, row.connectionreferencedisplayname],
      ...[row.connectorid, row.connectionid],
    ]),
  };
}
const MAIL = [REFERENCE, 'Mail', CONNECTOR];

test('an import gives the variables and connection references of the file the values of the request', async (t) => {
  const file = await (await solutionFile(t, '9'))();
  const plain = await organization(t);
  await plain.call('POST', 'ImportSolution', request(file));
  assert.deepEqual(await present(plain), { values: ['9'], references: [[...MAIL, null]] }, 'without parameters');

  const org = await organization(t);
  await org.call('POST', 'ImportSolution', request(file, [value('12'), connection('office-1')]));
  const given = { values: ['12'], references: [[...MAIL, 'office-1']] };
  assert.deepEqual(await present(org), given);
  await org.call('POST', 'ImportSolution', { ...request(file, [value('12')]), ImportJobId: id('91') });
  assert.deepEqual(await present(org), given, 'a next import without the connection keeps it');

  const renamed = { connectionreferencedisplayname: 'Post', connectorid: `${CONNECTOR}-2` };
  await org.call('POST', 'ImportSolution', {
    ...request(file, [connection('office-2', renamed)]),
    ImportJobId: id('92'),
  });
  assert.deepEqual((await present(org)).references, [[REFERENCE, 'Post', `${CONNECTOR}-2`, 'office-2']]);
});

test('ImportSolutionAsync and an upgrade take the parameters, and a given value that the file lacks is no member', async (t) => {
  const file = await solutionFile(t);
  const org = await organization(t);
  const parameters = [value('12', { environmentvariablevalueid: id('33') }), connection('office-1')];
  const { AsyncOperationId } = await org.call(
    ...['POST', 'ImportSolutionAsync', request(await file(true), parameters), 200],
  );
  await solutionImportJob({ store: org.sim.store }, AsyncOperationId);
  const given = { values: ['12'], references: [[...MAIL, 'office-1']] };
  assert.deepEqual(await present(org), given);
  const [solution] = (await org.call('GET', "solutions?$filter=uniquename eq 'Contoso'", undefined, 200)).value;
  const members = await org.members(solution.solutionid);
  assert.equal(members.filter((member) => member.startsWith('380 ')).length, 1);
  assert.equal(members.filter((member) => member.startsWith('381 ')).length, 0);
  assert.equal((await org.call('GET', `environmentvariablevalues(${id('33')})`, undefined, 200)).value, '12');

  const upgrade = async (version, number, entities) =>
    org.call(
      ...['POST', 'StageAndUpgrade', { ...request(await file(true, version), entities), ImportJobId: id(number) }, 200],
    );
  await upgrade('1.3.0.0', '91');
  assert.deepEqual(await present(org), given, 'an upgrade without parameters keeps them');
  const { SolutionId } = await upgrade('1.4.0.0', '92', [value('13'), connection('office-2')]);
  assert.deepEqual(await present(org), { values: ['13'], references: [[...MAIL, 'office-2']] }, 'an upgrade with them');

  await org.call('DELETE', `solutions(${SolutionId})`);
  assert.deepEqual(await present(org), { values: [], references: [] }, 'after the uninstall');
});

test('an entity that names no variable, no reference or another table is refused, and nothing is imported', async (t) => {
  const file = await (await solutionFile(t))();
  const org = await organization(t);
  const refused = [
    [value('1', { schemaname: 'xx_Missing' }), /neither the solution file nor the organization has .* xx_missing/],
    [connection('c', { connectionreferencelogicalname: 'xx_none' }), /has the connectionreference xx_none/],
    [crm('account', { name: 'Contoso' }), /account is neither a/],
    [crm('environmentvariablevalue', { value: '1' }), /needs its schemaname/],
  ];
  for (const [index, [entity, message]] of refused.entries()) {
    const body = { ...request(file, [entity]), ImportJobId: id(`a${index}`) };
    const { error } = await org.call('POST', 'ImportSolution', body, 400);
    assert.match(error.message, message);
  }
  assert.deepEqual(await present(org), { values: [], references: [] });
});

test('the EntityCollection of an Organization Service request gives the same', async (t) => {
  const file = await (await solutionFile(t))();
  const org = await organization(t);
  const typed = (type, text) => `<b:value i:type="c:${type}">${text}</b:value>`;
  const entity = (table, columns) => {
    const attributes = Object.entries(columns).map(
      ([key, text]) =>
        `<a:KeyValuePairOfstringanyType><b:key>${key}</b:key>${typed('string', text)}</a:KeyValuePairOfstringanyType>`,
    );
    return (
      `<a:Entity><a:Attributes>${attributes.join('')}</a:Attributes><a:EntityState i:nil="true"/><a:FormattedValues/>` +
      `<a:Id>00000000-0000-0000-0000-000000000000</a:Id><a:KeyAttributes/><a:LogicalName>${table}</a:LogicalName>` +
      '<a:RelatedEntities/><a:RowVersion i:nil="true"/></a:Entity>'
    );
  };
  const entities =
    entity('environmentvariablevalue', { schemaname: VARIABLE, value: '7' }) +
    entity('connectionreference', { connectionreferencelogicalname: REFERENCE, connectionid: 'office-1' });
  await org.soap('ImportSolution', {
    CustomizationFile: typed('base64Binary', file),
    OverwriteUnmanagedCustomizations: typed('boolean', false),
    PublishWorkflows: typed('boolean', false),
    ImportJobId: `<b:value i:type="e:guid" xmlns:e="http://schemas.microsoft.com/2003/10/Serialization/">${id('90')}</b:value>`,
    ComponentParameters:
      `<b:value i:type="a:EntityCollection"><a:Entities>${entities}</a:Entities><a:EntityName i:nil="true"/>` +
      '<a:MinActiveRowVersion i:nil="true"/><a:MoreRecords>false</a:MoreRecords><a:PagingCookie i:nil="true"/>' +
      '<a:TotalRecordCount>-1</a:TotalRecordCount><a:TotalRecordCountLimitExceeded>false</a:TotalRecordCountLimitExceeded></b:value>',
  });
  assert.deepEqual(await present(org), { values: ['7'], references: [[...MAIL, 'office-1']] });
});
