// Storage routing for Dataverse bytes. With a storage router (install option `storage`, else api.providers.storage):
// - file and image column bytes live under provider route `dataverseFiles` as files/<fileId>; state.dataverse.files keeps
//   metadata and `key` (dataverse-files.mjs reads and writes through setFileStorage);
// - annotation.documentbody and activitymimeattachment.body move to route `annotations` as annotations/<rowId>/<n> in a
//   beforeWrite hook; the row keeps filename, mimetype, filesize and an internal `__blobkey`, and the project hook reads the
//   bytes back only for responses that carry the column, so Web API and SOAP shapes do not change;
// - provider puts happen before the row commits; released keys are deleted after commit when no committed row (or recycle-bin
//   snapshot) still references them; install and reset migrate inline legacy bytes once and sweep unreferenced objects.
// Without a router bytes stay in state; deleting a row still drops the file entries nothing references.
// - pack DATA rows (simulation/deep, the store's storageAdapter owns the table) keep bodies up to PACK_INLINE_BODY_LIMIT inline
//   (base64, the legacy inline format), so a committed DATA file reads on any machine; larger bodies go to the provider;
// - a referenced object the provider no longer has never fails a read: install/reset report one STORAGE_OBJECTS_MISSING,
//   a row read answers a null body with STORAGE_OBJECT_MISSING (a $value read answers 404 STORAGE_OBJECT_MISSING).
import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { DataError } from './data-error.mjs';
import { assertAttachmentSize } from './platform-settings.mjs';
import { guidKey } from './dataverse-values.mjs';
import { binRows } from './dataverse-data-messages.mjs';
import { afterStart } from './start-writes.mjs';
import { STATE_COPY_ADVICE, STATE_IMPORT_LIMIT } from './state-import.mjs';
import {
  ATTACHMENT_COLUMNS,
  blobKeyOf,
  deferBytes,
  fileKey,
  hydrateResponses,
  openUploadKeys,
  readStoredBytes,
  setFileStorage,
  storedKeysOf,
} from './dataverse-files.mjs';

const NAME = 'dataverse-storage-routing';
const ROUTES = { files: 'dataverseFiles', annotations: 'annotations' };
const SNAPSHOTS = 'deleteditemreference'; // recycle-bin snapshots stay inline: they hold row JSON, whose bytes are already keys
const ID_COLUMN = { annotation: 'annotationid', activitymimeattachment: 'activitymimeattachmentid' };
const canonical = (text) => typeof text === 'string' && Buffer.from(text, 'base64').toString('base64') === text;
const states = new WeakMap();
const requestRows = new WeakMap(); // request context -> logical -> id -> stored row (hydrate)
// ponytail: one fixed threshold (decoded bytes); add a simulation setting when a project needs another size.
const PACK_INLINE_BODY_LIMIT = 64 * 1024;
const inlineInPack = (api, logical, value) =>
  Boolean(api.store.storageAdapter?.packOwned?.(logical)) &&
  Buffer.byteLength(value, 'base64') <= PACK_INLINE_BODY_LIMIT;
const missingObject = (error) => error?.code === 'NotFound';

// A referenced object its provider no longer has: one diagnostic per key (entity, id, key; never bytes).
function reportMissing(state, logical, id, key) {
  const message = `The stored body of ${logical} ${id} (key ${key}) is missing from its storage provider.`;
  if (state && !state.missing.has(key)) {
    state.missing.add(key);
    report(state, {
      severity: 'error',
      code: 'STORAGE_OBJECT_MISSING',
      entity: logical,
      id,
      key,
      message: `${message} Row reads answer a null body.`,
    });
  }
  return message;
}

// Bytes of a referenced key, or null (and STORAGE_OBJECT_MISSING) when the provider no longer has them; strict throws 404.
async function storedBody(api, logical, id, key, { strict = false } = {}) {
  try {
    await states
      .get(api)
      ?.puts.get(guidKey(id))
      ?.catch(() => {});
    return (await readStoredBytes(api, { key })).toString('base64');
  } catch (error) {
    if (!missingObject(error)) throw error;
    const message = reportMissing(states.get(api), logical, id, key);
    if (strict) throw new DataError(message, 404, 'STORAGE_OBJECT_MISSING', { innerCode: 'STORAGE_OBJECT_MISSING' });
    return null;
  }
}

function report(state, diagnostic) {
  const entry = { severity: 'info', ...diagnostic };
  state.diagnostics.push(entry);
  if (state.diagnostics.length > 50) state.diagnostics.shift();
  state.diagnostic?.(entry);
}

// A router answers per route; one provider (tests, packs) serves both. A route that cannot be served keeps bytes in state.
function routeOf(state, storage, route) {
  if (!storage) return null;
  if (typeof storage.forRoute !== 'function') return storage;
  try {
    return storage.forRoute(route);
  } catch (error) {
    report(state, {
      severity: 'warning',
      code: error.diagnostic ?? 'PROVIDER_ROUTE_MISSING',
      message: `Storage route '${route}' is unavailable; its bytes stay in state. ${error.message}`,
    });
    return null;
  }
}

