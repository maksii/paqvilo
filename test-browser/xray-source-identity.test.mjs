// @test-kind contract: X-ray source identity reports uncertain candidates with their complete authored provenance
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { xrayUi } from '../lense/xray-ui.mjs';
import { elementSourceHints, scriptSourceHints } from '../lense/element-provenance.mjs';
import { inspectRenderedPage } from '../lense/source-inspection.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

// Each test gets its own context on the shared browser; the root path serves the fixture and any other path a plain frame.
async function fixture(t, html, report = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  ownedFixture(t).add(() => context.close());
  const page = await context.newPage();
  await page.route('**/*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: new URL(route.request().url()).pathname === '/' ? html : '<!doctype html><p>Frame</p>',
    }),
  );
  const data = { origin: 'http://127.0.0.1:11111', token: 'invented-xray' };
  await page.goto(data.origin + '/');
  await page.evaluate(xrayUi, data);
  await page.evaluate(
    ({ data, report }) => {
      const api = document.getElementById('paqvilo-xray').__px;
      api.update(data, report);
      api.toggle(true);
    },
    { data, report },
  );
  const identify = (selector) =>
    page.evaluate((selector) => {
      const row = document.getElementById('paqvilo-xray').__px.identify(document.querySelector(selector));
      return {
        title: row.title,
        kind: row.kind,
        fieldContext: row.b.fields.map((field) => field.entity + '.' + field.name).join(','),
        fields: row.b.fields,
        forms: row.b.forms,
        native: row.b.native,
        lists: row.b.lists,
        views: row.b.views,
        grid: row.b.grid,
        matches: row.matches,
        evidence: row.evidence,
      };
    }, selector);
  return { page, identify, data };
}

// @test-kind contract: X-ray action feedback survives source refresh and clears when selecting another element
test('X-ray action feedback survives source refresh and clears when selecting another element', async (t) => {
  const { page } = await fixture(t, '<!doctype html><input id="first"><input id="second">');
  const feedback = 'Opened <invented>.xml in the editor';
  const observed = await page.evaluate((feedback) => {
    const host = document.getElementById('paqvilo-xray'),
      api = host.__px;
    const status = () => host.shadowRoot.querySelector('.status');
    api.select(document.getElementById('first'));
    api.status(feedback);
    api.refreshSelection('controlled-source-refresh');
    const afterRefresh = status().textContent,
      markup = status().innerHTML;
    api.select(document.getElementById('second'));
    return { afterRefresh, markup, afterNewSelection: status().textContent };
  }, feedback);
  assert.equal(observed.afterRefresh, feedback);
  assert.equal(observed.markup.includes('<invented>'), false, 'feedback stays text after the redraw');
  assert.equal(observed.afterNewSelection, '', 'another selection does not inherit the editor result');
});

// A page whose first input matches one exported template by its ID: its card lists the template as a source file
// (copied as a source reference) and as a markup match (copied as a file path), each with its rendered copy button.
const copyPage = '<!doctype html><input id="first"><input id="second">';
const copyReport = () => ({
  elementSources: hints('<input id="first">', 'one', { sourceFile: 'C:/invented/one.html' }),
});
// The clipboard is the test's: each write stays pending until the test settles it, so the order of events is the
// test's, and a write can be refused. The copy handler continues on the settled promise before anything the test
// chains on it later.
const controlClipboard = (page) =>
  page.evaluate(() => {
    const control = { writes: [], pending: null, fail: false };
    window.__clipboard = control;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText(text) {
          control.writes.push(text);
          control.pending = Promise.withResolvers();
          return control.pending.promise.then(() => {
            if (control.fail) throw new Error('denied');
          });
        },
      },
    });
  });
const settleCopy = (page) =>
  page.evaluate(async () => {
    const { pending } = window.__clipboard;
    pending.resolve();
    await pending.promise;
    // The handler's own reaction to the write ran first; one more turn lets its continuation write the status.
    await Promise.resolve();
  });
const status = (page) =>
  page.evaluate(() => document.getElementById('paqvilo-xray').shadowRoot.querySelector('.status').textContent);
const selectById = (page, id) =>
  page.evaluate((id) => document.getElementById('paqvilo-xray').__px.select(document.getElementById(id)), id);

// @test-kind contract: an X-ray copy result belongs to the selection its button was pressed for
test('a copy result that arrives after another element was picked does not label the new selection', async (t) => {
  const { page } = await fixture(t, copyPage, copyReport());
  const xray = page.locator('#paqvilo-xray');
  await controlClipboard(page);
  await selectById(page, 'first');
  const copySource = xray.getByRole('button', { name: /^Copy the source reference of / }).first();
  await copySource.click();
  await settleCopy(page);
  assert.equal(await status(page), 'Source reference copied');
  await selectById(page, 'second');
  assert.equal(await status(page), '');
  await selectById(page, 'first');
  await copySource.click();
  await selectById(page, 'second');
  await settleCopy(page);
  assert.equal(await status(page), '', 'the copy made for the first element does not label the second');
  assert.deepEqual(await page.evaluate(() => window.__clipboard.writes), ['one.html', 'one.html']);
});

// @test-kind contract: the X-ray copy result names what the button copied, a file path or a source reference
test('copying a source reference says a reference was copied, not a path', async (t) => {
  const { page } = await fixture(t, copyPage, copyReport());
  const xray = page.locator('#paqvilo-xray');
  await controlClipboard(page);
  await selectById(page, 'first');
  await xray.locator('[data-disclosure="static-candidates"] summary').click();
  const press = async (button) => {
    await page.evaluate(() => document.getElementById('paqvilo-xray').__px.status(''));
    await button.click();
    await settleCopy(page);
    return status(page);
  };
  const reference = xray.getByRole('button', { name: /^Copy the source reference of / }).first();
  const filePath = xray
    .locator('[data-disclosure="static-candidates"]')
    .getByRole('button', { name: /^Copy the file path of / });
  const results = [await press(reference), await press(filePath)];
  await page.evaluate(() => (window.__clipboard.fail = true));
  results.push(await press(reference), await press(filePath));
  // The panel's words: one message per kind of copy.
  assert.deepEqual(results, [
    'Source reference copied',
    'Path copied',
    'The browser did not allow copying',
    'The browser did not allow copying',
  ]);
  assert.deepEqual(await page.evaluate(() => window.__clipboard.writes), [
    'one.html',
    'C:/invented/one.html',
    'one.html',
    'C:/invented/one.html',
  ]);
});

const assertNoExact = (row, message) => {
  assert.notEqual(row.evidence.owner.status, 'exact', message);
  assert.notEqual(row.evidence.source.status, 'exact', message);
};
const assertSourceCandidate = (row, name, message) => {
  assertNoExact(row, message);
  assert.ok(
    row.matches.some((item) => item.name === name),
    name + ': retained static match',
  );
  assert.ok(
    row.evidence.source.refs.some((item) => item.name === name && item.status === 'candidate'),
    name + ': explicit source candidate',
  );
};
const assertComponentContext = (row, name) => {
  assert.ok(
    [
      row.evidence.owner.component,
      ...row.evidence.enclosing.map((item) => item.component),
      ...row.evidence.candidates.map((item) => item.component),
    ].some((item) => item?.name === name),
    name + ': component context',
  );
};
const assertFieldContext = (row, qualified) =>
  assert.deepEqual(
    row.fields.map((field) => field.entity + '.' + field.name),
    [qualified],
  );

const hints = (body, name, extra = {}) =>
  elementSourceHints(body, { name, kind: 'template', sourceFile: `/${name}.html`, ref: `${name}.html`, ...extra });

// @test-kind contract: framework classes stay possible matches while distinctive classes, tag-qualified ids and occurrence ancestry rank correctly
test('framework classes stay possible matches while distinctive classes, tag-qualified ids and occurrence ancestry rank correctly', async (t) => {
  const elementSources = [
    ...hints('<input class="form-control"><button class="close">x</button><input id="a">', 'one'),
    ...hints(
      '<input class="form-control"><button class="close special" id="a">x</button><div class="panel-x special-y"></div>',
      'two',
    ),
    ...hints(
      '<section id="s1"><h2 class="t">One</h2></section>\n<section id="s2"><h2 class="t">Two</h2></section>\n<section id="s3"><h2 class="t">Three</h2></section>',
      'repeated',
    ),
  ];
  const { identify } = await fixture(
    t,
    '<input class="form-control"><button class="close special" id="a">x</button><div class="panel-x special-y"></div><section id="s3"><h2 class="t">Three</h2></section>',
    { elementSources },
  );
  assertNoExact(await identify('input'));
  assertSourceCandidate(await identify('button'), 'two');
  assertSourceCandidate(await identify('.panel-x'), 'two');
  const repeat = await identify('h2');
  assertSourceCandidate(repeat, 'repeated');
  assert.equal(repeat.matches.find((row) => row.selector === 'h2.t').line, 3);
});

test('two forms with duplicate ids, composite controls and quick views retain their owning form', async (t) => {
  const field =
    '<div class="cell"><label for="name">Name</label><input id="name"></div><div class="cell"><input type="hidden" id="parentid"><input id="parentid_name"></div><div class="cell"><input type="hidden" id="date"><input id="date_datepicker_description"></div><iframe id="Q"></iframe>';
  const forms = ['A', 'B'].map((id) => ({
    id,
    name: 'Form ' + id,
    entity: 'item',
    kind: 'basic-form',
    formXml: { id: 'xml-' + id, name: 'XML ' + id },
  }));
  const report = {
    forms,
    columns: ['name', 'parentid', 'date'].map((name) => ({ entity: 'item', name })),
    nativeComponents: forms.map((form) => ({
      id: 'Q',
      name: 'Quick',
      kind: 'quickform',
      formId: form.id,
      owner: form.name + '.Q',
    })),
  };
  const { identify } = await fixture(
    t,
    `<div data-form-layout="{&quot;Id&quot;:&quot;A&quot;}">${field}</div><div data-form-layout="{&quot;Id&quot;:&quot;B&quot;}">${field}</div><input id="foo_name">`,
    report,
  );
  for (const selector of ['label', 'input#name', 'input#parentid_name', 'input#date_datepicker_description']) {
    const result = await identify(`[data-form-layout*=B] ${selector}`);
    assert.equal(result.forms[0].id, 'B');
    assert.equal(result.fields.length, 1);
  }
  const quick = await identify('[data-form-layout*=A] #Q');
  assert.equal(quick.native.length, 1);
  assert.equal(quick.native[0].formId, 'A');
  assert.deepEqual((await identify('#foo_name')).fields, []);
});

