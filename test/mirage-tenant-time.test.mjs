// @test-kind contract: `mirage time` on a tenant moves the authority and every organization together, and --site only one (mirage/docs/time.md)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectRuntime } from '../mirage/testing/runtime.mjs';
import { freePorts } from '../mirage/test/support/free-ports.mjs';
import { inventedSecret } from '../mirage/test/support/signed-in-dataverse.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { workspace } from './mirage-stop-workspace.mjs';

const APP = '10000000-0000-4000-8000-0000000000e1';
const ADA = '10000000-0000-4000-8000-0000000000e2';
const SECRET = 'SIM_TENANT_TIME_TEST_SECRET';
const REDIRECT = 'http://localhost:1/callback';
const DAY = 86_400_000;

const site = (port) => ({ mirage: { port: 0, runtime: { kind: 'dataverse-api' }, dataverse: { port } } });
const catalogue = ([sales, service]) => ({
  portals: 'all',
  sites: { sales: site(sales), service: site(service) },
  tenants: {
    contoso: {
      sites: ['sales', 'service'],
      users: [{ domainname: 'ada@contoso.example', fullname: 'Ada', objectId: ADA, roles: ['System Administrator'] }],
      applications: [
        {
          appId: APP,
          displayName: 'Switcher',
          secretEnvironmentVariable: SECRET,
          redirectUris: [REDIRECT],
          roles: ['System Administrator'],
        },
      ],
    },
  },
});

/** Signs in once; `token(origin)` answers the token answer for an organization from the newest refresh token. */
async function signIn(authority, first) {
  const post = (endpoint, fields) =>
    fetch(`${authority}/oauth2/v2.0/${endpoint}`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: APP, ...fields }),
      headers: { connection: 'close' },
      redirect: 'manual',
    });
  const scope = `${first}/user_impersonation openid offline_access`;
  const picked = await post('authorize', { response_type: 'code', redirect_uri: REDIRECT, scope, oid: ADA });
  const code = new URL(picked.headers.get('location')).searchParams.get('code');
  let refresh = null;
  const redeem = async (fields) => {
    const answer = await (await post('token', { client_secret: process.env[SECRET], ...fields })).json();
    refresh = answer.refresh_token ?? refresh;
    return answer;
  };
  await redeem({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT });
  return (origin) =>
    redeem({ grant_type: 'refresh_token', refresh_token: refresh, scope: `${origin}/user_impersonation` });
}

