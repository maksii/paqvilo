// @test-kind contract: the native postback HTTP transport (postback, JSON, attach-file staging and CSRF) answers as the Paqvilo runtime designs it.
import { actionDuringPublication, reloadDuringAction } from './support/source-refresh-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { createSimulator } from '../server.mjs';
import { nativeFormControlIds } from '../lib/native-postback.mjs';
import { redactPayload } from '../lib/trace-store.mjs';
import { client, formBody, hiddenFields } from './support/external-sign-in.mjs';
import { ownedFixture, makeTemporaryDirectory } from '../testing/owned-fixture.mjs';

async function fixture(
  t,
  {
    transport = 'postback',
    redirect = false,
    readOnly = false,
    wizard = false,
    actionSettings = null,
    captcha = null,
    captchaFixture = false,
    registrationCaptcha = false,
    allowLiveWrites = false,
    lookup = false,
    attachments = false,
    maxFiles = 1,
    forms = ['Second'],
  } = {},
) {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'native-postback-http-'));
  const files = {
    'website.yml': 'adx_websiteid: fixture-site\nadx_name: Invented native transport',
    'Home.webpage.yml':
      'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_isroot: true\nadx_pagetemplateid: template',
    'Main.pagetemplate.yml':
      'adx_pagetemplateid: template\nadx_webtemplateid: main\nadx_usewebsiteheaderandfooter: true',
    'Main.webtemplate.yml': 'adx_webtemplateid: main\nadx_name: Main',
    // The platform renders only the first entityform or webform tag of a page (Microsoft Learn, Dataverse Liquid tags).
    'Main.webtemplate.source.html': `<!doctype html><html><body><form id="liquid_form">${forms.map((name) => `{% entityform name: "${name}" %}`).join('')}</form></body></html>`,
    'First.basicform.yml': `adx_entityformid: first\nadx_name: First\nadx_mode: 100000001\nadx_recordidquerystringparametername: firstrow`,
    'Second.basicform.yml': `adx_entityformid: second\nadx_name: Second\nadx_mode: ${readOnly ? 100000002 : 100000001}\nadx_recordidquerystringparametername: secondrow\nadx_successmessage: Saved source message\nadx_hideformonsuccess: false${redirect ? '\nadx_onsuccess: 756150001\nadx_redirecturl: /done/?source=owned\nadx_redirecturlappendentityidquerystring: true\nadx_redirecturlquerystringname: row' : ''}`,
  };
  if (wizard) {
    files['Main.webtemplate.source.html'] =
      '<!doctype html><html><body><form id="liquid_form">{% webform name: "Wizard" %}</form></body></html>';
    files['Wizard.advancedform.yml'] = 'adx_webformid: wizard\nadx_name: Wizard';
  }
  if (actionSettings)
    files['Second.basicform.yml'] += `\nadx_settings: ${JSON.stringify(JSON.stringify(actionSettings))}`;
  const captchaFields = captcha
    ? { adx_captcharequired: true, adx_showcaptchaforauthenticatedusers: captcha === 'all' }
    : undefined;
  if (captchaFields)
    for (const [key, value] of Object.entries(captchaFields)) files['Second.basicform.yml'] += `\n${key}: ${value}`;
  if (registrationCaptcha)
    files['sitesetting.yml'] = [
      '- adx_sitesettingid: captcha\n  adx_name: Authentication/Registration/CaptchaEnabled\n  adx_value: "true"',
      '- adx_sitesettingid: confirm\n  adx_name: Authentication/Registration/RequiresConfirmation\n  adx_value: "true"',
    ].join('\n');
  if (attachments) files['Second.basicform.yml'] += '\nadx_attachfile: true\nadx_attachfilemaxsize: 8';
  if (maxFiles > 1)
    files['Second.basicform.yml'] += `\nadx_attachfileallowmultiple: true\nadx_maximumnooffiles: ${maxFiles}`;
  for (const [name, source] of Object.entries(files)) await fs.writeFile(path.join(root, name), source);
  const fields = [
    { name: 'title', type: 'text', label: 'Title', required: true },
    { name: 'description', type: 'textarea' },
    { name: 'count', dataverseType: 'int', minimum: 0, maximum: 10 },
  ];
  if (lookup) fields.push({ name: 'customerid', type: 'lookup' });
  const stateFields = actionSettings
    ? {
        statecode: {
          dataverseType: 'state',
          states: [
            { value: 0, defaultStatus: 1 },
            { value: 1, defaultStatus: 2 },
          ],
        },
        statuscode: {
          dataverseType: 'status',
          statuses: [
            { value: 1, state: 0 },
            { value: 2, state: 1 },
          ],
        },
      }
    : {};
  const app = await createSimulator({
    sourceDir: root,
    watch: false,
    ...(registrationCaptcha && { identityProvider: { localAccounts: true } }),
    allowLiveWrites,
    packs: captchaFixture
      ? [
          {
            id: 'test-captcha',
            name: 'Invented CAPTCHA fixture',
            description: 'Loopback form fixture',
            matches: () => true,
            presets: () => ({}),
            serviceFixtures: {
              captcha: {
                challenge:
                  typeof captchaFixture === 'function'
                    ? captchaFixture
                    : () => ({ prompt: 'What is 2 + 3?', answer: '5' }),
              },
            },
          },
        ]
      : [],
    initial: {
      mappings: {
        sample: {
          entitySet: 'samples',
          idColumn: 'sampleid',
          fields: {
            title: { dataverseType: 'nvarchar' },
            description: { dataverseType: 'memo' },
            count: { dataverseType: 'int', minValue: 0, maxValue: 10 },
            ...stateFields,
          },
          ...(lookup
            ? {
                relationships: {
                  customer_account: { entity: 'account', from: 'customerid', to: 'accountid', many: false },
                  customer_contact: { entity: 'contact', from: 'customerid', to: 'contactid', many: false },
                },
              }
            : {}),
        },
        account: { entitySet: 'accounts', idColumn: 'accountid' },
        contact: { entitySet: 'contacts', idColumn: 'contactid' },
      },
      tables: {
        sample: [
          { sampleid: 'first-row', title: 'First' },
          { sampleid: 'second-row', title: 'Second' },
        ],
        account: [{ accountid: 'owned-account' }],
        contact: [{ contactid: 'owned-contact' }],
      },
      settings: { permissionMode: 'permissive' },
      simulator: {
        mode: 'local',
        pageMode: 'local',
        identity: { roles: [] },
        live: {},
        endpoints: [],
        observed: { nativeFormTransport: transport, evidence: 'Invented loopback transport contract' },
        componentSchemas: {
          first: { entity: 'sample', fields },
          second: { entity: 'sample', fields },
          wizard: {
            initialStepId: 'create',
            steps: [
              {
                stepId: 'create',
                nextStepId: 'edit',
                metadata: captchaFields,
                entity: 'sample',
                mode: 100000000,
                fields: [{ name: 'title', required: true }],
              },
              { stepId: 'edit', entity: 'sample', mode: 100000001, fields: [{ name: 'title', required: true }] },
            ],
          },
        },
      },
    },
  });
  if (attachments) {
    app.store.state.mappings.annotation = { entitySet: 'annotations', idColumn: 'annotationid' };
    app.store.state.tables.annotation = [];
  }
  ownedFixture(t).add(async () => {
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const route = '/?firstrow=first-row&secondrow=second-row';
  const controls = nativeFormControlIds('entityform', 'second');
  const post = (values = {}, extra = [], target = controls.buttons + 'UpdateButton', headers = {}) =>
    fetch(app.url + route, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams([
        ['__EVENTTARGET', target],
        ['__EVENTARGUMENT', ''],
        ['__RequestVerificationToken', app.csrf],
        ...Object.entries(values).map(([key, value]) => [controls.names + key, value]),
        ...extra,
      ]),
    });
  return { app, post, route, controls, root };
}

