// Simulated Dataverse AI Builder, AI function, Copilot and process-mining messages.
// MESSAGES holds the native signatures, copied by a script from the native $metadata (platform names and types only).
// Every message is registered through registerAddon (dataverse-addon-common.mjs), so a trusted pack's dataverseMessages
// handler replaces it. No model runs here. What the service answers without one is recorded (2026-12-23, two runs, an
// organization with AI Builder): a model that was never published, an empty text, an empty model name. Every other call
// answers aiUnavailable() (403 0x80048d06; the code is known for Predict only and a guess for the others), and a named
// AIModelPublish is internal-only (registerInternalMessage).
// organization.ispaienabled false is an organization without AI Builder. It was not recorded, and its answers are guesses.
// AddToFeedbackLoop is store-backed.
// ponytail: AddToFeedbackLoop does not write the prediction input and output file columns (upgrade via dataverse-files).
import { parseDataverseRoute, parsePrefer } from './dataverse-odata.mjs';
import { DataError } from './data-error.mjs';
import { organizationRecord } from './organization-context.mjs';
import {
  aiUnavailable,
  argsOf,
  registerAddon,
  registerInternalMessage,
  userTokenMissing,
} from './dataverse-addon-common.mjs';

// Documented as "This public message is for internal use only."
const INTERNAL = new Set(['AIModelPublish']);

// The column is on unless a row says otherwise, as its default is.
const aiBuilderOn = (api) => ![false, 0, '0'].includes(organizationRecord(api.store)?.ispaienabled);

// Capability probes. Only ispaienabled and the two answers of IsPmEnabled and IsCDS3Ready are recorded; the rest is guessed.
const PROBES = {
  IsPaiEnabled: async (api) => ({
    ispaienabled: aiBuilderOn(api),
    templates: '[]',
    arePreviewScenarioEnabled: false,
    paigastatus: false,
    isdatamodelv2enabled: false,
  }),
  IsPmEnabled: async () => ({ response: null }),
  IsCDS3Ready: async () => ({ IsReady: false }),
  copilottextdatastatus: async () => ({ response: null }),
};

const sameId = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const failure = (message, innerCode) => new DataError(message, 400, 'InvalidRequest', { innerCode });
// The JSON text of a refusal by AI Builder.
const aiError = (code, message) => ({ operationStatus: 'Invalid', error: { type: 'Error', code, message } });
const invalidArgument = (message) => failure(JSON.stringify(aiError('InvalidArgument', message)), '0x80040265');

// The refusals of a model that was never published: it has no active run configuration.
const unpublished = (refusal) => (c) => (c.target.row.msdyn_activerunconfigurationid ? null : refusal(c.target.id));
const notPublished = (ending) =>
  unpublished((id) =>
    failure(
      JSON.stringify(aiError('UnPublishedModel', `AiModel ${id} has not been published${ending}.`)),
      '0x80040265',
    ),
  );
const noActiveConfiguration = unpublished((id) =>
  failure(
    JSON.stringify({
      operationStatus: 'Error',
      error: {
        type: 'Error',
        code: 'InvalidModelId',
        message: 'Active running AiConfiguration not found',
        properties: { msdyn_aimodelid: id },
      },
      predictionId: null,
    }),
    '0x80048d0b',
  ),
);
const rowStored = ({ api: { store } }, table, id) => {
  const { idColumn } = store.resolveMapping(table);
  return (store.state.tables[table] ?? []).some((row) => sameId(row[idColumn], id));
};
// The refusal of a record summary whose record does not exist; null for a stored one.
const unreadRecord =
  (refusal) =>
  (c, { EntityLogicalName: table, Id: id }) =>
    rowStored(c, table, id) ? null : refusal(`Unable to fetch ${table} record ${id}`);
// An AI function answers an empty text without a model; the text functions of AI Builder refuse it.
const forEmptyText = (answer) => (c, args) => (args.Text === '' ? answer(args) : null);
const emptyTextRefused = (c, { text }) => (text === '' ? invalidArgument('Text can not be empty') : null);

