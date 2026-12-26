// @test-kind observation: the criteria of the row actions of a list and a subgrid, recorded 2026-12-24; invented tables
import test from 'node:test';
import assert from 'node:assert/strict';
import { DataStore } from '../lib/data.mjs';
import { disabledItemActionLinks } from '../lib/grid-action-criteria.mjs';
import { nativeFormActionShown } from '../lib/native-form-actions.mjs';
import { gridData, subgridModel } from '../lib/native-services.mjs';
import { acceptedId, model, parentId, pendingId } from './fixtures/subgrid.mjs';

const CONTACT = '99999999-9999-4999-8999-999999999999';
const criterion = (body, fetch = '') => `<fetch${fetch}><entity name="child">${body}</entity></fetch>`;
const named = '<filter type="and"><condition attribute="name" operator="like" value="Pend%" /></filter>';

/**
 * The rows of a subgrid whose Delete and Deactivate row actions have `filter`, with the criterion queries it sends.
 * With `complete`, the columns of the table of the rows are all known.
 */
async function grid(filter, { complete = false } = {}) {
  const { portal, schemas, state, settings } = model();
  if (complete) state.mappings.child.schemaComplete = true;
  settings.ItemActions = [
    { Type: 'CrmEntityFormView-DeleteAction', FilterCriteria: filter },
    { Type: 'DeactivateAction', FilterCriteria: filter },
  ];
  portal.records[0].adx_subgrid_settings = JSON.stringify(settings);
  state.simulator.identity = { ...state.simulator.identity, contactId: CONTACT };
  const store = await new DataStore({ state }).init();
  const view = subgridModel({
    portal,
    schemas,
    metadata: {},
    store,
    kind: 'entityform',
    formId: 'parent',
    gridId: 'Children',
  });
  const asked = [];
  const findings = [];
  const readProvider = {
    fetchXml(xml, identity, options) {
      if (options?.actionCriterion) asked.push({ xml, identity, options });
      return store.fetchXml(xml, identity, options);
    },
    get: (...args) => store.get(...args),
  };
  const data = await gridData(
    view,
    { page: 1, pageSize: 10 },
    {
      portal,
      store,
      readProvider,
      identity: state.simulator.identity,
      metadata: {},
      config: { mode: 'local' },
      secure: { t: 'subgrid', parent: parentId, view: view.views[0].id },
      recordDiagnostic: (finding) => findings.push(finding.code),
    },
  );
  return { data, asked, findings };
}

// The rows that lack an action, and the entry of the signed-in contact.
const rows = ({ data }) => data.DisabledItemActionLinks.filter((entry) => entry.EntityId !== CONTACT);
const own = ({ data }) => data.DisabledItemActionLinks.filter((entry) => entry.EntityId === CONTACT);

test('a criterion is asked once for the rows of the page, and only the matching rows keep the actions', async () => {
  const answer = await grid(criterion(named));
  assert.deepEqual(
    rows(answer).map((entry) => entry.EntityId),
    [acceptedId, acceptedId],
  );
  assert.equal(new Set(rows(answer).map((entry) => entry.LinkUniqueId)).size, 2);
  const ids = answer.data.Records.map((record) => `<value>${record.Id}</value>`).join('');
  assert.deepEqual(
    answer.asked.map(({ xml }) => xml),
    [
      `<fetch><entity name="child"><no-attrs />${named}<filter type="and">` +
        `<condition attribute="childkey" operator="in">${ids}</condition></filter></entity></fetch>`,
    ],
  );
  // The table permission is lifted for the query, and nothing else: the identity stays the visitor's.
  assert.deepEqual(answer.asked[0].options, { actionCriterion: true, uncheckedRows: true });
  assert.ok(!answer.asked[0].identity.admin);
  assert.deepEqual(answer.findings, []);
});

