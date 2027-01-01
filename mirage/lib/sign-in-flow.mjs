import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from 'node:crypto';
import { startIdentityProvider } from './identity-provider.mjs';
import {
  admissionProviderDiagnostic,
  authenticationSettings,
  contactFieldsFromClaims,
  emailClaim,
  externalProviders,
  isMicrosoftAuthority,
  loginButtonProvider,
  presetSubject,
  PROMPT_VALUES,
  resolveProvider,
} from './external-login.mjs';
import { authRoute, parseCookies, returnUrlParameter, safeReturnUrl } from './auth-session.mjs';
import { loginPath } from './redirects.mjs';
import { storedInstant } from './liquid-dotnet.mjs';
import { localizedSnippet } from './portal-languages.mjs';
import { tracedFetch } from './trace-hosts.mjs';
import { registrationSnippetText } from './registration-snippet-text.mjs';
import { stripTrailingCharacter } from './text-scanning.mjs';
import { grantContactRoles } from './site-tables.mjs';
import { cutText } from './runtime-diagnostics.mjs';
import { createFederatedSignIn } from './sign-in-federation.mjs';
import { CLAIM_TYPES, FederationProblem } from './identity-federation.mjs';

import { PROVIDER_PREFIXES as SETTING_PREFIX } from './identity-provider-settings.mjs';
import { EXTERNAL_IDENTITY as IDENTITY_TABLE, INVITE_REDEMPTION as REDEMPTION_TABLE } from './platform-tables.mjs';
import { clockFunction, systemClock, tokenNow } from './runtime-clock.mjs';

/**
 * The portal side of external sign-in.
 *
 * The local adapter reproduces the portal's
 * provider form POSTs /Account/Login/ExternalLogin?returnUrl=... with
 * __RequestVerificationToken and provider = the provider's AuthenticationType (for
 * Microsoft Entra, its authority); the portal answers 302 to <authority>oauth2/authorize
 * with client_id, redirect_uri (the site root), response_type "code id_token", scope
 * "openid profile", state, response_mode form_post, nonce and ui_locales, and sets an
 * OpenIdConnect.nonce.<value> cookie. An anonymous GET /Account/Login/LogOff answers 302
 * to <LoginPath>?ReturnUrl=%2FAccount%2FLogin%2FLogOff.
 *
 * Locally the provider's authority is its local authority on the runtime's identity
 * provider (lib/identity-provider.mjs). Response handling follows the ASP.NET Identity/OWIN external
 * login pattern the platform is built on (Learn, "Local authentication, registration, and
 * other settings"): the provider's form post to the reply URL is validated (state, id_token
 * signature from the provider's keys, issuer, audience, lifetime, nonce and the nonce
 * cookie), kept in a short-lived external sign-in cookie and redirected to
 * /Account/Login/ExternalLoginCallback, which maps the identity to a contact through
 * adx_externalidentity (identity provider name + username = subject), applies contact
 * mapping with email and the registration and invitation settings, starts the session
 * and returns to the return URL.
 *
 * Flows (Learn, "Set up an OpenID Connect provider"): the hybrid flow (code id_token, the
 * default, used by the built-in Microsoft Entra provider) and the implicit flow sign in with the
 * front-channel id_token. The authorization code flow (ResponseType code, ResponseMode query)
 * redeems the code at the provider's token endpoint with client_secret_post (ClientSecret) or
 * private_key_jwt (TokenEndPointAuthenticatedMethod, PrivateKeyJwt/CertificateObject) and signs
 * in with the token response's id_token. It sends PKCE (S256), as the OWIN OpenID Connect
 * middleware the platform builds on does for the code flow (UsePkce, Katana 4.1); the platform's
 * own request is not known. With UseUserInfoEndpointforClaims the access token reads the
 * UserInfo endpoint for userinfo.<claim> mappings; every UserInfo problem is a warning and
 * sign-in continues (Learn). Prompt, AcrValues and the ExternalLogin request's prompt,
 * login_hint and AllowedDynamicAuthorizationParameters reach the authorize request. The token
 * and UserInfo requests go to the local identity provider only; a UserInfoEndpoint setting on
 * loopback is used as configured, an online one is answered by the local provider's endpoint.
 */

const NONCE_COOKIE = 'OpenIdConnect.nonce.';
const STATE_PREFIX = 'OpenIdConnect.AuthenticationProperties=';
const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
// Parameters of the authorize request that no ExternalLogin request parameter can set.
const RESERVED_PARAMETERS = new Set([
  'client_id',
  'redirect_uri',
  'response_type',
  'scope',
  'state',
  'response_mode',
  'nonce',
  'ui_locales',
  'code_challenge',
  'code_challenge_method',
  'acr_values',
  'prompt',
  'login_hint',
  'provider',
  'returnurl',
  'invitationcode',
  '__requestverificationtoken',
]);
/** Whether a provider uses the authorization code flow (ResponseType code): the code is redeemed. */
const codeFlow = (provider) =>
  String(provider.responseType ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ') === 'code';
/** Sign-in flows of the providers that are not OpenID Connect. */
const PROTOCOL_FLOWS = { oauth2: 'authorization-code', saml2: 'saml2-web-sso', wsfederation: 'ws-federation-passive' };
const flowOf = (provider) => {
  if (provider.protocol === 'oauth1') return 'oauth1-request-token';
  if (PROTOCOL_FLOWS[provider.type]) return PROTOCOL_FLOWS[provider.type];
  const parts = String(provider.responseType ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (codeFlow(provider)) return 'authorization-code';
  if (parts.includes('code')) return 'hybrid';
  return 'implicit';
};
const loopbackUrl = (value) => {
  try {
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(new URL(value).hostname);
  } catch {
    return false;
  }
};
/** Text and boolean claims a cookie can carry. */
const keptClaims = (claims, skip = [], limit = 30) =>
  Object.fromEntries(
    Object.entries(claims ?? {})
      .filter(
        ([name, value]) =>
          !skip.includes(name) && ['string', 'boolean'].includes(typeof value) && String(value).length <= 256,
      )
      .slice(0, limit),
  );
// ASP.NET Identity's external sign-in cookie lives five minutes.
const EXTERNAL_LIFETIME_MS = 5 * 60 * 1000;
const INVITATION_TABLE = 'adx_invitation';
// adx_invitation (Dataverse reference): adx_type Single 756150000 / Group 756150001;
// statuscode Redeemed 756150001.
const INVITATION_SINGLE = 756150000;
const INVITATION_GROUP = 756150001;
// statuscode New 1, Sent 756150000 (set by the Send Invitation workflow; still redeemable), Redeemed 756150001,
// Inactive 2 (hosted session F4 AUTH-05d).
const INVITATION_REDEEMED = 756150001;
// The one answer of every refused invitation code, re-rendered with 200 (hosted session F4 AUTH-05d).
const INVALID_INVITATION = 'Invalid invitation code.';
const LEDGER_LIMIT = 200;
const WEB_ROLE_TABLES = new Set(['adx_webrole', 'mspp_webrole', 'powerpagecomponent']);

const text = (value) => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || null;
};
const key = (value) =>
  String(value ?? '')
    .replace(/[{}]/g, '')
    .trim()
    .toLowerCase();
const same = (a, b) => key(a) !== '' && key(a) === key(b);
const sessionKeyOf = (contactId, context) => {
  if (contactId) return `contact:${contactId}`;
  if (context?.visitor) return `visitor:${context.visitor}`;
  return null;
};
const scalar = (value) =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value.value ?? value.id ?? null) : value;
const lookupId = (value) => key(value && typeof value === 'object' ? (value.id ?? value.value) : value);
// A lookup column as local rows hold it: { id, logical_name } under its name, or the Web API _<name>_value.
const lookupOf = (row, name) => lookupId(row?.[name] ?? row?.[`_${name}_value`]);
const active = (row) => row != null && Number(scalar(row.statecode) ?? 0) === 0;
const trimPath = (value) => stripTrailingCharacter(String(value ?? ''), '/').toLowerCase() || '/';
const escapeHtml = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

// What a request gives is quoted this far in a finding and on the sign-in page, and this many of its names.
const QUOTED_CHARS = 100;
const QUOTED_NAMES = 10;
const quotedNames = (names) => {
  const quoted = names.slice(0, QUOTED_NAMES).map((name) => cutText(name, QUOTED_CHARS));
  if (names.length > quoted.length) quoted.push(`and ${names.length - quoted.length} more`);
  return quoted;
};

class SignInProblem extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Runs `work`, reporting a federation problem as the sign-in problem it is. */
async function signInProblems(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FederationProblem) throw new SignInProblem(error.message, error.code, error.status);
    throw error;
  }
}

function validateAccessTokenHash(accessToken, claims) {
  if (
    accessToken &&
    claims.at_hash &&
    claims.at_hash !== createHash('sha256').update(accessToken).digest().subarray(0, 16).toString('base64url')
  )
    throw new SignInProblem("The access token does not match the id_token's at_hash.", 'EXTERNAL_LOGIN_TOKEN_INVALID');
}

function pendingExternalHtml(provider, external) {
  if (!provider) return '';
  const email = external.c?.email,
    suffix = email ? ' as ' + escapeHtml(email) : '';
  return `<p class="paqvilo-mirage-pending-external">Signed in with ${escapeHtml(provider.caption ?? provider.key)}${suffix}. Enter your invitation code to finish registering.</p>`;
}

/**
 * Create the external sign-in flow of one runtime.
 * - portal(), origin(): the current portal model and the site's origin for the request. publicOrigins: its other names,
 *   which are registered with the local identity provider as well.
 * - requestTokens: the token issuer and expected browser verification token; adminToken(): the admin console token or null, also
 *   accepted as a form's anti-forgery field.
 * - sessions: lib/auth-session.mjs createAuthSessions().
 * - store: the DataStore; personas(): active local personas; webRoles(): exported web roles.
 * - identity(): the request's effective identity; audit/trace: the runtime's audit log.
 * - diagnostic(d): records a runtime diagnostic.
 * - renderSignIn(req, res, url, { status, returnUrl, error, invitationCode }) and
 *   renderPage(req, res, url, { status, title, content, route }): pages in the site shell.
 * - readBody(req): the request body (Buffer).
 */
