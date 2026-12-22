// @test-kind unproven: the recording covers a basic form whose lookup has one target table; the other forms and lookups follow the same save locally
import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { ticketSite, basicForm, formMetadata, rowId, CONTACT, OTHER_CONTACT } from './support/ticket-forms-site.mjs';

const LISTED = rowId('a', 1),
  LEFT_OUT = rowId('a', 2),
  UNREADABLE = rowId('a', 3),
  MISSING = rowId('a', 9),
  TICKET = rowId('d', 1);
const REFUSAL = "You don't have the appropriate permissions.";
const DROPDOWN = 'adx_controlstyle: 756150000';

const NAME = { name: 'x_name', type: 'text', label: 'Name' };
const VIEW = {
  entity: 'x_customer',
  fetchXml:
    '<fetch><entity name="x_customer"><attribute name="x_customerid"/><attribute name="x_name"/><filter><condition attribute="x_name" operator="like" value="Listed%"/></filter></entity></fetch>',
  fields: [{ name: 'x_name', width: 300 }],
};
const CUSTOMER = {
  name: 'x_customerref',
  type: 'lookup',
  dataverseType: 'lookup',
  label: 'Customer',
  targets: ['x_customer'],
  lookupView: VIEW,
};
const PARTY = {
  name: 'x_party',
  type: 'lookup',
  dataverseType: 'customer',
  label: 'Party',
  targets: ['x_customer', 'contact'],
  lookupView: VIEW,
};

/**
 * A page that shows the basic form of ?form=. The lookup's view lists the first customer; the visitor may read the first
 * two (Contact scope) and every ticket. `drop` names the forms whose lookups are drop-down lists.
 */
const lookupSite = (
  t,
  { fields = [NAME, CUSTOMER], metadata = [], extra = {}, drop = [], mutate = () => {}, ...rest } = {},
) =>
  ticketSite(t, {
    liquid: '{% assign form = request.params.form %}{% entityform name: form %}',
    ...rest,
    files: {
      'new.basicform.yml': basicForm('new', 'insert', extra.new),
      'edit.basicform.yml': basicForm('edit', 'edit', extra.edit),
      ...Object.fromEntries(
        [
          ...drop.flatMap((form) =>
            fields.filter((field) => field.type === 'lookup').map((field) => [form, field.name, DROPDOWN]),
          ),
          ...metadata,
        ].map(([form, column, body], index) => [
          `m${index}.basicformmetadata.yml`,
          formMetadata(`m${index}`, form, column, body),
        ]),
      ),
      ...rest.files,
    },
    schemas: {
      new: { entity: 'x_ticket', mode: 100000000, fields },
      edit: { entity: 'x_ticket', mode: 100000001, fields },
      ...rest.schemas,
    },
    mutate: (initial) => {
      initial.mappings.x_customer.fields.x_owner = { dataverseType: 'lookup', targets: ['contact'] };
      initial.tables.x_customer = [
        [LISTED, 'Listed one', CONTACT],
        [LEFT_OUT, 'Left out', CONTACT],
        [UNREADABLE, 'Listed but unreadable', OTHER_CONTACT],
      ].map(([id, name, owner]) => ({
        x_customerid: id,
        x_name: name,
        x_owner: { id: owner, logical_name: 'contact' },
      }));
      Object.assign(
        initial.permissions.find((rule) => rule.entity === 'x_customer'),
        { scope: 'contact', field: 'x_owner' },
      );
      mutate(initial);
    },
  });

const lookup = (column, id, entity = 'x_customer', name = 'Shown <as> posted') => ({
  [column]: id,
  [`${column}_name`]: name,
  [`${column}_entityname`]: entity,
});
const MODES = {
  new: { button: 'InsertButton', route: '/?form=new' },
  edit: { button: 'UpdateButton', route: `/?form=edit&id=${TICKET}` },
};
const save = (site, form, values, route = MODES[form].route) =>
  site.submit(form, MODES[form].button, values, { route });
const summary = (html) => /<div id="ValidationSummary[^>]*>.*?<\/ul><\/div>/s.exec(html)?.[0] ?? null;
const entries = (html) => [...(summary(html) ?? '').matchAll(/<li>(.*?)<\/li>/gs)].map(([, entry]) => entry);
const unchanged = (site, before, label = 'nothing is written') =>
  assert.deepEqual(site.rows('x_ticket'), before, label);

