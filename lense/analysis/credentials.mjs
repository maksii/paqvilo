// What makes a text of an export a literal credential: the name that it stands under, or its own form. The rules for
// environment variables, deployment settings and flows share it. An answer names the form and never holds the value.
import { namesQueryCredential } from '../../mirage/lib/audit-log.mjs';
import { CONNECTION_SECRETS, looksGenerated } from '../../mirage/lib/companion-redaction.mjs';

/** A name as its words in lower case, split at a change of case, a digit and any other character: `_client_secret_`. */
const wordsOf = (name) =>
  `_${name
    .replaceAll(/([a-z])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, '$1$2_')
    .toLowerCase()
    .replaceAll(/[^a-z]+/g, '_')}_`;
// The names of a literal credential. Each ends with its word, so x_Secretariat is none, and can start in a joined one, as
// x_clientsecret does. A key needs the word before it and a token must come last: x_TranslationKey and x_TokenLifetime name
// no credential. "sec" is short for secret only behind an application or client and as the last word: x_TimeoutSec is a
// time. This is for a finding to review only. What a capture keeps as text has a stricter rule of its own
// (mirage/lib/companion-redaction.mjs), which takes a doubtful name for a secret.
const CREDENTIAL_WORDS = [
  'secrets?(?:_?value|_?key)?_',
  '(?:api|app|application|client)_?sec_$',
  'pass_?(?:words?|phrases?|codes?)_',
  '(?:passwd|pwd)_',
  'connection_?strings?_',
  '(?:access|account|admin|api|app|application|encryption|functions?|hmac|host|master|private|shared|signing|storage|subscription)_?keys?_',
  '_sas_?keys?_',
  '_sas_$',
  'access_token_',
  'token_(?:value_)?$',
];
const CREDENTIAL_NAME = new RegExp(CREDENTIAL_WORDS.join('|'));
/** Whether the words of a name say that it holds a credential. */
export const namesCredential = (name) => CREDENTIAL_NAME.test(wordsOf(name));

/** Whether one word is written as a name is: letters in capitals, in lower case or in humps, with few and short numbers. */
function isNameWord(word) {
  if (word.length > 60 || !/^[\p{L}\d]+$/u.test(word)) return false;
  const numbers = word.match(/\d+/g) ?? [];
  const humps = word.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?[\p{Ll}\p{Lo}]+/gu) ?? [];
  const letters = word.replaceAll(/\d/g, '').length;
  if (numbers.length > 2 || numbers.some((number) => number.length > 4) || !humps.length) return false;
  if (humps.length === 1) return letters <= 30;
  // The humps of a long random text are short ones throughout; those of a long name are words.
  return letters >= humps.length * (letters > 20 ? 3.5 : 2.5);
}
/** Whether a text reads as a name (API_KEY, ordersApiKey2, your key) and not as a random text or one with symbols. */
function readsAsName(text) {
  const words = text.split(/[\s_.:/-]+/).filter((word) => word && !/^\d{1,4}$/.test(word));
  return words.length > 0 && words.every(isNameWord);
}

const isGeneratedWord = (word) => (looksGenerated(word) && !readsAsName(word)) || /^[\da-f]{32,}$/i.test(word);
/** A source-authored name as a finding shows it: short, on one line, and never a text that is itself a credential. */
export function shownName(name) {
  const text = String(name);
  if (credentialForm(text) || text.split(/[^\w+/=~-]+/).some(isGeneratedWord)) return '<key>';
  return text.replaceAll(/\p{Cc}+/gu, ' ').slice(0, 80);
}

// The address of a secret on the domains of Key Vault: Azure, Azure operated by 21Vianet and Azure US Government
// (https://learn.microsoft.com/azure/key-vault/general/about-keys-secrets-certificates#dns-suffixes-for-object-identifiers).
const VAULT_SECRET =
  /^https:\/\/[a-z\d-]{1,63}\.vault\.(?:azure\.net|azure\.cn|usgovcloudapi\.net)(?::443)?\/secrets\/[a-z\d-]{1,127}(?:\/[a-z\d]{0,64})?$/i;
