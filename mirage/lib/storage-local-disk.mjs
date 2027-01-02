// Default storage provider: content-addressed files under a root directory (normally <stateDirectory>/blobs).
// Layout: objects/<sha256> (immutable bytes), index.json (key → entry), staging/<sha256(key)>/<sha256(blockId)>, tmp/.
// Every path is derived from hex digests or generated ids and checked against the root before use.
import fs from 'node:fs/promises';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ProviderError, STORAGE_OPERATIONS, validateKey } from './storage-provider.mjs';
import { systemClock, systemIds } from './runtime-clock.mjs';
import { keepFolder, keepOriginal } from './start-writes.mjs';
import { waitOutSharingHold } from './record-file-lease.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const INDEX_VERSION = 1;
// The whole names that this storage gives. compact() and a reset (state-reset.mjs) remove nothing else: another storage's
// root can be below this one (blobs/<id>), and a person can keep files there.
/** The name of stored bytes, and of a staged block and its folder. */
export const OBJECT_NAME = /^[0-9a-f]{64}$/;
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** The name of a file in `tmp`. */
export const TEMP_NAME = new RegExp(String.raw`^(?:put-${UUID}|index-${UUID}\.json)$`);
// putMany: objects received at a time, and objects or bytes per write of the index (a batch holds its bodies in memory).
const RECEIVERS = 8;
const INDEX_BATCH = 128;
const INDEX_BATCH_BYTES = 32 * 1024 * 1024;

/**
 * Reads the objects below `root` while no provider runs, and creates nothing there: resolves to a function from a key to
 * its bytes, or null where the root has no such object.
 */
export async function closedStorageReader(root) {
  const file = path.join(root, 'index.json');
  const text = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
  let entries;
  try {
    ({ entries } = JSON.parse(text));
  } catch {
    throw new ProviderError('Unavailable', `Storage index ${file} is unreadable.`, {
      diagnostic: 'PROVIDER_INDEX_CORRUPT',
    });
  }
  return async (key) => {
    const digest = Object.hasOwn(entries ?? {}, key) ? entries[key]?.sha256 : null;
    if (!OBJECT_NAME.test(digest)) return null;
    return fs.readFile(path.join(root, 'objects', digest)).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  };
}