/** The form came back with every posted value and one summary entry of no field; nothing is written. */
function assertRefused(answer, { form, id, column = 'x_customerref', entity = 'x_customer', text = 'Typed' }) {
  assert.equal(answer.status, 200, form);
  assert.deepEqual(entries(answer.html), [REFUSAL], form);
  assert.match(
    summary(answer.html),
    /^<div id="ValidationSummary\w*EntityFormView" class="validation-summary alert alert-error alert-danger alert-block"\s+tabindex="0">/,
  );
  assert.match(
    summary(answer.html),
    /<h2 class="validation-header"[^>]*>.*The form could not be submitted for the following reasons:/s,
  );
  assert.doesNotMatch(answer.html, /id="MessagePanel"/);
  const box = (suffix) => new RegExp(`<input name="[^"]*\\$${column}${suffix}"[^>]*>`).exec(answer.html)?.[0] ?? '';
  assert.match(answer.html, new RegExp(`value="${text}"`));
  assert.ok(box('').includes(`value="${id}"`), box(''));
  assert.ok(box('_name').includes('value="Shown &lt;as&gt; posted"'), box('_name'));
  assert.ok(box('_entityname').includes(`value="${entity}"`), box('_entityname'));
}

// @test-kind observation: recorded 2026-12-22 on a hosted basic form, insert and edit, two runs each
test('a dialog lookup saves any row the visitor may read, whatever its view lists', async (t) => {
  const site = await lookupSite(t);
  for (const form of ['new', 'edit']) {
    const before = site.rows('x_ticket');
    assertRefused(await save(site, form, { x_name: 'Typed', ...lookup('x_customerref', UNREADABLE) }), {
      form,
      id: UNREADABLE,
    });
    unchanged(site, before, `${form}: unreadable`);
    assert.equal((await save(site, form, { x_name: 'Typed', ...lookup('x_customerref', MISSING) })).status, 500, form);
    unchanged(site, before, `${form}: missing`);
    const saved = await save(site, form, { x_name: `Saved ${form}`, ...lookup('x_customerref', LEFT_OUT) });
    assert.equal(saved.status, 200, form);
    assert.match(saved.html, /id="MessagePanel"[^>]*>.*Saved/s);
    assert.equal(site.ticket(`Saved ${form}`).x_customerref.id, LEFT_OUT, form);
  }
});

// @test-kind observation: recorded 2026-12-22 on a hosted basic form, insert and edit, two runs each
test('a drop-down lookup saves only an option it offers', async (t) => {
  const site = await lookupSite(t, { drop: ['new', 'edit'] });
  const choose = (form, name, id, route) =>
    save(site, form, { x_name: name, x_customerref: id, x_customerref_entityname: 'x_customer' }, route);
  for (const form of ['new', 'edit']) {
    const before = site.rows('x_ticket');
    for (const id of [LEFT_OUT, UNREADABLE, MISSING]) {
      assert.equal((await choose(form, 'Typed', id)).status, 500, `${form} ${id}`);
      unchanged(site, before, `${form} ${id}`);
    }
    // The second ticket holds another customer, so the listed one is a change there too.
    const saved = await choose(
      form,
      `Saved ${form}`,
      LISTED,
      form === 'edit' ? `/?form=edit&id=${rowId('d', 2)}` : undefined,
    );
    assert.equal(saved.status, 200, form);
    assert.equal(site.ticket(`Saved ${form}`).x_customerref.id, LISTED, form);
  }
});

test('an unchanged lookup of an edit form is saved although its view leaves it out or the visitor may not read it', async (t) => {
  for (const drop of [[], ['edit']]) {
    const site = await lookupSite(t, {
      drop,
      mutate: (initial) => {
        initial.tables.x_ticket[0].x_customerref.id = LEFT_OUT;
        initial.tables.x_ticket[1].x_customerref.id = UNREADABLE;
      },
    });
    for (const [number, id] of [
      [1, LEFT_OUT],
      [2, UNREADABLE],
    ]) {
      const name = `Renamed ${number}`;
      const values = { x_name: name, ...lookup('x_customerref', id.toUpperCase()) };
      if (drop.length) values.x_customerref = id;
      const saved = await save(site, 'edit', values, `/?form=edit&id=${rowId('d', number)}`);
      assert.equal(saved.status, 200, name);
      assert.equal(site.ticket(name)?.x_customerref.id, id, name);
    }
  }
});

