// @test-kind unproven: local presentation of basic-form write failures other than plug-in refusals (toolkit fallback text)
import test from 'node:test';
import assert from 'node:assert/strict';
import { formWriteError } from '../lib/form-error-presentation.mjs';
import { DataStore } from '../lib/data.mjs';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FALLBACK = 'An error occurred while processing your request. Please try again.';

// @test-kind observation: hosted basic-form plug-in refusal display, recorded 2026-12-24 (two passes on each of two sites, signed-in contact): the plug-in's message without Site/EnableCustomPluginError and, on one site, with false and true. The generic Error ID text of 2026-11-15 (setting absent, 7 captures) no longer reproduces; it stays where no page of a signed-in contact is known, which is not recorded
test('a plug-in refusal shows its message on a page of a signed-in contact or with Site/EnableCustomPluginError true, else the unknown failure', async () => {
  const store = new DataStore({
    state: {
      mappings: { widget: { idColumn: 'widgetid', entitySet: 'widgets' } },
      tables: { widget: [] },
      settings: { permissionMode: 'permissive' },
      plugins: [
        {
          id: 'field-validation',
          entity: 'widget',
          operations: ['create'],
          validate: [{ field: 'title', pattern: '^(?!Blocked$).+', message: 'Choose another name.' }],
        },
      ],
    },
  });
  await assert.rejects(store.create('widget', { title: 'Blocked' }), (error) => {
    assert.equal(formWriteError(error), null);
    error.nativeFormWriteFailure = true;
    const outcome = formWriteError(error);
    assert.match(outcome.requestId, GUID);
    assert.equal(outcome.message, `An unknown failure has occurred. Error ID # [${outcome.requestId}]`);
    const onPage = Object.assign(Object.create(error), { signedInPageForm: true });
    for (const settings of [{}, { 'Site/EnableCustomPluginError': 'false' }])
      assert.equal(formWriteError(onPage, undefined, 'entityform', { settings }).message, 'Choose another name.');
    assert.match(
      formWriteError(error, { formSubmissionErrorMessage: 'Configured site failure.' }).message,
      /^An unknown failure has occurred\. Error ID # \[[0-9a-f-]{36}\]$/,
    );
    assert.equal(
      formWriteError(error, undefined, 'entityform', {
        settings: { 'site/enablecustompluginerror': { value: 'True' } },
      }).message,
      'Choose another name.',
    );
    return true;
  });
  const legacy = formWriteError({
    nativeFormWriteFailure: true,
    code: 'PluginValidation',
    message: 'Backend internal details',
  });
  assert.match(legacy.message, /^An unknown failure has occurred\. Error ID # \[[0-9a-f-]{36}\]$/);
  assert.doesNotMatch(legacy.message, /Backend internal details/);
});

// @test-kind unproven: an ordinary plug-in exception and other Dataverse failures keep the toolkit fallback; no native display was captured for them
test('other write failures keep the toolkit fallback and carry no request id', () => {
  const ordinary = formWriteError({
    nativeFormWriteFailure: true,
    code: 'InvalidRequest',
    status: 400,
    message: 'x',
    details: { innerCode: '0x80040224' },
  });
  assert.equal(ordinary.message, FALLBACK);
  assert.equal(ordinary.requestId, undefined);

  const exceptionFault = { nativeFormWriteFailure: true, code: 'InvalidRequest', status: 400, message: 'x' };
  Object.defineProperty(exceptionFault, 'traceError', { value: { type: 'Exception' } });
  const exception = formWriteError(exceptionFault);
  assert.equal(exception.message, FALLBACK);
  assert.equal(exception.requestId, undefined);

  assert.equal(
    formWriteError({ nativeFormWriteFailure: true, code: 'PermissionDenied' }).message,
    "You don't have the appropriate permissions.",
  );
});

// @test-kind contract: observed.formSubmissionErrorMessage is the documented per-site override of the toolkit fallback (mirage/docs/forms-lists-parity.md)
test('observed.formSubmissionErrorMessage replaces the toolkit fallback', () => {
  const ordinary = {
    nativeFormWriteFailure: true,
    code: 'InvalidRequest',
    status: 400,
    message: 'x',
    details: { innerCode: '0x80040224' },
  };
  assert.equal(
    formWriteError(ordinary, { formSubmissionErrorMessage: 'Configured site failure.' }).message,
    'Configured site failure.',
  );
});
