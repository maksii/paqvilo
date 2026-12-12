// @test-kind contract: X-ray ownership and source evidence for rendered forms, lists, modals and quick views on invented loopback fixtures.
import { ownedFixture } from '../mirage/testing/owned-fixture.mjs';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../mirage/lib/browser-launch.mjs';
import { xrayUi } from '../lense/xray-ui.mjs';
import { inspectRenderedPage } from '../lense/source-inspection.mjs';
import { navigateFrame } from './helpers/frame-navigation.mjs';

let browser;
before(async () => {
  browser = await chromium.launch(browserLaunchOptions({ headless: true }));
});
after(() => browser?.close());

const forms = [
  { id: 'basic-a', name: 'First basic form', entity: 'x_first', formXml: { id: 'layout-a', name: 'First layout' } },
  { id: 'basic-b', name: 'Second basic form', entity: 'x_second', formXml: { id: 'layout-b', name: 'Second layout' } },
];
const columns = ['x_first', 'x_second'].flatMap((entity) =>
  ['x_title', 'x_notes', 'x_summary', 'editor'].map((name) => ({ entity, name })),
);
const sourceRefs = columns.map(({ entity, name }) => ({
  id: entity + ':' + name,
  key: entity + ':' + name,
  componentKey: 'column:' + entity + ':' + name,
  kind: 'column',
  ref: 'invented/' + entity + '.xml',
  sourceRevision: 'feedback-1',
  contentRevision: 'invented-current-bytes',
  relationship: 'definition',
}));
async function fixture(t, html) {
  const context = await browser.newContext();
  ownedFixture(t).add(() => context.close());
  await context.route('http://127.0.0.1:11942/**', (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({
      contentType: 'text/html',
      body: url.pathname === '/' ? html : '<!doctype html><body></body>',
    });
  });
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:11942/');
  const data = { origin: 'http://127.0.0.1:11942', token: 'invented-feedback', sourceRevision: 'feedback-1' };
  const report = { componentIndex: { forms }, columns, sourceRefs };
  await page.evaluate(xrayUi, data);
  await page.evaluate(
    ({ data, report }) => {
      const api = document.getElementById('paqvilo-xray').__px;
      api.update(data, report);
      api.toggle(true);
    },
    { data, report },
  );
  const inspect = (locator) =>
    locator.evaluate(
      (node) => node.ownerDocument.defaultView.top.document.getElementById('paqvilo-xray').__px.identify(node).evidence,
    );
  return { page, inspect, data, report };
}
const exactColumn = (evidence, entity, name) => {
  assert.equal(evidence.owner.status, 'exact');
  assert.equal(evidence.owner.component.key, `column:${entity}:${name}`);
  assert.equal(evidence.source.status, 'exact');
  assert.equal(evidence.source.refs[0].ref, `invented/${entity}.xml`);
};

test('advanced-form editor hosts follow the rendered step table and layout across step replacement', async (t) => {
  const { page, inspect, data, report } = await fixture(
    t,
    '<div id="WebFormControl_wizard"><span data-form-layout></span><div id="x_notes_ControlView"><iframe id="advanced-editor" src="/advanced-editor"></iframe></div></div>',
  );
  const wizard = {
    id: 'wizard',
    kind: 'advanced-form',
    configuredEntities: ['x_first', 'x_second'],
    formLayouts: [
      { id: 'layout-a', entity: 'x_first', name: 'First layout' },
      { id: 'layout-b', entity: 'x_second', name: 'Second layout' },
    ],
  };
  await page.evaluate(
    ({ data, report, wizard }) =>
      document.getElementById('paqvilo-xray').__px.update(data, { ...report, componentIndex: { forms: [wizard] } }),
    { data, report, wizard },
  );
  const editor = page.frameLocator('#advanced-editor').locator('body');
  await editor.evaluate((node) => {
    node.contentEditable = 'true';
    Object.defineProperty(node, 'innerHTML', {
      get() {
        throw Error('No editor values');
      },
    });
  });
  for (const [id, entity] of [
    ['layout-a', 'x_first'],
    ['layout-b', 'x_second'],
    ['00000000-0000-0000-0000-000000000000', 'x_second'],
  ]) {
    await page
      .locator('[data-form-layout]')
      .evaluate((node, layout) => node.setAttribute('data-form-layout', JSON.stringify(layout)), {
        Id: id,
        EntityName: entity,
      });
    const evidence = await inspect(editor);
    exactColumn(evidence, entity, 'x_notes');
    assert.ok(
      evidence.enclosing.some((row) => row.component?.key === 'advanced-form:wizard' && row.status === 'exact'),
    );
    if (id === 'layout-b') assert.ok(evidence.enclosing.some((row) => row.component?.key === 'form:layout-b'));
    // The portal renders a step's layout with the empty GUID; the step form is then the only one on that table.
    if (id.startsWith('0000'))
      assert.ok(
        evidence.enclosing.some((row) => row.component?.key === 'form:layout-b'),
        'An empty ID joins the only step layout on the rendered table',
      );
  }
  await page
    .locator('[data-form-layout]')
    .evaluate((node) =>
      node.setAttribute('data-form-layout', JSON.stringify({ Id: 'layout-a', EntityName: 'x_second' })),
    );
  assert.equal((await inspect(editor)).owner.status, 'conflicting');
});

