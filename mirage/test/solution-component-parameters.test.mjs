// @test-kind contract: Learn "ImportSolution action" (ComponentParameters, entities to overwrite values from the solution, for environment variable values and connection references) and "Work with solutions by using the Dataverse SDK"
// The environment variable values and connections that an import request gives beside its Solution file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { solutionImportJob } from '../lib/dataverse-solutions.mjs';
import { IN_CONTOSO, TABLE, id, organization, text, withSolution } from './support/solution-organization.mjs';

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

const REFUSED = [
  {
    entity: value('1', { schemaname: 'xx_Nobody' }),
    ...{ status: 400, code: '0x80072032' },
    message:
      "The solution import failed because some references included in the solution are not present in the organization. List of unresolved references: 'environmentvariabledefinitionid - <schemaname>xx_Nobody</schemaname>'",
  },
  {
    entity: crm('environmentvariablevalue', { value: '1' }),
    ...{ status: 405, code: '0x8004023b' },
    message:
      'Entity EnvironmentVariableValue does not contain key value for attribute environmentvariabledefinitionid.',
  },
];
/** What an organization has, without its import jobs, which keep a failed import, and the counters of the store. */
const storedOf = ({ sim }) => {
  const { tables, mappings, dataverse } = sim.store.state;
  const { importjob, ...others } = tables;
  return structuredClone({ tables: others, mappings, dataverse });
};

/** A Solution file with a table, a choice column, a role, a form and a web resource beside its variable. */
async function fullFile(t) {
  const source = await withSolution(t);
  await source.call('POST', 'EntityDefinitions', TABLE, 204, IN_CONTOSO);
  await source.call('POST', "EntityDefinitions(LogicalName='xx_box')/Attributes", text('xx_colour'), 204, IN_CONTOSO);
  await source.call(
    ...['POST', 'environmentvariabledefinitions', { schemaname: VARIABLE, displayname: 'Limit', type: 100000000 }],
    ...[204, IN_CONTOSO],
  );
  const form = { formid: id('40'), name: 'Box', objecttypecode: 'xx_box', type: 2, formxml: '<form><tabs /></form>' };
  await source.call('POST', 'systemforms', form, 204, IN_CONTOSO);
  const [unit] = (await source.call('GET', 'businessunits?$select=businessunitid', undefined, 200)).value;
  const role = {
    roleid: id('41'),
    name: 'Packer',
    'businessunitid@odata.bind': `/businessunits(${unit.businessunitid})`,
  };
  await source.call('POST', 'roles', role, 204, IN_CONTOSO);
  const script = {
    webresourceid: id('42'),
    name: 'xx_/box.js',
    displayname: 'Box',
    webresourcetype: 3,
    content: 'YQ==',
  };
  await source.call('POST', 'webresourceset', script, 204, IN_CONTOSO);
  return (await source.call('POST', 'ExportSolution', { SolutionName: 'Contoso', Managed: false }, 200))
    .ExportSolutionFile;
}

// @test-kind observation: recorded 2026-12-24, two runs: a value for a schema name that nobody has answers 400 0x80072032, a value without schemaname 405 0x8004023b, and neither the solution nor its parts are imported
test('a value for an unknown variable or without a schema name is refused, and nothing of the file is imported', async (t) => {
  const file = await fullFile(t);
  const org = await organization(t);
  const before = storedOf(org);
  for (const [index, { entity, status, code, message }] of REFUSED.entries()) {
    const body = { ...request(file, [entity]), ImportJobId: id(`a${index}`) };
    const { error } = await org.call('POST', 'ImportSolution', body, status);
    assert.deepEqual([error.code, error.message], [code, message]);
    assert.deepEqual(storedOf(org), before);
  }
  await org.call('POST', 'ImportSolution', request(file, [value('12')]));
  await org.call('GET', "EntityDefinitions(LogicalName='xx_box')", undefined, 200);
  await org.call('GET', `roles(${id('41')})`, undefined, 200);
});

// @test-kind observation: recorded 2026-12-24, two runs: a connection reference that nobody has and a row of an own table answer 204 and are ignored; the value beside them is set and is no component of the solution, which has the definition (380) only
test('a connection reference that nobody has and a row of another table are ignored', async (t) => {
  const file = await fullFile(t);
  const org = await organization(t);
  const entities = [
    connection('', { connectionreferencelogicalname: 'xx_nobody' }),
    crm('xx_box', { xx_name: 'First' }),
    value('12'),
  ];
  await org.call('POST', 'ImportSolution', request(file, entities));
  assert.deepEqual(await present(org), { values: ['12'], references: [] });
  assert.deepEqual((await org.call('GET', 'xx_boxes', undefined, 200)).value, []);
  const [solution] = (await org.call('GET', "solutions?$filter=uniquename eq 'Contoso'", undefined, 200)).value;
  const types = (await org.members(solution.solutionid)).map((member) => member.split(' ')[0]);
  assert.ok(types.includes('380') && !types.includes('381'));
});

// @test-kind unproven: the recording has ImportSolution only; the same answer from the upgrade and from the job of an asynchronous import is assumed
test('an upgrade and an asynchronous import refuse the same value and import nothing', async (t) => {
  const fileOf = await solutionFile(t);
  const org = await organization(t);
  await org.call('POST', 'ImportSolution', request(await fileOf(true)));
  const file = await fileOf(true, '1.3.0.0');
  const before = storedOf(org).tables.solution;
  const [{ entity, code, message }] = REFUSED;
  const body = (number) => ({ ...request(file, [entity]), ImportJobId: id(number) });
  const { error } = await org.call('POST', 'StageAndUpgrade', body('91'), 400);
  assert.deepEqual([error.code, error.message], [code, message]);
  const { AsyncOperationId } = await org.call('POST', 'ImportSolutionAsync', body('92'), 200);
  const job = await solutionImportJob({ store: org.sim.store }, AsyncOperationId);
  assert.deepEqual([job.statuscode, job.message], [31, message]);
  assert.deepEqual(storedOf(org).tables.solution, before);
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
