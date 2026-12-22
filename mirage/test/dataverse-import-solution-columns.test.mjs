// The import job messages (ParseImport, TransformImport, ImportRecordsImport) over a table whose columns come from a
// Solution source, with and without an import map. Every table and value is invented.
// @test-kind contract: a value of a file reaches the column its header or its import map names, or the file reports it.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { soapSession } from './support/soap-session.mjs';

let session;
const FLAG =
  '<optionset><OptionSetType>bit</OptionSetType><options>' +
  '<option value="1"><labels><label description="Yes" languagecode="1033"/></labels></option>' +
  '<option value="0"><labels><label description="No" languagecode="1033"/></labels></option></options></optionset>';
before(async () => (session = await soapSession({ columns: [['x_flag', 'bit', FLAG]] })));
after(() => session.close());

const post = async (route, body) => {
  const answer = await session.call(route, { method: 'POST', body, headers: { prefer: 'return=representation' } });
  assert.ok(answer.status < 300, `${route}: ${JSON.stringify(answer.body)}`);
  return answer.body;
};
async function finished(jobId) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const job = (await session.call(`asyncoperations(${jobId})?$select=statecode,statuscode,message`)).body;
    if (job.statecode === 3) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return assert.fail('The job did not end.');
}

/** Imports one CSV text into x_item, with the columns an import map names ([[source, target]]). Returns what the file reports. */
async function importCsv(content, { map = null, header = true } = {}) {
  const { importid } = await post('imports', { name: 'Items', modecode: 0 });
  let bound = {};
  if (map) {
    const { importmapid } = await post('importmaps', { name: `Map ${importid}`, source: 'file' });
    bound = { 'importmapid@odata.bind': `/importmaps(${importmapid})` };
    for (const [sourceattributename, targetattributename] of map)
      await post('columnmappings', {
        sourceattributename,
        targetattributename,
        sourceentityname: 'items',
        targetentityname: 'x_item',
        processcode: 1,
        ...bound,
      });
  }
  const { importfileid } = await post('importfiles', {
    name: 'items.csv',
    content,
    isfirstrowheader: header,
    filetypecode: 0,
    fielddelimitercode: 2,
    datadelimitercode: 1,
    source: 'items.csv',
    sourceentityname: 'items',
    targetentityname: 'x_item',
    processcode: 1,
    usesystemmap: false,
    enableduplicatedetection: false,
    'importid@odata.bind': `/imports(${importid})`,
    ...bound,
  });
  const run = async (route, body) => finished((await post(route, body)).asyncoperationid);
  const jobs = [
    await run(`imports(${importid})/Microsoft.Dynamics.CRM.ParseImport`, {}),
    await run('TransformImport', { ImportId: importid }),
  ];
  if (jobs.every((job) => job.statuscode === 30))
    jobs.push(await run(`imports(${importid})/Microsoft.Dynamics.CRM.ImportRecordsImport`, {}));
  const file = (await session.call(`importfiles(${importfileid})?$select=successcount,failurecount`)).body;
  const log = (
    await session.call(`importlogs?$select=errordescription&$filter=_importfileid_value eq ${importfileid}`)
  ).body.value.map((row) => row.errordescription);
  return { statuses: jobs.map((job) => job.statuscode), counts: [file.successcount, file.failurecount], log };
}
const item = async (code) =>
  (await session.call(`x_items?$select=x_name,x_int,x_decimal,x_money,x_float,x_day&$filter=x_code eq '${code}'`)).body
    .value;
const values = ([row]) => [row.x_name, row.x_int, row.x_decimal, row.x_money, row.x_float, row.x_day];

test('a file without an import map fills the columns its headers name', async () => {
  const result = await importCsv(
    'X_Name, x_code ,x_int,x_decimal,x_money,x_float,x_day\r\nfirst,IM-1,7,1.5,2,-0.25,2026-02-03\r\n',
  );
  assert.deepEqual(result, { statuses: [30, 30, 30], counts: [1, 0], log: [] });
  assert.deepEqual(values(await item('IM-1')), ['first', 7, 1.5, 2, -0.25, '2026-02-03']);
  const refused = await importCsv('x_name,x_code,x_decimal\r\nbad,IM-0,1.5 kg\r\ngood,IM-0,2\r\n');
  assert.deepEqual(refused.counts, [1, 1]);
  assert.deepEqual(values(await item('IM-0')).slice(0, 3), ['good', null, 2]);
});