// The recorded answers of an organization with AI Builder; null for a call that would reach a model. The sentences of AIReply
// and AISummarize differ per call on the service.
const RECORDED = {
  Predict: notPublished(''),
  PredictByReference: notPublished(''),
  PredictionSchema: notPublished(', this is not a valid model'),
  BatchPrediction: noActiveConfiguration,
  SchedulePrediction: noActiveConfiguration,
  UnschedulePrediction: noActiveConfiguration,
  ScheduleRetrain: (c, { recurrence }) =>
    recurrence === '' ? invalidArgument("Missing input parameter 'recurrence'") : null,
  AIModelPublish: (c, { ModelName }) =>
    ModelName === ''
      ? failure(
          JSON.stringify({
            operationStatus: 'Error',
            error: { type: 'Error', code: 'InvalidModelName', message: 'Model name is not expected to be empty.' },
            predictionId: null,
          }),
          '0x80048d0b',
        )
      : null,
  AIReply: forEmptyText(() => ({ PreparedResponse: 'Please provide the text that you would like a reply to.' })),
  AISummarize: forEmptyText(() => ({ SummarizedText: 'Please provide the text that you would like summarized.' })),
  AISentiment: forEmptyText(() => ({ AnalyzedSentiment: 'Neutral' })),
  AIClassify: forEmptyText(({ Categories }) => (Categories?.length ? null : { Classification: 'unclear' })),
  AIExtract: forEmptyText(({ Entity }) => (Entity ? null : { ExtractedData: [] })),
  AITranslate: forEmptyText(() => ({ TranslatedText: '' })),
  AnalyzeSentiment: emptyTextRefused,
  CategorizeText: emptyTextRefused,
  DetectLanguage: emptyTextRefused,
  ExtractKeyPhrases: emptyTextRefused,
  ExtractTextEntities: emptyTextRefused,
  RecognizeText: (c, { base64encoded }) =>
    base64encoded === '' ? invalidArgument('image string can not be empty') : null,
  SummarizeRecord: unreadRecord(
    (text) =>
      new DataError(`Unable to create entity record for summarize: ${text}`, 500, 'ServiceError', {
        innerCode: '0x80048d0a',
      }),
  ),
  // The service adds the stack trace of its plug-in to this text.
  AISummarizeRecord: unreadRecord((text) => {
    const cause = JSON.stringify(aiError('OperationNotSupported', text));
    const message = `Unable to create entity record for summarize Microsoft.Xrm.Sdk.InvalidPluginExecutionException: ${cause}`;
    return failure(
      JSON.stringify({ operationStatus: 'Error', error: { type: 'Error', code: 'InternalServerError', message } }),
      '0x80040265',
    );
  }),
  ValidateAIConfiguration: (c, { aiconfigurationId: id }) =>
    rowStored(c, 'msdyn_aiconfiguration', id)
      ? null
      : {
          result: JSON.stringify({
            overallError: {
              dateTime: new Date(c.api.clock()).toISOString(),
              type: 'Error',
              code: 'InternalError',
              message: JSON.stringify(
                aiError('BadRequest', `Entity 'msdyn_aiconfiguration' With Id = ${id} Does Not Exist`),
              ),
              properties: null,
              innerErrors: null,
            },
          }),
        },
};

// The answers of the AI services before they are reached, with or without AI Builder: rejected input, and the failed call of a
// service the organization does not run.
const taskStatus =
  (name) =>
  (c, { workspaceId }) =>
    failure(
      workspaceId ? `${name} failed` : `The 'workspaceId' parameter is required. CorrelationId: ${c.requestId}`,
      '0x80040265',
    );
