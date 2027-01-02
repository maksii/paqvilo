// @test-kind contract: every registered message that changes a stored row waits for the request that holds the row, which then keeps its write; the messages that change none are named with the reason.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { emptyState } from '../lib/data.mjs';
import { objectTypeCode } from '../lib/dataverse-metadata.mjs';
import { EXTENSIONS } from '../lib/dataverse-extensions.mjs';
import { makeTemporaryDirectorySync } from '../testing/owned-fixture.mjs';
import { workflowExtension, workflowHandlers } from '../lib/dataverse-workflows.mjs';
import { batchParts, partStatuses } from './support/batch-parts.mjs';
import { heldRow, waiters } from './support/held-row.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const id = (n) => '00500000-0000-4000-8000-' + String(n).padStart(12, '0');
const CRM = 'Microsoft.Dynamics.CRM.';
const typed = (logical, n, column = `${logical}id`) => ({ '@odata.type': CRM + logical, [column]: id(n) });
const ref = (logical, n) => ({ id: id(n), logical_name: logical });
const text = { dataverseType: 'nvarchar' };
const lookup = (...targets) => ({ dataverseType: 'lookup', targets });
const states = (...pairs) => ({
  statecode: { dataverseType: 'state', states: pairs.map(([value, defaultStatus]) => ({ value, defaultStatus })) },
  statuscode: { dataverseType: 'status', statuses: pairs.map(([state, value]) => ({ value, state })) },
});
const table = (logicalName, entitySet, idColumn, fields, more = {}) => ({
  logicalName,
  entitySet,
  idColumn,
  nameColumn: 'name',
  userConfigured: true,
  fields: { name: text, ...fields },
  relationships: {},
  ...more,
});
const open = { statecode: 0, statuscode: 1 };

function invented() {
  const state = emptyState();
  const { mappings, tables } = state;
  const active = states([0, 1], [1, 2]);
  mappings.account = table('account', 'accounts', 'accountid', { ownerid: lookup('systemuser', 'team'), ...active });
  mappings.x_thing = table(
    'x_thing',
    'x_things',
    'x_thingid',
    { ownerid: lookup('systemuser', 'team'), x_file: { dataverseType: 'file' }, ...active },
    {
      ownership: 'UserOwned',
      relationships: {
        owner: { schemaName: 'x_thing_owner', entity: 'systemuser', from: 'systemuserid', to: 'ownerid' },
      },
    },
  );
  mappings.lead = table('lead', 'leads', 'leadid', { companyname: text, ...states([0, 1], [1, 3], [2, 4]) });
  mappings.quote = table('quote', 'quotes', 'quoteid', states([0, 1], [1, 2], [2, 4], [3, 5]));
  mappings.quoteclose = table('quoteclose', 'quotecloses', 'activityid', { quoteid: lookup('quote') });
  mappings.opportunity = table('opportunity', 'opportunities', 'opportunityid', {
    estimatedvalue: { dataverseType: 'decimal' },
    actualvalue: { dataverseType: 'decimal' },
    ...states([0, 1], [1, 3]),
  });
  const goal = { metricid: lookup('metric'), parentgoalid: lookup('goal') };
  for (const column of ['targetdecimal', 'actualdecimal', 'percentage']) goal[column] = { dataverseType: 'decimal' };
  mappings.goal = table('goal', 'goals', 'goalid', goal);
  const rows = {
    account: [1, 2, 3].map((n) => ({ accountid: id(n), name: `account ${n}`, ...open })),
    x_thing: [1, 2, 3, 4, 5].map((n) => ({ x_thingid: id(n), name: `thing ${n}`, ...open })),
    lead: [{ leadid: id(1), name: 'lead', companyname: 'Contoso', ...open }],
    quote: [{ quoteid: id(1), name: 'quote', statecode: 1, statuscode: 2 }],
    opportunity: [{ opportunityid: id(1), name: 'deal', estimatedvalue: 70, statecode: 1, statuscode: 3 }],
    metric: [{ metricid: id(1), name: 'metric', amountdatatype: 1, isamount: false, statecode: 0 }],
    rollupfield: [
      {
        rollupfieldid: id(1),
        metricid: id(1),
        sourceentity: 'lead',
        sourceattribute: 'x_none',
        goalattribute: 'actual',
      },
    ],
    goal: [{ goalid: id(1), name: 'goal', metricid: id(1), targetdecimal: 100 }],
    workqueue: [1, 2, 3].map((n) => ({
      workqueueid: id(n),
      name: `queue ${n}`,
      defaultitemtimetoliveinminutes: 60,
      ...open,
    })),
    workqueueitem: [1, 2, 3, 4].map((n) => ({
      workqueueitemid: id(n),
      name: `item ${n}`,
      workqueueid: id(Math.min(n, 3)),
      statecode: 0,
      statuscode: 0,
      priority: 1,
      createdon: '2026-10-20T10:00:00.000Z',
    })),
    email: [1, 2, 3, 4].map((n) => ({
      activityid: id(n),
      subject: `mail ${n}`,
      torecipients: 'a@example.test',
      ...open,
    })),
    fax: [{ activityid: id(11), subject: 'fax', ...open }],
    template: [{ templateid: id(1), title: 'mail', templatetypecode: 'account', subject: 'Hello', body: 'Body' }],
    appointment: [1, 2].map((n) => ({
      activityid: id(20 + n),
      subject: `appointment ${n}`,
      scheduledstart: '2027-02-01T10:00:00Z',
      scheduledend: '2027-02-01T11:00:00Z',
      ...open,
    })),
    queue: [1, 2].map((n) => ({ queueid: id(n), name: `queue ${n}`, ...open })),
    queueitem: [1, 2, 3, 4].map((n) => ({
      queueitemid: id(n),
      objectid: n < 4 ? ref('account', n) : ref('lead', 1),
      queueid: ref('queue', 1),
      ...open,
    })),
    theme: [1, 2].map((n) => ({ themeid: id(n), name: `theme ${n}`, isdefaulttheme: n === 1 })),
    report: [{ reportid: id(1), name: 'report' }],
    reportcategory: [{ reportcategoryid: id(1), reportid: id(1), categorycode: 1 }],
    appmodule: [{ appmoduleid: id(1), appmoduleidunique: id(1), name: 'app', uniquename: 'x_app' }],
    appmodulecomponent: [{ appmodulecomponentid: id(1), appmoduleidunique: id(1), objectid: id(77), componenttype: 1 }],
    entitymap: [{ entitymapid: id(1), sourceentityname: 'account', targetentityname: 'lead' }],
    attributemap: [{ attributemapid: id(1), entitymapid: id(1), sourceattributename: 'stale' }],
    duplicaterule: [
      [1, 0, 0],
      [2, 1, 2],
      [3, 1, 2],
    ].map(([n, statecode, statuscode]) => ({
      duplicateruleid: id(n),
      name: `rule ${n}`,
      baseentityname: 'account',
      matchingentityname: 'account',
      statecode,
      statuscode,
    })),
    duplicaterulecondition: [1, 2, 3].map((n) => ({
      duplicateruleconditionid: id(n),
      regardingobjectid: id(n),
      baseattributename: 'name',
      matchingattributename: 'name',
      operatorcode: 0,
    })),
    knowledgearticle: [1, 2].map((n) => ({
      knowledgearticleid: id(n),
      title: `article ${n}`,
      rootarticleid: id(n),
      majorversionnumber: 1,
      minorversionnumber: 0,
      islatestversion: true,
      statecode: 1,
      statuscode: 2,
    })),
    asyncoperation: [
      { asyncoperationid: id(1), name: 'job', operationtype: 1, statecode: 1, statuscode: 10, recurrencepattern: null },
    ],
    workflow: [{ workflowid: id(1), name: 'flow', category: 5, statecode: 1, statuscode: 2 }],
    flowsession: [{ flowsessionid: id(1), regardingobjectid: id(1), statuscode: 2, statecode: 0, triggertype: 3 }],
    flowmachinegroup: [1, 2].map((n) => ({ flowmachinegroupid: id(n), name: `group ${n}`, ...open })),
    flowmachine: [{ flowmachineid: id(1), name: 'machine', flowmachinegroupid: id(2), ...open }],
    bot: [1, 2].map((n) => ({ botid: id(n), name: `bot ${n}`, ...open })),
    botcomponent: [
      { botcomponentid: id(1), name: 'topic', parentbotid: id(1), componenttype: 9, ...open },
      { botcomponentid: id(2), name: 'member', parentbotcomponentcollectionid: id(1), componenttype: 9, ...open },
    ],
    botcomponentcollection: [{ botcomponentcollectionid: id(1), name: 'collection', ...open }],
    connectioninstance: [{ connectioninstanceid: id(1), name: 'connection' }],
    managedidentity: [{ managedidentityid: id(1), name: 'identity' }],
    audit: [1, 2].map((n) => ({
      auditid: id(n),
      operation: 1,
      action: 1,
      objectid: ref('account', n),
      objecttypecode: 'account',
      createdon: '2026-10-19T09:00:00.000Z',
    })),
    recyclebinconfig: [{ recyclebinconfigid: id(1), name: 'x_thing', statecode: 0, isreadyforrecyclebin: true }],
    teamtemplate: [
      {
        teamtemplateid: id(1),
        teamtemplatename: 'template',
        objecttypecode: objectTypeCode('x_thing'),
        defaultaccessrightsmask: 1,
      },
    ],
  };
  Object.assign(tables, rows);
  return state;
}

