// One isolated worker process of the local Functions host: starts it, performs the host's side of the start-up handshake,
// loads its functions and invokes them.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { startFunctionsRpc } from './functions-rpc.mjs';

const HOST_VERSION = '4.0.0.0'; // NOSONAR: a version number, not an address.
const MAX_MESSAGE_BYTES = 2 ** 31 - 1;
const SUCCESS = 1;
// How long a worker may take to stop by itself before it is ended. It only decides when to escalate.
// With OUTPUT_DRAIN_MS and the time a broker gives running functions (2 s), below the 5 s after which Mirage kills a
// companion service.
const STOP_GRACE_MS = 2500;
// How long the output pipes of an exited worker may stay open before they are let go.
const OUTPUT_DRAIN_MS = 250;
const OUTPUT_CHARS = 16_384;
// How much output of a start is kept to be shown once it succeeds.
const START_OUTPUT_CHARS = 262_144;
const WARNING = 3; // the protocol's log level
// A Program.cs that hangs before it connects gives no other sign.
const CONNECT_NOTICE_MS = 10_000;

const failure = (result, fallback) =>
  Object.assign(new Error(result?.exception?.message || fallback), { worker: result?.exception });

/** The part of a crashed worker's output that names the problem: the unhandled exception, else its last lines. */
export function crashSummary(output) {
  const lines = output.split(/\r?\n/).filter((line) => line.trim());
  const unhandled = lines.findIndex((line) => line.startsWith('Unhandled exception'));
  const chosen = unhandled < 0 ? lines.slice(-5) : lines.slice(unhandled).filter((line) => !/^\s+at /.test(line));
  return chosen.slice(0, 5).join('\n').slice(0, 1000);
}

/**
 * @param {object} options
 * @param {{ command: string, args: string[], cwd: string, env: object }} options.launch the worker's own program
 * @param {(log: object) => void} options.onLog receives RpcLog messages and plain output lines, those of the start once it
 *   has succeeded
 * @param {(error: Error) => void} options.onExit called once when a started worker ends without close()
 * @param {object} options.calls unary gRPC calls the worker can make
 * @param {AbortSignal} [options.signal] ends a start that has not finished
 */