test('a file with an import map fills the columns the map names, also without a header line', async () => {
  const map = [
    ['Title', 'x_name'],
    ['Code', 'x_code'],
    ['Count', 'x_int'],
  ];
  const mapped = await importCsv('Title,Code,Count\r\nsecond,IM-2,8\r\n', { map });
  assert.deepEqual(mapped, { statuses: [30, 30, 30], counts: [1, 0], log: [] });
  assert.deepEqual(values(await item('IM-2')).slice(0, 2), ['second', 8]);
  const numbered = await importCsv('third,IM-3\r\n', {
    header: false,
    map: [
      ['Column1', 'x_name'],
      ['Column2', 'x_code'],
    ],
  });
  assert.deepEqual(numbered.counts, [1, 0]);
  assert.equal((await item('IM-3'))[0].x_name, 'third');
  const wrong = await importCsv('Title\r\nnever\r\n', { map: [['Title', 'x_missing']] });
  assert.equal(wrong.statuses[1], 31);
  assert.deepEqual(wrong.log, ['An import map target attribute does not exist.']);
});

test('a lookup and an owner column take the id of a row, or the value an owner mapping names', async () => {
  const { UserId } = (await session.call('WhoAmI')).body;
  const parent = await session.create({ x_name: 'parent' });
  const team = await post('teams', { name: 'Import team', teamtype: 0 });
  const [role] = (await session.call("roles?$select=roleid&$filter=name eq 'System Administrator'")).body.value;
  await session.call(`teams(${team.teamid})/teamroles_association/$ref`, {
    method: 'POST',
    body: { '@odata.id': `${session.base}roles(${role.roleid})` },
  });
  const lines = [
    `${parent.toUpperCase()},child,IM-5,${UserId},5`,
    `,owned by a team,IM-6,${team.teamid},6`,
    'parent,by name,IM-7,,7',
  ];
  const result = await importCsv(['x_parent,x_name,x_code,ownerid,importsequencenumber', ...lines, ''].join('\r\n'));
  assert.deepEqual(result.counts, [2, 1]);
  assert.deepEqual(result.log, [
    "The column 'x_parent' takes the id of a row. 'parent' needs a mapping in the import map.",
  ]);
  const read = async (code) =>
    (
      await session.call(
        `x_items?$select=_x_parent_value,_ownerid_value,importsequencenumber&$filter=x_code eq '${code}'`,
      )
    ).body.value.map((row) => [row._x_parent_value, row._ownerid_value, row.importsequencenumber]);
  assert.deepEqual(await read('IM-5'), [[parent, UserId, 5]]);
  assert.deepEqual(await read('IM-6'), [[null, team.teamid, 6]]);
  const mapped = await importCsv(`Title,Owner\r\nmapped owner,${UserId}\r\n`, {
    map: [
      ['Title', 'x_name'],
      ['Owner', 'ownerid'],
    ],
  });
  assert.deepEqual(mapped, { statuses: [30, 30, 30], counts: [1, 0], log: [] });
});

test('a header without a column is logged, and a file without any column creates no empty rows', async () => {
  const some = await importCsv('x_name,x_code,Colour\r\nfourth,IM-4,red\r\n');
  assert.deepEqual(some.counts, [1, 0]);
  assert.deepEqual(some.log, [
    "The column 'Colour' of the import file matches no column of x_item that an import fills.",
  ]);
  assert.equal((await item('IM-4')).length, 1);
  const all = async () => (await session.call('x_items?$select=x_name')).body.value.length;
  const before = await all();
  const none = await importCsv('Colour,Shape\r\nred,round\r\nblue,square\r\n');
  assert.deepEqual(none.counts, [0, 2]);
  assert.equal(none.log.length, 2);
  assert.equal(await all(), before);
});

test('the other messages that name a column know the ones of a Solution source too', async () => {
  const id = await session.create({ x_name: 'rolled', x_int: 1 });
  const target = encodeURIComponent(JSON.stringify({ '@odata.id': `x_items(${id})` }));
  const rollup = await session.call(`CalculateRollupField(Target=@t,FieldName=@f)?@t=${target}&@f='x_int'`);
  assert.equal(rollup.status, 400);
  assert.match(rollup.body.error.message, /Field x_int of type int does not support Recalculate action/);

  // Restore checks the choices of the row it brings back: a multiselect and a Yes/No value name options of the column.
  await session.call('recyclebinconfigs', {
    method: 'POST',
    body: { name: 'x_item', statecode: 0, isreadyforrecyclebin: true },
  });
  const chosen = await session.create({ x_name: 'chosen', x_code: 'RS-1', x_choices: '1,2', x_flag: true });
  assert.equal((await session.request(`x_items(${chosen})`, { method: 'DELETE' })).status, 204);
  assert.equal((await item('RS-1')).length, 0);
  await post('Restore', { Target: { '@odata.type': 'Microsoft.Dynamics.CRM.x_item', x_itemid: chosen } });
  assert.equal((await item('RS-1'))[0].x_name, 'chosen');
});