const REMOTE = { Organization: 'contoso', Project: 'widgets', Repository: 'sample', Branch: 'main' };
function gitRemote() {
  const root = makeTemporaryDirectorySync(path.join(tmpdir(), 'paqvilo-row-wait-'));
  const refs = path.join(root, REMOTE.Organization, REMOTE.Project, REMOTE.Repository, 'refs');
  mkdirSync(refs, { recursive: true });
  mkdirSync(path.join(refs, '..', 'objects'));
  writeFileSync(path.join(refs, REMOTE.Branch), '');
  return root;
}

// A real-time workflow with a handler: its write is a part of the request.
const WORKFLOW = workflowExtension({
  facts: [
    {
      id: id(70),
      name: 'Rename',
      uniquename: 'x_Rename',
      primaryentity: 'x_thing',
      category: 0,
      mode: 1,
      type: 1,
      scope: 4,
      ondemand: true,
      state: 1,
      statuscode: 2,
      xaml: '<Activity/>',
    },
  ],
  handlers: workflowHandlers([
    {
      id: 'x_pack',
      workflows: {
        x_Rename: ({ target, api }) =>
          api.store.updateRecordAsync('x_thing', target.id, { name: 'renamed' }, { admin: true }),
      },
    },
  ]),
});

// A message of the test that answers once `goOn` is called.
const PAUSE = 'x_Pause';

async function organization(t) {
  const remote = gitRemote();
  const paused = Promise.withResolvers();
  const goesOn = Promise.withResolvers();
  const operations = [];
  const watch = {
    name: 'x_watch',
    install({ registry }) {
      const { register } = registry;
      registry.register = (operation) => {
        if (operation.name !== PAUSE) operations.push(operation);
        return register.call(registry, operation);
      };
    },
  };
  let service;
  const { api, store, token } = await signedInDataverse(t, {
    extensions: [
      watch,
      ...EXTENSIONS,
      WORKFLOW,
      {
        name: 'x_service',
        install(installed) {
          service = installed;
          const handle = async () => {
            paused.resolve();
            await goesOn.promise;
            return { status: 204 };
          };
          service.registry.register({ name: PAUSE, kind: 'action', binding: 'unbound', handle });
        },
      },
    ],
    app: id(90),
    secret: 'PAQ_ROW_WAIT_OPERATIONS_SECRET',
    state: invented(),
    settings: { tds: { enabled: false }, gitRemoteDirectory: remote },
  });
  const json = jsonRequests({ api, token });
  /** A request that prepares a case; it must succeed. */
  const prepare = async (...request) => {
    const answer = await json(...request);
    assert.ok(answer.status < 300, `${request.join(' ')}: ${answer.text}`);
    return answer.json;
  };
  const commits = () => {
    const [organizationName, project, repository] = Object.values(REMOTE);
    return readdirSync(path.join(remote, organizationName, project, repository, 'objects')).length;
  };
  const user = () => store.tableRows('systemuser').find((row) => row.applicationid).systemuserid;
  const insert = (logical, row) => store.transact(() => void (store.state.tables[logical] ??= []).push(row));
  // A person, a business unit, teams and a role beside those that the organization starts with.
  const root = store.tableRows('businessunit')[0];
  const unit = { id: root.businessunitid, logical_name: 'businessunit' };
  const person = id(30);
  await insert('systemuser', { systemuserid: person, fullname: 'Person', businessunitid: unit, isdisabled: false });
  await insert('businessunit', { businessunitid: id(50), name: 'unit', parentbusinessunitid: unit, isdisabled: false });
  for (const n of [40, 41, 42])
    await insert('team', {
      teamid: id(n),
      name: `team ${n}`,
      teamtype: n === 42 ? 2 : 0,
      ...(n === 42 ? { azureactivedirectoryobjectid: id(43), membershiptype: 0 } : {}),
      isdefault: false,
      businessunitid: unit,
    });
  const [administrator] = store.tableRows('role').filter(({ name }) => name === 'System Administrator');
  await prepare('POST', `systemusers(${person})/systemuserroles_association/$ref`, {
    '@odata.id': `${api.origin}/api/data/v9.2/roles(${administrator.roleid})`,
  });
  await insert('role', { roleid: id(60), name: 'role', businessunitid: unit, ismanaged: false });
  const privilege = (n, Depth) => ({
    PrivilegeId: store.tableRows('privilege').filter((row) => /^prvRead(account|contact|team)$/i.test(row.name))[n]
      .privilegeid,
    ...(Depth && { Depth }),
  });
  const blocks = async (name, FileContinuationToken) => {
    const BlockId = Buffer.from('block-00').toString('base64');
    const BlockData = Buffer.from(name).toString('base64');
    await prepare('POST', 'UploadBlock', { BlockId, BlockData, FileContinuationToken });
    return { MimeType: 'text/plain', BlockList: [BlockId], FileContinuationToken };
  };
  const upload = async (name) => {
    const FileName = `${name}.txt`;
    const file = { Target: typed('x_thing', 1), FileAttributeName: 'x_file', FileName };
    const { FileContinuationToken } = await prepare('POST', 'InitializeFileBlocksUpload', file);
    return { FileName, ...(await blocks(name, FileContinuationToken)) };
  };
  const solution = async (uniquename) => {
    const publisher = { uniquename: 'x_publisher', friendlyname: 'Publisher', customizationprefix: 'x' };
    await prepare('POST', 'publishers', { publisherid: id(1), ...publisher, customizationoptionvalueprefix: 10000 });
    await prepare('POST', 'solutions', {
      uniquename,
      friendlyname: 'Solution',
      version: '1.0.0.0',
      'publisherid@odata.bind': `/publishers(${id(1)})`,
    });
  };
  return {
    json,
    commits,
    paused: paused.promise,
    goOn: goesOn.resolve,
    registered: () =>
      [...new Set([...service.registry.names(), ...operations.map(({ name }) => name)])].filter(
        (name) => name !== PAUSE,
      ),
    operations,
    prepare,
    store,
    user,
    person,
    insert,
    privilege,
    upload,
    blocks,
    solution,
  };
}