async function initializeFile(app, headers) {
  const response = await fetch(app.url + '/_api/file/InitializeFileUpload/note', { method: 'POST', headers });
  const visitor = response.headers.get('set-cookie');
  if (visitor) headers.cookie = [headers.cookie, visitor.split(';', 1)[0]].filter(Boolean).join('; ');
  return response;
}

async function pendingFileBlock(app, headers, annotationId, token) {
  let request, serverClosed;
  const reading = new Promise((resolve) =>
    app.server.once('request', (req) => {
      serverClosed = new Promise((closed) => req.once('close', closed));
      req.once('readable', resolve);
    }),
  );
  const response = new Promise((resolve, reject) => {
    request = http.request(
      app.url + `/_api/file/UploadFileBlock/note?noteId=${annotationId}&offset=0`,
      {
        method: 'PUT',
        headers: { ...headers, 'x-ms-file-continuation-token': token, 'content-length': '3' },
      },
      (value) => {
        value.resume();
        value.once('end', () => resolve(value.statusCode));
      },
    );
    request.on('error', reject);
    request.write('a');
  });
  await reading;
  return { response, serverClosed, end: () => request.end('bc'), destroy: () => request.destroy() };
}

test('URLencoded postback saves only the exact selected form and returns source-configured inline HTML', async (t) => {
  const { app, post } = await fixture(t);
  const first = nativeFormControlIds('entityform', 'first');
  const response = await post({ title: '<b>Owned</b>', description: 'A\r\nB', count: '3' }, [
    [first.names + 'title', 'Forged first'],
    ['recordId', 'first-row'],
  ]);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  const html = await response.text();
  assert.match(html, /id="MessageLabel">Saved source message/);
  assert.match(html, /value="&lt;b&gt;Owned&lt;\/b&gt;"/);
  assert.deepEqual(
    app.store.snapshot().tables.sample.map((row) => [row.sampleid, row.title]),
    [
      ['first-row', 'First'],
      ['second-row', '<b>Owned</b>'],
    ],
  );
  assert.equal(app.store.snapshot().tables.sample[1].description, 'A\nB');
  assert.equal(app.store.snapshot().tables.sample[1].count, 3);
});

test('source redirect retains the exact service target and appended record key', async (t) => {
  const { post } = await fixture(t, { redirect: true });
  const response = await post({ title: 'Redirected' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/done/?source=owned&row=second-row');
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
});

test('lookup postbacks use only the declared target, preserve omission and clear an explicit empty control', async (t) => {
  const { app, post, controls } = await fixture(t, { lookup: true });
  const row = () => app.store.snapshot().tables.sample.find((item) => item.sampleid === 'second-row');
  assert.equal(
    (
      await post({ title: 'Account linked', customerid: 'owned-account' }, [
        [controls.names + 'customerid_entityname', 'account'],
      ])
    ).status,
    200,
  );
  assert.equal(row().customerid.id, 'owned-account');
  assert.equal(row().customerid.logical_name, 'account');
  assert.equal((await post({ title: 'Lookup omitted' })).status, 200);
  assert.equal(row().customerid.id, 'owned-account');
  assert.equal(
    (
      await post({ title: 'Contact linked', customerid: 'owned-contact' }, [
        [controls.names + 'customerid_entityname', 'contact'],
      ])
    ).status,
    200,
  );
  assert.equal(row().customerid.logical_name, 'contact');
  assert.equal((await post({ title: 'Lookup cleared', customerid: '' })).status, 200);
  assert.equal(row().customerid, null);
  assert.equal(
    (
      await post({ title: 'Unselected empty native lookup', customerid: '' }, [
        [controls.names + 'customerid_entityname', ''],
      ])
    ).status,
    200,
  );
  assert.equal(row().customerid, null);
});

test('unknown, ambiguous and repeated lookup targets cannot mutate the selected row', async (t) => {
  const { app, post, controls } = await fixture(t, { lookup: true });
  const before = app.store.snapshot().tables.sample;
  for (const targets of [[], ['unknown'], ['account', 'contact']]) {
    const response = await post(
      { title: 'Must not save', customerid: 'owned-account' },
      targets.map((value) => [controls.names + 'customerid_entityname', value]),
    );
    assert.equal(response.status, 400);
    assert.deepEqual(app.store.snapshot().tables.sample, before);
  }
});

// @test-kind contract: a lookup postback that cannot be bound names the column, the tables and the candidate relationships
test('an unresolved or ambiguous lookup names its column, posted table and candidate relationships', async (t) => {
  const { app, post, controls } = await fixture(t, { lookup: true });
  const candidates = 'candidate relationships: customer_account (account), customer_contact (contact).';
  const refused = async (targets) => {
    const response = await post(
      { title: 'Must not save', customerid: 'owned-account' },
      targets.map((value) => [controls.names + 'customerid_entityname', value]),
    );
    assert.equal(response.status, 400);
    return (await response.text()).replaceAll('&#39;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>');
  };
  const column = "column 'customerid' of table 'sample'";
  const message = (reason, posted) => `${reason}: ${column}, posted lookup table ${posted}; ${candidates}`;
  const unresolved = 'Native lookup target is unresolved';
  assert.ok((await refused(['x_unknown'])).includes(message(unresolved, "'x_unknown'")));
  assert.ok((await refused([])).includes(message(unresolved, 'none')));
  assert.ok(
    (await refused(['account', 'contact'])).includes(message('Ambiguous native lookup target', "'account', 'contact'")),
  );
  // A posted value is bounded and escaped where it is shown.
  const hostile = '<script>' + 'x'.repeat(400);
  const page = await post({ title: 'Must not save', customerid: 'owned-account' }, [
    [controls.names + 'customerid_entityname', hostile],
  ]);
  const text = await page.text();
  assert.ok(!text.includes('<script>x'));
  assert.ok(!text.includes('x'.repeat(200)));
  // A missing relationship in the mappings.
  app.store.state.mappings.sample.relationships = {};
  assert.ok(
    (await refused(['account'])).includes(
      `${unresolved}: ${column}, posted lookup table 'account'; candidate relationships: none.`,
    ),
  );
});

test('native field validation renders HTML200 with posted escaped values and no saved change', async (t) => {
  const { app, post } = await fixture(t);
  const response = await post({ title: '', description: '<script>unexecuted</script>', count: 'bad' });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Title is a required field/);
  assert.match(html, /must be a valid integer/);
  assert.match(html, /value="bad"[^>]*id="count"/);
  assert.match(html, /&lt;script&gt;unexecuted&lt;\/script&gt;/);
  assert.equal(app.store.snapshot().tables.sample[1].title, 'Second');
});

test('advanced URLencoded submission follows its own visitor session and previous-step action', async (t) => {
  const { app } = await fixture(t, { wizard: true });
  const ids = nativeFormControlIds('webform', 'wizard');
  const response = await fetch(app.url + '/', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams([
      ['__EVENTTARGET', ids.buttons + 'NextButton'],
      ['__RequestVerificationToken', app.csrf],
      [ids.names + 'title', 'Visitor created'],
      ['stepId', 'forged'],
      ['sessionid', 'forged'],
    ]),
  });
  assert.equal(response.status, 302);
  assert.match(response.headers.get('location'), /stepid=edit/);
  // ASP.NET Response.Redirect: page cache headers without Vary and the "Object moved" body.
  assert.equal(response.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  assert.equal(response.headers.get('pragma'), 'no-cache');
  assert.equal(response.headers.get('expires'), '-1');
  assert.equal(response.headers.get('vary'), null);
  assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(
    await response.text(),
    /^<html><head><title>Object moved<\/title><\/head><body>\r\n<h2>Object moved to <a href="[^"]*stepid=edit[^"]*">here<\/a>\.<\/h2>\r\n<\/body><\/html>\r\n$/,
  );
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const next = await fetch(app.url + response.headers.get('location'), { headers: { cookie } });
  const html = await next.text();
  assert.match(html, /value="Visitor created"/);
  const previous = await fetch(app.url + response.headers.get('location'), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams([
      ['__EVENTTARGET', ids.buttons + 'PreviousButton'],
      ['__RequestVerificationToken', app.csrf],
      [ids.names + 'title', 'Ignored previous'],
    ]),
  });
  assert.equal(previous.status, 302);
  assert.match(previous.headers.get('location'), /stepid=create/);
  assert.equal(app.store.snapshot().tables.sample.filter((row) => row.title === 'Visitor created').length, 1);
  assert.equal(
    app.store.snapshot().tables.sample.some((row) => row.title === 'Ignored previous'),
    false,
  );
});

