// What a refused request may still send before its connection is closed.
const REFUSED_REST = 512 * 1024 * 1024;

// Takes in and drops what is left of a refused body. Without it the sender could not read the answer, and the next
// request on the kept-alive connection would wait behind bytes that nobody reads.
function dropRest(request) {
  if (request.readableEnded || request.destroyed) return;
  let size = 0;
  request.on('data', (chunk) => {
    size += chunk.length;
    if (size > REFUSED_REST) request.socket?.destroy();
  });
  request.resume();
}

/** The body chunks of a request. A reader that stops early, for a body over its limit, leaves the connection usable. */
export async function* requestChunks(request) {
  if (typeof request.iterator !== 'function') return yield* request;
  try {
    yield* request.iterator({ destroyOnReturn: false });
  } finally {
    dropRest(request);
  }
}

/**
 * A change that needs the request body: `work(readBody)` runs in the queue `change` once `read()` has settled, so a
 * client that stops sending holds its own request and never the queue. `readBody()` answers what `read` answered or
 * throws its refusal, so `work` still decides which refusal comes first.
 */
export async function changeWithBody(change, read, work) {
  const readBody = await Promise.resolve()
    .then(read)
    .then(
      (value) => () => value,
      (error) => () => {
        throw error;
      },
    );
  return change(() => work(readBody));
}

/** Collect unchanged request bytes. Decoding and protocol error policy belong to the caller. */
export async function readRawBody(request, { maximum, tooLarge }) {
  const chunks = [];
  let size = 0;
  for await (const chunk of requestChunks(request)) {
    size += chunk.length;
    if (size > maximum) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