// https://learn.microsoft.com/azure/app-service/app-service-key-vault-references
const VAULT_REFERENCE = /^@Microsoft\.KeyVault\(([^()]{1,400})\)$/i;
const VAULT_NAMES = /^VaultName=[a-z\d-]{1,63};SecretName=[a-z\d-]{1,127}(?:;SecretVersion=[a-z\d]{0,64})?$/i;
/** Whether a text is the address of a Key Vault secret or the reference of an app setting to one. */
export function isVaultReference(value) {
  const text = value.trim();
  const reference = VAULT_REFERENCE.exec(text)?.[1];
  if (reference === undefined) return VAULT_SECRET.test(text);
  return VAULT_NAMES.test(reference) || (/^SecretUri=/i.test(reference) && VAULT_SECRET.test(reference.slice(10)));
}

// The marks that a deployment or a run replaces, and those around a whole text that a person has to fill in. Each holds a name.
const MARKS = [
  /\$\{([^{}]{1,100})\}/,
  /\{\{([^{}]{1,100})\}\}/,
  /\$\(([^()]{1,100})\)/,
  /#\{([^{}]{1,100})\}#?/,
  /%([^%]{1,100})%/,
  /@\{?(?:parameters|environmentvariables)\('([^'()]{1,100})'\)\}?/i,
];
const WHOLE_MARKS = [
  /^<([^<>]{1,100})>$/,
  /^\[([^[\]]{1,100})\]$/,
  /^\{([^{}]{1,100})\}$/,
  /^__(.{1,100})__$/,
  /^\$env:(.{1,100})$/i,
];
/** The names in the marks of a text, and the text beside the marks. */
function splitMarks(text) {
  const names = [];
  let beside = [text];
  for (const mark of MARKS)
    beside = beside.flatMap((piece) => {
      // A split keeps the name of each mark between the pieces beside it.
      const parts = piece.split(mark);
      for (let index = 1; index < parts.length; index += 2) names.push(parts[index]);
      return parts.filter((_, index) => index % 2 === 0);
    });
  return { names, rest: beside.join(' ').trim() };
}
function isPlaceholder(text) {
  if (/^\{\d{1,2}\}$/.test(text)) return true;
  const whole = WHOLE_MARKS.map((form) => form.exec(text)?.[1]).find((name) => name !== undefined);
  if (whole !== undefined) return readsAsName(whole);
  const { names, rest } = splitMarks(text);
  if (!names.length || !names.every(readsAsName)) return false;
  // What stands beside the marks is text of its own: a part of a key there is a literal.
  return !/[^\s_.:/-]/.test(rest) || readsAsName(rest);
}
const MASKED = /^([*•.#?_x-])\1{2,}$/i;
const FLAG = /^(?:true|false|yes|no|none|null|0|1)$/i;
/** Whether a text stands for a credential without being one: a placeholder, a masked value, a switch or a vault reference. */
function standsForCredential(value) {
  const text = value.trim();
  return FLAG.test(text) || MASKED.test(text) || isPlaceholder(text) || isVaultReference(text);
}

// The start of an expression, which a text can be cut off from at its first quote.
const COMPUTED = /^@(?:\{|[a-z]{1,40}\()/i;
const isLiteral = (text) => Boolean(text) && !COMPUTED.test(text) && !standsForCredential(text);

// The form of a generated key. It decides wherever a name alone says too little: for members, name and value pairs and the
// parameters of a query.
const GUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
// These say where a list goes on.
const PAGING_TOKEN = /(?:page|continuation|skip|delta)[_-]?token$/i;
/** Whether a name means a token that gives access. A GUID is a credential there, and an ID under names such as key and code. */
const namesToken = (name) => /token$/i.test(name) && !PAGING_TOKEN.test(name);
const HEX_KEY = /^(?=.*\d)(?=.*[a-f])[\da-f]{32,}$/i;
const DATE = /(?<![a-z\d])(?:19|20)\d{6}(?:T\d{4,6}Z?)?(?![a-z\d])/gi;
/** A text without the percent encoding of an address, which can be there twice. */
function decoded(text) {
  try {
    return decodeURIComponent(decodeURIComponent(text));
  } catch {
    return text;
  }
}
/**
 * Whether a text has the form of a generated key: 32 or more hexadecimal digits, or at least `shortest` characters of base64
 * or a token with capitals, small letters and digits that are no name or date. For a GUID the `name` that it stands under
 * decides.
 */
function hasKeyForm(name, value, shortest) {
  const text = decoded(value.trim());
  if (GUID.test(text)) return namesToken(name);
  if (HEX_KEY.test(text)) return true;
  return (
    text.length >= shortest &&
    /^[\w+/.~-]+={0,2}$/.test(text) &&
    [/[a-z]/, /[A-Z]/, /\d/].every((kind) => kind.test(text)) &&
    !readsAsName(text.replaceAll(DATE, ''))
  );
}

// "code" and "key" are also names of ordinary parameters, such as a country: only a long value is a key.
const SHORTEST_KEY = 8;
const SHORTEST_CODE = 20;
const PLAIN_WORDS = /^[a-z]+(?:[_-][a-z]+)*$/i;
// These parameters have ordinary values too (a status, a page), so the value has to have the form of a key. Others, such as
// password and api-key, have no other use.
const ORDINARY_PARAMETER = /^(?:code|key|sig|signature|invitation(?:code)?)$|token$/i;
/** Whether the query parameter `name` carries a credential itself. */
export function isQueryCredential(name, value) {
  const shortest = /code$|^key$/i.test(name) ? SHORTEST_CODE : SHORTEST_KEY;
  if (ORDINARY_PARAMETER.test(name)) return hasKeyForm(name, value, shortest);
  if (!namesQueryCredential(name) && !namesCredential(name)) return false;
  return value.length >= shortest && isLiteral(value) && !PLAIN_WORDS.test(value);
}

function parameterForm(name) {
  if (/^sig/i.test(name)) return 'a signature';
  return /token/i.test(name) ? 'a token' : 'a key';
}

/** The password in the authority of an address, or ''. */
function addressPassword(word) {
  const start = word.indexOf('://');
  if (start < 0) return '';
  const authority = word.slice(start + 3).split(/[/?#]/, 1)[0];
  const at = authority.lastIndexOf('@');
  const colon = authority.indexOf(':');
  return colon >= 0 && colon < at ? authority.slice(colon + 1, at) : '';
}

const QUERY_PARAMETER = /[?&#;]([^=&#;?]+)=([^&#;]*)/g;
function addressForm(word) {
  if (isLiteral(addressPassword(word))) return 'an address with a password';
  for (const [, name, value] of word.matchAll(QUERY_PARAMETER))
    if (isQueryCredential(name, value))
      return `${word.includes('://') ? 'an address' : 'a query'} with ${parameterForm(name)}`;
  return null;
}

const isWebToken = (word) =>
  word.split(/[^\w.-]+/).some((text) => {
    const parts = text.split('.');
    return text.startsWith('eyJ') && parts.length >= 3 && parts.slice(0, 3).every((part) => part.length >= 10);
  });

/** Whether a word is the encoded user name and password of basic authentication. */
function isBasicCredential(word) {
  if (word.length < 8 || !/^[a-z\d+/]+={0,2}$/i.test(word)) return false;
  const text = Buffer.from(word, 'base64').toString('utf8');
  return text.includes(':') && /^[\x20-\x7e]+$/.test(text);
}

function schemeForm(scheme, word) {
  if (/^bearer$/i.test(scheme) && /^[\w.~+/=-]{16,}$/.test(word) && /\d/.test(word)) return 'a bearer credential';
  return /^basic$/i.test(scheme) && isBasicCredential(word) ? 'a basic credential' : null;
}

const CONNECTION_KEYS = new Set([...CONNECTION_SECRETS, 'ClientSecret'].map((name) => name.toLowerCase()));
/** Whether a text has a part such as AccountKey=… with a literal value, as a connection string does. */
const holdsConnectionSecret = (text) =>
  text.split(/[;"'\r\n]/).some((part) => {
    const separator = part.indexOf('=');
    const key = part.slice(0, Math.max(separator, 0)).trim().toLowerCase();
    return CONNECTION_KEYS.has(key) && isLiteral(part.slice(separator + 1).trim());
  });

const CREDENTIAL_MEMBER = /^(?:authorization|password|clientsecret|client_secret|access_token|apikey|api-key)$/i;
// A member that says what a credential is called or where it is, such as secretName, and one that describes its parent.
const ABOUT_CREDENTIAL = /(?:names?|ids?|ur[il]s?|types?)$/i;
const DESCRIBES = /^(?:type|name|title|description|format|pattern|id|\$ref|x-ms-.*)$/i;
// These names are ordinary too (a country code, a sort key), so the value has to have the form of a generated key. Keys and
// signatures of Azure have 43 characters or more; beside an address a shorter text is enough.
const ORDINARY_MEMBER = /^(?:code|key|sig|signature)$/i;
const GENERATED_LENGTH = 32;
const GENERATED_LENGTH_BESIDE_ADDRESS = 20;
const ADDRESS_MEMBER = /(?:ur[il]|endpoint|host)$/i;
const hasAddress = (owner) =>
  Object.entries(owner).some(
    ([name, value]) => ADDRESS_MEMBER.test(name) && typeof value === 'string' && /:\/\/|\w\.\w/.test(value),
  );
function isKeyByForm(owner, name, value) {
  if (!(ORDINARY_MEMBER.test(name) || PAGING_TOKEN.test(name)) || typeof value !== 'string') return false;
  return hasKeyForm(name, value, hasAddress(owner) ? GENERATED_LENGTH_BESIDE_ADDRESS : GENERATED_LENGTH);
}

/** Whether the name of a member says that it holds a credential; a connector writes the path before it: body/password. */
export const isCredentialMember = (key) => CREDENTIAL_MEMBER.test(String(key).split('/').at(-1));
/**
 * Whether a member of `owner` holds a credential: by its own name or the name beside it (`{ name: 'apiKey', value }`), by
 * the form of its value when that name is one such as `code`, or, with `inherited`, because its parent does.
 */
export function holdsCredential(owner, key, inherited) {
  if (Array.isArray(owner)) return inherited;
  const beside = /^value$/i.test(key) ? (owner.name ?? owner.key) : undefined;
  const own = String(key).split('/').at(-1);
  const names = [own, ...(typeof beside === 'string' ? [beside] : [])];
  if (names.some((name) => isKeyByForm(owner, name, owner[key]))) return true;
  const isNamed = (name) => namesCredential(name) && !ABOUT_CREDENTIAL.test(name) && !PAGING_TOKEN.test(name);
  if (names.some((name) => isCredentialMember(name) || isNamed(name))) return true;
  // A pair such as { key: 'x-api-key', value } has the name of the credential in its key.
  return inherited && !DESCRIBES.test(key) && !(/^key$/i.test(key) && Object.hasOwn(owner, 'value'));
}

/** Every string below a value read from JSON, the last one first, and whether a name above it says that it is a credential. */
function* jsonStrings(root) {
  const pending = [{ value: root, named: false }];
  while (pending.length) {
    const { value, named } = pending.pop();
    if (typeof value === 'string') yield { text: value, named };
    if (value === null || typeof value !== 'object') continue;
    for (const [key, member] of Object.entries(value))
      pending.push({ value: member, named: holdsCredential(value, key, named) });
  }
}

// JSON can hold JSON as text again.
const TEXT_DEPTH = 3;
/** The form of the first credential in a text that is a JSON object or list. */
function jsonForm(source, depth) {
  if (depth >= TEXT_DEPTH || !/^\s*[[{]/.test(source)) return null;
  let value;
  try {
    value = JSON.parse(source);
  } catch {
    return null;
  }
  for (const { text, named } of jsonStrings(value)) {
    const form = formOf(text, depth + 1);
    if (form) return form;
    if (named && isLiteral(text.trim())) return 'JSON with a literal credential';
  }
  return null;
}

function formOf(text, depth) {
  if (/-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----/.test(text)) return 'a private key';
  if (holdsConnectionSecret(text)) return 'a connection string with a key or password';
  const words = text.split(/[\s"'<>\\]+/);
  for (const [index, word] of words.entries()) {
    const form =
      addressForm(word) ?? (isWebToken(word) ? 'a JSON Web Token' : schemeForm(words[index - 1] ?? '', word));
    if (form) return form;
  }
  return jsonForm(text, depth);
}

/** The form that makes a text a credential whatever its name is, in words without any part of the text; null without one. */
export const credentialForm = (text) => formOf(text, 0);

/** credentialForm, else the words for a literal where the name already says that it is a credential. */
export const literalCredential = (text, named) =>
  credentialForm(text) ?? (named && text.trim() && !standsForCredential(text) ? 'a literal credential' : null);
