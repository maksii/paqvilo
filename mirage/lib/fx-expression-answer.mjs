// What ExecuteFxExpression answers (recorded 2026-12-24, two runs with 41 expressions): the body of a result, and the fault of an
// error value or of a formula that does not check. The fault of a custom API or a low-code plug-in is not recorded and not made
// here.
import { DataError } from './data-error.mjs';
import { ErrorKind, SPAN } from './power-fx-values.mjs';

// The full texts, spaces included.
const OPERAND_EXPECTED =
  'Expected an operand. The formula or expression expects a valid operand. For example, you can add ' +
  "the operand '2' to the expression ' 1 +_' so that the result is '3'. Or, you can add the operand " +
  `"there" to the expression '"Hi "& _ ' so that the result is 'Hi there'.`;
const PLUS_OPERAND =
  'Invalid argument type. Expecting one of the following: Number, Decimal, Text, Boolean, Date, Time, ' +
  'DateTimeNoTimeZone, DateTime, UntypedObject.';
const NOT_SERIALIZED =
  "Type 'Microsoft.PowerFx.Types.ErrorValue' cannot be serialized. Consider marking it with the " +
  'DataContractAttribute attribute, and marking all of its members you want serialized with the ' +
  'DataMemberAttribute attribute.  If the type is a collection, consider marking it with the ' +
  'CollectionDataContractAttribute.  See the Microsoft .NET Framework documentation for other ' +
  'supported types.';

const refused = (message, innerCode, status = 400) => new DataError(message, status, 'InvalidRequest', { innerCode });
const place = (span) => (span ? ` ${span[0]}-${span[1]}` : '');

/** The fault of a formula that does not check: one line (CR LF) for each finding ({ message, span }). */
function uncheckedFormula(findings) {
  const lines = findings.map(({ message, span }) => `Error${place(span)}: ${message}`);
  return refused(`Errors: ${lines.join('\r\n')}`, '0x80040224');
}

/** The parts of a result in the body: a scalar as Value, the properties of a record, nothing for a blank. */
function resultMembers(value) {
  if (value === null || value === undefined) return {};
  if (Array.isArray(value)) throw refused('Invalid attribute type System.Object[]', '0x8004023b', 405);
  const isRecord = typeof value === 'object' && !value.$type;
  return isRecord ? value : { Value: value };
}

// A record without a message: the text of ErrorKind.Validation is recorded, any other kind gives its name.
function messageOf({ Kind, Message }) {
  if (Message != null) return Message;
  if (Kind === ErrorKind.Validation) return 'Record is invalid';
  return Object.keys(ErrorKind).find((name) => ErrorKind[name] === Kind) ?? String(Kind);
}

const UNCHECKED = {
  // Recorded for `1 +`. The second finding names the types that `+` takes, so another formula that ends early does not get it
  // (not recorded); other syntax errors keep Mirage's own text.
  PowerFxSyntaxError({ position, reason }, message, expression) {
    const span = [position, position];
    if (reason !== 'Unexpected end of formula') return [{ message: `${reason}.`, span }];
    const findings = [{ message: OPERAND_EXPECTED, span }];
    if (expression.trimEnd().endsWith('+')) findings.push({ message: PLUS_OPERAND, span });
    return findings;
  },
  PowerFxNameUnknown: ({ span }, message) => [{ message, span }],
  PowerFxFunctionUnsupported: (details, message) => [{ message }],
};

/** The fault for an error of the evaluator; an error of another kind (a refused data source, no engine) is given back. */
function expressionFault(error, expression) {
  const details = error?.details ?? {};
  if (Object.hasOwn(UNCHECKED, error?.code ?? ''))
    return uncheckedFormula(UNCHECKED[error.code](details, error.message, expression));
  if (error?.code !== 'PowerFxError' || !Array.isArray(details.errors)) return error;
  // An error inside the table that is the result (recorded), or inside a record (not recorded).
  if (details.nested) return refused(NOT_SERIALIZED, '0x80040224');
  const errors = details.errors.map((record) => `Error${place(record[SPAN])}: ${messageOf(record)};`).join('');
  return refused(`Expression o/p param \`$\` failed with error ${errors}`, '0x80040265');
}

/** The members of the answer: `powerFx` is the evaluator of canvas-power-fx.mjs, `input` what the message was given. */
export function fxExpressionResult(powerFx, { expression, inputparameters, user }) {
  // A pack's evaluator need not check; it reports a formula it does not take when it evaluates it.
  if (powerFx.source === 'core') {
    const findings = powerFx.checkSync(expression).diagnostics.filter(({ code }) => code !== 'POWERFX_SYNTAX');
    if (findings.length) throw uncheckedFormula(findings);
  }
  let value;
  try {
    ({ value } = powerFx.evaluateSync(expression, {
      values: inputparameters ?? {},
      principal: user?.systemuserid ?? null,
    }));
  } catch (error) {
    throw expressionFault(error, expression);
  }
  return {
    '@odata.type': '#Microsoft.Dynamics.CRM.expando',
    entitylogicalname: '',
    parameters: '{"InputParameter" : [], "OutputParameter" :[]}',
    ...resultMembers(value),
  };
}
