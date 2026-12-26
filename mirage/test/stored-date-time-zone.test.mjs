// @test-kind contract: a date without a time zone in an export or in seed data means the same instant on every computer; Mirage reads it as UTC
import test from 'node:test';
import assert from 'node:assert/strict';
import { storedInstant } from '../lib/liquid-dotnet.mjs';
import { pageAccess } from '../lib/page-access.mjs';
import { fixedClock } from '../lib/runtime-clock.mjs';
import { client, formBody, initialState, LOCAL_PROVIDER, simulator } from './support/external-sign-in.mjs';

const ZONES = ['Pacific/Auckland', 'America/Los_Angeles', 'UTC'];
/** Runs `work` with this process in a time zone. */
async function inZone(zone, work) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try {
    return await work();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

test('a stored date without a zone is UTC in every time zone; a zone, an offset and a Date object count', async () => {
  const midnight = Date.UTC(2026, 11, 22);
  for (const zone of ZONES)
    await inZone(zone, () => {
      for (const value of [
        '2026-12-22',
        '2026-12-22T00:00:00',
        '2026-12-22 00:00:00',
        '2026-12-22T00:00:00Z',
        '2026-12-22T02:00:00+02:00',
        new Date(midnight),
      ])
        assert.equal(storedInstant(value), midnight, `${zone} ${value}`);
      for (const value of [null, undefined, '', 'later']) assert.ok(Number.isNaN(storedInstant(value)));
    });
});

test('an invitation is valid through its expiry day in UTC, whatever the time zone of the computer', async (t) => {
  const values = ['2026-12-22', '2026-12-22T00:00:00', '2026-12-22T00:00:00Z'];
  const rows = values.map((value, index) => ({
    adx_invitationid: `invitation-${index}`,
    adx_invitationcode: `code-${index}`,
    adx_type: 756150001,
    adx_expirydate: value,
    statecode: 0,
    statuscode: 1,
  }));
  const state = initialState({
    tables: { adx_invitation: rows },
    mappings: { adx_invitation: { entitySet: 'adx_invitations', idColumn: 'adx_invitationid' } },
  });
  const clock = fixedClock(Date.parse('2026-12-22T00:00:00Z'));
  const { app } = await simulator(t, LOCAL_PROVIDER, state, { clock });
  for (const zone of ZONES)
    await inZone(zone, async () => {
      for (const [at, status] of [
        ['2026-12-22T00:30:00Z', 302],
        ['2026-12-22T09:30:00Z', 302],
        ['2026-12-22T23:30:00Z', 302],
        ['2026-12-23T00:30:00Z', 400],
      ]) {
        clock.set(Date.parse(at));
        const browser = client(app);
        for (const [index, value] of values.entries()) {
          const token = await browser.token();
          const answer = await browser.request(
            '/Account/Login/RedeemInvitation',
            formBody({ __RequestVerificationToken: token, InvitationCode: `code-${index}` }),
          );
          const accepted = answer.status === 302;
          assert.equal(accepted, status === 302, `${zone} ${at} ${value}`);
          if (!accepted) assert.match(await answer.text(), /Invalid invitation code\./);
        }
      }
    });
});

test('the release and expiration of a web file without a zone are the same instants in every time zone', async () => {
  const portal = { pages: [{ id: 'home', url: '/', parentId: null, metadata: {} }], records: [], webFiles: [] };
  const code = (metadata, now) =>
    pageAccess(
      portal,
      { file: 'a.pdf', metadata: { adx_parentpageid: 'home', ...metadata } },
      { id: null, roles: [] },
      { now: Date.parse(now) },
    ).code;
  for (const zone of ZONES)
    await inZone(zone, () => {
      const release = { adx_releasedate: '2026-12-22T12:00:00' };
      const expiration = { adx_expirationdate: '2026-12-22T12:00:00' };
      const outside = 'WEB_FILE_NOT_RELEASED';
      assert.equal(code(release, '2026-12-22T11:30:00Z'), outside, zone);
      assert.notEqual(code(release, '2026-12-22T12:30:00Z'), outside, zone);
      assert.equal(code(expiration, '2026-12-22T12:30:00Z'), outside, zone);
      assert.notEqual(code(expiration, '2026-12-22T11:30:00Z'), outside, zone);
    });
});
