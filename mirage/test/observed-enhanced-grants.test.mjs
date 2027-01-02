// @test-kind security+contract: a recorded missing Read narrows only the named mapped role and privilege in enhanced authorization.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeTemporaryDirectory, ownedFixture } from '../testing/owned-fixture.mjs';
import { signInHeaders } from '../testing/session.mjs';
import { simulatorFixture } from './fixtures/source-site.mjs';
import { grant, id } from './support/permission-path-site.mjs';

const member = id('aa');
const reviewer = id('bb');
const contacts = [id('01'), id('02')];
const privilege = 'prvReadx_detail';
const mismatch = 'PORTAL_AUTHORIZATION_READ_GRANT_MISMATCH';
const queried = ['x_detail', 'x_sibling'];

// Each visitor has one chain and a sibling below the root. The chain uses either distinct tables or a detail self-lookup.
function hierarchy(depth, distinct = false) {
  const mappings = {
    contact: {
      entitySet: 'contacts',
      idColumn: 'contactid',
      nameColumn: 'fullname',
      dataverseMetadata: { schemaName: 'contact' },
    },
  };
  const tables = {
    contact: contacts.map((contactid, index) => ({ contactid, fullname: `Visitor ${index}`, statecode: 0 })),
  };
  // The explicit grant and the implicit prvReadContact use different casing for the same privilege.
  const permissions = [grant('contact', 'contact', 'self')];
  function add(key, entity, parent) {
    const target = parent ? permissions.find((rule) => rule.id === parent).entity : 'contact';
    const field = target === entity ? 'x_ancestorid' : 'x_parentid';
    const mapping = (mappings[entity] ??= {
      entitySet: `${entity}s`,
      idColumn: `${entity}id`,
      fields: {},
      relationships: {},
    });
    const relationship = { entity: target, from: field, to: `${target}id`, many: false };
    mapping.fields[field] = { dataverseType: 'lookup', targets: [target] };
    mapping.relationships[field] = relationship;
    const roles = entity === 'x_sibling' ? ['Member'] : ['Member', 'Reviewer'];
    permissions.push(
      parent
        ? grant(key, entity, 'parent', { parentPermissionId: parent, relationship, roles })
        : grant(key, entity, 'contact', { field, roles }),
    );
    contacts.forEach((contact, index) => {
      (tables[entity] ??= []).push({
        [mapping.idColumn]: id(`${key}${index}`),
        [field]: { id: parent ? id(`${parent}${index}`) : contact, logical_name: target },
      });
    });
  }
  add('1', 'x_root');
  add('2', 'x_group', '1');
  add('3', 'x_part', '2');
  add('9', 'x_sibling', '1');
  for (let level = 4; level <= depth; level++)
    add(String(level), distinct && level !== depth ? `x_step${level}` : 'x_detail', String(level - 1));
  if (distinct) permissions.at(-1).operations.push('update');
  return { mappings, tables, permissions };
}

