import { ownedFixture } from '../testing/owned-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { browserLaunchOptions } from '../lib/browser-launch.mjs';
import { eventLog, loopbackServer } from './shared-browser.mjs';

// Bootstrap 5 page: a subgrid and a deferred dialog grid (as in an associate
// dialog) with search. Live evidence: the page holds one SearchCountTextundefined announcer, which
// the dialog grid takes over when it loads; grids outside the entity_list template post a null
// natural-language filter; the associate dialog opens with OK disabled="disabled".
const layout = (search, configuration = {}) => [
  {
    Id: 'view-1',
    ViewName: 'Items',
    Configuration: { Search: { Enabled: search }, ...configuration },
    Columns: [
      { LogicalName: 'name', Name: 'Name', Width: 100, WidthAsPercent: 50 },
      { LogicalName: 'priority', Name: 'Priority', Width: 20, WidthAsPercent: 50 },
    ],
    ColumnsTotalWidth: 120,
    Base64SecureConfiguration: 'secure',
    SortExpression: 'name ASC, priority DESC',
  },
];
// The subgrid: pixel column widths and a download action (live note-add DOM).
// The subgrid view filters by the user's account column, the dialog grid's by the user's column.
const DOWNLOAD = {
  ViewActionLinks: [
    { Type: 3, Enabled: true, Target: 0, Label: 'New item', Tooltip: 'Create an item' },
    { Type: 5, Enabled: true, Label: 'Add existing items', Tooltip: 'Associate' },
    { Type: 8, Enabled: true, Label: 'Download items', Tooltip: 'Download the items' },
  ],
  FilterAccountAttributeName: 'accountid',
};
const BY_USER = { FilterPortalUserAttributeName: 'contactid' };
const grid = (attributes, search, configuration, inner = '') =>
  `<div class="entity-grid ${attributes}" data-get-url="/grid-data" data-select-mode="None" data-view-layouts='${JSON.stringify(layout(search, configuration))}'><div class="view-grid"></div><div class="view-empty message"></div><div class="view-loading message"></div><div class="view-pagination"></div>${inner}</div>`;
// The subgrid's associate dialog (inside the subgrid, as the platform renders it).
const ASSOCIATE = `<div class="entity-associate"><section class="modal modal-associate" data-bs-backdrop="static"><div class="modal-body">${grid('associate-lookup" data-defer-loading="true', true, BY_USER)}<div class="selected-records"></div></div><div class="modal-footer"><button class="primary btn btn-primary" type="button">OK</button></div></section></div>`;
const PAGE = `<!doctype html><html lang="en"><head><title>Grids</title><link rel="stylesheet" href="/app.BootstrapV5.css"><script src="/app.BootstrapV5.bundle.js"></script></head><body>
<div id="antiforgerytoken"><input type="hidden" name="__RequestVerificationToken" value="token"></div>
<div class="entity-notes" data-url-get="/notes-data" data-url-add="/notes-add" data-bs-target='{"Id":"n1","LogicalName":"sample"}'><div class="notes"></div><div class="notes-empty"></div><div class="notes-loading"></div><div class="notes-pagination" data-pages="1"></div><a class="addnote" href="#">Add note</a><section class="modal modal-addnote" data-bs-backdrop="static"><div class="modal-body"><textarea name="text"></textarea><input type="file" name="file" accept="*" aria-label="Choose File" tabindex="0"></div><div class="modal-footer"><button class="primary" type="button">Add note</button></div></section></div>
<div class="entity-notes empty-notes" data-url-get="/notes-empty" data-bs-target='{"Id":"n2","LogicalName":"sample"}'><div class="notes"></div><div class="notes-empty"></div><div class="notes-loading"></div><div class="notes-pagination" data-pages="1"></div></div>
<div class="entitylist"><div id="Filters"><input type="text" name="0" value=""><select name="1"><option value=""></option><option value="1" selected>One</option></select><input type="checkbox" name="2" value="0"></div><button type="button" class="apply-filter" data-serialized-query="mf" data-target="#Filters">Apply</button><div class="entity-form"><input type="hidden" id="Form_EntityState" value="1"><div class="subgrid">${grid('subgrid" data-defer-loading="false" data-enable-actions="true" data-column-width-style="Pixels', false, DOWNLOAD, ASSOCIATE)}</div></div></div>
<script src="/grid.js"></script>
</body></html>`;