// @test-kind security: a postback without the CSRF token, or to a read-only control, never saves
test('CSRF, duplicate scalar, unknown targets and read-only controls retain failure status and never save', async (t) => {
  const { app, post, controls } = await fixture(t, { readOnly: true });
  const noToken = await fetch(app.url + '/?secondrow=second-row', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: '__EVENTTARGET=forged',
  });
  assert.equal(noToken.status, 403);
  assert.equal((await post({ title: 'Unknown' }, [], 'unknown')).status, 400);
  assert.equal((await post({ title: 'Duplicated' }, [[controls.names + 'title', 'second']])).status, 400);
  assert.equal((await post({}, [], nativeFormControlIds('entityform', 'first').buttons + 'UpdateButton')).status, 400);
  assert.deepEqual(
    app.store.snapshot().tables.sample.map((row) => row.title),
    ['First', 'Second'],
  );
});

// @test-kind compatibility: Microsoft Learn, Dataverse Liquid tags (entityform and webform): only a single entityform or webform tag is rendered per page; tags after the first are not rendered.
test('a page whose second entityform tag is not rendered refuses a postback addressed to that form and saves nothing', async (t) => {
  const { app, post, route, controls } = await fixture(t, { forms: ['First', 'Second'] });
  const html = await (await fetch(app.url + route)).text();
  assert.ok(html.includes(nativeFormControlIds('entityform', 'first').buttons));
  assert.ok(!html.includes(controls.buttons));
  const refused = await post({ title: 'Must not save' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /Native postback target is unknown or ambiguous/);
  assert.deepEqual(
    app.store.snapshot().tables.sample.map((row) => row.title),
    ['First', 'Second'],
  );
});

// @test-kind contract: the form action endpoint, which the buttons of the table-specific actions use, rechecks author-owned FetchXML before a write. The button of Activate posts to its service (recorded 2026-12-24 on a Power Pages site, two runs).
test('a filtered state action refuses a stale button request and updates only the selected eligible record', async (t) => {
  const { app, route } = await fixture(t, {
    actionSettings: {
      Actions: [
        {
          Type: 'ActivateAction',
          ButtonLabel: 'Reopen entry',
          FilterCriteria:
            '<fetch><entity name="sample"><attribute name="sampleid"/><filter><condition attribute="title" operator="eq" value="Second"/></filter></entity></fetch>',
        },
      ],
    },
  });
  for (const row of ['first-row', 'second-row'])
    await app.store.update('sample', row, { statecode: 1, statuscode: 2 }, { admin: true });
  const page = await (await fetch(app.url + route)).text();
  assert.match(page, /<button class="activate-link [^"]*" data-url="\/_services\/action-activate\//);
  assert.match(page, /&quot;ActivateActionLink&quot;:{&quot;Type&quot;:18,&quot;Enabled&quot;:true,/);
  const submitUrl = '/__sim/forms/entityform/second/submit';
  const script = await fs.readFile(new URL('../lib/entity-grid-compat.js', import.meta.url), 'utf8');
  const begin = script.indexOf('  function formActionClick(');
  const end = script.indexOf("  document.addEventListener('click'", begin);
  const handler = new Function('location', 'post', script.slice(begin, end) + '\nreturn formActionClick;');
  const submit = async (recordId = 'second-row') => {
    let response;
    const location = new URL(route, app.url);
    location.reload = () => {};
    const click = handler(location, (url, body) => {
      response = fetch(app.url + url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', __RequestVerificationToken: app.portalToken },
        body: JSON.stringify(body),
      });
      return response;
    });
    const control = { querySelector: (selector) => ({ value: selector.includes('EntityName') ? 'sample' : recordId }) };
    const rendered = {
      closest: () => ({ closest: () => control }),
      getAttribute: (name) => (name === 'data-url' ? submitUrl : null),
      classList: { contains: () => false },
      dataset: { ppFormAction: 'activate', ppActionIndex: '0' },
    };
    await click({ target: { closest: () => rendered }, preventDefault() {} });
    return response;
  };

  await app.store.update('sample', 'second-row', { title: 'Ineligible after render' }, { admin: true });
  const stale = await submit();
  assert.equal(stale.status, 403);
  assert.equal((await stale.json()).error.code, 'FormActionNotEnabled');
  // The button is hidden by the page script, not absent (recorded 2026-12-24, two runs).
  const ineligible = await (await fetch(app.url + route)).text();
  assert.match(ineligible, /<button class="activate-link /);
  assert.match(ineligible, /&quot;ActivateActionLink&quot;:{&quot;Type&quot;:18,&quot;Enabled&quot;:false,/);
  assert.equal(app.store.state.tables.sample[1].statecode, 1);

  await app.store.update('sample', 'second-row', { title: 'Second' }, { admin: true });
  const other = await submit('first-row');
  assert.equal(other.status, 403);
  assert.equal((await other.json()).error.code, 'FormRecordMismatch');
  assert.equal((await submit()).status, 200);
  assert.equal(app.store.state.tables.sample[1].statecode, 0);
  assert.equal(app.store.state.tables.sample[1].statuscode, 1);
  assert.equal(app.store.state.tables.sample[0].statecode, 1);
});

test('a local state action writes nothing when a publication is waiting, and commits when a reload starts during its write', async (t) => {
  const { app, root } = await fixture(t, { actionSettings: { Actions: [{ Type: 'DeactivateAction' }] } });
  const actionRequest = () =>
    fetch(app.url + '/__sim/forms/entityform/second/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.portalToken },
      body: JSON.stringify({
        action: 'deactivate',
        recordId: 'second-row',
        values: {},
        query: { secondrow: 'second-row' },
      }),
    });
  const write = [app.store.recordPipeline, 'updateInternal'];
  const update = t.mock.method(...write);
  const response = await actionDuringPublication(t, { app, start: actionRequest });
  assert.equal(update.mock.callCount(), 0, 'the refused action never wrote');
  update.mock.restore();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'SourceRefreshConflict');
  assert.notEqual(app.store.state.tables.sample[1].statecode, 1);
  const { revision } = app.state().status;
  const committed = await reloadDuringAction(t, {
    app,
    sourcePath: path.join(root, 'Second.basicform.yml'),
    write,
    start: actionRequest,
  });
  assert.equal(committed.status, 200, await committed.text());
  assert.equal(app.store.state.tables.sample[1].statecode, 1, 'the reload keeps the committed action');
  assert.ok(app.state().status.revision > revision, 'the reload published after it');
});

test('default JSON route and JSON profile remain unchanged', async (t) => {
  const { app, post, route } = await fixture(t, { transport: 'json' });
  assert.equal((await post({ title: 'Unaccepted transport' })).status, 405);
  const response = await fetch(app.url + '/__sim/forms/entityform/second/submit', {
    method: 'POST',
    headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf },
    body: JSON.stringify({ recordId: 'second-row', values: { title: 'JSON saved' }, pageUrl: route }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).outcome.message, 'Saved source message');
});

// @test-kind security: the selected form's CAPTCHA requirement applies on each submission transport.
test('both basic form transports reject CAPTCHA-required saves and honor the configured signed-in exemption', async (t) => {
  const { app, post, route } = await fixture(t, { captcha: 'anonymous' });
  const native = await post({ title: 'Native attempt' });
  assert.equal(native.status, 200);
  assert.match(await native.text(), /Captcha is incorrect, please re-enter captcha/);

  const submitJson = (title, headers = {}) =>
    fetch(app.url + '/__sim/forms/entityform/second/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf, ...headers },
      body: JSON.stringify({ recordId: 'second-row', values: { title }, pageUrl: route }),
    });
  const refused = await submitJson('JSON attempt');
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error.code, 'CaptchaInvalid');
  assert.equal(app.store.state.tables.sample[1].title, 'Second');

  const signedIn = { cookie: app.signIn('owned-contact').cookieHeader };
  const accepted = await submitJson('Signed-in edit', signedIn);
  assert.equal(accepted.status, 200);
  assert.equal(app.store.state.tables.sample[1].title, 'Signed-in edit');
});