// @test-kind contract: selected duplicate labels refresh when their locally associated control binding changes
test('selected duplicate labels refresh when their locally associated control binding changes', async (t) => {
  const report = {
    forms: [
      { id: 'A', entity: 'item', name: 'A' },
      { id: 'B', entity: 'item', name: 'B' },
    ],
    columns: ['name', 'other'].map((name) => ({ entity: 'item', name })),
  };
  const { page } = await fixture(
    t,
    '<form data-form-layout="{&quot;Id&quot;:&quot;A&quot;}"><table class="section"><tbody><tr><td class="cell"><label for="name">First</label><input id="name"></td></tr></tbody></table></form><form data-form-layout="{&quot;Id&quot;:&quot;B&quot;}"><table class="section"><tbody><tr><td class="cell"><label for="name">Second</label><input id="name"></td></tr></tbody></table></form>',
    report,
  );
  await page.evaluate(() =>
    document.getElementById('paqvilo-xray').__px.select(document.querySelector('[data-form-layout*=B] label')),
  );
  const binding = page.locator(
    '#paqvilo-xray [data-evidence-role=owner], #paqvilo-xray [data-evidence-role=alternatives]',
  );
  await page.waitForFunction(
    () => document.getElementById('paqvilo-xray').__px.selection().evidence.owner.component?.field === 'name',
  );
  await page.locator('[data-form-layout*=B] input').evaluate((node) => node.setAttribute('data-attribute', 'other'));
  await page.waitForFunction(
    () => document.getElementById('paqvilo-xray').__px.selection().evidence.owner.component?.field === 'other',
  );
  assert.equal(await binding.getByText('name', { exact: true }).count(), 0);
});

test('transitive static includes keep shared selectors uncertain and weak evidence stays possible', async (t) => {
  const elementSources = [
    ...hints('<button class="owned">Go</button>', 'global'),
    ...hints('<button class="owned">Go</button>', 'nested').map((item) => ({
      ...item,
      includedBy: ['web-template:middle'],
    })),
    ...hints('<input class="form-control">', 'generic'),
  ];
  const report = {
    elementSources,
    webTemplates: [
      { id: 'main', includedBy: ['page-template:main'] },
      { id: 'middle', includedBy: ['web-template:main'] },
    ],
  };
  const { page, identify } = await fixture(t, '<button class="owned">Go</button><input class="form-control">', report);
  const found = await identify('button');
  assertNoExact(found);
  assert.ok(found.matches.every((item) => !item.strong));
  assert.ok(found.matches.some((item) => item.pageChain));
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.querySelector('input')));
  assert.match(await page.locator('#paqvilo-xray .content').innerText(), /Markup matches\s+\d+/);
});

test('snippet dependency chains retain exported usedBy reachability without naming a shared selector owner', async (t) => {
  const elementSources = [
    ...hints('<button class="owned">Go</button>', 'global'),
    ...hints('<button class="owned">Go</button>', 'nested').map((item) => ({
      ...item,
      usedBy: ['content-snippet:Middle'],
    })),
  ];
  const report = {
    elementSources,
    snippets: [
      { id: 'snippet-main', name: 'Main', usedBy: ['page'] },
      { id: 'snippet-middle', name: 'Middle', usedBy: ['content-snippet:Main'] },
    ],
  };
  const { identify } = await fixture(t, '<button class="owned">Go</button>', report);
  const found = await identify('button');
  assertNoExact(found);
  assert.ok(found.matches.every((item) => !item.strong));
  assert.ok(found.matches.some((item) => item.pageChain));
});

test('classic lists, fallback basic forms and modal iframe URLs resolve with a visible frame boundary', async (t) => {
  const list = '10000000-0000-4000-8000-000000000001',
    form = '20000000-0000-4000-8000-000000000001';
  const report = {
    page: { entityFormId: form },
    forms: [{ id: form, name: 'Modal form', entity: 'item' }],
    components: [{ kind: 'list', recordId: list, name: 'Classic list', entity: 'item' }],
  };
  const { page, identify } = await fixture(
    t,
    `<div id="EntityList${list}"><label>Filter</label></div><div id="EntityFormControl"><p>Access denied</p></div><iframe id="modal" src="/_portal/modal-form-template-path/site?entityformid=${form}"></iframe>`,
    report,
  );
  assertComponentContext(await identify('label'), 'Classic list');
  assert.equal((await identify('#EntityFormControl p')).forms[0].id, form);
  assert.equal((await identify('#modal')).forms[0].id, form);
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.getElementById('modal')));
  assert.match(
    await page.locator('#paqvilo-xray .content').innerText(),
    /Frame\. Click inside it to select its controls\./,
  );
});

// @test-kind contract: descent remembers the selected child, native controls are picked without focus or page actions, and idle X-ray does not poll
test('descent remembers the selected child, native controls are picked without focus or page actions, and idle X-ray does not poll', async (t) => {
  const { page } = await fixture(
    t,
    '<section id="outer"><div id="middle"><input id="picked"><select id="choice"><option>One</option></select></div></section><script>window.down=0;window.focuses=0;document.addEventListener("mousedown",()=>window.down++);document.addEventListener("focusin",event=>{if(event.target.matches("input,select"))window.focuses++});</script>',
  );
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.getElementById('picked')));
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('#paqvilo-xray .element-label').textContent(), 'input#picked');
  const rect = await page.locator('#choice').boundingBox();
  await page.mouse.click(rect.x + 5, rect.y + 5);
  assert.equal(await page.evaluate(() => window.down), 0);
  assert.equal(await page.evaluate(() => window.focuses), 0);
  assert.equal(await page.locator('#paqvilo-xray .element-label').textContent(), 'select#choice');
  await page.evaluate(() => {
    window.geometryReads = 0;
    const get = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      window.geometryReads++;
      return get.call(this);
    };
    // Track the frame and timer callbacks the page schedules from now on until they run or are cancelled.
    window.nativeFrame = window.requestAnimationFrame;
    window.nativeTimer = window.setTimeout;
    window.scheduled = new Set();
    for (const [schedule, cancel] of [
      ['requestAnimationFrame', 'cancelAnimationFrame'],
      ['setTimeout', 'clearTimeout'],
    ]) {
      const nativeSchedule = window[schedule],
        nativeCancel = window[cancel];
      window[schedule] = function (callback, ...rest) {
        const entry = {};
        entry.id = Reflect.apply(nativeSchedule, this, [
          function (...args) {
            window.scheduled.delete(entry);
            return typeof callback === 'function' ? Reflect.apply(callback, this, args) : undefined;
          },
          ...rest,
        ]);
        entry.cancel = nativeCancel;
        window.scheduled.add(entry);
        return entry.id;
      };
      window[cancel] = function (id) {
        for (const entry of window.scheduled)
          if (entry.id === id && entry.cancel === nativeCancel) window.scheduled.delete(entry);
        return Reflect.apply(nativeCancel, this, [id]);
      };
    }
  });
  // The pointer and layout work the click started has ended once a whole rendering frame (its resize observations
  // included) passes with no frame or timer callback left to run. A recurring poll through either never lets this
  // end, and the test's timeout reports it.
  await page.evaluate(async () => {
    do await new Promise((resolve) => window.nativeFrame.call(window, () => window.nativeFrame.call(window, resolve)));
    while (window.scheduled.size);
  });
  await page.evaluate(() => (window.geometryReads = 0));
  // No event marks a poll that never runs. A timer the page itself queues for longer than a one-second poll interval
  // runs after every earlier page timer of up to that interval, however slow the host: any such poll has read by then.
  await page.evaluate(() => new Promise((resolve) => window.nativeTimer.call(window, resolve, 1100)));
  assert.equal(await page.evaluate(() => window.geometryReads), 0);
});

// @test-kind contract: literal jQuery selectors contribute evidence while pseudo-only and bare tags do not
test('literal jQuery selectors contribute evidence while pseudo-only and bare tags do not', () => {
  const rows = scriptSourceHints(
    "$('#x');jQuery('.owned');document.querySelector(':enabled');document.querySelectorAll('input');",
    { sourceFile: '/script.js' },
  );
  assert.deepEqual(
    rows.map((row) => row.selector),
    ['#x', '.owned'],
  );
});

test('composite controls require local evidence, handle WebForms names, and never crash in a plain control wrapper', async (t) => {
  const report = {
    forms: [{ id: 'A', name: 'Form A', entity: 'item' }],
    columns: ['choice', 'parentid', 'date'].map((name) => ({ entity: 'item', name })),
  };
  const { identify } = await fixture(
    t,
    '<form data-form-layout="{&quot;Id&quot;:&quot;A&quot;}"><div class="control"><input id="parentid_name"></div><div class="cell"><span id="choice"><input id="choice_1" type="radio" name="ctl00$ContentContainer$choice"></span></div><div class="cell"><input type="hidden" id="date"><input id="date_timepicker_description"></div></form><div class="cell"><input id="parentid_name_unrelated"></div>',
    report,
  );
  assert.deepEqual((await identify('.control input')).fields, []);
  assert.equal((await identify('#choice_1')).fields[0].name, 'choice');
  assert.equal((await identify('#date_timepicker_description')).fields[0].name, 'date');
  assert.deepEqual((await identify('#parentid_name_unrelated')).fields, []);
});

test('grid table boundaries retain the native control owner and lookup modal metadata identifies its field', async (t) => {
  const forms = ['A', 'B'].map((id) => ({ id, name: 'Form ' + id, entity: 'parent' }));
  const report = {
    forms,
    views: [{ id: 'view', name: 'Children', entity: 'child' }],
    columns: [{ entity: 'parent', name: 'lookup' }],
    nativeComponents: forms.flatMap((form) => [
      { id: 'Q', name: 'Grid', kind: 'subgrid', formId: form.id, viewId: 'view' },
      { id: 'lookup', name: 'Lookup', kind: 'lookup', formId: form.id },
    ]),
  };
  const markup = (id) =>
    `<div data-form-layout="{&quot;Id&quot;:&quot;${id}&quot;}"><div id="Q"><div data-selected-view="view"><div role="dialog"><h2>Child modal</h2></div></div></div><div class="lookup-modal"><div data-lookup-datafieldname="lookup"><div role="dialog"><h3>Find record</h3></div></div></div></div>`;
  const { page, identify } = await fixture(t, markup('A') + markup('B'), report);
  const grid = await identify('[data-form-layout*=B] h2');
  assert.equal(grid.native.length, 1);
  assert.equal(grid.native[0].formId, 'B');
  assert.deepEqual(grid.forms, []);
  const lookup = await identify('[data-form-layout*=B] h3');
  assert.equal(lookup.fields[0].name, 'lookup');
  assert.equal(lookup.native.length, 1);
  assert.equal(lookup.native[0].formId, 'B');
  await page.locator('[data-form-layout*=B]').evaluate((node) => {
    node.id = 'layout-form';
    node.removeAttribute('data-form-layout');
    node.setAttribute('data-form-layout', JSON.stringify({ Id: 'B', EntityName: 'parent' }));
  });
  assert.equal((await identify('#layout-form h2')).native[0].formId, 'B');
});

