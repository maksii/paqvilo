// What the capture-only `outbox` connector provider records for the chat and mail send actions of the Teams, Office 365
// Outlook, Outlook.com and Mail connectors (connector-runtime.mjs). Parameter keys follow each connector's reference
// (https://learn.microsoft.com/connectors/teams/, /office365/, /outlook/, /sendmail/). Designer exports flatten a
// request object into "<object>/<name>" parameters; a hand-written flow may nest it, and both read the same.
import { DataError } from './data-error.mjs';
import { stringifyExactJson } from './exact-numeric.mjs';

const MAIL_SENDS = ['SendEmailV2', 'SendEmail'];
export const OUTBOX_OPERATIONS = Object.freeze({
  shared_teams: Object.freeze([
    'PostMessageToConversation',
    'PostCardToConversation',
    'ReplyWithMessageToConversation',
    'ReplyWithCardToConversation',
    'PostMessageToSelf',
    'PostMessageToChannelV3',
    'PostMessageToChannelV2',
    'PostMessageToChannel',
    'PostReplyToMessageV2',
    'PostReplyToMessage',
    'PostChannelNotification',
    'PostUserNotification',
    'PostChannelAdaptiveCard',
    'PostUserAdaptiveCard',
  ]),
  shared_office365: Object.freeze([...MAIL_SENDS, 'SharedMailboxSendEmailV2', 'SharedMailboxSendEmail']),
  shared_outlook: Object.freeze(MAIL_SENDS),
  shared_sendmail: Object.freeze(['SendEmailV3', 'SendEmail']),
});
/** The connectors whose every documented action is captured: the Mail connector has no action that reads or waits. */
export const SEND_ONLY_CONNECTORS = new Set(['shared_sendmail']);
const CHANNELS = {
  shared_teams: 'teams',
  shared_office365: 'outlook',
  shared_outlook: 'outlook',
  shared_sendmail: 'email',
};
// The older mail actions send plain text unless "Is HTML" is set; the later ones send HTML.
const PLAIN_BY_DEFAULT = new Set(['SendEmail', 'SharedMailboxSendEmail']);

const isMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// Request objects whose members read as top-level names.
const REQUESTS = new Set(['emailmessage', 'request', 'body', 'postnotificationrequest', 'postadaptivecardrequest']);
const REQUEST_PREFIX = new RegExp(`^(?:${[...REQUESTS].join('|')})/`);

// Parameter names in lower case, without their request object: "emailMessage/To" and { emailMessage: { To } } are "to".
function fieldsOf(parameters) {
  const fields = new Map();
  const add = (map, prefix, depth) => {
    for (const [key, value] of Object.entries(map)) {
      const name = prefix + key.toLowerCase();
      const nested = REQUESTS.has(name) || name.replace(REQUEST_PREFIX, '') === 'recipient';
      if (nested && isMap(value) && depth < 3) add(value, name + '/', depth + 1);
      else fields.set(name.replace(REQUEST_PREFIX, ''), value);
    }
  };
  add(parameters, '', 0);
  return fields;
}

const textOf = (value) => (value == null || typeof value === 'string' ? (value ?? null) : stringifyExactJson(value));
const listOf = (value, separators) =>
  String(value ?? '')
    .split(separators)
    .map((item) => item.trim())
    .filter(Boolean);
const firstOf = (fields, ...names) => names.map((name) => fields.get(name)).find((value) => value != null) ?? null;
// File content as flows pass it: base64 text, or a { $content-type, $content } object.
const attachment = (name, value) => ({
  name: textOf(name),
  contentType: textOf(value?.['$content-type']),
  content: isMap(value) ? value.$content : value,
});
function attachmentsOf(fields) {
  const list = fields.get('attachments');
  if (Array.isArray(list)) return list.map((item) => attachment(item?.Name, item?.ContentBytes));
  const file = fields.get('files');
  return file == null ? [] : [attachment(fields.get('filenames'), file)];
}

const missing = (operationId, what) => {
  throw new DataError(`The ${operationId} action needs ${what}.`, 400, 'ProviderFailed');
};

// A channel post is addressed as "<team id>/<channel id>"; a chat post by its recipients; a note to self by nobody.
function chatRecipients(operationId, fields) {
  if (operationId === 'PostMessageToSelf') return [];
  const channel = textOf(firstOf(fields, 'recipient/channelid', 'channelid'));
  if (channel) {
    const team = textOf(firstOf(fields, 'recipient/groupid', 'groupid'));
    return [team ? `${team}/${channel}` : channel];
  }
  const recipients = listOf(firstOf(fields, 'recipient', 'recipient/to', 'to'), ';');
  return recipients.length ? recipients : missing(operationId, 'a recipient or a channel');
}

function chatMessage(operationId, fields) {
  const body = textOf(firstOf(fields, 'messagebody', 'content', 'body/content', 'body'));
  if (body == null) missing(operationId, 'a message');
  const card = operationId.includes('Card'),
    plain = String(fields.get('contenttype')).toLowerCase() === 'text';
  return {
    from: textOf(fields.get('poster')),
    to: chatRecipients(operationId, fields),
    subject: textOf(fields.get('subject')),
    body,
    bodyType: card || plain ? 'text' : 'html',
  };
}

function mailMessage(connectorId, operationId, fields) {
  // The Mail connector takes "," or ";" between addresses, the Outlook connectors ";".
  const separators = connectorId === 'shared_sendmail' ? /[;,]/ : ';';
  const to = listOf(fields.get('to'), separators);
  if (!to.length) missing(operationId, 'a recipient');
  const subject = textOf(fields.get('subject'));
  if (subject == null) missing(operationId, 'a subject');
  const body = textOf(firstOf(fields, 'body', 'text'));
  if (body == null) missing(operationId, 'a body');
  const html = !PLAIN_BY_DEFAULT.has(operationId) || String(fields.get('ishtml')).toLowerCase() === 'true';
  return {
    from: textOf(firstOf(fields, 'mailboxaddress', 'from')),
    to,
    cc: listOf(fields.get('cc'), separators),
    bcc: listOf(fields.get('bcc'), separators),
    subject,
    body,
    bodyType: html ? 'html' : 'text',
    attachments: attachmentsOf(fields),
  };
}

/** The outbox entry (outbox.mjs capture) of one send action; a missing recipient or message is a 400 action failure. */
export function outboxMessage(connectorId, operationId, parameters) {
  const fields = fieldsOf(parameters ?? {});
  const channel = CHANNELS[connectorId];
  return channel === 'teams'
    ? { channel, ...chatMessage(operationId, fields) }
    : { channel, ...mailMessage(connectorId, operationId, fields) };
}