test(
  'one command moves a tenant, and one organization alone is refused by its clock',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    inventedSecret(t, SECRET);
    const work = await workspace(t);
    const config = path.join(work.cwd, 'paqvilo.config.yml');
    await fs.writeFile(config, JSON.stringify(catalogue(await freePorts(2))));
    const run = (...args) =>
      work.run(['mirage', ...args, '--config', config, '--json'], { [SECRET]: process.env[SECRET] });
    const command = async (...args) => {
      const result = await run(...args);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    };
    const started = Object.fromEntries((await command('start')).portals.map((item) => [item.site, item]));
    const [sales, service] = [started.sales.dataverseApi, started.service.dataverseApi];
    const whoAmI = async (origin, { access_token: token }) =>
      (
        await fetch(`${origin}/api/data/v9.2/WhoAmI`, {
          headers: { authorization: `Bearer ${token}`, connection: 'close' },
        })
      ).status;
    const token = await signIn(started.sales.dataverseAuthority, sales);
    const before = await token(service);
    assert.equal(await whoAmI(service, before), 200);

    const moved = await command('time', 'shift', '+12h');
    assert.deepEqual([moved.tenant, moved.authority, moved.differ, moved.stopped], ['contoso', 'sales', [], []]);
    assert.deepEqual(
      moved.sites.map((item) => [item.site, item.status.offsetMs]),
      [
        ['sales', DAY / 2],
        ['service', DAY / 2],
      ],
    );
    assert.equal(await whoAmI(service, before), 401, 'an access token of 12 hours ago');
    const later = await token(service);
    assert.equal(later.error_description, undefined);
    assert.equal(await whoAmI(service, later), 200, 'the refresh token goes on');

    // Even an organization already one millisecond short of the target must follow the authority.
    const follower = await connectRuntime({ origin: started.service.url });
    await follower.time.set(undefined, { offsetMs: DAY / 2 + 999 });
    const shifted = await command('time', 'shift', '+1s');
    assert.deepEqual(
      shifted.sites.map(({ status }) => status.offsetMs),
      [DAY / 2 + 1000, DAY / 2 + 1000],
    );

    const frozen = await command('time', 'set', '2031-02-28T12:00:00Z', '--freeze');
    assert.deepEqual(
      frozen.sites.map(({ status }) => [status.server, status.frozen]),
      [
        ['2031-02-28T12:00:00.000Z', true],
        ['2031-02-28T12:00:00.000Z', true],
      ],
    );
    assert.match((await token(service)).error_description, /^AADSTS700082/, 'years later the refresh token ended');

    // One organization alone: asked for with --site, and said.
    const alone = await command('time', 'reset', '--site', 'service');
    assert.equal(alone.status.moved, false);
    const again = await signIn(started.sales.dataverseAuthority, sales);
    assert.equal(await whoAmI(sales, await again(sales)), 200);
    assert.equal(await whoAmI(service, await again(service)), 401);
    assert.deepEqual((await command('time')).differ, ['service']);
    // The organization compares its clock with the authority's one look after the last change of its clock, so the
    // finding shows a moment after the command answered. Read until it shows; the test's hang guard bounds the reads.
    let diagnostics = [];
    const differs = () => diagnostics.some(({ code }) => code === 'AUTHORITY_TIME_DIFFERS');
    while (!differs()) {
      ({ diagnostics } = await (await fetch(`${alone.origin}/_sim/api/diagnostics`)).json());
      if (!differs()) await delay(50);
    }
    assert.ok(differs(), diagnostics.map(({ code }) => code).join(' '));

    assert.deepEqual((await command('time', 'reset')).differ, []);
    const now = await signIn(started.sales.dataverseAuthority, sales);
    assert.equal(await whoAmI(service, await now(service)), 200);

    // An organization that does not run is named; the administration is on no other address than its own.
    await command('stop', '--site', 'service');
    assert.deepEqual((await command('time', 'freeze')).stopped, ['service']);
    const outside = await fetch(`${sales}/_sim/api/time`, { method: 'POST', body: '{"action":"resume"}' });
    assert.notEqual(outside.status, 200);
    assert.equal((await command('time')).sites[0].status.frozen, true);
    await command('stop');
  },
);

test(
  'a state starts with the situation of its startup profile, goes on with it, and starts again with another profile',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    const work = await workspace(t);
    const config = path.join(work.cwd, 'paqvilo.config.yml');
    const situations = {
      'quarter-end': { server: { at: '2026-12-31T16:00:00Z', frozen: true } },
      'year-start': { server: { at: '2027-01-01T08:00:00Z', frozen: true } },
    };
    const profiles = { closing: { timeSituation: 'quarter-end' }, opening: { timeSituation: 'year-start' } };
    await fs.writeFile(
      config,
      JSON.stringify({
        sourceRoot: work.defaults,
        sites: {
          sales: {
            source: 'portal',
            environments: { dev: 'https://invented.example.invalid' },
            mirage: { port: 0, solutionRoots: [], time: { situations }, profiles },
          },
        },
      }),
    );
    const command = async (...args) => {
      const result = await work.run(['mirage', ...args, '--site', 'sales', '--config', config, '--json']);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    };
    const time = async () => {
      const { status } = await command('time');
      return [status.situation, status.server];
    };
    await command('start', '--profile', 'closing');
    assert.deepEqual(await time(), ['quarter-end', '2026-12-31T16:00:00.000Z']);
    await command('stop');
    await command('start', '--profile', 'opening');
    assert.deepEqual(await time(), ['year-start', '2027-01-01T08:00:00.000Z']);
    await command('time', 'advance', '2h');
    await command('stop');
    await command('start', '--profile', 'opening');
    assert.deepEqual(await time(), [null, '2027-01-01T10:00:00.000Z'], 'the same profile goes on with the state');
    await command('stop');
  },
);