const post = (target, body = {}) => ['POST', target, body];
const bound = (set, n, name, body) => post(`${set}(${typeof n === 'number' ? id(n) : n})/${CRM}${name}`, body);
const article = { '@odata.id': `knowledgearticles(${id(1)})` };
const mail = {
  MessageId: 'message',
  From: 'a@example.test',
  To: 'b@example.test',
  Cc: '',
  Bcc: '',
  SubmittedBy: 'a@example.test',
  Importance: '1',
  Subject: 'Promoted',
  Body: 'Promoted',
  ReceivedOn: '2026-10-19T09:00:00Z',
};
const owned = (org, n) =>
  org.insert('x_thing', {
    x_thingid: id(n),
    name: `owned ${n}`,
    ownerid: { id: org.person, logical_name: 'systemuser' },
    ...open,
  });
const shareOf = (org, n, values) => ({
  principalobjectaccessid: id(n),
  objectid: id(1),
  objecttypecode: 'x_thing',
  principalid: { id: org.person, logical_name: 'systemuser' },
  accessrightsmask: 1,
  inheritedaccessrightsmask: 4,
  ...values,
});
const series = async (org, n, pattern) => {
  await org.insert('appointment', {
    activityid: id(n),
    subject: `series ${n}`,
    scheduledstart: '2027-03-01T10:00:00Z',
    scheduledend: '2027-03-01T10:30:00Z',
    ...open,
  });
  const answer = await org.prepare(...recurrence(n, pattern));
  return answer.activityid ?? answer.id;
};
const recurrence = (n, pattern = {}) =>
  bound('appointments', n, 'AddRecurrence', {
    Target: {
      '@odata.type': `${CRM}recurringappointmentmaster`,
      recurrencepatterntype: 0,
      interval: 1,
      patternendtype: 2,
      occurrences: 4,
      patternstartdate: '2027-03-01T00:00:00Z',
      starttime: '2027-03-01T10:00:00Z',
      endtime: '2027-03-01T10:30:00Z',
      duration: 30,
      utcconversiontimezonecode: 92,
      ...pattern,
    },
  });
const SOLUTION = 'x_solution';
const importOf = (org, name, n, more = {}) =>
  post(name, {
    OverwriteUnmanagedCustomizations: false,
    PublishWorkflows: false,
    ImportJobId: id(80 + n),
    CustomizationFile: org.archives[n - 1],
    ...more,
  });
const given = (body) => () => body;

/**
 * [message, (org) => its request], in this order on one organization: a request prepares what its message needs. The name can
 * carry a note behind a comma.
 */