test('native generic modal layouts join only their rendered list or subgrid action and reject stale hints', async (t) => {
  const modalPath = '/_portal/modal-form-template-path/invented';
  const modal = (kind, id) =>
    `<section class="modal-form modal-form-${kind}"><iframe id="${id}" data-page="${modalPath}" src="${modalPath}"></iframe></section>`;
  const { page, inspect, data, report } = await fixture(
    t,
    `<div id="EntityListControl_first"><div class="entity-grid" data-selected-view="view-one">${modal('insert', 'create')}${modal('edit', 'edit')}${modal('details', 'details')}</div></div>` +
      `<div id="EntityListControl_second"><div class="entity-grid" data-selected-view="view-two">${modal('edit', 'second')}</div></div>` +
      `<div data-form-layout="{&quot;Id&quot;:&quot;basic-a&quot;}"><div id="ChildRows" class="subgrid"><div class="entity-grid">${modal('edit', 'subgrid')}</div></div></div>`,
  );
  const targets = ['create', 'edit', 'details', 'other'].map((id) => ({
    id,
    name: id,
    kind: 'basic-form',
    entity: 'x_first',
    formXml: { id: 'xml-' + id, name: id + ' layout' },
  }));
  const actions = ['Create', 'Edit', 'Details'].map((name) => ({
    name: name + 'Action',
    formId: name.toLowerCase(),
    targetType: 0,
  }));
  const updated = {
    ...report,
    componentIndex: {
      forms: [...forms, ...targets],
      lists: [
        { id: 'first', entity: 'x_first', viewIds: ['view-one'], actions },
        { id: 'second', entity: 'x_first', viewIds: ['view-two'], actions: [{ name: 'EditAction', formId: 'other' }] },
      ],
    },
    nativeComponents: [
      {
        kind: 'subgrid',
        id: 'ChildRows',
        formId: 'basic-a',
        entity: 'x_first',
        actions: [{ name: 'EditAction', formId: 'other' }],
      },
    ],
  };
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: updated,
  });
  const populate = async (id, entity = 'x_first') =>
    page.locator('#' + id).evaluate((frame, entity) => {
      const doc = frame.contentDocument;
      doc.body.innerHTML =
        '<div id="EntityFormControl"><div id="EntityFormPanel"><div id="EntityFormControl_EntityFormView"><span data-form-layout></span><table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table></div></div></div>';
      doc
        .querySelector('[data-form-layout]')
        .setAttribute(
          'data-form-layout',
          JSON.stringify({ Id: '00000000-0000-0000-0000-000000000000', EntityName: entity }),
        );
      Object.defineProperty(doc.querySelector('input'), 'value', {
        get() {
          throw Error('Field values must not be read');
        },
      });
    }, entity);
  const field = (id) => page.frameLocator('#' + id).locator('#x_title');
  for (const [id, target] of [
    ['create', 'create'],
    ['edit', 'edit'],
    ['details', 'details'],
    ['second', 'other'],
    ['subgrid', 'other'],
  ]) {
    await populate(id);
    const evidence = await inspect(field(id));
    exactColumn(evidence, 'x_first', 'x_title');
    assert.ok(evidence.enclosing.some((row) => row.component?.id === target && row.status === 'exact'));
    assert.ok(evidence.enclosing.some((row) => row.component?.id === 'xml-' + target));
  }
  // Definition hints can only veto this structural join, including the basic/system-form alias.
  for (const query of ['?entityformid=edit&formid=xml-edit', '?entityformid=other', '?entityname=x_second']) {
    await page
      .locator('#edit')
      .evaluate((frame, url) => frame.contentWindow.history.replaceState(null, '', url), modalPath + query);
    const evidence = await inspect(field('edit'));
    assert.equal(evidence.owner.status, query.includes('xml-edit') ? 'exact' : 'conflicting');
  }
  await navigateFrame(page, '#edit', modalPath);
  await populate('edit');
  exactColumn(await inspect(field('edit')), 'x_first', 'x_title');
  await page
    .locator('#EntityListControl_first > .entity-grid')
    .evaluate((node) => node.setAttribute('data-selected-view', 'view-two'));
  assert.notEqual(
    (await inspect(field('edit'))).owner.status,
    'exact',
    'A rendered view contradicting its list cannot prove modal ownership',
  );
  await page
    .locator('#EntityListControl_first > .entity-grid')
    .evaluate((node) => node.setAttribute('data-selected-view', 'view-one'));
  // Moving the frame element reloads it from its address. Until that commits the element holds a blank, already
  // complete document, so the reload is awaited as a navigation whose listener exists before the move.
  const reloaded = page.waitForEvent('framenavigated', {
    predicate: (frame) => frame.url() === new URL(modalPath, page.url()).href,
  });
  await page.locator('#ChildRows').evaluate((node) => {
    const grid = node.querySelector('.entity-grid');
    node.classList.add('entity-grid');
    node.replaceChildren(...grid.childNodes);
  });
  await (await reloaded).waitForLoadState('load');
  await populate('subgrid');
  exactColumn(await inspect(field('subgrid')), 'x_first', 'x_title');
  await populate('edit', 'x_second');
  assert.equal((await inspect(field('edit'))).owner.status, 'conflicting');
  await populate('edit');
  for (const mode of ['missing', 'duplicate', 'ambiguous-list']) {
    const changed = structuredClone(updated);
    if (mode === 'missing')
      changed.componentIndex.forms = changed.componentIndex.forms.filter((form) => form.id !== 'edit');
    if (mode === 'duplicate') changed.componentIndex.lists[0].actions.push({ name: 'EditAction', formId: 'other' });
    if (mode === 'ambiguous-list') {
      await page.locator('#EntityListControl_first').evaluate((node) => node.removeAttribute('id'));
      changed.componentIndex.lists[1].viewIds = ['view-one'];
    }
    await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
      data,
      report: changed,
    });
    const evidence = await inspect(field('edit'));
    assert.notEqual(evidence.owner.status, 'exact', mode);
    assert.ok(
      evidence.enclosing.some((row) => row.component?.entity === 'x_first' && row.component.kind === 'table'),
      mode,
    );
    if (mode !== 'missing')
      assert.ok(
        evidence.enclosing.some((row) => row.component?.id === 'edit' && row.status === 'candidate'),
        mode,
      );
  }
  assert.doesNotMatch(JSON.stringify(await inspect(field('edit'))), /recordid|Field values must not/);
});

