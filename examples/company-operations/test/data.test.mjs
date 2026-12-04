// @test-kind tooling: the committed fixture catalogues are outputs of the repository's own generator scripts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { readManifest, readCatalogue } from 'paqvilo/dataverse';
import { makeTemporaryDirectory } from 'paqvilo/mirage/testing/owned-fixture.mjs';
const CLI_HANG_GUARD_MS = 170_000; // hang guard only: a blocked synchronous child cannot be ended by the test runner
const schema = await readManifest(new URL('../dataverse/manifest.json', import.meta.url)),
  data = await readCatalogue(new URL('../data/catalogue.json', import.meta.url));
const rows = (table) => data.records.filter((r) => r.table === table),
  byKey = new Map(data.records.map((r) => [r.key, r]));
const option = (name, label) =>
  schema.choices.find((c) => c.name === name).options.find((o) => o.label === label).value;
const standard = {
  account: ['name', 'accountnumber'],
  contact: ['firstname', 'lastname', 'emailaddress1', 'telephone1'],
  transactioncurrency: ['currencyname', 'isocurrencycode', 'currencysymbol', 'currencyprecision', 'exchangerate'],
};
function root(account) {
  const row = byKey.get(account);
  return (
    row.refs.pqvd_rootaccountid ?? (row.fields.pqvd_orgkind === option('pqvd_orgkind', 'Company') ? account : null)
  );
}
function accountOfEmployment(key) {
  return byKey.get(byKey.get(key).refs.pqvd_orgcontactid).refs.pqvd_accountid;
}
test('all fixture fields/types/required values and lookup targets agree with the actual schema manifest', () => {
  for (const r of data.records) {
    const t = schema.tables.find((t) => t.name === r.table),
      columns = [...(t.primaryName ? [t.primaryName] : []), ...t.columns];
    for (const [field, value] of Object.entries(r.fields)) {
      const c = columns.find((c) => c.name === field);
      assert.ok(c || standard[r.table]?.includes(field), `${r.key}: unknown scalar ${field}`);
      if (!c) continue;
      if (value === null) {
        assert.notEqual(c.required, 'required');
        continue;
      }
      if (['string', 'memo'].includes(c.type ?? 'string'))
        assert.ok(typeof value === 'string' && value.length <= c.maxLength);
      if (['integer', 'decimal', 'money', 'double'].includes(c.type))
        assert.ok(typeof value === 'number' && value >= c.min && value <= c.max);
      if (c.type === 'integer') assert.ok(Number.isInteger(value));
      if (c.type === 'boolean') assert.equal(typeof value, 'boolean');
      if (c.type === 'datetime') assert.ok(Number.isFinite(Date.parse(value)));
      if (['choice', 'multichoice'].includes(c.type)) {
        const values = schema.choices.find((x) => x.name === c.choice).options.map((o) => o.value);
        assert.ok((Array.isArray(value) ? value : [value]).every((v) => values.includes(v)));
      }
    }
    for (const c of columns.filter((c) => c.required === 'required'))
      assert.ok(r.fields[c.name] !== null && r.fields[c.name] !== undefined, `${r.key}: required ${c.name}`);
    const rels = schema.relationships.filter((rel) => rel.kind === 'oneToMany' && rel.child === r.table);
    for (const [field, key] of Object.entries(r.refs)) {
      if (key === null) continue;
      const target = byKey.get(key);
      assert.ok(
        rels.some((rel) => rel.lookup.name === field && rel.parent === target.table) ||
          (field === 'parentaccountid' && target.table === 'account') ||
          (field === 'parentcustomerid' && target.table === 'account') ||
          (field === 'transactioncurrencyid' && target.table === 'transactioncurrency'),
        `${r.key}: lookup ${field} target`,
      );
    }
    for (const rel of rels.filter((rel) => rel.lookup.required === 'required'))
      assert.ok(r.refs[rel.lookup.name], `${r.key}: required lookup ${rel.lookup.name}`);
  }
});
test('fixture size, multi-org employment and directory paging cover the specification', () => {
  assert.equal(rows('account').filter((r) => !r.mutableCanary).length, 16);
  assert.equal(rows('contact').filter((r) => !r.mutableCanary).length, 24);
  assert.equal(rows('pqvd_accessrole').length, 12);
  assert.equal(rows('pqvd_equipment').filter((r) => !r.mutableCanary).length, 48);
  assert.ok(
    rows('pqvd_employment').filter((r) => r.fields.pqvd_employmentstate === option('pqvd_employmentstate', 'Active'))
      .length >= 30,
  );
  assert.equal(data.personas.length, 24);
  assert.equal(data.scenarios.length, 28);
  assert.ok(data.queries.find((q) => q.id === 'R33').expected.length >= 12);
  assert.equal(data.queries.find((q) => q.id === 'R33').pageSize, 5);
  const p13 = rows('pqvd_employment').filter((e) => byKey.get(e.refs.pqvd_orgcontactid).refs.pqvd_contactid === 'P13');
  assert.ok(p13.some((e) => e.fields.pqvd_engagementkind === option('pqvd_engagementkind', 'Permanent employee')));
  assert.ok(p13.some((e) => e.fields.pqvd_engagementkind === option('pqvd_engagementkind', 'External contractor')));
});
test('account/reporting chains, terms and custody satisfy business invariants', () => {
  for (const a of rows('account')) {
    const visited = new Set();
    let current = a;
    while (current) {
      assert.ok(!visited.has(current.key), 'account cycle');
      visited.add(current.key);
      current = byKey.get(current.refs.parentaccountid);
    }
    if (a.refs.parentaccountid) assert.equal(root(a.key), root(a.refs.parentaccountid));
  }
  for (const e of rows('pqvd_employment')) {
    const account = accountOfEmployment(e.key);
    assert.equal(byKey.get(e.refs.pqvd_departmentid).refs.pqvd_accountid, account);
    if (e.refs.pqvd_manageremploymentid) {
      assert.equal(root(accountOfEmployment(e.refs.pqvd_manageremploymentid)), root(account));
      const seen = new Set();
      let current = e;
      while (current) {
        assert.ok(!seen.has(current.key), 'manager cycle');
        seen.add(current.key);
        current = byKey.get(current.refs.pqvd_manageremploymentid);
      }
    }
    const term = rows('pqvd_employmentterms').find((t) => t.refs.pqvd_employmentid === e.key);
    assert.ok(term);
    if (e.fields.pqvd_engagementkind === option('pqvd_engagementkind', 'External contractor')) {
      assert.ok(e.refs.pqvd_supplieraccountid && e.fields.pqvd_enddate && term.fields.pqvd_dayrate);
      assert.equal(term.fields.pqvd_annualsalary, null);
    } else assert.ok(term.fields.pqvd_annualsalary);
    if (e.fields.pqvd_engagementkind === option('pqvd_engagementkind', 'Fixed-term employee'))
      assert.ok(e.fields.pqvd_enddate);
  }
  for (const e of rows('pqvd_equipment')) {
    const issued = rows('pqvd_assignment').filter(
      (a) =>
        a.refs.pqvd_equipmentid === e.key && a.fields.pqvd_assignmentstate === option('pqvd_assignmentstate', 'Issued'),
    );
    assert.ok(issued.length <= 1);
    assert.equal(e.refs.pqvd_currentassignmentid, issued[0]?.key ?? null);
    const room = byKey.get(e.refs.pqvd_roomid),
      building = byKey.get(room.refs.pqvd_buildingid),
      site = byKey.get(building.refs.pqvd_siteid);
    assert.equal(site.refs.pqvd_accountid, e.refs.pqvd_accountid);
    for (const assignment of issued) {
      assert.equal(accountOfEmployment(assignment.refs.pqvd_employmentid), e.refs.pqvd_accountid);
      assert.equal(
        byKey.get(assignment.refs.pqvd_employmentid).fields.pqvd_employmentstate,
        option('pqvd_employmentstate', 'Active'),
      );
    }
  }
});
test('exclusive effective principals and projections cannot cross scope or survive revocation', () => {
  const principalNames = rows('pqvd_accessrole').map((r) => r.fields.pqvd_principalcolumn);
  for (const g of rows('pqvd_accesspermission')) {
    const role = byKey.get(g.refs.pqvd_roleid),
      effective =
        g.fields.pqvd_accessstate === option('pqvd_accessstate', 'Active') &&
        (!g.fields.pqvd_validuntil || g.fields.pqvd_validuntil > data.clock),
      principals = principalNames.filter((n) => g.refs[n]);
    assert.equal(principals.length, effective ? 1 : 0);
    if (effective) {
      assert.equal(principals[0], role.fields.pqvd_principalcolumn);
      assert.equal(g.refs[principals[0]], g.refs.pqvd_granteecontactid);
    }
    const links = data.associations.filter((a) => a.from === g.key);
    assert.equal(links.length, 8);
    if (!effective) assert.ok(links.every((a) => !a.to.length));
    for (const a of links.filter(
      (a) =>
        !['pqvd_access_currencies', 'pqvd_access_currencyreferences', 'pqvd_access_referenceaccounts'].includes(
          a.relationship,
        ),
    ))
      for (const target of a.to) {
        const row = byKey.get(target);
        const targetAccount =
          row.table === 'account'
            ? row.key
            : row.table === 'pqvd_orgcontact' || row.table === 'pqvd_department' || row.table === 'pqvd_equipment'
              ? row.refs.pqvd_accountid
              : accountOfEmployment(row.key);
        assert.equal(root(targetAccount), root(g.refs.pqvd_scopeaccountid));
      }
    if (g.fields.pqvd_scopekind === option('pqvd_scopekind', 'Engagement')) {
      assert.equal(
        byKey.get(byKey.get(g.refs.pqvd_employmentid).refs.pqvd_orgcontactid).refs.pqvd_contactid,
        g.refs.pqvd_granteecontactid,
      );
      const equipment = links.find((a) => a.relationship === 'pqvd_access_equipments').to;
      for (const target of equipment)
        assert.ok(
          rows('pqvd_assignment').some(
            (a) =>
              a.refs.pqvd_equipmentid === target &&
              a.refs.pqvd_employmentid === g.refs.pqvd_employmentid &&
              a.fields.pqvd_assignmentstate === option('pqvd_assignmentstate', 'Issued'),
          ),
        );
    }
  }
});
test('five complete deep paths, all paired read IDs, explicit collision expectations and no invented evidence', () => {
  assert.equal(data.deepChains.length, 5);
  for (const chain of data.deepChains) {
    assert.equal(chain.keys.length, 11);
    for (const key of chain.keys) assert.ok(byKey.has(key));
    for (let i = 2; i < chain.keys.length; i++) {
      const r = byKey.get(chain.keys[i]);
      assert.ok(Object.values(r.refs).includes(chain.keys[i - 1]), `broken path ${r.key}`);
    }
  }
  for (let i = 1; i <= 36; i++)
    assert.ok(
      data.queries.some(
        (q) => q.id === 'R' + String(i).padStart(2, '0') || q.id.startsWith('R' + String(i).padStart(2, '0') + '-'),
      ),
    );
  for (const q of data.queries) {
    assert.equal((q.fetchXml.match(/operator="ne"/g) ?? []).length, 2);
    assert.ok(q.fetchXml.includes('{{operationId}}'));
  }
  const mixed = data.scenarios.find((s) => s.id === 'hr-a-it-b');
  assert.equal(mixed.expected.find((e) => e.target === 'EQ-A-RIV-00').allowed, false);
  assert.equal(mixed.expected.find((e) => e.target === 'EQ-B-LAKE-00').allowed, true);
  assert.equal(data.scenarios.find((s) => s.id === 'revoked-parent-tree').defaultStatus.startsWith('Blocked'), true);
  assert.equal(rows('pqvd_pluginevent').length, 0);
  assert.equal(rows('pqvd_testresult').length, 0);
  assert.ok(rows('pqvd_testrun').every((r) => r.fields.pqvd_runstate === option('pqvd_runstate', 'Incomplete')));
});

