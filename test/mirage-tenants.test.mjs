// @test-kind contract: `tenants` of a catalogue: several organizations with rows of their own behind one authority, started, listed and stopped as one set
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadCatalogue } from '../lense/config.mjs';
import { freePorts } from '../mirage/test/support/free-ports.mjs';
import { inventedSecret } from '../mirage/test/support/signed-in-dataverse.mjs';
import { SCENARIO_HANG_GUARD_MS } from './helpers/bounded-command.mjs';
import { workspace } from './mirage-stop-workspace.mjs';

const APP = '10000000-0000-4000-8000-0000000000f1';
const ADA = '10000000-0000-4000-8000-0000000000f2';
const SECRET = 'SIM_TENANT_TEST_SECRET';
const LOGIN = 'https://login.microsoftonline.com';
const REDIRECT = 'http://localhost:1/callback';
const SERVICE = 'https://service.crm.example.com';

const user = { domainname: 'ada@contoso.example', fullname: 'Ada', objectId: ADA, roles: ['System Administrator'] };
const application = {
  appId: APP,
  displayName: 'Switcher',
  secretEnvironmentVariable: SECRET,
  redirectUris: [REDIRECT],
  roles: ['System Administrator'],
};
const site = (mirage) => ({ mirage: { runtime: { kind: 'dataverse-api' }, ...mirage } });

/** A catalogue with the organizations `sales` (the authority) and `service`. */
function catalogue([sales, service] = [9001, 9002], { sites = {}, tenant = {} } = {}) {
  return {
    portals: 'all',
    sites: {
      sales: site({ port: 0, dataverse: { port: sales } }),
      service: site({ dataverse: { port: service, publicOrigins: [SERVICE] } }),
      ...sites,
    },
    tenants: { contoso: { sites: ['sales', 'service'], users: [user], applications: [application], ...tenant } },
  };
}

async function written(work, value) {
  const config = path.join(work.cwd, 'paqvilo.config.yml');
  await fs.writeFile(config, JSON.stringify(value));
  return config;
}

test('a tenant gives its sites one directory, one authority and the addresses of each other', async (t) => {
  const work = await workspace(t);
  const load = async (value) => loadCatalogue({ config: await written(work, value) }).sites;
  const { sales, service } = await load(catalogue(undefined, { tenant: { publicAuthority: LOGIN } }));
  const [authority, member] = [sales.mirage.dataverse, service.mirage.dataverse];
  assert.match(authority.tenantId, /^[0-9a-f-]{36}$/);
  assert.equal(member.tenantId, authority.tenantId);
  assert.deepEqual([authority.uniqueName, member.uniqueName], ['sales', 'service']);
  assert.deepEqual(authority.users, member.users);
  assert.equal(member.users[0].objectId, ADA);
  assert.equal(authority.publicAuthority, LOGIN);
  assert.deepEqual(authority.authorityFor, {
    organizations: ['http://127.0.0.1:9002', 'http://localhost:9002', SERVICE],
  });
  assert.equal(authority.trustedAuthority, undefined);
  assert.deepEqual(member.trustedAuthority, {
    issuers: ['http://127.0.0.1:9001', 'http://localhost:9001', LOGIN],
    keysUrl: `http://127.0.0.1:9001/${authority.tenantId}/discovery/v2.0/keys`,
  });
  assert.deepEqual([member.authorityFor, member.publicAuthority], [undefined, undefined]);
  // A site may give a shared user other roles in its own organization; the person stays the same.
  const roles = await load(
    catalogue(undefined, {
      tenant: { authority: 'service' },
      sites: { sales: site({ dataverse: { port: 9001, users: [{ ...user, roles: ['Basic User'] }] } }) },
    }),
  );
  assert.deepEqual(roles.sales.mirage.dataverse.users[0].roles, ['Basic User']);
  assert.deepEqual(roles.service.mirage.dataverse.users[0].roles, ['System Administrator']);
  assert.ok(roles.sales.mirage.dataverse.trustedAuthority.issuers.some((issuer) => issuer === SERVICE));
  // Without the setting a site is as it was.
  const { tenants, ...plain } = catalogue();
  assert.ok(tenants);
  const alone = await load(plain);
  assert.deepEqual(alone.sales.mirage.dataverse, { port: 9001 });
  assert.equal(alone.sales.tenant, undefined);
});