/** createLocalDiskStorage({ root, id, clock, ids, maxBytes, sasBaseUrl, sasSecret }) → storage provider. */
export function createLocalDiskStorage({
  root,
  id = 'local',
  clock = systemClock.now,
  ids = systemIds.uuid,
  maxBytes = Infinity,
  sasBaseUrl,
  sasSecret = randomBytes(32),
} = {}) {
  if (typeof root !== 'string' || !root) throw new TypeError('createLocalDiskStorage needs a root directory');
  root = path.resolve(root);
  const sasBase = sasBaseUrl ?? `/_sas/storage/${encodeURIComponent(id)}/`;
  const error = (code, message, diagnostic) => new ProviderError(code, message, { provider: id, diagnostic });
  const within = (...parts) => {
    const file = path.resolve(root, ...parts);
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
      throw error('InvalidKey', 'Storage path escapes the provider root.');
    return file;
  };
  const objectFile = (digest) => within('objects', digest);
  const stagingDir = (key) => within('staging', sha256(key));

  let index = null; // Map key → entry
  let sequence = 0;
  let closed = false;
  const writingTemps = new Set();
  // Writes in flight (put, commit, delete and their batches), settled or not: close waits for them.
  const running = new Set();
  let ready;
  const load = () =>
    (ready ??= (async () => {
      for (const dir of ['objects', 'staging', 'tmp']) {
        keepFolder(within(dir));
        await fs.mkdir(within(dir), { recursive: true });
      }
      let text = null;
      try {
        text = await fs.readFile(within('index.json'), 'utf8');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      let parsed = { version: INDEX_VERSION, sequence: 0, entries: {} };
      if (text !== null) {
        try {
          parsed = JSON.parse(text);
        } catch {
          throw error('Unavailable', 'Storage index is unreadable.', 'PROVIDER_INDEX_CORRUPT');
        }
        if (parsed?.version !== INDEX_VERSION || typeof parsed.entries !== 'object')
          throw error('Unavailable', 'Storage index has an unknown format.', 'PROVIDER_INDEX_CORRUPT');
      }
      index = new Map(Object.entries(parsed.entries));
      sequence = Number(parsed.sequence) || 0;
    })());

  // One writer at a time for the index; reads see the in-memory map.
  let queue = Promise.resolve();
  const exclusive = (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };
  const open = async () => {
    if (closed) throw error('Unavailable', `Storage provider '${id}' is closed.`);
    await load();
  };

  const durable = async (file, data) => {
    const handle = await fs.open(file, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  };
  const persist = async (entries) => {
    const temp = within('tmp', `index-${ids()}.json`);
    try {
      await durable(temp, JSON.stringify({ version: INDEX_VERSION, sequence, entries: Object.fromEntries(entries) }));
      await keepOriginal(within('index.json'));
      await waitOutSharingHold(within('index.json'), () => fs.rename(temp, within('index.json')));
    } catch (error_) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error_;
    }
  };
  // Removes the objects of these digests that no key has.
  // ponytail: reference check scans the index (O(keys)); keep a refcount map if key counts grow past ~100k.
  const release = async (digests) => {
    const unused = new Set(digests);
    if (unused.size) for (const entry of index.values()) unused.delete(entry.sha256);
    for (const digest of unused)
      await keepOriginal(objectFile(digest))
        .then(() => fs.rm(objectFile(digest), { force: true }))
        .catch(() => {});
  };
  // Applies key changes (null deletes the key) with one write of the index, inside exclusive(). Reads see them once they are
  // on disk; when the write fails, every key is as it was. Then the replaced objects that no key has any more go.
  const update = async (changes) => {
    const next = new Map(index),
      replaced = [];
    for (const [key, entry] of changes) {
      if (index.has(key)) replaced.push(index.get(key).sha256);
      if (entry) next.set(key, entry);
      else next.delete(key);
    }
    await persist(next);
    index = next;
    await release(replaced);
  };

  // Streams any body to a temp file, hashing as it goes; never holds more than one chunk.
  const streamToTemp = async (body, signal) => {
    const temp = within('tmp', `put-${ids()}`);
    writingTemps.add(temp);
    const hash = createHash('sha256');
    let size = 0;
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      const chunks = Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === 'string' ? [body] : body;
      if (
        !chunks ||
        (typeof chunks[Symbol.asyncIterator] !== 'function' && typeof chunks[Symbol.iterator] !== 'function')
      )
        throw error('InvalidKey', 'Storage body must be a Buffer or an AsyncIterable of Buffers.');
      for await (const part of chunks) {
        signal?.throwIfAborted();
        const chunk = typeof part === 'string' ? Buffer.from(part) : part;
        size += chunk.length;
        if (size > maxBytes) throw error('TooLarge', `Storage object exceeds ${maxBytes} bytes.`);
        hash.update(chunk);
        await handle.write(chunk);
      }
      await handle.sync();
    } catch (e) {
      await handle.close();
      await fs.rm(temp, { force: true });
      writingTemps.delete(temp);
      throw e;
    }
    await handle.close();
    return { temp, size, digest: hash.digest('hex') };
  };
  const discard = async (temp) => {
    await fs.rm(temp, { force: true });
    writingTemps.delete(temp);
  };

  const checkConditions = (current, { ifMatch, ifNoneMatch } = {}) => {
    if (ifMatch !== undefined && (!current || (ifMatch !== '*' && ifMatch !== current.etag)))
      throw error('PreconditionFailed', 'Storage object ETag does not match If-Match.');
    if (ifNoneMatch === '*' && current) throw error('Conflict', 'Storage object already exists.');
    if (ifNoneMatch !== undefined && ifNoneMatch !== '*' && current?.etag === ifNoneMatch)
      throw error('PreconditionFailed', 'Storage object ETag matches If-None-Match.');
  };
  const publicEntry = (key, entry) => ({
    key,
    size: entry.size,
    sha256: entry.sha256,
    etag: entry.etag,
    version: entry.version,
    lastModified: entry.lastModified,
    contentType: entry.contentType,
    metadata: { ...entry.metadata },
  });

  // Receives a buffer of putMany: one whose object exists already (a reset stores the same bodies again) is not written.
  const receiveBuffer = async (body, signal) => {
    const digest = createHash('sha256').update(body).digest('hex');
    const known = await fs.stat(objectFile(digest)).catch(() => null);
    if (!known?.isFile() || known.size !== body.length || body.length > maxBytes) return streamToTemp(body, signal);
    return { temp: null, size: body.length, digest, body };
  };
  // A received body becomes the object of its digest. Inside exclusive().
  const placeObject = async (received) => {
    const target = objectFile(received.digest);
    try {
      await fs.access(target);
      if (received.temp) await discard(received.temp);
    } catch {
      // The object of a buffer that was not written may have been released since.
      received.temp ??= (await streamToTemp(received.body)).temp;
      await keepOriginal(target);
      await waitOutSharingHold(target, () => fs.rename(received.temp, target));
      writingTemps.delete(received.temp);
    }
  };
  // An open handle of an entry's object, which must be a regular file.
  const openObject = async (entry) => {
    const file = objectFile(entry.sha256);
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let regular = false;
    try {
      regular = (await handle.stat()).isFile() && !(await fs.lstat(file)).isSymbolicLink();
    } finally {
      if (!regular) await handle.close();
    }
    if (!regular) throw error('Unavailable', 'Storage object is not a regular file.', 'PROVIDER_OBJECT_INVALID');
    return handle;
  };
  const indexEntry = ({ size, digest, options }) => {
    sequence += 1;
    return {
      sha256: digest,
      size,
      etag: `"${digest.slice(0, 16)}-${sequence}"`,
      version: sequence,
      contentType: options.contentType ?? 'application/octet-stream',
      metadata: { ...options.metadata },
      lastModified: new Date(clock()).toISOString(),
    };
  };
  // Stores received bodies ({ key, options, temp, size, digest }) with one write of the index: all of them or none.
  const storeReceived = (received, failure = null) =>
    exclusive(async () => {
      const entries = [];
      try {
        if (failure) throw failure;
        for (const { key, options } of received) checkConditions(index.get(key), options);
        for (const item of received) {
          await placeObject(item);
          entries.push([item.key, indexEntry(item)]);
        }
        const changes = new Map(entries);
        if (changes.size) await update(changes);
        // A key given twice keeps its last body.
        if (changes.size < entries.length) await release(received.map(({ digest }) => digest));
        return entries.map(([key, entry]) => publicEntry(key, entry));
      } catch (error_) {
        await release(received.map(({ digest }) => digest));
        throw error_;
      } finally {
        for (const { temp } of received) if (writingTemps.has(temp)) await discard(temp);
      }
    });
  const storeObject = async (key, body, options = {}) => {
    const received = await streamToTemp(body, options.signal);
    const [entry] = await storeReceived([{ key, options, ...received }]);
    return entry;
  };

  const discardStaged = async (dir) => {
    await keepOriginal(dir);
    await fs.rm(dir, { recursive: true, force: true });
  };
  const blockName = (blockId) => {
    if (typeof blockId !== 'string' || !blockId || blockId.length > 1024)
      throw error('InvalidKey', 'Block id must be a non-empty string up to 1024 characters.');
    return sha256(blockId);
  };

  const signature = (key, expiry, permission) =>
    createHmac('sha256', sasSecret).update(`${key}\n${expiry}\n${permission}`).digest('base64url');

  const provider = {
    descriptor: Object.freeze({
      id,
      name: 'storage:local-disk',
      kind: 'local-disk',
      version: '1',
      level: 'behaviour',
      operations: Object.freeze([...STORAGE_OPERATIONS]),
      requires: Object.freeze([]),
      principal: 'runtime',
      stateOwner: 'owned',
      lifecycle: 'in-process',
      fidelity: Object.freeze({
        notes: Object.freeze([
          'Bytes live under the provider root, normally <stateDirectory>/blobs; state keeps keys and metadata only.',
          'ETags are opaque and change on every write; SAS URLs are HMAC-signed with a per-process secret.',
          'Blob service features beyond put/get/head/delete/list/block commit/SAS (leases, snapshots, tiers, CORS) are not modelled.',
        ]),
      }),
    }),

    async put(key, body, options = {}) {
      key = validateKey(key, id);
      await open();
      if (options.blockId === undefined) return storeObject(key, body, options);
      const dir = stagingDir(key),
        name = blockName(options.blockId);
      const { temp, size } = await streamToTemp(body, options.signal);
      const target = within('staging', path.basename(dir), name);
      try {
        await keepOriginal(dir);
        await fs.mkdir(dir, { recursive: true });
        await waitOutSharingHold(target, () => fs.rename(temp, target));
        writingTemps.delete(temp);
      } finally {
        if (writingTemps.has(temp)) await discard(temp);
      }
      return { key, blockId: options.blockId, size };
    },

    // put() of many whole objects ({ key, body, options }, read from the iterable as they are stored): the index is written
    // once per batch instead of once per object. A failure stores nothing of its batch and ends the call.
    async putMany(objects) {
      await open();
      const source = objects[Symbol.iterator](),
        stored = [];
      let done = false;
      while (!done) {
        const received = [];
        let taken = 0,
          bytes = 0,
          failure = null;
        const receive = async () => {
          while (!done && !failure && taken < INDEX_BATCH && bytes < INDEX_BATCH_BYTES) {
            const place = taken++;
            try {
              const next = source.next();
              if (next.done) done = true;
              else {
                const { key, body, options = {} } = next.value;
                const item = { key: validateKey(key, id), options };
                bytes += body?.length ?? 0;
                const receiveBody = Buffer.isBuffer(body) ? receiveBuffer : streamToTemp;
                received[place] = { ...item, ...(await receiveBody(body, options.signal)) };
              }
            } catch (error_) {
              failure ??= error_;
            }
          }
        };
        await Promise.all(Array.from({ length: RECEIVERS }, receive));
        stored.push(...(await storeReceived(received.filter(Boolean), failure)));
      }
      return stored;
    },

    async commit(key, blockIds, options = {}) {
      key = validateKey(key, id);
      await open();
      if (!Array.isArray(blockIds) || !blockIds.length)
        throw error('InvalidKey', 'commit needs a non-empty block id list.');
      const dir = stagingDir(key);
      const files = blockIds.map((blockId) => within('staging', path.basename(dir), blockName(blockId)));
      for (const file of files) {
        try {
          await fs.access(file);
        } catch {
          throw error('NotFound', 'A committed block was not staged for this key.');
        }
      }
      async function* blocks() {
        for (const file of files) yield* (await fs.open(file, constants.O_RDONLY)).createReadStream();
      }
      const result = await storeObject(key, blocks(), options);
      await discardStaged(dir);
      return result;
    },

    async get(key, { range, ifNoneMatch, signal } = {}) {
      key = validateKey(key, id);
      await open();
      const entry = index.get(key);
      if (!entry) throw error('NotFound', 'Storage object does not exist.');
      const meta = publicEntry(key, entry);
      if (ifNoneMatch !== undefined && (ifNoneMatch === '*' || ifNoneMatch === entry.etag))
        return { ...meta, notModified: true, body: null };
      let start = 0,
        end = entry.size - 1;
      if (range) {
        start = range.start ?? 0;
        end = Math.min(range.end ?? entry.size - 1, entry.size - 1);
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= entry.size)
          throw error('InvalidRange', 'Requested range is not satisfiable.');
      }
      let handle;
      try {
        handle = await openObject(entry);
      } catch (error_) {
        // Another call deleted or replaced the object after the index was read: answer for the object as it is now.
        if (error_.code === 'ENOENT' && index.get(key) !== entry)
          return provider.get(key, { range, ifNoneMatch, signal });
        throw error_;
      }
      const body = entry.size === 0 ? (async function* () {})() : handle.createReadStream({ start, end, signal });
      if (entry.size === 0) await handle.close();
      return {
        ...meta,
        body,
        range: range ? { start, end } : null,
        contentLength: entry.size === 0 ? 0 : end - start + 1,
      };
    },

    // The whole object for a caller that cannot await (a plug-in handler's SDK call).
    readSync(key) {
      key = validateKey(key, id);
      if (closed || !index) throw error('Unavailable', `Storage provider '${id}' is not open.`);
      const entry = index.get(key);
      if (!entry) throw error('NotFound', 'Storage object does not exist.');
      const file = objectFile(entry.sha256),
        handle = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if (!fstatSync(handle).isFile() || lstatSync(file).isSymbolicLink())
          throw error('Unavailable', 'Storage object is not a regular file.', 'PROVIDER_OBJECT_INVALID');
        return readFileSync(handle);
      } finally {
        closeSync(handle);
      }
    },

    async head(key) {
      key = validateKey(key, id);
      await open();
      const entry = index.get(key);
      return entry ? publicEntry(key, entry) : null;
    },

    async delete(key, { ifMatch } = {}) {
      key = validateKey(key, id);
      await open();
      return exclusive(async () => {
        const current = index.get(key);
        checkConditions(current, { ifMatch });
        if (current) await update(new Map([[key, null]]));
        // Deleting a key also discards its uncommitted blocks, with or without a committed object (as the memory provider
        // does), so an abandoned or failed block upload leaves nothing under staging/.
        await discardStaged(stagingDir(key));
        return Boolean(current);
      });
    },

    // delete() of many keys ({ key, ifMatch }) with one write of the index. Answers the keys it deleted: a key without an
    // object, or whose ETag does not match, is left out.
    async deleteMany(items) {
      const wanted = items.map(({ key, ifMatch }) => ({ key: validateKey(key, id), ifMatch }));
      await open();
      return exclusive(async () => {
        const matches = ({ key, ifMatch }) =>
          index.has(key) && (ifMatch === undefined || ifMatch === '*' || ifMatch === index.get(key).etag);
        const keys = [...new Set(wanted.filter(matches).map(({ key }) => key))];
        if (keys.length) await update(new Map(keys.map((key) => [key, null])));
        // As for delete(): uncommitted blocks go with or without a committed object, unless its condition failed.
        const discarded = new Set([
          ...keys,
          ...wanted.filter((item) => item.ifMatch === undefined).map(({ key }) => key),
        ]);
        for (const key of discarded) await discardStaged(stagingDir(key));
        return keys;
      });
    },

    async list(prefix = '', { pageSize = 1000, continuation } = {}) {
      if (prefix) prefix = validateKey(prefix, id, { prefix: true });
      await open();
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 5000)
        throw error('InvalidKey', 'pageSize must be an integer from 1 to 5000.');
      let after = null;
      if (continuation) {
        try {
          after = Buffer.from(continuation, 'base64url').toString('utf8');
          validateKey(after, id);
        } catch {
          throw error('InvalidKey', 'Continuation token is invalid.');
        }
      }
      const keys = [...index.keys()]
        .filter((key) => key.startsWith(prefix) && (after === null || key > after))
        .sort(/* NOSONAR: preserve default string coercion */);
      const page = keys.slice(0, pageSize);
      const items = page.map((key) => {
        const e = index.get(key);
        return { key, size: e.size, etag: e.etag, lastModified: e.lastModified };
      });
      return { items, continuation: keys.length > pageSize ? Buffer.from(page.at(-1)).toString('base64url') : null };
    },

    async sas(key, { permission = 'r', expiresOn } = {}) {
      key = validateKey(key, id);
      if (!['r', 'w', 'rw'].includes(permission)) throw error('InvalidKey', "SAS permission must be 'r', 'w' or 'rw'.");
      const expiry = new Date(expiresOn ?? clock() + 3_600_000).toISOString();
      const query = new URLSearchParams({ se: expiry, sp: permission, sig: signature(key, expiry, permission) });
      return `${sasBase}${key.split('/').map(encodeURIComponent).join('/')}?${query}`;
    },

    /** Server side of sas(): returns { key, permission, expiresOn } or throws Unauthorized. */
    verifySas(url, { permission } = {}) {
      const denied = () => error('Unauthorized', 'Shared access signature is invalid or expired.');
      let parsed;
      try {
        parsed = new URL(url, 'http://localhost');
      } catch {
        throw denied();
      }
      const base = new URL(sasBase, 'http://localhost').pathname;
      if (!parsed.pathname.startsWith(base)) throw denied();
      let key;
      try {
        key = validateKey(parsed.pathname.slice(base.length).split('/').map(decodeURIComponent).join('/'), id);
      } catch {
        throw denied();
      }
      const se = parsed.searchParams.get('se') ?? '',
        sp = parsed.searchParams.get('sp') ?? '',
        sig = parsed.searchParams.get('sig') ?? '';
      const expected = Buffer.from(signature(key, se, sp)),
        given = Buffer.from(sig);
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw denied();
      const expiresOn = Date.parse(se);
      if (!Number.isFinite(expiresOn) || expiresOn <= clock()) throw denied();
      if (permission && ![...permission].every((p) => sp.includes(p))) throw denied();
      return { key, permission: sp, expiresOn: se };
    },

    /** Removes unreferenced objects and abandoned temp files. Returns { removed, bytes }. */
    async compact() {
      await open();
      return exclusive(async () => {
        const live = new Set([...index.values()].map((entry) => entry.sha256));
        let removed = 0,
          bytes = 0;
        for (const name of await fs.readdir(within('objects'))) {
          if (live.has(name) || !OBJECT_NAME.test(name)) continue;
          const file = within('objects', name);
          try {
            const { size } = await fs.stat(file);
            await fs.rm(file, { force: true });
            removed += 1;
            bytes += size;
          } catch {
            /* in use on Windows; next compact */
          }
        }
        for (const name of await fs.readdir(within('tmp'))) {
          const file = within('tmp', name);
          if (TEMP_NAME.test(name) && !writingTemps.has(file)) await fs.rm(file, { force: true }).catch(() => {});
        }
        return { removed, bytes };
      });
    },

    // Readiness (provider contract preflight()): the root opens (created, index read) or the reason it does not.
    async preflight() {
      if (closed) return { ready: false, reason: 'The provider is closed.' };
      try {
        await open();
        return { ready: true };
      } catch (error) {
        return { ready: false, reason: error.message };
      }
    },

    async close() {
      closed = true;
      while (running.size) await Promise.all(running);
      await queue;
    },
  };
  // Nothing writes under the root after close() has resolved: each write is tracked until it settles.
  for (const name of ['put', 'putMany', 'commit', 'delete', 'deleteMany']) {
    const write = provider[name];
    provider[name] = (...args) => {
      const work = write.apply(provider, args);
      const settled = work.then(
        () => {},
        () => {},
      );
      running.add(settled);
      settled.finally(() => running.delete(settled));
      return work;
    };
  }
  return provider;
}
