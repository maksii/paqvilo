// Shared invented-client helpers for tests that call a running local Dataverse Web API.
import { dataverseSettings } from '../../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../../lib/dataverse-api.mjs';
import { testSigningKey } from './signed-in-dataverse.mjs';
import { ownedFixture } from '../../testing/owned-fixture.mjs';

const ADMIN_APP = '55555555-5555-4555-8555-555555555555';

/** Metadata request bodies: a label in language 1033, a text column and an organization-owned table named fx_Name. */
export const label = (text) => ({ LocalizedLabels: [{ Label: text, LanguageCode: 1033 }] });
export const stringColumn = (schema, extra = {}) => ({
  '@odata.type': '#Microsoft.Dynamics.CRM.StringAttributeMetadata',
  SchemaName: schema,
  DisplayName: label(schema),
  FormatName: { Value: 'Text' },
  ...extra,
});
export const tableBody = (schema) => ({
  '@odata.type': '#Microsoft.Dynamics.CRM.EntityMetadata',
  SchemaName: schema,
  DisplayName: label(schema),
  DisplayCollectionName: label(schema + 's'),
  Description: label(''),
  OwnershipType: 'OrganizationOwned',
  IsActivity: false,
  HasActivities: false,
  HasNotes: false,
  Attributes: [stringColumn('fx_Name', { IsPrimaryName: true, MaxLength: 100 })],
});
let secrets = 0;

/**
 * Starts a local Dataverse Web API over `store` with one invented System Administrator application, released with the
 * test `owner`, and signs that application in. `extensions` replaces the API's extension list. Answers `{ api, request }`.
 */
export async function startAdminApi(owner, store, { extensions } = {}) {
  const variable = `PAQ_ADMIN_APP_SECRET_${process.pid}_${++secrets}`;
  process.env[variable] = 'invented-secret';
  const settings = dataverseSettings({
    enabled: true,
    tds: { enabled: false },
    applications: [
      {
        appId: ADMIN_APP,
        displayName: 'Invented',
        secretEnvironmentVariable: variable,
        roles: ['System Administrator'],
      },
    ],
  });
  const api = await startDataverseApi({ store, settings, extensions, log: () => {}, signingKey: testSigningKey() });
  ownedFixture(owner).add(async () => {
    delete process.env[variable];
    await api.close();
  });
  return { api, request: await signedInRequester(api, ADMIN_APP, 'invented-secret') };
}

/**
 * Serves the Web API of an organization runtime, releasing the API and then the runtime with the test `owner`, and signs
 * application `appId` in with `secret`. Answers `{ transport, token }`, the access token.
 */
export async function serveOrganization(owner, runtime, appId, secret) {
  const transport = await startDataverseApi({ organization: runtime, signingKey: testSigningKey() });
  ownedFixture(owner).add(async () => {
    await transport.close();
    await runtime.close();
  });
  const token = (
    await (
      await fetch(transport.authority + '/oauth2/v2.0/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: appId,
          client_secret: secret,
          scope: transport.origin + '/.default',
        }),
      })
    ).json()
  ).access_token;
  return { transport, token };
}

/** JSON request bound to a bearer header; answers `{ status, headers, json }`. */
export function jsonRequester(base, authorization) {
  return async (method, path, body, headers = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { authorization, 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, json: text ? JSON.parse(text) : null };
  };
}

/** Sign an invented application in with client credentials and return its JSON `request`. */
export async function signedInRequester(server, appId, secret) {
  const token = await fetch(`${server.origin}/${server.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: appId,
      client_secret: secret,
      scope: `${server.origin}/.default`,
    }),
  });
  return jsonRequester(`${server.origin}/api/data/v9.2`, `Bearer ${(await token.json()).access_token}`);
}

/** One fetch per call. A JSON body is serialised; `token()` supplies the default bearer token. */
export function bearerCall(origin, token) {
  return (path, { token: explicit = token(), method = 'GET', body } = {}) =>
    fetch(`${origin}${path}`, {
      method,
      headers: {
        ...(explicit ? { authorization: `Bearer ${explicit}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
}

/** Sign an invented application in with client credentials and return `call(method, suffix, body)`. */
export async function clientCredentialsCall(api, appId, secret) {
  const token = await clientCredentialsToken(api, appId, secret);
  return (method, suffix, body, headers = {}) =>
    fetch(`${api.origin}/api/data/v9.2/${suffix}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
}

/** `soap(action, envelope)`: an Organization service request of the same application; answers the response. */
export async function clientCredentialsSoap(api, appId, secret) {
  const token = await clientCredentialsToken(api, appId, secret);
  return (action, body) =>
    fetch(`${api.origin}/XRMServices/2011/Organization.svc/web`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'text/xml; charset=utf-8',
        soapaction: `"http://schemas.microsoft.com/xrm/2011/Contracts/Services/IOrganizationService/${action}"`,
      },
      body,
    });
}

export async function clientCredentialsToken(api, appId, secret) {
  const response = await fetch(`${api.origin}/${api.tenantId}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: appId,
      client_secret: secret,
      scope: `${api.origin}/.default`,
    }),
  });
  return (await response.json()).access_token;
}
