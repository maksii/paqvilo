// A RetrieveMultiple step adds a link to a table that the asked query does not name: the Web API, SOAP and a plug-in answer
// the same rows, and each needs the caller's own Read on that table. Invented schema and values, loopback only.
// @test-kind security: a step's query gives no caller rows or values of a table beyond the caller's own rights; not recorded
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchSdkCall } from '../lib/plugin-clr.mjs';
import { localOrganizationService } from '../lib/local-organization-service.mjs';
import { startMaskedOrganization } from './support/masked-columns.mjs';
import { fetchExpression, retrieveMultiple } from './support/secured-reads.mjs';

const COLUMNS = ['x_name', 'x_whole_m', 'x_whole_h'];
const ASKED =
  '<fetch count="2"><entity name="x_part"><attribute name="x_name"/><order attribute="x_name"/></entity></fetch>';
const LINK = `<link-entity name="x_box" from="x_boxid" to="x_box" alias="b">${COLUMNS.map((name) => `<attribute name="${name}"/>`).join('')}</link-entity>`;
const EXPRESSION = {
  $type: 'QueryExpression',
  entityName: 'x_part',
  columnSet: { $type: 'ColumnSet', columns: ['x_name'] },
  orders: [{ $type: 'OrderExpression', attributeName: 'x_name', orderType: 'Ascending' }],
};
const ADDED = {
  $type: 'LinkEntity',
  linkFromEntityName: 'x_part',
  linkFromAttributeName: 'x_box',
  linkToEntityName: 'x_box',
  linkToAttributeName: 'x_boxid',
  joinOperator: 'Inner',
  entityAlias: 'b',
  columns: { $type: 'ColumnSet', columns: COLUMNS },
  linkEntities: [],
  orders: [],
};

let organization;
before(async () => {
  organization = await startMaskedOrganization('PAQ_STEP_LINK');
  organization.store.setPluginPipeline(
    ({ stage, query }) => {
      if (stage !== 20) return;
      if (typeof query.query === 'string') query.query = query.query.replace('</entity>', `${LINK}</entity>`);
      else query.linkEntities = [structuredClone(ADDED)];
    },
    ({ operation }) => operation === 'retrievemultiple',
    () => false,
  );
});
after(() => organization?.close());

const grant = (entity, more = {}) => ({ entity, operations: ['read'], ...more });
function inPlugin(query) {
  const userId = organization.users.reader;
  const values = { Query: structuredClone(query) };
  try {
    const answer = dispatchSdkCall({
      store: organization.store,
      profile: { userId, evidence: 'invented step test', grants: [grant('x_part')] },
      message: {
        method: 'Execute',
        userId,
        arguments: [
          {
            $type: 'OrganizationRequest',
            requestName: 'RetrieveMultiple',
            parameters: { $type: 'ParameterCollection', values },
          },
        ],
      },
    });
    return { status: 200, text: JSON.stringify(answer) };
  } catch (error) {
    return { status: error.status, text: error.message };
  }
}
const READS = {
  'Web API': () => organization.call('reader', 'GET', `x_parts?fetchXml=${encodeURIComponent(ASKED)}`),
  SOAP: () => organization.soap('reader', retrieveMultiple(fetchExpression(ASKED))),
  'plug-in FetchXML': () => inPlugin({ $type: 'FetchExpression', query: ASKED }),
  'plug-in QueryExpression': () => inPlugin(EXPRESSION),
};

test('a table that a step links is read and masked with the rights of the caller', async (t) => {
  for (const [path, read] of Object.entries(READS))
    await t.test(path, async () => {
      const { status, text } = await read();
      assert.equal(status, 200, text);
      for (const shown of ['P1', 'P2', 'B1', 'b.x_whole_m', '***'])
        assert.ok(text.includes(shown), `${shown} in ${text}`);
      // The stored 500 of the masked and of the hidden column.
      assert.doesNotMatch(text, /[">]500["<,}]/);
    });
});

test('a grant with a condition on the linked table keeps its rows, and a table without a grant is refused', () => {
  const { store } = organization;
  const names = (...grants) =>
    localOrganizationService(store, {
      userId: organization.users.reader,
      evidence: 'invented step test',
      grants: [grant('x_part'), ...grants],
    })
      .fetch(ASKED)
      .entities.map((row) => `${row.x_name} ${row['b.x_name']}`);
  assert.deepEqual(names(grant('x_box')), ['P1 B1', 'P2 B1']);
  assert.deepEqual(names(grant('x_box', { predicate: (row) => row.x_name !== 'B1' })), ['P3 B2', 'P4 B2']);
  assert.throws(() => names(), { status: 403, code: 'LocalBackendPermissionDenied' });
});

test('a caller without Read on the table that a step links is refused', async (t) => {
  const { store } = organization;
  await store.transact(() => {
    const { tables } = store.state;
    const { privilegeid } = tables.privilege.find((row) => row.name.toLowerCase() === 'prvreadx_box');
    tables.roleprivileges = tables.roleprivileges.filter(
      (row) => (row.privilegeid?.id ?? row.privilegeid) !== privilegeid,
    );
  });
  for (const [path, read] of Object.entries(READS))
    await t.test(path, async () => {
      const { status, text } = await read();
      assert.equal(status, path === 'SOAP' ? 500 : 403, text);
      assert.match(text, /is missing prvReadX_box privilege/);
      assert.doesNotMatch(text, /P1|B1/);
    });
});