// @test-kind contract: strong ancestor IDs beat shallow class guesses and duplicate IDs retain matching tag occurrences
test('strong ancestor IDs beat shallow class guesses and duplicate IDs retain matching tag occurrences', async (t) => {
  const elementSources = [
    ...hints('<section id="owned"><span></span></section>', 'owner'),
    ...hints('<span class="unrelated">x</span>', 'guess'),
    ...hints('<input id="branch">\n<button id="branch">Go</button>', 'branch'),
  ];
  const { page, identify } = await fixture(
    t,
    '<section id="owned"><span class="unrelated">Runtime</span></section><button id="branch">Go</button>',
    { elementSources },
  );
  const row = await identify('span');
  assertSourceCandidate(row, 'owner');
  assert.ok(row.matches.some((item) => item.name === 'guess'));
  const repeated = await identify('button');
  assertSourceCandidate(repeated, 'branch');
  assert.equal(repeated.matches[0].line, 2);
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.querySelector('span')));
  assert.match(await page.locator('#paqvilo-xray .content').innerText(), /owner/);
});

// @test-kind contract: details retain deeper unique evidence even when the same source has a nearer class match
test('details retain deeper unique evidence even when the same source has a nearer class match', async (t) => {
  const source = '<section id="region"><div><div><button class="distinctive">Go</button></div></div></section>';
  const { page } = await fixture(t, source, { elementSources: hints(source, 'Owner') });
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.querySelector('button')));
  await page.locator('#paqvilo-xray [data-disclosure=static-candidates] > summary').click();
  const content = await page.locator('#paqvilo-xray .content').innerText();
  assert.match(content, /#region/);
  assert.match(content, /button.distinctive/);
});

test('classic compact and idless list wrappers resolve only exported page or record identities', async (t) => {
  const id = '10000000-0000-4000-8000-000000000001',
    report = {
      page: { listId: id },
      components: [{ kind: 'list', recordId: id, name: 'Classic list', entity: 'item', viewIds: ['view'] }],
      views: [{ id: 'view', name: 'Item view', entity: 'item' }],
    };
  const { page, identify } = await fixture(
    t,
    `<div id="EntityListControl_${id.replaceAll('-', '')}"><label>Filter</label></div><div id="EntityListControl"><table><tr><th>Header</th></tr></table></div><div id="EntityListUnrelated"><p>Unknown</p></div>`,
    report,
  );
  assertComponentContext(await identify('label'), 'Classic list');
  assertComponentContext(await identify('th'), 'Classic list');
  assertNoExact(await identify('p'));
  assert.ok((await page.evaluate(inspectRenderedPage)).controls.some((row) => row.listId === id.replaceAll('-', '')));
});

// @test-kind contract: a thousand indexed sources retain late snippets, expose truncation and identify selected web files
test('a thousand indexed sources retain late snippets, expose truncation and identify selected web files', async (t) => {
  const elementSources = Array.from({ length: 1000 }, (_, index) =>
    hints(`<div id="snippet-${index}"></div>`, 'snippet-' + index),
  ).flat();
  const { page, identify } = await fixture(
    t,
    '<div id="snippet-900"></div><img id="asset" src="/logo.svg?ignored=value">',
    {
      elementSources,
      elementSourceLimits: { truncated: true },
      assets: [{ url: '/logo.svg', name: 'Logo', ref: 'logo.svg' }],
    },
  );
  assertSourceCandidate(await identify('#snippet-900'), 'snippet-900');
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.getElementById('asset')));
  const content = await page.locator('#paqvilo-xray .content').innerText();
  assert.match(content, /Linked file/);
  assert.match(content, /logo.svg/);
  assert.match(content, /Search limits/);
  assert.doesNotMatch(content, /ignored=value/);
});

// @test-kind contract: an element that loads a file a code component manifest declares names the component as owner and the file as its source
test('an element loading a declared code component file names the component and opens that file', async (t) => {
  const guid = '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e';
  const manifest = {
    id: 'ref-manifest',
    ref: 'controls/fx_Invented.Widget/ControlManifest.xml',
    componentKey: 'pcf:fx_invented.widget',
    relationship: 'definition',
    sourceRevision: 'rev-1',
    contentRevision: 'c-1',
  };
  const file = { ...manifest, id: 'ref-css', ref: 'controls/fx_Invented.Widget/css/widget.css', relationship: 'file' };
  const { identify } = await fixture(t, `<link id="sheet" rel="stylesheet" href="/_pcfwebresource/${guid}">`, {
    portalSources: [manifest, file],
    assets: [
      {
        name: 'fx_Invented.Widget/css/widget.css',
        url: '/_pcfwebresource/' + guid,
        kind: 'stylesheet',
        sourceFile: 'C:\\invented\\export\\controls\\fx_Invented.Widget\\css\\widget.css',
        evidence: 'pcf-declaration',
        componentKey: 'pcf:fx_invented.widget',
        schemaName: 'fx_Invented.Widget',
        resourceKind: 'css',
        resourcePath: 'css/widget.css',
        manifestFile: 'C:\\invented\\export\\controls\\fx_Invented.Widget\\ControlManifest.xml',
      },
    ],
  });
  const row = await identify('#sheet');
  assert.equal(row.evidence.owner.status, 'exact');
  assert.deepEqual(
    [row.evidence.owner.component.kind, row.evidence.owner.component.key, row.evidence.owner.component.name],
    ['pcf', 'pcf:fx_invented.widget', 'fx_Invented.Widget'],
  );
  assert.equal(row.evidence.source.refs[0]?.ref, file.ref, 'the loaded file leads the component files');
});

// @test-kind contract: the rendered-page reader keeps its first 300 same-origin files and says it stopped there
test('the rendered-page reader says when a page loads more than 300 of its own files', async (t) => {
  const images = (count) => Array.from({ length: count }, (_, index) => `<img src="/image-${index}.png">`).join('');
  const { page } = await fixture(t, '<!doctype html>' + images(300) + '<img src="http://other.invalid/foreign.png">');
  const exact = await page.evaluate(inspectRenderedPage);
  assert.deepEqual([exact.assets.length, exact.assetsTruncated], [300, undefined], 'a foreign file is not counted');
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<img src="/image-extra.png">'));
  const over = await page.evaluate(inspectRenderedPage);
  assert.deepEqual([over.assets.length, over.assetsTruncated], [300, true]);
});

// @test-kind contract: Web Animations started after enabling X-ray and element resizes move the selection outline, and disabling releases the animate hook
test('Web Animations started after enabling X-ray and element resizes move the selection outline, and disabling releases the animate hook', async (t) => {
  const { page } = await fixture(
    t,
    '<button id="moving" style="position:absolute;left:30px;top:200px;width:90px;height:30px">Move</button>',
  );
  await page.evaluate(() => {
    document.getElementById('paqvilo-xray').__px.select(document.getElementById('moving'));
    window.hookedAnimate = Element.prototype.animate;
  });
  // Outline geometry is compared inside the page so a missed repaint fails at the bounded wait instead of being slept past.
  const outlineMatches = (key) =>
    page.waitForFunction((key) => {
      const a = document.getElementById('moving').getBoundingClientRect(),
        m = document.getElementById('paqvilo-xray').shadowRoot.querySelector('.selected')?.getBoundingClientRect();
      return m && Math.abs(a[key] - m[key]) < 2;
    }, key);
  await page.evaluate(
    () =>
      document
        .getElementById('moving')
        .animate([{ transform: 'translateX(0px)' }, { transform: 'translateX(150px)' }], {
          duration: 350,
          fill: 'forwards',
        }).finished,
  );
  await outlineMatches('x');
  assert.ok((await page.evaluate(() => document.getElementById('moving').getBoundingClientRect().x)) > 170);
  await page.evaluate(() => (document.getElementById('moving').style.width = '170px'));
  await outlineMatches('width');
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.toggle(false));
  assert.equal(
    await page.evaluate(() => Element.prototype.animate === window.hookedAnimate),
    false,
    'disabling removes the temporary animate wrapper',
  );
});

// @test-kind contract: background outlines exclude descendants of clipped ancestors while manual selection remains available
test('background outlines exclude descendants of clipped ancestors while manual selection remains available', async (t) => {
  const { page } = await fixture(
    t,
    '<div style="position:absolute;clip:rect(0,0,0,0)"><input id="clipped" style="width:100px;height:30px"></div><input id="visible" style="position:absolute;left:200px;top:200px;width:100px;height:30px">',
  );
  const background = page.locator('#paqvilo-xray .mark:not(.hover):not(.selected)');
  await background.waitFor();
  // Initial pointer events may legitimately outline the document separately from background candidates.
  await page.mouse.move(0, 0);
  await page.locator('#paqvilo-xray .hover').waitFor();
  // Read the field and its current outlines in one step, so no paint falls between.
  const outlines = await page.evaluate(() => {
    const box = (node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    };
    const marks = document
      .getElementById('paqvilo-xray')
      .shadowRoot.querySelectorAll('.mark:not(.hover):not(.selected)');
    return { marks: Array.from(marks, box), visible: box(document.getElementById('visible')) };
  });
  assert.deepEqual(outlines.marks, [outlines.visible]);
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.getElementById('clipped')));
  await page.locator('#paqvilo-xray .selected').waitFor();
});

// @test-kind contract: source candidate display caps expose omitted matches instead of silently losing evidence
test('source candidate display caps expose omitted matches instead of silently losing evidence', async (t) => {
  const elementSources = Array.from({ length: 75 }, (_, index) =>
    hints('<button id="same">Go</button>', 'source-' + index),
  ).flat();
  const { page } = await fixture(t, '<button id="same">Go</button>', { elementSources });
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.getElementById('same')));
  // The count of what is not shown is the kit's count pill.
  assert.match(await page.locator('#paqvilo-xray .content').innerText(), /Search limits\s+15/);
  assert.equal(
    await page.locator('#paqvilo-xray [data-disclosure="evidence-limits"] .n').getAttribute('title'),
    'Not shown',
  );
});

