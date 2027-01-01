// What the Dataverse SQL (TDS) endpoint answers to a statement it refuses and to a query that fails, as recorded against a
// live organization (two agreeing runs). The evaluator raises SQL Server's own numbers, which the recorded SQL Server
// cases check; endpointError turns them into the endpoint's two: 40000 for a statement that cannot run, with the reason in
// a JSON object, and 40001 for an error of a running query, as plain text. Both end with a line that names the request and
// one with the time, and so does a refused login (18456).

export function fail(number, message, endpoint) {
  throw { number, message, class: 16, state: 1, ...(endpoint && { endpoint }) }; // NOSONAR: thrown value is part of the error contract
}

// The endpoint writes a zero-width space (U+200B) after the word "statement".
export const unsupportedStatement = (name) => `'${name}' statement\u200B is not supported.`;

const REFUSED = 40000;
const FAILED = 40001;

// SQL Server numbers a running query raises, by its values: arithmetic, conversion, dates, lengths, a second subquery row.
export const RUNTIME_ERRORS = new Set([
  241, 242, 245, 289, 506, 512, 517, 535, 536, 537, 2787, 3623, 3634, 8114, 8115, 8134, 8169, 8730, 9818, 13609,
]);
// Answers that are not about the statement: a timeout, a cancelled query, service protection, a refused sign-in and a
// column security refusal keep their own numbers.
const OWN_NUMBERS = new Set([-2, 3617, 18456, 40501, 50000]);

// The endpoint's own text of a failed conversion, which keeps the value out (recorded for text to int, with both points).
const CONVERSION = /^Conversion failed when converting the (\w+) value '.*' to data type (\w+)\.$/s;
function conversionText(message) {
  const [, from, to] = CONVERSION.exec(message) ?? [];
  if (!from) return message;
  return `Database type value conversion failed; Database exception details: The value '[REDACTED]' of type '${from}' cannot be converted to type '${to}'..`;
}

/**
 * A message with the lines that name its request: { id, sequence, time }. id is one for the connection; sequence counts its
 * requests, the login first; time is a Date, written with seven digits of a second.
 */
export const withRequest = (message, { id, sequence, time }) =>
  `${message}\nRequestId: TDS;${id};${sequence}\nTime: ${time.toISOString().replace('Z', '0000Z')}`;

/**
 * The endpoint's answer to an error of a batch. An error's `endpoint` is the endpoint's own text where it differs from SQL
 * Server's message. `text` is the answer without the JSON and the lines of the request (see withRequest).
 */
export function endpointError(error, request) {
  if (!Number.isInteger(error?.number) || OWN_NUMBERS.has(error.number)) return error;
  const text = error.endpoint ?? conversionText(error.message);
  const failed = RUNTIME_ERRORS.has(error.number);
  const message = withRequest(failed ? text : JSON.stringify({ Message: text }), request);
  return { number: failed ? FAILED : REFUSED, message, state: 1, class: 16, text };
}