const WRITES = [
  [
    'Merge',
    given(
      post('Merge', { Target: typed('account', 1), Subordinate: typed('account', 3), PerformParentingChecks: false }),
    ),
  ],
  [
    'QualifyLead',
    given(
      bound('leads', 1, 'QualifyLead', {
        CreateAccount: false,
        CreateContact: false,
        CreateOpportunity: false,
        Status: -1,
      }),
    ),
  ],
  [
    'WinQuote',
    given(
      post('WinQuote', {
        Status: -1,
        QuoteClose: { ...typed('quoteclose', 70, 'activityid'), 'quoteid@odata.bind': `/quotes(${id(1)})` },
      }),
    ),
  ],
  ['CalculateActualValueOpportunity', given(['GET', `CalculateActualValueOpportunity(OpportunityId=${id(1)})`])],
  ['Recalculate', given(bound('goals', 1, 'Recalculate'))],
  [
    'SyncBulkOperation',
    given(
      post('SyncBulkOperation', {
        QuerySet: [{ '@odata.type': `${CRM}QueryExpression`, EntityName: 'asyncoperation' }],
        OperationType: 0,
      }),
    ),
  ],
  ['Dequeue', given(bound('workqueues', 1, 'Dequeue'))],
  ['ComputeSlaWorkQueueItem', given(bound('workqueues', 2, 'ComputeSlaWorkQueueItem'))],
  [
    'AddWorkQueueItemProcessingHistoryEntry',
    given(bound('workqueueitems', 3, 'AddWorkQueueItemProcessingHistoryEntry', { item: typed('workqueueitem', 3) })),
  ],
  ['ClearWorkQueue', given(bound('workqueues', 3, 'ClearWorkQueue'))],
  ['SendEmail', given(bound('emails', 1, 'SendEmail', { IssueSend: false }))],
  [
    'SendEmailFromTemplate',
    given(
      post('SendEmailFromTemplate', {
        TemplateId: id(1),
        Regarding: typed('account', 1),
        Target: typed('email', 2, 'activityid'),
      }),
    ),
  ],
  ['DeliverPromoteEmail', given(bound('emails', 3, 'DeliverPromoteEmail', { ...mail, Attachments: [] }))],
  ['DeliverImmediatePromoteEmail', given(bound('emails', 4, 'DeliverImmediatePromoteEmail', mail))],
  ['SendFax', given(post('SendFax', { FaxId: id(11), IssueSend: true }))],
  ['AddToQueue', given(bound('queues', 2, 'AddToQueue', { Target: typed('account', 1) }))],
  [
    'PickFromQueue',
    (org) =>
      bound('queueitems', 2, 'PickFromQueue', {
        RemoveQueueItem: false,
        SystemUser: { '@odata.type': `${CRM}systemuser`, systemuserid: org.user() },
      }),
  ],
  ['ReleaseToQueue', given(bound('queueitems', 2, 'ReleaseToQueue'))],
  ['RouteTo', given(post('RouteTo', { Target: typed('queue', 2), QueueItem: typed('queueitem', 2) }))],
  ['RemoveFromQueue', given(bound('queueitems', 4, 'RemoveFromQueue'))],
  [
    'Reschedule',
    given(
      post('Reschedule', {
        Target: {
          ...typed('appointment', 21, 'activityid'),
          scheduledstart: '2027-02-01T12:00:00Z',
          scheduledend: '2027-02-01T13:00:00Z',
        },
      }),
    ),
  ],
  ['AddRecurrence', given(recurrence(22))],
  [
    'CreateInstance',
    async (org) =>
      post('CreateInstance', {
        Target: {
          '@odata.type': `${CRM}recurringappointmentmaster`,
          activityid: await series(org, 23, { patternendtype: 1, occurrences: undefined }),
        },
        Count: 2,
      }),
  ],
  [
    'CreateException',
    async (org) => {
      const master = await series(org, 24);
      const instance = org.store.tableRows('appointment').find((row) => (row.seriesid?.id ?? row.seriesid) === master);
      return post(`recurringappointmentmasters/${CRM}CreateException`, {
        Target: { '@odata.type': `${CRM}appointment`, activityid: instance.activityid },
        OriginalStartDate: instance.scheduledstart,
        IsDeleted: true,
      });
    },
  ],
  [
    'DeleteOpenInstances',
    async (org) =>
      post('DeleteOpenInstances', {
        Target: { '@odata.type': `${CRM}recurringappointmentmaster`, activityid: await series(org, 25) },
        SeriesEndDate: '2027-02-01T00:00:00Z',
        StateOfPastInstances: 0,
      }),
  ],
  ['PublishTheme', given(bound('themes', 2, 'PublishTheme'))],
  ['ExecuteWorkflow', given(bound('workflows', 70, 'ExecuteWorkflow', { EntityId: id(2) }))],
  [
    'SetReportRelated',
    given(post('SetReportRelated', { ReportId: id(1), Entities: [], Categories: [2], Visibility: [] })),
  ],
  [
    'RemoveAppComponents',
    given(
      post('RemoveAppComponents', {
        AppId: id(1),
        Components: [{ '@odata.type': `${CRM}appmodulecomponent`, appmodulecomponentid: id(1) }],
      }),
    ),
  ],
  ['AutoMapEntity', given(post('AutoMapEntity', { EntityMapId: id(1) }))],
  ['PublishDuplicateRule', given(bound('duplicaterules', 1, 'PublishDuplicateRule'))],
  ['UnpublishDuplicateRule', given(post('UnpublishDuplicateRule', { DuplicateRuleId: id(2) }))],
  [
    'CompoundUpdateDuplicateDetectionRule',
    given(
      post('CompoundUpdateDuplicateDetectionRule', {
        Entity: { ...typed('duplicaterule', 3), name: 'renamed' },
        ChildEntities: [],
      }),
    ),
  ],
  ['CreateKnowledgeArticleVersion', given(post('CreateKnowledgeArticleVersion', { Source: article, IsMajor: true }))],
  [
    'IncrementKnowledgeArticleViewCount',
    given([
      'GET',
      `IncrementKnowledgeArticleViewCount(Source=@s,ViewDate=@d,Location=1,Count=3)?@s={'@odata.id':'knowledgearticles(${id(2)})'}&@d=2026-10-20T10:00:00Z`,
    ]),
  ],
  [
    'UpsertEnvironmentVariable',
    async (org) => {
      const variable = { SchemaName: 'x_Variable', Type: 100000000, Value: 'one' };
      await org.prepare(...post('UpsertEnvironmentVariable', variable));
      return post('UpsertEnvironmentVariable', { ...variable, Value: 'two' });
    },
  ],
  [
    'UpsertCompositeDataSource',
    async (org) => {
      const source = { ParentSchemaName: 'x_source', ParentParameterKey: 'key', ParentValue: 'one' };
      await org.prepare(...post('UpsertCompositeDataSource', source));
      return post('UpsertCompositeDataSource', { ...source, ParentValue: 'two' });
    },
  ],
  [
    'RemoveCertificateCredential',
    async (org) => {
      await org.insert('certificatecredential', {
        certificatecredentialid: id(1),
        componentid: id(1),
        name: 'certificate',
        ...open,
      });
      return post('RemoveCertificateCredential', {
        entityLogicalName: 'managedidentity',
        entityId: id(1),
        certificateCredentialId: id(1),
      });
    },
  ],
  ['InstallSampleData', given(post('InstallSampleData'))],
  ['UninstallSampleData', given(post('UninstallSampleData'))],
  ['DeleteRecordChangeHistory', given(post('DeleteRecordChangeHistory', { Target: typed('account', 1) }))],
  ['DeleteAuditData', given(post('DeleteAuditData', { EndDate: '2026-10-20T00:00:00Z' }))],
  [
    'Restore',
    async (org) => {
      await owned(org, 34);
      await org.prepare('DELETE', `x_things(${id(34)})`);
      const [row] = org.store.tableRows('deleteditemreference');
      return post('Restore', {
        Target: { '@odata.type': `${CRM}deleteditemreference`, deleteditemreferenceid: row.deleteditemreferenceid },
      });
    },
  ],
  [
    'EmptyRecycleBin',
    async (org) => {
      await owned(org, 35);
      await org.prepare('DELETE', `x_things(${id(35)})`);
      return post('EmptyRecycleBin');
    },
  ],
  ['CancelDesktopFlowRun', given(bound('flowsessions', 1, 'CancelDesktopFlowRun'))],
  ['DeleteFlowMachineGroup', given(bound('flowmachinegroups', 1, 'DeleteFlowMachineGroup'))],
  ['LeaveGroup', given(bound('flowmachines', 1, 'LeaveGroup'))],
  [
    'PvaAuthorize',
    async (org) => {
      await org.insert('principalobjectaccess', shareOf(org, 1, { objectid: id(2), objecttypecode: 'bot' }));
      return bound('bots', 2, 'PvaAuthorize', {
        Users: [{ '@odata.type': `${CRM}systemuser`, systemuserid: org.person }],
        SharingRoleType: 1,
        ShareOrUnshare: false,
      });
    },
  ],
  [
    'PvaComponentCollectionAuthorize',
    async (org) => {
      await org.insert(
        'principalobjectaccess',
        shareOf(org, 5, { objecttypecode: 'botcomponentcollection', inheritedaccessrightsmask: 0 }),
      );
      return bound('botcomponentcollections', 1, 'PvaComponentCollectionAuthorize', {
        Users: [{ '@odata.type': `${CRM}systemuser`, systemuserid: org.person }],
        SharingRoleType: 1,
        ShareOrUnshare: false,
      });
    },
  ],
  ['PvaDeleteBot', given(bound('bots', 1, 'PvaDeleteBot'))],
  ['PvaDeleteBotComponentCollection', given(bound('botcomponentcollections', 1, 'PvaDeleteBotComponentCollection'))],
  ['ConfirmConsentCode', given(bound('connectioninstances', 1, 'ConfirmConsentCode', { code: 'invented' }))],
  [
    'CommitAnnotationBlocksUpload, of a stored note',
    async (org) => {
      await org.insert('annotation', {
        annotationid: id(1),
        subject: 'note',
        objectid: ref('x_thing', 1),
        isdocument: false,
      });
      const Target = typed('annotation', 1);
      const { FileContinuationToken } = await org.prepare(...post('InitializeAnnotationBlocksUpload', { Target }));
      const { MimeType: mimetype, ...list } = await org.blocks('note', FileContinuationToken);
      return post('CommitAnnotationBlocksUpload', { Target: { ...Target, filename: 'note.txt', mimetype }, ...list });
    },
  ],
  [
    'DeleteFile',
    async (org) => {
      const { FileId } = await org.prepare(...post('CommitFileBlocksUpload', await org.upload('first')));
      return post('DeleteFile', { FileId });
    },
  ],
  ['CommitFileBlocksUpload', async (org) => post('CommitFileBlocksUpload', await org.upload('second'))],
  [
    'RemoveParent',
    async (org) => {
      await org.prepare(
        ...bound('systemusers', org.person, 'SetParentSystemUser', {
          Parent: { '@odata.type': `${CRM}systemuser`, systemuserid: org.user() },
          KeepChildUsers: true,
        }),
      );
      return post('RemoveParent', { Target: { '@odata.type': `${CRM}systemuser`, systemuserid: org.person } });
    },
  ],
  [
    'SetParentSystemUser',
    (org) =>
      bound('systemusers', org.person, 'SetParentSystemUser', {
        Parent: { '@odata.type': `${CRM}systemuser`, systemuserid: org.user() },
        KeepChildUsers: true,
      }),
  ],
  [
    'RemoveUserFromRecordTeam',
    async (org) => {
      const team = { Record: typed('x_thing', 4), TeamTemplate: typed('teamtemplate', 1) };
      await org.prepare(...bound('systemusers', org.person, 'AddUserToRecordTeam', team));
      return bound('systemusers', org.person, 'RemoveUserFromRecordTeam', team);
    },
  ],
  [
    'SetBusinessSystemUser',
    async (org) => {
      await owned(org, 31);
      return bound('systemusers', org.person, 'SetBusinessSystemUser', {
        BusinessUnit: typed('businessunit', 50),
        ReassignPrincipal: { '@odata.type': `${CRM}systemuser`, systemuserid: org.person },
        DoNotMoveAllRecords: false,
      });
    },
  ],
  [
    'ReassignObjectsSystemUser',
    async (org) => {
      await owned(org, 32);
      return bound('systemusers', org.person, 'ReassignObjectsSystemUser', {
        ReassignPrincipal: { '@odata.type': `${CRM}systemuser`, systemuserid: org.user() },
      });
    },
  ],
  [
    'ReassignObjectsOwner',
    async (org) => {
      await owned(org, 33);
      return post('ReassignObjectsOwner', {
        FromPrincipal: { '@odata.type': `${CRM}systemuser`, systemuserid: org.person },
        ToPrincipal: { '@odata.type': `${CRM}systemuser`, systemuserid: org.user() },
      });
    },
  ],
  [
    'RemoveMembersTeam',
    async (org) => {
      const Members = [{ '@odata.type': `${CRM}systemuser`, systemuserid: org.person }];
      await org.prepare(...bound('teams', 40, 'AddMembersTeam', { Members }));
      return bound('teams', 40, 'RemoveMembersTeam', { Members });
    },
  ],
  ['ConvertOwnerTeamToAccessTeam', given(bound('teams', 41, 'ConvertOwnerTeamToAccessTeam'))],
  [
    'SetParentTeam',
    given(bound('teams', 40, 'SetParentTeam', { BusinessUnit: typed('businessunit', 50), DoNotMoveAllRecords: true })),
  ],
  [
    'SyncGroupMembersToTeam',
    async (org) => {
      await org.insert('teammembership', {
        teammembershipid: id(42),
        teamid: ref('team', 42),
        systemuserid: { id: org.person, logical_name: 'systemuser' },
      });
      return bound('teams', 42, 'SyncGroupMembersToTeam');
    },
  ],
  [
    'ResetInheritedAccess',
    async (org) => {
      await org.insert('principalobjectaccess', shareOf(org, 2));
      return [
        'GET',
        `ResetInheritedAccess(FetchXml=@f)?@f='${encodeURIComponent("<fetch><entity name=''principalobjectaccess''/></fetch>")}'`,
      ];
    },
  ],
  [
    'GrantAccessUsingSharedLink, of more rights',
    async (org) => {
      const Target = typed('x_thing', 3);
      for (const SharedRights of ['ReadAccess', 'ReadAccess, WriteAccess']) {
        const { Response } = await org.prepare(...post('GenerateSharedLink', { Target, SharedRights }));
        org.grant = post('GrantAccessUsingSharedLink', { RecordUrlWithSharedLink: Response });
        if (SharedRights === 'ReadAccess') await org.prepare(...org.grant);
      }
      return org.grant;
    },
  ],
  [
    'GrantDelegatedAccess, of more rights',
    async (org) => {
      const delegatedauthorization = typed('delegatedauthorization', 1);
      await org.prepare(...post('ProvisionDelegation', { delegatedauthorization }));
      const access = { delegatedauthorization, target: typed('x_thing', 3) };
      await org.prepare(...post('GrantDelegatedAccess', { ...access, owneraccess: false }));
      return post('GrantDelegatedAccess', { ...access, owneraccess: true });
    },
  ],
  [
    'RevokeSharedLink',
    async (org) => {
      const link = { Target: typed('x_thing', 5), SharedRights: 'ReadAccess' };
      await org.prepare(...post('GenerateSharedLink', link));
      return post('RevokeSharedLink', link);
    },
  ],
  [
    'AddPrivilegesRole, of another depth',
    async (org) => {
      await org.prepare(
        ...bound('roles', 60, 'AddPrivilegesRole', {
          Privileges: [org.privilege(0, 'Basic'), org.privilege(1, 'Basic')],
        }),
      );
      return bound('roles', 60, 'AddPrivilegesRole', { Privileges: [org.privilege(0, 'Global')] });
    },
  ],
  [
    'RemovePrivilegeRole',
    (org) =>
      bound('roles', 60, 'RemovePrivilegeRole', {
        Privilege: { '@odata.type': `${CRM}privilege`, privilegeid: org.privilege(0).PrivilegeId },
      }),
  ],
  [
    'ReplacePrivilegesRole',
    (org) => bound('roles', 60, 'ReplacePrivilegesRole', { Privileges: [org.privilege(2, 'Basic')] }),
  ],
  [
    'CancelAllCloudFlowRuns',
    async (org) => {
      await org.insert('flowrun', {
        flowrunid: id(1),
        workflowid: id(1),
        name: 'run',
        status: 'Running',
        partitionid: null,
      });
      return bound('workflows', 1, 'CancelAllCloudFlowRuns');
    },
  ],
  [
    'ConnectToGit',
    async (org) => {
      await org.solution(SOLUTION);
      return post('ConnectToGit', {
        ...REMOTE,
        SolutionUniqueName: SOLUTION,
        GitFolder: 'src',
        ConnectionType: 0,
        GitProvider: 1,
      });
    },
  ],
  ['CommitToGit', given(post('CommitToGit', { CommitMessage: 'first', SolutionUniqueName: SOLUTION }))],
  ['PullChangesFromGit', given(post('PullChangesFromGit', { SolutionUniqueName: SOLUTION }))],
  [
    'RefreshChangesFromGit',
    async (org) => {
      await org.insert('sourcecontrolcomponent', {
        sourcecontrolcomponentid: id(1),
        componenttype: 7,
        name: SOLUTION,
        action: 1,
        solutionuniquename: SOLUTION,
        partitionid: null,
      });
      return post('RefreshChangesFromGit', { SolutionUniqueName: SOLUTION });
    },
  ],
  ['DisconnectFromGit', given(post('DisconnectFromGit', { SolutionUniqueName: SOLUTION }))],
  ['PublishAllXml', given(post('PublishAllXml'))],
  [
    'RemoveSolutionComponent',
    async (org) => {
      const component = { ComponentType: 1, SolutionUniqueName: SOLUTION };
      const { MetadataId: ComponentId } = await org.prepare(
        'GET',
        `EntityDefinitions(LogicalName='x_thing')?$select=MetadataId`,
      );
      await org.prepare(...post('AddSolutionComponent', { ...component, ComponentId, AddRequiredComponents: false }));
      const row = org.store.tableRows('solutioncomponent').find((item) => item.objectid === ComponentId);
      return post('RemoveSolutionComponent', {
        ...component,
        SolutionComponent: { '@odata.type': `${CRM}solutioncomponent`, solutioncomponentid: row.solutioncomponentid },
      });
    },
  ],
  [
    'CloneAsSolution',
    given(
      post('CloneAsSolution', {
        ParentSolutionUniqueName: SOLUTION,
        DisplayName: 'Solution',
        VersionNumber: '1.1.0.0',
      }),
    ),
  ],
  [
    'ImportSolution',
    async (org) => {
      const { solutionid } = org.store.tableRows('solution').find(({ uniquename }) => uniquename === SOLUTION);
      org.archives = [];
      for (const version of ['1.2.0.0', '1.3.0.0', '1.4.0.0', '1.5.0.0']) {
        await org.prepare('PATCH', `solutions(${solutionid})`, { version });
        const exported = await org.prepare(...post('ExportSolution', { SolutionName: SOLUTION, Managed: true }));
        org.archives.push(exported.ExportSolutionFile);
      }
      for (const row of org.store.tableRows('solution').filter(({ uniquename }) => uniquename.startsWith('x_')))
        await org.prepare('DELETE', `solutions(${row.solutionid})`);
      await org.prepare(...importOf(org, 'ImportSolution', 1));
      return importOf(org, 'ImportSolution', 2);
    },
  ],
  ['StageAndUpgrade', (org) => importOf(org, 'StageAndUpgrade', 3)],
  [
    'DeleteAndPromote',
    async (org) => {
      await org.prepare(...importOf(org, 'ImportSolution', 4, { HoldingSolution: true }));
      return post('DeleteAndPromote', { UniqueName: SOLUTION });
    },
  ],
];