test('only the authority of the first tenant keeps the default port, so two tenants start together', async (t) => {
  const work = await workspace(t);
  const value = catalogue(undefined, {
    sites: { sales: site({ dataverse: { port: 9001 } }), hr: site({ dataverse: { port: 9003 } }) },
  });
  value.tenants.other = { sites: ['hr'], users: [user], applications: [application] };
  const { sales, service, hr } = loadCatalogue({ config: await written(work, value) }).sites;
  assert.deepEqual([sales.mirage.port, service.mirage.port, hr.mirage.port], [undefined, 0, 0]);
});

test('a tenant that cannot work is refused with what to change', async (t) => {
  const work = await workspace(t);
  const service = (dataverse, mirage = {}) => ({ sites: { service: site({ ...mirage, dataverse }) } });
  const stranger = { ...user, domainname: 'eve@contoso.example' };
  const cases = [
    [{ tenant: { sites: [] } }, /tenants\.contoso\.sites requires at least one site/],
    [{ tenant: { sites: ['sales', 'servce'] } }, /names unknown site servce/],
    [{ tenant: { sites: ['sales', 'sales'] } }, /listed more than once/],
    [{ tenant: { authority: 'other' } }, /authority must be one of tenants\.contoso\.sites/],
    [{ tenant: { publicOrigins: [SERVICE] } }, /Unknown setting tenants\.contoso\.publicOrigins/],
    [{ tenant: { publicAuthority: 'http://login.example.com' } }, /must be an exact origin/],
    [
      { ...service({ port: 9002, publicOrigins: [LOGIN] }), tenant: { publicAuthority: LOGIN } },
      /sites\.service\.mirage\.dataverse\.publicOrigins lists the host of tenants\.contoso\.publicAuthority/,
    ],
    [{ tenant: { users: [user, user] } }, /lists the user ada@contoso\.example twice/],
    [service({}), /needs a fixed sites\.service\.mirage\.dataverse\.port/],
    [service({ port: 9002, tls: true }), /needs a fixed sites\.service\.mirage\.dataverse\.tlsPort/],
    [service({ port: 9001 }), /both have the address http:\/\/127\.0\.0\.1:9001/],
    [service({ port: 9002, uniqueName: 'sales' }), /both have the uniqueName sales/],
    [service({ port: 9002, enabled: false }), /remove enabled: false/],
    [service({ port: 9002, tenantId: APP }), /dataverse\.tenantId comes from tenants\.contoso/],
    [service({ port: 9002, publicAuthority: LOGIN }), /dataverse\.publicAuthority comes from tenants\.contoso/],
    [service({ port: 9002, users: [stranger] }), /names the user eve@contoso\.example, which the authority/],
    [service({ port: 9002, users: [{ ...user, objectId: APP }] }), /another objectId than tenants\.contoso\.users/],
    [service({ port: 9002 }, { profiles: { demo: { dataverse: { port: 9003 } } } }), /profiles\.demo\.dataverse/],
  ];
  for (const [change, pattern] of cases) {
    const config = await written(work, catalogue(undefined, change));
    assert.throws(() => loadCatalogue({ config }), pattern, JSON.stringify(change));
  }
});

/** Writes a data pack of one organization, `<name>.mjs`; its values are in a JSON file beside it. */
async function writePack(directory, name) {
  const id = `${createHash('sha256').update(name).digest('hex').slice(0, 8)}-0000-4000-8000-000000000001`;
  const preset = {
    name,
    description: 'Invented rows',
    mappings: {
      x_item: {
        entitySet: 'x_items',
        idColumn: 'x_itemid',
        nameColumn: 'x_name',
        fields: { x_name: { dataverseType: 'nvarchar' } },
      },
    },
    tables: { x_item: [{ x_itemid: id, x_name: name }] },
  };
  const pack = { id: name, name, description: 'Invented rows of one organization', personas: [], plugins: [] };
  await fs.writeFile(path.join(directory, `${name}.json`), JSON.stringify({ pack, presets: { [name]: preset } }));
  await fs.writeFile(
    path.join(directory, `${name}.mjs`),
    `import values from './${name}.json' with { type: 'json' };
export default { ...values.pack, matches: () => true, generators: {}, presets: () => values.presets };
`,
  );
}

/** Signs the person in once and answers token(origin), from the refresh token of that one sign-in. */
async function signIn(authority, first) {
  const post = async (endpoint, fields) => {
    const headers = { connection: 'close' };
    const body = new URLSearchParams({ client_id: APP, ...fields });
    return fetch(`${authority}/oauth2/v2.0/${endpoint}`, { method: 'POST', body, headers, redirect: 'manual' });
  };
  const scope = `${first}/user_impersonation openid offline_access`;
  const picked = await post('authorize', { response_type: 'code', redirect_uri: REDIRECT, scope, oid: ADA });
  const code = new URL(picked.headers.get('location')).searchParams.get('code');
  const redeem = async (fields) => {
    const answer = await (await post('token', { client_secret: process.env[SECRET], ...fields })).json();
    assert.ok(answer.access_token, answer.error_description);
    return answer;
  };
  let last = await redeem({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT });
  return async (origin) => {
    const next = { grant_type: 'refresh_token', refresh_token: last.refresh_token };
    last = await redeem({ ...next, scope: `${origin}/user_impersonation` });
    return last.access_token;
  };
}

