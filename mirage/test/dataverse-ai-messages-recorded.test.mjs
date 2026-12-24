// @test-kind observation: recorded 2026-12-23 (two agreeing runs) in an organization with AI Builder: AI Builder messages on a model that was never published or does not exist, and AI functions with an empty text; invented rows, not replay cases
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState } from '../lib/data.mjs';
import { jsonRequests, signedInDataverse } from './support/signed-in-dataverse.mjs';

const id = (n) => `92000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DRAFT = id(1);
const PUBLISHED = id(2);
const MISSING = id(99);
const CRM = 'Microsoft.Dynamics.CRM';

async function start(t) {
  const state = emptyState();
  state.tables.msdyn_aimodel = [
    { msdyn_aimodelid: DRAFT, msdyn_name: 'Contoso draft' },
    { msdyn_aimodelid: PUBLISHED, msdyn_name: 'Contoso live', msdyn_activerunconfigurationid: { id: id(3) } },
  ];
  const { api, token, store } = await signedInDataverse(t, {
    app: id(50),
    secret: 'PAQVILO_AI_RECORDED_SECRET',
    state,
  });
  const send = jsonRequests({ api, token });
  const act = async (path, body = {}) => {
    const answer = await send('POST', path, body);
    return {
      status: answer.status,
      code: answer.json?.error?.code,
      text: answer.json?.error?.message,
      body: answer.json,
    };
  };
  const onModel = (name, body, model = DRAFT) => act(`msdyn_aimodels(${model})/${CRM}.${name}`, body);
  return { store, send, act, onModel };
}
const refusal = ({ status, code, text }) => [status, code, text];

const INPUTS = {
  Predict: { version: '1.0', request: '{}' },
  PredictByReference: { version: '1.0', targetRecordId: id(4) },
  PredictionSchema: { version: '1.0', predictionMode: '' },
  BatchPrediction: { version: '1.0' },
  SchedulePrediction: { version: '1.0', predictImmediately: false },
  UnschedulePrediction: { version: '1.0' },
};
const invalid = (code, message) =>
  `{"operationStatus":"Invalid","error":{"type":"Error","code":"${code}","message":"${message}"}}`;

test('a model that was never published refuses its messages', async (t) => {
  const { onModel } = await start(t);
  const text = `AiModel ${DRAFT} has not been published`;
  for (const name of ['Predict', 'PredictByReference'])
    assert.deepEqual(refusal(await onModel(name, INPUTS[name])), [
      400,
      '0x80040265',
      invalid('UnPublishedModel', `${text}.`),
    ]);
  assert.deepEqual(refusal(await onModel('PredictionSchema', INPUTS.PredictionSchema)), [
    400,
    '0x80040265',
    invalid('UnPublishedModel', `${text}, this is not a valid model.`),
  ]);
  for (const name of ['BatchPrediction', 'SchedulePrediction', 'UnschedulePrediction'])
    assert.deepEqual(refusal(await onModel(name, INPUTS[name])), [
      400,
      '0x80048d0b',
      `{"operationStatus":"Error","error":{"type":"Error","code":"InvalidModelId","message":"Active running AiConfiguration not found","properties":{"msdyn_aimodelid":"${DRAFT}"}},"predictionId":null}`,
    ]);
  assert.deepEqual(refusal(await onModel('ScheduleRetrain', { version: '1.0', recurrence: '' })), [
    400,
    '0x80040265',
    invalid('InvalidArgument', "Missing input parameter 'recurrence'"),
  ]);
});

test('a message on an id without a row answers 404', async (t) => {
  const { onModel, act } = await start(t);
  for (const [name, body] of Object.entries(INPUTS))
    assert.deepEqual(refusal(await onModel(name, body, MISSING)), [
      404,
      '0x80040217',
      `Entity 'msdyn_aimodel' With Id = ${MISSING} Does Not Exist`,
    ]);
  for (const name of ['Train', 'QuickTest', 'PublishAIConfiguration'])
    assert.deepEqual(refusal(await act(`msdyn_aiconfigurations(${MISSING})/${CRM}.${name}`, { version: '1.0' })), [
      404,
      '0x80040217',
      `Entity 'msdyn_aiconfiguration' With Id = ${MISSING} Does Not Exist`,
    ]);
});

test('AIModelPublish refuses an empty model name', async (t) => {
  const { act } = await start(t);
  const body = {
    ModelId: MISSING,
    RunConfigurationId: MISSING,
    TemplateId: MISSING,
    ModelName: '',
    RunConfiguration: '{}',
    CustomConfiguration: '{}',
  };
  assert.deepEqual(refusal(await act('AIModelPublish', body)), [
    400,
    '0x80048d0b',
    '{"operationStatus":"Error","error":{"type":"Error","code":"InvalidModelName","message":"Model name is not expected to be empty."},"predictionId":null}',
  ]);
});

test('AddToFeedbackLoop fails on an expando input and stores no row', async (t) => {
  const { onModel, store } = await start(t);
  assert.deepEqual(
    refusal(
      await onModel('AddToFeedbackLoop', {
        inputName: 'Contoso',
        source: 'x',
        predictionOutput: '{}',
        predictionInput: { '@odata.type': '#Microsoft.Dynamics.CRM.expando', text: 'x' },
      }),
    ),
    [400, '0x80040224', 'Object reference not set to an instance of an object.'],
  );
  assert.equal(store.tableRows('msdyn_aibfeedbackloop').length, 0);
});

test('the capability probes answer that AI Builder is on', async (t) => {
  const { act, send } = await start(t);
  const pai = await act('IsPaiEnabled');
  assert.deepEqual([pai.status, pai.body.ispaienabled], [200, true]);
  assert.doesNotThrow(() => JSON.parse(pai.body.templates));
  const pm = await act('IsPmEnabled');
  assert.deepEqual([pm.status, pm.body.response], [200, null]);
  const ready = await send('GET', 'IsCDS3Ready()');
  assert.deepEqual([ready.status, ready.json.IsReady], [200, false]);
});

test('an AI function answers an empty text, and the text functions refuse it', async (t) => {
  const { act } = await start(t);
  const answers = {
    AISentiment: [{ Text: '' }, { AnalyzedSentiment: 'Neutral' }],
    AIClassify: [{ Text: '', Categories: [] }, { Classification: 'unclear' }],
    AIExtract: [{ Text: '', Entity: '' }, { ExtractedData: [] }],
    AITranslate: [{ Text: '' }, { TranslatedText: '' }],
  };
  for (const [name, [body, expected]] of Object.entries(answers)) {
    const { status, body: found } = await act(name, body);
    const { '@odata.context': _context, ...rest } = found;
    assert.deepEqual([status, rest], [200, expected], name);
  }
  // The service words its sentence differently on each call.
  assert.match((await act('AIReply', { Text: '' })).body.PreparedResponse, /provide the text/);
  assert.match((await act('AISummarize', { Text: '' })).body.SummarizedText, /provide the text/);
  for (const name of [
    'AnalyzeSentiment',
    'CategorizeText',
    'DetectLanguage',
    'ExtractKeyPhrases',
    'ExtractTextEntities',
  ])
    assert.deepEqual(refusal(await act(name, { text: '' })), [
      400,
      '0x80040265',
      invalid('InvalidArgument', 'Text can not be empty'),
    ]);
});

// @test-kind unproven: a call that reaches a model (it would use AI credits) and an organization without AI Builder were not recorded; both answer the documented Predict error
test('a published model, a real text and an organization without AI Builder answer that no capacity was found', async (t) => {
  const { act, onModel, send, store } = await start(t);
  const unavailable = async (answer) => {
    const { status, code } = await answer;
    assert.deepEqual([status, code], [403, '0x80048d06']);
  };
  await unavailable(onModel('Predict', INPUTS.Predict, PUBLISHED));
  await unavailable(act('AISentiment', { Text: 'Contoso is great' }));
  const { organizationid } = store.tableRows('organization')[0];
  const off = await send('PATCH', `organizations(${organizationid})`, { ispaienabled: false });
  assert.equal(off.status, 204, off.text);
  assert.equal((await act('IsPaiEnabled')).body.ispaienabled, false);
  await unavailable(onModel('Predict', INPUTS.Predict));
  await unavailable(act('AISentiment', { Text: '' }));
});