test('view-only modal placements are exact only for a page-referenced list and otherwise surface table-filtered action forms', async (t) => {
  const modalPath = '/_portal/modal-form-template-path/invented';
  const { page, inspect, data, report } = await fixture(
    t,
    '<div class="entity-grid" data-selected-view="shared-view">' +
      `<section class="modal-form modal-form-edit"><iframe id="edit" data-page="${modalPath}" src="${modalPath}"></iframe></section>` +
      `<section class="modal-form"><iframe id="unclassed" data-page="${modalPath}" src="${modalPath}"></iframe></section>` +
      `<section class="modal-form modal-form-insert modal-form-edit"><iframe id="both" data-page="${modalPath}" src="${modalPath}"></iframe></section>` +
      '</div>',
  );
  const target = (id, entity) => ({ id, name: id, kind: 'basic-form', entity, formXml: { id: 'xml-' + id } });
  const index = {
    forms: [
      ...forms,
      target('create', 'x_first'),
      target('edit', 'x_first'),
      target('details', 'x_first'),
      target('other-table', 'x_second'),
    ],
    lists: [
      {
        id: 'exported',
        entity: 'x_first',
        viewIds: ['shared-view'],
        actions: [
          { name: 'CreateAction', formId: 'create' },
          { name: 'EditAction', formId: 'edit' },
          { name: 'DetailsAction', formId: 'details' },
          { name: 'CreateAction', formId: 'other-table' },
        ],
      },
    ],
  };
  const update = (components) =>
    page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
      data,
      report: { ...report, componentIndex: index, components },
    });
  for (const id of ['edit', 'unclassed', 'both'])
    await page.locator('#' + id).evaluate((frame) => {
      frame.contentDocument.body.innerHTML =
        '<div id="EntityFormControl"><div id="EntityFormPanel"><div id="EntityFormControl_EntityFormView"><span data-form-layout></span><table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table></div></div></div>';
      frame.contentDocument
        .querySelector('[data-form-layout]')
        .setAttribute(
          'data-form-layout',
          JSON.stringify({ Id: '00000000-0000-0000-0000-000000000000', EntityName: 'x_first' }),
        );
    });
  const field = (id) => page.frameLocator('#' + id).locator('#x_title');
  const candidates = (evidence) =>
    evidence.enclosing
      .filter((row) => row.component?.kind === 'basic-form' && row.status === 'candidate')
      .map((row) => row.component.id)
      .sort();
  // An exported list that this page does not reference shares the rendered view.
  await update([]);
  const unreferenced = await inspect(field('edit'));
  assert.notEqual(unreferenced.owner.status, 'exact', 'a shared view alone cannot prove the opener');
  assert.ok(!unreferenced.enclosing.some((row) => row.component?.id === 'edit' && row.status === 'exact'));
  assert.deepEqual(candidates(unreferenced), ['edit']);
  assert.ok(
    unreferenced.enclosing.some((row) => row.component?.kind === 'table' && row.component.entity === 'x_first'),
  );
  // Without exactly one action kind, the declared action forms of the modal's kinds (all kinds when
  // it names none) on the layout table are candidate context.
  for (const id of ['unclassed', 'both']) {
    const evidence = await inspect(field(id));
    assert.notEqual(evidence.owner.status, 'exact', id);
    assert.deepEqual(candidates(evidence), id === 'both' ? ['create', 'edit'] : ['create', 'details', 'edit'], id);
  }
  // The page references the list: its rendered view and single edit action are exact.
  await update([{ kind: 'list', recordId: 'exported', name: 'Exported', entity: 'x_first' }]);
  const referenced = await inspect(field('edit'));
  exactColumn(referenced, 'x_first', 'x_title');
  assert.ok(referenced.enclosing.some((row) => row.component?.id === 'edit' && row.status === 'exact'));
  assert.notEqual((await inspect(field('unclassed'))).owner.status, 'exact');
});

