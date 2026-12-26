// Every failure the local Blob, Queue and Table endpoints report, in one table: status, error code and message.
// https://learn.microsoft.com/rest/api/storageservices/status-and-error-codes2 and the Blob, Queue and Table lists below it.
import { ProviderError } from './storage-provider.mjs';

const NOT_MET = 'The condition specified using HTTP conditional header(s) is not met.';
const FAILURES = Object.freeze({
  // Common
  AuthenticationFailed: [
    403,
    'Server failed to authenticate the request. Make sure the value of the Authorization header is formed correctly including the signature.',
  ],
  AuthorizationFailure: [403, 'This request is not authorized to perform this operation.'],
  AuthorizationPermissionMismatch: [
    403,
    'This request is not authorized to perform this operation using this permission.',
  ],
  AuthorizationServiceMismatch: [403, 'This request is not authorized to perform this operation using this service.'],
  AuthorizationResourceTypeMismatch: [
    403,
    'This request is not authorized to perform this operation using this resource type.',
  ],
  AuthorizationProtocolMismatch: [403, 'This request is not authorized to perform this operation using this protocol.'],
  AuthorizationSourceIPMismatch: [
    403,
    'This request is not authorized to perform this operation using this source IP.',
  ],
  NoAuthenticationInformation: [
    401,
    'Server failed to authenticate the request. Please refer to the information in the www-authenticate header.',
  ],
  ConditionNotMet: [412, NOT_MET],
  NotModified: [304, NOT_MET, 'ConditionNotMet'],
  InvalidHeaderValue: [400, 'The value for one of the HTTP headers is not in the correct format.'],
  InvalidRequest: [400, 'The specified resource name contains invalid characters.', 'InvalidResourceName'], // a connector's own check
  InvalidInput: [400, 'One of the request inputs is not valid.'],
  InvalidMetadata: [400, 'The metadata specified is invalid. It has characters that are not permitted.'],
  InvalidQueryParameterValue: [400, 'Value for one of the query parameters specified in the request URI is invalid.'],
  InvalidRange: [416, 'The range specified is invalid for the current size of the resource.'],
  InvalidResourceName: [400, 'The specified resource name contains invalid characters.'],
  InvalidUri: [400, 'The requested URI does not represent any resource on the server.'],
  InvalidXmlDocument: [400, 'XML specified is not syntactically valid.'],
  Md5Mismatch: [
    400,
    'The MD5 value specified in the request did not match with the MD5 value calculated by the server.',
  ],
  MissingRequiredHeader: [400, 'An HTTP header that is mandatory for this request is not specified.'],
  NotImplemented: [501, 'The requested operation is not implemented on the local endpoint.'],
  OutOfRangeQueryParameterValue: [
    400,
    'One of the query parameters specified in the request URI is outside the permissible range.',
  ],
  RequestBodyTooLarge: [413, 'The request body is too large and exceeds the maximum permissible limit.'],
  ResourceNotFound: [404, 'The specified resource does not exist.'],
  InternalError: [500, 'The server encountered an internal error. Please retry the request.'],
  // Blob
  BlobAlreadyExists: [409, 'The specified blob already exists.'],
  BlobNotFound: [404, 'The specified blob does not exist.'],
  ContainerAlreadyExists: [409, 'The specified container already exists.'],
  ContainerNotFound: [404, 'The specified container does not exist.'],
  InvalidBlockId: [400, 'The specified block ID is invalid. The block ID must be Base64-encoded.'],
  InvalidBlockList: [400, 'The specified block list is invalid.'],
  TagsTooLarge: [400, 'The tags specified exceed the maximum permissible limit.'],
  InvalidTag: [400, 'The tags specified are invalid. They contain characters that are not permitted.'],
  // Queue
  InvalidVisibilityTimeout: [400, 'The visibility timeout value is invalid.', 'OutOfRangeQueryParameterValue'],
  MessageNotFound: [404, 'The specified message does not exist.'],
  MessageTooLarge: [
    413,
    'The request body is too large and exceeds the maximum permissible limit.',
    'RequestBodyTooLarge',
  ],
  PopReceiptMismatch: [400, 'The specified pop receipt did not match the pop receipt for a dequeued message.'],
  QueueAlreadyExists: [409, 'The specified queue already exists.'],
  QueueNotFound: [404, 'The specified queue does not exist.'],
  // Table
  CommandsInBatchActOnDifferentPartitions: [400, 'All commands in a batch must operate on same entity group.'],
  EntityAlreadyExists: [409, 'The specified entity already exists.'],
  EntityTooLarge: [400, 'The entity is larger than the maximum size permitted.'],
  InvalidDuplicateRow: [
    400,
    'The batch request contains multiple changes with same row key. An entity can appear only once in a batch request.',
  ],
  PropertiesNeedValue: [400, 'The values are not specified for all properties in the entity.'],
  OutOfRangeInput: [400, 'One of the request inputs is out of range.'],
  PropertyNameTooLong: [400, 'The property name exceeds the maximum allowed length.'],
  PropertyValueTooLarge: [400, 'The property value exceeds the maximum allowed size (64KB).'],
  PropertyNameInvalid: [400, 'The property name is invalid.'],
  TableAlreadyExists: [409, 'The table specified already exists.'],
  TableNotFound: [404, 'The table specified does not exist.'],
  UpdateConditionNotSatisfied: [412, 'The update condition specified in the request was not satisfied.'],
});
// Storage provider failures (storage-provider.mjs). A caller maps NotFound and Conflict itself: they depend on the resource.
const PROVIDER = Object.freeze({
  PreconditionFailed: 'ConditionNotMet',
  Conflict: 'BlobAlreadyExists',
  NotFound: 'BlobNotFound',
  InvalidRange: 'InvalidRange',
  TooLarge: 'RequestBodyTooLarge',
  InvalidKey: 'InvalidResourceName',
});

export class AzureStorageError extends Error {
  /** code: a key of the table above; detail: a sentence without secrets that replaces its message; headers: for the reply. */
  constructor(code, detail, headers) {
    super(detail ?? FAILURES[code][1]);
    this.name = 'AzureStorageError';
    this.code = code;
    this.headers = headers;
  }
}

/**
 * { status, code, message, elements } for any error; one that is not in the table keeps its detail out of the reply.
 * elements: what the XML body of a Blob or Queue error says beside the code and the message, by element name.
 */
export function storageFailureOf(error) {
  const code = error instanceof ProviderError ? PROVIDER[error.code] : error?.code;
  if (!Object.hasOwn(FAILURES, code ?? ''))
    return { status: 500, code: 'InternalError', message: FAILURES.InternalError[1] };
  const [status, message, wireCode = code] = FAILURES[code];
  if (!(error instanceof AzureStorageError)) return { status, code: wireCode, message };
  return { status, code: wireCode, message: error.message, elements: error.elements };
}