// Liveness against committed state. A file entry lives while its row's column (or a recycle-bin snapshot of that row) holds it,
// or while it is a temporary file (DeleteFile releases those). A blob lives while its own row or a snapshot holds its key.
// The answers hold for the synchronous step that asked for this liveness.
function liveness(store) {
  const bins = new Map();
  const bin = (logical) => {
    if (!bins.has(logical)) bins.set(logical, binRows(store, logical));
    return bins.get(logical);
  };
  const tables = new Map();
  const rowOf = (mapping, id) => {
    if (!tables.has(mapping.logicalName))
      tables.set(mapping.logicalName, rowsById(store.tableRows(mapping.logicalName), mapping.idColumn));
    return tables.get(mapping.logicalName).get(guidKey(id));
  };
  const fileLive = (id, entry) => {
    if (entry.entity == null) return true;
    let mapping;
    try {
      mapping = store.resolveMapping(entry.entity);
    } catch {
      return false;
    }
    const holds = (row) => guidKey(row?.[entry.column]) === id;
    return (
      holds(rowOf(mapping, entry.recordId)) ||
      (mapping.logicalName !== SNAPSHOTS && bin(mapping.logicalName).some(holds))
    );
  };
  let blobs = null;
  const blobLive = (key) => {
    blobs ??= heldBlobKeys(store, bin);
    return blobs.has(key);
  };
  return { fileLive, blobLive };
}

// The first row of each id.
function rowsById(rows, idColumn) {
  const byId = new Map();
  for (const row of rows) {
    const id = guidKey(row[idColumn]);
    if (!byId.has(id)) byId.set(id, row);
  }
  return byId;
}

// The blob keys that note and attachment rows and their recycle-bin snapshots hold.
function heldBlobKeys(store, bin = (logical) => binRows(store, logical)) {
  const keys = new Set();
  for (const logical of Object.keys(ATTACHMENT_COLUMNS))
    for (const row of [...store.tableRows(logical), ...bin(logical)]) {
      const key = blobKeyOf(logical, row);
      if (key) keys.add(key);
    }
  return keys;
}

// Deletes each object ({ key, etag }) only while its ETag is still `etag`; a changed object (PreconditionFailed) is kept.
// Answers how many it deleted. A provider with deleteMany() writes its index once for many of them.
async function deleteUnchanged(state, provider, objects, failure) {
  const failed = (error) =>
    report(state, { severity: 'warning', code: 'STORAGE_DELETE_FAILED', message: `${failure}: ${error.message}` });
  if (objects.length > 1 && typeof provider.deleteMany === 'function')
    try {
      return (await provider.deleteMany(objects.map(({ key, etag }) => ({ key, ifMatch: etag })))).length;
    } catch (error) {
      failed(error);
      return 0;
    }
  let deleted = 0;
  for (const { key, etag } of objects)
    try {
      if (await provider.delete(key, { ifMatch: etag })) deleted += 1;
    } catch (error) {
      if (error?.code !== 'PreconditionFailed') failed(error);
    }
  return deleted;
}

// The same for keys of both routes.
async function deleteRouted(state, objects, failure) {
  const files = objects.filter(({ key }) => key.startsWith('files/')),
    others = objects.filter(({ key }) => !key.startsWith('files/'));
  return (
    (await deleteUnchanged(state, state.files, files, failure)) +
    (await deleteUnchanged(state, state.annotations, others, failure))
  );
}

// Every object under a prefix, as { key, etag }; none without a provider.
async function listObjects(provider, prefix) {
  const listed = [];
  let continuation = null;
  if (provider)
    do {
      const page = await provider.list(prefix, { pageSize: 5000, continuation });
      for (const item of page.items) listed.push({ key: item.key, etag: item.etag ?? '*' });
      continuation = page.continuation;
    } while (continuation);
  return listed;
}

// Puts many objects ({ key, body, options }), read from the iterable as they are stored.
async function putObjects(provider, objects) {
  if (typeof provider.putMany === 'function') await provider.putMany(objects);
  else for (const { key, body, options } of objects) await provider.put(key, body, options);
}