test('X-ray details expose PCF bindings and Web API context with consistent toggles and Ctrl interaction', async (t) => {
  const report = {
    codeComponents: [
      {
        schemaName: 'fx.Widget',
        binding: 'declared-schema-name',
        ref: 'Widget.xml',
        resources: [{ name: 'script', ref: 'Widget.js' }],
        properties: [{ name: 'selection', 'of-type': 'SingleLine.Text', usage: 'input', required: 'true' }],
        parameters: {
          value: { kind: 'binding', column: 'title' },
          rows: { kind: 'dataset', viewId: 'view-current' },
          literal: { kind: 'literal', value: 'PRIVATE_PARAMETER_SENTINEL' },
        },
        datasets: [
          {
            name: 'rows',
            resolved: true,
            entity: 'fx_item',
            viewName: 'Active items',
            fields: [{ name: 'title' }],
            ref: 'View.xml',
          },
          {
            name: 'archive',
            resolved: true,
            entity: 'fx_item',
            viewName: 'Archived items',
            fields: [{ name: 'title' }, { name: 'date' }],
            ref: 'Archive.xml',
          },
        ],
      },
    ],
    apiReferences: [{ name: 'fx_items', entity: 'fx_item', ref: 'Entity.xml', evidence: 'observed-api-request' }],
    forms: [
      {
        id: 'F',
        entity: 'fx_item',
        name: 'Declared form',
        events: [
          {
            name: 'OnChange',
            attribute: 'title',
            active: false,
            handlers: [{ library: 'handler.js', functionName: 'handleTitle', enabled: false }],
          },
        ],
      },
    ],
    nativeComponents: [
      {
        id: 'action',
        name: 'Declared action',
        kind: 'webresource',
        formId: 'F',
        owner: 'Form.One',
        relationship: 'sample_parent_child',
        ref: 'Native.xml',
      },
    ],
  };
  const { page } = await fixture(
    t,
    '<form data-form-layout="{&quot;Id&quot;:&quot;F&quot;}"><div data-pcf-schema="fx.Widget"><button id="action" onclick="window.used=true" type="button">Use</button></div></form><p id="plain">Unrelated</p>',
    report,
  );
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.getElementById('action')));
  const xray = page.locator('#paqvilo-xray'),
    details = xray.getByRole('button', { name: 'Details', exact: true });
  assert.equal(await details.getAttribute('aria-pressed'), 'true');
  assert.equal(await xray.locator('.api-context').getAttribute('open'), null);
  await xray.locator('.api-context > summary').click();
  const text = await xray.locator('.content').textContent();
  for (const expected of [
    'fx.Widget',
    'Matched by schema name',
    'Widget.js',
    'Active items',
    'Archived items',
    '/_api/fx_items',
    'Requested by this page',
    'Column: title',
    'Dataset: view-current',
    'literal',
    'SingleLine.Text',
    'required',
    'Declared action',
    'sample_parent_child',
    'Native.xml',
    'OnChange · title (disabled)',
    '[disabled] handler.js: handleTitle',
  ])
    assert.ok(text.includes(expected), expected);
  const datasets = xray.locator('.pcf-context .binding .note');
  assert.deepEqual(await datasets.allTextContents(), [
    'fx_item · Active items · 1 column',
    'fx_item · Archived items · 2 columns',
  ]);
  assert.doesNotMatch(text, /PRIVATE_PARAMETER_SENTINEL/);
  assert.notEqual(await xray.locator('[data-inspection-evidence]').getAttribute('data-owner-status'), 'exact');
  await xray.getByRole('combobox', { name: 'Highlight layer' }).selectOption('data');
  await xray.locator('.mark[style*="--tone-component"]').first().waitFor();
  await details.click();
  assert.equal(await details.getAttribute('aria-pressed'), 'false');
  assert.equal(await xray.locator('.card').isVisible(), false);
  await details.click();
  assert.equal(await details.getAttribute('aria-pressed'), 'true');
  assert.equal(await xray.locator('.card').isVisible(), true);
  await page.keyboard.press('Control');
  // One label; pressed is inspecting, released is using the page.
  assert.equal(await xray.getByRole('button', { name: 'Inspect', exact: true }).getAttribute('aria-pressed'), 'false');
  await page.locator('#action').click();
  await page.keyboard.press('Control');
  assert.equal(await page.evaluate(() => window.used), true);
  assert.equal(await xray.getByRole('button', { name: 'Inspect', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.getElementById('plain')));
  assert.equal(await xray.locator('.pcf-context').count(), 1);
  assert.match(await xray.locator('.pcf-context').textContent(), /Page code components 1/);
});

test('native PCF selection requires a rendered host rather than a configured column alone', async (t) => {
  const report = {
    forms: [{ id: 'F', name: 'Form', entity: 'item' }],
    codeComponents: [
      {
        name: 'fx.Editor',
        schemaName: 'fx.Editor',
        binding: 'native-formxml',
        formId: 'F',
        field: 'title',
        entity: 'item',
        selectedDesktop: true,
        enablement: 'configured',
      },
    ],
  };
  const { page, identify } = await fixture(
    t,
    '<form data-form-layout="{&quot;Id&quot;:&quot;F&quot;}"><input id="title"></form>',
    report,
  );
  assert.equal((await identify('#title')).evidence.owner.status, 'unavailable');
  assert.deepEqual((await identify('#title')).matches, []);
  assert.deepEqual((await identify('#title')).fields, []);
  await page.evaluate(() => {
    // A code component host as the portal renders it: <column>_Container holding PcfControlConfig_<column>.
    const input = document.getElementById('title'),
      host = document.createElement('span'),
      config = document.createElement('span');
    host.id = 'title_Container';
    config.id = 'PcfControlConfig_title';
    config.setAttribute('data-pcf-control', '{}');
    config.setAttribute('pcf-controlcontext', JSON.stringify({ ControlId: 'title', ControlName: 'fx.Editor' }));
    input.before(host);
    host.append(config, input);
  });
  assert.notEqual((await identify('#title')).evidence.owner.status, 'exact');
  assert.ok((await identify('#title')).evidence.candidates.some((item) => item.component?.name === 'fx.Editor'));
});

// @test-kind contract: shared template coverage stays uncertain and contradictory IDs cannot hide a unique class match
test('shared template coverage stays uncertain and contradictory IDs cannot hide a unique class match', async (t) => {
  const elementSources = [
    ...hints('<div class="state">x</div>', 'subset'),
    ...['full1', 'full2', 'full3'].flatMap((name) => hints('<div class="state padded">x</div>', name)),
    ...hints('<button id="b" class="btn exit">Close</button>', 'wrong-id'),
    ...hints('<button id="{{ id }}" class="ui-btn custom">Close</button>', 'correct-classes'),
  ];
  const report = { elementSources, elementSourceFrequencies: { 'div.state': 1, 'div.state.padded': 3 } },
    { page, identify, data } = await fixture(
      t,
      '<div class="state padded">x</div><button id="b" class="ui-btn custom">Close</button>',
      report,
    );
  assertNoExact(await identify('div'));
  assertSourceCandidate(await identify('button'), 'correct-classes');
  await page.evaluate(
    ({ data, report }) =>
      document.getElementById('paqvilo-xray').__px.update(data, {
        ...report,
        elementSources: [
          ...report.elementSources,
          ...Array.from({ length: 90 }, (_, index) => ({
            selector: '.unmatched-' + index,
            kind: 'template',
            name: 'Unrelated',
          })),
        ],
      }),
    { data, report },
  );
  assertNoExact(await identify('div'));
  assertSourceCandidate(await identify('button'), 'correct-classes');
});

// @test-kind contract: a runtime notification class cannot promote an inactive template over a shared shell
test('a runtime notification class cannot promote an inactive template over a shared shell', async (t) => {
  const shell = '<div class="alert alert-info">Notice</div>';
  const inactive = '<div class="alert alert-info notification">Notice</div>';
  const elementSources = [
    ...hints(shell, 'Global shell', { includedBy: ['page-template:layout'] }),
    ...hints(inactive, 'Unrelated application wizard', { includedBy: ['web-template:layout'] }),
    ...hints('<button id="active-next" class="wizard-next">Next</button>', 'Active wizard'),
  ];
  const { page, identify } = await fixture(
    t,
    shell + '<button id="active-next" class="wizard-next" onclick="window.activated=true">Next</button>',
    {
      elementSources,
      webTemplates: [
        {
          id: 'layout',
          name: 'Invented layout',
          includedBy: ['page-template:layout'],
          source: "{% if false %}{% include 'Unrelated application wizard' %}{% endif %}",
        },
      ],
    },
  );
  await page.locator('.alert').evaluate((node) => node.classList.add('notification'));
  const found = await identify('.notification');
  assertNoExact(found);
  const depthZeroNames = found.matches.filter((item) => item.depth === 0).map((item) => item.name);
  assert.ok(depthZeroNames.includes('Global shell'));
  assert.ok(depthZeroNames.includes('Unrelated application wizard'));
  assert.ok(found.matches.filter((item) => item.depth === 0).every((item) => !item.strong));
  assertSourceCandidate(await identify('#active-next'), 'Active wizard');
  const rect = await page.locator('.notification').boundingBox();
  await page.evaluate(() =>
    document.getElementById('paqvilo-xray').__px.select(document.querySelector('.notification')),
  );
  const highlight = await page.locator('#paqvilo-xray .selected').boundingBox();
  assert.ok(highlight);
  for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(rect[key] - highlight[key]) <= 2, key);
  const button = await page.locator('#active-next').boundingBox();
  await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
  assert.equal(await page.evaluate(() => window.activated), undefined);
});

// @test-kind contract: source evidence and owned selection stay bounded for every authored case
for (const kind of ['template', 'snippet'])
  test(`current page markup keeps overlapping ${kind} selectors uncertain after runtime changes`, async (t) => {
    const shell = '<div class="alert alert-info">Notice</div>';
    const active = '<button id="active-next" class="wizard-next">Next</button>';
    const pageHints = hints(shell, 'Current page', { kind: 'page' });
    const { page, identify, data } = await fixture(
      t,
      shell + active.replace('>Next', ' onclick="window.activated=true">Next'),
      {},
    );
    for (const [label, markup] of [
      ['class', '<div class="alert alert-info notification">Notice</div>'],
      ['id', '<div id="notification" class="alert alert-info">Notice</div>'],
      ['attribute', '<div data-paqvilo-table="notification" class="alert alert-info">Notice</div>'],
    ]) {
      const report = {
        elementSources: [
          ...pageHints,
          ...hints(markup, 'Inactive source', { kind }),
          ...hints(active, 'Active wizard'),
        ],
      };
      await page.evaluate(
        ({ data, report, label }) => {
          const node = document.querySelector('.alert');
          node.className = 'alert alert-info';
          node.removeAttribute('id');
          node.removeAttribute('data-paqvilo-table');
          if (label === 'class') node.classList.add('notification');
          else if (label === 'id') node.id = 'notification';
          else node.dataset.paqviloTable = 'notification';
          document.getElementById('paqvilo-xray').__px.update(data, report);
        },
        { data, report, label },
      );
      const found = await identify('.alert');
      assertNoExact(found, label);
      assert.equal(found.matches.filter((item) => item.depth === 0).length, 2, label);
      assert.ok(
        found.matches.filter((item) => item.depth === 0).every((item) => !item.strong),
        label,
      );
      assertSourceCandidate(await identify('#active-next'), 'Active wizard', label);
      const rect = await page.locator('.alert').boundingBox();
      const highlight = await page.evaluate(() => {
        const host = document.getElementById('paqvilo-xray');
        host.__px.select(document.querySelector('.alert'));
        return host.shadowRoot.querySelector('.selected')?.getBoundingClientRect().toJSON();
      });
      assert.ok(highlight);
      for (const key of ['x', 'y', 'width', 'height'])
        assert.ok(Math.abs(rect[key] - highlight[key]) <= 2, `${label}: ${key}`);
      const text = await page.locator('#paqvilo-xray .content').innerText();
      assert.match(text, /Current page/);
      assert.match(text, /Inactive source/);
    }
    const button = await page.locator('#active-next').boundingBox();
    await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
    assert.equal(await page.evaluate(() => window.activated), undefined);
  });

