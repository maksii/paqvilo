// @test-kind unproven: the values a form save writes for on-save settings, a parent record of the query and survey groups are the local model of the documented settings; the hosted answers were not captured
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { ticketSite, basicForm, formMetadata, rowId, CONTACT } from './support/ticket-forms-site.mjs';

const INSERT = { entity: 'x_ticket', mode: 100000000 };
const NAME = { name: 'x_name', type: 'text', label: 'Name' };
const LITERAL = 100000000,
  TODAY = 100000001,
  CURRENT_CONTACT = 100000002;

const onSave = (id, column, type, extra = '') =>
  formMetadata(id, 'new', column, `adx_setvalueonsave: true\nadx_onsavetype: ${type}${extra ? '\n' + extra : ''}`);

/** An insert form that writes the given on-save settings: { column: [type, extra yaml] }. */
const onSaveSite = (
  t,
  settings,
  { onSaveFields, contact = {}, contactFields = {}, options, mode = 'insert', mutate = () => {} },
) =>
  ticketSite(t, {
    liquid: '{% entityform name: "new" %}',
    files: {
      'new.basicform.yml': basicForm('new', mode),
      ...Object.fromEntries(
        Object.entries(settings).map(([column, [type, extra]], index) => [
          `m${index}.basicformmetadata.yml`,
          onSave(`m${index}`, column, type, extra),
        ]),
      ),
    },
    schemas: {
      new: { entity: 'x_ticket', mode: mode === 'edit' ? 100000001 : 100000000, fields: [NAME], onSaveFields },
    },
    mutate: (initial) => {
      Object.assign(initial.tables.contact[0], contact);
      Object.assign(initial.mappings.contact.fields, contactFields);
      mutate(initial);
    },
    options,
  });

const DAY = { name: 'x_day', type: 'date', dataverseType: 'datetime' };
const WHEN = { name: 'x_when', type: 'datetime-local', dataverseType: 'datetime' };

test('an on-save date is a calendar day in a DateOnly column and an instant in a date and time column', async (t) => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  for (const [literal, day, instant, computerZone] of [
    ['12/22/2026', '2026-12-22', '2026-12-22T00:00:00.000Z', 'Asia/Tokyo'],
    ['2026-12-22', '2026-12-22', '2026-12-22T00:00:00.000Z', 'America/Los_Angeles'],
    ['2026-12-22T23:30:00', '2026-12-22', '2026-12-22T23:30:00.000Z', 'America/Los_Angeles'],
    ['2026-12-22T23:30:00-05:00', '2026-12-22', '2026-12-23T04:30:00.000Z', 'Asia/Tokyo'],
    ['12/22/2026 11:30 PM', '2026-12-22', '2026-12-22T23:30:00.000Z', 'Asia/Tokyo'],
    ['12/22/2026 23:30 GMT-05:00', '2026-12-22', '2026-12-23T04:30:00.000Z', 'Asia/Tokyo'],
    ['12/22/2026 01:30 +02:00', '2026-12-22', '2026-12-21T23:30:00.000Z', 'America/Los_Angeles'],
  ]) {
    process.env.TZ = computerZone;
    const extra = `adx_onsavevalue: '${literal}'`;
    // The form schema names no behaviour: the table's own column definition decides.
    const site = await onSaveSite(
      t,
      { x_day: [LITERAL, extra], x_when: [LITERAL, extra] },
      { onSaveFields: [DAY, WHEN] },
    );
    assert.equal((await site.submit('new', 'InsertButton', { x_name: literal })).status, 200);
    assert.equal(site.ticket(literal).x_day, day);
    assert.equal(site.ticket(literal).x_when, instant);
  }
});

test('an on-save date that is not a date is refused and saves nothing', async (t) => {
  for (const literal of ['2026-02-31', 'soon']) {
    const site = await onSaveSite(t, { x_day: [LITERAL, `adx_onsavevalue: '${literal}'`] }, { onSaveFields: [DAY] });
    assert.equal((await site.submit('new', 'InsertButton', { x_name: 'Refused' })).status, 501);
    assert.equal(site.ticket('Refused'), undefined);
  }
});