// @test-kind security: a CAPTCHA-enabled advanced step refuses saving when the exported setting requires it for authenticated visitors.
test('JSON submissions to an advanced step enforce CAPTCHA when it is required for signed-in visitors', async (t) => {
  const { app } = await fixture(t, { wizard: true, captcha: 'all' });
  const response = await fetch(app.url + '/__sim/forms/webform/wizard/submit', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      __RequestVerificationToken: app.csrf,
      cookie: app.signIn('owned-contact').cookieHeader,
    },
    body: JSON.stringify({ values: { title: 'Attempted create' } }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'CaptchaInvalid');
  assert.equal(app.store.state.tables.sample.length, 2);
  assert.equal(app.store.state.portalFormSessions?.length ?? 0, 0);
});

// @test-kind security: a trusted local CAPTCHA fixture requires a rendered visitor-bound one-time proof on either form transport.
test('a trusted local CAPTCHA fixture accepts one solved challenge through either form transport', async (t) => {
  for (const transport of ['postback', 'json']) {
    await t.test(transport, async (sub) => {
      const { app, post, route, controls } = await fixture(sub, {
        captcha: 'anonymous',
        captchaFixture: true,
        transport,
      });
      const page = await fetch(app.url + route);
      const cookie = page.headers.get('set-cookie').split(';')[0];
      const html = await page.text();
      assert.match(html, /What is 2 \+ 3\?/);
      const challengeId = html.match(/data-pp-captcha-challenge[^>]*value="([a-f0-9-]+)"/)[1];
      const submit = (title, browser = cookie) =>
        transport === 'json'
          ? fetch(app.url + '/__sim/forms/entityform/second/submit', {
              method: 'POST',
              headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf, cookie: browser },
              body: JSON.stringify({
                recordId: 'second-row',
                values: { title },
                captchaProofToken: { challengeId, answer: '5' },
                pageUrl: route,
              }),
            })
          : post(
              { title },
              [
                [controls.names + 'captcha$FixtureChallengeToken', challengeId],
                [controls.names + 'captcha$FixtureAnswerToken', '5'],
              ],
              undefined,
              { cookie: browser },
            );
      const refuse = async (response) => {
        if (transport === 'json') {
          assert.equal(response.status, 400);
          assert.equal((await response.json()).error.code, 'CaptchaInvalid');
        } else {
          assert.equal(response.status, 200);
          assert.match(await response.text(), /Captcha is incorrect, please re-enter captcha/);
        }
      };
      await refuse(await submit('Different visitor', ''));
      assert.equal(app.store.state.tables.sample[1].title, 'Second');
      const accepted = await submit('Solved');
      assert.equal(accepted.status, 200);
      assert.equal(app.store.state.tables.sample[1].title, 'Solved');
      await accepted.arrayBuffer();
      await refuse(await submit('Replayed'));
      assert.equal(app.store.state.tables.sample[1].title, 'Solved');
    });
  }
});

// @test-kind security: a refused JSON-transport answer spends its challenge and carries the next one for the same visitor, which then saves; a postback refusal re-renders its own (the HEAD test counts one challenge per refusal)
test('a refused JSON CAPTCHA answer carries the next challenge of the same visitor', async (t) => {
  const { app, route } = await fixture(t, { captcha: 'anonymous', captchaFixture: true, transport: 'json' });
  const page = await fetch(app.url + route);
  const cookie = page.headers.get('set-cookie').split(';')[0];
  const first = (await page.text()).match(/data-pp-captcha-challenge[^>]*value="([a-f0-9-]+)"/)[1];
  const submit = (title, challengeId, answer) =>
    fetch(app.url + '/__sim/forms/entityform/second/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: app.csrf, cookie },
      body: JSON.stringify({
        recordId: 'second-row',
        values: { title },
        captchaProofToken: { challengeId, answer },
        pageUrl: route,
      }),
    });
  const refused = await submit('Wrong', first, '4');
  assert.equal(refused.status, 400);
  const [error] = (await refused.json()).error.validationErrors;
  assert.deepEqual([error.field, error.code, error.challenge.prompt], ['captcha', 'CaptchaInvalid', 'What is 2 + 3?']);
  assert.notEqual(error.challenge.id, first);
  assert.equal(Object.hasOwn(error.challenge, 'answer'), false);
  assert.equal((await submit('Spent', first, '5')).status, 400);
  const saved = await submit('Renewed', error.challenge.id, '5');
  assert.equal(saved.status, 200);
  await saved.arrayBuffer();
  assert.equal(app.store.state.tables.sample[1].title, 'Renewed');
});