// @test-kind contract: selection outlines exist before notification and retain their node across observer and animation paints
test('selection outlines exist before notification and retain their node across observer and animation paints', async (t) => {
  const { page } = await fixture(
    t,
    '<button id="moving" style="margin:100px" onclick="window.activated=true">Move</button>',
    {},
  );
  const result = await page.evaluate(async () => {
    const host = document.getElementById('paqvilo-xray'),
      node = document.getElementById('moving');
    let notifiedWithOutline = false;
    host.addEventListener('paqvilo-xray', (event) => {
      if (event.detail.action === 'selected') notifiedWithOutline = Boolean(host.shadowRoot.querySelector('.selected'));
    });
    host.__px.select(node);
    const outline = host.shadowRoot.querySelector('.selected');
    if (!outline) return { notifiedWithOutline, stable: false };
    node.classList.add('changed');
    const animation = node.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(100px)' }], {
      duration: 100,
      fill: 'forwards',
    });
    let stable = true;
    for (let frame = 0; frame < 8; frame++) {
      await new Promise(requestAnimationFrame);
      stable &&= outline.isConnected && host.shadowRoot.querySelector('.selected') === outline;
    }
    await animation.finished;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      notifiedWithOutline,
      stable,
      target: node.getBoundingClientRect().toJSON(),
      outline: outline.getBoundingClientRect().toJSON(),
    };
  });
  assert.equal(result.notifiedWithOutline, true);
  assert.equal(result.stable, true);
  for (const key of ['x', 'y', 'width', 'height'])
    assert.ok(Math.abs(result.target[key] - result.outline[key]) <= 2, key);
  const target = result.target;
  await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
  assert.equal(await page.evaluate(() => window.activated), undefined);
});

// @test-kind contract: repeated ID branches score the classes and source line of their matching occurrence
test('repeated ID branches score the classes and source line of their matching occurrence', async (t) => {
  const elementSources = hints(
    '<button id="branch" class="btn exit">One</button>\n<button id="branch" class="ui-btn custom">Two</button>',
    'Branches',
  );
  const { identify } = await fixture(t, '<button id="branch" class="ui-btn custom">Two</button>', { elementSources });
  const row = await identify('button');
  assertSourceCandidate(row, 'Branches');
  assert.equal(row.matches[0].line, 2);
  assert.equal(row.matches[0].strong, false, 'ranked static occurrence remains a candidate');
});

// @test-kind contract: shared selectors in separate records of one enhanced source retain both uncertain identities
test('shared selectors in separate records of one enhanced source retain both uncertain identities', async (t) => {
  const sources = ['one', 'two'].flatMap((recordId) =>
    hints('<div class="shared-notice">Notice</div>', recordId, {
      recordId,
      ref: 'shared.powerpagecomponent.xml',
      sourceFile: '/shared.powerpagecomponent.xml',
    }),
  );
  const { page, identify } = await fixture(t, '<div class="shared-notice">Notice</div>', { elementSources: sources });
  const found = await identify('.shared-notice');
  assertNoExact(found);
  assert.deepEqual(found.matches.map((item) => item.recordId).sort(), ['one', 'two']);
  assert.ok(found.matches.every((item) => !item.strong));
  await page.evaluate(() =>
    document.getElementById('paqvilo-xray').__px.select(document.querySelector('.shared-notice')),
  );
  const text = await page.locator('#paqvilo-xray .content').innerText();
  assert.match(text, /Markup matches\s+2/);
});

// @test-kind contract: framework-only evidence remains uncertain despite unique static include reachability
test('framework-only evidence remains uncertain despite unique static include reachability', async (t) => {
  const own = hints('<a class="btn btn-link">Go</a>', 'Page', { includedBy: ['page'] }),
    header = hints('<div class="container">Header</div>', 'Header');
  const { page, identify, data } = await fixture(t, '<div class="container"><a class="btn btn-link">Go</a></div>', {
    elementSources: [...header, ...own],
  });
  assertNoExact(await identify('a'));
  const pageCandidates = await identify('a');
  assert.ok(pageCandidates.matches.some((item) => item.name === 'Page'));
  assert.ok(pageCandidates.matches.every((item) => !item.strong));
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: { elementSources: [...own, ...hints('<a class="btn btn-link">Go</a>', 'Other', { includedBy: ['page'] })] },
  });
  assertNoExact(await identify('a'));
});

// @test-kind contract: framework-only matches count sibling sources and do not claim exact attribution
test('framework-only matches count sibling sources and do not claim exact attribution', async (t) => {
  const sources = Array.from({ length: 5 }, (_, i) =>
    hints('<button class="close">Close</button>', 'Close' + i, { includedBy: ['page'] }),
  ).flat();
  const { page, identify, data } = await fixture(
    t,
    '<button class="close">Close</button><button class="btn btn-default">Generated</button><div class="title"><span>Generated</span></div>',
    { elementSources: sources },
  );
  const closeCandidates = await identify('button.close');
  assertNoExact(closeCandidates);
  assert.deepEqual(
    closeCandidates.matches
      .filter((item) => item.depth === 0)
      .map((item) => item.name)
      .sort(),
    ['Close0', 'Close1', 'Close2', 'Close3', 'Close4'],
  );
  const elementSources = [
    ...hints('<button class="btn">A</button><button class="btn">B</button>', 'Subset', { includedBy: ['page'] }),
    ...['Full1', 'Full2'].flatMap((name) =>
      hints('<button class="btn btn-default">Go</button>', name, { includedBy: ['page'] }),
    ),
    ...Array.from({ length: 25 }, (_, i) =>
      hints('<div class="title">Title</div>', 'Title' + i, { includedBy: ['page'] }),
    ).flat(),
  ];
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: { elementSources },
  });
  const buttonCandidates = await identify('.btn.btn-default');
  const buttonNames = buttonCandidates.matches.filter((item) => item.depth === 0).map((item) => item.name);
  assert.ok(buttonNames.includes('Full1'));
  assert.ok(buttonNames.includes('Full2'));
  assert.ok(buttonCandidates.matches.every((item) => !item.strong));
  assertNoExact(await identify('.btn'));
  assertNoExact(await identify('span'));
});

// @test-kind contract: snippet modifier classes on the nearest container resolve shared descendants independently of page chains
test('snippet modifier classes on the nearest container resolve shared descendants independently of page chains', async (t) => {
  const source = (modifier) =>
    `<div class="alert ${modifier} notice-${modifier}"><div class="message">Notice</div><button class="close">Close</button></div>`;
  const elementSources = ['info', 'warning', 'danger', 'success', 'other'].flatMap((kind) =>
    hints(source('alert-' + kind), kind, { kind: 'snippet', usedBy: ['page'] }),
  );
  const { page, identify, data } = await fixture(t, source('alert-warning'), { elementSources });
  for (const selector of ['.alert', '.message', '.close'])
    assertSourceCandidate(await identify(selector), 'warning', selector);
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: { elementSources: elementSources.map((item) => ({ ...item, usedBy: ['unrelated'] })) },
  });
  for (const selector of ['.alert', '.message', '.close'])
    assertSourceCandidate(await identify(selector), 'warning', selector);
  await page.locator('.alert').evaluate((node) => node.classList.remove('alert-warning', 'notice-alert-warning'));
  for (const selector of ['.alert', '.message', '.close']) {
    const row = await identify(selector);
    assertNoExact(row, selector);
    assert.ok(row.matches.length > 0);
    assert.ok(row.matches.every((item) => !item.strong));
  }
});

test('date labels use their data-entity container even without an identified form', async (t) => {
  const { identify } = await fixture(
    t,
    '<div data-paqvilo-table="item"><div class="cell"><div><label id="c_label" for="c">Date</label></div><input type="hidden" class="datetime" id="c"><input id="c_datepicker_description"></div></div>',
    {
      columns: [
        { entity: 'item', name: 'c' },
        { entity: 'other', name: 'c' },
      ],
    },
  );
  for (const selector of ['label', '#c_datepicker_description']) assertFieldContext(await identify(selector), 'item.c');
});

test('date display controls and labels resolve only with a same-cell base input and form context', async (t) => {
  const { identify } = await fixture(
    t,
    '<form data-form-layout="{&quot;Id&quot;:&quot;F&quot;}"><div class="cell"><label for="c_datepicker_description">Date</label><input type="text" class="datetime" id="c" style="display:none"><input id="c_datepicker_description"></div></form><input id="foo_datepicker_description">',
    {
      forms: [{ id: 'F', name: 'Form', entity: 'item' }],
      columns: [
        { entity: 'item', name: 'c' },
        { entity: 'other', name: 'c' },
      ],
    },
  );
  for (const selector of ['label', '#c_datepicker_description'])
    assert.deepEqual(
      (await identify(selector)).fields.map((row) => row.entity + '.' + row.name),
      ['item.c'],
    );
  assert.deepEqual((await identify('#foo_datepicker_description')).fields, []);
});

test('idless list grids retain the sole referenced list and view; shared views stay ambiguous', async (t) => {
  const list = { kind: 'list', recordId: 'L', name: 'List', entity: 'item', viewIds: ['V'] },
    report = { components: [list], views: [{ id: 'V', name: 'View', entity: 'item' }] };
  const { page, identify, data } = await fixture(
    t,
    '<div class="entitylist entity-grid" data-selected-view="V"><label>Filter</label><table><tr><th>Header</th></tr></table></div>',
    report,
  );
  for (const selector of ['div', 'label', 'th']) {
    const row = await identify(selector);
    assert.equal(row.lists[0].name, 'List');
    assert.notEqual(row.evidence.owner.component?.kind, 'list');
    assert.equal(row.views[0].id, 'V');
    // The page references this one list and no other grid shows its view: the grid is that list's (B10).
    assert.ok(row.evidence.enclosing.some((item) => item.component?.name === 'List' && item.status === 'exact'));
  }
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.querySelector('th')));
  assert.match(await page.locator('#paqvilo-xray .content').innerText(), /Contained in/);
  await page.locator('.entitylist').evaluate((node) => (node.id = 'EntityListControl_l'));
  assert.ok(
    (await identify('th')).evidence.enclosing.some(
      (item) => item.component?.kind === 'list' && item.component.id === 'L' && item.status === 'exact',
    ),
  );
  await page.waitForFunction(() =>
    document
      .getElementById('paqvilo-xray')
      .shadowRoot.querySelector('.content')
      .querySelector('[data-evidence-role=enclosing]')
      ?.textContent.includes('List'),
  );
  await page.locator('.entitylist').evaluate((node) => node.removeAttribute('id'));
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: { ...report, components: [list, { ...list, recordId: 'L2', name: 'Second list' }] },
  });
  assert.deepEqual((await identify('th')).lists, []);
});