test('on-save today and a copied contact date keep their day', async (t) => {
  const site = await onSaveSite(
    t,
    { x_day: [CURRENT_CONTACT, 'adx_onsavefromattribute: birthdate'], x_when: [TODAY] },
    {
      onSaveFields: [DAY, { ...WHEN, dateTimeBehavior: 'DateOnly' }],
      contact: { birthdate: '1990-05-06' },
      contactFields: { birthdate: { dataverseType: 'datetime', dateTimeBehavior: 'DateOnly' } },
    },
  );
  const before = new Date(site.app.store.clock.now()).toISOString().slice(0, 10);
  assert.equal((await site.submit('new', 'InsertButton', { x_name: 'Dates' })).status, 200);
  const after = new Date(site.app.store.clock.now()).toISOString().slice(0, 10);
  assert.equal(site.ticket('Dates').x_day, '1990-05-06');
  assert.ok([before, after].includes(site.ticket('Dates').x_when), site.ticket('Dates').x_when);
});

test('an empty column of the current contact clears the on-save target of every type', async (t) => {
  const columns = {
    x_day: ['birthdate', DAY],
    x_count: ['numberofchildren', { name: 'x_count', type: 'number', dataverseType: 'int' }],
    x_amount: ['creditlimit', { name: 'x_amount', type: 'number', dataverseType: 'money' }],
    x_flag: ['donotemail', { name: 'x_flag', type: 'boolean', dataverseType: 'boolean' }],
    x_party: ['parentcustomerid', { name: 'x_party', type: 'lookup', dataverseType: 'customer' }],
    x_customerref: ['x_favourite', { name: 'x_customerref', type: 'lookup', dataverseType: 'lookup' }],
  };
  // Null, and left out of the row as a live answer leaves out an empty column.
  for (const contact of [
    {
      birthdate: null,
      numberofchildren: null,
      creditlimit: null,
      donotemail: null,
      parentcustomerid: null,
      x_favourite: null,
    },
    { numberofchildren: '' },
  ]) {
    const site = await onSaveSite(
      t,
      Object.fromEntries(
        Object.entries(columns).map(([column, [attribute]]) => [
          column,
          [CURRENT_CONTACT, `adx_onsavefromattribute: ${attribute}`],
        ]),
      ),
      {
        mode: 'edit',
        onSaveFields: Object.values(columns).map(([, field]) => field),
        contact,
        contactFields: { x_favourite: { dataverseType: 'lookup' } },
      },
    );
    const stored = await site.api(`/_api/x_tickets(${rowId('d', 1)})`, 'PATCH', {
      x_day: '2026-01-02',
      x_count: 7,
      x_amount: 12.5,
      x_flag: true,
      'x_party_contact@odata.bind': `/contacts(${CONTACT})`,
    });
    assert.equal(stored.status, 204, stored.text);
    const saved = await site.submit('new', 'UpdateButton', { x_name: 'Cleared' }, { route: `/?id=${rowId('d', 1)}` });
    assert.equal(saved.status, 200);
    const row = site.ticket('Cleared');
    for (const column of Object.keys(columns)) assert.equal(row[column] ?? null, null, column);
  }
});

test('an on-save contact column the contact table does not have is still refused', async (t) => {
  const site = await onSaveSite(
    t,
    { x_count: [CURRENT_CONTACT, 'adx_onsavefromattribute: x_missing'] },
    { onSaveFields: [{ name: 'x_count', type: 'number', dataverseType: 'int' }] },
  );
  assert.equal((await site.submit('new', 'InsertButton', { x_name: 'Missing' })).status, 501);
  assert.equal(site.ticket('Missing'), undefined);
});

test('a required field whose on-save contact column is empty answers its required message', async (t) => {
  const count = { name: 'x_count', type: 'number', dataverseType: 'int', label: 'Children', required: true };
  const site = await ticketSite(t, {
    liquid: '{% entityform name: "new" %}',
    files: {
      'new.basicform.yml': basicForm('new', 'insert'),
      'm0.basicformmetadata.yml': onSave('m0', 'x_count', CURRENT_CONTACT, 'adx_onsavefromattribute: numberofchildren'),
    },
    schemas: { new: { ...INSERT, fields: [NAME, count] } },
  });
  const answer = await site.submit('new', 'InsertButton', { x_name: 'Required', x_count: '3' });
  assert.equal(answer.status, 200);
  assert.match(answer.html, /Children is a required field\./);
  assert.equal(site.ticket('Required'), undefined);
});