test('crowded native pages keep picked native fields and unknown elements ahead of bounded context while the card avoids each pick', async (t) => {
  const names = Array.from({ length: 240 }, (_, index) => 'x_field' + index);
  const { page, inspect, data, report } = await fixture(
    t,
    '<div id="EntityFormControl_basica"><div id="EntityFormControl_basica_EntityFormView" style="display:grid;grid-template-columns:repeat(6,1fr);gap:4px">' +
      names
        .map(
          (name) => `<div class="control" data-logical-name="${name}"><input id="${name}" aria-label="${name}"></div>`,
        )
        .join('') +
      '</div></div>' +
      Array.from(
        { length: 240 },
        (_, index) => `<invented-widget id="unknown${index}">Unknown ${index}</invented-widget>`,
      ).join(''),
  );
  const crowded = {
    ...report,
    columns: [...report.columns, ...names.map((name) => ({ entity: 'x_first', name }))],
    sourceRefs: [
      ...report.sourceRefs,
      ...names.map((name) => ({
        id: 'x_first:' + name,
        key: 'x_first:' + name,
        componentKey: 'column:x_first:' + name,
        kind: 'column',
        ref: 'invented/x_first.xml',
        sourceRevision: 'feedback-1',
        contentRevision: 'invented-current-bytes',
        relationship: 'definition',
      })),
    ],
    apiReferences: Array.from({ length: 300 }, (_, index) => ({
      name: 'x_firsts' + index,
      entity: 'x_first',
      ref: 'invented/api' + index + '.js',
    })),
    permissionRules: Array.from({ length: 1000 }, (_, index) => ({
      name: 'Invented rule ' + index,
      entity: 'x_first',
      scope: 'Global',
      ref: 'invented/rule' + index + '.yml',
    })),
  };
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: crowded,
  });
  // Picks never read or change the underlying controls.
  await page.evaluate(() => {
    window.valueReads = 0;
    for (const input of document.querySelectorAll('input'))
      Object.defineProperty(input, 'value', {
        get() {
          window.valueReads++;
          return '';
        },
        set() {
          window.valueReads++;
        },
      });
  });
  const markup = () => page.locator('#EntityFormControl_basica').evaluate((node) => node.outerHTML);
  const before = await markup();
  const card = page.locator('#paqvilo-xray .card');
  const context = card.locator('.api-context');
  const pick = async (selector) => {
    await page.evaluate(
      (selector) => document.getElementById('paqvilo-xray').__px.select(document.querySelector(selector)),
      selector,
    );
    const [picked, shown] = await Promise.all([page.locator(selector).boundingBox(), card.boundingBox()]);
    const overlaps =
      picked.x < shown.x + shown.width &&
      shown.x < picked.x + picked.width &&
      picked.y < shown.y + shown.height &&
      shown.y < picked.y + picked.height;
    assert.equal(overlaps, false, selector + ' stays visible beside the card');
    const order = await card.evaluate((node) => {
      const html = node.innerHTML;
      return html.indexOf('data-inspection-evidence') < html.indexOf('api-context');
    });
    assert.equal(order, true, selector + ' identity precedes secondary context');
    assert.ok((await context.locator('.source').count()) <= 8 * 9, 'secondary context stays bounded');
  };
  // A native field in the right-hand column, then one on the left.
  for (const selector of ['#x_field5', '#x_field6']) {
    exactColumn(await inspect(page.locator(selector)), 'x_first', selector.slice(1));
    await pick(selector);
    assert.equal(await context.getAttribute('open'), null, 'secondary context starts collapsed');
  }
  await context.locator('summary').click();
  // A table's permission rules page inside its API context.
  // A paged list says which rows it shows, as a range of the whole.
  assert.match(await context.innerText(), /1–8 of 1000/);
  assert.equal(await context.getByText('Invented rule 0', { exact: true }).count(), 1, 'one ruleset per visible table');
  assert.equal(await context.getByRole('button', { name: 'Next permissions for x_first' }).count(), 1);
  assert.equal(await context.getByRole('button', { name: 'Next Web API calls' }).count(), 1);
  await context.locator('button[data-context="api-permissions:x_first"]', { hasText: 'Next' }).first().click();
  assert.match(await context.innerText(), /Invented rule 8\b/);
  assert.doesNotMatch(await context.innerText(), /Invented rule 0\b/);
  await context.getByRole('button', { name: 'Next Web API calls' }).click();
  assert.match(await context.innerText(), /9–16 of 300/);
  assert.equal(
    await context.getByText('Invented rule 8', { exact: true }).count(),
    1,
    'permission paging survives navigation within the same table',
  );
  // An unknown element keeps the explicit disclosure choice and claims no owner.
  for (const selector of ['invented-widget#unknown120', '#x_field11']) {
    await pick(selector);
    assert.equal(await context.getAttribute('open'), '', selector);
  }
  assert.notEqual((await inspect(page.locator('#unknown120'))).owner.status, 'exact');
  // A moved card still steps aside for the next pick.
  const head = await card.locator('.cardhead').boundingBox();
  await page.mouse.move(head.x + 40, head.y + head.height / 2);
  await page.mouse.down();
  await page.mouse.move(640, 400, { steps: 4 });
  await page.mouse.up();
  assert.ok((await card.boundingBox()).x > 400, 'the header drag moved the card');
  for (const selector of ['#x_field0', '#x_field235', 'invented-widget#unknown3']) await pick(selector);
  await context.locator('summary').click();
  await pick('#x_field1');
  assert.equal(await context.getAttribute('open'), null);
  assert.equal(await markup(), before);
  assert.equal(await page.evaluate(() => window.valueReads), 0);
});