const HELD = 'x_held';
const idColumnOf = (store, logical) => store.state.mappings[logical]?.idColumn ?? `${logical}id`;
/** The rows of every table as they are stored, without the mark of the holder, by table and id. */
function rowsOf({ store }) {
  const found = new Map();
  for (const [logical, rows] of Object.entries(store.state.tables)) {
    if (LARGE.has(logical)) continue;
    const idColumn = idColumnOf(store, logical);
    for (const { [HELD]: mark, ...row } of rows) found.set(`${logical}/${row[idColumn]}`, structuredClone(row));
  }
  return found;
}
// Definitions that no message changes.
const LARGE = new Set(['sdkmessage', 'sdkmessagefilter', 'timezonedefinition', 'timezonelocalizedname', 'privilege']);

/** Changes the stored rows where they are: every one, or only the one at `only`, a key of rowsOf. */
function markRows(store, only) {
  store.promoteRowTransaction();
  for (const [logical, rows] of Object.entries(store.state.tables)) {
    if (LARGE.has(logical) || (only && !only.startsWith(`${logical}/`))) continue;
    for (const row of rows)
      if (!only || only === `${logical}/${row[idColumnOf(store, logical)]}`) row[HELD] = (row[HELD] ?? 0) + 1;
  }
}

/** Sends `request` beside a transaction that changed every stored row, or `only` one; answers whether it waited, and its answer. */
async function besideHolder(t, org, request, only) {
  const { store } = org;
  const { run, release } = await heldRow(store, () => markRows(store, only));
  const waits = waiters(t, store);
  const sent = org.json(...request);
  const waited = await Promise.race([waits.then(() => true), sent.then(() => false)]);
  release();
  const [holder, answer] = await Promise.all([
    run.then(
      () => 'kept',
      (error) => error.message,
    ),
    sent,
  ]);
  t.mock.restoreAll();
  return { waited, holder, answer };
}

