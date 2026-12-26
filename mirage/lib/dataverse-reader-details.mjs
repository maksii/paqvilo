import { dataverseScalarCause } from './dataverse-scalar-reader.mjs';
import { DataError } from './data-error.mjs';
import { isExactNumeric } from './exact-numeric.mjs';

// Facts attached only by the Dataverse HTTP decoder; SDK/portal faults retain their own formatting.
const READER = Symbol('DataverseHttpPrimitiveReader');
const PREFIX = 'Error identified in Payload provided by the user for Entity :';
const LINK =
  ', For more information on this error please follow this help link https://go.microsoft.com/fwlink/?linkid=2195293  ---->  InnerException : Microsoft.OData.ODataException: ';
export function attachDataverseReaderDetails(error, value, property, context, expectedType) {
  if (!context || value === null) return error;
  const scalarCause = dataverseScalarCause(value, expectedType, {
    ieee754Compatible: context.ieee754Compatible,
    numericLexeme: context.numberLexemeFor?.(property, value),
  });
  if (scalarCause) {
    Object.defineProperty(error, READER, {
      value: { scalarCause, entitySet: context.method === 'POST' ? context.entitySet : '' },
    });
    return error;
  }
  if (typeof value !== 'object' || isExactNumeric(value)) return error;
  const details = Array.isArray(value) ? { node: 'StartArray' } : { node: 'StartObject', property };
  Object.defineProperty(error, READER, {
    value: { ...details, entitySet: context.method === 'POST' ? context.entitySet : '' },
  });
  return error;
}
export function dataverseReaderMessage(error) {
  const d = error?.[READER];
  if (!d) return null;
  if (d.scalarCause) return PREFIX + `'${d.entitySet ?? ''}'` + LINK + d.scalarCause;
  const where = d.property ? ` for property named '${d.property}'` : '';
  return (
    PREFIX +
    `'${d.entitySet ?? ''}'` +
    LINK +
    `An unexpected '${d.node}' node was found${where} when reading from the JSON reader. A 'PrimitiveValue' node was expected.`
  );
}
export function assertReferenceBody(body, { allowRelative = false } = {}) {
  const value = body['@odata.id'];
  if (value === undefined)
    throw new DataError(
      PREFIX + "''" + LINK + "The required property 'odata.id' for an entity reference link was not found.",
      400,
      'InvalidRequest',
      { innerCode: '0x80048d19' },
    );
  if (!allowRelative && typeof value === 'string' && !/^https?:\/\//i.test(value) && !body['@odata.context'])
    throw new DataError(
      PREFIX +
        "''" +
        LINK +
        `A relative URI value '${value}' was specified in the payload, but the odata.context annotation is missing from the payload. The payload must only contain absolute URIs or the odata.context annotation must be on the payload.`,
      400,
      'InvalidRequest',
      { innerCode: '0x80048d19' },
    );
}
export function assertPropertyBody(body) {
  const key = Object.keys(body).find((name) => name !== 'value' && !name.includes('@'));
  if (key === undefined && Object.hasOwn(body, 'value')) return;
  const detail =
    key === undefined
      ? 'No top-level properties were found. A top-level property or collection in JSON Light must be represented as a JSON object with exactly one property which is not an annotation.'
      : `A top-level property with name '${key}' was found in the payload; however, property and collection payloads must always have a top-level property with name 'value'.`;
  throw new DataError(PREFIX + "''" + LINK + detail, 400, 'InvalidRequest', { innerCode: '0x80048d19' });
}
export function assertDataverseRootBody(body, context) {
  if (!context?.hasJsonBody || !context.recordPayload) return;
  if (body === null || (Array.isArray(body) && body.length === 0))
    throw new DataError(
      PREFIX +
        "''" +
        LINK +
        "An unexpected 'EndOfInput' node was found when reading from the JSON reader. A 'StartObject' node was expected.",
      400,
      'InvalidRequest',
      { innerCode: '0x80048d19' },
    );
}