test('two declared grids retain exact declared columns across clones, reordering and redraw without data access', async (t) => {
  const { page, inspect } = await fixture(
    t,
    '<table id="first" data-paqvilo-table="x_first"><thead><tr><th id="head">Title</th></tr></thead><tbody><tr><td id="cell"><b>Custom renderer</b></td></tr></tbody></table>' +
      '<table id="second" data-paqvilo-table="x_second"><tr><td id="other" data-paqvilo-column="x_title">Other</td></tr></table>' +
      '<table data-paqvilo-grid="first"><tr><th id="clone" data-dt-column="1">Clone</th></tr></table>' +
      '<form data-form-layout="{&quot;Id&quot;:&quot;basic-a&quot;}"><table><tr><td id="unbound" data-paqvilo-column="x_title">Unbound</td></tr></table></form>',
  );
  await page.evaluate(() => {
    window.businessCalls = 0;
    const forbidden = () => {
      window.businessCalls++;
      throw Error('No business access');
    };
    const config = {
      nTable: document.getElementById('first'),
      aoColumns: [
        { sName: 'hidden', bVisible: false },
        { sName: 'x_title', nTh: document.getElementById('head') },
      ],
    };
    document.getElementById('cell')._DT_CellIndex = { column: 1 };
    for (const item of [config, ...config.aoColumns]) {
      Object.defineProperty(item, 'aoData', { get: forbidden });
      Object.defineProperty(item, 'mData', { get: forbidden });
      item.mRender = forbidden;
    }
    window.DataTable = { settings: [config] };
  });
  for (const selector of ['#head', '#cell b', '#clone'])
    exactColumn(await inspect(page.locator(selector)), 'x_first', 'x_title');
  exactColumn(await inspect(page.locator('#other')), 'x_second', 'x_title');
  assert.notEqual((await inspect(page.locator('#unbound'))).owner.status, 'exact');
  await page.locator('#cell').evaluate((node) => {
    window.DataTable.settings[0].aoColumns.reverse();
    node._DT_CellIndex.column = 0;
    document.getElementById('clone').setAttribute('data-dt-column', '0');
    node.innerHTML = '<span>Redrawn</span>';
  });
  for (const selector of ['#cell span', '#clone'])
    exactColumn(await inspect(page.locator(selector)), 'x_first', 'x_title');
  await page.locator('#other').evaluate((node) => node.setAttribute('data-paqvilo-table', 'x_first'));
  assert.equal((await inspect(page.locator('#other'))).owner.status, 'conflicting');
  assert.equal(await page.evaluate(() => window.businessCalls), 0);
});

test('a linked grid clone preserves conflicting declarations on its original table', async (t) => {
  const { page, inspect } = await fixture(
    t,
    '<table id="original" data-paqvilo-table="x_first"><tr><th id="direct" data-paqvilo-column="x_title">Direct</th></tr></table>' +
      '<table data-paqvilo-grid="original"><tr><th id="clone" data-paqvilo-column="x_title">Clone</th></tr></table>',
  );
  // A live portal declares a row's table with data-entity; Mirage's own data-entityname is read on Mirage pages only.
  for (const attribute of ['data-entity']) {
    await page.locator('#original').evaluate((node, attribute) => node.setAttribute(attribute, 'x_second'), attribute);
    for (const id of ['direct', 'clone'])
      assert.equal(
        (await inspect(page.locator('#' + id))).owner.status,
        'conflicting',
        `${id} must retain the original grid's ${attribute} contradiction`,
      );
    await page.locator('#original').evaluate((node, attribute) => node.removeAttribute(attribute), attribute);
    for (const id of ['direct', 'clone']) exactColumn(await inspect(page.locator('#' + id)), 'x_first', 'x_title');
  }
  await page.locator('#clone').evaluate((node) => node.closest('table').setAttribute('data-paqvilo-table', 'x_second'));
  assert.equal((await inspect(page.locator('#clone'))).owner.status, 'conflicting');
  exactColumn(await inspect(page.locator('#direct')), 'x_first', 'x_title');
});

for (const count of [4, 900]) {
  test(`verified attribute hosts carry two empty/disabled editors through nested frames (${count} candidates)`, async (t) => {
    const { page, inspect, data, report } = await fixture(
      t,
      '<input>'.repeat(count) +
        '<div id="EntityFormControl_basica"><div id="x_notes_ControlView"><iframe id="notes" src="/editor-notes"></iframe></div>' +
        '<div id="x_summary_Container"><iframe id="summary" src="/editor-summary"></iframe></div><div id="x_notes_Container"><button id="chrome">Toolbar</button></div></div>' +
        '<div id="x_notes_Container"><iframe id="unknown" src="/editor-unknown"></iframe></div>',
    );
    const editors = [];
    for (const id of ['notes', 'summary', 'unknown']) {
      const outer = await page.locator('#' + id).elementHandle();
      const frame = await outer.contentFrame();
      await frame.setContent('<iframe id="nested" src="/nested-' + id + '"></iframe>');
      const editor = frame.frameLocator('#nested').locator('body');
      await editor.evaluate((node) => {
        node.id = 'editor';
        node.contentEditable = 'true';
        Object.defineProperty(node, 'textContent', {
          get() {
            throw Error('Editor content must not be read');
          },
        });
      });
      editors.push(editor);
    }
    exactColumn(await inspect(page.locator('#x_notes_ControlView')), 'x_first', 'x_notes');
    exactColumn(await inspect(editors[0]), 'x_first', 'x_notes');
    exactColumn(await inspect(editors[1]), 'x_first', 'x_summary');
    assert.notEqual((await inspect(editors[2])).owner.status, 'exact');
    // Everything inside a code component host <column>_Container is part of that column's control.
    exactColumn(await inspect(page.locator('#chrome')), 'x_first', 'x_notes');
    const notes = await inspect(editors[0]);
    assert.ok(notes.enclosing.some((item) => item.component.key === 'form:layout-a'));
    assert.ok(notes.enclosing.some((item) => item.component.key === 'basic-form:basic-a'));
    await editors[0].evaluate((node) => {
      node.innerHTML = '<textarea id="editor" disabled></textarea>';
      node.removeAttribute('contenteditable');
    });
    const replacement = editors[0].locator('textarea');
    exactColumn(await inspect(replacement), 'x_first', 'x_notes');
    for (const [attribute, value] of [
      ['data-attribute', 'x_summary'],
      ['data-paqvilo-table', 'x_second'],
    ]) {
      await page
        .frameLocator('#notes')
        .locator('#nested')
        .evaluate((node, declaration) => node.setAttribute(...declaration), [attribute, value]);
      assert.equal(
        (await inspect(replacement)).owner.status,
        'conflicting',
        'an intervening editor frame cannot discard its own ' + attribute + ' declaration',
      );
      await page
        .frameLocator('#notes')
        .locator('#nested')
        .evaluate((node, attribute) => node.removeAttribute(attribute), attribute);
      exactColumn(await inspect(replacement), 'x_first', 'x_notes');
    }
    await replacement.evaluate((node) => node.setAttribute('data-attribute', 'editor'));
    assert.equal((await inspect(replacement)).owner.status, 'conflicting');
    await page.evaluate(
      ({ data, report }) =>
        document.getElementById('paqvilo-xray').__px.update(data, {
          ...report,
          componentIndex: { forms: [] },
          columns: [],
          sourceRefs: [],
        }),
      { data, report },
    );
    assert.notEqual((await inspect(editors[1])).owner.status, 'exact', 'source removal expires host ownership');
  });
}

