import { createHash } from 'node:crypto';
import { siteSetting } from './redirects.mjs';
import { CLAIM_TYPES } from './identity-federation.mjs';

/** External sign-in configuration derived from the portal's site settings. */

const lower = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase();
const chooseLazily = (condition, yes, no) => {
  if (condition()) return yes();
  return no();
};
const flag = (value, fallback) =>
  chooseLazily(
    () => lower(value) === 'true',
    () => true,
    () => (lower(value) === 'false' ? false : fallback),
  );
const text = (value) => {
  const trimmed = String(value ?? '').trim();
  return trimmed || null;
};

/** A .NET TimeSpan ("hh:mm:ss", "d.hh:mm:ss") or a number of minutes, in milliseconds. */
export function timeSpanMs(value) {
  const raw = text(value);
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 60_000);
  const match = /^(?:(\d+)\.)?(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(raw);
  if (!match) return null;
  const [, days = '0', hours, minutes, seconds = '0'] = match;
  return (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000;
}

const ONE_DAY = 24 * 60 * 60 * 1000;
/**
 * The application-cookie lifetime: Authentication/ApplicationCookie/ExpireTimeSpan (Learn default 24 hours) and
 * SlidingExpiration (Learn default true); a value that is not a TimeSpan or a boolean keeps its default. Hosted session
 * F4 (paqvilo-developer hosted-f4 cookies runs a and b): without either setting a remembered sign-in's persistent cookie
 * expires 24 hours after it is issued.
 */
export function applicationSessionLifetime(portal) {
  const setting = (name) => siteSetting(portal, 'Authentication/ApplicationCookie/' + name);
  const value = text(setting('ExpireTimeSpan'));
  const duration = /^(?:\d+\.)?\d{1,2}:[0-5]\d:[0-5]\d$/.test(value ?? '') ? timeSpanMs(value) : null;
  return {
    duration: Number.isSafeInteger(duration) && duration > 0 ? duration : ONE_DAY,
    sliding: lower(setting('SlidingExpiration')) !== 'false',
  };
}

const THIRTY_MINUTES = 30 * 60 * 1000;
/**
 * Authentication/ApplicationCookie/SecurityStampValidator/ValidateInterval (Learn: the period between security stamp
 * validations, default 30 minutes), in milliseconds; zero validates every request.
 */
export function securityStampInterval(portal) {
  const value = timeSpanMs(
    siteSetting(portal, 'Authentication/ApplicationCookie/SecurityStampValidator/ValidateInterval'),
  );
  return Number.isSafeInteger(value) && value >= 0 ? value : THIRTY_MINUTES;
}

/**
 * The private-site admission session's lifetime, a fixed deadline: the application cookie's ExpireTimeSpan (24 hours
 * without it). With observed.privateSiteAdmissionLifetime "fixed-day" it is 24 hours whatever the cookie lifetime: hosted
 * session F4 AUTH-06h (paqvilo-developer hosted-f4 admission-watch runs a and b) kept an admission for at least 59
 * minutes, through LogOff, with an application cookie lifetime of 6 minutes and without issuing it again; its own expiry
 * was not reached, so the 24 hours are inferred, not observed.
 */
export function admissionSessionLifetime(portal) {
  const duration =
    portal?.observed?.privateSiteAdmissionLifetime === 'fixed-day'
      ? ONE_DAY
      : applicationSessionLifetime(portal).duration;
  return { duration, sliding: false };
}

/**
 * The warning for an admission deadline shorter than a hosted site keeps (observed.privateSiteAdmissionLifetime
 * application-cookie with an ExpireTimeSpan under 24 hours), or null.
 */
export function admissionLifetimeDiagnostic(portal) {
  const { duration } = admissionSessionLifetime(portal);
  if (duration >= ONE_DAY) return null;
  return {
    code: 'PRIVATE_SITE_ADMISSION_HOSTED_LIFETIME',
    severity: 'warning',
    message: `Private-site admission ends ${duration / 1000} seconds after admission, at Authentication/ApplicationCookie/ExpireTimeSpan. A hosted site kept an admission for at least 59 minutes with a 6-minute application cookie lifetime, without issuing it again (hosted session F4 AUTH-06h); set observed.privateSiteAdmissionLifetime to fixed-day, with evidence, for a 24-hour admission whatever the cookie lifetime.`,
  };
}

/**
 * The warning for private-site admission without the built-in Microsoft Entra provider, or null. The refusal agrees with
 * Learn (power-pages/security/site-visibility, Known issues): a private site does not work with Microsoft Entra
 * authentication turned off.
 */
export function admissionProviderDiagnostic(providers) {
  if (providers.some((provider) => provider.builtIn)) return null;
  return {
    code: 'PRIVATE_SITE_ADMISSION_NO_PROVIDER',
    severity: 'warning',
    message:
      'No visitor can be admitted to this private site, because its Microsoft Entra sign-in is off: every portal request answers 401 PRIVATE_SITE_ACCESS_REQUIRED. Set Authentication/Registration/AzureADLoginEnabled to true, or leave it out and set Authentication/OpenIdConnect/AzureAD/Authority; Authentication/Registration/ExternalLoginEnabled must not be false. For a site without admission, set observed.siteVisibility to public.',
  };
}

/** Registration and sign-in switches with their documented defaults. */
export function authenticationSettings(portal) {
  const s = (name) => siteSetting(portal, `Authentication/Registration/${name}`);
  // RequiresInvitation (and RequiresConfirmation) turn open registration off.
  const requiresInvitation = flag(s('RequiresInvitation'), false);
  return {
    registration: flag(s('Enabled'), true),
    localLogin: flag(s('LocalLoginEnabled'), true),
    externalLogin: flag(s('ExternalLoginEnabled'), true),
    openRegistration:
      flag(s('OpenRegistrationEnabled'), true) && !requiresInvitation && !flag(s('RequiresConfirmation'), false),
    invitation: requiresInvitation || flag(s('InvitationEnabled'), true),
    requireUniqueEmail: flag(siteSetting(portal, 'Authentication/UserManager/UserValidator/RequireUniqueEmail'), true),
    azureAdLogin: flag(s('AzureADLoginEnabled'), null),
    loginButton: text(s('LoginButtonAuthenticationType')),
  };
}

/** Site settings under a prefix, by provider name (case kept), with the remaining field names. */
function settingsUnder(portal, prefix) {
  const found = new Map();
  const wanted = prefix.toLowerCase();
  for (const key of Object.keys(portal.settings ?? {})) {
    if (!key.toLowerCase().startsWith(wanted)) continue;
    const [name, ...field] = key.slice(prefix.length).split('/');
    if (!name || !field.length) continue;
    const existing = [...found.keys()].find((item) => item.toLowerCase() === name.toLowerCase()) ?? name;
    if (!found.has(existing)) found.set(existing, {});
    found.get(existing)[field.join('/')] = siteSetting(portal, key);
  }
  return found;
}

const fieldOf = (fields, name) => {
  const key = Object.keys(fields ?? {}).find((item) => item.toLowerCase() === name.toLowerCase());
  return key === undefined ? null : text(fields[key]);
};

/** The path of a configured reply URL (absolute URL or site-relative path), else null. */
function replyPath(value) {
  const raw = text(value);
  if (!raw) return null;
  try {
    return new URL(raw, 'http://local.invalid').pathname || '/'; // NOSONAR: reserved or loopback placeholder host, not a real transport
  } catch {
    return null;
  }
}

const slugOf = (value) =>
  lower(value)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '') // NOSONAR: regex kept: linear on bounded input, a rewrite would change matches
    .slice(0, 48) || 'provider';