/** The registered messages that change no stored row and so wait for none, by the reason. */
const NO_STORED_ROW = {
  'it only reads': `
    RetrieveEntity RetrieveAllEntities RetrieveAttribute DownloadBlock GetAuditStorageDetails
    DownloadSolutionExportData ExportSolution RetrieveAppsWithDelegatedAccessPermissions GetConsentLink
    ValidateUnpublished SubstituteForAttribute SubstituteForComponent searchquery searchsuggest searchautocomplete
    CanBeReferenced CanBeReferencing CanManyToMany GetAutoNumberSeed ExportTranslation
    RetrieveEnvironmentVariableSecretValue ExecuteFxExpression GetTrackingTokenEmail QueryExpressionToFetchXml
    ValidateSavedQuery FullTextSearchKnowledgeArticle GetCertificateCredential Validate
    GetEntitiesEligibleForRecycleBin ExportMappingsImportMap ValidateRetentionConfig CalculatePrice Predict
    AIClassify AIExtract AIReply AISentiment AISummarize AISummarizeRecord AITranslate SummarizeRecord
    ValidateAIConfiguration GetJobStatus DiscoverFabricAISkills DiscoverFabricWorkspaces GetWorkIQTaskStatus
    McpGetWorkIQTaskStatus QuestionAnalytics IsPaiEnabled IsPmEnabled ExportSolutionFromGit PreValidateGitComponents
    ValidateSourceControlConnection RetrieveFeatureControlSetting RetrieveFeatureControlSettings
    RetrieveFeatureControlSettingsByNamespace RetrieveBoolFeatureControlSetting RetrieveFeatureControlStringSettings
    RetrieveFeatureControlStringSettingsForNamespace GetFeatureControlStringSettingsForNamespaceWithUserContext
    CardGetFullJson BatchGetFlowMachineStatus GetRunMap ListConnectionReferences RetrieveConnectorActions
    RetrieveConnectorSettings RetrieveFlowUpdates RetrievePowerAppsConnections RetrievePowerAppsConnectorApis
    GetEntityLinkChatConfig GetLinkedChats PvaGetFeatureControlSet PvaGetMaxDatabaseVersion PvaGetUserBots
    GetFileSasUrl GetFileSasUrlForUpload RetrieveExchangeRate RetrieveRecordChangeHistory
    RetrieveAttributeChangeHistory RetrieveAuditDetails RetrieveAuditPartitionList ExecuteCosmosSqlQuery
    RetrieveDuplicates RetrievePrincipalAttributePrivileges InitializeFrom CalculateRollupField
    IsValidStateTransition FormatAddress RetrieveCascadeAssignAsyncJobId RetrieveCascadeDeleteAsyncJobId
    RetrieveDependentComponents RetrieveRequiredComponents RetrieveDependenciesForDelete
    RetrieveDependenciesForUninstall RetrieveMissingDependencies RetrieveMissingDependenciesWithMetadata
    RetrieveMissingComponents GetPreferredSolution PreferredSolutionUsedBy RetrieveComponentLayers
    RetrieveFormattedImportJobResults RetrieveRolePrivilegesRole RetrieveUserPrivilegeByPrivilegeName
    RetrieveUserPrivilegeByPrivilegeId RetrieveUserSetOfPrivilegesByNames RetrieveUserSetOfPrivilegesByIds
    RetrieveTeamPrivileges RetrieveAadUserRoles RetrieveAadUserPrivileges RetrieveSharedPrincipalsAndAccess
    RetrieveAccessOrigin RetrieveBusinessHierarchyBusinessUnit RetrieveSharedLinks
    RetrieveAadUserSetOfPrivilegesByIds RetrieveAadUserSetOfPrivilegesByNames RetrieveAllChildUsersSystemUser
    RetrieveMaskedAttributesForEntity RetrieveUsersPrivilegesThroughTeams RetrievePrivilegeSet
    RetrievePrincipalAccessInfo RetrieveChannelAccessProfilePrivileges RetrievePrincipalSyncAttributeMappings
    RetrieveApplicationRibbon RetrieveEntityRibbon RetrieveFilteredForms IsComponentCustomizable RetrieveUnpublished
    RetrieveUnpublishedMultiple searchstatus searchstatistics GetSearchInformation GetValidManyToMany
    GetValidReferencedEntities GetValidReferencingEntities RetrieveAvailableLanguages RetrieveInstalledLanguagePacks
    RetrieveDeprovisionedLanguages RetrieveProvisionedLanguages RetrieveInstalledLanguagePackVersion
    RetrieveProvisionedLanguagePackVersion RetrieveLocLabels ExportFieldTranslation IsDataEncryptionActive
    RetrieveOrganizationInfo RetrieveOrganizationResources RetrieveEnvironmentVariableValue
    RetrieveEnvironmentVariables RetrieveDeploymentLicenseType RetrieveLicenseInfo RetrieveUserLicenseInfo
    RetrieveSetting RetrieveDataEncryptionKey RetrieveAbsoluteAndSiteCollectionUrl
    RetrieveUserApplicationLicenseAccess RetrievePersonalWall RetrieveRecordWall RetrieveTimelineWallRecords
    CheckIncomingEmail CheckPromoteEmail RetrieveMailboxTrackingFolders RetrieveUserQueues FetchXmlToQueryExpression
    ValidateFetchXmlExpression RetrieveTimestamp SearchByTitleKbArticle SearchByKeywordsKbArticle
    SearchByBodyKbArticle RetrieveByTopIncidentSubjectKbArticle Rollup RetrieveCompositeDataSource
    RetrieveAllCompositeDataSources GetComponentManagedIdentityFIC RetrieveProcessInstances RetrieveActivePath
    LocalTimeFromUtcTime GetTimeZoneCodeByLocalizedName GetAllTimeZonesWithDisplayName ExpandCalendar QuerySchedule
    Search RetrieveExchangeAppointments ValidateRecurrenceRule RetrieveAppComponents ValidateApp
    DownloadReportDefinition GetReportHistoryLimit GetHeaderColumnsImportFile GetDistinctValuesImportFile
    RetrieveParsedDataImportFile ConvertQuoteToSalesOrder ConvertSalesOrderToInvoice GenerateQuoteFromOpportunity
    IsCDS3Ready copilottextdatastatus RetrieveAnalyticsStoreDetails RetrieveFinanceAndOperationsIntegrationDetails
    GetNextRuns GetNextRunsForFlowTrigger ListCredentialDependencies ListFlowsInFlowGroup
    RetrieveProcessWithWfomJson GetPluginCertificateInfo
  `,
  'it only adds rows, which nobody else can hold yet': `
    CommitAttachmentBlocksUpload SendAppNotification AddSolutionComponent CloneAsPatch AddMembersTeam
    AddUserToRecordTeam ProvisionDelegation CreateRoleWithPrivilegeCheckerRun CopySystemForm GenerateSocialProfile
    AppendRelatedParty BackgroundSendEmail CreateAndSendNewEmail DeliverIncomingEmail SendTemplate
    AddPrincipalToQueue CreateKnowledgeArticleTranslation AddCertificateCredential Book AddAppComponents
    ImportMappingsImportMap ExportRetainedData EnqueueWorkQueueItem SendBulkMail ImmediateBook
    ApplyRecordCreationAndUpdateRule AddToFeedbackLoop CloneMobileOfflineProfile CardCreateClone CreateNPSUserRating
    SaveAsDesktopFlow SaveAsDesktopFlowModule GetOrCreateSharedWorkspace PvaCreateBotComponents
    CreateWorkflowFromTemplate AddRequiredDesktopFlowComponentsToSolutions
    AddRequiredUIElementCollectionComponentsToSolutions PvaCreateContentSnapshot SetProcess RunDesktopFlow
    InstantiateTemplate
  `,
  'it changes a definition, a setting or a session, which is no row': `
    InitializeTemporaryFileBlocksUpload InitializeAnnotationBlocksUpload InitializeAttachmentBlocksUpload
    InitializeFileBlocksUpload InitializeFileBlocksDownload InitializeAnnotationBlocksDownload
    InitializeAttachmentBlocksDownload UploadBlock CreateCustomerRelationships CreatePolymorphicLookupAttribute
    InsertOptionValue UpdateOptionValue DeleteOptionValue OrderOption InsertStatusValue UpdateStateValue
    UpdateSolutionComponent StageSolution SetPreferredSolution RemoveActiveCustomization RemoveActiveCustomizations
    UpdateRibbonClientMetadata PublishXml GetNextAutoNumberValue SetAutoNumberSeed ProvisionLanguage
    DeprovisionLanguage SetLocLabels ImportTranslation ImportFieldTranslation ResetUserFilters
    NotifyEnvironmentVariableSecretChange SaveSettingValue SetDataEncryptionKey _SyncKnowledgeManagementSettings
    UpdateFeatureConfig OnBackgroundOperationComplete OnExternalCreated OnExternalUpdated OnExternalDeleted
    GenerateSharedLink InstantiateFilters
  `,
  'a background job does its work after the answer': `
    BulkDetectDuplicates BulkDelete StageAndUpgradeAsync DeleteAndPromoteAsync UninstallSolutionAsync
    AddComponentToSolutionAsync AddComponentsToSolutionAsync ExportSolutionAsync ImportSolutionAsync
    BulkRemoveActiveCustomizationsAsync PublishAllXmlAsync ProvisionLanguageAsync ImportTranslationAsync ParseImport
    TransformImport ImportRecordsImport PullChangesFromGitAsync ExportSolutionFromGitAsync
    CreateAsyncJobToRevokeInheritedAccess DeactivateEntityKey ReactivateEntityKey QueueUpdateRibbonClientMetadata
  `,
  'it is refused, unless the project has a handler for it': `
    ImportCardTypeSchema GetPBIReportRefreshStatus PBIAutoRefreshDataset SnapshotDatasource AlmHandler install
    BeginMachineImageProvisioning CreateFlowCredentialApplication CreateFlowMachineNetwork
    CreateHostedFlowMachineGroup CreateRpaBox GenerateAutomatedPlugin GenerateInstantPlugin GetPublicKey
    ListChildDesktopFlows PowerAutomateProxy RefreshRpaLicensingCapacity RegisterFlowMachine RestartHostedMachine
    RotateGroupKey TriggerDesktopFlowRunCallback UpdateAccountCredentials UpdateAutomatedPlugin UpdateInstantPlugin
    SyncCopresenceState AnalyzeSentiment CategorizeText DetectLanguage ExtractKeyPhrases ExtractTextEntities
    RecognizeText FormPredict GeneratePowerFxFormula InferEntityDefinition QueryDvUnstructuredData
    copilotquerytextcontext ExecuteWorkIQTask McpExecuteWorkIQTask McpCreateTable McpUpdateTable
    RunDataProcessingModule SetupAiConnection Train ScheduleTraining UnscheduleTraining CancelTraining QuickTest
    PublishAIConfiguration UnpublishAIConfiguration PredictByReference PredictionSchema BatchPrediction
    SchedulePrediction ScheduleRetrain UnschedulePrediction Analyze Share Ingest _Downloademailasattachment
    _InvokeHideReserveEntities cascadeAsync_SuccessAPI UninstallSolution ImportSolutions
    AddChannelAccessProfilePrivileges SetFeatureStatus BulkRetain Retain RollbackRetain PurgeRetainedContent
    AIModelPublish InitializeModernFlowFromAsyncWorkflow JoinLinkedChat PvaGetDirectLineEndpoint PvaProvision
    PvaPublish PvaPublishStatus PvaStartConversation PvaShareConnection DeleteAutomatedPlugin DeleteInstantPlugin
    RemoveFlowFromFlowGroup UpdateFlowMachineNetwork CreateProcessWithWfomJson UpdateProcessWithWfomJson
    CreateVirtualConnectorTable TriggerServiceEndpointCheck GetHostedRpaCapacity
  `,
};
const namesIn = (text) => text.trim().split(/\s+/);