// @test-kind security: committed admin resets invalidate outstanding form and registration fixture challenges without discarding them on rollback.
test('CAPTCHA challenges survive a failed reset and expire after a committed reset on both surfaces', async (t) => {
  const { app, route, controls } = await fixture(t, {
    captcha: 'anonymous',
    captchaFixture: true,
    registrationCaptcha: true,
  });
  const browser = client(app);
  const registration = '/Account/Login/Register';
  const reset = () => fetch(app.url + '/_sim/api/reset', { method: 'POST', headers: { 'x-sim-csrf': app.csrf } });
  const formProof = async () => {
    const page = await browser.request(route);
    const html = await page.text();
    assert.equal(page.status, 200);
    return html.match(/data-pp-captcha-challenge[^>]*value="([a-f0-9-]+)"/)[1];
  };
  const registrationProof = async () => {
    const page = await browser.request(registration);
    assert.equal(page.status, 200);
    const { CaptchaChallengeToken } = hiddenFields(await page.text());
    assert.match(CaptchaChallengeToken, /^[a-f0-9-]{36}$/);
    return CaptchaChallengeToken;
  };
  const submitJson = async (title, challengeId) =>
    browser.request('/__sim/forms/entityform/second/submit', {
      method: 'POST',
      headers: { 'content-type': 'application/json', __RequestVerificationToken: await browser.token() },
      body: JSON.stringify({
        recordId: 'second-row',
        values: { title },
        captchaProofToken: { challengeId, answer: '5' },
        pageUrl: route,
      }),
    });
  const submitNative = async (title, challengeId) =>
    browser.request(
      route,
      formBody({
        __EVENTTARGET: controls.buttons + 'UpdateButton',
        __EVENTARGUMENT: '',
        __RequestVerificationToken: await browser.token(),
        [controls.names + 'title']: title,
        [controls.names + 'captcha$FixtureChallengeToken']: challengeId,
        [controls.names + 'captcha$FixtureAnswerToken']: '5',
      }),
    );
  // The registration page's WebForms controls (hosted session F4 AUTH-04g).
  const control = 'ctl00$ctl00$ContentContainer$MainContent$MainContent$';
  const register = async (username, challengeId) =>
    browser.request(
      registration,
      formBody({
        __RequestVerificationToken: await browser.token(),
        [control + 'UserNameTextBox']: username,
        [control + 'EmailTextBox']: `${username}@example.test`,
        [control + 'PasswordTextBox']: 'Fixture-reset-14',
        [control + 'ConfirmPasswordTextBox']: 'Fixture-reset-14',
        CaptchaChallengeToken: challengeId,
        CaptchaAnswerToken: '5',
      }),
    );

  const initialContacts = app.store.state.tables.contact.length;
  await app.store.update('sample', 'second-row', { title: 'Before reset' }, { admin: true });
  const beforeFailedForm = await formProof();
  const beforeFailedRegistration = await registrationProof();
  const persist = app.store.save;
  let failedSave = false;
  app.store.save = async () => {
    failedSave = true;
    throw new Error('Synthetic reset persistence failure');
  };
  try {
    const failed = await reset();
    assert.equal(failed.status, 500);
    await failed.arrayBuffer();
  } finally {
    app.store.save = persist;
  }
  assert.equal(failedSave, true);
  assert.equal(app.store.state.tables.sample[1].title, 'Before reset');
  assert.equal((await submitJson('Survived failure', beforeFailedForm)).status, 200);
  const saved = await register('before-reset', beforeFailedRegistration);
  assert.equal(saved.status, 200);
  assert.match(await saved.text(), /Confirm your email before signing in/);
  assert.equal(app.store.state.tables.contact.length, initialContacts + 1);

  const beforeReset = { json: await formProof(), native: await formProof(), registration: await registrationProof() };
  const committed = await reset();
  assert.equal(committed.status, 200);
  await committed.arrayBuffer();
  const rejectedJson = await submitJson('Stale JSON challenge', beforeReset.json);
  const rejectedNative = await submitNative('Stale native challenge', beforeReset.native);
  const rejectedRegistration = await register('after-reset', beforeReset.registration);
  const [json, native, registrationPage] = await Promise.all([
    rejectedJson.json(),
    rejectedNative.text(),
    rejectedRegistration.text(),
  ]);
  // The registration page re-renders its CAPTCHA refusal with 200, as it does the platform's messages.
  assert.deepEqual([rejectedJson.status, rejectedNative.status, rejectedRegistration.status], [400, 200, 200]);
  assert.equal(json.error.code, 'CaptchaInvalid');
  assert.match(native, /Captcha is incorrect, please re-enter captcha/);
  assert.match(registrationPage, /CAPTCHA answer is incorrect or expired/);
  assert.equal(app.store.state.tables.sample[1].title, 'Second');
  assert.equal(app.store.state.tables.contact.length, initialContacts);
  assert.equal((await submitJson('Fresh challenge', await formProof())).status, 200);
  assert.equal((await register('after-reset', await registrationProof())).status, 200);
  assert.equal(app.store.state.tables.contact.length, initialContacts + 1);
});

// @test-kind security: HEAD requests do not allocate one-use fixture proofs for known visitors.
test('CAPTCHA HEAD requests issue no challenge and native validation still renews it', async (t) => {
  const issued = [];
  const { app, route, controls } = await fixture(t, {
    captcha: 'anonymous',
    captchaFixture: ({ surface }) => {
      issued.push(surface);
      return { prompt: 'What is 2 + 3?', answer: '5' };
    },
    registrationCaptcha: true,
  });
  const browser = client(app);
  const registration = '/Account/Login/Register';
  const challengeId = (html) => html.match(/data-pp-captcha-challenge[^>]*value="([a-f0-9-]+)"/)[1];
  const original = challengeId(await (await browser.request(route)).text());
  const registrationPage = await browser.request(registration);
  assert.equal(registrationPage.status, 200);
  await registrationPage.arrayBuffer();
  assert.deepEqual(issued, ['entityform', 'registration']);

  for (const target of [route, registration]) {
    const response = await browser.request(target, { method: 'HEAD' });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '');
  }
  assert.deepEqual(issued, ['entityform', 'registration']);

  const submit = async (challenge, answer) =>
    browser.request(
      route,
      formBody({
        __EVENTTARGET: controls.buttons + 'UpdateButton',
        __EVENTARGUMENT: '',
        __RequestVerificationToken: await browser.token(),
        [controls.names + 'title']: 'Solved with the renewed challenge',
        [controls.names + 'captcha$FixtureChallengeToken']: challenge,
        [controls.names + 'captcha$FixtureAnswerToken']: answer,
      }),
    );
  const invalid = await submit(original, '7');
  assert.equal(invalid.status, 200);
  const body = await invalid.text();
  assert.match(body, /Captcha is incorrect, please re-enter captcha/);
  const renewed = challengeId(body);
  assert.notEqual(renewed, original);
  assert.deepEqual(issued, ['entityform', 'registration', 'entityform']);
  assert.equal(app.store.state.tables.sample[1].title, 'Second');
  const accepted = await submit(renewed, '5');
  assert.equal(accepted.status, 200);
  assert.match(await accepted.text(), /Saved source message/);
  assert.equal(app.store.state.tables.sample[1].title, 'Solved with the renewed challenge');
});