// Marks a key in flight (bytes put, owning row write not settled); the returned function ends this hold once.
function hold(state, key) {
  state.inflight.set(key, (state.inflight.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = state.inflight.get(key) - 1;
    if (count > 0) state.inflight.set(key, count);
    else state.inflight.delete(key);
  };
}

// Whether an export still reads a key (openExport). It is looked at again when the export ends.
function exporting(state, key) {
  if (!state.exports.has(key)) return false;
  state.skipped.add(key);
  return true;
}

// The key of a row's next body: annotations/<rowId>/<n>. Not one of `taken`, nor a released one that an export still reads.
function nextBlobKey(state, id, previous, taken = null) {
  let number = previous ? Number(previous.split('/')[2]) + 1 : 1;
  while (state.exports.has(`annotations/${id}/${number}`) || taken?.has(`annotations/${id}/${number}`)) number += 1;
  return `annotations/${id}/${number}`;
}

/**
 * The stored bytes of the committed state, for an export that carries them inline (data.mjs exportState `external`). Opened
 * under the store's read lease: every key the state references keeps its object until close(), whatever is written meanwhile.
 * row() and file() answer null for an item to export as it is, else its other members (`rest`) and load(), which answers the
 * members that hold its bytes: one body is in memory at a time. A body its provider no longer has keeps its key
 * (STORAGE_OBJECT_MISSING), and so does one that no import could take (STATE_EXPORT_TOO_LARGE). Null without a storage route.
 */
function openExport(api, state) {
  if (!state.files && !state.annotations) return null;
  const keys = [...referencedStorageKeys(api.store)];
  for (const key of keys) state.exports.set(key, (state.exports.get(key) ?? 0) + 1);
  // Its base64 alone is above the limit of an import (and may be above the longest string).
  const tooLarge = ({ entity, recordId, column, size }) => {
    if (!size || size <= (STATE_IMPORT_LIMIT / 4) * 3) return false;
    report(state, {
      severity: 'warning',
      code: 'STATE_EXPORT_TOO_LARGE',
      entity,
      id: recordId,
      message: `The export leaves out the ${Math.ceil(size / 1048576)} MiB of ${entity} ${recordId} ${column}: an import takes at most 256 MiB. ${STATE_COPY_ADVICE}`,
    });
    return true;
  };
  const row = (logical, stored) => {
    const column = ATTACHMENT_COLUMNS[logical],
      key = column && state.annotations && stored[column] == null ? blobKeyOf(logical, stored) : null;
    if (!key) return null;
    const rest = { ...stored };
    delete rest[column];
    delete rest.__blobkey;
    const load = async () => {
      const body = await storedBody(api, logical, guidKey(stored[ID_COLUMN[logical]]), key);
      return body === null ? { [column]: null, __blobkey: key } : { [column]: body };
    };
    return { rest, load };
  };
  // A recycle-bin snapshot is JSON text whose rows may hold keys.
  const snapshot = (entry) => {
    const { data, ...rest } = entry,
      rows = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
    delete rest.size;
    if (!Array.isArray(rows) || !rows.some((item) => blobKeyOf(item.logicalName, item.row))) return null;
    const load = async () => {
      for (const item of rows) {
        const held = row(item.logicalName, item.row);
        if (held) item.row = { ...held.rest, ...(await held.load()) };
      }
      const bytes = Buffer.from(JSON.stringify(rows));
      return { size: bytes.length, data: bytes.toString('base64') };
    };
    return { rest, load };
  };
  const file = (entry) => {
    if (entry?.data != null) return entry.entity === SNAPSHOTS ? snapshot(entry) : null;
    if (!entry?.key || !state.files || tooLarge(entry)) return null;
    const { key, ...rest } = entry;
    const load = async () => {
      const data = await storedBody(api, entry.entity, entry.recordId, key);
      return data === null ? { key } : { data };
    };
    return { rest, load };
  };
  const close = () => {
    for (const key of keys) {
      const count = state.exports.get(key) - 1;
      if (count > 0) state.exports.set(key, count);
      else state.exports.delete(key);
    }
    const again = keys.filter((key) => !state.exports.has(key) && state.skipped.delete(key));
    if (again.length && !state.closed) released(api, state, again);
  };
  return { tables: new Set(Object.keys(ATTACHMENT_COLUMNS)), row, file, close };
}

// Holds a key put by a record write's beforeWrite hook until that write commits or rolls back: a no-op transaction started
// outside the caller's transaction queues behind it. `onSettled` runs once the write has settled.
// The returned promise ends when the write has settled.
function holdWrite(api, state, key, onSettled) {
  const unhold = hold(state, key);
  return state
    .detached(() => api.store.transact(() => {}, { skipSaveIfUnchanged: true, lazyReadSnapshot: true }))
    .catch(() => {})
    .finally(() => {
      unhold();
      onSettled?.();
    });
}

// Drops the candidate keys no committed row references: their file entries (in one transaction) and then their provider bytes.
async function flush(api, state) {
  const { store } = api;
  while (state.pending.size) {
    const keys = [...state.pending];
    state.pending.clear();
    const providerOf = (key) => (key.startsWith('files/') ? state.files : state.annotations);
    // Only a file key can change the state here (its entry is deleted); a batch of blob keys alone leaves the state
    // as it is.
    const skipSaveIfUnchanged = keys.every((key) => !key.startsWith('files/'));
    // Each dead key's ETag is read inside the liveness transaction and the delete is conditional on it: bytes put again under
    // the same key after the check (a re-created note with the same id) change the ETag and are kept. An in-flight key (put,
    // its row not settled yet) is not dead.
    const dead = await api.change(() =>
      store.transact(
        async () => {
          const files = store.state.dataverse?.files ?? {};
          const { fileLive, blobLive } = liveness(store);
          const uploading = openUploadKeys(api);
          const found = keys.filter((key) => {
            if (state.inflight.has(key) || uploading.has(key) || exporting(state, key)) return false;
            if (!key.startsWith('files/')) return !blobLive(key);
            const id = key.slice(6),
              entry = files[id];
            if (entry && fileLive(id, entry)) return false;
            if (entry) delete files[id];
            return true;
          });
          const tagged = [];
          for (const key of found) {
            const head = await providerOf(key)
              ?.head(key)
              .catch(() => null);
            if (head) tagged.push({ key, etag: head.etag ?? '*' });
          }
          return tagged;
        },
        { incremental: true, cloneResult: false, skipSaveIfUnchanged },
      ),
    );
    await deleteRouted(state, dead, 'A released object was not deleted');
  }
}

function released(api, state, keys) {
  for (const key of keys) if (key) state.pending.add(key);
  // Detached from the caller's transaction: the check queues behind it and so sees only committed state.
  state.flushing ??= state
    .detached(() => flush(api, state))
    .catch((error) =>
      report(state, {
        severity: 'warning',
        code: 'STORAGE_RELEASE_FAILED',
        message: `Released storage keys were not checked: ${error.message}`,
      }),
    )
    .finally(() => {
      state.flushing = null;
    });
  return state.flushing;
}

// The file entries whose bytes a provider can take; a recycle-bin snapshot stays inline.
const inlineFiles = (files) =>
  Object.entries(files).filter(([, entry]) => entry?.data != null && entry.entity !== SNAPSHOTS);

// The files among `files` whose key has an object already, by id: whether that object holds the same bytes. Other bytes may
// replace it only once the transaction has committed (a file's key follows from its id).
async function presentFiles(api, state, files) {
  const inline = inlineFiles(files),
    present = new Map();
  if (!state.files || !inline.length) return present;
  const stored = new Set((await listObjects(state.files, 'files/')).map(({ key }) => key));
  for (const [id, entry] of inline) {
    const key = fileKey(id);
    if (!stored.has(key)) continue;
    try {
      present.set(id, (await readStoredBytes(api, { key })).equals(Buffer.from(String(entry.data), 'base64')));
    } catch (error) {
      if (!missingObject(error)) throw error;
    }
  }
  return present;
}

// Moves inline legacy bytes to the providers once; a second load finds nothing inline. One STORAGE_MIGRATED diagnostic.
/* NOSONAR: preserve migration await boundaries */ async function migrate(api, state) {
  const { store } = api;
  const files = store.state.dataverse?.files ?? {};
  const fileMoves = [],
    rowMoves = [];
  let bytes = 0;
  // Inside a transaction (a reset, an import) the rows of the state it replaces still hold their keys: a rollback needs
  // their bytes, so none is overwritten, and what was put for the new state goes instead.
  const inTransaction = store.inTransaction(),
    taken = inTransaction
      ? new Set((await listObjects(state.annotations, 'annotations/')).map(({ key }) => key))
      : null,
    present = inTransaction ? await presentFiles(api, state, files) : new Map();
  if (inTransaction)
    store.onRollback(() =>
      released(api, state, [...fileMoves.map(({ id }) => fileKey(id)), ...rowMoves.map(({ key }) => key)]),
    );
  for (const [id, same] of present)
    if (!same) store.onCommit(() => void trackEffect(state, moveInlineFile(api, state, id)));
  // Each body is decoded only when the provider takes it.
  function* fileBodies() {
    for (const [id, entry] of inlineFiles(files)) {
      if (present.get(id) === false) continue;
      const body = Buffer.from(String(entry.data), 'base64');
      fileMoves.push({ id, data: entry.data });
      bytes += body.length;
      // Equal bytes are put as well: the sweep of the state before this one may still delete the object it listed, and
      // only a new ETag keeps the object.
      yield { key: fileKey(id), body, options: { contentType: entry.mimeType } };
    }
  }
  function* rowBodies() {
    for (const [logical, column] of Object.entries(ATTACHMENT_COLUMNS)) {
      for (const row of store.state.tables[logical] ?? []) {
        const id = guidKey(row[ID_COLUMN[logical]]),
          value = row[column];
        if (!id || !canonical(value) || inlineInPack(api, logical, value)) continue;
        const previous = blobKeyOf(logical, row);
        const key = nextBlobKey(state, id, previous, taken);
        const body = Buffer.from(value, 'base64');
        rowMoves.push({ logical, id, value, key, previous });
        bytes += body.length;
        yield { key, body, options: { contentType: row.mimetype ?? undefined } };
      }
    }
  }
  if (state.files) await putObjects(state.files, fileBodies());
  if (state.annotations) await putObjects(state.annotations, rowBodies());
  if (!fileMoves.length && !rowMoves.length) return null;
  const counts = { files: 0, annotations: 0, attachments: 0, bytes };
  const replaced = [];
  // Written whole: a journal would keep the moved bytes in the state file until its next rewrite.
  await store.transact(
    () => {
      const current = store.state.dataverse?.files ?? {};
      for (const { id, data } of fileMoves) {
        const entry = current[id];
        if (entry?.data !== data) continue;
        entry.key = fileKey(id);
        delete entry.data;
        counts.files += 1;
      }
      const rowsOf = Object.fromEntries(
        Object.entries(ID_COLUMN).map(([logical, idColumn]) => [
          logical,
          rowsById(store.state.tables[logical] ?? [], idColumn),
        ]),
      );
      for (const { logical, id, value, key, previous } of rowMoves) {
        const column = ATTACHMENT_COLUMNS[logical];
        const row = rowsOf[logical].get(id);
        if (row?.[column] !== value) continue;
        row[column] = null;
        row.__blobkey = key;
        if (previous) replaced.push(previous);
        counts[logical === 'annotation' ? 'annotations' : 'attachments'] += 1;
      }
    },
    { checkpoint: true },
  );
  if (replaced.length) released(api, state, replaced);
  report(state, {
    code: 'STORAGE_MIGRATED',
    message: `Moved ${counts.files} file(s), ${counts.annotations} note(s) and ${counts.attachments} attachment(s) (${bytes} bytes) from state to storage providers.`,
    counts,
  });
  return counts;
}

// Removes file entries whose row is gone (bytes of rows deleted before this module ran) and provider objects under files/
// and annotations/ that no entry, row, recycle-bin snapshot or open upload session references.
// EmptyRecycleBin drops snapshot rows without record events, so the bytes they held wait for this sweep.
// Objects are listed first and judged in one transaction afterwards: an in-flight key (bytes put before their row commits) is
// skipped, and a delete is conditional on the listed ETag, so bytes put again under a listed key are kept.
// With an outbox provider (api.providers.outbox) its sweep runs too; its counts are `outbox`.
// Inside a transaction (a reset, an import) the objects go once it has committed: when it rolls back, its rows need them.
/* NOSONAR: preserve sweep await boundaries */ async function sweep(api, state) {
  const { store } = api;
  let entries = 0,
    stale = [];
  if (state.files || state.annotations) {
    // Listed here and not with listObjects: the transaction starts in the turn of the last page, before other work can run.
    const listed = [];
    for (const [prefix, provider] of [
      ['files/', state.files],
      ['annotations/', state.annotations],
    ]) {
      let continuation = null;
      while (provider) {
        const page = await provider.list(prefix, { pageSize: 5000, continuation });
        for (const item of page.items) listed.push({ key: item.key, etag: item.etag ?? '*' });
        continuation = page.continuation;
        if (!continuation) break;
      }
    }
    ({ entries, stale } = await store.transact(
      () => {
        const files = store.state.dataverse?.files ?? {};
        const { fileLive } = liveness(store);
        const dead = Object.entries(files)
          .filter(([id, entry]) => entry && !fileLive(id, entry))
          .map(([id]) => id);
        for (const id of dead) delete files[id];
        const referenced = new Set(
          Object.values(files)
            .map((entry) => entry?.key)
            .filter(Boolean),
        );
        for (const held of [heldBlobKeys(store), openUploadKeys(api)]) for (const key of held) referenced.add(key);
        return {
          entries: dead.length,
          stale: listed.filter(({ key }) => !referenced.has(key) && !state.inflight.has(key) && !exporting(state, key)),
        };
      },
      { incremental: true, cloneResult: false },
    ));
  }
  const remove = async () => {
    const removed = await deleteRouted(state, stale, 'An unreferenced object was not deleted');
    if (removed || entries)
      report(state, {
        code: 'STORAGE_SWEPT',
        message: `Removed ${removed} unreferenced storage object(s) and ${entries} orphaned file entr${entries === 1 ? 'y' : 'ies'}.`,
        removed,
        entries,
      });
    const outbox = api.providers?.outbox;
    return { removed, entries, ...(outbox?.sweep ? { outbox: await outbox.sweep() } : {}) };
  };
  if (!store.inTransaction()) return remove();
  store.onCommit(
    () =>
      void trackEffect(state, state.detached(remove), 'STORAGE_DELETE_FAILED', 'Unreferenced objects were not deleted'),
  );
  return { removed: stale.length, entries };
}

// Checks once that every key a file entry, note, attachment or recycle-bin snapshot references exists in its provider (a pack
// DATA file committed without its private <stateDir>/blobs, a cleaned state directory). One summarised STORAGE_OBJECTS_MISSING
// with the count and the first keys; a provider that cannot answer is not judged here.
async function verifyReferenced(api, state) {
  const keys = referencedStorageKeys(api.store);
  const missing = [];
  for (const key of keys) {
    const provider = key.startsWith('files/') ? state.files : state.annotations;
    if (!provider) continue;
    const head = await provider.head(key).catch((error) => (missingObject(error) ? null : undefined));
    if (head === undefined) break; // the provider cannot answer (unavailable): reads report per row instead
    if (head === null) missing.push(key);
  }
  if (missing.length)
    report(state, {
      severity: 'error',
      code: 'STORAGE_OBJECTS_MISSING',
      count: missing.length,
      keys: missing.slice(0, 5),
      message: `${missing.length} referenced storage object(s) are missing from their provider (first: ${missing.slice(0, 5).join(', ')}); those rows read with a null body.`,
    });
  state.unresolved = missing.length;
}
function referencedStorageKeys(store) {
  const keys = heldBlobKeys(store);
  for (const entry of Object.values(store.state.dataverse?.files ?? {}))
    if (entry?.key && entry.data == null) keys.add(entry.key);
  return keys;
}

/** install(api, { storage, diagnostic }): storage is a storage router (forRoute) or one provider; default api.providers.storage. */
async function install(api, { storage, diagnostic } = {}) {
  const { store, recordHooks } = api;
  storage ??= api.providers?.storage ?? null;
  const state = {
    diagnostic: diagnostic ?? null,
    diagnostics: [],
    pending: new Set(),
    flushing: /** @type {Promise<void> | null} */ (null),
    inflight: new Map(),
    // Keys that running exports read, with their count, and those of them a release or a sweep passed over.
    exports: new Map(),
    skipped: new Set(),
    // How many referenced objects the last check (start, reset, import) did not find.
    unresolved: 0,
    closed: false,
    missing: new Set(),
    // Provider puts started by beforeWrite, by row id: afterWrite awaits them (an async drive waits, a sync SDK drive defers
    // them as SDK_DEFERRED_EFFECT) and a read of the row waits for its put before fetching the bytes.
    puts: new Map(),
    // Sync SDK writes: the body stays inline until its put succeeds; the pending move waits here for afterWrite, by row id.
    syncPending: new Map(),
    // Provider puts started by beforeWrite and deferred effects of sync SDK writes (they finish after the call
    // returned); settle waits for them.
    effects: new Set(),
    // Bound here, outside any request: work started through it runs outside the caller's transaction context.
    detached: AsyncResource.bind((fn) => fn()),
  };
  state.files = routeOf(state, storage, ROUTES.files);
  state.annotations = routeOf(state, storage, ROUTES.annotations);
  states.set(api, state);
  const release = (keys) => released(api, state, keys);
  api.storageRouting = {
    settle: async () => {
      while (state.flushing || state.effects.size) await Promise.all([state.flushing, ...state.effects]);
    },
    sweep: () => sweep(api, state),
    openExport: () => openExport(api, state),
    missingObjects: () => state.unresolved,
    verify: () => verifyReferenced(api, state),
    diagnostics: () => [...state.diagnostics],
    pendingSyncWrites: () => state.syncPending.size,
  };

  // A deleted row's file entries and blobs go once the delete has committed (cascades and portal deletes included).
  state.unsubscribe = store.addCommittedEvents((events) => {
    const keys = events
      .filter((event) => event.operation === 'delete')
      .flatMap((event) => storedKeysOf(store, event.entity, event.row));
    if (keys.length) release(keys);
  });
  if (state.files || state.annotations) {
    setFileStorage(api, {
      files: state.files,
      annotations: state.annotations,
      released: release,
      hold: (key) => hold(state, key),
      holdWrite: (key) => holdWrite(api, state, key),
      moveInline: (fileId) => trackEffect(state, moveInlineFile(api, state, fileId)),
      missing: (logical, id, key) => reportMissing(state, logical, id, key),
      failed: (logical, id, key) => putFailed(state, logical, id, key),
    });
    hydrateResponses(api);
    if (state.annotations) {
      recordHooks.add(
        'beforeWrite',
        (c, mapping, info) => externalise(api, state, mapping, info),
        'dataverse-storage-routing',
      );
      recordHooks.add(
        'afterWrite',
        (c, mapping, { id, sync }) =>
          ATTACHMENT_COLUMNS[mapping.logicalName] ? afterStored(api, state, mapping.logicalName, id, sync) : undefined,
        'dataverse-storage-routing',
      );
      recordHooks.add(
        'project',
        (c, mapping, formatted) => hydrate(api, c, mapping, formatted),
        'dataverse-storage-routing',
      );
    }
    await migrate(api, state);
  }
  await sweep(api, state);
  // A start that fails keeps the files its state still names, so it removes none before it has succeeded.
  await afterStart(() => compact(state));
  await verifyReferenced(api, state);
}

// What an interrupted process left in the providers and no index names: partial files, objects stored just before it ended.
async function compact(state) {
  for (const provider of new Set([state.files, state.annotations]))
    try {
      await provider?.compact?.();
    } catch (error) {
      report(state, {
        severity: 'warning',
        code: 'STORAGE_COMPACT_FAILED',
        message: `Unused storage files were not removed: ${error.message}`,
      });
    }
}

// Drops the put entry, and the pending synchronous move, that still belong to this write once it has settled.
function forgetPut(state, id, put) {
  if (state.puts.get(id) === put) state.puts.delete(id);
  if (state.syncPending.get(id)?.put === put) state.syncPending.delete(id);
}

// A synchronous write keeps the body inline; otherwise the column is nulled and the row points at the body's key.
function linkRow(data, column, key, sync) {
  if (sync) data.__blobkey = null;
  else {
    // The stored row keeps the size of the body it no longer holds (platform-settings.mjs stampAttachmentSize).
    data.filesize ??= Buffer.byteLength(data[column], 'base64');
    data[column] = null;
    data.__blobkey = key;
  }
}

// The write's committed row references the key, or a pending move of a synchronous write still holds it: nothing to release.
function keyTaken(api, state, mapping, id, key) {
  if (state.inflight.has(key)) return true;
  const logical = mapping.logicalName,
    rows = api.store.tableRows(logical),
    index = api.store.rowIndex(mapping, rows, id);
  return index >= 0 && blobKeyOf(logical, rows[index]) === key;
}

// A create whose id is a stored row's id: the store refuses it after the beforeWrite hooks.
function refusedCreate(api, mapping, info, id) {
  return (
    info.operation === 'create' &&
    !info.existing &&
    api.store.rowIndex(mapping, api.store.tableRows(mapping.logicalName), id) >= 0
  );
}

// beforeWrite: a canonical base64 body moves to annotations/<rowId>/<n>; the row keeps a null column and its key. The size
// rule runs here because the record pipeline's attachment policy only sees inline bodies. Non-canonical text stays inline
// so it reads back exactly as written. Rows a module writes with __blobkey already set (block commits) pass through.
function externalise(api, state, mapping, info) {
  const { operation, data, existing } = info;
  const logical = mapping.logicalName,
    column = ATTACHMENT_COLUMNS[logical];
  if (!column || !data || !['create', 'update', 'upsert'].includes(operation)) return undefined;
  if (!Object.hasOwn(data, column) || Object.hasOwn(data, '__blobkey')) return undefined;
  const value = data[column];
  const previous = existing ? blobKeyOf(logical, existing) : null;
  // An empty body has no bytes to move: it stays on the row as written.
  if (value == null || value === '') {
    if (previous) {
      data.__blobkey = null;
      released(api, state, [previous]);
    }
    return undefined;
  }
  if (!canonical(value)) return undefined;
  assertAttachmentSize(api.store.state, Buffer.byteLength(value));
  if (inlineInPack(api, logical, value)) {
    if (previous) {
      data.__blobkey = null;
      released(api, state, [previous]);
    }
    return undefined;
  }
  let id = guidKey(existing?.[mapping.idColumn] ?? data[mapping.idColumn]);
  // A missing id is generated. A create that names a stored row's id is refused by the store after this hook: it
  // must not put to that row's live key.
  if (!id) data[mapping.idColumn] = id = (api.ids?.uuid?.() ?? randomUUID()).toLowerCase();
  else if (refusedCreate(api, mapping, info, id)) return undefined;
  const key = nextBlobKey(state, id, previous);
  // A synchronous SDK write keeps the body inline: its put cannot fail the call, so afterWrite moves the body once the put
  // has succeeded. The HTTP write points the row at the key now, and a rejected put rolls the row write back.
  linkRow(data, column, key, info.sync);
  if (previous) released(api, state, [previous]);
  // The hook itself stays synchronous (an SDK drive refuses an async pre hook); the put is awaited by afterWrite and by readers.
  // A rejected put makes afterWrite reject, which rolls the row write back. The entry ends when that write settles.
  const put = state.annotations
    .put(key, Buffer.from(value, 'base64'), { contentType: data.mimetype ?? existing?.mimetype ?? undefined })
    .then(
      () => undefined,
      () => {
        throw putFailed(state, logical, id, key);
      },
    );
  put.catch(() => {});
  state.puts.set(id, put);
  if (info.sync) state.syncPending.set(id, { logical, id, column, key, value, put });
  // Settled after the write: a synchronous write's afterWrite consumes its pending move, so one still here belongs to a write
  // that did not commit.
  const settled = holdWrite(api, state, key, () => forgetPut(state, id, put));
  // The put belongs to the write even when the write is refused: settle waits for both, and then the key is released
  // unless the write's committed row (or a pending move) took it.
  const done = Promise.all([settled, put.catch(() => {})])
    .then(() =>
      state.detached(() => (keyTaken(api, state, mapping, id, key) ? undefined : released(api, state, [key]))),
    )
    .finally(() => state.effects.delete(done));
  state.effects.add(done);
  return undefined;
}

// A failed provider put answers a storage failure. The answer names no provider detail; the diagnostic holds the row and
// the key, never the provider error.
function putFailed(state, logical, id, key) {
  report(state, {
    severity: 'error',
    code: 'STORAGE_WRITE_FAILED',
    entity: logical,
    id,
    key,
    message: `The stored body of ${logical} ${id} (key ${key}) was not written; the write was rolled back.`,
  });
  return new DataError(
    'The body could not be written to its storage provider; the write was rolled back.',
    503,
    'STORAGE_WRITE_FAILED',
  );
}

// afterWrite: an HTTP write answers its put (a rejection rolls the row back). A synchronous SDK write answers the move of its
// body as a deferred effect, which finishes after the call returned; a write with no pending move answers nothing.
function afterStored(api, state, logical, id, sync) {
  const key = guidKey(id);
  const pending = state.syncPending.get(key);
  state.syncPending.delete(key);
  if (!sync) return state.puts.get(key);
  return pending?.logical === logical ? trackEffect(state, moveToProvider(api, state, pending)) : undefined;
}

// Effects of synchronous SDK writes: a failed effect is a warning, never an unhandled rejection.
function trackEffect(
  state,
  work,
  code = 'STORAGE_MOVE_FAILED',
  failure = 'Inline content was not moved to its storage provider',
) {
  const effect = work
    .catch((error) => report(state, { severity: 'warning', code, message: `${failure}: ${error.message}` }))
    .finally(() => state.effects.delete(effect));
  state.effects.add(effect);
  return effect;
}

// Deferred move of a synchronous SDK write's body: once its put succeeded, the row swaps the inline body for the key, if it
// still holds that body. A failed put keeps the inline body (its failure is already reported); a key no row takes is released.
async function moveToProvider(api, state, pending) {
  const { store } = api;
  const { logical, id, column, key, value, put } = pending;
  const unhold = hold(state, key);
  let moved = false;
  try {
    if (
      await put.then(
        () => true,
        () => false,
      )
    )
      moved = await state.detached(() =>
        store.transact(() => swapInline(store, logical, id, column, key, value), { tracked: true }),
      );
  } finally {
    unhold();
  }
  if (!moved) released(api, state, [key]);
}

// Deferred move of a file a synchronous SDK call uploaded: its committed entry swaps the inline bytes for the key once the
// put succeeded. After a failed put the bytes stay in state, where every read finds them, and the next start moves them.
// They stay there too while an export reads other bytes under this key.
async function moveInlineFile(api, state, fileId) {
  const { store } = api,
    entryOf = () => store.state.dataverse?.files?.[fileId],
    entry = entryOf(),
    key = fileKey(fileId);
  if (!state.files || entry?.data == null || state.exports.has(key)) return;
  const { data, mimeType } = entry,
    unhold = hold(state, key);
  let moved;
  try {
    await state.files.put(key, Buffer.from(data, 'base64'), { contentType: mimeType });
    moved = await state.detached(() =>
      store.transact(
        () => {
          const current = entryOf();
          if (current?.data !== data) return false;
          current.key = key;
          delete current.data;
          return true;
        },
        { tracked: true },
      ),
    );
  } finally {
    unhold();
  }
  if (!moved) released(api, state, [key]);
}

// The migration's row write for a body moved to a provider: the inline body is replaced by its key, in one transaction.
function swapInline(store, logical, id, column, key, value) {
  const row = (store.state.tables[logical] ?? []).find((r) => guidKey(r[ID_COLUMN[logical]]) === id);
  if (row?.[column] !== value) return false;
  row[column] = null;
  row.__blobkey = key;
  return true;
}

// project: the internal key never leaves; a carried, empty body column is read from its provider before the response leaves.
function hydrate(api, c, mapping, formatted) {
  const logical = mapping.logicalName,
    column = ATTACHMENT_COLUMNS[logical];
  if (!column) return;
  let rows = null;
  // One id map per request and table: the hook runs once per formatted row of a list.
  const rowsOf = () => {
    const cache = c && typeof c === 'object' ? (requestRows.get(c) ?? requestRows.set(c, new Map()).get(c)) : new Map();
    if (!cache.has(logical))
      cache.set(
        logical,
        new Map(api.store.tableRows(logical).map((stored) => [guidKey(stored[mapping.idColumn]), stored])),
      );
    return cache.get(logical);
  };
  for (const row of [].concat(formatted ?? []) /* NOSONAR: preserve concat spreadability semantics */) {
    if (!row || typeof row !== 'object') continue;
    delete row.__blobkey;
    if (!Object.hasOwn(row, column) || row[column] != null) continue;
    rows ??= rowsOf();
    const id = guidKey(row[mapping.idColumn]),
      key = blobKeyOf(logical, rows.get(id));
    // A missing object reads as a null body (STORAGE_OBJECT_MISSING); a $value read of it answers 404 with that code.
    if (key)
      deferBytes(c, row, column, () => storedBody(api, logical, id, key, { strict: c?.route?.kind === 'value' }));
  }
}

async function reset(api) {
  const state = states.get(api);
  if (!state) return;
  if (state.files || state.annotations) await migrate(api, state);
  await sweep(api, state);
  state.missing.clear();
  await verifyReferenced(api, state);
}

async function close(api) {
  const state = states.get(api);
  if (state) state.closed = true;
  state?.unsubscribe?.();
  while (state?.flushing || state?.effects.size) await Promise.all([state.flushing, ...state.effects]);
}

/**
 * A note or attachment row's body as base64 (inline or read from its provider), for hosts that read rows directly. A key its
 * provider no longer has reads as null with STORAGE_OBJECT_MISSING; strict (a $value read) throws 404 STORAGE_OBJECT_MISSING.
 */
export async function attachmentBody(api, logical, row, { strict = false } = {}) {
  const column = ATTACHMENT_COLUMNS[logical];
  if (!column || !row) return null;
  if (row[column] != null) return row[column];
  const key = blobKeyOf(logical, row);
  return key ? storedBody(api, logical, guidKey(row[ID_COLUMN[logical]]), key, { strict }) : null;
}

/** Capability record: behaviour with storage routes, contract when bytes stay in state. */
function describe(api) {
  const state = api ? states.get(api) : null;
  const level = state?.files || state?.annotations ? 'behaviour' : 'contract';
  return {
    name: NAME,
    version: 1,
    kind: 'dataverse-extension',
    level,
    operations: [
      { name: 'dataverseFiles', level: state?.files ? 'behaviour' : 'contract' },
      { name: 'annotations', level: state?.annotations ? 'behaviour' : 'contract' },
      { name: 'attachments', level: state?.annotations ? 'behaviour' : 'contract' },
      { name: 'sweep', level },
    ],
    requires: [`provider:storage/${ROUTES.files}`, `provider:storage/${ROUTES.annotations}`],
    principal: 'runtime',
    stateOwner: 'store',
    lifecycle: 'in-process',
  };
}

export const EXTENSION = { name: NAME, install, reset, close, describe };