export async function startFunctionsWorker({
  launch,
  appRoot,
  onLog,
  onExit,
  calls,
  posts,
  endpoint = () => ({}),
  signal,
}) {
  const workerId = randomUUID();
  const pending = new Map();
  const connected = Promise.withResolvers();
  let link = null,
    started = false,
    closing = false,
    ended = null,
    output = '';
  // Lines of the start are shown once it succeeds; a start that fails reports a summary of them instead.
  const held = [];
  let heldChars = 0,
    omitted = 0;
  const print = (line) => {
    if (started) {
      onLog({ output: line });
      return;
    }
    held.push(line);
    heldChars += line.length + 1;
    // Whole lines are left out, never a part of one, which could show a part of a value to mask.
    while (heldChars > START_OUTPUT_CHARS) {
      heldChars -= held.shift().length + 1;
      omitted++;
    }
  };

  const end = (error) => {
    if (ended) return;
    ended = error;
    connected.reject(error);
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
    if (started && !closing) onExit(error);
  };
  const rpc = await startFunctionsRpc({
    calls,
    posts,
    maxMessage: MAX_MESSAGE_BYTES,
    onWorker(id, connection) {
      if (id !== workerId || link) return null;
      link = connection;
      connected.resolve();
      return {
        receive(message) {
          if (message.rpcLog) return onLog(message.rpcLog);
          const waiting = pending.get(message.requestId);
          pending.delete(message.requestId);
          waiting?.resolve(message);
        },
        failed: (error) => end(new Error('The worker sent an unreadable message: ' + error.message)),
        // A crash closes the connection first; the exit report that follows explains it.
        closed: () =>
          closing || stopped(STOP_GRACE_MS).then((gone) => gone || end(new Error('The worker closed its connection.'))),
      };
    },
  });
  let child;
  try {
    signal?.throwIfAborted();
    const uri = `http://127.0.0.1:${rpc.port}`;
    child = spawn(
      launch.command,
      [
        ...launch.args,
        // Both spellings, as the Functions host passes them: older workers read the first set.
        '--host',
        '127.0.0.1',
        '--port',
        String(rpc.port),
        '--workerId',
        workerId,
        '--requestId',
        randomUUID(),
        '--grpcMaxMessageLength',
        String(MAX_MESSAGE_BYTES),
        '--functions-uri',
        uri,
        '--functions-worker-id',
        workerId,
        '--functions-request-id',
        randomUUID(),
        '--functions-grpc-max-message-length',
        String(MAX_MESSAGE_BYTES),
      ],
      // The startup hook reads standard input: it closes when this process is gone, and the worker then ends.
      { cwd: launch.cwd, env: { ...launch.env, ...endpoint(uri) }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
  } catch (error) {
    await rpc.close();
    throw error;
  }
  child.stdin.on('error', () => {});
  const exited = new Promise((resolve) => child.once('close', resolve));
  const releases = [child.stdout, child.stderr].map((stream) => {
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => (output = (output + chunk).slice(-OUTPUT_CHARS)));
    // Read through a stream of this process, which can end while the pipe is still open.
    const text = stream.pipe(new PassThrough());
    // Whole lines, so that a value to mask is never split between two of them.
    createInterface({ input: text, crlfDelay: Infinity }).on('line', print);
    return () => {
      stream.destroy();
      text.end(); // gives out a last line without a line break
    };
  });
  const releasePipes = () => {
    for (const release of releases) release();
  };
  // A process that a function started inherits the pipes and holds them open for as long as it runs, so 'close' would not
  // come. After the exit they get a moment to deliver what the worker wrote. That process itself is left running.
  child.once('exit', () => {
    // setImmediate: after one more read of the pipes, also when this process was busy for the whole moment.
    const drain = setTimeout(() => setImmediate(releasePipes), OUTPUT_DRAIN_MS);
    child.once('close', () => clearTimeout(drain));
  });
  const stopStart = () => end(signal.reason);
  signal?.addEventListener('abort', stopStart, { once: true });
  child.once('error', (error) => end(new Error(`The worker ${launch.command} could not start: ${error.message}`)));
  child.once('close', (code, signal) => {
    const detail = crashSummary(output);
    end(new Error(`The Functions worker exited (${signal ?? code}).${detail ? '\n' + detail : ''}`));
  });

  function request(message) {
    if (ended) return Promise.reject(ended);
    const requestId = randomUUID();
    const answer = Promise.withResolvers();
    pending.set(requestId, answer);
    try {
      link.send({ requestId, ...message });
    } catch (error) {
      // Only this request fails: nothing of it was sent.
      pending.delete(requestId);
      answer.reject(new Error(`The request to the worker cannot be encoded: ${error.message}`, { cause: error }));
    }
    return answer.promise;
  }
  const stopped = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void exited.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  /** Asks the worker to stop by itself; one that cannot be asked is ended. */
  function terminate() {
    try {
      if (!link) return void child.kill();
      const gracePeriod = { seconds: Math.floor(STOP_GRACE_MS / 1000), nanos: (STOP_GRACE_MS % 1000) * 1e6 };
      link.send({ requestId: randomUUID(), workerTerminate: { gracePeriod } });
    } catch {
      child.kill();
    }
  }
  let closed;
  const close = () =>
    (closed ??= (async () => {
      closing = true;
      try {
        if (child.pid) {
          if (child.exitCode === null && child.signalCode === null) {
            terminate();
            if (!(await stopped(STOP_GRACE_MS))) child.kill('SIGKILL');
          }
          await exited; // also after an exit whose last lines are still read
        }
      } finally {
        await rpc.close();
      }
    })());

  const notice = setTimeout(() => {
    const seconds = CONNECT_NOTICE_MS / 1000;
    const message = `The worker has not connected after ${seconds} seconds. Its Program.cs may still wait for something.`;
    const lines = crashSummary(output);
    onLog({
      category: 'Functions host',
      level: WARNING,
      message: lines ? `${message} Its last output:\n${lines}` : message,
    });
  }, CONNECT_NOTICE_MS);
  try {
    await connected.promise.finally(() => clearTimeout(notice));
    const init = await request({
      workerInitRequest: {
        hostVersion: HOST_VERSION,
        capabilities: {},
        workerDirectory: appRoot,
        functionAppDirectory: appRoot,
      },
    });
    const { capabilities, result } = init.workerInitResponse;
    if (result?.status !== SUCCESS) throw failure(result, 'The worker refused to initialize.');
    const indexed = await request({ functionsMetadataRequest: { functionAppDirectory: appRoot } });
    const metadata = indexed.functionMetadataResponse;
    if (metadata.result?.status !== SUCCESS) throw failure(metadata.result, 'The worker could not list its functions.');
    const functions = await Promise.all(
      metadata.functions.map(async (item) => {
        const loaded = await request({ functionLoadRequest: { functionId: item.functionId, metadata: item } });
        const { result: load } = loaded.functionLoadResponse;
        return {
          id: item.functionId,
          name: item.name,
          bindings: item.rawBindings.map((binding) => JSON.parse(binding)),
          error: load?.status === SUCCESS ? null : failure(load, 'The function could not be loaded.').message,
        };
      }),
    );
    if (ended) throw ended;
    started = true;
    signal?.removeEventListener('abort', stopStart);
    if (omitted) onLog({ output: `[${omitted} earlier lines of the start were omitted]` });
    for (const line of held.splice(0)) onLog({ output: line });
    return {
      functions,
      capabilities,
      pid: child.pid,
      /** Runs one invocation. `signal` asks the function to cancel; its result still arrives. Rejects when it fails. */
      async invoke(functionId, { invocationId = randomUUID(), signal, ...payload }) {
        const cancel = () => link.send({ requestId: randomUUID(), invocationCancel: { invocationId } });
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          const { invocationResponse } = await request({ invocationRequest: { invocationId, functionId, ...payload } });
          if (invocationResponse.result?.status !== SUCCESS)
            throw failure(invocationResponse.result, 'The function failed.');
          return invocationResponse;
        } finally {
          signal?.removeEventListener('abort', cancel);
        }
      },
      close,
    };
  } catch (error) {
    signal?.removeEventListener('abort', stopStart);
    const detail = crashSummary(output);
    await close();
    if (signal?.aborted) throw signal.reason;
    throw detail && !error.message.includes(detail)
      ? new Error(`${error.message}\n${detail}`, { cause: error })
      : error;
  }
}