test('a polymorphic lookup counts the permissions of the table the post names', async (t) => {
  const site = await lookupSite(t, { fields: [NAME, PARTY] });
  for (const form of ['new', 'edit']) {
    const before = site.rows('x_ticket');
    assertRefused(await save(site, form, { x_name: 'Typed', ...lookup('x_party', UNREADABLE) }), {
      form,
      id: UNREADABLE,
      column: 'x_party',
    });
    // The id of a customer names no contact, and the other way round.
    for (const [id, entity] of [
      [LISTED, 'contact'],
      [CONTACT, 'x_customer'],
    ])
      assert.equal((await save(site, form, { x_name: 'Typed', ...lookup('x_party', id, entity) })).status, 500, entity);
    unchanged(site, before, form);
    // Every contact is readable; the lookup's view lists customers only.
    const saved = await save(site, form, { x_name: `Contact ${form}`, ...lookup('x_party', OTHER_CONTACT, 'contact') });
    assert.equal(saved.status, 200, form);
    assert.equal(site.ticket(`Contact ${form}`).x_party.id, OTHER_CONTACT);
    assert.equal(site.ticket(`Contact ${form}`).x_party.logical_name, 'contact');
  }
});

test('a polymorphic drop-down offers the rows of each target table', async (t) => {
  const site = await lookupSite(t, { fields: [NAME, PARTY], drop: ['new'] });
  const post = (name, id, entity) => save(site, 'new', { x_name: name, x_party: id, x_party_entityname: entity });
  for (const [id, entity] of [
    [LEFT_OUT, 'x_customer'],
    [UNREADABLE, 'x_customer'],
    [CONTACT, 'x_customer'],
    [MISSING, 'contact'],
  ])
    assert.equal((await post('Typed', id, entity)).status, 500, `${id} ${entity}`);
  assert.equal(site.ticket('Typed'), undefined);
  // No view of contacts is exported: the list offers the contacts the visitor may read.
  assert.equal((await post('Contact', CONTACT, 'contact')).status, 200);
  assert.equal(site.ticket('Contact').x_party.id, CONTACT);
});

