// @test-kind compatibility: @azure/msal-node against https://login.microsoftonline.com/<tenant>, the authority it knows by itself (custom authority aliases and instance metadata, https://learn.microsoft.com/entra/msal/dotnet/advanced/custom-authority-aliases).
// SDK verification gate: MSAL Node signs one person in once and gets tokens for two organizations behind one authority,
// under their public names, through a gateway that ends TLS and forwards the bytes. MSAL has no known-authority setting here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfidentialClientApplication } from '@azure/msal-node';
import { DataStore, emptyState } from '../../lib/data.mjs';
import { startDataverseApi } from '../../lib/dataverse-api.mjs';
import { dataverseSettings } from '../../lib/dataverse-settings.mjs';
import { byteGateway } from '../../test/support/byte-gateway.mjs';
import { freePorts } from '../../test/support/free-ports.mjs';
import { inventedSecret } from '../../test/support/signed-in-dataverse.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';

const TENANT = '10000000-0000-4000-8000-0000000000a1';
const APP = '10000000-0000-4000-8000-0000000000a2';
const ADA = '10000000-0000-4000-8000-0000000000a3';
const SECRET = 'SIM_MSAL_TENANT_SECRET';
const LOGIN = 'https://login.microsoftonline.com';
const SALES = 'https://sales.crm.example.com';
const SERVICE = 'https://service.crm.example.com';
const redirectUri = 'http://localhost:1/callback';

test('MSAL Node signs in once at login.microsoftonline.com and calls two organizations', async (t) => {
  inventedSecret(t, SECRET);
  const [salesPort, servicePort] = await freePorts(2);
  const start = async (uniqueName, port, settings) => {
    const api = await startDataverseApi({
      store: await new DataStore({ state: emptyState() }).init(),
      settings: dataverseSettings({
        uniqueName,
        port,
        tenantId: TENANT,
        applications: [
          { appId: APP, displayName: 'MSAL', secretEnvironmentVariable: SECRET, redirectUris: [redirectUri] },
        ],
        users: [{ domainname: 'ada@contoso.example', fullname: 'Ada', objectId: ADA, roles: ['System Administrator'] }],
        ...settings,
      }),
      log: () => {},
    });
    ownedFixture(t).add(() => api.close());
  };
  await start('sales', salesPort, {
    publicOrigins: [SALES],
    publicAuthority: LOGIN,
    authorityFor: { organizations: [SERVICE] },
  });
  await start('service', servicePort, {
    publicOrigins: [SERVICE],
    trustedAuthority: { issuers: [LOGIN], keysUrl: `http://127.0.0.1:${salesPort}/${TENANT}/discovery/v2.0/keys` },
  });
  const { send } = await byteGateway(t, {
    'login.microsoftonline.com': salesPort,
    'sales.crm.example.com': salesPort,
    'service.crm.example.com': servicePort,
  });
  // What a hosts entry and a trusted certificate do for a real client: MSAL's own requests reach the gateway.
  const asked = [];
  const forward = (method) => async (url, options) => {
    asked.push(url);
    const { status, headers, json } = await send(method, url, { body: options?.body, headers: options?.headers });
    return { status, headers, body: json };
  };
  const msal = new ConfidentialClientApplication({
    auth: { clientId: APP, clientSecret: process.env[SECRET], authority: `${LOGIN}/${TENANT}` },
    system: { networkClient: { sendGetRequestAsync: forward('GET'), sendPostRequestAsync: forward('POST') } },
  });

  const scopes = [`${SALES}/user_impersonation`];
  const page = new URL(await msal.getAuthCodeUrl({ scopes, redirectUri }));
  assert.equal(page.origin, LOGIN);
  const form = new URLSearchParams([...page.searchParams, ['oid', ADA]]);
  const picked = await send('POST', page.origin + page.pathname, { body: form });
  const code = new URL(picked.headers.location).searchParams.get('code');
  const first = await msal.acquireTokenByCode({ scopes, redirectUri, code });
  assert.equal(first.account.localAccountId, ADA);
  // No second sign-in: MSAL uses the refresh token of the first one for the other organization.
  const second = await msal.acquireTokenSilent({ account: first.account, scopes: [`${SERVICE}/user_impersonation`] });
  const application = await msal.acquireTokenByClientCredential({ scopes: [`${SERVICE}/.default`] });
  const who = async (origin, { accessToken }) =>
    (await send('GET', `${origin}/api/data/v9.2/WhoAmI`, { token: accessToken })).status;
  assert.deepEqual(
    [
      await who(SALES, first),
      await who(SERVICE, second),
      await who(SERVICE, application),
      await who(SALES, second),
      await who(SERVICE, first),
    ],
    [200, 200, 200, 401, 401],
  );
  assert.ok(asked.length > 0 && asked.every((url) => url.startsWith(`${LOGIN}/`)), asked.join('\n'));
});
