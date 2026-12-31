// A loopback Dataverse API over an invented state, signed in as one application, and its JSON requests.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { ownedFixture } from '../../testing/owned-fixture.mjs';
import { DataStore } from '../../lib/data.mjs';
import { dataverseSettings } from '../../lib/dataverse-settings.mjs';
import { startDataverseApi } from '../../lib/dataverse-api.mjs';
import { hashSecret } from '../../lib/dataverse-auth.mjs';

let sharedSigningKey;
/**
 * One token signing pair for the listeners of this process, generated on its first use. A listener generates its own
 * otherwise (dataverse-auth.mjs), which costs a test file one RSA key generation per listener it starts.
 */
export const testSigningKey = () => (sharedSigningKey ??= generateKeyPairSync('rsa', { modulusLength: 2048 }));

const INVENTED_SECRET = 'invented-loopback-secret';
const storedSecrets = new Map();
/**
 * The stored record of an invented secret (its salt and slow hash), computed once for this process. A start checks the
 * configured secret against the records a state already holds before it stores a new one, and that check remembers a
 * record it accepted (verified-secrets.mjs): a state that carries this record costs no slow hash at its start.
 */
function storedSecretRecord(secret = INVENTED_SECRET) {
  if (!storedSecrets.has(secret)) storedSecrets.set(secret, hashSecret(secret));
  return storedSecrets.get(secret);
}

/**
 * The first state of a simulator whose one client `appId` is registered already, with the stored record of `secret` of
 * this process: what a state saved by an earlier run holds. The start adds the configured settings of the client to it
 * and stores no second secret. For a helper that starts many simulators with one invented secret; a test of the secret's
 * registration or its hash starts without it.
 */
export const stateWithClient = ({ appId, displayName, secret }) => ({
  dataverse: {
    applications: [
      {
        appId,
        displayName,
        createdOn: new Date().toISOString(),
        // The hint as the start stores it (dataverse-organization.mjs): none for a secret of three characters or fewer.
        secrets: [
          {
            id: randomUUID(),
            ...storedSecretRecord(secret),
            hint: secret.length > 3 ? secret.slice(0, 3) : null,
            expiresOn: null,
          },
        ],
        certificates: [],
      },
    ],
  },
});

/**
 * Registers the client in a state that has no applications, as the start of the organization does, except that its
 * secret is the stored record of this process: what a state saved by an earlier run holds.
 */
function registerClient(store, { appId, displayName }, clock) {
  const dataverse = (store.state.dataverse ??= {});
  if (dataverse.applications) return;
  const given = typeof clock === 'function' ? clock() : clock?.now();
  const secret = { id: randomUUID(), ...storedSecretRecord(), hint: INVENTED_SECRET.slice(0, 3), expiresOn: null };
  dataverse.applications = [
    {
      appId,
      displayName,
      createdOn: new Date(given ?? store.clock?.now() ?? Date.now()).toISOString(),
      secrets: [secret],
      certificates: [],
    },
  ];
}

/** Sets the invented client secret for one test; the variable gets its earlier value back. */
export function inventedSecret(t, name) {
  const previous = process.env[name];
  process.env[name] = INVENTED_SECRET;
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

/**
 * Starts the API for one test; `settings` extend the organization's, the other options go to startDataverseApi. The
 * listeners of a process sign with one pair (testSigningKey); `signingKey: null` gives a listener its own, as outside
 * tests. A state without applications gets the client with the stored secret record of this process (registerClient).
 */
export async function signedInDataverse(t, { app, secret, state, settings, ...options }) {
  inventedSecret(t, secret);
  const store = await new DataStore({ state }).init();
  const organization = oneClientSettings({ app, secret, ...settings });
  if (!options.store && !options.organization) registerClient(store, organization.applications[0], options.clock);
  const api = await startDataverseApi({
    store,
    change: (fn) => fn(),
    settings: organization,
    log: () => {},
    signingKey: testSigningKey(),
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