test('script-set frame form IDs resolve the whole export and selection emits shared identity in one-shot mode', async (t) => {
  const report = {
    forms: [],
    componentIndex: { forms: [{ id: 'F', name: 'Exported form', entity: 'item', pageReferenced: false }] },
  };
  const { page, identify } = await fixture(t, '<iframe id="frame"></iframe>', report);
  await page.locator('#frame').evaluate((node) => (node.src = '/f/?entityformid=F&token=not-collected'));
  assertComponentContext(await identify('#frame'), 'Exported form');
  await page.evaluate(() => {
    const api = document.getElementById('paqvilo-xray').__px;
    api.toggle(false);
    document.addEventListener('paqvilo-xray', (event) => {
      if (event.detail.action === 'selected') window.selectedIdentity = event.detail;
    });
    api.pickOnce();
    api.select(document.getElementById('frame'));
  });
  const result = await page.evaluate(() => ({
    identity: window.selectedIdentity.identity,
    once: window.selectedIdentity.oneShot,
    enabled: document.getElementById('paqvilo-xray').__px.enabled,
  }));
  assert.ok(
    result.identity.evidence.enclosing.some(
      (item) => item.component?.name === 'Exported form' && item.status === 'candidate',
    ),
  );
  assert.notEqual(result.identity.evidence.owner.status, 'exact');
  assert.equal(result.once, true);
  assert.equal(result.enabled, false);
  assert.doesNotMatch(JSON.stringify(result), /not-collected/);
});

test('explicit advanced-form and list IDs use export inventory without adding page-list inference', async (t) => {
  const componentIndex = {
    forms: [{ id: 'Wizard', name: 'Wizard', kind: 'advanced-form', pageReferenced: false }],
    lists: [{ id: 'L', kind: 'list', name: 'Exported list', entity: 'item', pageReferenced: false }],
  };
  const { identify } = await fixture(
    t,
    '<div id="WebFormControl_wizard"><h2>Wizard</h2></div><div id="EntityListControl_l"><label>List filter</label></div><div class="entitylist"><p>Unrelated grid</p></div>',
    { componentIndex },
  );
  assertComponentContext(await identify('h2'), 'Wizard');
  assertComponentContext(await identify('label'), 'Exported list');
  assert.deepEqual((await identify('p')).lists, []);
});

// @test-kind contract: viewport candidates survive early offscreen matches and limit notes appear only when reached
test('viewport candidates survive early offscreen matches and limit notes appear only when reached', async (t) => {
  const html =
    '<style>.off{position:absolute;top:2000px;width:10px;height:10px}.visible{display:inline-block;width:20px;height:20px;margin:3px}</style>' +
    '<i class="off"></i>'.repeat(1000) +
    '<i class="off" style="top:20px;visibility:hidden"></i>'.repeat(1000) +
    '<div>' +
    '<b class="visible"></b>'.repeat(20) +
    '</div>';
  const { page } = await fixture(t, html, {
    elementSources: [...hints('<i class="off"></i>', 'Off'), ...hints('<b class="visible"></b>', 'Visible')],
  });
  await page.waitForFunction(
    () => document.getElementById('paqvilo-xray').shadowRoot.querySelectorAll('.mark').length === 20,
  );
  // Limits are said for what is in view (E16): 2,000 matches outside the view leave nothing out of this one.
  assert.doesNotMatch(await page.locator('#paqvilo-xray .legend').innerText(), /800|250|not searched/);
  // More than 800 in view: the legend says so, specifically.
  await page.evaluate(() => {
    const box = document.createElement('div');
    box.innerHTML = '<b class="visible" style="width:6px;height:6px;margin:0"></b>'.repeat(900);
    document.body.prepend(box);
  });
  await page.waitForFunction(() =>
    document
      .getElementById('paqvilo-xray')
      .shadowRoot.querySelector('.legend')
      .textContent.includes('More than 800 elements in view: only 800 are searched for outlines'),
  );
  // Evidence is read for a bounded number of elements per frame: the drawing cap is reached once enough are read.
  await page.waitForFunction(() =>
    document
      .getElementById('paqvilo-xray')
      .shadowRoot.querySelector('.legend')
      .textContent.includes('Only 250 outlines are drawn in this view: scroll or zoom in for the rest'),
  );
  await page.evaluate(() => document.body.firstElementChild.remove());
  await page.waitForFunction(
    () =>
      !/More than 800|Only 250/.test(
        document.getElementById('paqvilo-xray').shadowRoot.querySelector('.legend').textContent,
      ),
  );
  assert.equal(await page.locator('#paqvilo-xray .mark').count(), 20);
});

// @test-kind contract: selected sources precede bounded secondary context and disclosure choices survive picks
test('selected sources precede bounded secondary context and disclosure choices survive picks', async (t) => {
  const { page } = await fixture(t, '<button id="one">One</button><button id="two">Two</button>', {
    elementSources: hints('<button id="one">One</button><button id="two">Two</button>', 'Selected source'),
    apiReferences: Array.from({ length: 1000 }, (_, index) => ({
      name: 'fx_table' + index,
      entity: 'table' + index,
      ref: 'api' + index + '.js',
    })),
    permissionRules: Array.from({ length: 1000 }, (_, index) => ({
      name: 'Rule' + index,
      entity: 'table0',
      ref: 'rule' + index + '.yml',
    })),
  });
  const pick = (id) =>
    page.evaluate((id) => document.getElementById('paqvilo-xray').__px.select(document.getElementById(id)), id);
  await pick('one');
  const context = page.locator('#paqvilo-xray .api-context');
  assert.equal(await context.getAttribute('open'), null);
  assert.equal(await context.locator('.binding').count(), 8);
  const ordering = await page.evaluate(() => {
    const content = document.getElementById('paqvilo-xray').shadowRoot.querySelector('.content');
    return content.innerHTML.indexOf('data-inspection-evidence') < content.innerHTML.indexOf('api-context');
  });
  assert.equal(ordering, true);
  await context.locator('summary').click();
  await pick('two');
  assert.equal(await context.getAttribute('open'), '');
  await context.locator('summary').click();
  await pick('one');
  assert.equal(await context.getAttribute('open'), null);
  await context.locator('summary').click();
  await context.locator('[data-context="api"]').getByText('Next', { exact: true }).click();
  assert.match(await context.innerText(), /fx_table8/);
  assert.doesNotMatch(await context.innerText(), /\/_api\/fx_table0\b/);
  await pick('two');
  assert.match(await context.innerText(), /fx_table8/, 'Paging survives an ordinary new selection');
  assert.equal(await context.locator('.binding').count(), 8, 'A thousand contexts do not expand the card DOM');
  assert.equal(await page.locator('#paqvilo-xray .content').evaluate((node) => node.scrollTop), 0);
});

test('declared custom-grid columns keep exact grid contexts without invoking data getters', async (t) => {
  const { page, identify } = await fixture(
    t,
    '<table id="first" data-paqvilo-table="item"><thead><tr><th>Hidden</th><th id="header">Title</th></tr></thead><tbody><tr><td id="first-cell"><b>Rendered</b></td></tr></tbody></table>' +
      '<table id="second" data-paqvilo-table="other"><tr><td id="second-cell" data-paqvilo-column="demo_name">Other</td></tr></table>' +
      '<table><tr><td id="unbound" data-paqvilo-column="demo_name">Unknown</td></tr></table>',
    {
      columns: [
        { entity: 'item', name: 'demo_name' },
        { entity: 'other', name: 'demo_name' },
      ],
    },
  );
  await page.evaluate(() => {
    const cell = document.getElementById('first-cell');
    cell._DT_CellIndex = { row: 99, column: 1 };
    const config = {
      nTable: document.getElementById('first'),
      aoColumns: [{ sName: 'hidden' }, { sName: 'demo_name', nTh: document.getElementById('header') }],
    };
    for (const object of [config, ...config.aoColumns]) {
      for (const key of ['aoData', 'mData', 'mRender', 'data'])
        Object.defineProperty(object, key, {
          get() {
            throw new Error('Business data getter invoked');
          },
        });
    }
    window.jQuery = { fn: { dataTable: { settings: [config] } } };
  });
  for (const selector of ['#first-cell', '#first-cell b', '#header'])
    assertFieldContext(await identify(selector), 'item.demo_name');
  assertFieldContext(await identify('#second-cell'), 'other.demo_name');
  assertNoExact(await identify('#unbound'));
  await page.locator('#second-cell').evaluate((node) => node.setAttribute('data-paqvilo-column', 'unknown_name'));
  assert.equal((await identify('#second-cell')).grid.name, 'unknown_name');
  assert.notEqual((await identify('#second-cell')).evidence.source.status, 'exact');
  assert.deepEqual((await identify('#second-cell')).fields, []);
});

// @test-kind contract: same-origin frame shortcuts activate while off, survive navigation and stop after disposal
test('same-origin frame shortcuts activate while off, survive navigation and stop after disposal', async (t) => {
  const { page } = await fixture(t, '<input id="main"><iframe src="/first"></iframe>', {});
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.toggle(false));
  const frame = page.frames().find((frame) => frame.parentFrame());
  await frame.evaluate(() => (document.body.innerHTML = '<input id="field"><textarea></textarea>'));
  await frame.locator('#field').press('Alt+Shift+X');
  assert.equal(await page.evaluate(() => document.getElementById('paqvilo-xray').__px.enabled), true);
  // X-ray watches a navigated frame document from the frame element's load event (capture). This later bubble
  // listener runs after it, so the frame added below is seen by X-ray, which then watches it from its first document.
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        document.getElementById('paqvilo-xray').__px.toggle(false);
        const embedding = document.querySelector('iframe');
        embedding.addEventListener('load', resolve, { once: true });
        embedding.src = '/second';
      }),
  );
  await page.waitForFunction(
    () =>
      document.querySelector('iframe').contentDocument.URL.endsWith('/second') &&
      document.querySelector('iframe').contentDocument.body,
  );
  await frame.evaluate(() => (document.body.innerHTML = '<iframe src="/nested"></iframe>'));
  await page.waitForFunction(() =>
    document.querySelector('iframe').contentDocument.querySelector('iframe')?.contentDocument?.URL.endsWith('/nested'),
  );
  const nested = page.frames().find((frame) => frame.url().endsWith('/nested'));
  await nested.waitForLoadState('domcontentloaded');
  await nested.evaluate(() => (document.body.innerHTML = '<div contenteditable="true" id="editable"></div>'));
  await nested.locator('#editable').press('Alt+Shift+X');
  assert.equal(await page.evaluate(() => document.getElementById('paqvilo-xray').__px.enabled), true);
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.dispose());
  assert.equal(
    await nested.evaluate(() => {
      const event = new KeyboardEvent('keydown', {
        code: 'KeyX',
        altKey: true,
        shiftKey: true,
        cancelable: true,
        bubbles: true,
      });
      document.getElementById('editable').dispatchEvent(event);
      return event.defaultPrevented;
    }),
    false,
  );
});

