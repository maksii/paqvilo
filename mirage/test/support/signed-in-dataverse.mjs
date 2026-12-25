// A loopback Dataverse API over an invented state, signed in as one application, and its JSON requests.
import assert from 'node:assert/strict';
import { ownedFixture } from '../../testing/owned-fixture.mjs';
import { DataStore } from '../../lib/data.mjs';
import { dataverseSettings } from '../../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../../lib/dataverse-api.mjs';

/** Sets the invented client secret for one test; the variable gets its earlier value back. */
export function inventedSecret(t, name) {
  const previous = process.env[name];
  process.env[name] = 'invented-loopback-secret';
  ownedFixture(t).add(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

/** The settings of an organization with one invented client. */
export const oneClientSettings = ({ app, secret, roles = ['System Administrator'], redirectUris, ...settings }) =>
  dataverseSettings({
    enabled: true,
    ...settings,
    applications: [
      { appId: app, displayName: 'Invented client', secretEnvironmentVariable: secret, roles, redirectUris },
    ],
  });

/** The access token an application gets with its secret. */
export async function accessToken(api, app, secret) {
  const answer = await fetch(`${api.authority}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: app,
      client_secret: process.env[secret],
      scope: `${api.origin}/.default`,
    }),
  });
  assert.equal(answer.status, 200);
  return (await answer.json()).access_token;
}

/** Starts the API for one test; `settings` extend the organization's, the other options go to startDataverseApi. */
export async function signedInDataverse(t, { app, secret, state, settings, ...options }) {
  inventedSecret(t, secret);
  const store = await new DataStore({ state }).init();
  const api = await startDataverseApi({
    store,
    change: (fn) => fn(),
    settings: oneClientSettings({ app, secret, ...settings }),
    log: () => {},
    ...options,
  });
  ownedFixture(t).add(() => api.close());
  return { api, store, token: await accessToken(api, app, secret) };
}

/** The JSON of a text that may start with a byte order mark; null for a stream, a plain text or an empty answer. */
export function jsonOf(text) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/** Requests of one signed-in client. A string body is sent as written, anything else as JSON. */
export const jsonRequests =
  ({ api, token }) =>
  async (method, path, body, extra = {}) => {
    const response = await fetch(`${api.origin}/api/data/v9.2/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: jsonOf(text) };
  };
