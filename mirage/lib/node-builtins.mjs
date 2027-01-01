// node:http and node:dns without their cost in a process that never uses them.
//
// `import http from 'node:http'` builds the ES module view of the builtin, which reads every export of it. Three of them
// (WebSocket, CloseEvent, MessageEvent) are getters that load Node's fetch implementation: about 95 builtin modules for
// a process that may never fetch. The builtin read as CommonJS reads none of them, and it is the same object, so
// what a caller sets or replaces on it is seen by both.
//
// node:dns is used here only as the default of an injectable `lookup`, so it loads with the first call that needs that
// default.
import { createRequire } from 'node:module';

// process.getBuiltinModule exists from Node 22.3; require() of a builtin gives the same object on every version.
const builtin =
  typeof process.getBuiltinModule === 'function'
    ? (name) => process.getBuiltinModule(name)
    : createRequire(import.meta.url);

const http = builtin('node:http');
export default http;
export const { METHODS, STATUS_CODES, validateHeaderValue } = http;

/** node:dns, loaded with the first call. Its members are read at each call, as `dns.promises.lookup` was. */
export const dns = () => builtin('node:dns');
