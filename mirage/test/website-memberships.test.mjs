// @test-kind contract+security: another site's memberships grant no roles here and only invalid assignments produce findings
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPermissionModel, resolveRequestIdentity } from '../lib/permissions.mjs';

for (const format of ['standard', 'enhanced']) {
  test(`only unresolved ${format} memberships are reported across websites`, () => {
    const portal = { format, website: { id: 'here' }, records: [{ kind: 'webrole', id: 'ours', name: 'Member' }] };
    const enhanced = format === 'enhanced';
    const roleColumn = enhanced ? 'powerpagecomponentid' : 'adx_webroleid';
    const intersection = enhanced ? 'powerpagecomponent_mspp_webrole_contact' : 'adx_webrole_contact';
    const role = (roleId, site) =>
      enhanced
        ? { powerpagecomponentid: roleId, powerpagesiteid: site, powerpagecomponenttype: 11 }
        : { adx_webroleid: roleId, adx_websiteid: { id: site, logical_name: 'adx_website' } };
    const state = {
      tables: {
        contact: [{ contactid: 'alex' }, { contactid: 'blair', statecode: 1 }],
        [enhanced ? 'powerpagecomponent' : 'adx_webrole']: [
          role('theirs', 'elsewhere'),
          role('unexported', 'HERE'),
          role('unknown', null),
          ...(enhanced ? [{ ...role('page', 'elsewhere'), powerpagecomponenttype: 2 }] : []),
        ],
        [intersection]: [
          { contactid: 'alex', [roleColumn]: 'THEIRS' },
          { contactid: 'blair', [roleColumn]: 'theirs' },
          { contactid: 'missing', [roleColumn]: 'theirs' },
          { contactid: 'alex', [roleColumn]: 'missing' },
          { contactid: 'alex', [roleColumn]: 'unexported' },
          { contactid: 'alex', [roleColumn]: 'unknown' },
          ...(enhanced ? [{ contactid: 'alex', [roleColumn]: 'page' }] : []),
        ],
      },
      permissions: [],
      simulator: {},
    };
    const model = buildPermissionModel(portal, state);
    assert.deepEqual(model.memberships, []);
    assert.deepEqual(
      model.diagnostics
        .filter(({ code }) => code === 'PERSONA_MEMBERSHIP_UNRESOLVED')
        .map(({ contactId, roleId }) => [contactId, roleId]),
      [
        ['blair', 'theirs'],
        ['missing', 'theirs'],
        ['alex', 'missing'],
        ['alex', 'unexported'],
        ['alex', 'unknown'],
        ...(enhanced ? [['alex', 'page']] : []),
      ],
    );
    const visitor = resolveRequestIdentity(
      portal,
      state,
      { roleSource: 'memberships', contactId: 'alex' },
      () => state.tables.contact[0],
    );
    assert.deepEqual(visitor.roleIds, []);
    assert.ok(!visitor.diagnostics.some(({ roleId }) => roleId === 'theirs'));
    assert.equal(state.tables[intersection][0][roleColumn], 'THEIRS');
  });
}