test('the parent record of the query is the only value of its lookup column', async (t) => {
  const lookups = [
    { name: 'x_party', type: 'lookup', dataverseType: 'customer', label: 'Party', targets: ['x_customer', 'contact'] },
    { name: 'x_customerref', type: 'lookup', dataverseType: 'lookup', label: 'Customer', targets: ['x_customer'] },
  ];
  const site = await ticketSite(t, {
    liquid: '{% entityform name: "new" %}',
    files: { 'new.basicform.yml': basicForm('new', 'insert') },
    schemas: { new: { ...INSERT, fields: [NAME, ...lookups] } },
  });
  const parent = rowId('a', 1);
  const lookup = (column, id, entity) => ({
    [column]: id,
    [`${column}_name`]: id && 'Shown',
    [`${column}_entityname`]: entity,
  });
  for (const [name, column, relationship, posted] of [
    ['Kept', 'x_party', 'x_customer_party', [parent, 'x_customer']],
    ['Same table', 'x_party', 'x_customer_party', [rowId('a', 2), 'x_customer']],
    ['Other table', 'x_party', 'x_customer_party', [CONTACT, 'contact']],
    ['Emptied', 'x_party', 'x_customer_party', ['', '']],
    ['One table', 'x_customerref', 'x_customer_tickets', [rowId('a', 2), 'x_customer']],
    ['One table emptied', 'x_customerref', 'x_customer_tickets', ['', '']],
  ]) {
    const saved = await site.submit(
      'new',
      'InsertButton',
      { x_name: name, ...lookup(column, ...posted) },
      { route: `/?refentity=x_customer&refid=${parent}&refrel=${relationship}` },
    );
    assert.equal(saved.status, 200, name);
    assert.equal(site.ticket(name)?.[column]?.id, parent, name);
    assert.equal(site.ticket(name)[column].logical_name, 'x_customer', name);
  }
});

const SURVEY = [
  NAME,
  { name: 'x_count', type: 'number', dataverseType: 'int', label: 'Alpha' },
  { name: 'x_second', type: 'number', dataverseType: 'int', label: 'Beta' },
  { name: 'x_flag', type: 'boolean', dataverseType: 'boolean', label: 'Red' },
  { name: 'x_other', type: 'boolean', dataverseType: 'boolean', label: 'Blue' },
];
const group = (id, column, style, extra = '') =>
  formMetadata(
    id,
    'new',
    column,
    `adx_controlstyle: ${style}\nadx_groupname: group${style}${extra ? '\n' + extra : ''}`,
  );
const SUM = 100000003,
  RANK = 100000004,
  CHOICES = 100000007;

test('a refused survey group answers the form with its message, the posted values and nothing saved', async (t) => {
  const total =
    'adx_constantsumminimumtotal: 10\nadx_constantsummaximumtotal: 10\nadx_constantsumvalidationerrormessage: Total must be 10';
  const choose =
    'adx_minmultiplechoiceselectedcount: 1\nadx_maxmultiplechoiceselectedcount: 1\nadx_multiplechoicevalidationerrormessage: Choose one colour';
  const choices = [group('m2', 'x_flag', CHOICES, choose), group('m3', 'x_other', CHOICES)];
  for (const [label, metadata, values, messages] of [
    [
      'constant sum with a field error',
      [group('m0', 'x_count', SUM, total), group('m1', 'x_second', SUM)],
      { x_count: '3', x_second: 'abc' },
      // Recorded: no line of the constant sum on a basic form of a signed-in contact.
      ['Beta must be a valid integer value.'],
    ],
    [
      'two groups',
      [group('m0', 'x_count', SUM, total), group('m1', 'x_second', SUM), ...choices],
      { x_count: '3', x_second: '4' },
      ['Choose one colour'],
    ],
    [
      'rank tie',
      [
        group('m0', 'x_count', RANK, 'adx_rankordernotiesvalidationerrormessage: Each rank once'),
        group('m1', 'x_second', RANK),
      ],
      { x_count: '1', x_second: '1' },
      ['Each rank once', 'Another response has already been ranked with the same value.'],
    ],
  ]) {
    const site = await ticketSite(t, {
      liquid: '{% entityform name: "new" %}',
      files: {
        'new.basicform.yml': basicForm('new', 'insert'),
        ...Object.fromEntries(metadata.map((body, index) => [`m${index}.basicformmetadata.yml`, body])),
      },
      schemas: { new: { ...INSERT, fields: SURVEY } },
    });
    const answer = await site.submit('new', 'InsertButton', { x_name: 'Typed text', ...values });
    assert.equal(answer.status, 200, label);
    for (const message of messages) assert.ok(answer.html.includes(message), `${label}: ${message}`);
    assert.ok(!answer.html.includes('Total must be 10</'), label);
    assert.match(answer.html, /The form could not be submitted for the following reasons:/);
    assert.match(answer.html, /value="Typed text"/, label);
    assert.equal(site.rows('x_ticket').length, 2, label);
  }
});

