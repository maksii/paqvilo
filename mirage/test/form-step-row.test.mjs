// @test-kind observation: recorded 2027-01-01 on a hosted standard Bootstrap 3 site and an enhanced Bootstrap 5 site, two runs each: a multistep form whose first step inserts a row and whose second step edits the same table
// The sources, the tables, the names and the rows are invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketSite, rowId } from './support/ticket-forms-site.mjs';

const OTHER = rowId('d', 2);
const QUERY_STRING = 100000001;
const PREVIOUS_STEP = 100000003;
const SITES = [
  ['standard, Bootstrap 3', { options: { dataModel: 'standard' } }],
  ['enhanced, Bootstrap 5', { options: { dataModel: 'enhanced' }, settings: { 'Site/BootstrapV5Enabled': 'true' } }],
];

const fields = ['x_name', 'x_note'].map((name) => ({ name, label: name, type: 'text', dataverseType: 'nvarchar' }));
const edits = (stepId, nextStepId, source, parameter) => ({
  stepId,
  nextStepId,
  entity: 'x_ticket',
  title: stepId,
  mode: 100000001,
  fields,
  metadata: { adx_entitysourcetype: source, adx_primarykeyquerystringparametername: parameter },
});

/** A form whose step `one` inserts a ticket and whose later steps are `later`; `append` sets step one to append the ID. */
async function wizard(t, site, later, { append = false } = {}) {
  const made = await ticketSite(t, {
    ...site,
    liquid: '{% webform name: "wizard" %}',
    files: {
      'wizard.advancedform.yml':
        'adx_webformid: wizard\nadx_name: wizard\nadx_startstep: one\nadx_authenticationrequired: false\nadx_startnewsessiononload: true\nadx_multiplerecordsperuserpermitted: true',
    },
    schemas: {
      wizard: {
        initialStepId: 'one',
        steps: [
          {
            ...edits('one', later[0].stepId),
            mode: 100000000,
            metadata: append
              ? { adx_redirecturlappendentityidquerystring: true, adx_redirecturlquerystringname: 'id' }
              : {},
          },
          ...later,
        ],
      },
    },
    mutate: (initial) => {
      initial.mappings.x_ticket.fields.x_note = { dataverseType: 'nvarchar', maxLength: 100 };
    },
  });
  const press = (button, route, values = {}) =>
    made.submit('wizard', `${button}Button`, values, { kind: 'webform', route });
  return {
    ...made,
    press,
    /** Saves the first step on `route`: the answer to Next and the row it made. */
    async start(route = '/') {
      await made.page(route);
      const before = made.rows('x_ticket').length;
      const next = await press('Next', route, { x_name: 'New', x_note: 'one' });
      assert.equal(next.status, 302, next.html);
      assert.equal(made.rows('x_ticket').length, before + 1);
      return { next, created: made.rows('x_ticket').at(-1).x_ticketid };
    },
    note: (id) => made.rows('x_ticket').find((row) => row.x_ticketid === id).x_note,
  };
}
const shownRow = (html) => /EntityFormView_EntityID"[^>]*value="([^"]*)"/.exec(html)?.[1];
const session = (location) => new URL(location, 'http://localhost').searchParams.get('sessionid');

/** Opens step two on `route`, submits it, and checks that it showed and changed `edited` alone. */
async function editsRow(made, route, edited, untouched) {
  const count = made.rows('x_ticket').length;
  const kept = untouched && made.note(untouched);
  assert.equal(shownRow(await made.page(route)), edited);
  const saved = await made.press('Next', route, { x_name: 'New', x_note: 'two' });
  assert.equal(saved.status, 302, saved.html);
  assert.equal(saved.location, `${route}&msg=success`);
  assert.equal(made.note(edited), 'two');
  if (untouched) assert.equal(made.note(untouched), kept);
  assert.equal(made.rows('x_ticket').length, count, 'no second row');
}

for (const [model, site] of SITES) {
  for (const [name, source, parameter, append] of [
    ['Query String "id"', QUERY_STRING, 'id', false],
    ['Query String "Id"', QUERY_STRING, 'Id', false],
    ['Query String "id" after a step that appends the ID', QUERY_STRING, 'id', true],
    ['Query String "Id" after a step that appends the ID', QUERY_STRING, 'Id', true],
    ['Result From Previous Step', PREVIOUS_STEP, null, false],
  ])
    test(`${model}: without an ID in the address the second step edits the new row: ${name}`, async (t) => {
      const made = await wizard(t, site, [edits('two', null, source, parameter)], { append });
      const { next, created } = await made.start();
      assert.ok(session(next.location));
      assert.equal(next.location, `/?stepid=two&sessionid=${session(next.location)}`, 'never the ID of the row');
      await editsRow(made, next.location, created, OTHER);
    });

  for (const [parameter, first] of [
    ['id', 'id'],
    ['Id', 'id'],
    ['Id', 'Id'],
  ])
    test(`${model}: a Query String "${parameter}" step edits the row of ?${first}= and leaves the new one`, async (t) => {
      const made = await wizard(t, site, [edits('two', null, QUERY_STRING, parameter)]);
      const { next, created } = await made.start(`/?${first}=${OTHER}`);
      assert.equal(next.location, `/?${first}=${OTHER}&stepid=two&sessionid=${session(next.location)}`);
      await editsRow(made, next.location, OTHER, created);
      assert.equal(made.note(created), 'one');
    });

  for (const parameter of ['id', 'Id'])
    test(`${model}: a Query String "${parameter}" step edits the row of an ID added to its address`, async (t) => {
      const made = await wizard(t, site, [edits('two', null, QUERY_STRING, parameter)]);
      const { next, created } = await made.start();
      await editsRow(made, `${next.location}&id=${OTHER}`, OTHER, created);
    });

  test(`${model}: Result From Previous Step ignores an ID in the address`, async (t) => {
    const made = await wizard(t, site, [edits('two', null, PREVIOUS_STEP)]);
    const kept = await made.start(`/?id=${OTHER}`);
    await editsRow(made, kept.next.location, kept.created, OTHER);
    const added = await made.start();
    await editsRow(made, `${added.next.location}&id=${OTHER}`, added.created, OTHER);
  });
}

// @test-kind unproven: the recording has a step set to `Id` with ?id= and ?Id=; the other spellings follow the same rule
test('the letter case of any parameter name does not matter', async (t) => {
  for (const [parameter, sent] of [
    ['id', 'Id'],
    ['Ticket', 'ticket'],
  ]) {
    const made = await wizard(t, {}, [edits('two', null, QUERY_STRING, parameter)]);
    const { next, created } = await made.start(`/?${sent}=${OTHER}`);
    await editsRow(made, next.location, OTHER, created);
  }
});

// @test-kind unproven: recorded for an ID added at step two (form-steps-three.test.mjs, case 5b); an ID of the first page follows the same rule
test('Next after Previous keeps the ID that the address had', async (t) => {
  for (const source of [QUERY_STRING, PREVIOUS_STEP]) {
    const made = await wizard(t, {}, [edits('two', null, source, 'id')]);
    const { next } = await made.start(`/?id=${OTHER}`);
    const back = await made.press('Previous', next.location);
    assert.equal(back.location, next.location.replace('stepid=two', 'stepid=one'));
    const again = await made.press('Next', back.location, { x_name: 'New', x_note: 'again' });
    assert.equal(again.location, next.location);
  }
});

// @test-kind security: the row of a form session belongs to its visitor; the session ID alone gives no one else the row
test('another visitor with the session ID gets no row of the session', async (t) => {
  const made = await wizard(t, {}, [edits('two', null, QUERY_STRING, 'id')]);
  const { next } = await made.start();
  const answer = await fetch(made.app.url + next.location, { headers: { accept: 'text/html' }, redirect: 'manual' });
  assert.equal(answer.status, 302);
  assert.match(answer.headers.get('location'), /msg=source-invalid/);
});
