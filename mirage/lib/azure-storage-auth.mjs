// Request authorization of the local Blob, Queue and Table endpoints: Shared Key, Shared Key Lite and shared access
// signatures (account and service SAS), always checked against the endpoint's key.
// https://learn.microsoft.com/rest/api/storageservices/authorize-with-shared-key
// https://learn.microsoft.com/rest/api/storageservices/create-account-sas and .../create-service-sas
import { createHmac, timingSafeEqual } from 'node:crypto';
import { AzureStorageError } from './azure-storage-errors.mjs';
import { sharedKeyStringToSign } from './storage-azurite.mjs';

const MAX_SKEW_MS = 15 * 60_000;
// Older SAS versions are not accepted. The Tables client still signs with a 2019 version.
const MIN_SAS_VERSION = '2018-11-09';
// The string-to-sign of an account and of a blob SAS gained the encryption scope in this version.
const ENCRYPTION_SCOPE_VERSION = '2020-12-06';
const refuse = (code, detail) => new AzureStorageError(code, detail);

function verify(key, text, signature) {
  const expected = createHmac('sha256', key).update(text, 'utf8').digest();
  const given = Buffer.from(String(signature), 'base64');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw refuse('AuthenticationFailed');
}

// Shared Key for Table signs fewer fields than Blob and Queue, and Shared Key Lite fewer still.
function tableStringToSign({ request, account, lite }) {
  const { method, headers, url } = request;
  const comp = url.searchParams.get('comp');
  const resource = `/${account}${url.pathname}` + (comp === null ? '' : `?comp=${comp}`);
  const date = headers['x-ms-date'] ?? headers.date ?? '';
  if (lite) return `${date}\n${resource}`;
  return [method, headers['content-md5'] ?? '', headers['content-type'] ?? '', date, resource].join('\n');
}

function sharedKey({ request, service, account, key, header }) {
  const [, scheme, name, signature] = /^(SharedKey|SharedKeyLite) ([a-z0-9]+):(\S+)$/.exec(header) ?? [];
  if (!scheme || name !== account) throw refuse('AuthenticationFailed');
  const date = Date.parse(request.headers['x-ms-date'] ?? request.headers.date ?? '');
  if (Number.isNaN(date) || Math.abs(Date.now() - date) > MAX_SKEW_MS)
    throw refuse(
      'AuthenticationFailed',
      'The request date header is missing or more than 15 minutes away from the server time.',
    );
  const lite = scheme === 'SharedKeyLite';
  if (service !== 'table' && lite) throw refuse('AuthenticationFailed', 'Use SharedKey with this service.');
  const text =
    service === 'table'
      ? tableStringToSign({ request, account, lite })
      : sharedKeyStringToSign({ ...request, url: request.url.href, accountName: account });
  verify(key, text, signature);
}

// A SAS time is a date or an ISO time without fractions.
const sasTime = (text) => (text ? Date.parse(text) : null);
const ipNumber = (text) => text.split('.').reduce((sum, item) => sum * 256 + Number(item), 0);
function checkValidity(field, now) {
  const start = sasTime(field('st')),
    end = sasTime(field('se'));
  if (field('si')) throw refuse('NotImplemented', 'Stored access policies are not simulated.');
  // Each test must hold, so a time that cannot be read refuses.
  const started = start === null || now >= start - MAX_SKEW_MS,
    running = end !== null && now < end;
  if (!started || !running)
    throw refuse('AuthenticationFailed', 'The signature is not valid in the specified time frame.');
  if (field('spr') && !field('spr').split(',').includes('http')) throw refuse('AuthorizationProtocolMismatch');
  const [from, to = from] = field('sip').split('-');
  const caller = ipNumber('127.0.0.1');
  if (from && !(ipNumber(from) <= caller && caller <= ipNumber(to))) throw refuse('AuthorizationSourceIPMismatch');
}

const SERVICES = { blob: 'b', queue: 'q', table: 't' };
function accountSas({ field, service, account, key, access, now }) {
  const names = ['sp', 'ss', 'srt', 'st', 'se', 'sip', 'spr', 'sv'];
  if (field('sv') >= ENCRYPTION_SCOPE_VERSION) names.push('ses');
  verify(key, `${[account, ...names.map((name) => field(name))].join('\n')}\n`, field('sig'));
  checkValidity(field, now);
  if (!field('ss').includes(SERVICES[service])) throw refuse('AuthorizationServiceMismatch');
  if (!field('srt').includes(access.type)) throw refuse('AuthorizationResourceTypeMismatch');
}

// Each returns the rest of a service SAS's string-to-sign: [canonical resource, ...fields after the version].
const SIGNED = {
  blob({ field, account, access: { container, blob, permission } }) {
    const kind = field('sr');
    if (container === undefined || (kind !== 'b' && kind !== 'c')) throw refuse('AuthenticationFailed');
    if (field('sv') < ENCRYPTION_SCOPE_VERSION)
      throw refuse('AuthenticationFailed', 'A blob SAS needs version 2020-12-06 or later.');
    // A blob signature names the blob; a container signature covers every blob in it.
    // Of the operations on the container itself, a container signature grants listing and finding by tags.
    if (blob === undefined && (kind === 'b' || !/^[lf]$/.test(permission)))
      throw refuse('AuthorizationResourceTypeMismatch');
    const resource = `/blob/${account}/${container}` + (kind === 'b' ? `/${blob}` : '');
    return [resource, kind, '', ...['ses', 'rscc', 'rscd', 'rsce', 'rscl', 'rsct'].map((name) => field(name))];
  },
  queue: ({ account, access }) => [`/queue/${account}/${access.queue}`],
  table({ field, account, access }) {
    const range = ['spk', 'srk', 'epk', 'erk'].map((name) => field(name)),
      table = String(access.table).toLowerCase();
    if (field('tn').toLowerCase() !== table) throw refuse('AuthenticationFailed');
    if (range.some(Boolean)) throw refuse('NotImplemented', 'A table SAS with a key range is not simulated.');
    return [`/table/${account}/${table}`, ...range];
  },
};
function serviceSas({ field, service, account, key, access, now }) {
  const [resource, ...rest] = SIGNED[service]({ field, account, access });
  const text = [
    ...['sp', 'st', 'se'].map((name) => field(name)),
    resource,
    ...['si', 'sip', 'spr', 'sv'].map((name) => field(name)),
    ...rest,
  ];
  verify(key, text.join('\n'), field('sig'));
  checkValidity(field, now);
}

/**
 * Authorizes a request or throws. Returns the permission letters of a shared access signature, or null for the account key,
 * which grants everything. access: { type: 's' | 'c' | 'o', permission: letters of which one is enough, and the
 * container, blob, queue or table it names }. now: the time a shared access signature is checked at, in epoch milliseconds;
 * the date of a Shared Key request is one that the client's computer just wrote, so it is checked against the computer's.
 */
export function authorizeStorage({ request, service, account, key, access, now }) {
  const header = request.headers.authorization;
  if (header) {
    sharedKey({ request, service, account, key, header });
    return null;
  }
  const query = request.url.searchParams;
  if (!query.has('sig')) throw refuse('NoAuthenticationInformation');
  const field = (name) => query.get(name) ?? '';
  if (field('sv') < MIN_SAS_VERSION || query.has('skoid'))
    throw refuse('AuthenticationFailed', 'The SAS version or kind is not accepted by the local endpoint.');
  (query.has('ss') ? accountSas : serviceSas)({ field, service, account, key, access, now });
  if (![...access.permission].some((letter) => field('sp').includes(letter)))
    throw refuse('AuthorizationPermissionMismatch');
  return field('sp');
}
