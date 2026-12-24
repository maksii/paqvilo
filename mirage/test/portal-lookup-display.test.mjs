// @test-kind contract: portal FetchXML resolves lookup display columns from the stored lookup with a fixed amount of security work
import assert from 'node:assert/strict';
import test from 'node:test';
import { simulatorFixture } from './fixtures/source-site.mjs';
import { signInHeaders } from '../testing/session.mjs';

const id = (n) => `00200000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const visitor = id(2);
const reader = 'Reader';

/** A portal whose signed-in visitor reads every row of `table` through the portal Web API. */
async function startPortal(t, { table, entitySet, columns, mappings, tables, enhanced = false }) {
  const app = await simulatorFixture(t, {
    prefix: 'paqvilo-lookup-display-',
    watch: false,
    files: {
      'website.yml': `adx_websiteid: ${id(1)}\nadx_name: Lookup fixture\nadx_enhancedauthorization: ${enhanced ? 3 : 0}`,
      'webrole.yml': `- adx_webroleid: ${id(3)}\n  adx_name: ${reader}`,
      'sitesetting.yml': [
        `- adx_name: Webapi/${table}/enabled\n  adx_value: "true"`,
        `- adx_name: Webapi/${table}/fields\n  adx_value: "${columns.join(',')}"`,
      ].join('\n'),
      'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /',
    },
    initial: {
      mappings,
      tables: { ...tables, contact: [{ contactid: visitor, fullname: 'Visitor' }, ...(tables.contact ?? [])] },
      permissions: [{ id: table, entity: table, scope: 'global', roles: [reader], operations: ['read'] }],
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured' },
    },
  });
  const headers = signInHeaders(app, visitor, { roles: [reader] });
  return {
    app,
    async query(body) {
      const source = `<fetch><entity name="${table}">${body}</entity></fetch>`;
      const response = await fetch(`${app.url}/_api/${entitySet}?fetchXml=${encodeURIComponent(source)}`, { headers });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text).value;
    },
  };
}
const select = (...names) => names.map((name) => `<attribute name="${name}"/>`).join('');
// The portal Web API answers a name column only under an alias; without one it leaves the name out.
const named = (...names) => names.map((name) => `<attribute name="${name}" alias="${name}_shown"/>`).join('');
const equals = (column, value) => `<filter><condition attribute="${column}" operator="eq" value="${value}"/></filter>`;
const lookup = (target, extra) => ({ dataverseType: 'lookup', targets: [target], ...extra });

test('a typed stored lookup shows its name when the table mapping declares no columns', async (t) => {
  const owner = id(31);
  const { query } = await startPortal(t, {
    table: 'account',
    entitySet: 'accounts',
    columns: ['accountid', 'owneridname'],
    mappings: { account: { entitySet: 'accounts', idColumn: 'accountid' }, systemuser: { idColumn: 'systemuserid' } },
    tables: {
      account: [{ accountid: id(30), name: 'Fixture account', ownerid: { id: owner, logical_name: 'systemuser' } }],
      systemuser: [{ systemuserid: owner, fullname: 'Current owner' }],
    },
  });
  const rows = await query(select('accountid', 'owneridname') + named('owneridname'));
  assert.deepEqual(
    rows.map((row) => [row.owneridname, row.owneridname_shown]),
    [[undefined, 'Current owner']],
  );
});

test('a lookup display filter resolves the secured columns of a table once, not once per row', async (t) => {
  const category = id(40);
  const resolutions = async (count) => {
    const { app, query } = await startPortal(t, {
      table: 'card',
      entitySet: 'cards',
      columns: ['cardid', 'categoryidname'],
      mappings: {
        category: { entitySet: 'categories', idColumn: 'categoryid', nameColumn: 'title' },
        card: { entitySet: 'cards', idColumn: 'cardid', fields: { categoryid: lookup('category') } },
      },
      tables: {
        category: [{ categoryid: category, title: 'Current' }],
        card: Array.from({ length: count }, (_, index) => ({ cardid: id(1000 + index), categoryid: category })),
      },
    });
    const mapping = app.store.state.mappings.card;
    let listed = 0;
    // Column security lists a table's columns to find the secured ones.
    mapping.fields = new Proxy(mapping.fields, {
      ownKeys(target) {
        listed++;
        return Reflect.ownKeys(target);
      },
    });
    assert.deepEqual(await query(select('cardid') + equals('categoryidname', 'Other')), []);
    return listed;
  };
  const few = await resolutions(5);
  assert.ok(few > 0);
  assert.equal(await resolutions(200), few);
});

// @test-kind security: a lookup display column never reveals a name or a lookup that column security hides from the visitor
test('secured lookups and secured target names stay hidden behind lookup display columns', async (t) => {
  const [vault, open] = [id(50), id(51)];
  const secured = { columnMetadata: { isSecured: true } };
  const columns = ['securedidname', 'vaultidname', 'openidname'];
  const { query } = await startPortal(t, {
    table: 'card',
    entitySet: 'cards',
    columns: ['cardid', ...columns],
    // Enhanced authorization reads as the visitor's mapped user, who holds no field security profile.
    enhanced: true,
    mappings: {
      contact: {
        entitySet: 'contacts',
        idColumn: 'contactid',
        fields: { fullname: { dataverseType: 'nvarchar', ...secured } },
      },
      category: { entitySet: 'categories', idColumn: 'categoryid', nameColumn: 'title' },
      card: {
        entitySet: 'cards',
        idColumn: 'cardid',
        fields: { securedid: lookup('category', secured), vaultid: lookup('contact'), openid: lookup('category') },
      },
    },
    tables: {
      contact: [{ contactid: vault, fullname: 'Secured name' }],
      category: [{ categoryid: open, title: 'Open name' }],
      card: [{ cardid: id(52), securedid: open, vaultid: vault, openid: open }],
    },
  });
  const [row] = await query(select('cardid', ...columns) + named(...columns));
  assert.deepEqual(
    columns.map((name) => row[`${name}_shown`] ?? null),
    [null, null, 'Open name'],
  );
  // Without an alias no name is in the answer, hidden or not.
  assert.deepEqual(
    columns.filter((name) => Object.hasOwn(row, name)),
    [],
  );
  const matches = async (column, value) => (await query(select('cardid') + equals(column, value))).length;
  assert.equal(await matches('securedidname', 'Open name'), 0);
  assert.equal(await matches('vaultidname', 'Secured name'), 0);
  assert.equal(await matches('openidname', 'Open name'), 1);
});