// @test-kind security: trace capture treats both CAPTCHA transport fields as credentials.
test('CAPTCHA fixture proofs are redacted from full request traces', () => {
  const challenge = 'control$captcha$FixtureChallengeToken';
  const answer = 'control$captcha$FixtureAnswerToken';
  assert.deepEqual(redactPayload({ [challenge]: 'challenge', [answer]: 'answer' }).value, {
    [challenge]: '[redacted]',
    [answer]: '[redacted]',
  });
  assert.deepEqual(redactPayload({ captchaProofToken: { challengeId: 'challenge', answer: 'answer' } }).value, {
    captchaProofToken: '[redacted]',
  });
});

// @test-kind security: authorizing external writes prevents local fixture challenge issuance.
test('a CAPTCHA fixture is unavailable when the runtime is authorized for live writes', async (t) => {
  const { app, route } = await fixture(t, { captcha: 'anonymous', captchaFixture: true, allowLiveWrites: true });
  const html = await (await fetch(app.url + route)).text();
  assert.match(html, /pp-captcha/);
  assert.doesNotMatch(html, /data-pp-captcha-challenge/);
});

// @test-kind security: the attach-file API stages nothing without the token
test('the attach-file API stages a file under an annotation id only with the token and in order', async (t) => {
  const { app } = await fixture(t);
  const headers = {
    __RequestVerificationToken: app.csrf,
    'x-ms-file-name': 'a.txt',
    'x-ms-file-size': '3',
    'x-ms-file-type': 'text/plain',
    'content-type': 'text/plain',
  };
  assert.equal(
    (
      await fetch(app.url + '/_api/file/InitializeFileUpload/note?formId=f&formType=basic&regardingId=', {
        method: 'POST',
        headers: { ...headers, __RequestVerificationToken: 'wrong' },
      })
    ).status,
    403,
  );
  const started = await initializeFile(app, headers);
  assert.equal(started.status, 200);
  assert.equal(started.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
  assert.equal(started.headers.get('vary'), 'Accept-Encoding');
  assert.equal(started.headers.get('x-frame-options'), 'SAMEORIGIN');
  const { AnnotationId, FileContinuationToken } = await started.json();
  assert.match(AnnotationId, /^[0-9a-f-]{36}$/);
  const block = (offset, token = FileContinuationToken) =>
    fetch(
      app.url +
        `/_api/file/UploadFileBlock/note?chunkSize=3&fileSize=3&formId=f&formType=basic&noteId=${AnnotationId}&offset=${offset}`,
      { method: 'PUT', headers: { ...headers, 'x-ms-file-continuation-token': token }, body: 'abc' },
    );
  // @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs: an invented continuation token on the visitor's own upload is refused with 400 AU00036
  await t.test('a forged continuation token on an own upload answers 400 AU00036', async () => {
    const forged = await block(0, 'forged');
    assert.equal(forged.status, 400);
    assert.equal(await forged.text(), '{"ErrorCode":"AU00036","ErrorMessage":null}');
  });
  assert.equal((await block(1)).status, 400);
  assert.equal((await block(0)).status, 204);
});

test('overlapping file blocks cannot both commit the same offset', async (t) => {
  const { app } = await fixture(t);
  const headers = { __RequestVerificationToken: app.csrf, 'x-ms-file-name': 'parallel.txt', 'x-ms-file-size': '6' };
  const { AnnotationId, FileContinuationToken } = await initializeFile(app, headers).then((response) =>
    response.json(),
  );
  const first = await pendingFileBlock(app, headers, AnnotationId, FileContinuationToken);
  const second = await pendingFileBlock(app, headers, AnnotationId, FileContinuationToken);
  try {
    first.end();
    assert.equal(await first.response, 204);
    second.end();
    assert.equal(await second.response, 400);
  } finally {
    first.destroy();
    second.destroy();
  }
  const next = await fetch(app.url + `/_api/file/UploadFileBlock/note?noteId=${AnnotationId}&offset=3`, {
    method: 'PUT',
    headers: { ...headers, 'x-ms-file-continuation-token': FileContinuationToken },
    body: 'def',
  });
  assert.equal(next.status, 204, 'A rejected duplicate preserves the valid next offset');
});

test('aborted or expired slow upload bodies never commit a partial block', async (t) => {
  const { app } = await fixture(t);
  const headers = { __RequestVerificationToken: app.csrf, 'x-ms-file-name': 'slow.txt', 'x-ms-file-size': '3' };
  const initialize = () => initializeFile(app, headers).then((response) => response.json());
  const first = await initialize();
  const aborted = await pendingFileBlock(app, headers, first.AnnotationId, first.FileContinuationToken);
  const rejection = assert.rejects(aborted.response, /socket hang up/);
  aborted.destroy();
  await rejection;
  await aborted.serverClosed;
  assert.equal(
    (
      await fetch(app.url + `/_api/file/UploadFileBlock/note?noteId=${first.AnnotationId}&offset=0`, {
        method: 'PUT',
        headers: { ...headers, 'x-ms-file-continuation-token': first.FileContinuationToken },
        body: 'abc',
      })
    ).status,
    204,
  );
  const second = await initialize();
  const expired = await pendingFileBlock(app, headers, second.AnnotationId, second.FileContinuationToken);
  const now = Date.now;
  try {
    const future = now() + 3600001;
    Date.now = () => future;
    expired.end();
    assert.equal(await expired.response, 404);
  } finally {
    Date.now = now;
    expired.destroy();
  }
});

// @test-kind security: one visitor's upload cannot evict another visitor's staged file
test('staging capacity rejects a new upload without evicting an existing visitor file', async (t) => {
  const { app } = await fixture(t);
  const headers = { __RequestVerificationToken: app.csrf, 'x-ms-file-name': 'bounded.txt', 'x-ms-file-size': '1' };
  const initialize = () => initializeFile(app, headers);
  assert.equal(
    (
      await fetch(app.url + '/_api/file/InitializeFileUpload/note', {
        method: 'POST',
        headers: { ...headers, 'x-ms-file-size': '1.5' },
      })
    ).status,
    400,
  );
  const first = await initialize().then((response) => response.json());
  for (let index = 1; index < 50; index++) {
    const response = await initialize();
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  const rejected = await initialize();
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error.code, 'StagedUploadLimit');
  assert.equal(
    (
      await fetch(app.url + `/_api/file/UploadFileBlock/note?noteId=${first.AnnotationId}&offset=0`, {
        method: 'PUT',
        headers: { ...headers, 'x-ms-file-continuation-token': first.FileContinuationToken },
        body: 'a',
      })
    ).status,
    204,
  );
});

test('staged attachments survive failed validation and are consumed only once by a committed postback', async (t) => {
  const { app, post: postForm, controls } = await fixture(t, { attachments: true, maxFiles: 2 });
  const headers = {
    __RequestVerificationToken: app.csrf,
    'x-ms-file-name': '<draft>.txt',
    'x-ms-file-size': '3',
    'x-ms-file-type': 'text/plain',
  };
  const staged = await initializeFile(app, headers).then((response) => response.json());
  const post = (values, extra) => postForm(values, extra, undefined, { cookie: headers.cookie });
  assert.equal(
    (
      await fetch(app.url + `/_api/file/UploadFileBlock/note?noteId=${staged.AnnotationId}&offset=0`, {
        method: 'PUT',
        headers: { ...headers, 'x-ms-file-continuation-token': staged.FileContinuationToken },
        body: 'abc',
      })
    ).status,
    204,
  );
  const fileControls = [
    [controls.names + 'AttachFile_HiddenField_AnnotationIds', JSON.stringify([staged.AnnotationId])],
  ];
  const invalid = await post({ title: '' }, fileControls);
  assert.equal(invalid.status, 200);
  const invalidHtml = await invalid.text();
  assert.match(invalidHtml, /Title is a required field/);
  assert.match(
    invalidHtml,
    new RegExp(`id="AttachFile_HiddenField_AnnotationIds" value="\\[&quot;${staged.AnnotationId}&quot;\\]"`),
  );
  assert.match(invalidHtml, /&lt;draft&gt;\.txt \(3 bytes\)/);
  assert.equal(app.store.state.tables.annotation.length, 0);
  const original = app.store.state.tables.sample[1].title;
  let rejectedNote = false;
  app.store.setPluginPipeline(({ entity, stage }) => {
    if (entity === 'annotation' && stage === 20) {
      rejectedNote = true;
      throw new Error('Synthetic annotation write rejected');
    }
  });
  const denied = await post({ title: 'Failed note' }, fileControls);
  // A provider failure after field validation must preserve both state and staging.
  assert.equal(denied.status, 200);
  await denied.arrayBuffer();
  assert.equal(rejectedNote, true);
  assert.equal(app.store.state.tables.sample[1].title, original);
  assert.equal(app.store.state.tables.annotation.length, 0);
  app.store.setPluginPipeline(
    () => {},
    () => false,
  );
  assert.equal((await post({ title: 'Saved note' }, fileControls)).status, 200);
  assert.equal(app.store.state.tables.annotation.length, 1);
  // The body is read through the portal's note read path: storage routing may hold it outside the row (__blobkey).
  const savedNote = await fetch(app.url + `/_entity/annotation/${app.store.state.tables.annotation[0].annotationid}`);
  assert.equal(savedNote.status, 200);
  assert.equal(Buffer.from(await savedNote.arrayBuffer()).toString('base64'), 'YWJj');
  const repeated = await post({ title: 'Must not duplicate note' }, fileControls);
  assert.equal(repeated.status, 400);
  assert.equal(app.store.state.tables.annotation.length, 1);
  assert.equal(app.store.state.tables.sample[1].title, 'Saved note');
  const next = await initializeFile(app, headers).then((response) => response.json());
  assert.equal(
    (
      await fetch(app.url + `/_api/file/UploadFileBlock/note?noteId=${next.AnnotationId}&offset=0`, {
        method: 'PUT',
        headers: { ...headers, 'x-ms-file-continuation-token': next.FileContinuationToken },
        body: 'abc',
      })
    ).status,
    204,
  );
  const nextControls = [[controls.names + 'AttachFile_HiddenField_AnnotationIds', JSON.stringify([next.AnnotationId])]];
  const raced = await Promise.all(['Concurrent one', 'Concurrent two'].map((title) => post({ title }, nextControls)));
  assert.deepEqual(raced.map((response) => response.status).sort(), [200, 400]);
  await Promise.all(raced.map((response) => response.arrayBuffer()));
  assert.equal(
    app.store.state.tables.annotation.length,
    2,
    'Concurrent postbacks cannot save the same staged file twice',
  );
});

test('a second distinct staged attachment cannot exceed the existing record quota', async (t) => {
  const { app, post, controls } = await fixture(t, { attachments: true });
  const headers = {
    __RequestVerificationToken: app.csrf,
    'x-ms-file-size': '3',
    'x-ms-file-type': 'text/plain',
  };
  const stage = async (name) => {
    headers['x-ms-file-name'] = name;
    const response = await initializeFile(app, headers);
    assert.equal(response.status, 200);
    const { AnnotationId, FileContinuationToken } = await response.json();
    const part = await fetch(app.url + `/_api/file/UploadFileBlock/note?noteId=${AnnotationId}&offset=0`, {
      method: 'PUT',
      headers: { ...headers, 'x-ms-file-continuation-token': FileContinuationToken },
      body: 'abc',
    });
    assert.equal(part.status, 204);
    return [[controls.names + 'AttachFile_HiddenField_AnnotationIds', JSON.stringify([AnnotationId])]];
  };
  const postStaged = async (title, name) => post({ title }, await stage(name), undefined, { cookie: headers.cookie });
  const accepted = await postStaged('One attachment saved', 'first.txt');
  assert.equal(accepted.status, 200);
  assert.match(await accepted.text(), /Saved source message/);

  const refused = await postStaged('Would exceed attachment limit', 'second.txt');
  assert.equal(refused.status, 200);
  assert.match(await refused.text(), /You can upload a maximum of 0 more files/);
  assert.equal(app.store.state.tables.sample[1].title, 'One attachment saved');
  assert.deepEqual(
    app.store.state.tables.annotation.map((note) => note.filename),
    ['first.txt'],
  );
});

// @test-kind security: a staged file is visible only to the visitor and persona that staged it
test('staged files stay private to the browser visitor and persona that initialized them', async (t) => {
  const { app, post, controls } = await fixture(t, { attachments: true });
  app.store.state.tables.contact.push({ contactid: 'other-contact' });
  const signed = app.signIn('owned-contact').cookieHeader;
  const first = {
    cookie: signed,
    __RequestVerificationToken: app.csrf,
    'x-ms-file-name': 'private.txt',
    'x-ms-file-size': '3',
  };
  const second = { ...first };
  const staged = await initializeFile(app, first).then((response) => response.json());
  await initializeFile(app, second).then((response) => response.arrayBuffer());
  const block = (headers, { id = staged.AnnotationId, token = staged.FileContinuationToken } = {}) =>
    fetch(app.url + `/_api/file/UploadFileBlock/note?noteId=${id}&offset=0`, {
      method: 'PUT',
      headers: { ...headers, 'x-ms-file-continuation-token': token },
      body: 'abc',
    });
  // Someone else's upload cannot be told from an unknown one, whatever token is sent.
  const answers = await Promise.all(
    [{}, { token: 'forged' }, { id: '00000000-0000-4000-8000-000000000000' }].map(async (upload) => {
      const response = await block(second, upload);
      return [response.status, (await response.json()).error];
    }),
  );
  assert.equal(answers[0][0], 404);
  assert.deepEqual(answers[1], answers[0]);
  assert.deepEqual(answers[2], answers[0]);
  assert.equal(
    (await block(second)).status,
    404,
    'Another browser with the same contact and stolen token cannot upload',
  );
  assert.equal(
    (await block({ ...first, cookie: first.cookie.replace(signed, app.signIn('other-contact').cookieHeader) })).status,
    404,
    'Changing persona does not inherit an earlier upload',
  );
  assert.equal((await block(first)).status, 204);
  const field = controls.names + 'AttachFile_HiddenField_AnnotationIds';
  const values = [[field, JSON.stringify([staged.AnnotationId])]];
  assert.equal((await post({ title: 'Other browser' }, values, undefined, { cookie: second.cookie })).status, 400);
  assert.equal(
    (
      await post(
        { title: 'Duplicate' },
        [[field, JSON.stringify([staged.AnnotationId, staged.AnnotationId.toUpperCase()])]],
        undefined,
        { cookie: first.cookie },
      )
    ).status,
    400,
  );
  assert.equal(app.store.state.tables.annotation.length, 0);
  assert.equal((await post({ title: 'Own browser' }, values, undefined, { cookie: first.cookie })).status, 200);
  assert.equal(app.store.state.tables.annotation.length, 1);
  assert.equal(app.store.state.tables.sample[1].title, 'Own browser');
});

// The staged name, as the invalid postback re-renders it after its file block has been received.
async function stagedNameShown(app, post, controls, headers) {
  const staged = await initializeFile(app, headers).then((response) => response.json());
  const block = await fetch(app.url + `/_api/file/UploadFileBlock/note?noteId=${staged.AnnotationId}&offset=0`, {
    method: 'PUT',
    headers: { ...headers, 'x-ms-file-continuation-token': staged.FileContinuationToken },
    body: 'abc',
  });
  assert.equal(block.status, 204);
  const controlsValue = [
    [controls.names + 'AttachFile_HiddenField_AnnotationIds', JSON.stringify([staged.AnnotationId])],
  ];
  const invalid = await post({ title: '' }, controlsValue, undefined, { cookie: headers.cookie });
  return invalid.text();
}

// @test-kind unproven: no native capture of the wire form of non-Latin-1 file names exists; the marker header is Mirage's own.
test('an attach-file name sent percent-encoded with the uri-component marker is staged under its decoded name', async (t) => {
  const { app, post, controls } = await fixture(t, { attachments: true });
  const headers = {
    __RequestVerificationToken: app.csrf,
    'x-ms-file-name': encodeURIComponent('отчёт 測試.pdf'),
    'x-ms-file-name-encoding': 'uri-component',
    'x-ms-file-size': '3',
    'x-ms-file-type': 'application/pdf',
  };
  const html = await stagedNameShown(app, post, controls, headers);
  assert.match(html, /отчёт 測試\.pdf \(3 bytes\)/);
});

// @test-kind unproven: no native capture of the wire form of non-Latin-1 file names exists; the marker header is Mirage's own.
test('a malformed percent-escape in an attach-file name with the uri-component marker answers 400', async (t) => {
  const { app } = await fixture(t, { attachments: true });
  const response = await initializeFile(app, {
    __RequestVerificationToken: app.csrf,
    'x-ms-file-name': '100%.pdf',
    'x-ms-file-name-encoding': 'uri-component',
    'x-ms-file-size': '3',
  });
  assert.equal(response.status, 400);
});

// @test-kind unproven: no native capture of the wire form of non-Latin-1 file names exists; the marker header is Mirage's own.
test('an attach-file name without the marker is staged as sent, so a literal percent sign is kept', async (t) => {
  const { app, post, controls } = await fixture(t, { attachments: true });
  const headers = { __RequestVerificationToken: app.csrf, 'x-ms-file-name': '100%.pdf', 'x-ms-file-size': '3' };
  const html = await stagedNameShown(app, post, controls, headers);
  assert.match(html, /100%\.pdf \(3 bytes\)/);
});

// @test-kind security: a control character in an attach-file name is refused before any file is staged, so the name never reaches the staged list or the form.
test('an attach-file name whose percent-encoded control character decodes to U+0000 answers 400', async (t) => {
  const { app } = await fixture(t, { attachments: true });
  const response = await initializeFile(app, {
    __RequestVerificationToken: app.csrf,
    'x-ms-file-name': encodeURIComponent('x\u0000.pdf'),
    'x-ms-file-name-encoding': 'uri-component',
    'x-ms-file-size': '3',
  });
  assert.equal(response.status, 400);
});

// @test-kind security: a directory part of an attach-file name is a path the browser never sends; only the base name may be stored, so a traversal name cannot choose a location.
test('an encoded attach-file name with parent directory parts is staged under its base name', async (t) => {
  const { app, post, controls } = await fixture(t, { attachments: true });
  const headers = {
    __RequestVerificationToken: app.csrf,
    'x-ms-file-name': '..%2F..%2Fx.pdf',
    'x-ms-file-name-encoding': 'uri-component',
    'x-ms-file-size': '3',
    'x-ms-file-type': 'application/pdf',
  };
  const html = await stagedNameShown(app, post, controls, headers);
  assert.match(html, /x\.pdf \(3 bytes\)/);
  assert.doesNotMatch(html, /\.\.\/x\.pdf/);
});

// @test-kind security: a backslash directory part of an attach-file name sent without the marker is removed the same way as a slash part.
test('an attach-file name without the marker keeps only the part after its last backslash', async (t) => {
  const { app, post, controls } = await fixture(t, { attachments: true });
  const headers = { __RequestVerificationToken: app.csrf, 'x-ms-file-name': '..\\x.pdf', 'x-ms-file-size': '3' };
  const html = await stagedNameShown(app, post, controls, headers);
  assert.match(html, /x\.pdf \(3 bytes\)/);
  assert.doesNotMatch(html, /\.\.\\x\.pdf/);
});

// @test-kind security: the dot names are path entries, not file names; a staged file named by one of them could address its parent directory.
test('an attach-file name that is a dot name after its path is removed answers 400', async (t) => {
  const { app } = await fixture(t, { attachments: true });
  for (const name of ['..', '.', 'folder/..']) {
    const response = await initializeFile(app, {
      __RequestVerificationToken: app.csrf,
      'x-ms-file-name': name,
      'x-ms-file-size': '3',
    });
    assert.equal(response.status, 400, name);
  }
});

// @test-kind security: a name longer than 255 UTF-16 code units exceeds the file name length that a file store accepts, so it is refused rather than truncated.
test('an attach-file name of 256 characters answers 400 and one of 255 characters is accepted', async (t) => {
  const { app } = await fixture(t, { attachments: true });
  const sized = (length) => ({
    __RequestVerificationToken: app.csrf,
    'x-ms-file-name': 'a'.repeat(length),
    'x-ms-file-size': '3',
  });
  assert.equal((await initializeFile(app, sized(255))).status, 200);
  assert.equal((await initializeFile(app, sized(256))).status, 400);
});

// @test-kind security: the name checks must not change ordinary non-Latin names, so a valid name with spaces and a percent sign is staged exactly as the visitor named it.
test('a non-Latin attach-file name with spaces and a percent sign is staged under its decoded name', async (t) => {
  const { app, post, controls } = await fixture(t, { attachments: true });
  const headers = {
    __RequestVerificationToken: app.csrf,
    'x-ms-file-name': encodeURIComponent('отчёт 測試 100%.pdf'),
    'x-ms-file-name-encoding': 'uri-component',
    'x-ms-file-size': '3',
    'x-ms-file-type': 'application/pdf',
  };
  const html = await stagedNameShown(app, post, controls, headers);
  assert.ok(html.includes('отчёт 測試 100%.pdf (3 bytes)'));
});
