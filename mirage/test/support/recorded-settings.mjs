// A recorded parity case keeps the settings its site had, also those that Mirage has since removed: a case file never
// changes. This list is for replaying recorded cases only, never for a configuration, where such a name is refused
// (REMOVED_SETTINGS in lib/observed-choices.mjs).
import assert from 'node:assert/strict';
import { REMOVED_SETTINGS } from '../../lib/observed-choices.mjs';

/** The removed settings that recorded cases state, each with the recorded value that Mirage now always uses. */
const RECORDED = {
  liquidDecimalStringMultiply: 'convert',
  liquidFetchErrorMessage: 'target-invocation',
  liquidFetchExecution: 'lazy-query-drop',
  liquidFilterErrors: 'observed',
  liquidFilterRegistration: 'observed',
  liquidHtmlVoidSerialization: 'html',
  liquidPathAndQueryFragment: 'query',
  liquidRelativeQueryResolution: 'root',
  liquidServiceTags: 'observed',
  liquidTimesDispatch: 'observed',
  portalFetchXmlAuthoring: 'portal-classic',
  redirect301: 'temporary',
  webApiCountSegment: 'select-error',
  webApiFetchAllAttributes: 'refused',
  webApiFileDownload: 'portal-range',
  webApiInvalidDate: 'crm-minimum',
  webApiMutationPermissionText: 'table',
  webApiReferenceErrors: 'unexpected',
  webTemplateResponseNewline: 'crlf',
};

/** The settings of a recorded case without the removed ones, which must state the recorded value. */
export function replaySettings(observed) {
  if (!observed) return observed;
  const removed = Object.keys(observed).filter((name) => REMOVED_SETTINGS.has(name));
  for (const name of removed)
    assert.equal(observed[name], RECORDED[name], `A recorded case states ${name}, which Mirage no longer has.`);
  return Object.fromEntries(Object.entries(observed).filter(([name]) => !REMOVED_SETTINGS.has(name)));
}