// @test-kind contract: the protections of a form save around its lookups
test('a read-only lookup, a missing Append and a failed validator still refuse the save', async (t) => {
  await t.test('a changed read-only or disabled lookup', async (t) => {
    for (const [setup, status] of [
      [{ metadata: [['edit', 'x_customerref', 'adx_readonly: true']] }, 403],
      // The control a form disables is no successful control of the page: its posted value is ignored.
      [{ fields: [NAME, { ...CUSTOMER, readOnly: true }] }, 200],
    ]) {
      const site = await lookupSite(t, setup);
      const answer = await save(site, 'edit', { x_name: 'Typed', ...lookup('x_customerref', LEFT_OUT) });
      assert.equal(answer.status, status);
      const json = await site.api('/__sim/forms/entityform/edit/submit', 'POST', {
        recordId: TICKET,
        query: { id: TICKET },
        values: { 'x_customerref@odata.bind': `/x_customers(${LEFT_OUT})` },
      });
      assert.deepEqual([json.status, json.json.error.code], [403, 'FormFieldReadOnly']);
      assert.equal(site.rows('x_ticket')[0].x_customerref.id, LISTED);
    }
  });
  await t.test('Append on the parent and Append To on the record', async (t) => {
    for (const [table, right] of [
      ['x_customer', 'append'],
      ['x_ticket', 'appendTo'],
    ]) {
      const site = await lookupSite(t, {
        mutate: (initial) => {
          initial.settings.associationPermissions = 'enforce';
          const rule = initial.permissions.find((item) => item.entity === table);
          rule.operations = rule.operations.filter((operation) => operation !== right);
        },
      });
      for (const form of ['new', 'edit']) {
        const before = site.rows('x_ticket');
        const answer = await save(site, form, { x_name: 'Typed', ...lookup('x_customerref', LEFT_OUT) });
        assert.match(answer.html, /id="MessagePanel"[^>]*>.*You don&#39;t have the appropriate permissions\./s, right);
        unchanged(site, before, `${form} ${right}`);
      }
    }
  });
  await t.test('the validators of the other fields come first', async (t) => {
    const site = await lookupSite(t, { fields: [{ ...NAME, required: true }, CUSTOMER] });
    for (const id of [UNREADABLE, MISSING]) {
      const answer = await save(site, 'new', { x_name: '', ...lookup('x_customerref', id) });
      assert.equal(answer.status, 200, id);
      assert.equal(entries(answer.html).length, 1);
      assert.match(entries(answer.html)[0], /Name is a required field\./);
    }
    assert.equal(site.rows('x_ticket').length, 2);
  });
});

test('a hidden lookup posts and saves like a dialog lookup, drop-down style or not', async (t) => {
  for (const drop of [[], ['new']]) {
    const site = await lookupSite(t, { fields: [NAME, { ...CUSTOMER, hidden: true }], drop });
    assertRefused(await save(site, 'new', { x_name: 'Typed', ...lookup('x_customerref', UNREADABLE) }), {
      form: 'new',
      id: UNREADABLE,
    });
    assert.equal((await save(site, 'new', { x_name: 'Typed', ...lookup('x_customerref', MISSING) })).status, 500);
    assert.equal((await save(site, 'new', { x_name: 'Hidden', ...lookup('x_customerref', LEFT_OUT) })).status, 200);
    assert.equal(site.ticket('Hidden').x_customerref.id, LEFT_OUT);
    assert.equal(site.ticket('Typed'), undefined);
  }
});

test('a prepopulated lookup is saved as the form shows it, and refused when the visitor may not read it', async (t) => {
  const prefill = [['new', 'x_party', 'adx_prepopulatetype: 100000002\nadx_prepopulatefromattribute: contactid']];
  for (const drop of [[], ['new']])
    for (const readable of [true, false]) {
      const site = await lookupSite(t, {
        fields: [NAME, PARTY],
        // One metadata row per column: the drop-down style is part of the prepopulating row.
        metadata: prefill.map(([form, column, body]) => [form, column, drop.length ? `${body}\n${DROPDOWN}` : body]),
        mutate: (initial) => {
          if (!readable) initial.permissions = initial.permissions.filter((rule) => rule.entity !== 'contact');
        },
      });
      const values = { x_name: 'Prefilled', ...lookup('x_party', CONTACT, 'contact') };
      const answer = await save(site, 'new', values);
      assert.equal(answer.status, 200);
      assert.deepEqual(entries(answer.html), readable ? [] : [REFUSAL]);
      assert.equal(site.ticket('Prefilled')?.x_party.id, readable ? CONTACT : undefined);
    }
});

test('a subgrid create saves the parent of its link whatever the lookup lists or posts', async (t) => {
  for (const drop of [[], ['new']]) {
    const site = await lookupSite(t, { drop });
    const link = (id) => `/?form=new&refentity=x_customer&refid=${id}&refrel=x_customer_tickets`;
    const saved = await save(site, 'new', { x_name: 'Child', ...lookup('x_customerref', LEFT_OUT) }, link(LEFT_OUT));
    assert.equal(saved.status, 200);
    assert.equal(site.ticket('Child').x_customerref.id, LEFT_OUT);
    const before = site.rows('x_ticket');
    const refused = await save(
      site,
      'new',
      { x_name: 'Typed', ...lookup('x_customerref', UNREADABLE) },
      link(UNREADABLE),
    );
    assert.equal(refused.status, 200);
    assert.match(refused.html, /You don(?:'|&#39;)t have the appropriate permissions\./);
    unchanged(site, before);
  }
});

test('a related record filter narrows the dialog, not the save', async (t) => {
  const filtered = {
    ...CUSTOMER,
    lookupRelatedFilter: {
      relationship: 'x_customer_party',
      entity: 'contact',
      attribute: 'x_party',
      allowFilterOff: false,
    },
  };
  const site = await lookupSite(t, { fields: [NAME, filtered, PARTY] });
  const saved = await save(site, 'new', {
    x_name: 'Filtered',
    ...lookup('x_customerref', LEFT_OUT),
    ...lookup('x_party', OTHER_CONTACT, 'contact'),
  });
  assert.equal(saved.status, 200);
  assert.equal(site.ticket('Filtered').x_customerref.id, LEFT_OUT);
});

test('a modal form and a multistep form refuse and save a lookup like a basic form', async (t) => {
  const site = await lookupSite(t, {
    liquid: '{% webform name: "wizard" %}',
    files: {
      'wizard.advancedform.yml':
        'adx_webformid: wizard\nadx_name: wizard\nadx_startstep: one\nadx_authenticationrequired: false',
      'one.advancedformstep.yml':
        'adx_webformstepid: one\nadx_name: one\nadx_webform: wizard\nadx_type: 100000001\nadx_mode: 100000000\nadx_targetentitylogicalname: x_ticket',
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
            fields: [NAME, CUSTOMER],
          },
        ],
      },
    },
  });
  const modal = '/_portal/modal-form-template-path/site?entityformid=';
  for (const [form, button, options] of [
    ['wizard', 'NextButton', { kind: 'webform' }],
    ['new', 'InsertButton', { route: `${modal}new`, modal: true }],
    ['edit', 'UpdateButton', { route: `${modal}edit&id=${TICKET}`, modal: true }],
  ]) {
    if (options.kind) await site.page();
    const post = (name, id) => site.submit(form, button, { x_name: name, ...lookup('x_customerref', id) }, options);
    const before = site.rows('x_ticket');
    assertRefused(await post('Typed', UNREADABLE), { form, id: UNREADABLE });
    assert.equal((await post('Typed', MISSING)).status, 500, form);
    unchanged(site, before, form);
    const saved = await post(`Saved ${form}`, LEFT_OUT);
    assert.ok([200, 302].includes(saved.status), form);
    assert.equal(site.ticket(`Saved ${form}`).x_customerref.id, LEFT_OUT, form);
  }
});