const DEFAULTS = {
  GetJobStatus: (c, { correlationid }) =>
    GUID.test(String(correlationid ?? ''))
      ? failure(
          JSON.stringify(aiError('BadRequest', `Unable to find job for correlationId ${correlationid}`)),
          '0x80040265',
        )
      : invalidArgument(`Failed to parse GUID: ${correlationid ?? ''}`),
  GetWorkIQTaskStatus: taskStatus('GetWorkIQTaskStatus'),
  McpGetWorkIQTaskStatus: taskStatus('McpGetWorkIQTaskStatus'),
  DiscoverFabricAISkills: (c, { workspaceId }) =>
    GUID.test(String(workspaceId ?? ''))
      ? null
      : failure('Need workspaceid key case-sensitive and value has to be guid.', '0x80048d0b'),
  DiscoverFabricWorkspaces: userTokenMissing,
  copilotquerytextcontext: (c, { searchText }) =>
    searchText ? null : failure('Invalid request parameters. Search text can not be null.', '0x80048d0b'),
  QuestionAnalytics: (c, { botId, startDateTime }) => {
    if (!GUID.test(String(botId ?? ''))) return failure('`botId` input is empty or an invalid Guid.', '0x80048d0b');
    return Number.isNaN(Date.parse(startDateTime))
      ? failure('`startDateTime` input is empty or an invalid DateTime.', '0x80048d0b')
      : null;
  },
};
// The answer a message gives without a model, or null.
const answerWithoutModel = (api, name) => (c) => {
  const args = argsOf(c);
  return DEFAULTS[name]?.(c, args) ?? (aiBuilderOn(api) ? (RECORDED[name]?.(c, args) ?? null) : null);
};