test('every registered message is known to change a stored row or to change none', async (t) => {
  const { registered } = await organization(t);
  const listed = [
    ...new Set(WRITES.map(([name]) => name.split(',')[0])),
    ...Object.values(NO_STORED_ROW).flatMap(namesIn),
  ];
  assert.deepEqual(listed.toSorted(), registered().toSorted());
});

test('a message that changes a stored row waits for the request that holds the row', async (t) => {
  const org = await organization(t);
  for (const [name, prepare] of WRITES)
    await t.test(name, async (each) => {
      const request = await prepare(org);
      const before = rowsOf(org);
      const { waited, holder, answer } = await besideHolder(each, org, request);
      const after = rowsOf(org);
      const changed = [...before].filter(([key, row]) => !isDeepStrictEqual(row, after.get(key)));
      assert.deepEqual({ waited, holder }, { waited: true, holder: 'kept' }, answer.text);
      assert.ok(answer.status < 300, answer.text);
      assert.notEqual(changed.length, 0, 'the message changed a stored row');
    });
});

/** Sends `request` and answers the place in rowsOf of the stored row that it changed last. */
async function lastChanged(t, org, request) {
  const { store } = org;
  const before = rowsOf(org);
  const { transact } = store;
  let seen = before,
    last;
  const look = () => {
    const now = rowsOf(org);
    for (const [key, row] of seen) if (before.has(key) && !isDeepStrictEqual(row, now.get(key))) last = key;
    seen = now;
  };
  t.mock.method(store, 'transact', async function (...work) {
    const result = await transact.apply(this, work);
    look();
    return result;
  });
  await org.prepare(...request);
  t.mock.restoreAll();
  return { place: [...before.keys()].indexOf(last), table: last?.split('/')[0] };
}

// A request that holds every row makes a message wait at its first write. One that holds only the row that the message
// writes last makes it wait when its other writes are done, and for some committed.
test('a message waits as well for a request that holds only the row that it writes last', async (t) => {
  const twin = await organization(t);
  const org = await organization(t);
  for (const [name, prepare] of WRITES)
    await t.test(name, async (each) => {
      const { place, table } = await lastChanged(each, twin, await prepare(twin));
      const request = await prepare(org);
      const only = [...rowsOf(org).keys()][place];
      assert.equal(only?.split('/')[0], table, 'both organizations hold the same rows');
      const { waited, holder, answer } = await besideHolder(each, org, request, only);
      assert.deepEqual({ waited, holder }, { waited: true, holder: 'kept' }, `${only}: ${answer.text}`);
      assert.ok(answer.status < 300, `${only}: ${answer.text}`);
    });
});

test('PullChangesFromGit waits for its branch row after its import has committed', async (t) => {
  const org = await organization(t);
  for (const step of ['ConnectToGit', 'CommitToGit'])
    await org.prepare(...(await WRITES.find(([name]) => name === step)[1](org)));
  const request = await WRITES.find(([name]) => name === 'PullChangesFromGit')[1](org);
  const branches = [...rowsOf(org).keys()].filter((key) => key.startsWith('sourcecontrolbranchconfiguration/'));
  assert.equal(branches.length, 1);
  const { waited, holder, answer } = await besideHolder(t, org, request, branches[0]);
  assert.deepEqual({ waited, holder }, { waited: true, holder: 'kept' });
  assert.ok(answer.status < 300, answer.text);
});