// @test-kind contract: the JSON transport of native forms
test('the JSON transport names the refusal without a field', async (t) => {
  const site = await lookupSite(t);
  const post = (id) =>
    site.api('/__sim/forms/entityform/new/submit', 'POST', {
      values: { x_name: 'Json', 'x_customerref@odata.bind': `/x_customers(${id})` },
    });
  const refused = await post(UNREADABLE);
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error.code, 'PermissionDenied');
  assert.deepEqual(refused.json.error.validationErrors, [{ code: 'PermissionDenied', message: REFUSAL }]);
  assert.equal((await post(MISSING)).status, 500);
  assert.equal(site.ticket('Json'), undefined);
  assert.equal((await post(LEFT_OUT)).status, 201);
  assert.equal(site.ticket('Json').x_customerref.id, LEFT_OUT);
});

test('with live data a refused read of the posted record brings the form back and a missing one is left to the portal', async (t) => {
  const writes = [];
  const answer = (status, body) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) });
  const liveBridge = {
    origin: 'https://portal.example.test',
    configure() {},
    status: () => ({ connected: true }),
    async close() {},
    async request(url, { method = 'GET', body } = {}) {
      if (method === 'GET') {
        const status = Object.entries({ [UNREADABLE]: 403, [MISSING]: 404 }).find(([id]) => url.includes(id))?.[1];
        return status ? answer(status, {}) : answer(200, { value: [] });
      }
      writes.push(JSON.parse(String(body)));
      return answer(201, { x_ticketid: rowId('d', 7), x_name: 'Live' });
    },
  };
  const site = await lookupSite(t, {
    options: { liveBridge, allowLiveWrites: true },
    mutate: (initial) => {
      initial.settings.permissionMode = 'permissive';
      Object.assign(initial.simulator, {
        mode: 'live',
        identity: { id: CONTACT, contactId: CONTACT, roles: [] },
        live: { origin: 'https://portal.example.test', allowWrites: true },
      });
    },
  });
  const refused = await save(site, 'new', { x_name: 'Typed', ...lookup('x_customerref', UNREADABLE) });
  assertRefused(refused, { form: 'new', id: UNREADABLE });
  assert.deepEqual(writes, []);
  for (const id of [LEFT_OUT, MISSING])
    assert.equal((await save(site, 'new', { x_name: id, ...lookup('x_customerref', id) })).status, 200);
  assert.deepEqual(
    writes.map((values) => values['x_customerref@odata.bind']),
    [LEFT_OUT, MISSING].map((id) => `/x_customers(${id})`),
  );
});