// A feedback-loop row for the model, created through the record handlers as the caller, so plug-ins, audit and field security see it.
// The bound model's id comes from the route; the prediction input and output are not written.
function feedbackLoop(api) {
  return async (c) => {
    api.principals.authorize({
      user: c.user,
      entity: 'msdyn_aimodel',
      operation: 'appendto',
      row: c.target.row,
      mapping: c.target.mapping,
    });
    const mapping = api.store.resolveMapping('msdyn_aibfeedbackloop');
    // The POST below tests the owner of the row, after the PreValidation steps.
    const row = { user: c.user, entity: mapping.logicalName, mapping };
    api.principals.authorize({ ...row, operation: 'create', privilegeOnly: true });
    api.principals.authorize({ ...row, operation: 'append' });
    // The service fails on an expando input (recorded 2026-12-23, two runs).
    if (aiBuilderOn(api) && /(?:^#?|\.)expando$/i.test(argsOf(c).predictionInput?.['@odata.type'] ?? ''))
      throw failure('Object reference not set to an instance of an object.', '0x80040224');
    const url = new URL(`${c.origin}/api/data/${c.version}/${mapping.entitySet}`);
    await api.records.handle({
      ...c,
      method: 'POST',
      // The row below is the request body; the action's own payload is not read again.
      payload: undefined,
      url,
      route: parseDataverseRoute(url.pathname),
      body: {
        msdyn_name: argsOf(c).inputName ?? null,
        'msdyn_AIModelId@odata.bind': `/${c.target.mapping.entitySet}(${c.target.id})`,
      },
      headers: { 'content-type': 'application/json' },
      prefer: parsePrefer(undefined),
    });
    return undefined;
  };
}

// Each entry: name, kind, binding, entity (bound only), params, and response (the <Name>Response properties) or returns.
const MESSAGES = [
  {
    name: 'Predict',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aimodel',
    params: [
      ['version', 'Edm.String'],
      ['request', 'Edm.String'],
      ['requestv2', 'mscrm.crmbaseentity'],
      ['source', 'Edm.String'],
    ],
    response: [
      ['response', 'Edm.String'],
      ['responsev2', 'mscrm.crmbaseentity'],
      ['overrideHttpStatusCode', 'Edm.String'],
      ['overrideLocation', 'Edm.String'],
      ['overrideRetryAfter', 'Edm.String'],
    ],
  },
  {
    name: 'PredictByReference',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aimodel',
    params: [
      ['version', 'Edm.String'],
      ['targetRecordId', 'Edm.String'],
    ],
    response: [
      ['response', 'Edm.String'],
      ['responsev2', 'mscrm.crmbaseentity'],
    ],
  },
  {
    name: 'PredictionSchema',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aimodel',
    params: [
      ['version', 'Edm.String'],
      ['predictionMode', 'Edm.String'],
    ],
    response: [
      ['response', 'Edm.String'],
      ['responsev2', 'mscrm.crmbaseentity'],
    ],
  },
  {
    name: 'BatchPrediction',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aimodel',
    params: [['version', 'Edm.String']],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'Train',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aiconfiguration',
    params: [
      ['version', 'Edm.String'],
      ['source', 'Edm.String'],
    ],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'ScheduleTraining',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aiconfiguration',
    params: [['version', 'Edm.String']],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'UnscheduleTraining',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aiconfiguration',
    params: [['version', 'Edm.String']],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'CancelTraining',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aiconfiguration',
    params: [['version', 'Edm.String']],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'QuickTest',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aiconfiguration',
    params: [
      ['version', 'Edm.String'],
      ['request', 'Edm.String'],
      ['requestv2', 'mscrm.crmbaseentity'],
      ['source', 'Edm.String'],
    ],
    response: [
      ['response', 'Edm.String'],
      ['responsev2', 'mscrm.crmbaseentity'],
      ['overrideHttpStatusCode', 'Edm.String'],
      ['overrideLocation', 'Edm.String'],
      ['overrideRetryAfter', 'Edm.String'],
    ],
  },
  {
    name: 'PublishAIConfiguration',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aiconfiguration',
    params: [
      ['version', 'Edm.String'],
      ['source', 'Edm.String'],
    ],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'UnpublishAIConfiguration',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aiconfiguration',
    params: [['version', 'Edm.String']],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'SchedulePrediction',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aimodel',
    params: [
      ['version', 'Edm.String'],
      ['predictImmediately', 'Edm.Boolean'],
      ['cleanupRequired', 'Edm.Boolean'],
    ],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'ScheduleRetrain',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aimodel',
    params: [
      ['recurrence', 'Edm.String'],
      ['version', 'Edm.String'],
    ],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'UnschedulePrediction',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aimodel',
    params: [
      ['version', 'Edm.String'],
      ['skipStatusUpdate', 'Edm.Boolean'],
    ],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'AddToFeedbackLoop',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_aimodel',
    params: [
      ['inputName', 'Edm.String'],
      ['source', 'Edm.String'],
      ['predictionOutput', 'Edm.String'],
      ['predictionInput', 'mscrm.crmbaseentity'],
    ],
    returns: null,
  },
  {
    name: 'Analyze',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_pminferredtask',
    params: [['version', 'Edm.String']],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'Ingest',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_pmrecording',
    params: [['version', 'Edm.String']],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'Share',
    kind: 'action',
    binding: 'entity',
    entity: 'msdyn_pminferredtask',
    params: [
      ['version', 'Edm.String'],
      ['sharingrequest', 'Edm.String'],
    ],
    response: [['sharingresponse', 'Edm.String']],
  },
  {
    name: 'AIClassify',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['Categories', 'Collection(Edm.String)'],
      ['Text', 'Edm.String'],
    ],
    response: [['Classification', 'Edm.String']],
  },
  {
    name: 'AIExtract',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['Entity', 'Edm.String'],
      ['Text', 'Edm.String'],
    ],
    response: [['ExtractedData', 'Collection(Edm.String)']],
  },
  {
    name: 'AIModelPublish',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['ModelId', 'Edm.Guid'],
      ['RunConfigurationId', 'Edm.Guid'],
      ['ModelName', 'Edm.String'],
      ['RunConfiguration', 'Edm.String'],
      ['TemplateId', 'Edm.Guid'],
      ['Source', 'Edm.String'],
      ['CustomConfiguration', 'Edm.String'],
    ],
    returns: 'mscrm.crmbaseentity',
  },
  {
    name: 'AIReply',
    kind: 'action',
    binding: 'unbound',
    params: [['Text', 'Edm.String']],
    response: [['PreparedResponse', 'Edm.String']],
  },
  {
    name: 'AISentiment',
    kind: 'action',
    binding: 'unbound',
    params: [['Text', 'Edm.String']],
    response: [['AnalyzedSentiment', 'Edm.String']],
  },
  {
    name: 'AISummarize',
    kind: 'action',
    binding: 'unbound',
    params: [['Text', 'Edm.String']],
    response: [['SummarizedText', 'Edm.String']],
  },
  {
    name: 'AISummarizeRecord',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['Id', 'Edm.String'],
      ['RecordContext', 'Edm.String'],
      ['EntityLogicalName', 'Edm.String'],
      ['IsMergedCatchupAndSummary', 'Edm.Boolean'],
    ],
    response: [
      ['SummarizedText', 'Edm.String'],
      ['AdditionalInformation', 'mscrm.crmbaseentity'],
    ],
  },
  {
    name: 'AITranslate',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['Text', 'Edm.String'],
      ['TargetLanguage', 'Edm.String'],
    ],
    response: [['TranslatedText', 'Edm.String']],
  },
  {
    name: 'SummarizeRecord',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['RecordContext', 'Edm.String'],
      ['Id', 'Edm.String'],
      ['EntityLogicalName', 'Edm.String'],
      ['IsMergedCatchupAndSummary', 'Edm.Boolean'],
    ],
    response: [
      ['AdditionalInformation', 'mscrm.crmbaseentity'],
      ['SummarizedText', 'Edm.String'],
    ],
  },
  {
    name: 'AnalyzeSentiment',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['text', 'Edm.String'],
      ['modelId', 'Edm.String'],
      ['language', 'Edm.String'],
    ],
    response: [
      ['sentiment', 'Edm.String'],
      ['documentScores', 'mscrm.crmbaseentity'],
      ['sentences', 'Collection(mscrm.crmbaseentity)'],
    ],
  },
  {
    name: 'CategorizeText',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['text', 'Edm.String'],
      ['modelId', 'Edm.String'],
      ['language', 'Edm.String'],
    ],
    response: [
      ['originalText', 'Edm.String'],
      ['categories', 'Collection(mscrm.crmbaseentity)'],
    ],
  },
  {
    name: 'DetectLanguage',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['text', 'Edm.String'],
      ['modelId', 'Edm.String'],
      ['countryHint', 'Edm.String'],
    ],
    response: [
      ['language', 'Edm.String'],
      ['score', 'Edm.Decimal'],
    ],
  },
  {
    name: 'ExtractKeyPhrases',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['text', 'Edm.String'],
      ['modelId', 'Edm.String'],
      ['language', 'Edm.String'],
    ],
    response: [
      ['phrases', 'Collection(mscrm.crmbaseentity)'],
      ['countOfPhrases', 'Edm.Decimal'],
    ],
  },
  {
    name: 'ExtractTextEntities',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['text', 'Edm.String'],
      ['modelId', 'Edm.String'],
      ['language', 'Edm.String'],
    ],
    response: [
      ['entities', 'Collection(mscrm.crmbaseentity)'],
      ['originalText', 'Edm.String'],
      ['textScore', 'Edm.Decimal'],
    ],
  },
  {
    name: 'RecognizeText',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['modelId', 'Edm.String'],
      ['base64encoded', 'Edm.String'],
      ['source', 'Edm.String'],
    ],
    response: [
      ['pages', 'Collection(mscrm.crmbaseentity)'],
      ['countOfPages', 'Edm.Decimal'],
    ],
  },
  {
    name: 'FormPredict',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['recordValues', 'Edm.String'],
      ['requestedFields', 'Collection(Edm.String)'],
      ['context', 'Edm.String'],
      ['clientPartnerSource', 'Edm.String'],
      ['predictorFields', 'Collection(Edm.String)'],
      ['entityName', 'Edm.String'],
    ],
    returns: 'mscrm.crmbaseentity',
  },
  {
    name: 'GeneratePowerFxFormula',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['ParameterValues', 'mscrm.crmbaseentity'],
      ['ConnectionReference', 'mscrm.crmbaseentity'],
      ['OperationId', 'Edm.String'],
    ],
    returns: 'Collection(mscrm.crmbaseentity)',
  },
  {
    name: 'InferEntityDefinition',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['FileInfo', 'Edm.String'],
      ['RecordId', 'Edm.Guid'],
      ['LanguageCode', 'Edm.Int32'],
      ['EntitiesCollection', 'Edm.String'],
      ['SolutionPrefix', 'Edm.String'],
      ['UserContext', 'Edm.String'],
      ['UseUserSettings', 'Edm.Boolean'],
      ['EntityDefinition', 'Edm.String'],
      ['PreviewData', 'Edm.String'],
      ['ParseSampleData', 'Edm.Boolean'],
      ['SourceTimeZone', 'Edm.String'],
    ],
    response: [
      ['UsingFallbackLogic', 'Edm.Boolean'],
      ['FileInfo', 'Edm.String'],
      ['EntityDefinition', 'Edm.String'],
      ['EntitiesCollection', 'Edm.String'],
      ['SampleData', 'Edm.String'],
    ],
  },
  {
    name: 'QueryDvUnstructuredData',
    kind: 'action',
    binding: 'unbound',
    params: [['userQueryText', 'Edm.String']],
    response: [['knowledgePluginResponse', 'Edm.String']],
  },
  {
    name: 'copilotquerytextcontext',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['top', 'Edm.Int32'],
      ['orderBy', 'Edm.String'],
      ['entityParameters', 'Edm.String'],
      ['searchType', 'Edm.String'],
      ['searchMode', 'Edm.String'],
      ['totalResultCount', 'Edm.Boolean'],
      ['skip', 'Edm.Int32'],
      ['options', 'Edm.String'],
      ['searchText', 'Edm.String'],
    ],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'ValidateAIConfiguration',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['version', 'Edm.String'],
      ['aiconfigurationId', 'Edm.String'],
    ],
    response: [['result', 'Edm.String']],
  },
  {
    name: 'GetJobStatus',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['istrain', 'Edm.Boolean'],
      ['correlationid', 'Edm.String'],
      ['aimodelid', 'Edm.String'],
    ],
    response: [['response', 'Edm.String']],
  },
  {
    name: 'DiscoverFabricAISkills',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['fabricEnvironment', 'Edm.String'],
      ['workspaceId', 'Edm.String'],
    ],
    response: [['fabricAISkills', 'Edm.String']],
  },
  {
    name: 'DiscoverFabricWorkspaces',
    kind: 'action',
    binding: 'unbound',
    params: [['fabricEnvironment', 'Edm.String']],
    response: [['fabricWorkspaces', 'Edm.String']],
  },
  {
    name: 'ExecuteWorkIQTask',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['actionId', 'Edm.String'],
      ['workspaceFilesBase64', 'Edm.String'],
      ['skillNames', 'Collection(Edm.String)'],
      ['configJson', 'Edm.String'],
      ['sessionId', 'Edm.String'],
      ['workspaceId', 'Edm.String'],
      ['actionDecision', 'Edm.String'],
      ['actionReason', 'Edm.String'],
      ['partnerSource', 'Edm.String'],
      ['instructions', 'Edm.String'],
    ],
    returns: 'mscrm.crmbaseentity',
  },
  {
    name: 'GetWorkIQTaskStatus',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['sessionId', 'Edm.String'],
      ['workspaceId', 'Edm.String'],
    ],
    returns: 'mscrm.crmbaseentity',
  },
  {
    name: 'McpExecuteWorkIQTask',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['workspaceFilesBase64', 'Edm.String'],
      ['workspaceId', 'Edm.String'],
      ['skillNames', 'Collection(Edm.String)'],
      ['actionReason', 'Edm.String'],
      ['sessionId', 'Edm.String'],
      ['configJson', 'Edm.String'],
      ['actionId', 'Edm.String'],
      ['actionDecision', 'Edm.String'],
      ['instructions', 'Edm.String'],
      ['partnerSource', 'Edm.String'],
    ],
    response: [['results', 'Edm.String']],
  },
  {
    name: 'McpGetWorkIQTaskStatus',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['workspaceId', 'Edm.String'],
      ['sessionId', 'Edm.String'],
    ],
    response: [['results', 'Edm.String']],
  },
  {
    name: 'McpCreateTable',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['displayname', 'Edm.String'],
      ['item', 'Edm.String'],
      ['tablename', 'Edm.String'],
      ['description', 'Edm.String'],
    ],
    response: [['successMessage', 'Edm.String']],
  },
  {
    name: 'McpUpdateTable',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['item', 'Edm.String'],
      ['tablename', 'Edm.String'],
      ['description', 'Edm.String'],
      ['newDisplayName', 'Edm.String'],
    ],
    response: [['successMessage', 'Edm.String']],
  },
  {
    name: 'RunDataProcessingModule',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['JobArguments', 'Collection(Edm.String)'],
      ['UpstreamResults', 'Collection(Edm.String)'],
      ['EndPoints', 'Collection(Edm.String)'],
      ['ScalarInputs', 'Collection(Edm.String)'],
      ['CallbackUri', 'Edm.String'],
      ['DataProcessingConfigurationId', 'Edm.String'],
    ],
    response: [
      ['HttpResponseStatus', 'Edm.Int32'],
      ['OutputEntities', 'Edm.String'],
    ],
  },
  {
    name: 'SetupAiConnection',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['connectionName', 'Edm.String'],
      ['connectorName', 'Edm.String'],
    ],
    returns: 'mscrm.crmbaseentity',
  },
  {
    name: 'QuestionAnalytics',
    kind: 'action',
    binding: 'unbound',
    params: [
      ['startDateTime', 'Edm.String'],
      ['endDateTime', 'Edm.String'],
      ['count', 'Edm.Int32'],
      ['state', 'Edm.String'],
      ['page', 'Edm.Int32'],
      ['botId', 'Edm.String'],
    ],
    response: [
      ['pagingCookie', 'Edm.String'],
      ['value', 'Edm.String'],
      ['moreRecords', 'Edm.Boolean'],
      ['page', 'Edm.Int32'],
    ],
  },
  {
    name: 'IsPaiEnabled',
    kind: 'action',
    binding: 'unbound',
    params: [],
    response: [
      ['ispaienabled', 'Edm.Boolean'],
      ['templates', 'Edm.String'],
      ['arePreviewScenarioEnabled', 'Edm.Boolean'],
      ['paigastatus', 'Edm.Boolean'],
      ['isdatamodelv2enabled', 'Edm.Boolean'],
    ],
  },
  { name: 'IsPmEnabled', kind: 'action', binding: 'unbound', params: [], response: [['response', 'Edm.String']] },
  { name: 'IsCDS3Ready', kind: 'function', binding: 'unbound', params: [], response: [['IsReady', 'Edm.Boolean']] },
  {
    name: 'copilottextdatastatus',
    kind: 'function',
    binding: 'unbound',
    params: [],
    response: [['response', 'Edm.String']],
  },
];

