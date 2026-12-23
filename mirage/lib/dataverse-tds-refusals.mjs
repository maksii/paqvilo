// What the Dataverse SQL (TDS) endpoint answers to a statement it refuses and to a query that fails, as recorded against a
// live organization (two agreeing runs). The evaluator raises SQL Server's own numbers, which the recorded SQL Server
// cases check; endpointError turns them into the endpoint's two: 40000 for a statement that cannot run, with the reason in
// a JSON object, and 40001 for an error of a running query, as plain text.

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
 * The endpoint's answer to an error of a batch. An error's `endpoint` is the endpoint's own text where it differs from SQL
 * Server's message. request: { id, sequence, time } names the request in a refusal.
 */
export function endpointError(error, { id, sequence, time }) {
  if (!Number.isInteger(error?.number) || OWN_NUMBERS.has(error.number)) return error;
  const text = error.endpoint ?? conversionText(error.message);
  if (RUNTIME_ERRORS.has(error.number)) return { number: FAILED, message: text, state: 1, class: 16, text };
  const message = `${JSON.stringify({ Message: text })}\nRequestId: TDS;${id};${sequence}\nTime: ${time}`;
  return { number: REFUSED, message, state: 1, class: 16, text };
}
