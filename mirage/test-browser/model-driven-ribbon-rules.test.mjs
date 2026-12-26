// @test-kind unproven: local classic ribbon lifecycle and rejection presentation, using an invented Solution.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { modelDrivenFixture } from '../test/model-driven-fixture.mjs';
import { sharedBrowser, appsOrigin } from './shared-browser.mjs';

const browser = sharedBrowser();
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const primary = '<CrmParameter Value="PrimaryControl"/>';
const selection = '<CrmParameter Value="SelectedControl"/><CrmParameter Value="SelectedControlSelectedItemIds"/>';
const resource = '$webresource:x_/rules.js';
const rule = (key, params) =>
  `<EnableRule Id="${key}"><CustomRule Library="${resource}" FunctionName="Rules.${key}">${params}</CustomRule></EnableRule>`;
const command = (key, params) => `<CommandDefinition Id="${key}"><EnableRules><EnableRule Id="${key}"/></EnableRules>
  <Actions><JavaScriptFunction Library="${resource}" FunctionName="Rules.act">${params}</JavaScriptFunction></Actions>
  </CommandDefinition>`;
const ribbon = `<RibbonDiffXml>
  <CustomActions>
    <CustomAction><CommandUIDefinition><Button Id="demo.Form.Check" Command="check" LabelText="Review record"/></CommandUIDefinition></CustomAction>
    <CustomAction><CommandUIDefinition><Button Id="demo.Form.Error" Command="error" LabelText="Rejected rule"/></CommandUIDefinition></CustomAction>
    <CustomAction><CommandUIDefinition><Button Id="demo.HomePageGrid.Rows" Command="rows" LabelText="Review selected"/></CommandUIDefinition></CustomAction>
  </CustomActions>
  <CommandDefinitions>${command('check', primary)}${command('error', primary)}${command('rows', selection)}</CommandDefinitions>
  <RuleDefinitions><EnableRules>${rule('check', primary)}${rule('error', primary)}${rule('rows', selection)}</EnableRules></RuleDefinitions>
</RibbonDiffXml>`;
const js = `var events = [];
var Rules = {
  check(form) {
    events.push('check:' + form.getAttribute('x_name').getValue());
    if (!this.initial) return new Promise(resolve => { this.initial = resolve; });
    return Promise.resolve(form.getAttribute('x_name').getValue() === 'Copper');
  },
  error(){ events.push('reject'); return Promise.reject(new Error('rejected')); },
  load(){ events.push('load'); },
  rows(control, ids) {
    events.push('rows:' + ids.length);
    return ids.length === 1 && control.getGrid().getSelectedRows().get(0).data.entity.getId() === '{' + ids[0] + '}';
  },
  act(context, ids) {
    if (ids) {
      events.push('selection:' + context.getGrid().getSelectedRows().get(0).data.entity.getPrimaryAttributeValue());
      context.refreshRibbon();
    } else {
      context.getAttribute('x_name').setValue('Reviewed');
      context.ui.refreshRibbon(true);
    }
  }
};`;