const SAMPLE = {
  'Edm.Guid': id(1),
  'Edm.Int32': 1,
  'Edm.Boolean': false,
  'Edm.DateTimeOffset': '2027-01-01T00:00:00Z',
  'Edm.Binary': 'AAAA',
  'mscrm.crmbaseentity': typed('x_thing', 1),
};
const sampleOf = (type) => {
  if (type.startsWith('Collection')) return [];
  if (type.startsWith('mscrm.')) return SAMPLE[type] ?? typed(type.slice('mscrm.'.length), 1);
  return SAMPLE[type] ?? 'x';
};
/** A request with a value of the declared type for each parameter; a function gets none. */
function sampleRequest({ store }, { name, kind, binding, entity, signature, csdl }) {
  const set = store.state.mappings[entity]?.entitySet ?? `${entity}s`;
  const row = binding === 'entity' ? `(${id(1)})` : '';
  const target = binding === 'unbound' ? name : `${set}${row}/${CRM}${name}`;
  if (kind === 'function') return ['GET', `${target}()`];
  const declared = [...String(csdl ?? '').matchAll(/<Parameter Name="(\w+)" Type="([^"]+)"/g)].map(
    ([, ...pair]) => pair,
  );
  const params = signature?.params ?? declared.slice(binding === 'unbound' ? 0 : 1);
  return post(target, Object.fromEntries(params.map(([param, type]) => [param, sampleOf(type)])));
}

test('a message that changes no stored row is answered while another request holds every row', async (t) => {
  const org = await organization(t);
  const before = rowsOf(org);
  const { run, release } = await heldRow(org.store, () => markRows(org.store));
  const refused = new Set(namesIn(NO_STORED_ROW['it is refused, unless the project has a handler for it']));
  const writers = new Set(WRITES.map(([name]) => name.split(',')[0]));
  const waits = waiters(t, org.store).then(() => assert.fail('a message waits for a row'));
  for (const operation of org.operations.filter(({ name }) => !writers.has(name))) {
    const { status, text } = await Promise.race([org.json(...sampleRequest(org, operation)), waits]);
    if (refused.has(operation.name)) assert.ok(status >= 400, `${operation.name}: ${status} ${text}`);
  }
  release();
  await run;
  const after = rowsOf(org);
  assert.deepEqual(
    [...before].filter(([key, row]) => !isDeepStrictEqual(row, after.get(key))),
    [],
  );
});

test('a change set that waits once its parts are done runs all of them again and answers each once', async (t) => {
  const org = await organization(t);
  const name = { name: 'of the change set' };
  const parts = [['POST', 'accounts', { ...name, accountid: id(9) }], bound('workqueues', 3, 'ClearWorkQueue')];
  const { waited, holder, answer } = await besideHolder(t, org, batchParts(parts, { changeSet: true }));
  assert.deepEqual({ waited, holder }, { waited: true, holder: 'kept' }, answer.text);
  assert.deepEqual(partStatuses(answer.text), [204, 200], answer.text);
  assert.equal(org.store.tableRows('account').filter((row) => row.name === name.name).length, 1);
});

test('the parts of a batch that began before a service is asked wait, also those that start later', async (t) => {
  const org = await organization(t);
  const { store } = org;
  const waiting = Promise.withResolvers();
  const asked = Promise.withResolvers();
  const answered = Promise.withResolvers();
  const run = store.transact(
    async () => {
      markRows(store);
      store.isolatePluginTransaction();
      waiting.resolve();
      await org.paused;
      const end = store.isolatePluginTransaction({ service: true });
      asked.resolve();
      await answered.promise;
      end();
    },
    { incremental: true },
  );
  run.catch(() => {});
  await waiting.promise;
  org.goOn(asked.promise);
  const waits = waiters(t, store);
  const sent = org.json(...batchParts([post(PAUSE), bound('workqueues', 1, 'Dequeue')]));
  const first = await Promise.race([waits.then(() => 'waits'), sent.then(({ text }) => text)]);
  answered.resolve();
  await run;
  assert.equal(first, 'waits');
  assert.deepEqual(partStatuses((await sent).text), [204, 200]);
});

test('CommitToGit that waits for a row makes one commit', async (t) => {
  const org = await organization(t);
  const git = WRITES.filter(([name]) => ['ConnectToGit', 'CommitToGit'].includes(name));
  const [[, connect], [, commit]] = git;
  await org.prepare(...(await connect(org)));
  const before = org.commits();
  const { waited, answer } = await besideHolder(t, org, await commit(org));
  assert.ok(waited && answer.status < 300, answer.text);
  assert.equal(org.commits() - before, 1);
});

test('the content of a file column waits for the row as well, and the holder keeps its write', async (t) => {
  const org = await organization(t);
  const content = { 'content-type': 'application/octet-stream', 'x-ms-file-name': 'a.txt' };
  const { waited, holder, answer } = await besideHolder(t, org, [
    'PATCH',
    `x_things(${id(1)})/x_file`,
    'text',
    content,
  ]);
  assert.deepEqual(
    { waited, holder, status: answer.status },
    { waited: true, holder: 'kept', status: 204 },
    answer.text,
  );
});

// The last part waits before the commit of the change set, when the parts before it are done.
for (const [name, prepare, stored, status = 200] of [
  [
    'the blocks of a file',
    async (org) => post('CommitFileBlocksUpload', await org.upload('sent blocks')),
    async (org) => (await org.json('GET', `x_things(${id(1)})/x_file/$value`)).text,
  ],
  [
    'the blocks of a note',
    async (org) => {
      const Target = { ...typed('annotation', 60), filename: 'note.txt', mimetype: 'text/plain' };
      const { FileContinuationToken } = await org.prepare(...post('InitializeAnnotationBlocksUpload', { Target }));
      const { MimeType: _type, ...list } = await org.blocks('sent blocks', FileContinuationToken);
      return post('CommitAnnotationBlocksUpload', { Target, ...list });
    },
    async (org) => {
      const { documentbody } = (await org.json('GET', `annotations(${id(60)})?$select=documentbody`)).json;
      return Buffer.from(documentbody, 'base64').toString();
    },
  ],
  [
    'the chunks of a file',
    async (org) => {
      const named = { 'x-ms-file-name': 'a.txt' };
      const start = { ...named, 'x-ms-transfer-mode': 'chunked' };
      const opened = await org.json('PATCH', `x_things(${id(1)})/x_file`, '', start);
      const size = Number(opened.headers.get('x-ms-chunk-size'));
      const target = opened.headers.get('location').split('/v9.2/')[1];
      const chunk = (from, text) => [
        'PATCH',
        target,
        text,
        {
          ...named,
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${from}-${from + text.length - 1}/${size + 'sent blocks'.length}`,
        },
      ];
      assert.equal((await org.json(...chunk(0, ' '.repeat(size)))).status, 206);
      return chunk(size, 'sent blocks');
    },
    async (org) => (await org.json('GET', `x_things(${id(1)})/x_file/$value`)).text.trim(),
    204,
  ],
])
  test(`a change set that runs again after a wait stores ${name}`, async (t) => {
    const org = await organization(t);
    const parts = [await prepare(org), bound('workqueues', 3, 'ClearWorkQueue')];
    const request = batchParts(parts, { changeSet: true });
    const { waited, holder, answer } = await besideHolder(t, org, request, `workqueueitem/${id(3)}`);
    assert.deepEqual({ waited, holder }, { waited: true, holder: 'kept' }, answer.text);
    assert.deepEqual(partStatuses(answer.text), [status, 200], answer.text);
    assert.equal(await stored(org), 'sent blocks');
  });