test('dynamic modal and quick-view frame identities merge complete export sources and disambiguate repeated fields', async (t) => {
  const { page } = await fixture(
    t,
    '<input id="demo_code"><iframe id="modal" src="/modal?EntityFormId=F&recordid=private"></iframe><iframe id="quick" src="/quick?formid=Q&entityname=OTHER"></iframe>',
    {
      forms: [{ id: 'F', entity: 'item', name: 'Partial referenced form' }],
      componentIndex: {
        forms: [
          {
            id: 'F',
            entity: 'item',
            name: 'Modal',
            formXml: { id: 'XML', ref: 'Modal.FormXml.xml', name: 'Modal XML' },
          },
          { id: 'Q', entity: 'other', name: 'Quick', kind: 'FormXml', ref: 'Quick.FormXml.xml' },
        ],
      },
      columns: [
        { entity: 'item', name: 'demo_code' },
        { entity: 'other', name: 'demo_code' },
      ],
    },
  );
  const inspect = (id) =>
    page.evaluate((id) => {
      const target = document.getElementById(id).contentDocument;
      target.body.innerHTML = '<div id="EntityFormControl"><input id="demo_code"></div>';
      const api = document.getElementById('paqvilo-xray').__px;
      const row = api.identify(target.querySelector('input'));
      api.select(target.querySelector('input'));
      return {
        fieldContext: row.b.fields.map((field) => field.entity + '.' + field.name).join(','),
        forms: row.b.forms,
        conflict: row.b.conflict,
        html: document.getElementById('paqvilo-xray').shadowRoot.querySelector('.content').innerHTML,
      };
    }, id);
  const modal = await inspect('modal');
  assert.equal(modal.fieldContext, 'item.demo_code');
  assert.equal(modal.forms[0].formXml.id, 'XML');
  assert.match(modal.html, /Modal.FormXml.xml/);
  assert.doesNotMatch(modal.html, /private/);
  assert.equal((await inspect('quick')).fieldContext, 'other.demo_code');
  await page.evaluate(() =>
    document.getElementById('quick').contentDocument.querySelector('input').setAttribute('data-paqvilo-table', 'item'),
  );
  const conflict = await page.evaluate(
    () =>
      document
        .getElementById('paqvilo-xray')
        .__px.identify(document.getElementById('quick').contentDocument.querySelector('input')).b.conflict,
  );
  assert.equal(conflict, true);
});

test('rich-text attribute hosts preserve field and form provenance through repeated nested editor IDs', async (t) => {
  const { page, identify, data } = await fixture(
    t,
    '<form id="EntityFormControl_f"><div id="demo_notes_Container"><div id="demo_notes_ControlView"><iframe id="designer-one"></iframe></div></div><div id="demo_summary_Container"><iframe id="designer-two"></iframe></div></form><div id="demo_notes_Container"><iframe id="unbound-editor"></iframe></div>',
    {
      forms: [{ id: 'F', name: 'Native form', entity: 'item', formXml: { id: 'XML', ref: 'Form.xml' } }],
      columns: [
        { entity: 'item', name: 'demo_notes', ref: 'Notes.xml' },
        { entity: 'item', name: 'demo_summary', ref: 'Summary.xml' },
      ],
    },
  );
  assertFieldContext(await identify('#demo_notes_ControlView'), 'item.demo_notes');
  assertFieldContext(await identify('#demo_summary_Container'), 'item.demo_summary');
  const result = await page.evaluate(() => {
    const api = document.getElementById('paqvilo-xray').__px;
    return ['designer-one', 'designer-two', 'unbound-editor'].map((id) => {
      const doc = document.getElementById(id).contentDocument;
      doc.body.innerHTML = '<iframe id="internal"></iframe>';
      const inner = doc.querySelector('iframe').contentDocument;
      inner.body.id = 'editor';
      inner.body.contentEditable = 'true';
      const row = api.identify(inner.body);
      return {
        fieldContext: row.b.fields.map((field) => field.entity + '.' + field.name).join(','),
        fields: row.b.fields,
        form: row.b.forms[0]?.id,
      };
    });
  });
  assert.equal(result[0].fieldContext, 'item.demo_notes');
  assert.equal(result[1].fieldContext, 'item.demo_summary');
  assert.equal(result[0].form, 'F');
  assert.deepEqual(result[2].fields, []);
  await page.evaluate(
    ({ data }) => document.getElementById('paqvilo-xray').__px.update(data, { forms: [], columns: [] }),
    { data },
  );
  assert.deepEqual((await identify('#demo_notes_ControlView')).fields, []);
});

test('grid clones require explicit binding and redraws, reordering and nested grids retain separate declarations', async (t) => {
  const { page, identify } = await fixture(
    t,
    '<table id="original" data-paqvilo-table="item"><tr><td id="outer" data-paqvilo-column="demo_name"><table data-paqvilo-table="other"><tr><td id="inner" data-paqvilo-column="demo_name">Inner</td></tr></table></td></tr></table>' +
      '<table id="clone" data-paqvilo-grid="original"><tr><th id="cloned" data-dt-column="1">Cloned</th></tr></table>',
    {
      columns: [
        { entity: 'item', name: 'demo_name' },
        { entity: 'other', name: 'demo_name' },
      ],
    },
  );
  await page.evaluate(
    () =>
      (window.jQuery = {
        fn: {
          dataTable: {
            settings: [
              {
                nTable: document.getElementById('original'),
                aoColumns: [{ sName: 'hidden_name' }, { sName: 'demo_name' }],
              },
            ],
          },
        },
      }),
  );
  assertFieldContext(await identify('#cloned'), 'item.demo_name');
  assertFieldContext(await identify('#inner'), 'other.demo_name');
  await page.locator('#clone').evaluate((node) => node.removeAttribute('data-paqvilo-grid'));
  assert.deepEqual((await identify('#cloned')).fields, []);
  await page
    .locator('#inner')
    .evaluate((node) => (node.outerHTML = '<td id="inner" data-paqvilo-column="demo_name">Redrawn</td>'));
  assertFieldContext(await identify('#inner'), 'other.demo_name');
});

// @test-kind contract: current frame navigation supersedes stale src declarations while explicit DOM ownership stays independent
test('current frame navigation supersedes stale src declarations while explicit DOM ownership stays independent', async (t) => {
  const { page, identify } = await fixture(t, '<iframe id="frame" src="/form?entityformid=F"></iframe>', {
    componentIndex: {
      forms: [
        { id: 'F', name: 'First', entity: 'item', formXml: { id: 'XML' } },
        { id: 'S', name: 'Second', entity: 'other' },
      ],
    },
    columns: [
      { entity: 'item', name: 'demo_code' },
      { entity: 'other', name: 'demo_code' },
    ],
  });
  assertComponentContext(await identify('#frame'), 'First');
  await page.evaluate(() => {
    const doc = document.getElementById('frame').contentDocument;
    doc.defaultView.history.replaceState(null, '', '/form?entityformid=S&entityname=OTHER');
    doc.body.innerHTML = '<div id="EntityFormControl"><input id="demo_code"></div>';
  });
  assertComponentContext(await identify('#frame'), 'Second');
  await page.locator('#frame').evaluate((node) => node.setAttribute('data-form-layout', JSON.stringify({ Id: 'F' })));
  const explicitFrame = await identify('#frame');
  assert.equal(
    explicitFrame.evidence.owner.status,
    'exact',
    'the current explicit DOM identifier is independent of URL navigation hints',
  );
  assert.equal(explicitFrame.evidence.owner.component.id, 'F');
  assert.ok(explicitFrame.evidence.facts.some((fact) => fact.id === 'legacy-context-conflict'));
  await page.locator('#frame').evaluate((node) => {
    node.removeAttribute('data-form-layout');
    node.contentDocument.defaultView.history.replaceState(null, '', '/form');
  });
  assert.deepEqual((await identify('#frame')).forms, [], 'an old src is not current form evidence after navigation');
});

test('rich-text editor internal column-like IDs cannot replace host attribution above discovery bounds', async (t) => {
  const { page } = await fixture(
    t,
    '<div style="height:1px">' +
      '<i></i>'.repeat(900) +
      '</div><form data-form-layout="{&quot;Id&quot;:&quot;F&quot;}"><div id="demo_notes_Container"><iframe id="designer"></iframe></div></form>',
    {
      forms: [{ id: 'F', name: 'Native form', entity: 'item' }],
      columns: [
        { entity: 'item', name: 'demo_notes' },
        { entity: 'item', name: 'editor' },
      ],
      elementSources: hints('<i></i>', 'Repeated'),
    },
  );
  const result = await page.evaluate(() => {
    const doc = document.getElementById('designer').contentDocument;
    doc.body.innerHTML = '<textarea id="editor" disabled></textarea>';
    const api = document.getElementById('paqvilo-xray').__px;
    const before = api.identify(doc.querySelector('textarea'));
    doc.querySelector('textarea').setAttribute('data-attribute', 'editor');
    const conflicting = api.identify(doc.querySelector('textarea'));
    return {
      fieldContext: before.b.fields.map((field) => field.entity + '.' + field.name).join(','),
      conflict: conflicting.b.conflict,
    };
  });
  assert.equal(result.fieldContext, 'item.demo_notes');
  assert.equal(result.conflict, true);
});

// @test-kind contract: frame shortcuts discover late open-shadow frames while off and restore realm hooks on disposal
test('frame shortcuts discover late open-shadow frames while off and restore realm hooks on disposal', async (t) => {
  const { page } = await fixture(t, '<div id="root-host"></div><iframe id="outer" src="/outer"></iframe>', {});
  const result = await page.evaluate(async () => {
    const api = document.getElementById('paqvilo-xray').__px;
    api.toggle(false);
    const topHook = Element.prototype.attachShadow;
    const parentDoc = document.getElementById('outer').contentDocument;
    const frameHook = parentDoc.defaultView.Element.prototype.attachShadow;
    const embedding = parentDoc.createElement('div');
    parentDoc.body.append(embedding);
    const root = embedding.attachShadow({ mode: 'open' });
    // X-ray learns of the frame from its own mutation observer. Observers are notified in the order they were created,
    // so this later one runs once X-ray has seen the frame.
    const seen = new Promise((resolve) => new MutationObserver(resolve).observe(root, { childList: true }));
    root.innerHTML = '<iframe></iframe>';
    await seen;
    const doc = root.querySelector('iframe').contentDocument;
    doc.body.innerHTML = '<input id="field">';
    const typing = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', cancelable: true, bubbles: true });
    doc.querySelector('input').dispatchEvent(typing);
    const event = new KeyboardEvent('keydown', {
      code: 'KeyX',
      altKey: true,
      shiftKey: true,
      cancelable: true,
      bubbles: true,
    });
    doc.querySelector('input').dispatchEvent(event);
    const enabled = api.enabled;
    api.dispose();
    return {
      enabled,
      typingPrevented: typing.defaultPrevented,
      intercepted: event.defaultPrevented,
      restored: Element.prototype.attachShadow !== topHook,
      frameRestored: parentDoc.defaultView.Element.prototype.attachShadow !== frameHook,
    };
  });
  assert.deepEqual(result, {
    enabled: true,
    typingPrevented: false,
    intercepted: true,
    restored: true,
    frameRestored: true,
  });
});

