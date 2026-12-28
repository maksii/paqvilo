// @test-kind unproven: how live reads these forms of the settings text is not recorded; the effect of each setting is, or is documented
// The organization row's orgdborgsettings is read as XML by everything that depends on it, also in seeded or imported state.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  keepsRecordUnits,
  organizationAllowsTds,
  organizationXmlSetting,
  ownsAcrossUnits,
} from '../lib/organization-settings.mjs';
import { platformValues } from '../lib/platform-settings.mjs';

const LIMIT = 'BypassBusinessLogicExecutionStepIdsLimit';
const stateOf = (orgdborgsettings) => ({
  tables: { organization: [{ organizationid: '93000000-0000-4000-8000-000000000001', orgdborgsettings }] },
});
const root = (text) => `<OrgSettings>${text}</OrgSettings>`;
const read = (text) => {
  const state = stateOf(text);
  return [organizationAllowsTds(state), ownsAcrossUnits(state), keepsRecordUnits(state), platformValues(state)[LIMIT]];
};
const DEFAULTS = [true, false, false, 3];
const SET = [false, true, true, 7];
const settings = (wrap = (value) => value) =>
  `<EnableTDSEndpoint>${wrap('false')}</EnableTDSEndpoint>` +
  `<EnableOwnershipAcrossBusinessUnits>${wrap('true')}</EnableOwnershipAcrossBusinessUnits>` +
  `<AlwaysMoveRecordToOwnerBusinessUnit>${wrap('false')}</AlwaysMoveRecordToOwnerBusinessUnit>` +
  `<${LIMIT}>${wrap('7')}</${LIMIT}>`;

test('a setting counts whether written plainly, with CDATA, entities, space or attributes', () => {
  assert.deepEqual(read(root(settings())), SET);
  assert.deepEqual(read(root(settings((value) => `<![CDATA[${value}]]>`))), SET);
  assert.deepEqual(read(root(settings((value) => `&#${value.codePointAt(0)};${value.slice(1)}`))), SET);
  assert.deepEqual(read(root(settings((value) => `\n  ${value}\n`))), SET);
  assert.deepEqual(read(root(settings().replaceAll(/<(\w+)>/g, '<$1 kind="x">'))), SET);
});

test('a setting in a comment or in the text of another one switches nothing', () => {
  assert.deepEqual(read(root(`<!-- ${settings()} -->`)), DEFAULTS);
  assert.deepEqual(read(root(`<Note><![CDATA[${settings()}]]></Note>`)), DEFAULTS);
  assert.deepEqual(read(root(`${settings()}<!-- <EnableTDSEndpoint>true</EnableTDSEndpoint> -->`)), SET);
});

test('a text that cannot be read, or none, gives the defaults and no error', () => {
  const texts = [undefined, null, '', 'no xml', settings(), `<OrgSettings>${settings()}`, root(`${settings()} & `)];
  for (const text of [...texts, `<!DOCTYPE x>${root(settings())}`, `<Other>${settings()}</Other>`, 5])
    assert.deepEqual(read(text), DEFAULTS, String(text));
  assert.equal(organizationXmlSetting({ tables: {} }, 'EnableTDSEndpoint'), undefined);
});
