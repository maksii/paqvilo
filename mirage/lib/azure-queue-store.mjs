// Queue Storage messages in simulator.azureQueues, shared by the flow Queues connector and the local Queue endpoint: one list
// of rows per `<account>/<queue>`. A pop receipt is stored as a digest only.
import { createHash } from 'node:crypto';
import { DataError } from './data-error.mjs';

export const WEEK_SECONDS = 7 * 24 * 60 * 60;
const MAX_MESSAGE = 64 * 1024;
const NEVER = Date.parse('9999-12-31T23:59:59Z'); // how the service dates a message that does not expire
const digest = (value) => createHash('sha256').update(value).digest('hex');

export const liveMessages = (messages, now) => messages.filter((row) => row.expires > now);

/** Whether a receive would change the list now: a message is visible, or an expired one leaves. Reads only. */
export const receivable = (messages, now) => messages.some((row) => row.visible <= now || row.expires <= now);

function checkedText(text) {
  if (Buffer.byteLength(text) > MAX_MESSAGE)
    throw new DataError('A queue message cannot exceed 64 KiB.', 400, 'MessageTooLarge');
  return text;
}
/** ttlSeconds -1 never expires. Returns { row, receipt }; the receipt settles the message without receiving it. */
export function addMessage(messages, { text, ttlSeconds = WEEK_SECONDS, delaySeconds = 0, now, ids }) {
  const receipt = ids.uuid();
  const row = {
    id: ids.uuid(),
    text: checkedText(text),
    inserted: now,
    expires: ttlSeconds === -1 ? NEVER : now + ttlSeconds * 1000,
    visible: now + delaySeconds * 1000,
    receiptDigest: digest(receipt),
  };
  messages.push(row);
  return { row, receipt };
}
/** Hides up to count visible messages and gives each a new receipt: [{ row, receipt }]. */
export function takeMessages(messages, { count, visibilitySeconds, now, ids }) {
  return messages
    .filter((row) => row.visible <= now)
    .slice(0, count)
    .map((row) => {
      const receipt = ids.uuid();
      row.receiptDigest = digest(receipt);
      row.visible = now + visibilitySeconds * 1000;
      row.dequeued = (row.dequeued ?? 0) + 1;
      return { row, receipt };
    });
}
/** The index of a message whose current receipt this is. */
export function heldMessage(messages, id, receipt) {
  const index = messages.findIndex((row) => row.id === id);
  if (index === -1) throw new DataError('Queue message not found.', 404, 'MessageNotFound');
  if (messages[index].receiptDigest !== digest(receipt))
    throw new DataError('A current pop receipt is required.', 400, 'PopReceiptMismatch');
  return index;
}
/** Changes a held message's visibility and, when text is given, its text. Returns its new receipt. */
export function updateMessage(row, { text, visibilitySeconds, now, ids }) {
  const receipt = ids.uuid();
  if (text !== undefined) row.text = checkedText(text);
  row.receiptDigest = digest(receipt);
  row.visible = now + visibilitySeconds * 1000;
  return receipt;
}