export function createExternalSignIn({
  portal,
  origin,
  publicOrigins = [],
  csrf,
  requestTokens = { expected: () => csrf, issue: () => csrf },
  adminToken = () => null,
  sessions,
  store,
  invitationTransaction = (work) => store.transact(work),
  // ({ workflowId, contactId }) after a redemption has committed: starts the invitation's redemption workflow, true when it
  // ran; a throw is reported and never undoes the redemption.
  redemptionWorkflow = async () => false,
  // The runtime's local accounts (lib/local-accounts.mjs) for invitation codes, or null: registration() is true when local
  // registration takes a code; signInPage(req, res, url, { returnUrl, invitationCode }) answers the local sign-in that
  // redeems a code ("I have an existing account").
  localAccounts = () => null,
  personas,
  personaCatalog = () => null,
  identityProvider = {},
  privateSiteSession = () => null,
  webRoles = () => [],
  identity,
  audit,
  trace,
  // (contactId, provider) once a sign-in issues its session cookie: the host names the contact on the request's trace.
  signedIn = () => {},
  diagnostic = () => {},
  renderSignIn,
  renderPage,
  readBody,
}) {
  // One clock for issuing (local identity provider) and validating (this consumer): the organization's time for tokens. What a
  // row holds and how long a session lasts goes by the organization's own time.
  const now = () => tokenNow(store?.clock ?? systemClock);
  const serverNow = clockFunction(store?.clock ?? systemClock);
  let idp = null;
  // The provider's metadata, keys, token and UserInfo requests are http-out spans of the sign-in's trace (D-R3-5); the
  // token exchange carries the client secret and answers tokens, so its bodies are never captured.
  const providerFetch = (operation, url, init = {}, capture = 'full') =>
    tracedFetch(store?.traces, { module: 'identity', operation, url, init, capture });
  // The provider is a loopback listener, usually in this process. This bounds a provider that never answers; it is
  // not a speed expectation: on a busy host the provider's own answer shares this event loop and takes seconds.
  const PROVIDER_READ_GUARD_MS = 60_000;
  // The sign-in's contact, external identity and invitation writes run through the organization's record pipeline
  // (dataverse-records.mjs store.recordPipeline) as portal writes the site has authorized, so each is a traced Dataverse
  // operation with its plug-in steps (D-R3-12); a store without an organization writes directly.
  const pipelineWrite = [
    { identity: { admin: true }, portal: true, caller: null, method: 'POST', headers: {} },
    { authorized: true, writeOptions: { coerce: false, dataverseWebApi: false } },
  ];
  const createRow = (logical, data) =>
    store.recordPipeline
      ? store.recordPipeline.createInternal(pipelineWrite[0], logical, data, pipelineWrite[1])
      : store.createRecordAsync(logical, data, { admin: true });
  const updateRow = (logical, id, data) =>
    store.recordPipeline
      ? store.recordPipeline.updateInternal(pipelineWrite[0], logical, id, data, pipelineWrite[1])
      : store.updateRecordAsync(logical, id, data, { admin: true });
  // Protected data (the state's authentication properties and the external sign-in cookie) is
  // encrypted and authenticated (AES-256-GCM), as the platform's data protection does: the PKCE
  // verifier in the state never shows in a URL. Keys are created for each process.
  const encryptionKey = randomBytes(32);
  const macKey = randomBytes(32);
  const mac = (value) => createHmac('sha256', macKey).update(value).digest('base64url');
  const protect = (data) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url');
  };
  const unprotect = (value) => {
    try {
      const raw = Buffer.from(String(value ?? ''), 'base64url');
      if (raw.length < 29) return null;
      const decipher = createDecipheriv('aes-256-gcm', encryptionKey, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(-16));
      const data = JSON.parse(
        Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString('utf8'),
      );
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  };
  // The local stand-in for the site's custom certificate (private_key_jwt): its public key is
  // registered with the local identity provider under the configured thumbprint (kid).
  let clientKeys = null;
  const clientKeyPair = () => (clientKeys ??= generateKeyPairSync('rsa', { modulusLength: 2048 }));
  const port = () => new URL(origin()).port;
  const externalCookieName = () => `paqvilo-mirage-external-${port()}`;
  const nonceCookieName = (nonce) => NONCE_COOKIE + mac(`nonce:${nonce}`);
  // Providers per portal model (a reload or override replaces the model).
  const providerCache = new WeakMap();
  const providerList = () => {
    const current = portal();
    if (!providerCache.has(current)) providerCache.set(current, externalProviders(current));
    return providerCache.get(current);
  };
  // The page's anti-forgery token, or the admin token when the host configured one (an empty or null admin token matches nothing).
  const antiForgeryAccepted = (req, token) =>
    Boolean(token && (token === requestTokens.expected(req, token) || token === adminToken()));
  const redirectUri = (provider) => new URL(provider.callbackPath, origin()).href;
  // Under a public https name the provider's form post comes from another site: a browser sends only SameSite=None cookies.
  const postedSameSite = () => (origin().startsWith('https:') ? 'None' : 'Lax');
  const settings = () => authenticationSettings(portal());
  // OAuth 2.0, SAML 2.0 and WS-Federation providers (lib/sign-in-federation.mjs).
  const federation = createFederatedSignIn({
    now,
    origin,
    identityProvider: () => idp,
    protect,
    unprotect,
    mac,
    redirectUri,
    postedSameSite,
    providers: () => providerList(),
    fetchProvider: (operation, url, init, capture) => providerFetch(operation, url, init, capture),
    logoutKey: () => clientKeyPair(),
    readGuardMs: PROVIDER_READ_GUARD_MS,
  });
  const claimOptions = (provider) => (provider.claimDefaults ? { defaultPairs: provider.claimDefaults } : {});

  // ---- data: contacts, external identities, invitations, ledger ----
  const contactMapping = () => {
    try {
      return store.resolveMapping('contact');
    } catch {
      return null;
    }
  };
  const tableRows = (logical) => store.state.tables?.[logical] ?? [];
  const contactRows = () => {
    const mapping = contactMapping();
    return mapping ? tableRows(mapping.logicalName).map((row) => ({ row, id: key(row[mapping.idColumn]) })) : [];
  };
  const contactById = (contactId) => contactRows().find((item) => item.id === key(contactId))?.row ?? null;
  const contactName = (row) =>
    row ? String(row.fullname ?? [row.firstname, row.lastname].filter(Boolean).join(' ')).trim() || null : null;
  const identityRows = () => tableRows(IDENTITY_TABLE);
  /**
   * Identity rows of a provider: its AuthenticationType. A built-in provider on the default
   * multi-tenant authority (the site's tenant is unknown locally) also matches rows that
   * name a tenant authority.
   */
  const providerMatches = (provider, name) =>
    same(name, provider.id) ||
    (provider.builtIn && provider.authoritySource === 'default' && isMicrosoftAuthority(name));
  const findIdentity = (provider, subject) =>
    identityRows().find(
      (row) =>
        active(row) && providerMatches(provider, row.adx_identityprovidername) && same(row.adx_username, subject),
    ) ?? null;
  const ledger = () =>
    Array.isArray(store.state.simulator?.signInRegistrations) ? store.state.simulator.signInRegistrations : [];
  /** An audit entry for a record the sign-in flow created (registration, identities). */
  const record = (kind, entity, query, contactId, { method, path } = {}) => {
    const context = trace.getStore();
    // The entry names the span the write ran in (the sign-in request's trace, D-M-4); none at trace level off.
    const span = (store?.traces?.enabled ? store.traces.current() : null) ?? context?.traceSpan ?? null;
    audit
      .begin({
        kind,
        method: method ?? context?.method ?? 'GET',
        path: path ?? context?.path ?? '/Account/Login/ExternalLoginCallback',
        entity,
        identity: { contactId },
        query,
        correlationId: context?.correlationId,
        parentId: context?.spanId,
        traceId: span?.traceId,
        spanId: span?.spanId,
        // The signed-in contact names the session (Who); the visitor cookie stays its own field.
        visitorId: context?.visitor,
        sessionKey: sessionKeyOf(contactId, context),
      })
      .finish({ status: 201, rowCount: 1 });
  };
  const addLedger = (entry) => {
    const simulator = (store.state.simulator ??= {});
    simulator.signInRegistrations = [...ledger(), { at: new Date(serverNow()).toISOString(), ...entry }].slice(
      -LEDGER_LIMIT,
    );
  };
  // The sign-in writes run on the asynchronous pipeline (store.*Async): a synchronous service endpoint step on these tables
  // posts in process, never on the synchronous I/O bridge.
  /** Inside a transaction: an adx_externalidentity row linking the subject to the contact. */
  const createIdentityRow = async (provider, subject, contactId, kind, extra = {}) => {
    const mapping = store.ensurePlatformTable(IDENTITY_TABLE);
    const contact = contactById(contactId);
    const row = await createRow(IDENTITY_TABLE, {
      [mapping.idColumn]: store.ids.uuid(),
      adx_username: subject,
      adx_identityprovidername: provider.id,
      adx_contactid: { id: key(contactId), logical_name: 'contact', name: contactName(contact) ?? '' },
      statecode: 0,
      statuscode: 1,
    });
    addLedger({
      kind,
      contactId: key(contactId),
      externalIdentityId: row[mapping.idColumn],
      provider: provider.id,
      username: subject,
      ...extra,
    });
    return row[mapping.idColumn];
  };
  /** Inside a transaction: a contact created from claims (registration). */
  const createContactRow = async (provider, claims, userinfo = null) => {
    const mapping = contactMapping();
    if (!mapping)
      throw new SignInProblem(
        'The local data has no contact table, so registration cannot create a contact.',
        'REGISTRATION_CONTACT_UNMAPPED',
        409,
      );
    const fields = contactFieldsFromClaims(claims, provider.registrationClaims, {
      userinfo,
      ...claimOptions(provider),
    });
    const email = fields.emailaddress1 ?? emailClaim(claims);
    if (!fields.lastname)
      fields.lastname = String(
        claims.family_name ??
          claims.name ??
          claims[CLAIM_TYPES.name] ??
          email ??
          claims.sub ??
          claims[CLAIM_TYPES.nameIdentifier],
      ).trim();
    const contactId = store.ids.uuid();
    await createRow(mapping.logicalName, {
      [mapping.idColumn]: contactId,
      ...fields,
      fullname: [fields.firstname, fields.lastname].filter(Boolean).join(' '),
    });
    return contactId;
  };

  // ---- the identity provider ----
  const presetUsers = (provider) => {
    const contacts = new Map(contactRows().map((item) => [item.id, item.row]));
    const identities = new Map();
    for (const row of identityRows())
      if (
        active(row) &&
        providerMatches(provider, row.adx_identityprovidername) &&
        !identities.has(lookupOf(row, 'adx_contactid'))
      )
        identities.set(lookupOf(row, 'adx_contactid'), row);
    return personas().map((persona) => {
      const contact = contacts.get(key(persona.contactId));
      const existing = identities.get(key(persona.contactId));
      const roles = (persona.roles ?? []).length ? persona.roles.join(', ') : 'no web roles';
      return {
        roles: persona.roles ?? [],
        contactId: persona.contactId,
        subject: existing?.adx_username ?? presetSubject(provider, persona.contactId),
        name: persona.name ?? contactName(contact) ?? persona.contactId,
        givenName: contact?.firstname ?? null,
        familyName: contact?.lastname ?? null,
        email: contact?.emailaddress1 ?? null,
        phone: contact?.telephone1 ?? contact?.mobilephone ?? null,
        description: `${roles}${existing ? '' : ' · identity recorded on first sign-in'}`,
      };
    });
  };
  /** A preset user's identity at the provider, recorded when the local data has none. */
  const provision = async (provider, user) => {
    if (!user.contactId || findIdentity(provider, user.subject)) return;
    const current = providerList().find((item) => item.slug === provider.slug);
    if (!current) return;
    await store.transact(async () => {
      if (findIdentity(current, user.subject)) return;
      const externalIdentityId = await createIdentityRow(current, user.subject, user.contactId, 'preset');
      // Recorded by the local identity provider's preset selection, outside a portal request.
      record(
        'external-identity',
        IDENTITY_TABLE,
        {
          provider: current.id,
          username: user.subject,
          contactId: key(user.contactId),
          externalIdentityId,
          origin: 'preset',
        },
        key(user.contactId),
        { method: 'POST', path: `/${current.slug}/oauth2/authorize` },
      );
    });
  };
  async function start({ host }) {
    idp = await startIdentityProvider({
      // The organization clock (runtime-clock.mjs via the store) dates tokens, codes and sessions.
      clock: now,
      host,
      traces: store?.traces ?? null,
      providers: () =>
        providerList().map((provider) => ({
          ...provider,
          redirectUri: redirectUri(provider),
          redirectUris: publicOrigins.map((name) => new URL(provider.callbackPath, name).href),
          clientKeys:
            provider.tokenAuthMethod === 'private_key_jwt' && provider.certificateKid
              ? [
                  {
                    ...clientKeyPair().publicKey.export({ format: 'jwk' }),
                    kid: provider.certificateKid,
                    alg: 'RS256',
                    use: 'sig',
                  },
                ]
              : [],
          // The local stand-in for the site's custom certificate signs SAML 2.0 logout requests.
          logoutKeys:
            provider.type === 'saml2' && provider.logoutCertificate
              ? [{ ...clientKeyPair().publicKey.export({ format: 'jwk' }), kid: provider.logoutCertificate }]
              : [],
        })),
      users: async (provider) => presetUsers(provider),
      personaCatalog,
      registration: settings,
      settings: identityProvider.settings,
      siteAdmission: ({ state }) =>
        state?.startsWith(STATE_PREFIX) && unprotect(state.slice(STATE_PREFIX.length))?.g === true,
      assets: identityProvider.assets,
      fullPicker: origin() + '/_sim/#identity',
      provision,
      allowRedirect: (target) => {
        try {
          return [origin(), ...publicOrigins].includes(new URL(target).origin);
        } catch {
          return false;
        }
      },
    });
    // Provider settings that cannot be used as written (lib/external-login.mjs oidcOptions, openAuthOptions).
    for (const provider of providerList())
      for (const message of provider.problems ?? [])
        diagnostic({
          code: 'EXTERNAL_LOGIN_SETTING_INVALID',
          severity: 'warning',
          provider: provider.key,
          message: `${SETTING_PREFIX[provider.type] ?? SETTING_PREFIX.openidconnect}${provider.key}: ${message}`,
        });
    return idp;
  }
  async function close() {
    const current = idp;
    idp = null;
    await current?.close();
  }

  // ---- provider metadata and token validation (as the platform reads its provider) ----
  const metadataCache = new Map();
  const getJson = async (target) => {
    let response;
    try {
      response = await providerFetch('metadata', target, { signal: AbortSignal.timeout(PROVIDER_READ_GUARD_MS) });
    } catch (error) {
      // As for the token request: the sign-in page names the provider, not a generic rendering failure.
      throw new SignInProblem(
        `The identity provider's metadata at ${target} is not reachable (${error.message}).`,
        'EXTERNAL_LOGIN_METADATA_UNAVAILABLE',
        502,
      );
    }
    if (!response.ok)
      throw new SignInProblem(
        `The identity provider answered ${response.status} for ${target}.`,
        'EXTERNAL_LOGIN_METADATA_UNAVAILABLE',
        502,
      );
    return response.json();
  };
  async function metadata(provider, { refresh = false } = {}) {
    if (!idp)
      throw new SignInProblem(
        'The local identity provider is not running.',
        'EXTERNAL_LOGIN_PROVIDER_UNAVAILABLE',
        503,
      );
    const authority = idp.authority(provider);
    const cached = metadataCache.get(provider.slug);
    if (!refresh && cached?.authority === authority) return cached;
    const config = await getJson(`${authority}.well-known/openid-configuration`);
    const jwks = await getJson(config.jwks_uri);
    const entry = { authority, config, keys: Array.isArray(jwks.keys) ? jwks.keys : [] };
    metadataCache.set(provider.slug, entry);
    return entry;
  }
  async function validateToken(provider, token) {
    const parts = String(token ?? '').split('.');
    if (parts.length !== 3)
      throw new SignInProblem('The id_token is not a JSON Web Token.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
    let header, claims;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      throw new SignInProblem('The id_token is malformed.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
    }
    let meta = await metadata(provider);
    let jwk = meta.keys.find((item) => item.kid === header.kid);
    if (!jwk) {
      meta = await metadata(provider, { refresh: true });
      jwk = meta.keys.find((item) => item.kid === header.kid);
    }
    if (header.alg !== 'RS256' || !jwk)
      throw new SignInProblem('The id_token is not signed with a key of the provider.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
    const signed = verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      createPublicKey({ key: jwk, format: 'jwk' }),
      Buffer.from(parts[2], 'base64url'),
    );
    if (!signed) throw new SignInProblem('The id_token signature is invalid.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
    if (claims.iss !== meta.config.issuer)
      throw new SignInProblem('The id_token issuer is not the provider.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(provider.clientId))
      throw new SignInProblem("The id_token audience is not the portal's client ID.", 'EXTERNAL_LOGIN_TOKEN_INVALID');
    const nowSeconds = now() / 1000;
    /* NOSONAR */ if (!(Number(claims.exp) > nowSeconds - 300) || (claims.nbf && Number(claims.nbf) > nowSeconds + 300))
      throw new SignInProblem('The id_token is expired or not yet valid.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
    if (typeof claims.sub !== 'string' || !claims.sub)
      throw new SignInProblem('The id_token has no subject.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
    if (typeof claims.nonce !== 'string' || !claims.nonce)
      throw new SignInProblem('The id_token has no nonce.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
    return claims;
  }

  // ---- request helpers ----
  const formOf = (bytes) => Object.fromEntries(new URLSearchParams(bytes.toString('utf8')));
  const isForm = (req) =>
    String(req.headers['content-type'] ?? '')
      .toLowerCase()
      .startsWith('application/x-www-form-urlencoded');
  /** Hands an already read body to the next reader (all body readers iterate the request). */
  const replay = (req, bytes) => {
    req[Symbol.asyncIterator] = async function* () {
      if (bytes.length) yield bytes;
    };
  };
  const providerMessage = (fields) =>
    typeof fields.state === 'string' && fields.state && (fields.id_token || fields.code || fields.error)
      ? {
          state: fields.state,
          id_token: fields.id_token ?? null,
          code: fields.code ?? null,
          access_token: fields.access_token ?? null,
          error: fields.error ?? null,
          error_description: fields.error_description ?? null,
        }
      : null;
  const callbackPaths = () => new Set(providerList().map((provider) => trimPath(provider.callbackPath)));
  const noStore = { 'cache-control': 'no-cache, no-store' };
  const redirect = (res, location, route, cookies = [], headers = noStore) => {
    // Only these responses clear an active session. Anonymous redirects and IdP callbacks are not new sign-outs.
    if (route === 'sign-out' || route === 'sign-out-external') {
      const context = trace?.getStore();
      context?.traceSpan?.event('signOut', {
        attributes: { provider: context.auth?.session?.provider ?? (route === 'sign-out' ? 'local' : null) },
      });
    }
    res.writeHead(302, {
      location,
      ...headers,
      ...(cookies.length ? { 'set-cookie': cookies.flat() } : {}),
      'x-sim-route': route,
    });
    return res.end();
  };
  const clearExternal = () => `${externalCookieName()}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  const readExternal = (req) => {
    const data = unprotect(parseCookies(req.headers.cookie)[externalCookieName()]);
    const time = now();
    return data && time - Number(data.t) < EXTERNAL_LIFETIME_MS && (data.e === undefined || data.e > serverNow())
      ? data
      : null;
  };
  const fail = (req, res, url, problem, { returnUrl = '/', invitationCode = null, cookies = [] } = {}) => {
    diagnostic({ code: problem.code, severity: 'warning', message: problem.message, path: url.pathname });
    if (cookies.length) res.setHeader('set-cookie', cookies);
    return renderSignIn(req, res, url, {
      status: problem.status ?? 400,
      returnUrl,
      error: problem.message,
      code: problem.code,
      invitationCode,
    });
  };
  const ACCOUNT_PATH = /^\/account\/login\/(externallogin|externallogincallback|redeeminvitation|logoff)$/;
  const languageCode = (code) =>
    code ?? (portal().websiteLanguages ?? []).find((language) => language.isDefault && language.code)?.code ?? null;

  // ---- ExternalLogin: the challenge ----
  async function challenge(
    res,
    provider,
    {
      returnUrl,
      invitationCode = null,
      loginHint = null,
      language = null,
      prompt = null,
      parameters = {},
      cookies = [],
      siteAdmission = false,
      headers,
    },
  ) {
    if (provider.type !== 'openidconnect')
      return signInProblems(() =>
        federation.challenge(res, provider, { returnUrl, invitationCode, cookies }, redirect),
      );
    const meta = await metadata(provider);
    const nonce = `${now()}.${randomBytes(32).toString('base64url')}`;
    // PKCE for the code flow: the verifier travels in the protected state, as the OWIN
    // middleware keeps it in the authentication properties.
    const verifier = codeFlow(provider) ? randomBytes(32).toString('base64url') : null;
    const state =
      STATE_PREFIX +
      protect({
        p: provider.slug,
        r: returnUrl,
        ...(invitationCode ? { i: invitationCode } : {}),
        ...(verifier ? { v: verifier } : {}),
        ...(siteAdmission ? { g: true } : {}),
        t: now(),
      });
    const params = new URLSearchParams({
      client_id: provider.clientId,
      redirect_uri: redirectUri(provider),
      response_type: provider.responseType,
      scope: provider.scope,
      state,
      response_mode: provider.responseMode,
      nonce,
    });
    if (language) params.set('ui_locales', language);
    // login_hint: an ExternalLogin request parameter (Learn); the toolkit panel posts it to
    // pick a preset user without a click.
    if (loginHint) params.set('login_hint', loginHint);
    // The portal's silent prompt cannot start a separate site-admission session in a fresh browser.
    // For portal sign-in the Prompt site setting takes priority over the request parameter (Learn).
    const configuredPrompt = provider.prompt ?? prompt;
    const effectivePrompt = siteAdmission && configuredPrompt === 'none' ? null : configuredPrompt;
    if (effectivePrompt) params.set('prompt', effectivePrompt);
    if (provider.acrValues) params.set('acr_values', provider.acrValues);
    if (verifier) {
      params.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
      params.set('code_challenge_method', 'S256');
    }
    for (const [name, value] of Object.entries(parameters)) params.set(name, value);
    const maxAge = Math.max(60, Math.round(provider.nonceLifetimeMs / 1000));
    const nonceCookie = `${nonceCookieName(nonce)}=N; Path=/; HttpOnly; SameSite=${postedSameSite()}; Max-Age=${maxAge}`;
    const location = `${meta.config.authorization_endpoint}?${params}`;
    return redirect(res, location, 'external-login', [nonceCookie, ...cookies], headers);
  }
  // The challenge of a provider the administration console names with a sign-in ticket: ExternalLogin's redirect, with the
  // caller's cookies (the session sign-out and the ticket's binding clear) on the same answer.
  async function begin(res, { provider, loginHint, returnUrl, cookies = [] }) {
    const resolved = resolveProvider(providerList(), provider);
    if (!resolved)
      throw new SignInProblem(
        `The provider "${cutText(String(provider), QUOTED_CHARS)}" is not an identity provider of this site.`,
        'EXTERNAL_LOGIN_PROVIDER_UNKNOWN',
      );
    return challenge(res, resolved, { returnUrl, loginHint, language: languageCode(null), cookies });
  }
  // Admission needs the built-in Microsoft Entra provider.
  const admissionProvider = () => idp && providerList().find((candidate) => candidate.builtIn);
  async function beginSiteAdmission(res, returnUrl, { cookies = [], headers } = {}) {
    const provider = admissionProvider();
    if (!provider) return false;
    const language = languageCode(null);
    await challenge(res, provider, { returnUrl, language, siteAdmission: true, cookies, headers });
    return true;
  }
  async function externalLogin(req, res, url, { language }) {
    const bytes = await readBody(req);
    const form = isForm(req) || !req.headers['content-type'] ? formOf(bytes) : {};
    const returnUrl = safeReturnUrl(returnUrlParameter(url.searchParams) ?? form.ReturnUrl ?? form.returnUrl);
    const invitationCode = text(
      form.InvitationCode ??
        form.invitationCode ??
        url.searchParams.get('InvitationCode') ??
        url.searchParams.get('invitationCode'),
    );
    if (!antiForgeryAccepted(req, form.__RequestVerificationToken))
      return fail(
        req,
        res,
        url,
        new SignInProblem(
          'The anti-forgery token is missing or invalid: reload the page and sign in again.',
          'EXTERNAL_LOGIN_ANTIFORGERY_INVALID',
        ),
        { returnUrl, invitationCode },
      );
    if (!settings().externalLogin)
      return fail(
        req,
        res,
        url,
        new SignInProblem(
          'External sign-in is turned off (Authentication/Registration/ExternalLoginEnabled is false).',
          'EXTERNAL_LOGIN_DISABLED',
        ),
        { returnUrl },
      );
    const providerName = form.provider ?? url.searchParams.get('provider');
    const provider = resolveProvider(providerList(), providerName);
    if (!provider)
      return fail(
        req,
        res,
        url,
        new SignInProblem(
          `The provider "${cutText(String(providerName ?? ''), QUOTED_CHARS)}" is not an identity provider of this site.`,
          'EXTERNAL_LOGIN_PROVIDER_UNKNOWN',
        ),
        { returnUrl, invitationCode },
      );
    return challenge(res, provider, {
      returnUrl,
      invitationCode,
      language: languageCode(language),
      ...dynamicParameters(provider, url, form),
    });
  }
  /**
   * The ExternalLogin request's authorization parameters (Learn, "Other authorization
   * parameters"): prompt and login_hint are always allowed (query string, or the form for the
   * toolkit panel); other query parameters only when AllowedDynamicAuthorizationParameters
   * lists them, never a protocol parameter. An unsupported prompt and unlisted parameters are
   * ignored, with an info diagnostic.
   */
  function dynamicParameters(provider, url, form) {
    const query = Object.fromEntries(url.searchParams);
    const prompt = text(query.prompt ?? form.prompt);
    const ignored = [];
    const allowed = new Map(provider.dynamicParameters.map((name) => [name.toLowerCase(), name]));
    const parameters = {};
    for (const [name, value] of Object.entries(query)) {
      const lowered = name.toLowerCase();
      if (RESERVED_PARAMETERS.has(lowered)) continue;
      if (allowed.has(lowered) && value.length <= 1000) parameters[allowed.get(lowered)] = value;
      else ignored.push(name);
    }
    const quoted = quotedNames(ignored);
    if (prompt && !PROMPT_VALUES.includes(prompt.toLowerCase()))
      quoted.unshift(`prompt=${cutText(prompt, QUOTED_CHARS)}`);
    if (quoted.length)
      diagnostic({
        code: 'EXTERNAL_LOGIN_PARAMETER_IGNORED',
        severity: 'info',
        message: `ExternalLogin ignored ${quoted.join(', ')}: prompt must be one of ${PROMPT_VALUES.join(', ')}, and other parameters need AllowedDynamicAuthorizationParameters.`,
        path: url.pathname,
      });
    return {
      prompt: prompt && PROMPT_VALUES.includes(prompt.toLowerCase()) ? prompt.toLowerCase() : null,
      loginHint: text(query.login_hint ?? form.login_hint),
      parameters,
    };
  }

  // ---- the code flow: redeeming the code, and UserInfo ----
  /** A private_key_jwt client assertion (RFC 7523) signed with the local stand-in for the site's certificate. */
  function clientAssertion(provider, audience) {
    const nowSeconds = Math.floor(now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: provider.certificateKid })).toString(
      'base64url',
    );
    const body = Buffer.from(
      JSON.stringify({
        iss: provider.clientId,
        sub: provider.clientId,
        aud: audience,
        jti: randomUUID(),
        iat: nowSeconds,
        nbf: nowSeconds,
        exp: nowSeconds + 300,
      }),
    ).toString('base64url');
    return `${header}.${body}.${sign('sha256', Buffer.from(header + '.' + body), clientKeyPair().privateKey).toString('base64url')}`;
  }
  /** The token response for an authorization code (client_secret_post or private_key_jwt, PKCE). */
  async function redeemCode(provider, code, verifier) {
    const meta = await metadata(provider);
    const endpoint = meta.config.token_endpoint;
    if (!endpoint)
      throw new SignInProblem(
        "The identity provider's metadata has no token_endpoint, so the authorization code cannot be redeemed.",
        'EXTERNAL_LOGIN_TOKEN_REQUEST_FAILED',
        502,
      );
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri(provider),
      client_id: provider.clientId,
    });
    if (verifier) body.set('code_verifier', verifier);
    if (provider.tokenAuthMethod === 'private_key_jwt') {
      if (!provider.certificateKid)
        throw new SignInProblem(
          'TokenEndPointAuthenticatedMethod is private_key_jwt, but PrivateKeyJwt/CertificateObject names no certificate: set it to {"kid":"<thumbprint of the site\'s custom certificate>"}.',
          'EXTERNAL_LOGIN_CERTIFICATE_MISSING',
          500,
        );
      if (!(meta.config.token_endpoint_auth_methods_supported ?? []).includes('private_key_jwt'))
        throw new SignInProblem(
          "The identity provider's metadata does not list private_key_jwt in token_endpoint_auth_methods_supported.",
          'EXTERNAL_LOGIN_AUTH_METHOD_UNSUPPORTED',
          502,
        );
      body.set('client_assertion_type', CLIENT_ASSERTION_TYPE);
      body.set('client_assertion', clientAssertion(provider, endpoint));
    } else body.set('client_secret', provider.clientSecret ?? '');
    let response;
    try {
      response = await providerFetch(
        'token',
        endpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body,
          signal: AbortSignal.timeout(PROVIDER_READ_GUARD_MS),
        },
        'none',
      );
    } catch (error) {
      throw new SignInProblem(
        `The identity provider's token endpoint is not reachable (${error.message}).`,
        'EXTERNAL_LOGIN_TOKEN_REQUEST_FAILED',
        502,
      );
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new SignInProblem(
        `The identity provider refused the authorization code (${result.error ?? response.status}${result.error_description ? ': ' + result.error_description : ''}).`,
        'EXTERNAL_LOGIN_TOKEN_REQUEST_FAILED',
        502,
      );
    return result;
  }
  /** UserInfo claims (UseUserInfoEndpointforClaims), or null with a warning: sign-in continues (Learn). */
  async function userInfo(provider, accessToken, subject, url) {
    const warn = (code, message) => {
      diagnostic({
        code,
        severity: 'warning',
        message: `${message} Sign-in continues without UserInfo claims.`,
        path: url.pathname,
        provider: provider.key,
      });
      return null;
    };
    const meta = await metadata(provider);
    const configured = provider.userInfoEndpoint;
    const endpoint = configured && loopbackUrl(configured) ? configured : (meta.config.userinfo_endpoint ?? null);
    if (!endpoint)
      return warn(
        'USERINFO_ENDPOINT_MISSING',
        'UseUserInfoEndpointforClaims is on, but no UserInfoEndpoint is set and the provider metadata has none.',
      );
    if (!accessToken)
      return warn(
        'USERINFO_ACCESS_TOKEN_MISSING',
        `The ${flowOf(provider)} response (response type ${provider.responseType}) carries no access token for the UserInfo request.`,
      );
    let response;
    try {
      response = await providerFetch('userinfo', endpoint, {
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        signal: AbortSignal.timeout(PROVIDER_READ_GUARD_MS),
      });
    } catch (error) {
      return warn('USERINFO_UNAVAILABLE', `The UserInfo endpoint ${endpoint} is not reachable (${error.message}).`);
    }
    if (response.status === 401 || response.status === 403) {
      const body = await response.json().catch(() => ({}));
      return warn(
        'USERINFO_UNAUTHORIZED',
        `The UserInfo endpoint answered ${response.status}${body.error ? ' ' + body.error : ''}${body.error_description ? ': ' + body.error_description : ''}.`,
      );
    }
    if (!response.ok) return warn('USERINFO_UNAVAILABLE', `The UserInfo endpoint answered ${response.status}.`);
    const claims = await response.json().catch(() => null);
    if (!claims || typeof claims !== 'object')
      return warn('USERINFO_UNAVAILABLE', 'The UserInfo response is not a JSON object.');
    // OpenID Connect Core 5.3.2: the UserInfo sub must be the id_token's.
    if (claims.sub !== subject)
      return warn('USERINFO_SUBJECT_MISMATCH', 'The UserInfo response is for another subject than the id_token.');
    return keptClaims(claims, [], 20);
  }

  // ---- the provider's response at the reply URL ----
  function initialProviderResponse(req, res, url, message, props, returnUrl) {
    if (!props)
      return {
        handled: true,
        response: fail(
          req,
          res,
          url,
          new SignInProblem(
            'The sign-in response does not carry a state this portal issued.',
            'EXTERNAL_LOGIN_STATE_INVALID',
          ),
        ),
      };
    const provider = providerList().find((item) => item.slug === props.p);
    if (!provider)
      return {
        handled: true,
        response: fail(
          req,
          res,
          url,
          new SignInProblem(
            'The sign-in response is for a provider this site no longer configures.',
            'EXTERNAL_LOGIN_PROVIDER_UNKNOWN',
          ),
          { returnUrl },
        ),
      };
    if (trimPath(url.pathname) !== trimPath(provider.callbackPath))
      return {
        handled: true,
        response: fail(
          req,
          res,
          url,
          new SignInProblem(
            "The sign-in response arrived at a path that is not the provider's reply URL.",
            'EXTERNAL_LOGIN_REPLY_PATH',
          ),
          { returnUrl },
        ),
      };
    if (message.error)
      return {
        handled: true,
        response: fail(
          req,
          res,
          url,
          new SignInProblem(
            `The identity provider returned ${cutText(String(message.error), QUOTED_CHARS)}${message.error_description ? ': ' + cutText(String(message.error_description), 5 * QUOTED_CHARS) : ''}.`,
            'EXTERNAL_LOGIN_PROVIDER_ERROR',
          ),
          { returnUrl },
        ),
      };
    return { handled: false, provider };
  }

  function validateProviderNonce(req, res, url, message, claims, provider, returnUrl) {
    const nonceCookie = nonceCookieName(claims.nonce);
    if (parseCookies(req.headers.cookie)[nonceCookie] !== 'N')
      return {
        failed: true,
        response: fail(
          req,
          res,
          url,
          new SignInProblem(
            'The sign-in response does not belong to a sign-in started in this browser (no matching OpenIdConnect.nonce cookie).',
            'EXTERNAL_LOGIN_NONCE_MISSING',
          ),
          { returnUrl },
        ),
      };
    const cleared = `${nonceCookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
    const issued = Number(claims.nonce.split('.')[0]);
    /* NOSONAR */ if (!(issued > 0) || now() - issued > provider.nonceLifetimeMs)
      return {
        failed: true,
        response: fail(
          req,
          res,
          url,
          new SignInProblem('The sign-in nonce has expired: sign in again.', 'EXTERNAL_LOGIN_NONCE_EXPIRED'),
          { returnUrl, cookies: [cleared] },
        ),
      };
    if (
      message.code &&
      claims.c_hash &&
      claims.c_hash !== createHash('sha256').update(message.code).digest().subarray(0, 16).toString('base64url')
    )
      return {
        failed: true,
        response: fail(
          req,
          res,
          url,
          new SignInProblem(
            "The authorization code does not match the id_token's c_hash.",
            'EXTERNAL_LOGIN_TOKEN_INVALID',
          ),
          { returnUrl, cookies: [cleared] },
        ),
      };
    return { failed: false, cleared };
  }

  async function providerClaims(provider, message, verifier) {
    // The code flow signs in with the token response's id_token; the hybrid and implicit flows
    // with the front-channel id_token (Learn: hybrid follows the implicit grant).
    let idToken = message.id_token;
    let accessToken = message.access_token;
    if (codeFlow(provider)) {
      if (!message.code)
        throw new SignInProblem('The sign-in response has no authorization code.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
      const tokens = await redeemCode(provider, message.code, verifier);
      idToken = tokens.id_token;
      accessToken = tokens.access_token ?? null;
      if (!idToken) throw new SignInProblem('The token response has no id_token.', 'EXTERNAL_LOGIN_TOKEN_INVALID', 502);
    } else if (!idToken)
      throw new SignInProblem('The sign-in response has no id_token.', 'EXTERNAL_LOGIN_TOKEN_INVALID');
    const claims = await validateToken(provider, idToken);
    // OpenID Connect Core 3.2.2.9 and 3.3.2.11: an at_hash binds the access token to the id_token.
    validateAccessTokenHash(accessToken, claims);
    return { claims, accessToken };
  }

  function finishSiteAdmission(req, res, url, { provider, subject, returnUrl, cleared }) {
    const user = provider.builtIn && presetUsers(provider).find((item) => item.subject === subject);
    const cookie = user && privateSiteSession(user.contactId);
    if (!cookie)
      return fail(
        req,
        res,
        url,
        new SignInProblem(
          'This local identity does not have access to the private site.',
          'PRIVATE_SITE_ACCESS_DENIED',
          403,
        ),
        { returnUrl, cookies: [cleared] },
      );
    return redirect(res, returnUrl, 'private-site-admission', [cleared, cookie]);
  }

  function applicationTokenDeadline(provider, claims) {
    if (!provider.useTokenLifetime) return null;
    const deadline = Math.round(claims.exp * 1000 - now() + serverNow());
    return Number.isFinite(claims.exp) && Number.isSafeInteger(deadline) && deadline > serverNow()
      ? deadline
      : Number.NaN;
  }

  async function providerResponse(req, res, url, message, privateSiteOnly) {
    const raw = message.state.startsWith(STATE_PREFIX) ? message.state.slice(STATE_PREFIX.length) : null;
    const props = unprotect(raw);
    if (privateSiteOnly && props?.g !== true)
      return fail(
        req,
        res,
        url,
        new SignInProblem('Private site admission is required.', 'PRIVATE_SITE_ACCESS_REQUIRED', 401),
      );
    const returnUrl = safeReturnUrl(props?.r);
    const initial = initialProviderResponse(req, res, url, message, props, returnUrl);
    if (initial.handled) return initial.response;
    const { provider } = initial;
    let validated;
    try {
      validated = await providerClaims(provider, message, props.v ?? null);
    } catch (error) {
      if (!(error instanceof SignInProblem)) throw error;
      return fail(req, res, url, error, { returnUrl });
    }
    const { claims, accessToken } = validated;
    const nonce = validateProviderNonce(req, res, url, message, claims, provider, returnUrl);
    if (nonce.failed) return nonce.response;
    const { cleared } = nonce;
    if (props.g === true)
      return finishSiteAdmission(req, res, url, { provider, subject: claims.sub, returnUrl, cleared });
    const expiresAt = applicationTokenDeadline(provider, claims);
    if (Number.isNaN(expiresAt))
      return fail(
        req,
        res,
        url,
        new SignInProblem('The identity provider session has expired. Sign in again.', 'EXTERNAL_LOGIN_TOKEN_INVALID'),
        { returnUrl, cookies: [cleared] },
      );
    const kept = keptClaims(claims, ['nonce', 'c_hash', 'at_hash', 'iat', 'nbf', 'exp', 'aud', 'iss']);
    const userinfoClaims = provider.useUserInfo ? await userInfo(provider, accessToken, claims.sub, url) : null;
    return issueExternal(res, provider, {
      subject: claims.sub,
      claims: kept,
      expiresAt,
      userinfo: userinfoClaims,
      returnUrl,
      invitationCode: props.i ?? null,
      cookies: [cleared],
    });
  }

  /** The short-lived external sign-in cookie of a validated provider answer, and the redirect to ExternalLoginCallback. */
  function issueExternal(
    res,
    provider,
    { subject, claims, expiresAt = null, userinfo = null, returnUrl, invitationCode, cookies },
  ) {
    const external = protect({
      p: provider.slug,
      s: subject,
      c: claims,
      ...(expiresAt !== null ? { e: expiresAt } : {}),
      ...(userinfo ? { u: userinfo } : {}),
      t: now(),
    });
    const target =
      `/Account/Login/ExternalLoginCallback?ReturnUrl=${encodeURIComponent(returnUrl)}` +
      (invitationCode ? '&InvitationCode=' + encodeURIComponent(invitationCode) : '');
    return redirect(res, target, 'external-login-response', [
      ...cookies,
      `${externalCookieName()}=${external}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${EXTERNAL_LIFETIME_MS / 1000}`,
    ]);
  }

  /** The answer of an OAuth 2.0, SAML 2.0 or WS-Federation provider (lib/sign-in-federation.mjs answer). */
  function federatedResponse(req, res, url, outcome, privateSiteOnly) {
    if (outcome.kind === 'problem')
      return fail(
        req,
        res,
        url,
        new SignInProblem(outcome.problem.message, outcome.problem.code, outcome.problem.status ?? 400),
        {
          returnUrl: outcome.returnUrl,
          cookies: outcome.cookies,
        },
      );
    if (privateSiteOnly)
      return fail(
        req,
        res,
        url,
        new SignInProblem('Private site admission is required.', 'PRIVATE_SITE_ACCESS_REQUIRED', 401),
        { cookies: outcome.cookies },
      );
    if (outcome.kind === 'logout')
      return redirect(res, outcome.returnUrl, 'sign-out-external-complete', outcome.cookies);
    return issueExternal(res, outcome.provider, {
      subject: outcome.subject,
      claims: keptClaims(outcome.claims),
      returnUrl: outcome.returnUrl,
      invitationCode: outcome.invitationCode,
      cookies: outcome.cookies,
    });
  }

  // ---- mapping the external identity to a contact ----
  /** The Account/Register/RegistrationDisabledMessage snippet (Learn) in the request's language as text, else a local message. */
  const registrationDisabledMessage = (languageId) => {
    const snippet = localizedSnippet(portal(), 'Account/Register/RegistrationDisabledMessage', languageId);
    const value = typeof snippet === 'string' ? registrationSnippetText(snippet) : '';
    return value || 'Registration is disabled for this site.';
  };
  const registrationDisabled = (languageId) =>
    new SignInProblem(registrationDisabledMessage(languageId), 'REGISTRATION_DISABLED', 403);
  /** UserInfo claims of an external sign-in, when the provider reads them (UseUserInfoEndpointforClaims). */
  const userinfoOf = (provider, external) => (provider.useUserInfo ? (external.u ?? null) : null);
  async function applyLoginClaims(provider, contactId, claims, userinfo = null) {
    const fields = contactFieldsFromClaims(claims, provider.loginClaims, { defaults: false, userinfo });
    const contact = contactById(contactId);
    const mapping = contactMapping();
    if (
      !mapping ||
      !contact ||
      !Object.keys(fields).length ||
      Object.entries(fields).every(([name, value]) => contact[name] === value)
    )
      return;
    await store.transact(() => updateRow(mapping.logicalName, contactId, fields), { incremental: true });
    record(
      'sign-in',
      mapping.logicalName,
      { provider: provider.id, loginClaimsMapping: provider.loginClaims, fields: Object.keys(fields).join(',') },
      key(contactId),
    );
  }
  const contactsWithEmail = (email) =>
    contactRows().filter(
      (item) =>
        String(item.row.emailaddress1 ?? '')
          .trim()
          .toLowerCase() === email.toLowerCase(),
    );
  /** The one active contact an external sign-in maps to by email (AllowContactMappingWithEmail), else null. */
  const contactMappedByEmail = (provider, external) => {
    const email = provider.emailMapping ? emailClaim(external.c ?? {}) : null;
    const matches = email ? contactsWithEmail(email).filter((item) => active(item.row)) : [];
    return matches.length === 1 ? matches[0].id : null;
  };
  /** The sign-in of a subject the local data already links to a contact, or null; an inactive contact is refused. */
  const linkedLogin = (provider, external) => {
    const identityRow = findIdentity(provider, external.s);
    if (!identityRow) return null;
    const contactId = lookupOf(identityRow, 'adx_contactid');
    if (!active(contactById(contactId)))
      throw new SignInProblem('Invalid sign-in attempt.', 'EXTERNAL_LOGIN_CONTACT_INACTIVE', 403);
    return { contactId, route: 'external-sign-in' };
  };
  /**
   * First step inside a transaction that registers or links a subject. The transaction waits for the ones before it, and
   * one of them may have registered the same subject (a repeated callback) or its email: the sign-in then belongs to that
   * contact and nothing is registered. Null when the subject is still unknown.
   */
  async function settledLogin(provider, external, mapEmail) {
    const linked = linkedLogin(provider, external);
    if (linked) return linked;
    const contactId = mapEmail ? contactMappedByEmail(provider, external) : null;
    if (!contactId) return null;
    const externalIdentityId = await createIdentityRow(provider, external.s, contactId, 'email-mapping');
    return { contactId, externalIdentityId, route: 'external-sign-in-email-mapping' };
  }
  /** After the commit: the audit entry of an identity linked by email, or the login claims of a known identity. */
  async function finishLogin(provider, external, { contactId, externalIdentityId, route }) {
    if (externalIdentityId)
      record(
        'external-identity',
        IDENTITY_TABLE,
        { externalIdentityId, contactId, provider: provider.id, username: external.s, origin: 'email-mapping' },
        contactId,
      );
    else await applyLoginClaims(provider, contactId, external.c ?? {}, userinfoOf(provider, external));
    return { contactId, route };
  }
  function requireUnusedEmail(provider, external) {
    const claims = external.c ?? {};
    const email =
      contactFieldsFromClaims(claims, provider.registrationClaims, {
        userinfo: userinfoOf(provider, external),
        ...claimOptions(provider),
      }).emailaddress1 ?? emailClaim(claims);
    if (settings().requireUniqueEmail && email && contactsWithEmail(email).length)
      throw new SignInProblem(
        `Email already in use: ${email} belongs to another contact (Authentication/UserManager/UserValidator/RequireUniqueEmail).`,
        'REGISTRATION_EMAIL_IN_USE',
        409,
      );
  }
  async function register(provider, external, { invitation = null, invitationCode = null, mapEmail = false } = {}) {
    requireUnusedEmail(provider, external);
    const origin = invitation ? 'invitation' : 'registration';
    // The transaction reads the invitation again, and refuses another one under the same code.
    const redeemed = invitation ? { invitationId: invitation.id } : {};
    let settled = null;
    let contactId;
    let externalIdentityId;
    const transact = invitation ? (work) => invitationTransaction(work) : (work) => store.transact(work);
    await transact(async () => {
      settled = await settledLogin(provider, external, mapEmail);
      if (settled) return;
      if (invitation) invitation = currentInvitation(invitationCode, invitation);
      requireUnusedEmail(provider, external);
      contactId = await createContactRow(provider, external.c ?? {}, userinfoOf(provider, external));
      externalIdentityId = await createIdentityRow(provider, external.s, contactId, origin, redeemed);
      if (invitation) await applyInvitation(invitation, contactId, external.s);
    });
    if (settled) return finishLogin(provider, external, settled);
    if (invitation) await startRedemptionWorkflow(invitation, contactId);
    record(
      'registration',
      'contact',
      {
        contactId,
        provider: provider.id,
        username: external.s,
        origin,
        ...redeemed,
      },
      contactId,
    );
    record(
      'registration',
      IDENTITY_TABLE,
      { externalIdentityId, contactId, provider: provider.id, username: external.s, origin },
      contactId,
    );
    return { contactId, route: invitation ? 'external-sign-in-invitation' : 'external-sign-in-registration' };
  }

  // ---- invitations (adx_invitation) ----
  const invitationMapping = () => {
    try {
      return store.resolveMapping(INVITATION_TABLE);
    } catch {
      return null;
    }
  };
  // Every refusal answers the platform's one message; the reason stays in a diagnostic.
  const refusedInvitation = (reason) => {
    diagnostic({ code: 'INVITATION_INVALID', severity: 'info', message: reason });
    return { problem: INVALID_INVITATION, reason };
  };
  function findInvitation(code) {
    const mapping = invitationMapping();
    const wanted = text(code);
    if (!mapping || !wanted) return refusedInvitation('The invitation code is not valid.');
    const row = tableRows(mapping.logicalName).find(
      (item) =>
        String(item.adx_invitationcode ?? '')
          .trim()
          .toLowerCase() === wanted.toLowerCase(),
    );
    if (!row || !active(row)) return refusedInvitation('The invitation code is not valid.');
    const expiry = row.adx_expirydate ? new Date(storedInstant(scalar(row.adx_expirydate))) : null;
    // adx_expirydate is date-only: the invitation is valid through that day (UTC, as is a value without a zone).
    if (
      expiry &&
      !Number.isNaN(expiry.getTime()) &&
      serverNow() > Date.UTC(expiry.getUTCFullYear(), expiry.getUTCMonth(), expiry.getUTCDate() + 1)
    )
      return refusedInvitation('The invitation has expired.');
    const type = Number(scalar(row.adx_type) ?? INVITATION_SINGLE) === INVITATION_GROUP ? 'group' : 'single';
    const redemptions = Number(scalar(row.adx_redemptions) ?? 0) || 0;
    const maximum = Number(scalar(row.adx_maximumredemptions) ?? 0) || null;
    if (
      type === 'single' &&
      (lookupOf(row, 'adx_redeemedcontact') || Number(scalar(row.statuscode)) === INVITATION_REDEEMED)
    )
      return refusedInvitation('The invitation has already been redeemed.');
    if (type === 'group' && maximum && redemptions >= maximum)
      return refusedInvitation('The invitation has reached its maximum number of redemptions.');
    const invited = lookupOf(row, 'adx_invitecontact') || null;
    if (type === 'single' && (!invited || !active(contactById(invited))))
      return refusedInvitation('The invited contact is missing or inactive in the local data.');
    return { invitation: { id: key(row[mapping.idColumn]), mapping, row, type, redemptions, maximum, invited } };
  }
  /** Web roles to assign on redemption: the invitation's web-role association rows. */
  function invitationRoles(invitation) {
    const relationships = Object.values(invitation.mapping.relationships ?? {}).filter(
      (rel) => rel.many && rel.intersect && WEB_ROLE_TABLES.has(rel.entity),
    );
    // Dataverse reference: adx_invitation_mspp_webrole_powerpagecomponent (adx_invitationid).
    const intersects = relationships.length
      ? relationships.map((rel) => ({ table: rel.intersect.entity, from: rel.intersect.from, to: rel.intersect.to }))
      : [
          {
            table: 'adx_invitation_mspp_webrole_powerpagecomponent',
            from: 'adx_invitationid',
            to: 'powerpagecomponentid',
          },
        ];
    const known = new Set(webRoles().map((role) => key(role.id)));
    return [
      ...new Set(
        intersects.flatMap((item) =>
          tableRows(item.table)
            .filter((row) => same(row[item.from], invitation.id))
            .map((row) => lookupId(row[item.to])),
        ),
      ),
    ].filter((roleId) => known.has(roleId));
  }
  /**
   * Inside a transaction: the documented redemption effects (account, web roles, redemption state) and the
   * adx_inviteredemption activity regarding the invitation, whose subject names the redeeming user (hosted session F4).
   */
  async function applyInvitation(invitation, contactId, subject) {
    const contact = contactMapping();
    const account = lookupOf(invitation.row, 'adx_assigntoaccount');
    if (account && contact)
      await updateRow(contact.logicalName, contactId, { parentcustomerid: { id: account, logical_name: 'account' } });
    const roles = invitationRoles(invitation);
    if (roles.length)
      grantContactRoles(
        portal(),
        store.state,
        roles.map((roleId) => ({ contactId: key(contactId), roleId })),
      );
    const redemptions = invitation.redemptions + 1;
    const done = invitation.type === 'single' || (invitation.maximum && redemptions >= invitation.maximum);
    await updateRow(invitation.mapping.logicalName, invitation.id, {
      adx_redemptions: redemptions,
      ...(invitation.type === 'single'
        ? {
            adx_redeemedcontact: {
              id: key(contactId),
              logical_name: 'contact',
              name: contactName(contactById(contactId)) ?? '',
            },
          }
        : {}),
      ...(done ? { statuscode: INVITATION_REDEEMED } : {}),
    });
    const redemption = store.ensurePlatformTable(REDEMPTION_TABLE);
    await createRow(redemption.logicalName, {
      [redemption.idColumn]: store.ids.uuid(),
      subject: String(subject ?? contactName(contactById(contactId)) ?? ''),
      regardingobjectid: { id: invitation.id, logical_name: invitation.mapping.logicalName },
    });
    return roles;
  }

  /**
   * After the redemption has committed: the invitation's redemption workflow runs on the redeemed contact. A failure is
   * reported and keeps the redemption and the sign-in (hosted session F4 AUTH-05d: the failed job leaves both in place).
   */
  async function startRedemptionWorkflow(invitation, contactId) {
    const workflowId = lookupOf(invitation.row, 'adx_redemptionworkflow');
    if (!workflowId) return;
    try {
      if (await redemptionWorkflow({ workflowId, contactId })) return;
    } catch {
      // The workflow log keeps the failure; the diagnostic does not repeat a handler's own message.
      diagnostic({
        code: 'INVITATION_WORKFLOW_FAILED',
        severity: 'warning',
        message: 'The invitation redemption workflow failed; the redemption is kept.',
        id: invitation.id,
      });
      return;
    }
    diagnostic({
      code: 'INVITATION_WORKFLOW_NOT_RUN',
      severity: 'info',
      message: "The invitation's workflow has no eligible trusted local contact handler.",
      id: invitation.id,
    });
  }

  function currentInvitation(code, expected) {
    const found = findInvitation(code);
    if (found.problem) throw new SignInProblem(found.problem, 'INVITATION_INVALID', 200);
    if (found.invitation.id !== expected.id || found.invitation.type !== expected.type)
      throw new SignInProblem(INVALID_INVITATION, 'INVITATION_INVALID', 200);
    return found.invitation;
  }

  async function redeem(provider, external, code, { mapEmail = false } = {}) {
    const found = findInvitation(code);
    if (found.problem) throw new SignInProblem(found.problem, 'INVITATION_INVALID', 200);
    let { invitation } = found;
    if (invitation.type === 'group')
      return register(provider, external, { invitation, invitationCode: code, mapEmail });
    let settled = null;
    let externalIdentityId;
    let roles = [];
    await invitationTransaction(async () => {
      settled = await settledLogin(provider, external, mapEmail);
      if (settled) return;
      invitation = currentInvitation(code, invitation);
      externalIdentityId = await createIdentityRow(provider, external.s, invitation.invited, 'invitation', {
        invitationId: invitation.id,
      });
      roles = await applyInvitation(invitation, invitation.invited, external.s);
    });
    if (settled) return finishLogin(provider, external, settled);
    await startRedemptionWorkflow(invitation, invitation.invited);
    record(
      'registration',
      IDENTITY_TABLE,
      {
        externalIdentityId,
        contactId: invitation.invited,
        provider: provider.id,
        username: external.s,
        origin: 'invitation',
        invitationId: invitation.id,
        webRoles: roles.join(','),
      },
      invitation.invited,
    );
    return { contactId: invitation.invited, route: 'external-sign-in-invitation' };
  }

  /** The documented decision for an external sign-in (identity, email mapping, registration). */
  async function resolveLogin(provider, external, { invitationCode = null, languageId = null } = {}) {
    const flags = settings();
    let login = linkedLogin(provider, external);
    if (!login && contactMappedByEmail(provider, external))
      await store.transact(async () => {
        login = await settledLogin(provider, external, true);
      });
    if (login) return finishLogin(provider, external, login);
    if (!flags.registration || !provider.registration) throw registrationDisabled(languageId);
    if (invitationCode && flags.invitation) return redeem(provider, external, invitationCode, { mapEmail: true });
    if (flags.openRegistration) return register(provider, external, { mapEmail: true });
    if (flags.invitation) return { invitationRequired: true };
    throw registrationDisabled(languageId);
  }
  function completeExternalSignIn(res, returnUrl, provider, external, outcome) {
    signedIn(outcome.contactId, provider.id);
    return redirect(res, returnUrl, outcome.route, [
      sessions.cookie({
        contactId: outcome.contactId,
        provider: provider.slug,
        ...(external.e !== undefined ? { expiresAt: external.e } : {}),
      }),
      clearExternal(),
    ]);
  }

  async function externalLoginCallback(req, res, url, { languageId }) {
    const returnUrl = safeReturnUrl(returnUrlParameter(url.searchParams));
    const external = readExternal(req);
    if (!external)
      return redirect(
        res,
        `${loginPath(portal())}?ReturnUrl=${encodeURIComponent(returnUrl)}`,
        'external-login-missing',
        [clearExternal()],
      );
    const provider = providerList().find((item) => item.slug === external.p);
    if (!provider)
      return fail(
        req,
        res,
        url,
        new SignInProblem(
          'The external sign-in is for a provider this site no longer configures.',
          'EXTERNAL_LOGIN_PROVIDER_UNKNOWN',
        ),
        { returnUrl, cookies: [clearExternal()] },
      );
    const invitationCode = text(url.searchParams.get('InvitationCode') ?? url.searchParams.get('invitationCode'));
    let outcome;
    try {
      outcome = await resolveLogin(provider, external, { invitationCode, languageId });
    } catch (error) {
      if (!(error instanceof SignInProblem)) throw error;
      return fail(req, res, url, error, { returnUrl, cookies: [clearExternal()] });
    }
    if (outcome.invitationRequired)
      return redirect(
        res,
        `/Account/Login/RedeemInvitation?ReturnUrl=${encodeURIComponent(returnUrl)}`,
        'invitation-required',
      );
    return completeExternalSignIn(res, returnUrl, provider, external, outcome);
  }

  // ---- invitation redemption page ----
  async function redeemPage(req, res, url, { status = 200, code = '', error = null, returnUrl }) {
    const external = readExternal(req);
    const provider = external ? providerList().find((item) => item.slug === external.p) : null;
    const pending = pendingExternalHtml(provider, external);
    const content = [
      `<section class="container paqvilo-mirage-redeem-invitation" style="margin:24px auto;max-width:760px">`,
      `<h1>Redeem invitation</h1><h2>Sign up with an invitation code</h2>`,
      error ? `<div class="alert alert-danger" role="alert">${escapeHtml(error)}</div>` : '',
      pending,
      `<form method="post" action="/Account/Login/RedeemInvitation?ReturnUrl=${escapeHtml(encodeURIComponent(returnUrl))}">`,
      `<input name="__RequestVerificationToken" type="hidden" value="${escapeHtml(requestTokens.issue(req, res))}">`,
      `<div class="form-group"><label for="InvitationCode">Invitation code</label><input class="form-control" id="InvitationCode" name="InvitationCode" type="text" value="${escapeHtml(code)}" required></div>`,
      // The platform's MVC check box: a checked box posts its true first, the hidden false always follows.
      `<div class="checkbox"><label><input id="RedeemByLogin" name="RedeemByLogin" type="checkbox" value="true"> I have an existing account</label><input name="RedeemByLogin" type="hidden" value="false"></div>`,
      `<button type="submit" class="btn btn-primary" id="submit-redeem-invitation">Register</button>`,
      `</form>`,
      `</section>`,
    ].join('');
    return renderPage(req, res, url, { status, title: 'Redeem invitation', content, route: 'redeem-invitation' });
  }
  async function redeemInvitation(req, res, url, { language, languageId }) {
    const flags = settings();
    const returnUrl = safeReturnUrl(returnUrlParameter(url.searchParams));
    if (!flags.registration || !flags.invitation) {
      const problem = registrationDisabled(languageId);
      diagnostic({ code: problem.code, severity: 'warning', message: problem.message, path: url.pathname });
      return renderSignIn(req, res, url, { status: problem.status, returnUrl, error: problem.message });
    }
    if (req.method === 'GET')
      return redeemPage(req, res, url, {
        code: text(url.searchParams.get('InvitationCode') ?? url.searchParams.get('invitation')) ?? '',
        returnUrl,
      });
    const bytes = await readBody(req);
    const form = formOf(bytes);
    const code = text(form.InvitationCode) ?? '';
    // The first RedeemByLogin value is the check box's (an unchecked box posts only the hidden false).
    const byLogin = new URLSearchParams(bytes.toString('utf8')).get('RedeemByLogin') === 'true';
    if (!antiForgeryAccepted(req, form.__RequestVerificationToken))
      return redeemPage(req, res, url, {
        status: 400,
        code,
        returnUrl,
        error: 'The anti-forgery token is missing or invalid: reload the page and try again.',
      });
    const found = findInvitation(code);
    if (found.problem) {
      // A repeated post of the form that just redeemed the code: its pending external sign-in has its contact now.
      const external = readExternal(req);
      const provider = external ? providerList().find((item) => item.slug === external.p) : null;
      if (provider && findIdentity(provider, external.s))
        return redeemExternal(req, res, url, { provider, external, code, returnUrl });
      return redeemPage(req, res, url, { status: 200, code, returnUrl, error: found.problem });
    }
    return redeemValidCode(req, res, url, { code, byLogin, returnUrl, language });
  }
  // Redeems a valid posted code: through the local sign-in or registration, a provider's sign-in or the pending external
  // sign-in.
  async function redeemValidCode(req, res, url, { code, byLogin, returnUrl, language }) {
    const external = readExternal(req);
    const provider = external ? providerList().find((item) => item.slug === external.p) : null;
    const local = provider ? null : localAccounts();
    // "I have an existing account": the local sign-in redeems the code for the contact who signs in.
    if (local && byLogin) return local.signInPage(req, res, url, { returnUrl, invitationCode: code });
    // A valid code goes to the local registration page, which redeems it (hosted session F4 AUTH-05d).
    if (local?.registration())
      return redirect(
        res,
        `/Account/Login/Register?returnUrl=${encodeURIComponent(returnUrl).replaceAll('%2F', '/')}&invitationCode=${encodeURIComponent(code)}`,
        'redeem-invitation-register',
      );
    if (!provider) return redeemThroughProvider(req, res, url, { code, returnUrl, language });
    return redeemExternal(req, res, url, { provider, external, code, returnUrl });
  }
  // No pending external sign-in: sign in with a provider, carrying the code.
  function redeemThroughProvider(req, res, url, { code, returnUrl, language }) {
    const providers = providerList();
    const single = loginButtonProvider(portal(), providers) ?? (providers.length === 1 ? providers[0] : null);
    if (single) return challenge(res, single, { returnUrl, invitationCode: code, language: languageCode(language) });
    return renderSignIn(req, res, url, { returnUrl, invitationCode: code });
  }
  // The pending external sign-in signs in its linked contact, or redeems the code for a new one.
  async function redeemExternal(req, res, url, { provider, external, code, returnUrl }) {
    let outcome;
    try {
      if (findIdentity(provider, external.s)) outcome = await resolveLogin(provider, external);
      else outcome = await redeem(provider, external, code);
    } catch (error) {
      if (!(error instanceof SignInProblem)) throw error;
      return redeemPage(req, res, url, { status: error.status ?? 400, code, returnUrl, error: error.message });
    }
    return completeExternalSignIn(res, returnUrl, provider, external, outcome);
  }

  /**
   * Invitation codes for local accounts (lib/local-accounts.mjs): find(code) answers the redeemable invitation or null;
   * redeem() redeems it for a contact in one transaction with the contact's own fields (verify() runs first in it and may
   * refuse by throwing), then starts the redemption workflow after the commit.
   */
  const invitations = {
    find(code) {
      const found = findInvitation(code);
      if (found.problem) return null;
      const { id, type, invited } = found.invitation;
      return { id, type, invited, invitedEmail: text(contactById(invited)?.emailaddress1) };
    },
    async redeem({ code, contactId, subject, contactFields = null, verify = () => {} }) {
      const found = findInvitation(code);
      if (found.problem) throw new SignInProblem(found.problem, 'INVITATION_INVALID', 200);
      let { invitation } = found;
      const contact = contactMapping();
      await invitationTransaction(async () => {
        invitation = currentInvitation(code, invitation);
        verify();
        if (contactFields) await updateRow(contact.logicalName, contactId, contactFields);
        await applyInvitation(invitation, contactId, subject);
      });
      await startRedemptionWorkflow(invitation, contactId);
      record(
        'registration',
        contact.logicalName,
        { contactId, origin: 'invitation', invitationId: invitation.id },
        contactId,
      );
      return { invitationId: invitation.id };
    },
  };

  // ---- LogOff ----
  /** A configured sign-out URL moved onto the portal's origin (its path, query and fragment). */
  const localUrl = (value) => {
    const target = new URL(value, origin());
    return new URL(target.pathname + target.search + target.hash, origin()).href;
  };
  // Signs out of a SAML 2.0 or WS-Federation provider: the answered response, or false when no logout request was sent
  // and the site session ends locally.
  async function federatedSignOut(res, url, { provider, session, returnUrl, signedOut }) {
    const target = provider.postLogoutRedirectUri
      ? localUrl(provider.postLogoutRedirectUri)
      : new URL(returnUrl, origin()).href;
    const nameId =
      identityRows().find(
        (row) =>
          active(row) &&
          providerMatches(provider, row.adx_identityprovidername) &&
          same(lookupOf(row, 'adx_contactid'), session.contactId),
      )?.adx_username ?? null;
    const answered = await signInProblems(() =>
      federation.signOut(res, provider, { nameId, returnUrl, target, cookies: [signedOut] }, redirect),
    );
    if (answered !== false) return answered;
    if (provider.type === 'saml2' && (provider.externalLogout || provider.logoutCertificate))
      diagnostic({
        code: 'SAML_LOGOUT_NOT_SENT',
        severity: 'info',
        provider: provider.key,
        message: `${SETTING_PREFIX.saml2}${provider.key}: no logout request was sent; it needs ExternalLogoutCertThumbprint, the contact's external identity and the provider's SingleLogoutService. The site session ended locally.`,
        path: url.pathname,
      });
    return false;
  }
  async function logOff(req, res, url) {
    if (!identity()?.contactId)
      // LogOff needs a signed-in user; an anonymous request is sent to the sign-in path with the log-off path as it is
      // (hosted session F4, paqvilo-developer hosted-f4 lifecycle runs a and b: /SignIn?ReturnUrl=/Account/Login/LogOff).
      return redirect(
        res,
        `${loginPath(portal())}?ReturnUrl=${/^[\w./-]+$/.test(url.pathname) ? url.pathname : encodeURIComponent(url.pathname)}`,
        'sign-out-anonymous',
      );
    const returnUrl = safeReturnUrl(returnUrlParameter(url.searchParams));
    const session = sessions.read(req.headers.cookie);
    const provider = session?.provider ? providerList().find((item) => item.slug === session.provider) : null;
    const signedOut = sessions.cookie({ contactId: null });
    if (provider && provider.type !== 'openidconnect' && idp) {
      const answered = await federatedSignOut(res, url, { provider, session, returnUrl, signedOut });
      if (answered !== false) return answered;
    }
    if (provider?.externalLogout && idp && provider.type !== 'saml2' && provider.type !== 'wsfederation') {
      const meta = await metadata(provider);
      const target = provider.postLogoutRedirectUri
        ? localUrl(provider.postLogoutRedirectUri)
        : new URL(returnUrl, origin()).href;
      return redirect(
        res,
        `${meta.config.end_session_endpoint}?${new URLSearchParams({ post_logout_redirect_uri: target })}`,
        'sign-out-external',
        [signedOut],
      );
    }
    return redirect(res, returnUrl, 'sign-out', [signedOut]);
  }

  const ACCOUNT_ROUTES = {
    logoff: { methods: ['GET', 'HEAD', 'POST'], handle: (req, res, url) => logOff(req, res, url) },
    externallogin: {
      methods: ['POST'],
      handle: (req, res, url, { language }) => externalLogin(req, res, url, { language }),
    },
    externallogincallback: {
      methods: ['GET', 'HEAD'],
      handle: (req, res, url, languages) => externalLoginCallback(req, res, url, languages),
    },
    redeeminvitation: {
      methods: ['GET', 'HEAD', 'POST'],
      handle: (req, res, url, languages) => redeemInvitation(req, res, url, languages),
    },
  };

  function queryCallbackMessage(url, path) {
    const providerUsesQuery = providerList().some(
      (provider) => provider.responseMode === 'query' && trimPath(provider.callbackPath) === path,
    );
    return providerUsesQuery ? providerMessage(Object.fromEntries(url.searchParams)) : null;
  }

  function replayUnrecognizedProviderForm(req, bytes) {
    if (req.headers.origin && req.headers.origin !== origin())
      throw Object.assign(new Error('Cross-origin requests are not allowed.'), { status: 403 });
    replay(req, bytes);
  }

  function autoSignInProvider(req, url, path) {
    if (
      authRoute(url.pathname, req.method, { loginPath: loginPath(portal()) })?.kind !== 'sign-in-page' ||
      /\/(?:externallogin|register)$/.test(path) ||
      identity()?.contactId
    )
      return null;
    const provider = loginButtonProvider(portal(), providerList());
    return provider && idp ? provider : null;
  }

  async function routeProviderReply(req, res, url, path, privateSiteOnly) {
    if (!callbackPaths().has(path)) return false;
    let message;
    // A query answer only where a provider of that reply URL uses response_mode=query.
    if (['GET', 'HEAD'].includes(req.method)) {
      const outcome = await federation.answer(req, url, path, Object.fromEntries(url.searchParams));
      if (outcome) {
        await federatedResponse(req, res, url, outcome, privateSiteOnly);
        return true;
      }
      message = queryCallbackMessage(url, path);
    } else if (req.method === 'POST' && isForm(req)) {
      const bytes = await readBody(req);
      const fields = formOf(bytes);
      const outcome = await federation.answer(req, url, path, fields);
      if (outcome) {
        await federatedResponse(req, res, url, outcome, privateSiteOnly);
        return true;
      }
      message = providerMessage(fields);
      if (!message) replayUnrecognizedProviderForm(req, bytes);
    }
    if (!message) return false;
    await providerResponse(req, res, url, message, privateSiteOnly);
    return true;
  }

  /**
   * Answers the external sign-in routes; false when the request is not one of them.
   * `language`, `languageId`: the code and ID of the request's website language, when the site has languages.
   */
  async function route(req, res, url, { language = null, languageId = null, privateSiteOnly = false } = {}) {
    const path = trimPath(url.pathname);
    const account = ACCOUNT_PATH.exec(path)?.[1];
    const accountRoute = ACCOUNT_ROUTES[account];
    if (!privateSiteOnly && accountRoute?.methods.includes(req.method)) {
      await accountRoute.handle(req, res, url, { language, languageId });
      return true;
    }
    if (await routeProviderReply(req, res, url, path, privateSiteOnly)) return true;
    if (privateSiteOnly) return false;
    // LoginButtonAuthenticationType: the sign-in page goes straight to the default provider.
    const provider = ['GET', 'HEAD'].includes(req.method) ? autoSignInProvider(req, url, path) : null;
    if (provider) {
      await challenge(res, provider, {
        returnUrl: safeReturnUrl(returnUrlParameter(url.searchParams)),
        invitationCode: text(url.searchParams.get('InvitationCode')),
        language: languageCode(language),
      });
      return true;
    }
    return false;
  }

  /**
   * The cross-origin form post of the local identity provider to a reply URL: its origin,
   * or "null" (a browser's privacy settings can hide it); route() then accepts only a
   * provider response from a foreign origin.
   */
  function acceptsOrigin(req) {
    if (!idp || ![idp.origin, 'null'].includes(req.headers.origin) || req.method !== 'POST') return false;
    try {
      return callbackPaths().has(trimPath(new URL(req.url, origin()).pathname));
    } catch {
      return false;
    }
  }

  /** Providers as the sign-in page lists them (form fields of the platform's provider form). */
  function signInProviders() {
    const providers = providerList();
    const button = loginButtonProvider(portal(), providers);
    return providers.map((provider) => ({
      id: provider.id,
      name: provider.key,
      caption: provider.caption,
      default: provider === button,
    }));
  }

  function status() {
    const flags = settings();
    const providers = providerList();
    const button = loginButtonProvider(portal(), providers);
    let reason = null;
    if (!idp) reason = 'The local identity provider is not running.';
    else if (!flags.externalLogin)
      reason = 'External sign-in is turned off (Authentication/Registration/ExternalLoginEnabled is false).';
    else if (!providers.length) reason = 'No external identity provider is configured in the site settings.';
    return {
      available: Boolean(idp) && providers.length > 0,
      chooser: {
        newUser: identityProvider.settings?.newUser ?? 'auto',
        presentation: identityProvider.settings?.presentation ?? 'page',
        localAssets: (identityProvider.assets ?? []).map((asset) => asset.url),
      },
      reason,
      origin: idp?.origin ?? null,
      port: idp?.port ?? null,
      providers: providers.map((provider) => ({
        id: provider.id,
        name: provider.key,
        type: provider.type,
        caption: provider.caption,
        callbackPath: provider.callbackPath,
        callbackSource: provider.callbackSource,
        authority: provider.id,
        authoritySource: provider.authoritySource,
        localAuthority: idp ? idp.authority(provider) : null,
        clientId: provider.clientId,
        responseType: provider.responseType,
        responseMode: provider.responseMode,
        protocol: provider.protocol ?? null,
        flow: flowOf(provider),
        scope: provider.scope,
        // The secret is never reported, only whether one is configured.
        clientSecret: provider.clientSecret ? 'configured' : null,
        tokenAuthMethod: provider.tokenAuthMethod,
        certificateKid: provider.certificateKid,
        pkce: provider.type === 'openidconnect' && codeFlow(provider),
        userInfo: {
          enabled: provider.useUserInfo,
          endpoint: provider.userInfoEndpoint,
          localEndpoint: !provider.userInfoEndpoint || !loopbackUrl(provider.userInfoEndpoint),
        },
        prompt: provider.prompt,
        acrValues: provider.acrValues,
        dynamicParameters: provider.dynamicParameters,
        problems: provider.problems,
        externalLogout: provider.externalLogout,
        registration: provider.registration,
        emailMapping: provider.emailMapping,
        ...(provider.type === 'saml2' || provider.type === 'wsfederation'
          ? {
              metadataAddress: provider.metadataAddress,
              validateAudience: provider.validateAudience,
              validAudiences: provider.validAudiences,
              homeRealm: provider.homeRealm,
              logoutCertificate: provider.logoutCertificate,
            }
          : {}),
        default: provider === button,
      })),
      loginButton: { value: flags.loginButton, provider: button?.id ?? null },
      registration: {
        enabled: flags.registration,
        open: flags.openRegistration,
        invitation: flags.invitation,
        externalLogin: flags.externalLogin,
        localLogin: flags.localLogin,
        requireUniqueEmail: flags.requireUniqueEmail,
      },
    };
  }

  /** External identities in the local data, with how each was recorded locally. */
  function identities() {
    const contacts = new Map(contactRows().map((item) => [item.id, item.row]));
    const mappingId = store.state.mappings?.[IDENTITY_TABLE]?.idColumn ?? 'adx_externalidentityid';
    const recorded = new Map(
      ledger()
        .filter((entry) => entry.externalIdentityId)
        .map((entry) => [key(entry.externalIdentityId), entry]),
    );
    const providers = providerList();
    return {
      table: IDENTITY_TABLE,
      mapped: Boolean(store.state.mappings?.[IDENTITY_TABLE]),
      identities: identityRows().map((row) => {
        const contactId = lookupOf(row, 'adx_contactid') || null;
        const entry = recorded.get(key(row[mappingId]));
        const provider = providers.find((item) => providerMatches(item, row.adx_identityprovidername));
        return {
          id: key(row[mappingId]) || null,
          contactId,
          contactName: contactName(contacts.get(contactId)),
          provider: row.adx_identityprovidername ?? null,
          providerName: provider?.key ?? null,
          username: row.adx_username ?? null,
          active: active(row),
          origin: entry?.kind ?? 'data',
          recordedAt: entry?.at ?? null,
          ...(entry?.invitationId ? { invitationId: entry.invitationId } : {}),
        };
      }),
      registrations: [...ledger()].reverse(),
    };
  }

  /** The provider of a session cookie's provider slug, as GET /_sim/api/session reports it. */
  function sessionProvider(slug) {
    const provider = slug ? providerList().find((item) => item.slug === slug) : null;
    return provider
      ? {
          id: provider.id,
          name: provider.key,
          type: provider.type,
          caption: provider.caption,
          externalLogout: provider.externalLogout,
        }
      : null;
  }

  return {
    start,
    close,
    route,
    begin,
    beginSiteAdmission,
    canAdmitSite: () => Boolean(admissionProvider()),
    admissionDiagnostic: () => admissionProviderDiagnostic(providerList()),
    acceptsOrigin,
    status,
    identities,
    signInProviders,
    sessionProvider,
    invitations,
    get identityProvider() {
      return idp;
    },
    get signInOrigin() {
      return idp && providerList().length ? idp.origin : null;
    },
  };
}