const MICROSOFT_AUTHORITY = /^https:\/\/login\.(?:windows\.net|microsoftonline\.com)\/[^/?#\s]+\/?(?:v2\.0\/?)?$/i;
/** A Microsoft Entra authority URL (https://login.windows.net/<tenant>/ or login.microsoftonline.com). */
export const isMicrosoftAuthority = (value) => MICROSOFT_AUTHORITY.test(String(value ?? '').trim());
// A tenant is a directory (tenant) ID or a domain name such as contoso.onmicrosoft.com;
// placeholders ({tenant}) and the multi-tenant endpoints (common, organizations) are not.
const TENANT_UUID_AUTHORITY =
  /^https:\/\/login\.(?:windows\.net|microsoftonline\.com)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/?(?:v2\.0\/?)?$/i;
const TENANT_DOMAIN_AUTHORITY =
  /^https:\/\/login\.(?:windows\.net|microsoftonline\.com)\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\/?(?:v2\.0\/?)?$/i;
/** A Microsoft Entra authority of one tenant: its directory ID or domain name. */
export const isTenantAuthority = (value) => {
  const authority = String(value ?? '').trim();
  return TENANT_UUID_AUTHORITY.test(authority) || TENANT_DOMAIN_AUTHORITY.test(authority);
};

/** Microsoft Entra authorities that the portal's own sources post as the provider (sign-in forms). */
function sourceAuthorities(portal) {
  const found = new Set();
  const sources = [
    ...Object.values(portal.templates ?? {}).map((template) =>
      typeof template === 'string' ? template : (template?.source ?? ''),
    ),
    ...Object.values(portal.snippets ?? {}),
    ...(portal.pages ?? []).map((page) => page.html ?? ''),
  ];
  for (const source of sources)
    for (const match of String(source ?? '').matchAll(
      /https:\/\/login\.(?:windows\.net|microsoftonline\.com)\/[0-9a-f-]{36}\//gi,
    ))
      found.add(match[0].toLowerCase());
  return [...found].sort(/* NOSONAR: preserve default string coercion */);
}

// Katana's OAuth 2.0 middlewares answer on /signin-<provider> by default.
const OAUTH_CALLBACKS = {
  microsoft: '/signin-microsoft',
  google: '/signin-google',
  facebook: '/signin-facebook',
  twitter: '/signin-twitter',
  linkedin: '/signin-linkedin',
  yahoo: '/signin-yahoo',
};
const ONE_HOUR = 60 * 60 * 1000;
/** Documented prompt values for Authentication/OpenIdConnect/{Provider}/Prompt and the ExternalLogin prompt parameter. */
export const PROMPT_VALUES = Object.freeze(['none', 'login', 'consent', 'select_account', 'create']);
const PARAMETER_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The authorization code flow and request options of an OpenID Connect provider:
 * ClientSecret (client_secret_post, the default), or
 * TokenEndPointAuthenticatedMethod private_key_jwt with PrivateKeyJwt/CertificateObject
 * {"kid":"<thumbprint>"}; UseUserInfoEndpointforClaims and UserInfoEndpoint; Prompt (none,
 * login, consent, select_account or create); AcrValues; AllowedDynamicAuthorizationParameters
 * (comma-separated names). Problems with a value are listed in `problems`.
 */
export function oidcOptions(fields = {}) {
  const problems = [];
  const method = lower(fieldOf(fields, 'TokenEndPointAuthenticatedMethod'));
  if (method && !['client_secret_post', 'private_key_jwt'].includes(method))
    problems.push(
      `TokenEndPointAuthenticatedMethod "${method}" is not client_secret_post or private_key_jwt; client_secret_post is used.`,
    );
  const certificateKid = readCertificateKid(fields, problems);
  const promptSetting = lower(fieldOf(fields, 'Prompt'));
  if (promptSetting && !PROMPT_VALUES.includes(promptSetting))
    problems.push(`Prompt "${promptSetting}" is not one of ${PROMPT_VALUES.join(', ')}; it is not sent.`);
  const dynamicParameters = readDynamicParameters(fields, problems);
  return {
    clientSecret: fieldOf(fields, 'ClientSecret'),
    tokenAuthMethod: method === 'private_key_jwt' ? 'private_key_jwt' : 'client_secret_post',
    certificateKid,
    useUserInfo: flag(fieldOf(fields, 'UseUserInfoEndpointforClaims'), false),
    useTokenLifetime: flag(fieldOf(fields, 'UseTokenLifetime'), false),
    userInfoEndpoint: fieldOf(fields, 'UserInfoEndpoint'),
    prompt: PROMPT_VALUES.includes(promptSetting) ? promptSetting : null,
    acrValues: fieldOf(fields, 'AcrValues'),
    dynamicParameters,
    problems,
  };
}

function readCertificateKid(fields, problems) {
  const certificateObject = fieldOf(fields, 'PrivateKeyJwt/CertificateObject');
  let certificateKid = null;
  if (!certificateObject) return certificateKid;
  try {
    const parsed = JSON.parse(certificateObject);
    if (parsed && typeof parsed.kid === 'string' && parsed.kid.trim()) certificateKid = parsed.kid.trim();
    else problems.push('PrivateKeyJwt/CertificateObject must be {"kid":"<certificate thumbprint>"}.');
  } catch {
    problems.push('PrivateKeyJwt/CertificateObject is not JSON; it must be {"kid":"<certificate thumbprint>"}.');
  }
  return certificateKid;
}

function readDynamicParameters(fields, problems) {
  const dynamicParameters = [];
  for (const name of String(fieldOf(fields, 'AllowedDynamicAuthorizationParameters') ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)) {
    if (PARAMETER_NAME.test(name)) dynamicParameters.push(name);
    else problems.push(`AllowedDynamicAuthorizationParameters lists "${name}", which is not a parameter name.`);
  }
  return dynamicParameters;
}

/**
 * External identity providers configured by site settings, in sign-in page order:
 * - Microsoft Entra ID ("AzureAD", the built-in provider): Authentication/Registration/
 *   AzureADLoginEnabled true, or an Authentication/OpenIdConnect/AzureAD/Authority. Its
 *   AuthenticationType is its authority: the setting, else the project's observed authority,
 *   else the authority the portal's own sign-in forms post, else the multi-tenant authority
 *   (reported as authoritySource "default"). The adapter posts back to the site root with
 *   scope "openid profile".
 * - OpenID Connect providers with Authentication/OpenIdConnect/<name>/Authority.
 * - OAuth 2.0 providers with Authentication/OpenAuth/<Name>/ClientId (ConsumerKey, AppId): the
 *   authorization code flow with ClientSecret (ConsumerSecret, AppSecret), Scope (comma-separated) and
 *   CallbackPath, then the user profile read with the access token (openAuthOptions). Twitter (protocol
 *   oauth1) signs in with OAuth 1.0a and its ConsumerKey and ConsumerSecret (lib/identity-oauth1.mjs).
 * - SAML 2.0 and WS-Federation providers with an AuthenticationType setting (federationOptions).
 * OpenID Connect providers without a RedirectUri use the site root, as the platform's built-in
 * provider does. Every provider talks to the local identity provider: OpenID Connect and OAuth 2.0
 * messages, SAML 2.0 messages for saml2 and WS-Federation messages for wsfederation.
 */
export function externalProviders(portal) {
  const settings = authenticationSettings(portal);
  if (!settings.externalLogin) return [];
  const providers = [];
  const oidc = settingsUnder(portal, 'Authentication/OpenIdConnect/');
  const common = (fields, caption) => ({
    caption: fieldOf(fields, 'Caption') ?? caption,
    externalLogout: flag(fieldOf(fields, 'ExternalLogoutEnabled'), false),
    postLogoutRedirectUri: fieldOf(fields, 'PostLogoutRedirectUri') ?? fieldOf(fields, 'SignOutWreply'),
    registration: flag(fieldOf(fields, 'RegistrationEnabled'), true),
    emailMapping: flag(fieldOf(fields, 'AllowContactMappingWithEmail'), false),
    registrationClaims: fieldOf(fields, 'RegistrationClaimsMapping'),
    loginClaims: fieldOf(fields, 'LoginClaimsMapping'),
    nonceLifetimeMs: timeSpanMs(fieldOf(fields, 'NonceLifetime')) ?? ONE_HOUR,
  });
  addAzureProvider(providers, portal, oidc, common, settings);
  addOidcProviders(providers, oidc, common);
  addOauthProviders(providers, portal, common);
  addFederatedProviders(providers, portal, common);
  return withUniqueSlugs(providers);
}

// The longest slug that the local identity provider answers.
const SLUG_LENGTH = 64;
/**
 * Every provider is looked up by its slug (sign-in state, sessions, the local identity provider's addresses), so names
 * that give the same slug get different ones: the first provider keeps it, a later one adds a hash of its own name, which
 * does not depend on the other names. A default client ID or realm follows the slug.
 */
function withUniqueSlugs(providers) {
  const reserved = new Set(providers.map((provider) => provider.slug));
  const taken = new Set();
  for (const provider of providers) {
    if (taken.has(provider.slug)) {
      const name = createHash('sha256').update(provider.key.toLowerCase()).digest('hex');
      let length = 8;
      const suffixed = () => `${provider.slug.slice(0, SLUG_LENGTH - 1 - length)}-${name.slice(0, length)}`;
      while (reserved.has(suffixed()) || taken.has(suffixed())) length++;
      provider.slug = suffixed();
    }
    taken.add(provider.slug);
    provider.clientId ??= `paqvilo-mirage-${provider.slug.slice(provider.slug.indexOf('-') + 1)}`;
  }
  return providers;
}

function addAzureProvider(providers, portal, oidc, common, settings) {
  const azureEntry = [...oidc.entries()].find(([name]) => name.toLowerCase() === 'azuread');
  const azureFields = azureEntry?.[1] ?? {};
  if (!(settings.azureAdLogin === true || (settings.azureAdLogin === null && fieldOf(azureFields, 'Authority'))))
    return;
  const configured = fieldOf(azureFields, 'Authority');
  const observed = isTenantAuthority(portal.observed?.azureAdAuthority)
    ? String(portal.observed.azureAdAuthority).trim()
    : null;
  const fromSource = sourceAuthorities(portal)[0] ?? null;
  const authority = configured ?? observed ?? fromSource ?? 'https://login.windows.net/common/';
  const redirect = fieldOf(azureFields, 'RedirectUri');
  providers.push({
    key: azureEntry?.[0] ?? 'AzureAD',
    slug: 'azuread',
    type: 'openidconnect',
    id: authority,
    authoritySource: chooseLazily(
      () => configured,
      () => 'site-setting',
      () =>
        chooseLazily(
          () => observed,
          () => 'observed',
          () => (fromSource ? 'portal-source' : 'default'),
        ),
    ),
    aliases: ['azuread', authority.toLowerCase()],
    builtIn: true,
    clientId: fieldOf(azureFields, 'ClientId') ?? 'paqvilo-mirage-azuread',
    callbackPath: replyPath(redirect) ?? '/',
    callbackSource: redirect ? 'site-setting' : 'observed',
    responseType: fieldOf(azureFields, 'ResponseType') ?? 'code id_token',
    responseMode: lower(fieldOf(azureFields, 'ResponseMode')) || 'form_post',
    scope: fieldOf(azureFields, 'Scope') ?? 'openid profile',
    ...common(azureFields, 'AzureAD'),
    ...oidcOptions(azureFields),
  });
}

function addOidcProviders(providers, oidc, common) {
  for (const [name, fields] of oidc) {
    if (name.toLowerCase() === 'azuread') continue;
    const authority = fieldOf(fields, 'Authority');
    if (!authority) continue;
    const redirect = fieldOf(fields, 'RedirectUri');
    providers.push({
      key: name,
      slug: `oidc-${slugOf(name)}`,
      type: 'openidconnect',
      id: authority,
      authoritySource: 'site-setting',
      aliases: [name.toLowerCase(), authority.toLowerCase()],
      clientId: fieldOf(fields, 'ClientId'),
      callbackPath: replyPath(redirect) ?? '/',
      callbackSource: redirect ? 'site-setting' : 'default',
      responseType: fieldOf(fields, 'ResponseType') ?? 'code id_token',
      responseMode: lower(fieldOf(fields, 'ResponseMode')) || 'form_post',
      scope: fieldOf(fields, 'Scope') ?? 'openid',
      ...common(fields, name),
      ...oidcOptions(fields),
    });
  }
}

/**
 * Contact defaults of providers that issue System.Security.Claims.ClaimTypes claims (OAuth 2.0 user profiles, SAML 2.0
 * and WS-Federation attributes), as ASP.NET Identity reads an external login: given name, surname and email.
 */
const CLAIM_TYPE_DEFAULTS = Object.freeze([
  ['firstname', CLAIM_TYPES.givenName],
  ['lastname', CLAIM_TYPES.surname],
  ['emailaddress1', 'email'],
]);

/**
 * The OAuth 2.0 options (Learn, "Additional settings for OAuth 2.0 providers"): the client secret (ClientSecret,
 * ConsumerSecret or AppSecret), Scope as a comma-separated list of permissions, and CallbackPath.
 */
function openAuthOptions(name, fields = {}) {
  const callback = replyPath(fieldOf(fields, 'CallbackPath'));
  const clientSecret =
    fieldOf(fields, 'ClientSecret') ?? fieldOf(fields, 'ConsumerSecret') ?? fieldOf(fields, 'AppSecret');
  return {
    clientSecret,
    problems: clientSecret
      ? []
      : ['ClientSecret (ConsumerSecret, AppSecret) is not set, so the authorization code cannot be redeemed.'],
    scope: String(fieldOf(fields, 'Scope') ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .join(' '),
    callbackPath: callback ?? OAUTH_CALLBACKS[name.toLowerCase()] ?? `/signin-${slugOf(name)}`,
    callbackSource: callback ? 'site-setting' : 'default',
  };
}

function addOauthProviders(providers, portal, common) {
  for (const [name, fields] of settingsUnder(portal, 'Authentication/OpenAuth/')) {
    const clientId = fieldOf(fields, 'ClientId') ?? fieldOf(fields, 'ConsumerKey') ?? fieldOf(fields, 'AppId');
    if (!clientId) continue;
    // The platform's Twitter provider is the OWIN Twitter middleware: OAuth 1.0a with the consumer key and secret.
    const twitter = name.toLowerCase() === 'twitter';
    providers.push({
      key: name,
      slug: `oauth-${slugOf(name)}`,
      type: 'oauth2',
      protocol: twitter ? 'oauth1' : 'oauth2',
      id: name,
      authoritySource: 'site-setting',
      aliases: [name.toLowerCase()],
      clientId,
      responseType: twitter ? null : 'code',
      responseMode: 'query',
      ...common(fields, name),
      ...oidcOptions(),
      ...openAuthOptions(name, fields),
      claimDefaults: CLAIM_TYPE_DEFAULTS,
    });
  }
}

function addFederatedProviders(providers, portal, common) {
  for (const [prefix, type] of [
    ['Authentication/SAML2/', 'saml2'],
    ['Authentication/WsFederation/', 'wsfederation'],
  ])
    addFederatedProviderSettings(providers, settingsUnder(portal, prefix), type, common);
}

/**
 * SAML 2.0 and WS-Federation options (Learn, "Set up a SAML 2.0 provider", "Set up a WS-Federation provider", SAML 2.0
 * FAQ): MetadataAddress (answered by the local identity provider), ValidateAudience (on unless explicitly false) with
 * ValidAudiences (comma-separated, besides the realm), Whr (WS-Federation home realm) and ExternalLogoutCertThumbprint
 * (SAML 2.0 logout requests, signed with the site's custom certificate).
 */
function federationOptions(fields = {}) {
  return {
    metadataAddress: fieldOf(fields, 'MetadataAddress'),
    validateAudience: flag(fieldOf(fields, 'ValidateAudience'), true),
    validAudiences: String(fieldOf(fields, 'ValidAudiences') ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    homeRealm: fieldOf(fields, 'Whr'),
    logoutCertificate: fieldOf(fields, 'ExternalLogoutCertThumbprint'),
  };
}

function addFederatedProviderSettings(providers, settings, type, common) {
  for (const [name, fields] of settings) {
    const authenticationType = fieldOf(fields, 'AuthenticationType');
    if (!authenticationType) continue;
    const reply = fieldOf(fields, 'AssertionConsumerServiceUrl') ?? fieldOf(fields, 'Wreply');
    providers.push({
      key: name,
      slug: `${type}-${slugOf(name)}`,
      type,
      id: authenticationType,
      authoritySource: 'site-setting',
      aliases: [name.toLowerCase(), authenticationType.toLowerCase()],
      clientId: fieldOf(fields, 'ServiceProviderRealm') ?? fieldOf(fields, 'Wtrealm'),
      callbackPath: replyPath(reply) ?? '/',
      callbackSource: reply ? 'site-setting' : 'default',
      responseType: null,
      responseMode: 'form_post',
      scope: null,
      ...common(fields, name),
      ...oidcOptions(),
      ...federationOptions(fields),
      claimDefaults: CLAIM_TYPE_DEFAULTS,
    });
  }
}

/** The provider an ExternalLogin `provider` value (AuthenticationType, name or authority) names. */
export function resolveProvider(providers, value) {
  const wanted = lower(value);
  if (!wanted) return null;
  const exact = providers.find((provider) => provider.aliases.includes(wanted) || lower(provider.id) === wanted);
  if (exact) return exact;
  // The built-in provider is the site's Microsoft Entra tenant: portal forms post its authority.
  return isMicrosoftAuthority(value) ? (providers.find((provider) => provider.builtIn) ?? null) : null;
}

/** The provider LoginButtonAuthenticationType selects (the Sign In button goes straight to it). */
export function loginButtonProvider(portal, providers = externalProviders(portal)) {
  const value = authenticationSettings(portal).loginButton;
  return value ? resolveProvider(providers, value) : null;
}

/** A stable subject for a local contact's identity at a provider (when the data has none). */
export function presetSubject(provider, contactId) {
  const hex = createHash('sha256')
    .update(`${lower(provider.id)}|${lower(contactId).replace(/[{}]/g, '')}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The documented email claims for contact mapping: email, emails or upn (also as ClaimTypes Email and Upn). */
export function emailClaim(claims) {
  for (const name of ['email', 'emails', 'upn', CLAIM_TYPES.email, CLAIM_TYPES.upn]) {
    const value = Array.isArray(claims?.[name]) ? claims[name][0] : claims?.[name];
    if (typeof value === 'string' && value.includes('@')) return value.trim();
  }
  return null;
}

const DEFAULT_PAIRS = Object.freeze([
  ['firstname', 'given_name'],
  ['lastname', 'family_name'],
  ['emailaddress1', 'email'],
]);

/**
 * Contact fields from claims. A RegistrationClaimsMapping/LoginClaimsMapping value
 * ("firstname=given_name,lastname=family_name") maps text and boolean claims (the platform
 * maps only text and boolean contact attributes); without one, registration fills first
 * name, last name and primary email from `defaultPairs`: given_name, family_name and the email
 * claim, or for ClaimTypes claims (OAuth 2.0, SAML 2.0, WS-Federation) the given name, surname
 * and email claim types (local default). A mapped claim name is the claim type as issued, such
 * as a SAML attribute name. "field = userinfo.claim" reads the UserInfo response (`userinfo`), and is
 * ignored without one (natively only with UseUserInfoEndpointforClaims).
 */
export function contactFieldsFromClaims(
  claims,
  mapping,
  { defaults = true, userinfo = null, defaultPairs = DEFAULT_PAIRS } = {},
) {
  const pairs = chooseLazily(
    () => text(mapping),
    () =>
      String(mapping)
        .split(',')
        .map((pair) => pair.split('=').map((part) => part.trim()))
        .filter(([field, claim]) => /^[a-z_][a-z0-9_]*$/i.test(field ?? '') && claim),
    () =>
      chooseLazily(
        () => defaults,
        () => defaultPairs,
        () => [],
      ),
  );
  const fields = {};
  for (const [field, name] of pairs) {
    const fromUserInfo = /^userinfo\./i.test(name);
    if (fromUserInfo && !userinfo) continue;
    const source = fromUserInfo ? userinfo : claims;
    const claim = fromUserInfo ? name.slice('userinfo.'.length) : name;
    const value = claim === 'email' ? emailClaim(source) : source?.[claim];
    if (typeof value === 'string' && value.trim()) fields[field.toLowerCase()] = value.trim();
    else if (typeof value === 'boolean') fields[field.toLowerCase()] = value;
  }
  return fields;
}