// @test-kind security: an editor frame inherits its host column only through a verified host; a frame with its own form, a sandboxed frame or a frame in an unverified host borrows nothing
test('the chrome of a rich-text editor frame is its host column; an inner form, a sandbox or an unverified host is not', async (t) => {
  const { page, inspect } = await fixture(
    t,
    '<div id="EntityFormControl_basica"><div id="x_notes_ControlView"><div class="fullPageEditorContainer"><iframe id="notes" src="/editor-notes"></iframe></div></div>' +
      '<div id="x_summary_ControlView"><iframe id="inner-form" src="/editor-form"></iframe><iframe id="boxed" sandbox="allow-same-origin" src="/editor-boxed"></iframe></div></div>' +
      '<div id="x_notes_Container"><iframe id="unverified" src="/editor-unverified"></iframe></div>',
  );
  // The control writes its toolbar and a nested editing frame into the frame it creates in the host.
  const chrome =
    '<div id="cke_editor1" class="cke"><span class="cke_toolbox"><span class="cke_toolbar"><a id="bold" class="cke_button">B</a></span></span>' +
    '<div class="cke_contents"><iframe id="wysiwyg" class="cke_wysiwyg_frame"></iframe></div></div>';
  for (const id of ['notes', 'boxed', 'unverified'])
    await page
      .frameLocator('#' + id)
      .locator('body')
      .evaluate((body, html) => (body.innerHTML = html), chrome);
  const notes = page.frameLocator('#notes');
  for (const css of ['#bold', '.cke_toolbox', '#wysiwyg', 'body'])
    exactColumn(await inspect(notes.locator(css)), 'x_first', 'x_notes');
  // The editor writes its editing document into the nested frame from the outer one (document.open/write).
  await notes.locator('#wysiwyg').evaluate((frame) => {
    const doc = frame.contentDocument;
    doc.open();
    doc.write('<!doctype html><html><body contenteditable="true"><p id="paragraph">text</p></body></html>');
    doc.close();
  });
  exactColumn(await inspect(notes.frameLocator('#wysiwyg').locator('#paragraph')), 'x_first', 'x_notes');
  // A frame that holds a form of its own is not the column's control.
  await page
    .frameLocator('#inner-form')
    .locator('body')
    .evaluate(
      (body) =>
        (body.innerHTML =
          '<form id="other"><div><input id="foreign"></div></form><div id="EntityFormControl_other"><span id="wrapped">x</span></div>'),
    );
  for (const css of ['#foreign', '#wrapped'])
    assert.notEqual((await inspect(page.frameLocator('#inner-form').locator(css))).owner.status, 'exact', css);
  // A sandboxed frame stays a boundary; a host outside the verified form names nothing.
  assert.notEqual((await inspect(page.frameLocator('#boxed').locator('#bold'))).owner.status, 'exact');
  assert.notEqual((await inspect(page.frameLocator('#unverified').locator('#bold'))).owner.status, 'exact');
  // Chrome that declares another column conflicts instead of joining the host.
  await notes.locator('#bold').evaluate((node) => node.setAttribute('data-attribute', 'x_summary'));
  assert.equal((await inspect(notes.locator('#bold'))).owner.status, 'conflicting');
});