test('the answer holds one entry for the signed-in contact under the id of the Deactivate action', async () => {
  for (const body of [named, '']) {
    const answer = await grid(criterion(body));
    const deactivate = answer.data.DisabledItemActionLinks.at(-1);
    assert.deepEqual(own(answer), [deactivate]);
    const rowLinks = rows(answer).map((entry) => entry.LinkUniqueId);
    if (rowLinks.length) assert.equal(deactivate.LinkUniqueId, rowLinks[1]);
  }
});

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs, a list and a subgrid with Delete and Deactivate: a filter without a fetch, broken XML and a fetch on another table are not asked, and every row keeps both actions. Plain text was recorded on a list only, not on the subgrid used here
test('a criterion that is not asked leaves Delete and Deactivate on every row', async () => {
  for (const filter of [
    named,
    '<fetch><entity name="child">',
    'Pend',
    '<fetch><entity name="parent"><filter><condition attribute="name" operator="eq" value="x" /></filter></entity></fetch>',
  ]) {
    const answer = await grid(filter);
    assert.equal(answer.data.Records.length, 2, filter);
    assert.deepEqual(rows(answer), [], filter);
    assert.equal(own(answer).length, 1, filter);
    assert.deepEqual(answer.asked, [], filter);
    assert.ok(answer.findings.includes('GRID_ACTION_FILTER_UNRESOLVED'), filter);
  }
});

// @test-kind security+observation: recorded 2026-12-24 on a Power Pages site, two runs, a list and a subgrid: a criterion with an unknown column is sent and fails, and every row keeps Delete and Deactivate
test('a criterion query that fails leaves Delete and Deactivate on every row', async () => {
  const answer = await grid(
    criterion('<filter><condition attribute="nosuchcolumn" operator="eq" value="1" /></filter>'),
    {
      complete: true,
    },
  );
  assert.equal(answer.data.Records.length, 2);
  assert.deepEqual(rows(answer), []);
  assert.equal(answer.asked.length, 1);
  assert.ok(answer.findings.includes('GRID_ACTION_FILTER_UNRESOLVED'));
});

// @test-kind security+unproven: no other row action is recorded with a criterion that cannot be used, so one that is not asked or fails offers none of them, in a list as in a subgrid
test('a list and a subgrid offer no other row action under a criterion that cannot be used', async () => {
  const ids = [acceptedId, pendingId];
  const failing = criterion('<filter><condition attribute="name" operator="no-such-operator" value="1" /></filter>');
  for (const kind of ['list', 'subgrid']) {
    for (const filter of [named, failing]) {
      // Delete, Deactivate, Activate and Close Case.
      const actions = [4, 17, 18, 9].map((Type) => ({
        position: 'item',
        Type,
        FilterCriteria: filter,
        FilterCriteriaId: `criterion-${Type}`,
      }));
      const reports = [];
      const disabled = await disabledItemActionLinks(
        actions,
        ids.map((Id) => ({ Id })),
        {
          kind,
          entity: 'child',
          idColumn: 'childkey',
          identity: {},
          context: {},
          readProvider: {
            fetchXml: () => {
              throw Object.assign(new Error('Invented query failure'), { status: 400 });
            },
          },
          report: (message) => reports.push(message),
        },
      );
      assert.deepEqual(
        disabled,
        actions
          .slice(2)
          .flatMap(({ FilterCriteriaId }) => ids.map((EntityId) => ({ EntityId, LinkUniqueId: FilterCriteriaId }))),
      );
      // The actions share one criterion, which is looked at once.
      assert.equal(reports.length, 1);
      assert.match(reports[0], /Delete and Deactivate are on every row/);
    }
  }
});

test('an aggregate criterion is sent and takes the actions from every row, matching rows too', async () => {
  const answer = await grid(criterion(named, ' aggregate="true"'));
  assert.deepEqual(
    [...new Set(rows(answer).map((entry) => entry.EntityId))].sort((a, b) => a.localeCompare(b)),
    [pendingId, acceptedId],
  );
  assert.equal(rows(answer).length, 4);
  assert.match(answer.asked[0].xml, /^<fetch aggregate="true">/);
});

// @test-kind observation: the query of a form button's criterion carries no permission filter, two recorded runs
test('the criterion of a form button is asked without a permission filter', async () => {
  const asked = [];
  const readProvider = { fetchXml: (xml, identity, options) => (asked.push([identity, options]), { entities: [] }) };
  const shown = await nativeFormActionShown(
    { Type: 'DeleteAction', FilterCriteria: criterion(named) },
    { entity: 'child', idColumn: 'childkey', recordId: acceptedId, readProvider, identity: { contactId: CONTACT } },
  );
  assert.equal(shown, false);
  assert.deepEqual(asked, [[{ contactId: CONTACT }, { actionCriterion: true, uncheckedRows: true }]]);
});
