// The OpenAPI document of the administration API (GET /_sim/api/openapi.json and /_sim/openapi.json), built from the
// route registry (admin-routes.mjs).
import { needsToken, queryParameters } from './admin-routes.mjs';

const BASE = '/_sim/api';
// The methods an OpenAPI path item can describe; a route that accepts any method lists the usual ones.
const ANY_METHOD = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const JSON_TYPE = 'application/json';

const openApiPath = (path) => BASE + path.replaceAll('+}', '}');
const operationId = (method, path) =>
  method.toLowerCase() +
  path
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join('');
const answer = (description, type = JSON_TYPE) => ({ description, content: { [type]: { schema: {} } } });
const refusal = (name) => ({ $ref: `#/components/responses/${name}` });

function successAnswer(status, operation) {
  if (status === '204') return { description: 'Done; no body.' };
  return status >= '400' ? errorAnswer(operation.summary + '.') : answer('The answer.', operation.type);
}

function responses(route, method, operation) {
  const status = String(operation.status ?? 200);
  return {
    // A route that exists only to refuse (501) documents its refusal, with the body every refusal has.
    [status]: successAnswer(status, operation),
    400: refusal('InvalidRequest'),
    ...(needsToken(method, operation) ? { 403: refusal('Forbidden') } : {}),
    ...(route.parameters.length ? { 404: refusal('NotFound') } : {}),
    ...(operation.body ? { 415: refusal('UnsupportedMediaType') } : {}),
    default: refusal('Error'),
  };
}

function describeOperation(route, method, operation) {
  const parameters = [
    ...route.parameters.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
    ...queryParameters(operation).map(({ name, type, description }) => ({
      name,
      in: 'query',
      ...(description ? { description } : {}),
      schema: { type },
    })),
  ];
  return {
    operationId: operationId(method, route.path),
    summary: operation.summary,
    tags: [route.path.split('/')[1]],
    ...(parameters.length ? { parameters } : {}),
    ...(operation.body
      ? { requestBody: { required: true, content: { [JSON_TYPE]: { schema: { type: 'object' } } } } }
      : {}),
    responses: responses(route, method, operation),
    // An empty list says that the operation needs no token; a missing one leaves the reader guessing.
    security: needsToken(method, operation) ? [{ administrationToken: [] }] : [],
  };
}

function pathItem(route) {
  return Object.fromEntries(
    Object.entries(route.methods).flatMap(([method, operation]) =>
      (method === '*' ? ANY_METHOD : [method]).map((name) => [
        name.toLowerCase(),
        describeOperation(route, name, operation),
      ]),
    ),
  );
}

const errorAnswer = (description) => ({
  description,
  content: { [JSON_TYPE]: { schema: { $ref: '#/components/schemas/Error' } } },
});

/** The OpenAPI 3.1 document of the given routes (hostRoutes). */
export function openApiDocument(routes, { version, host }) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Paqvilo Mirage administration API',
      version,
      license: { name: 'AGPL-3.0-only', identifier: 'AGPL-3.0-only' },
      description: `Local administration of a running Mirage (${host} host). GET routes also answer HEAD.`,
    },
    servers: [{ url: '/' }],
    paths: Object.fromEntries(routes.map((route) => [openApiPath(route.path), pathItem(route)])),
    components: {
      securitySchemes: {
        administrationToken: {
          type: 'apiKey',
          in: 'header',
          name: 'x-sim-csrf',
          description: '`csrf` of GET /_sim/api/status.',
        },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', description: 'PascalCase error code.' },
                message: { type: 'string' },
                parameter: { type: 'string', description: 'The refused query parameter or body field.' },
              },
            },
          },
        },
      },
      responses: {
        InvalidRequest: errorAnswer('The request is not valid.'),
        Forbidden: errorAnswer('The administration token is missing or wrong, or the change is not allowed.'),
        NotFound: errorAnswer('Nothing has this name.'),
        UnsupportedMediaType: errorAnswer('The body is not application/json.'),
        Error: errorAnswer('Any other refusal or failure.'),
      },
    },
  };
}