test('regenerated invented fixtures retain their committed deterministic record identities', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-public-fixture-ids-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'catalogue.json');
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../prepare-data.mjs', import.meta.url)), '--out', output],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: CLI_HANG_GUARD_MS,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const generated = JSON.parse(await fs.readFile(output, 'utf8'));
  const identities = (catalogue) => catalogue.records.map(({ key, id }) => [key, id]);
  assert.deepEqual(identities(generated), identities(data));
  assert.equal(
    generated.records.find((record) => record.key === 'currency-USD').id,
    '4423dab3-61bc-56f6-ba62-5c6135165abd',
  );
});

test('committed catalogues are byte-identical to the output of their generator scripts', async (t) => {
  const directory = await makeTemporaryDirectory(path.join(os.tmpdir(), 'paq-generated-catalogues-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const generate = (script, args) => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(`../${script}`, import.meta.url)), ...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: CLI_HANG_GUARD_MS,
    });
    assert.equal(result.status, 0, result.stderr);
  };
  const generated = path.join(directory, 'catalogue.json');
  const generatedStress = path.join(directory, 'stress-catalogue.json');
  generate('prepare-data.mjs', ['--out', generated]);
  generate('prepare-stress-data.mjs', ['--catalogue', generated, '--out', generatedStress]);
  const committed = (name) => fs.readFile(new URL(`../data/${name}`, import.meta.url));
  assert.ok(
    (await fs.readFile(generated)).equals(await committed('catalogue.json')),
    'data/catalogue.json differs from prepare-data.mjs output; run npm run data:prepare',
  );
  assert.ok(
    (await fs.readFile(generatedStress)).equals(await committed('stress-catalogue.json')),
    'data/stress-catalogue.json differs from prepare-stress-data.mjs output; run npm run stress:prepare',
  );
});
test('every scenario expectation names the stored record it is checked against', async () => {
  for (const file of ['catalogue.json', 'stress-catalogue.json']) {
    const { records, scenarios } = JSON.parse(await fs.readFile(new URL('../data/' + file, import.meta.url), 'utf8'));
    const idOf = new Map(records.map((record) => [record.key, record.id]));
    for (const { id, expected } of scenarios)
      for (const expectation of expected)
        assert.equal(expectation.id, idOf.get(expectation.target), `${file}: ${id} ${expectation.target}`);
  }
});