// @test-kind observation: recorded on the hosted site, a basic form posted without the page's script by a signed-in contact, two runs: another total than a constant sum asks for is saved
test('a constant sum that only the page script checks is saved and a finding says so', async (t) => {
  const site = await ticketSite(t, {
    liquid: '{% entityform name: "new" %}',
    files: {
      'new.basicform.yml': basicForm('new', 'insert'),
      'm0.basicformmetadata.yml': group(
        'm0',
        'x_count',
        SUM,
        'adx_constantsumminimumtotal: 10\nadx_constantsummaximumtotal: 10',
      ),
      'm1.basicformmetadata.yml': group('m1', 'x_second', SUM),
    },
    schemas: { new: { ...INSERT, fields: SURVEY } },
  });
  const answer = await site.submit('new', 'InsertButton', { x_name: 'Sum text', x_count: '3', x_second: '3' });
  assert.equal(answer.status, 200);
  assert.match(answer.html, /Saved/);
  const row = site.rows('x_ticket').find((entry) => entry.x_name === 'Sum text');
  assert.deepEqual([row?.x_count, row?.x_second], [3, 3]);
  const { diagnostics } = await (await fetch(`${site.app.url}/_sim/api/diagnostics`)).json();
  assert.equal(diagnostics.filter((entry) => entry.code === 'FORM_CONSTANT_SUM_NOT_CHECKED').length, 1);
});

test('a file outside the size or types of Attach File answers the form with its message and saves nothing', async (t) => {
  for (const [settings, file, message] of [
    [
      'adx_attachfilemaxsize: 1\nadx_attachfilesizeerrormessage: Too large here',
      { name: 'big.txt', type: 'text/plain', content: 'x'.repeat(2000) },
      'Too large here',
    ],
    [
      'adx_attachfileacceptextensions: .pdf\nadx_attachfilerestrictaccept: true\nadx_attachfiletypeerrormessage: Only PDF',
      { name: 'a.txt', type: 'text/plain', content: 'text' },
      'Only PDF',
    ],
  ]) {
    const site = await ticketSite(t, {
      liquid: '{% entityform name: "new" %}',
      files: { 'new.basicform.yml': basicForm('new', 'insert', `adx_attachfile: true\n${settings}`) },
      schemas: { new: { ...INSERT, fields: [NAME] } },
    });
    const answer = await site.submit('new', 'InsertButton', { x_name: 'Typed text', AttachFile: file });
    assert.equal(answer.status, 200);
    assert.ok(answer.html.includes(message), message);
    assert.match(answer.html, /value="Typed text"/);
    assert.equal(site.rows('x_ticket').length, 2);
    assert.equal(site.rows('annotation').length, 0);
  }
});

test('an advanced form step applies on-save dates, the parent record and the survey message', async (t) => {
  const party = { name: 'x_party', type: 'lookup', dataverseType: 'customer', label: 'Party' };
  const site = await ticketSite(t, {
    liquid: '{% webform name: "wizard" %}',
    files: {
      'wizard.advancedform.yml':
        'adx_webformid: wizard\nadx_name: wizard\nadx_startstep: one\nadx_authenticationrequired: false',
      'one.advancedformstep.yml':
        'adx_webformstepid: one\nadx_name: one\nadx_webform: wizard\nadx_type: 100000001\nadx_mode: 100000000\nadx_targetentitylogicalname: x_ticket',
      ...Object.fromEntries(
        [
          ['x_day', `adx_setvalueonsave: true\nadx_onsavetype: ${LITERAL}\nadx_onsavevalue: '12/22/2026'`],
          [
            'x_count',
            `adx_controlstyle: ${SUM}\nadx_groupname: total\nadx_constantsumminimumtotal: 10\nadx_constantsummaximumtotal: 10\nadx_constantsumvalidationerrormessage: Total must be 10`,
          ],
          ['x_second', `adx_controlstyle: ${SUM}\nadx_groupname: total`],
        ].map(([column, extra], index) => [
          `w${index}.advancedformmetadata.yml`,
          `adx_webformmetadataid: w${index}\nadx_webformstep: one\nadx_type: 100000000\nadx_attributelogicalname: ${column}\n${extra}`,
        ]),
      ),
    },
    schemas: {
      wizard: {
        initialStepId: 'one',
        steps: [
          {
            stepId: 'one',
            nextStepId: null,
            entity: 'x_ticket',
            title: 'One',
            mode: 100000000,
            fields: [NAME, SURVEY[1], SURVEY[2], party],
            onSaveFields: [DAY],
          },
        ],
      },
    },
  });
  const route = `/?refentity=x_customer&refid=${rowId('a', 1)}&refrel=x_customer_party`;
  await site.page(route);
  const submit = (values) => site.submit('wizard', 'NextButton', values, { kind: 'webform', route });
  const refused = await submit({ x_name: 'Step', x_count: '3', x_second: '4' });
  assert.equal(refused.status, 200);
  assert.match(refused.html, /Total must be 10/);
  assert.match(refused.html, /value="Step"/);
  assert.equal(site.ticket('Step'), undefined);
  const saved = await submit({
    x_name: 'Step',
    x_count: '6',
    x_second: '4',
    x_party: CONTACT,
    x_party_name: 'Shown',
    x_party_entityname: 'contact',
  });
  assert.ok([200, 302].includes(saved.status), saved.html.slice(0, 300));
  assert.equal(site.ticket('Step').x_day, '2026-12-22');
  assert.equal(site.ticket('Step').x_party.id, rowId('a', 1));
});