test(
  'one command starts the set, each organization has its own data pack and state, and one command stops it',
  { timeout: SCENARIO_HANG_GUARD_MS },
  async (t) => {
    inventedSecret(t, SECRET);
    const work = await workspace(t);
    const value = catalogue(await freePorts(2));
    for (const name of ['sales', 'service']) {
      await writePack(work.cwd, name);
      Object.assign(value.sites[name].mirage, { dataPacks: [`./${name}.mjs`], preset: name, presetMode: 'bootstrap' });
    }
    const config = await written(work, value);
    const command = async (...args) => {
      const result = await work.run(['mirage', ...args, '--config', config, '--json'], {
        [SECRET]: process.env[SECRET],
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    };
    const start = async () => {
      const { portals } = await command('start');
      assert.deepEqual(portals.map((item) => item.site).sort(), ['sales', 'service']);
      return Object.fromEntries(portals.map((item) => [item.site, item]));
    };
    const call = (origin, route, token, options = {}) =>
      fetch(`${origin}/api/data/v9.2/${route}`, {
        ...options,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', connection: 'close' },
      });
    const names = async (origin, token) => {
      const answer = await (await call(origin, 'x_items?$select=x_name&$orderby=x_name', token)).json();
      assert.ok(answer.value, JSON.stringify(answer));
      return answer.value.map((row) => row.x_name);
    };

    const first = await start();
    const [sales, service] = [first.sales.dataverseApi, first.service.dataverseApi];
    assert.equal(first.service.dataverseAuthority, first.sales.dataverseAuthority);
    assert.ok(first.sales.dataverseAuthority.startsWith(`${sales}/`));
    assert.deepEqual(first.service.dataversePublicOrigins, [SERVICE]);
    assert.notEqual(first.sales.stateFile, first.service.stateFile);
    assert.notEqual(first.sales.pid, first.service.pid);

    const token = await signIn(first.sales.dataverseAuthority, sales);
    const [forSales, forService] = [await token(sales), await token(service)];
    assert.deepEqual([await names(sales, forSales), await names(service, forService)], [['sales'], ['service']]);
    assert.equal((await call(sales, 'x_items', forService)).status, 401);
    assert.equal((await call(service, 'x_items', forSales)).status, 401);
    const body = JSON.stringify({ x_name: 'kept' });
    assert.equal((await call(service, 'x_items', forService, { method: 'POST', body })).status, 204);

    // Status lists the set with the addresses, --site one of it, and a second start finds it running.
    const { sessions } = await command('status');
    assert.deepEqual(sessions.map((item) => item.site).sort(), ['sales', 'service']);
    const links = sessions.find((item) => item.site === 'service').runtime.links;
    assert.deepEqual(links.dataversePublicOrigins, [SERVICE]);
    assert.equal(links.dataverseAuthority, first.sales.dataverseAuthority);
    assert.deepEqual(
      (await command('status', '--site', 'service')).sessions.map((item) => item.site),
      ['service'],
    );
    const again = await start();
    assert.deepEqual([again.sales.pid, again.service.pid], [first.sales.pid, first.service.pid]);
    const preflight = await command('preflight', '--site', 'service');
    const codes = preflight.diagnostics.map(({ code }) => code);
    for (const code of ['DATAVERSE_PUBLIC_ORIGINS', 'DATAVERSE_TRUSTED_AUTHORITY'])
      assert.ok(codes.includes(code), codes.join(' '));

    assert.equal((await command('stop')).stopped.length, 2);
    assert.deepEqual((await command('status')).sessions, []);

    // The same addresses and rows after a restart; the authority has a new key, so people sign in again.
    const second = await start();
    assert.deepEqual([second.sales.dataverseApi, second.service.dataverseApi], [sales, service]);
    const renewed = await signIn(second.sales.dataverseAuthority, sales);
    assert.deepEqual(await names(service, await renewed(service)), ['kept', 'service']);
    assert.deepEqual(await names(sales, await renewed(sales)), ['sales']);
    assert.equal((await call(service, 'x_items', forService)).status, 401);
    assert.equal((await command('stop')).stopped.length, 2);
  },
);
