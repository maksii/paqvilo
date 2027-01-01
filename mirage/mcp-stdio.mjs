// Minimal MCP client over stdio (newline-delimited JSON-RPC 2.0): enough to call tools of a
// browser bridge such as @playwright/mcp running in extension mode against the user's own
// signed-in browser profile. No SDK dependency; the token stays in the child's environment.
import { spawn } from 'node:child_process';
import { textLines } from './lib/text-lines.mjs';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isResponse = (message) => !('method' in message) && ('result' in message || 'error' in message);

export function startMcpServer({
  command,
  args = [],
  env = process.env,
  cwd,
  onStderr = () => {},
  spawnProcess = spawn,
  // A bridge that has not exited this long after its input ended is hung: it is asked to end, after the same time again
  // it is killed, and close waits for its exit throughout.
  closeGuardMs = 60_000,
}) {
  const child = spawnProcess(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
  const pending = new Map();
  let nextId = 0,
    failure = null,
    closePromise,
    closeGuard;
  // The hang guard's first expiry asks the bridge to end and arms the second, which kills it.
  const endHungChild = () => {
    child.kill();
    closeGuard = setTimeout(() => child.kill('SIGKILL'), closeGuardMs);
  };
  const stop = (error) => {
    failure ??= error;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(failure);
    }
    pending.clear();
  };
  let resolveExit;
  const exit = new Promise((resolve) => {
    resolveExit = resolve;
  });
  let spawned = false;
  child.once('spawn', () => {
    spawned = true;
  });
  child.on('error', () => {
    // A failed spawn has no exit event. A running child can report a failed signal and still be alive.
    stop(new Error(spawned ? 'MCP process reported an error.' : 'MCP process failed to start.'));
    if (!spawned) resolveExit();
  });
  child.once('exit', (code, signal) => {
    stop(new Error(`MCP process exited (${signal ?? code ?? 'unknown'}).`));
    resolveExit();
  });
  child.stdin.on('error', () => stop(new Error('MCP process input closed.')));
  // The server's requests use its own id space: ping is answered, any other request is refused, and none of them
  // settles a pending call of this client.
  const answerServerRequest = ({ id, method }) => {
    if (id === undefined) return;
    const reply = method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not found' } };
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\n');
  };
  const receive = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    // Valid JSON that is not a JSON-RPC object (null, a number, a string, an array) is malformed output as well.
    if (!isObject(message)) return;
    if (message.method !== undefined) answerServerRequest(message);
    else if (isResponse(message) && pending.has(message.id)) {
      const { resolve, reject, timer } = pending.get(message.id);
      clearTimeout(timer);
      pending.delete(message.id);
      if (message.error)
        reject(Object.assign(new Error(message.error.message ?? 'MCP error'), { code: message.error.code }));
      else resolve(message.result);
    }
  };
  const readOutput = async () => {
    try {
      for await (const line of textLines(child.stdout.setEncoding('utf8'))) receive(line);
    } catch {
      /* Output that cannot be read ends as output that closed. */
    }
    // Without output no reply can arrive. A child that already exited is unaffected; a live one is ended, so the exit
    // handler settles every pending call instead of leaving it to its timeout.
    child.kill();
  };
  void readOutput();
  child.stderr.on('data', (chunk) => onStderr(String(chunk)));
  const request = (method, params = {}, timeout = 60000) =>
    new Promise((resolve, reject) => {
      if (failure) {
        reject(failure);
        return;
      }
      const id = ++nextId;
      const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${method} timed out after ${timeout} ms`));
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(line);
    });
  const notify = (method, params = {}) => {
    if (failure) throw failure;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  };
  return {
    async initialize() {
      const result = await request(
        'initialize',
        { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'paqvilo-baseline', version: '1' } },
        60000,
      );
      notify('notifications/initialized');
      return result;
    },
    async callTool(name, args = {}, timeout = 300000) {
      const result = await request('tools/call', { name, arguments: args }, timeout);
      const text = (result.content ?? [])
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
      if (result.isError) throw new Error(text.slice(0, 2000) || `${name} failed`);
      return text;
    },
    async listTools() {
      return (await request('tools/list', {}, 60000)).tools ?? [];
    },
    close() {
      if (closePromise) return closePromise;
      // Ending input can synchronously request another close. It shares this wait and its one guard.
      closePromise = exit.finally(() => clearTimeout(closeGuard));
      stop(new Error('MCP client closed.'));
      try {
        child.stdin.end();
      } catch {
        /* already closed */
      }
      closeGuard = setTimeout(endHungChild, closeGuardMs);
      return closePromise;
    },
  };
}