test('rendered modal/quick-view identities survive replacement and source changes while URL-only fixtures remain candidates', async (t) => {
  const { page, inspect, data, report } = await fixture(
    t,
    '<div id="EntityFormControl_basica"><table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table></div><iframe id="first" src="/quick?formid=basic-a"></iframe><iframe id="second" src="/quick?formid=basic-b"></iframe>',
  );
  for (const [id, form, entity] of [
    ['first', 'basic-a', 'x_first'],
    ['second', 'basic-b', 'x_second'],
  ]) {
    const frame = page.frameLocator('#' + id);
    await frame
      .locator('body')
      .evaluate(
        (body) =>
          (body.innerHTML =
            '<div id="EntityFormControl"><table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table></div>'),
      );
    assert.equal((await inspect(frame.locator('input'))).owner.status, 'candidate');
    await frame
      .locator('#EntityFormControl')
      .evaluate((node, form) => node.setAttribute('data-form-layout', JSON.stringify({ Id: form })), form);
    exactColumn(await inspect(frame.locator('input')), entity, 'x_title');
  }
  exactColumn(await inspect(page.locator('#x_title')), 'x_first', 'x_title');
  await navigateFrame(page, '#first', '/replacement?entityformid=basic-a');
  const first = page.frameLocator('#first');
  await first
    .locator('body')
    .evaluate(
      (body) =>
        (body.innerHTML =
          '<div id="EntityFormControl"><span data-form-layout="{&quot;Id&quot;:&quot;basic-b&quot;}"></span><table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table></div>'),
    );
  exactColumn(await inspect(first.locator('input')), 'x_second', 'x_title');
  await first
    .locator('#EntityFormControl')
    .evaluate((node) => node.setAttribute('data-form-layout', JSON.stringify({ Id: 'layout-b' })));
  exactColumn(await inspect(first.locator('input')), 'x_second', 'x_title');
  await first
    .locator('#EntityFormControl')
    .evaluate((node) => node.setAttribute('data-form-layout', JSON.stringify({ Id: 'basic-a' })));
  assert.equal((await inspect(first.locator('input'))).owner.status, 'conflicting');
  await page.evaluate(
    ({ data, report, forms }) =>
      document.getElementById('paqvilo-xray').__px.update(data, {
        ...report,
        componentIndex: { forms: forms.filter((form) => form.id !== 'basic-b') },
      }),
    { data, report, forms },
  );
  assert.notEqual((await inspect(page.frameLocator('#second').locator('input'))).owner.status, 'exact');
});

