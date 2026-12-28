// @test-kind security: messages that look at the create privilege before the row's owner is known. The recorded create (2026-12-23, two runs: a member whose role gives team privileges only creates a row of the team, and none of its own) holds for the rows they write
// Tables, people and roles are invented; loopback only.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { dataverseHost } from '../lib/power-fx-dataverse.mjs';
import { CRM, startOrderPeople } from './support/order-access.mjs';

const NOUNS = ['Note', 'Activity', 'EmailTemplate', 'msdyn_AIModel', 'msdyn_AIBFeedbackLoop'];
const VERBS = ['Create', 'Read', 'Write', 'Append', 'AppendTo', 'Assign'];
const IMPORT = '55555555-5555-4555-8555-555555555501',
  FILE = '55555555-5555-4555-8555-555555555502',
  TEMPLATE = '55555555-5555-4555-8555-555555555503';
const START = '2027-03-01T09:00:00Z',
  END = '2027-03-01T10:00:00Z';
const refId = (value) => value?.id ?? value;

describe('a member of a team whose role gives team privileges only', () => {
  let org, teamid, ours, mine;
  const rows = (table) => org.store.state.tables[table] ?? [];
  const as = (method, route, value) => org.call('member', method, route, value);
  const owners = (table) => rows(table).map((row) => refId(row.ownerid));
  const refused = (answer) => {
    assert.equal(answer.status, 403, JSON.stringify(answer.body));
    assert.equal(answer.body.error.code, '0x80048306', answer.body.error.message);
    assert.match(answer.body.error.message, /does not have CreateAccess right/);
  };
  const succeeds = (answer) => {
    assert.ok(answer.status < 300, JSON.stringify(answer.body));
    return answer.body;
  };
  before(async () => {
    org = await startOrderPeople(['admin', 'member', 'nobody']);
    const tables = ['User', 'Team', 'Import', 'ImportFile', 'ImportMap', 'AsyncOperation'];
    const reads = tables.flatMap((noun) => ['prvRead', 'prvAppendTo', 'prvWrite'].map((verb) => verb + noun));
    const known = [];
    for (const name of [...reads, 'prvCreateImport']) {
      const found = await org.must('GET', `privileges?$select=privilegeid&$filter=name eq '${name}'`);
      if (found.value.length) known.push(name);
    }
    await org.assign('member', await org.role('People', 'Basic', { rights: [], extra: known }));
    const extra = [];
    for (const noun of NOUNS)
      for (const verb of VERBS) {
        const name = `prv${verb}${noun}`;
        const found = await org.must('GET', `privileges?$select=privilegeid&$filter=name eq '${name}'`);
        if (found.value.length) extra.push(name);
      }
    teamid = await org.team(
      'T',
      ['member'],
      await org.role('Team work', 'Basic', { isinherited: 0, extra, extraDepth: 'Basic' }),
    );
    ours = { 'ownerid@odata.bind': `/teams(${teamid})` };
    mine = { 'ownerid@odata.bind': `/systemusers(${org.uid.member})` };
  });
  after(() => org?.close());

  test('imports the rows of a file that names the team, and no row of its own', async () => {
    const owner = { id: org.uid.member, logical_name: 'systemuser' };
    await org.store.transact(() => {
      const { tables } = org.store.state;
      tables.import = [{ importid: IMPORT, name: 'Orders', ownerid: owner }];
      tables.importfile = [
        {
          importfileid: FILE,
          importid: IMPORT,
          targetentityname: 'x_order',
          processingstatus: 8,
          content: `x_name,ownerid\nof the team,${teamid}\nof nobody,\n`,
          isfirstrowheader: true,
          ownerid: owner,
        },
      ];
    });
    succeeds(await as('POST', `imports(${IMPORT})/${CRM}.ImportRecordsImport`, {}));
    await org.store.scheduler.drain();
    const [file] = rows('importfile');
    assert.deepEqual([file.processingstatus, file.successcount, file.failurecount], [11, 1, 1]);
    assert.deepEqual(
      rows('x_order').map((row) => [row.x_name, refId(row.ownerid)]),
      [['of the team', teamid]],
    );
  });

  test('uploads a note of the team in blocks, new or stored, and no note of its own', async () => {
    const upload = async (columns) => {
      const Target = { '@odata.type': `${CRM}.annotation`, filename: 'a.txt', ...columns };
      const { FileContinuationToken } = succeeds(await as('POST', 'InitializeAnnotationBlocksUpload', { Target }));
      const BlockId = Buffer.from('b1').toString('base64');
      const BlockData = Buffer.from(columns.subject).toString('base64');
      succeeds(await as('POST', 'UploadBlock', { BlockId, BlockData, FileContinuationToken }));
      return as('POST', 'CommitAnnotationBlocksUpload', { Target, FileContinuationToken, BlockList: [BlockId] });
    };
    const { AnnotationId } = succeeds(await upload({ subject: 'new', ...ours }));
    succeeds(await upload({ annotationid: AnnotationId, subject: 'replaced' }));
    refused(await upload({ subject: 'without an owner' }));
    refused(await upload({ subject: 'my own', ...mine }));
    assert.deepEqual(owners('annotation'), [teamid]);
    assert.equal(Buffer.from(rows('annotation')[0].documentbody, 'base64').toString(), 'replaced');
  });

  test('books an appointment or a series of the team, whose instances it may make, and none of its own', async () => {
    const appointment = { '@odata.type': `${CRM}.appointment`, scheduledstart: START, scheduledend: END };
    const book = (Target) => as('POST', 'Book', { Target });
    succeeds(await book({ ...appointment, subject: 'ours', ...ours }));
    refused(await book({ ...appointment, subject: 'mine' }));
    assert.deepEqual(owners('appointment'), [teamid]);
    const series = {
      '@odata.type': `${CRM}.recurringappointmentmaster`,
      subject: 'weekly',
      recurrencepatterntype: 1,
      interval: 1,
      daysofweekmask: 2,
      patternstartdate: START,
      starttime: '2027-03-01T11:00:00Z',
      endtime: '2027-03-01T12:00:00Z',
      patternendtype: 1,
    };
    refused(await book(series));
    succeeds(await book({ ...series, ...ours }));
    const [{ activityid }] = rows('recurringappointmentmaster');
    const Target = { '@odata.type': `${CRM}.recurringappointmentmaster`, activityid };
    succeeds(await as('POST', 'CreateInstance', { Target, Count: 2 }));
    const made = owners('appointment');
    assert.ok(made.length >= 18, 'the appointment, 15 instances with the series and two more');
    assert.deepEqual([...new Set(made)], [teamid]);
  });

  test('sends a new email of the team from a template, and none of its own', async () => {
    const { x_orderid } = succeeds(await as('POST', 'x_orders', { x_name: 'regarding', ...ours }));
    await org.store.transact(() => {
      (org.store.state.tables.template ??= []).push({
        templateid: TEMPLATE,
        title: 'Hello',
        subject: 'Hello',
        body: 'Text',
        ispersonal: false,
        ownerid: { id: teamid, logical_name: 'team' },
      });
    });
    const send = (columns) =>
      as('POST', 'SendEmailFromTemplate', {
        TemplateId: TEMPLATE,
        Regarding: { '@odata.id': `x_orders(${x_orderid})` },
        Target: { '@odata.type': `${CRM}.email`, subject: 'x', ...columns },
      });
    succeeds(await send(ours));
    refused(await send({}));
    assert.deepEqual(owners('email'), [teamid]);
  });

  // @test-kind contract: Learn "Event framework": PreValidation precedes the security checks, so the owner it leaves is the one checked
  test('adds a feedback row of an AI model for the team when a PreValidation step names it', async () => {
    const model = '55555555-5555-4555-8555-555555555504';
    await org.store.transact(() => {
      (org.store.state.tables.msdyn_aimodel ??= []).push({
        msdyn_aimodelid: model,
        msdyn_name: 'Model',
        ownerid: { id: teamid, logical_name: 'team' },
      });
    });
    let owner = null;
    org.store.setPluginPipeline(
      ({ entity, operation, stage, target }) => {
        if (entity === 'msdyn_aibfeedbackloop' && operation === 'create' && stage === 10 && owner)
          target.ownerid = owner;
      },
      () => true,
    );
    const add = () =>
      as('POST', `msdyn_aimodels(${model})/${CRM}.AddToFeedbackLoop`, {
        inputName: 'input',
        predictionInput: {},
        predictionOutput: 'output',
      });
    refused(await add());
    owner = { id: teamid, logical_name: 'team' };
    succeeds(await add());
    assert.deepEqual(owners('msdyn_aibfeedbackloop'), [teamid]);
  });

  test('is told by Power Fx that it may create rows, and a user without the privilege that it may not', () => {
    const { organizationApi } = org.store.recordPipeline;
    const mayCreate = (who) => {
      const c = { user: organizationApi.principals.byId(org.uid[who]), identity: {} };
      return dataverseHost(organizationApi, { c }).dataSource('x_order').adapter.dataSourceInfo('CreatePermission');
    };
    assert.deepEqual([mayCreate('member'), mayCreate('nobody')], [true, false]);
  });

  test('has the privilege that a user without a role is still asked for', async () => {
    const Target = { '@odata.type': `${CRM}.annotation`, subject: 'none', filename: 'a.txt', ...ours };
    const booking = { '@odata.type': `${CRM}.appointment`, scheduledstart: START, scheduledend: END, ...ours };
    for (const [message, value] of [
      ['InitializeAnnotationBlocksUpload', { Target }],
      ['Book', { Target: booking }],
    ]) {
      const answer = await org.call('nobody', 'POST', message, value);
      assert.deepEqual([answer.status, answer.body.error?.code], [403, '0x80040220'], message);
    }
  });
});