async function solution(t, trusted, commands = ribbon, library = js) {
  const initial = await modelDrivenFixture(t, { defer: true, modelDriven: { trustedExtensions: trusted } });
  const file = (name) => path.join(initial.solutionDir, name);
  const form = file('Entities/x_item/FormXml/main/item.xml');
  await fs.writeFile(
    form,
    (await fs.readFile(form, 'utf8')).replace(
      '</form>',
      '<events><event name="onload"><Handlers><Handler libraryName="x_/rules.js" functionName="Rules.load" enabled="true"/></Handlers></event></events></form>',
    ),
  );
  await fs.mkdir(file('WebResources'), { recursive: true });
  await fs.writeFile(file('WebResources/rules.js'), library);
  await fs.writeFile(
    file('WebResources/rules.js.data.xml'),
    '<WebResource><WebResourceId>bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb</WebResourceId><Name>x_/rules.js</Name><WebResourceType>3</WebResourceType><FileName>WebResources/rules.js</FileName></WebResource>',
  );
  await fs.writeFile(file('Entities/x_item/RibbonDiff.xml'), commands);
  const sim = await initial.start();
  const page = await browser.page(t, { viewport: { width: 2400, height: 1000 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const open = async (route) => {
    await page.goto(appsOrigin(sim, sim.url) + '/main.aspx?appname=x_example&etn=x_item&pagetype=' + route);
    await page.waitForFunction(() => document.documentElement.dataset.mirageAppState === 'ready');
  };
  return { page, open, errors };
}

test('form rules start before OnLoad, stale results cannot override refresh and grid actions see the selected row', async (t) => {
  const { page, open, errors } = await solution(t, true);
  await open('entityrecord&id=' + id);
  const button = page.getByRole('button', { name: 'Review record', exact: true });
  const rejected = page.getByRole('button', { name: 'Rejected rule', exact: true });
  assert.deepEqual(await page.evaluate(() => globalThis.events), ['check:Copper', 'reject', 'load']);
  assert.equal(await button.isDisabled(), true);
  assert.equal(await rejected.isVisible(), true);
  assert.equal(await rejected.isDisabled(), true);
  assert.match(await rejected.getAttribute('title'), /rejected/);
  await page.evaluate(() => globalThis.Xrm.Page.ui.refreshRibbon());
  await button.click();
  await page.evaluate(() => globalThis.Rules.initial(true));
  assert.deepEqual(await page.evaluate(() => globalThis.events), [
    'check:Copper',
    'reject',
    'load',
    'check:Copper',
    'reject',
    'check:Reviewed',
    'reject',
  ]);
  assert.equal(await page.locator('[data-solution-command="demo.Form.Check"]').isDisabled(), true);
  assert.equal(await button.isVisible(), false);
  await page.evaluate(() => {
    globalThis.Xrm.Page.getAttribute('x_name').setValue('Copper');
    globalThis.Xrm.Page.ui.refreshRibbon();
  });
  await button.waitFor();
  assert.equal(await button.isEnabled(), true);
  await open('entitylist');
  const selected = page.locator('[data-solution-command="demo.HomePageGrid.Rows"]');
  await page.waitForFunction(() => globalThis.events?.includes('rows:0'));
  assert.deepEqual(await page.evaluate(() => globalThis.events), ['rows:0']);
  assert.equal(await selected.isDisabled(), true);
  assert.equal(await selected.isVisible(), false);
  await page.getByRole('checkbox', { name: 'Select Copper', exact: true }).check();
  await selected.click();
  assert.deepEqual(await page.evaluate(() => globalThis.events), ['rows:0', 'rows:1', 'selection:Copper', 'rows:1']);
  assert.deepEqual(errors, []);
});

test('OnLoad rechecks built-in and display conditions without rerunning unchanged custom rules', async (t) => {
  const cases = [
    ['before', 'Copper'],
    ['late', 'Copper'],
    ['after', 'Changed'],
    ['disappears', null, 'Copper'],
    ['appears', null, 'Changed'],
    ['unchanged'],
  ];
  const valueRule = (value) => (value ? `<ValueRule Field="x_name" Value="${value}"/>` : '');
  const buttons = cases.map(([name]) => `<Button Id="demo.Form.${name}" Command="${name}" LabelText="${name}"/>`);
  const commands = cases.map(
    ([name, , display]) => `<CommandDefinition Id="${name}">
    <EnableRules><EnableRule Id="${name}"/></EnableRules>
    ${display ? `<DisplayRules><DisplayRule Id="${name}"/></DisplayRules>` : ''}
    <Actions><JavaScriptFunction Library="${resource}" FunctionName="Rules.act"/></Actions>
  </CommandDefinition>`,
  );
  const rules = cases.map(
    ([name, enable]) => `<EnableRule Id="${name}">${valueRule(enable)}
    <CustomRule Library="${resource}" FunctionName="Rules.allow"><StringParameter Value="${name}"/></CustomRule>
  </EnableRule>`,
  );
  const displays = cases.map(([name, , display]) =>
    display ? `<DisplayRule Id="${name}">${valueRule(display)}</DisplayRule>` : '',
  );
  const xml = `<RibbonDiffXml>${buttons.join('')}<CommandDefinitions>${commands.join('')}</CommandDefinitions>
    <RuleDefinitions><EnableRules>${rules.join('')}</EnableRules>
    <DisplayRules>${displays.join('')}</DisplayRules></RuleDefinitions></RibbonDiffXml>`;
  const source = `var events = [];
  var Rules = {
    load() { events.push('load'); Xrm.Page.getAttribute('x_name').setValue('Changed'); },
    allow(name) {
      events.push(name);
      if (name === 'late' || name === 'unchanged') return new Promise(resolve => { this[name] = resolve; });
      return true;
    },
    act() {}
  };`;
  const { page, open, errors } = await solution(t, true, xml, source);
  await open('entityrecord&id=' + id);
  const button = (name) => page.locator(`[data-solution-command="demo.Form.${name}"]`);
  assert.equal(await button('before').isDisabled(), true);
  assert.equal(await button('after').isEnabled(), true);
  assert.equal(await button('disappears').isVisible(), false);
  assert.equal(await button('appears').isVisible(), true);
  assert.equal(await button('appears').isEnabled(), true);
  assert.equal(await button('unchanged').isDisabled(), true);
  await page.evaluate(() => {
    globalThis.Rules.late(true);
    globalThis.Rules.unchanged(true);
  });
  assert.equal(await button('late').isDisabled(), true);
  assert.equal(await button('unchanged').isEnabled(), true);
  assert.deepEqual(await page.evaluate(() => globalThis.events), [
    'before',
    'late',
    'disappears',
    'unchanged',
    'load',
    'after',
    'appears',
  ]);
  assert.deepEqual(errors, []);
});

// @test-kind security: a command with a locally imported custom rule must not load its script without project trust.
test('an untrusted custom rule stays disabled without running the export', async (t) => {
  const { page, open, errors } = await solution(t, false);
  await open('entityrecord&id=' + id);
  const button = page.getByRole('button', { name: 'Review record', exact: true });
  assert.equal(await button.isDisabled(), true);
  assert.match(await button.getAttribute('title'), /Trust/);
  assert.equal(await page.evaluate(() => typeof globalThis.Rules), 'undefined');
  assert.deepEqual(errors, []);
});