/** Answers `value` as JSON. */
const sendJson = (res, value) => {
  res.setHeader('content-type', 'application/json');
  return res.end(JSON.stringify(value));
};
// One page of notes with a single note.
const NOTE_PAGE = {
  Records: [{ Id: 'note-1', UnformattedText: 'A note', CreatedOnDisplay: '2026-01-01T00:00:00Z' }],
  PageCount: 1,
};
/** Opens the server's /page in a browser the test owns, collecting page errors and the paths in the order the page asks for them. */
async function openPage(t, server) {
  const browser = await chromium.launch(browserLaunchOptions({ headless: true }));
  ownedFixture(t).add(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const requested = [];
  page.on('request', (request) => requested.push(new URL(request.url()).pathname));
  await page.goto(`http://127.0.0.1:${server.address().port}/page`);
  return { page, errors, requested };
}

// @test-kind unproven: the comments cite live requests and DOM, but no capture is linked to these assertions
test('Bootstrap 5 grids share one record-count announcer per id and post a null natural-language filter', async (t) => {
  const script = await fs.readFile(new URL('../lib/entity-grid-compat.js', import.meta.url));
  const posts = eventLog(t, { message: 'The grid did not post' });
  let notesType = null;
  const { server } = await loopbackServer(t, (req, res) => {
    if (req.url === '/page') return res.end(PAGE);
    if (req.url === '/grid.js' || req.url === '/app.BootstrapV5.bundle.js') {
      res.setHeader('content-type', 'text/javascript');
      return res.end(req.url === '/grid.js' ? script : '');
    }
    if (req.url === '/notes-add' && req.method === 'POST') return res.end('');
    if (req.url === '/notes-empty' && req.method === 'POST') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ Records: [], PageCount: 0, ItemCount: 0 }));
    }
    if (req.url === '/app.BootstrapV5.css') return res.end('');
    if (req.url === '/notes-data' && req.method === 'POST') {
      notesType = req.headers['content-type'];
      return sendJson(res, NOTE_PAGE);
    }
    if (req.url === '/grid-data' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        posts.push(JSON.parse(body));
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            Records: [],
            ItemCount: posts.length === 1 ? 2 : 5,
            PageNumber: 1,
            PageSize: 10,
            PageCount: 1,
            MoreRecords: false,
          }),
        );
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const { page, errors, requested } = await openPage(t, server);

  const announcers = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("[id^='SearchCountText']")].map((node) => [
        node.id,
        node.parentElement.classList[1],
        node.textContent,
      ]),
    );
  await page.waitForFunction(
    () =>
      document.querySelector('.subgrid > .entity-grid > #SearchCountTextundefined')?.textContent === '2 records found',
  );
  assert.equal(posts[0].nlSearchFilter, null);
  // Notes load before the grids (live: the notes POST precedes the subgrid POST).
  // The page's own order counts: two connections can reach the server in the other one.
  const data = ['/notes-data', '/grid-data'];
  assert.deepEqual(
    requested.filter((path) => data.includes(path)),
    data,
  );
  // The Bootstrap 5 notes control posts a bare application/json (live requests).
  assert.equal(notesType, 'application/json');
  // A shown notes list keeps style="" and a single page hides the pager (live DOM).
  await page.locator('.entity-notes .note').waitFor();
  assert.deepEqual(
    await page.evaluate(() => [
      document.querySelector('.entity-notes .notes').getAttribute('style'),
      document.querySelector('.notes-pagination').style.display,
    ]),
    ['', 'none'],
  );
  // Without notes the pager is left as rendered (live item-edit/minimal: no notes, pager visible).
  await page.waitForFunction(() => document.querySelector('.empty-notes .notes-empty')?.style.display === 'block');
  assert.equal(
    await page.evaluate(() => document.querySelector('.empty-notes .notes-pagination').getAttribute('style')),
    null,
  );

  await page.evaluate(() => document.querySelector('.modal-associate').dispatchEvent(new CustomEvent('show.bs.modal')));
  assert.equal(await page.locator('.modal-associate .modal-footer .btn-primary').getAttribute('disabled'), 'disabled');
  await page.waitForFunction(
    () => document.querySelector('#SearchCountTextundefined')?.textContent === '5 records found',
  );
  assert.deepEqual(await announcers(), [['SearchCountTextundefined', 'associate-lookup', '5 records found']]);
  // Once the dialog's grid has loaded, the subgrid reloads (live: subgrid, associate grid, subgrid).
  await page.waitForFunction(() => document.querySelectorAll('.subgrid > .entity-grid > .view-grid table').length > 0);
  await posts.until(() => posts.length >= 3);
  assert.deepEqual(
    posts.map((body) => body.search),
    [null, '', null],
  );
  // The record filter follows each view's layout (live: "account", "user").
  assert.deepEqual(
    posts.map((body) => body.filter),
    ['account', 'user', 'account'],
  );
  // It follows the dialog grid's toolbar.
  assert.equal(
    await page.evaluate(() => document.querySelector('#SearchCountTextundefined').previousElementSibling.className),
    'view-toolbar grid-actions clearfix',
  );
  // Columns the view sorts name their own direction in the hint (live ActionCards priority: ". sort descending").
  assert.deepEqual(await page.locator('.subgrid > .entity-grid > .view-grid thead .sort-hint').allTextContents(), [
    '. sort ascending',
    '. sort descending',
  ]);
  // The subgrid of an inactive record (EntityState 1) renders no create action at all (live inactive-record).
  assert.equal(await page.locator('.subgrid > .entity-grid > .view-toolbar .create-action').count(), 0);
  assert.equal(await page.locator('.subgrid > .entity-grid > .view-toolbar a.btn-info').count(), 0);
  // The Bootstrap 5 subgrid: a download button with a left margin, a table fixed to the pixel widths.
  assert.equal(
    await page
      .locator('.subgrid > .entity-grid > .view-toolbar button.entitylist-download')
      .evaluate((b) => [b.type, b.title, b.getAttribute('style')].join('|')),
    'button|Download the items|margin-left: 8px;',
  );
  assert.equal(
    await page.locator('.subgrid > .entity-grid > .view-grid > table').getAttribute('style'),
    'width:120px !important; max-width:120px !important;',
  );
  // Adding a note: the dialog announcer leaves with the dialog, the dialog gets an empty note and a
  // fresh file input without aria-label or tabindex.
  await page.locator('.addnote').click();
  await page.locator('#modal-status-announcer').waitFor({ state: 'attached' });
  await page.locator('.modal-addnote textarea').fill('A note');
  await page.locator('.modal-addnote .primary').click();
  await page.locator('#modal-status-announcer').waitFor({ state: 'detached' });
  assert.deepEqual(
    await page
      .locator('.modal-addnote')
      .evaluate((m) => [m.querySelector('textarea').value, m.querySelector('input[type=file]').outerHTML]),
    ['', '<input type="file" name="file" accept="*">'],
  );
  // Applying the metadata filter posts every successful control, empty text included (live "0=&1=1&8=").
  const before = posts.length;
  await page.locator('.apply-filter').click();
  await posts.until(() => posts.length > before);
  assert.equal(posts.at(-1).metaFilter, '0=&1=1');
  assert.deepEqual(errors, []);
});