async function site(t, depth, state, { model = 3, additional = [], distinct = false, ...options } = {}) {
  const reads = distinct ? ['x_group', ...queried] : queried;
  return simulatorFixture(t, {
    prefix: 'observed-grants-',
    port: 0,
    watch: false,
    files: {
      'website.yml': `adx_websiteid: ${id('ab')}\nadx_name: Invented\nadx_enhancedauthorization: ${model}`,
      'webrole.yml': `- adx_webroleid: ${member}\n  adx_name: Member\n- adx_webroleid: ${reviewer}\n  adx_name: Reviewer`,
      'sitesetting.yml': reads
        .map(
          (table) =>
            `- adx_name: Webapi/${table}/enabled\n  adx_value: true\n- adx_name: Webapi/${table}/fields\n  adx_value: ${table}id`,
        )
        .join('\n'),
      'home.webpage.yml': 'adx_webpageid: home\nadx_name: Home\nadx_partialurl: /\nadx_pagetemplateid: page',
      'home.pagetemplate.yml': 'adx_pagetemplateid: page\nadx_webtemplateid: template',
      'home.webtemplate.yml': 'adx_webtemplateid: template\nadx_name: Home',
      'home.webtemplate.source.html': reads
        .map(
          (table) =>
            `{% fetchxml q %}<fetch><entity name="${table}"><attribute name="${table}id"/></entity></fetch>{% endfetchxml %}` +
            `<b id="${table}">{% for row in q.results.entities %}{{row.${table}id}}{% endfor %}</b>`,
        )
        .join(''),
    },
    initial: {
      version: 1,
      settings: { permissionMode: 'enforce' },
      simulator: { permissionSource: 'configured' },
      ...hierarchy(depth, distinct),
    },
    observed: {
      enhancedReadGrants: [
        { webRoleId: member, privilege, state },
        { webRoleId: member, privilege: 'prvReadx_sibling', state: 'granted' },
        ...additional,
      ],
    },
    ...options,
  });
}

async function checkReads(app, denied, role = 'Member', refused = '') {
  for (const [index, contact] of contacts.entries()) {
    const headers = signInHeaders(app, contact, { roles: [role] });
    const page = await fetch(app.url + '/', { headers });
    assert.equal(page.status, 200);
    const html = await page.text();
    for (const table of queried) {
      const response = await fetch(`${app.url}/_api/${table}s?$select=${table}id`, { headers });
      const body = await response.json();
      if (table === denied) {
        assert.deepEqual([response.status, body.error?.code], [403, '90040120']);
        assert.ok(html.includes(`<b id="${table}"></b>`));
      } else {
        const expected = id(`${table === 'x_detail' ? 4 : 9}${index}`);
        let { value } = body;
        if (table === refused) {
          assert.deepEqual([response.status, body.error?.code], [501, '9004010D']);
          const fetchXml = `<fetch><entity name="${table}"><attribute name="${table}id"/></entity></fetch>`;
          const other = await fetch(`${app.url}/_api/${table}s?fetchXml=${encodeURIComponent(fetchXml)}`, { headers });
          assert.equal(other.status, 200);
          ({ value } = await other.json());
        } else assert.equal(response.status, 200);
        assert.deepEqual(
          value.map((row) => row[`${table}id`]),
          [expected],
        );
        assert.ok(html.includes(`<b id="${table}">${expected}</b>`));
      }
    }
  }
}

// @test-kind contract: a generated role has one row of a privilege, whose id follows from both, so a start can open the state it wrote
test('an explicit and an implicit grant that spell one privilege differently are one row, and the next start opens the state', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'observed-grants-state-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'state.json');
  const contactReads = (app) =>
    app.store
      .tableRows('roleprivileges')
      .filter((row) => /^prvreadcontact$/i.test(row.privilegeid.name) && row.roleid.name === 'Member');
  const app = await site(t, 4, 'granted', { stateFile });
  await checkReads(app);
  const [row, ...others] = contactReads(app);
  assert.equal(others.length, 0);
  const filters = app.store.tableRows('recordfilter').filter((item) => item.recordfilterid === row.recordfilterid.id);
  assert.equal(filters.length, 1);
  await app.close();
  const again = await site(t, 4, 'granted', { stateFile, initial: undefined });
  await checkReads(again);
  assert.deepEqual(
    contactReads(again).map((item) => item.roleprivilegeid),
    [row.roleprivilegeid],
  );
});

// A table whose privilege prvReadPluginType every generated role holds with Global depth. The schema name spells it in
// another case, and a table permission gives the record filter depth.
const twoDepths =
  /Role Member has the privilege prvReadplugintype at different depths: RecordFilter, Global\..*Correct .*the table permissions/i;