// @test-kind contract: contradictory frame URL declarations remain context disagreement without ownership or other query collection
test('contradictory frame URL declarations remain context disagreement without ownership or other query collection', async (t) => {
  const { page, identify } = await fixture(
    t,
    '<iframe id="frame" src="/quick?formid=Q&amp;entityname=item&amp;etn=other&amp;recordid=private"></iframe>',
    {
      componentIndex: {
        forms: [
          { id: 'Q', name: 'Quick', entity: 'item' },
          { id: 'S', name: 'Second', entity: 'item' },
        ],
      },
      columns: [{ entity: 'item', name: 'demo_code' }],
    },
  );
  for (const query of [
    'formid=Q&entityname=item&etn=other',
    'formid=Q&entityname=item&ENTITYNAME=other',
    'formid=Q&formid=S&entityname=item',
  ]) {
    await page.evaluate(
      (query) =>
        document
          .getElementById('frame')
          .contentDocument.defaultView.history.replaceState(null, '', '/quick?' + query + '&recordid=private'),
      query,
    );
    const identity = await identify('#frame');
    assert.equal(identity.evidence.owner.status, 'unavailable', query + ': URL parameters do not establish ownership');
    assert.ok(
      identity.evidence.facts.some((fact) => fact.id === 'legacy-context-conflict'),
      query,
    );
    const rendered = await page.evaluate(inspectRenderedPage);
    assert.equal(rendered.controls.find((row) => row.id === 'frame').definitionConflict, true);
    assert.doesNotMatch(JSON.stringify(rendered), /private/);
  }
});

test('an independently identified inner form prevents its outer rich-text host from taking column ownership', async (t) => {
  const { page } = await fixture(
    t,
    '<form data-form-layout="{&quot;Id&quot;:&quot;F&quot;}"><div id="demo_notes_Container"><iframe id="inner" src="/form?formid=Q"></iframe></div></form>',
    {
      componentIndex: {
        forms: [
          { id: 'F', name: 'Outer', entity: 'item' },
          { id: 'Q', name: 'Inner', entity: 'other' },
        ],
      },
      columns: [
        { entity: 'item', name: 'demo_notes' },
        { entity: 'other', name: 'demo_notes' },
        { entity: 'other', name: 'demo_code' },
      ],
    },
  );
  const result = await page.evaluate(() => {
    const doc = document.getElementById('inner').contentDocument;
    doc.body.innerHTML = '<div id="EntityFormControl"><input id="demo_code"></div>';
    const row = document.getElementById('paqvilo-xray').__px.identify(doc.querySelector('input'));
    return {
      fieldContext: row.b.fields.map((field) => field.entity + '.' + field.name).join(','),
      forms: row.b.forms.map((form) => form.id),
    };
  });
  assert.deepEqual(result, { fieldContext: 'other.demo_code', forms: ['Q'] });
});

test('duplicate clone binding IDs never silently select one grid configuration', async (t) => {
  const { page, identify } = await fixture(
    t,
    '<table id="duplicate" data-paqvilo-table="item"></table><div id="duplicate"></div><table data-paqvilo-grid="duplicate"><tr><th id="header" data-dt-column="0">Header</th></tr></table>',
    {
      columns: [{ entity: 'item', name: 'demo_name' }],
    },
  );
  await page.evaluate(
    () =>
      (window.DataTable = {
        settings: [{ nTable: document.querySelector('table'), aoColumns: [{ sName: 'demo_name' }] }],
      }),
  );
  assert.deepEqual((await identify('#header')).fields, []);
});

test('basic-form and FormXml URL aliases retain candidate context while repeated parameters retain disagreement', async (t) => {
  const { page, identify } = await fixture(
    t,
    '<iframe id="frame" src="/form?formid=XML&amp;entityformid=F&amp;entityname=ITEM"></iframe>',
    {
      componentIndex: {
        forms: [
          { id: 'F', name: 'Basic form', entity: 'item', formXml: { id: 'XML', ref: 'Form.xml' } },
          { id: 'XML', name: 'System form', entity: 'item', kind: 'FormXml' },
        ],
      },
      columns: [{ entity: 'item', name: 'demo_code' }],
    },
  );
  assertComponentContext(await identify('#frame'), 'Basic form');
  const field = await page.evaluate(() => {
    const doc = document.getElementById('frame').contentDocument;
    doc.body.innerHTML = '<div id="EntityFormControl"><input id="demo_code"></div>';
    const row = document.getElementById('paqvilo-xray').__px.identify(doc.querySelector('input'));
    return {
      fieldContext: row.b.fields.map((field) => field.entity + '.' + field.name).join(','),
      forms: row.b.forms.map((form) => form.id),
      conflict: row.b.conflict,
    };
  });
  assert.deepEqual(field, { fieldContext: 'item.demo_code', forms: ['F'], conflict: false });
  await page.evaluate(() =>
    document
      .getElementById('frame')
      .contentDocument.defaultView.history.replaceState(null, '', '/form?formid=F&formid=XML'),
  );
  const repeated = await identify('#frame');
  assert.equal(repeated.evidence.owner.status, 'unavailable');
  assert.ok(repeated.evidence.facts.some((fact) => fact.id === 'legacy-context-conflict'));
  await page.evaluate(() =>
    document
      .getElementById('frame')
      .contentDocument.defaultView.history.replaceState(null, '', '/form?entityformid=F&formid=Missing'),
  );
  const unknownAlias = await identify('#frame');
  assert.equal(unknownAlias.evidence.owner.status, 'unavailable');
  assert.ok(unknownAlias.evidence.facts.some((fact) => fact.id === 'legacy-context-conflict'));
  await page.evaluate(() =>
    document
      .getElementById('frame')
      .contentDocument.defaultView.history.replaceState(null, '', '/form?entityformid=F&entityformid=f&formid=Missing'),
  );
  const rendered = await page.evaluate(inspectRenderedPage);
  assert.deepEqual(
    rendered.controls.find((row) => row.id === 'frame').definitionAliasCandidates.map((id) => id.toLowerCase()),
    ['f', 'missing'],
  );
});

test('serialized selected fields follow the independently exact column when legacy frame hints disagree', async (t) => {
  const { page } = await fixture(t, '<iframe id="frame" src="/quick?entityname=item&amp;etn=other"></iframe>', {
    forms: [{ id: 'F', name: 'Current form', entity: 'item' }],
    columns: [
      { entity: 'item', name: 'demo_code' },
      { entity: 'other', name: 'demo_code' },
    ],
  });
  const identity = await page.evaluate(() => {
    const inputDocument = document.getElementById('frame').contentDocument;
    inputDocument.body.innerHTML =
      '<form data-form-layout="{&quot;Id&quot;:&quot;F&quot;}" data-paqvilo-table="item"><table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="demo_code"><input id="demo_code"></div></td></tr></tbody></table></form>';
    const tools = document.getElementById('paqvilo-xray').__px;
    const node = inputDocument.querySelector('input');
    const observed = tools.identify(node);
    tools.select(node);
    return { legacyConflict: observed.b.conflict, legacyFields: observed.b.fields, selected: tools.selection() };
  });
  assert.equal(identity.legacyConflict, true);
  assert.deepEqual(identity.legacyFields, []);
  assert.equal(identity.selected.evidence.owner.status, 'exact');
  assert.equal(identity.selected.evidence.owner.component.key, 'column:item:demo_code');
  assert.deepEqual(
    identity.selected.fields.map((field) => field.entity + '.' + field.name),
    ['item.demo_code'],
  );
});

// @test-kind contract: the hover summary and the card describe an element with only a likely file the same way
test('an element with only a likely source file is described the same way on hover and in the card', async (t) => {
  const { page, identify } = await fixture(
    t,
    '<!doctype html><header class="site-head"><a id="nav" href="#">Projects</a></header>',
    { elementSources: hints('<header class="site-head"><a href="#">Projects</a></header>', 'shell') },
  );
  const row = await identify('#nav');
  assert.equal(row.evidence.owner.status, 'unavailable');
  assert.ok(row.evidence.source.refs.some((ref) => ref.status === 'candidate'));
  assert.equal(row.kind, 'Likely source file');
  const link = await page.locator('#nav').boundingBox();
  await page.mouse.move(link.x + 5, link.y + link.height / 2, { steps: 2 });
  const tip = page.locator('#paqvilo-xray .tip');
  await tip.waitFor();
  // One header format: the file that names the element, then its tag.
  assert.match(await tip.innerText(), /^Likely source file\s+shell · a\s+shell\.html$/);
  await page.mouse.click(link.x + 5, link.y + link.height / 2);
  assert.equal(await page.locator('#paqvilo-xray .card .eyebrow').innerText(), 'Likely source file');
  assert.equal(
    await page.locator('#paqvilo-xray [data-evidence-role=source] .ie-state').first().getAttribute('data-status'),
    'candidate',
  );
});

// @test-kind contract: X-ray's header follows Parent and Child, the page's mode is visible, counts are pills and only templates of this page are candidates
test('the header follows Parent and Child, Interact is visible, counts are pills and only this page’s templates are candidates', async (t) => {
  const elementSources = [
    // The page's own template renders the shell; another page's template merely shares its class.
    ...hints('<section class="hero"><div class="copy"><h2>Title</h2></div></section>', 'Home template'),
    ...hints('<section class="hero"><p>Elsewhere</p></section>', 'Other page template'),
  ];
  const { page, identify } = await fixture(
    t,
    '<!doctype html><section class="hero"><div class="copy"><h2 id="title">Title</h2></div></section>',
    { elementSources, webTemplates: [{ name: 'Home template', ref: 'Home template.html' }] },
  );
  const xray = page.locator('#paqvilo-xray');
  const names = (await identify('#title')).matches.map((item) => item.name);
  assert.ok(names.includes('Home template'), JSON.stringify(names));
  assert.ok(!names.includes('Other page template'), 'a template this page does not render is no candidate');
  const title = () => xray.locator('.cardhead .title').innerText();
  await page.evaluate(() => document.getElementById('paqvilo-xray').__px.select(document.getElementById('title')));
  assert.equal(await title(), 'Home template · h2');
  await xray.locator('[data-action=parent]').click();
  assert.equal(await title(), 'Home template · div');
  await xray.locator('[data-action=parent]').click();
  assert.equal(await title(), 'Home template · section');
  await xray.locator('[data-action=child]').click();
  assert.equal(await title(), 'Home template · div');
  // The count of a group is the kit's count pill.
  assert.match(
    await xray.locator('[data-disclosure="static-candidates"] > summary').innerHTML(),
    /Markup matches <span class="n dimn">\d+<\/span>/,
  );
  // Tapping Ctrl hands the page back: the toolbar says so in its live status, and the outlines dim.
  const state = xray.locator('.mode-state');
  assert.equal(await state.getAttribute('role'), 'status');
  assert.equal(await state.innerText(), 'Tap Ctrl to use the page');
  await page.keyboard.press('Control');
  assert.equal(await state.innerText(), 'Using the page · tap Ctrl to inspect');
  assert.equal(await xray.locator('.marks').evaluate((node) => getComputedStyle(node).opacity), '0.35');
  assert.equal(await xray.locator('[data-action=mode]').innerText(), 'Inspect');
  await page.keyboard.press('Control');
  assert.equal(await state.innerText(), 'Tap Ctrl to use the page');
});