// Loads one notes control with jQuery on the page and returns how many jQuery global ajax events (ajaxStart,
// ajaxSend, ajaxComplete) fired once the note rendered. bs5: a Bootstrap 5 page and control (data-bs-target);
// otherwise a Bootstrap 3 control (data-target). The note is rendered by the load's done handler, which runs after
// jQuery has raised ajaxComplete.
async function notesLoadAjaxEvents(t, bs5) {
  const script = await fs.readFile(new URL('../lib/entity-grid-compat.js', import.meta.url));
  const jquery = await fs.readFile(new URL('../node_modules/jquery/dist/jquery.min.js', import.meta.url));
  const notes = `<!doctype html><html lang="en"><head><title>Notes</title>${bs5 ? '<script src="/app.BootstrapV5.bundle.js"></script>' : ''}</head><body>
<div id="antiforgerytoken"><input type="hidden" name="__RequestVerificationToken" value="token"></div>
<div class="entity-notes" data-url-get="/notes-data" ${bs5 ? 'data-bs-target' : 'data-target'}='{"Id":"n1","LogicalName":"sample"}'><div class="notes"></div><div class="notes-empty"></div><div class="notes-loading"></div><div class="notes-pagination" data-pages="1"></div></div>
<script src="/jquery.js"></script><script>window.ajaxEvents = 0; jQuery(document).on('ajaxStart ajaxSend ajaxComplete', function () { window.ajaxEvents++; });</script><script src="/grid.js"></script>
</body></html>`;
  const { server } = await loopbackServer(t, (req, res) => {
    const scripts = { '/grid.js': script, '/jquery.js': jquery, '/app.BootstrapV5.bundle.js': '' };
    if (req.url === '/page') return res.end(notes);
    if (scripts[req.url] !== undefined) {
      res.setHeader('content-type', 'text/javascript');
      return res.end(scripts[req.url]);
    }
    if (req.url === '/notes-data' && req.method === 'POST') return sendJson(res, NOTE_PAGE);
    res.statusCode = 404;
    res.end();
  });
  const { page, errors } = await openPage(t, server);
  await page.locator('.entity-notes .note').waitFor();
  assert.deepEqual(errors, []);
  return page.evaluate(() => window.ajaxEvents);
}

// @test-kind observation: platform bundle replica batch-1 faq powerappsportal/dist/app.BootstrapV5.bundle-6959e669d6.js: EntityNotes getData posts with shell.ajaxSafePost({type:"POST",dataType:"json",contentType:"application/json",url:e,data:c,global:false}), so loading notes raises no jQuery global ajax event
test('Bootstrap 5: a notes load raises no jQuery global ajax event', async (t) => {
  assert.equal(await notesLoadAjaxEvents(t, true), 0, 'the notes load posts with global: false');
});

// @test-kind unproven: no Bootstrap 3 platform bundle is in the evidence, so a Bootstrap 3 notes load keeps jQuery's default and raises the global ajax events
test('Bootstrap 3: a notes load raises the jQuery global ajax events', async (t) => {
  assert.equal(await notesLoadAjaxEvents(t, false), 3);
});