function install(api) {
  for (const { params, response, returns, ...spec } of MESSAGES) {
    const signature = response ? { params, response } : { params, returns };
    const answer = answerWithoutModel(api, spec.name);
    const base = { ...spec, signature, fallback: (c) => answer(c) ?? aiUnavailable() };
    if (INTERNAL.has(spec.name)) registerInternalMessage(api, { ...base, precheck: answer });
    else if (spec.name === 'AddToFeedbackLoop') registerAddon(api, { ...base, handle: feedbackLoop(api) });
    else if (PROBES[spec.name]) registerAddon(api, { ...base, handle: () => PROBES[spec.name](api) });
    else registerAddon(api, base);
  }
}

/** Capability record for the capability registry; dataverse-extensions.mjs adds the operations install registered. */
function describe() {
  return {
    name: 'dataverse-addon-ai',
    version: 1,
    kind: 'dataverse-extension',
    level: 'contract',
    reason:
      'No model runs: a call that needs none answers as recorded, and every other one answers the documented AI error unless a pack handler replaces it.',
    operations: [
      {
        name: 'AddToFeedbackLoop',
        level: 'behaviour',
        reason: 'Creates the feedback-loop row through the record handlers as the caller.',
      },
    ],
    requires: [],
    principal: 'caller',
    stateOwner: 'store',
    lifecycle: 'per-request',
  };
}

export const EXTENSION = { name: 'dataverse-addon-ai', install, describe };