const pluginTypes = grant('plugin-type', 'plugintype', 'global');
function pluginTypeSite(permissions = []) {
  const source = hierarchy(4);
  source.permissions.push(...permissions);
  source.mappings.plugintype = {
    entitySet: 'plugintypes',
    idColumn: 'plugintypeid',
    dataverseMetadata: { schemaName: 'plugintype' },
  };
  return {
    version: 1,
    settings: { permissionMode: 'enforce' },
    simulator: { permissionSource: 'configured' },
    ...source,
  };
}

// @test-kind contract: which of the two depths the platform keeps is not recorded, so a start refuses them as it does those of a role file
test('an explicit and an implicit grant that spell one privilege differently at two depths stop the start', async (t) => {
  const root = await makeTemporaryDirectory(path.join(os.tmpdir(), 'observed-grants-refused-'));
  ownedFixture(t).remove(() => fs.rm(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'state.json');
  const initial = pluginTypeSite([pluginTypes]);
  await assert.rejects(site(t, 4, 'granted', { initial, stateFile }), (error) => {
    assert.deepEqual([error.status, error.code], [409, 'SecuritySeedIdentityConflict']);
    assert.match(error.message, twoDepths);
    return true;
  });
  await assert.rejects(fs.access(stateFile), { code: 'ENOENT' });
  // Without enhanced authorization no role is generated, so nothing conflicts.
  await checkReads(await site(t, 4, 'granted', { initial, model: 0 }), undefined, 'Member', 'x_detail');
});

// @test-kind contract: a table permission that arrives while Mirage runs meets the same refusal at the next request of a visitor
test('a table permission added at run time that gives one privilege two depths leaves the visitor without access', async (t) => {
  const app = await site(t, 4, 'granted', { initial: pluginTypeSite() });
  await app.store.transact(() => {
    app.store.state.permissions.push(pluginTypes);
  });
  const response = await fetch(`${app.url}/_api/x_details?$select=x_detailid`, {
    headers: signInHeaders(app, contacts[0], { roles: ['Member'] }),
  });
  assert.equal(response.status, 403);
  const failure = app.state().diagnostics.find((entry) => entry.code === 'PORTAL_AUTHORIZATION_SYNC_FAILED');
  assert.match(failure.message, twoDepths);
  assert.equal(
    app.store.tableRows('roleprivileges').some((row) => row.roleid.name === 'Member'),
    false,
  );
});

for (const [depth, state] of [
  [4, 'missing'],
  [8, 'missing'],
  [8, 'invalid-filter'],
]) {
  test(`enhanced Read recorded as ${state} denies the detail on both branches at depth ${depth}`, async (t) => {
    const app = await site(t, depth, state);
    await checkReads(app, 'x_detail');
    const findings = app.state().diagnostics.filter(({ code }) => code === mismatch);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /prvReadx_detail/i);
    assert.ok(findings[0].message.includes(state));
  });
}

test('a confirmed enhanced Read and an unaffected standard Read both keep each visitor on its own branch', async (t) => {
  // With standard authorization Dataverse refuses the OData list of a Parent path of three lookups up to a Contact
  // permission, and no other read (recorded 2026-12-31, two runs, replay suite upstream-parent-path-lists).
  for (const [app, refused] of [
    [await site(t, 4, 'granted')],
    [await site(t, 4, 'missing', { model: 0 }), 'x_detail'],
  ]) {
    await checkReads(app, undefined, 'Member', refused);
    assert.equal(
      app.state().diagnostics.some(({ code }) => code === mismatch),
      false,
    );
  }
});

test('a valid enhanced grant reaches all five detail rows on the visitor’s branch at eight levels', async (t) => {
  const app = await site(t, 8, 'granted');
  for (const [index, contact] of contacts.entries()) {
    const headers = signInHeaders(app, contact, { roles: ['Member'] });
    const response = await fetch(`${app.url}/_api/x_details?$select=x_detailid`, { headers });
    assert.equal(response.status, 200);
    const { value } = await response.json();
    assert.deepEqual(
      value.map((row) => row.x_detailid).sort(),
      [4, 5, 6, 7, 8].map((level) => id(`${level}${index}`)),
    );
  }
});