test(
  'the situation of the settings moves the dates of each organization of a tenant once, whatever the number of starts',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    inventedSecret(t, SECRET);
    const work = await workspace(t);
    const config = path.join(work.cwd, 'paqvilo.config.yml');
    await fs.writeFile(
      path.join(work.cwd, 'pack.mjs'),
      `const x_when = { dataverseType: 'datetime', dateBehavior: 'UserLocal' };
const account = { entitySet: 'accounts', idColumn: 'accountid', nameColumn: 'name', fields: { x_when } };
const row = (n, x_when) => ({ accountid: \`33333333-3333-4333-8333-00000000000\${n}\`, name: 'Contoso ' + n, x_when });
const rows = [row(1, '2026-11-28T08:00:00Z'), row(2, '2026-11-20T08:00:00Z')];
export default {
  id: 'contoso',
  name: 'Contoso',
  description: 'Invented pack',
  matches: () => true,
  presets: () => ({ base: { name: 'Base', description: 'Rows', mappings: { account }, tables: { account: rows } } }),
};
`,
    );
    const move = { tables: ['account'], columns: ['x_when'] };
    const situations = {
      fresh: { records: [{ ...move, newest: { column: 'x_when', ago: '10m' } }] },
      later: { records: [{ ...move, shift: '+20d' }] },
    };
    const run = async (...args) => {
      const result = await work.run(['mirage', ...args, '--config', config, '--json'], {
        [SECRET]: process.env[SECRET],
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    };
    const ports = await freePorts(2);
    /** Starts both organizations with the situation, and answers their dates and moves. */
    const started = async (situation) => {
      const settings = catalogue(ports);
      for (const { mirage } of Object.values(settings.sites))
        Object.assign(mirage, {
          dataPacks: ['pack.mjs'],
          preset: 'base',
          time: { situations, ...(situation && { situation }) },
        });
      await fs.writeFile(config, JSON.stringify(settings));
      await run('start');
      const { sites } = await run('time');
      const seen = [];
      for (const { site, status, origin } of sites) {
        const answer = await (await fetch(`${origin}/_sim/api/records/account?$select=x_when&$orderby=name`)).json();
        const dates = answer.value.map((row) => row.x_when);
        seen.push({ site, dates, moves: status.records.moves.map(({ label, rows }) => [label, rows]) });
      }
      await run('stop');
      return seen;
    };
    const first = await started('fresh');
    assert.deepEqual(
      first.map(({ site, moves }) => [site, moves]),
      [
        ['sales', [['fresh', 2]]],
        ['service', [['fresh', 2]]],
      ],
    );
    for (const { dates } of first) assert.equal(Date.parse(dates[0]) - Date.parse(dates[1]), 8 * DAY);
    assert.ok(Math.abs(Date.now() - 600_000 - Date.parse(first[0].dates[0])) < DAY / 24);
    for (const _ of [2, 3, 4]) assert.deepEqual(await started('fresh'), first);
    for (const { dates, moves } of await started('later'))
      assert.deepEqual([dates, moves], [['2026-12-18T08:00:00Z', '2026-12-10T08:00:00Z'], [['later', 2]]]);
    for (const { dates, moves } of await started())
      assert.deepEqual([dates, moves], [['2026-11-28T08:00:00Z', '2026-11-20T08:00:00Z'], []]);
  },
);