test('native quick-view placements join their observed parent and exported target without URL or record-value proof', async (t) => {
  const { page, inspect, data, report } = await fixture(
    t,
    '<div id="EntityFormControl_basica"><table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table>' +
      '<iframe class="quickform" id="one" data-path="/quick-one" data-controlid="one" data-lookup-element="first_lookup" data-formname="First layout" src="/quick-one?entityid=PRIVATE_ROW_SENTINEL&amp;access_token=PRIVATE_TOKEN_SENTINEL"></iframe>' +
      '<iframe class="quickform" id="two" data-path="/quick-two" data-controlid="two" data-lookup-element="second_lookup" data-formname="Second layout" src="/quick-two"></iframe></div>',
  );
  const targets = forms.map((form) => ({
    id: form.formXml.id,
    name: form.formXml.name,
    entity: form.entity,
    kind: 'FormXml',
  }));
  const placements = targets.map((target, index) => ({
    kind: 'quickform',
    formId: 'basic-a',
    ownerFormXmlId: 'layout-a',
    id: index ? 'two' : 'one',
    lookup: index ? 'second_lookup' : 'first_lookup',
    targetFormId: target.id,
    entity: target.entity,
    formName: target.name,
  }));
  await page.evaluate(() => {
    window.forbiddenDefinitionReads = 0;
    const allowed = ['entityformid', 'formid', 'entityname', 'tablename', 'etn', 'typename', 'formname'];
    const getAll = URLSearchParams.prototype.getAll;
    URLSearchParams.prototype.getAll = function (key) {
      if (!allowed.includes(key.toLowerCase())) {
        window.forbiddenDefinitionReads++;
        throw Error('No unrelated query values');
      }
      return getAll.call(this, key);
    };
    URLSearchParams.prototype[Symbol.iterator] = URLSearchParams.prototype.entries = function () {
      window.forbiddenDefinitionReads++;
      throw Error('No enumeration of query values');
    };
  });
  const rendered = await page.evaluate(inspectRenderedPage);
  assert.doesNotMatch(JSON.stringify(rendered), /PRIVATE_(ROW|TOKEN)_SENTINEL/);
  const fresh = { ...report, componentIndex: { forms: [...forms, ...targets] }, nativeComponents: placements };
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: fresh,
  });
  for (const [id, entity, formId] of [
    ['one', 'x_first', 'layout-a'],
    ['two', 'x_second', 'layout-b'],
  ]) {
    const frame = page.frameLocator('#' + id);
    await frame.locator('body').evaluate((body) => {
      body.innerHTML =
        '<div><table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table></div>';
      Object.defineProperty(HTMLInputElement.prototype, 'value', {
        get() {
          throw Error('No record values');
        },
      });
    });
    const evidence = await inspect(frame.locator('input'));
    exactColumn(evidence, entity, 'x_title');
    assert.ok(evidence.enclosing.some((row) => row.component.key === 'form:' + formId));
  }
  await page.locator('#two').evaluate((node) => node.setAttribute('data-paqvilo-table', 'x_second'));
  exactColumn(await inspect(page.frameLocator('#two').locator('input')), 'x_second', 'x_title');
  await page.locator('#two').evaluate((node) => node.setAttribute('data-paqvilo-table', 'x_first'));
  assert.equal(
    (await inspect(page.frameLocator('#two').locator('input'))).owner.status,
    'conflicting',
    'the frame target declaration must agree with its exported quick-view target, not its parent table',
  );
  await page.locator('#two').evaluate((node) => {
    node.setAttribute('data-paqvilo-table', 'x_second');
    node.setAttribute('data-form-layout', JSON.stringify({ Id: 'layout-b', EntityName: 'x_second' }));
  });
  exactColumn(await inspect(page.frameLocator('#two').locator('input')), 'x_second', 'x_title');
  await page
    .locator('#two')
    .evaluate((node) => node.setAttribute('data-form-layout', JSON.stringify({ Id: 'unknown' })));
  assert.notEqual((await inspect(page.frameLocator('#two').locator('input'))).owner.status, 'exact');
  await page.locator('#two').evaluate((node) => {
    node.removeAttribute('data-form-layout');
    node.setAttribute('data-form-layout', 'invalid');
  });
  assert.notEqual((await inspect(page.frameLocator('#two').locator('input'))).owner.status, 'exact');
  await page.locator('#two').evaluate((node) => {
    node.removeAttribute('data-form-layout');
    node.removeAttribute('data-paqvilo-table');
  });
  await navigateFrame(page, '#one', '/quick-one?navigation=next');
  await page
    .frameLocator('#one')
    .locator('body')
    .evaluate(
      (body) =>
        (body.innerHTML =
          '<table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table>'),
    );
  exactColumn(await inspect(page.frameLocator('#one').locator('input')), 'x_first', 'x_title');
  await navigateFrame(page, '#two', '/quick-two?entityname=x_first');
  await page
    .frameLocator('#two')
    .locator('body')
    .evaluate(
      (body) =>
        (body.innerHTML =
          '<table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table>'),
    );
  assert.equal(
    (await inspect(page.frameLocator('#two').locator('input'))).owner.status,
    'conflicting',
    'a navigated document can contradict the rendered placement',
  );
  await navigateFrame(page, '#two', '/quick-two');
  await page
    .frameLocator('#two')
    .locator('body')
    .evaluate(
      (body) =>
        (body.innerHTML =
          '<table class="section"><tbody><tr><td class="cell"><div class="control" data-logical-name="x_title"><input id="x_title"></div></td></tr></tbody></table>'),
    );
  await page.locator('#two').evaluate((node) => node.setAttribute('sandbox', 'allow-scripts allow-same-origin'));
  assert.notEqual(
    (await inspect(page.frameLocator('#two').locator('input'))).owner.status,
    'exact',
    'sandboxed quick views remain boundaries',
  );
  await page.locator('#two').evaluate((node) => node.removeAttribute('sandbox'));
  await page
    .frameLocator('#one')
    .locator('input')
    .evaluate((node) => node.setAttribute('data-paqvilo-table', 'x_second'));
  assert.equal((await inspect(page.frameLocator('#one').locator('input'))).owner.status, 'conflicting');
  await page
    .frameLocator('#one')
    .locator('input')
    .evaluate((node) => {
      node.removeAttribute('data-paqvilo-table');
      node.parentElement.setAttribute('data-form-layout', JSON.stringify({ Id: 'unknown' }));
    });
  assert.notEqual((await inspect(page.frameLocator('#one').locator('input'))).owner.status, 'exact');
  await page.locator('#two').evaluate((node) => node.setAttribute('data-lookup-element', 'wrong_lookup'));
  assert.notEqual((await inspect(page.frameLocator('#two').locator('input'))).owner.status, 'exact');
  await page.locator('#two').evaluate((node) => node.setAttribute('data-lookup-element', 'second_lookup'));
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: { ...fresh, nativeComponents: [...placements, { ...placements[1], targetFormId: 'layout-a' }] },
  });
  assert.notEqual(
    (await inspect(page.frameLocator('#two').locator('input'))).owner.status,
    'exact',
    'conflicting exported placements cannot resolve first-match',
  );
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: { ...fresh, componentIndex: { forms } },
  });
  assert.notEqual(
    (await inspect(page.frameLocator('#two').locator('input'))).owner.status,
    'exact',
    'missing target FormXml is a boundary',
  );
  await page.evaluate(({ data, report }) => document.getElementById('paqvilo-xray').__px.update(data, report), {
    data,
    report: fresh,
  });
  await page.locator('#EntityFormControl_basica').evaluate((node) => (node.id = 'unknown-parent'));
  assert.notEqual(
    (await inspect(page.frameLocator('#two').locator('input'))).owner.status,
    'exact',
    'matching iframe declarations cannot replace parent proof',
  );
  assert.equal(await page.evaluate(() => window.forbiddenDefinitionReads), 0);
});

test('markup written after a frame address change lands in the navigated document', async (t) => {
  const { page } = await fixture(t, '<iframe id="one" src="/first"></iframe>');
  let requested, release;
  const held = new Promise((resolve) => {
    requested = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  ownedFixture(t).add(async () => {
    release();
  });
  // The navigated document is answered only after the gate opens, so the frame keeps its previous document until then.
  await page.context().route('http://127.0.0.1:11942/second', async (route) => {
    requested();
    await gate;
    await route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' });
  });
  let returned = false;
  const navigation = navigateFrame(page, '#one', '/second').then(() => {
    returned = true;
  });
  await held;
  const body = page.frameLocator('#one').locator('body');
  await body.evaluate((node) => (node.innerHTML = '<input id="previous">'));
  assert.equal(returned, false, 'the frame still shows the document that the navigation replaces');
  release();
  await navigation;
  await body.evaluate((node) => (node.innerHTML = '<input id="x_title">'));
  assert.deepEqual(await body.evaluate((node) => [...node.children].map((child) => child.id)), ['x_title']);
  assert.equal(await body.evaluate(() => location.pathname), '/second');
});