test('a missing intermediate Read does not extend the lookup observation to a detail self-lookup', async (t) => {
  const app = await site(t, 5, 'granted', {
    additional: [{ webRoleId: member, privilege: 'prvReadx_group', state: 'missing' }],
  });
  // Level four needs only the existing two-parent rule. The fifth level points back to the same table.
  await checkReads(app);
});

test('a missing mapped Read closes the intermediate table but its scope still filters deeper granted reads', async (t) => {
  const app = await site(t, 8, 'granted', {
    distinct: true,
    additional: [{ webRoleId: member, privilege: 'prvReadx_group', state: 'missing' }],
  });
  for (const [index, contact] of contacts.entries()) {
    const headers = signInHeaders(app, contact, { roles: ['Member'] });
    const group = await fetch(`${app.url}/_api/x_groups?$select=x_groupid`, { headers });
    assert.deepEqual([group.status, (await group.json()).error?.code], [403, '90040120']);
    const expected = id(`8${index}`);
    const fetchXml = '<fetch><entity name="x_detail"><attribute name="x_detailid"/></entity></fetch>';
    for (const query of ['$select=x_detailid', 'fetchXml=' + encodeURIComponent(fetchXml)]) {
      const response = await fetch(`${app.url}/_api/x_details?${query}`, { headers });
      assert.equal(response.status, 200);
      assert.deepEqual(
        (await response.json()).value.map((row) => row.x_detailid),
        [expected],
      );
    }
    const page = await fetch(app.url + '/', { headers });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('<b id="x_group"></b>'));
    assert.ok(html.includes(`<b id="x_detail">${expected}</b>`));
    // Both roles have Update on the detail. Only the one with the full parent grants can exercise it.
    const row = app.store.tableRows('x_detail').find((item) => item.x_detailid === expected);
    for (const role of ['Member', 'Reviewer']) {
      const { identity } = app.signIn(contact, { roles: [role] });
      await app.store.portalAuthorization.prepare(identity);
      assert.equal(app.store.allowed('x_detail', 'update', row, identity), role === 'Reviewer');
    }
  }
});

test('the second role keeps its own detail grant and a recorded grant alone creates no sibling privilege', async (t) => {
  const app = await site(t, 4, 'missing', {
    additional: [
      { webRoleId: reviewer, privilege: privilege.toUpperCase(), state: 'granted' },
      { webRoleId: reviewer, privilege: 'prvReadx_sibling', state: 'granted' },
      { webRoleId: member, privilege: 'prvReadContact', state: 'missing' },
    ],
  });
  await checkReads(app, 'x_detail');
  await checkReads(app, 'x_sibling', 'Reviewer');
  // The portal would also deny the sibling if a Dataverse grant were accidentally added without a table permission.
  const { role, privilege: privileges, roleprivileges } = app.store.state.tables;
  const held = (name, right) => {
    const { roleid } = role.find((row) => row.name === name);
    const { privilegeid } = privileges.find((row) => row.name.toLowerCase() === right.toLowerCase());
    return roleprivileges.some((row) => row.roleid.id === roleid && row.privilegeid.id === privilegeid);
  };
  assert.equal(held('Member', privilege), false);
  assert.equal(held('Reviewer', privilege), true);
  assert.equal(held('Member', 'prvReadx_sibling'), true);
  assert.equal(held('Reviewer', 'prvReadx_sibling'), false);
  assert.equal(held('Member', 'prvReadContact'), false);
  assert.equal(held('Reviewer', 'prvReadContact'), true);
  const findings = app.state().diagnostics.filter(({ code }) => code === mismatch);
  assert.equal(findings.length, 3);
  assert.ok(findings.some((item) => item.message.includes(reviewer) && item.message.includes('prvReadx_sibling')));
});