test('the live bridge writes the calendar day of an on-save date and null for an empty contact column', async (t) => {
  const bodies = [];
  const answer = (status, body) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) });
  const liveBridge = {
    origin: 'https://portal.example.test',
    configure() {},
    status: () => ({ connected: true }),
    async close() {},
    async request(url, { method = 'GET', body } = {}) {
      if (method === 'GET')
        // A live row leaves out the columns without a value.
        return url.startsWith(`/_api/contacts(${CONTACT})`)
          ? answer(200, { contactid: CONTACT, fullname: 'Ada Example' })
          : answer(200, { value: [{ contactid: CONTACT, fullname: 'Ada Example' }] });
      bodies.push(JSON.parse(String(body)));
      return answer(201, { x_ticketid: rowId('d', 7), x_name: 'Live' });
    },
  };
  const site = await onSaveSite(
    t,
    {
      x_day: [LITERAL, "adx_onsavevalue: '12/22/2026'"],
      x_count: [CURRENT_CONTACT, 'adx_onsavefromattribute: numberofchildren'],
    },
    {
      onSaveFields: [DAY, { name: 'x_count', type: 'number', dataverseType: 'int' }],
      options: { liveBridge, allowLiveWrites: true },
      mutate: (initial) => {
        initial.settings.permissionMode = 'permissive';
        Object.assign(initial.simulator, {
          mode: 'live',
          identity: { id: CONTACT, contactId: CONTACT, roles: [] },
          live: { origin: 'https://portal.example.test', allowWrites: true },
        });
      },
    },
  );
  const saved = await site.submit('new', 'InsertButton', { x_name: 'Live' });
  assert.equal(saved.status, 200, saved.html.slice(0, 300));
  assert.deepEqual(bodies, [{ x_name: 'Live', x_day: '2026-12-22', x_count: null }]);
});

test('Set Entity Reference replaces a posted value and still needs Append To and Append for the parent', async (t) => {
  const customer = { name: 'x_customerref', type: 'lookup', dataverseType: 'lookup', label: 'Customer' };
  const parent = rowId('a', 1);
  for (const [name, operations, expected] of [
    ['Allowed', ['read', 'append', 'appendTo'], parent],
    ['Refused', ['read'], undefined],
  ]) {
    const site = await ticketSite(t, {
      liquid: '{% entityform name: "new" %}',
      files: {
        'new.basicform.yml': basicForm(
          'new',
          'insert',
          'adx_setentityreference: true\nadx_referenceentitylogicalname: x_customer\nadx_referencequerystringname: parent\nadx_referencequerystringisprimarykey: true\nadx_referencetargetlookupattributelogicalname: x_customerref',
        ),
      },
      schemas: { new: { ...INSERT, fields: [NAME, customer] } },
      mutate: (initial) => {
        initial.settings.associationPermissions = 'enforce';
        initial.permissions.find((rule) => rule.entity === 'x_customer').operations = operations;
      },
    });
    const posted = {
      x_customerref: rowId('a', 2),
      x_customerref_name: 'Shown',
      x_customerref_entityname: 'x_customer',
    };
    await site.submit('new', 'InsertButton', { x_name: name, ...posted }, { route: `/?parent=${parent}` });
    assert.equal(site.ticket(name)?.x_customerref?.id, expected, name);
    assert.equal(site.rows('x_ticket').length, expected ? 3 : 2, name);
  }
});
