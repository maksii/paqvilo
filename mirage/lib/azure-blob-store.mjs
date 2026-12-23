// Containers and blobs behind the local Blob endpoint. Bytes and content types live in a storage provider under the keys the
// flow Blob connector uses, so both see the same blobs. What a provider does not keep (containers, metadata, index tags,
// other HTTP headers, creation time, block lists) is state in simulator.azureBlobs; an entry counts only while its ETag is
// the stored object's, because a flow may have replaced the blob since.
import { createHash } from 'node:crypto';
import { AzureStorageError } from './azure-storage-errors.mjs';
import { blobContainerKey, blobKey, blobNameOf } from './connector-azure-blob.mjs';
import { releaseBody } from './storage-provider.mjs';

const BLOCKS = 'workflow-blocks/';
const PAGE = 5000;
const DEFAULT_TYPE = 'application/octet-stream';
const fail = (code, detail) => new AzureStorageError(code, detail);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const ordinal = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

async function objects(provider, prefix) {
  const items = [];
  let continuation;
  do {
    const page = await provider.list(prefix, { pageSize: PAGE, continuation });
    items.push(...page.items);
    continuation = page.continuation;
  } while (continuation);
  return items;
}
/** Deletes objects, in one step where the provider can: a write of its index for each block of a large blob takes seconds. */
async function deleteAll(provider, items) {
  if (provider.deleteMany) await provider.deleteMany(items.map(({ key }) => ({ key })));
  else for (const { key } of items) await provider.delete(key);
}
/** The accounts with containers in `state`, whatever endpoints the runtime has now. */
export const blobAccountsOf = (state) =>
  new Set(Object.keys(state.simulator?.azureBlobs ?? {}).map((id) => id.slice(0, id.indexOf('/'))));
/** Deletes the bytes of every blob of these accounts. */
export async function clearBlobs(providers, accounts) {
  for (const provider of providers) for (const account of accounts) await sweep(account, '', provider);
}
async function sweep(account, below, provider) {
  for (const root of [blobContainerKey(account, ''), `${BLOCKS}${account}/`])
    await deleteAll(provider, await objects(provider, root + below));
}

/**
 * bindings: the connections' [{ account, container, storage }]. providerOf(storage id) returns a guarded storage provider;
 * defaultStorage holds containers without a connection.
 */
export function createBlobStore({ store, bindings, providerOf, defaultStorage }) {
  const containerId = (account, container) => `${account}/${container}`;
  const bound = new Map(bindings.map((item) => [containerId(item.account, item.container), item]));
  const registry = () => store.state.simulator?.azureBlobs ?? {};
  const entryOf = (id) => (Object.hasOwn(registry(), id) ? registry()[id] : null);
  const providerFor = (id) => providerOf(bound.get(id)?.storage ?? defaultStorage);
  const now = () => new Date(store.clock.now()).toISOString();
  const etag = () => `"0x${store.ids.uuid().replaceAll('-', '').slice(0, 16).toUpperCase()}"`;
  const change = (fn) =>
    store.serviceTransact(() => {
      store.state.simulator ??= {};
      store.state.simulator.azureBlobs ??= {};
      return fn(store.state.simulator.azureBlobs);
    });
  // One writer per blob: the object and its state entry change together.
  const locks = new Map();
  async function exclusive(name, fn) {
    const previous = locks.get(name) ?? Promise.resolve();
    const run = previous.then(fn);
    const settled = run.then(
      () => {},
      () => {},
    );
    locks.set(name, settled);
    try {
      return await run;
    } finally {
      if (locks.get(name) === settled) locks.delete(name);
    }
  }

  // --- Containers
  const fresh = (metadata = {}) => ({ etag: etag(), created: now(), lastModified: now(), metadata, blobs: {} });
  /** The container's properties, or null. A connection's container exists without being created, until it is deleted. */
  async function container(account, name) {
    const id = containerId(account, name),
      entry = entryOf(id);
    if (entry && !entry.deleted) return { name, ...entry };
    if (bound.has(id) && !entry) return { name, ...(await change((all) => (all[id] ??= fresh()))) };
    const page = await providerFor(id).list(blobContainerKey(account, name), { pageSize: 1 });
    if (!page.items.length) return null;
    return { name, ...(await change((all) => (all[id] = fresh()))) }; // a flow wrote into it again
  }
  async function existing(account, name) {
    const found = await container(account, name);
    if (!found) throw fail('ContainerNotFound');
    return found;
  }
  async function createContainer(account, name, metadata) {
    if (await container(account, name)) throw fail('ContainerAlreadyExists');
    return change((all) => (all[containerId(account, name)] = fresh(metadata)));
  }
  async function setContainerMetadata(account, name, metadata) {
    await existing(account, name);
    return change((all) =>
      Object.assign(all[containerId(account, name)], { metadata, etag: etag(), lastModified: now() }),
    );
  }
  async function deleteContainer(account, name) {
    await existing(account, name);
    const id = containerId(account, name);
    await sweep(account, `${name}/`, providerFor(id));
    await change((all) => {
      if (bound.has(id)) all[id] = { deleted: true };
      else delete all[id];
    });
  }
  async function containers(account) {
    const names = new Set([...Object.keys(registry()), ...bound.keys()]);
    const found = [];
    for (const id of names)
      if (id.startsWith(`${account}/`)) found.push(await container(account, id.slice(account.length + 1)));
    return found.filter(Boolean).toSorted((a, b) => ordinal(a.name, b.name));
  }

  // --- Blobs
  function locate(account, name, blob) {
    const id = containerId(account, name);
    return { id, name: blob, key: blobKey(account, name, blob), provider: providerFor(id) };
  }
  const blobEntry = (target, item) => {
    const blobs = entryOf(target.id)?.blobs ?? {};
    const entry = Object.hasOwn(blobs, target.name) ? blobs[target.name] : null;
    return entry?.etag === item.etag ? entry : null;
  };
  const view = (target, item) => {
    const entry = blobEntry(target, item);
    return {
      name: target.name,
      size: item.size,
      etag: item.etag,
      lastModified: item.lastModified,
      created: entry?.created ?? item.lastModified,
      contentType: item.contentType ?? entry?.contentType ?? DEFAULT_TYPE,
      headers: entry?.headers ?? {},
      metadata: entry?.metadata ?? {},
      tags: entry?.tags ?? {},
      blocks: entry?.blocks ?? [],
    };
  };
  async function head(account, name, blob) {
    await existing(account, name);
    const target = locate(account, name, blob);
    const item = await target.provider.head(target.key);
    return item && view(target, item);
  }
  async function found(account, name, blob) {
    const item = await head(account, name, blob);
    if (!item) throw fail('BlobNotFound');
    return item;
  }
  const record = (target, item, entry) =>
    change((all) => {
      // Defined, not assigned: `__proto__` is a valid blob name.
      Object.defineProperty(all[target.id].blobs, target.name, {
        value: { ...entry, etag: item.etag, contentType: item.contentType },
        configurable: true,
        enumerable: true,
        writable: true,
      });
    });
  // guard(current) throws when the request's conditions do not hold. The provider repeats the check on the ETag it saw,
  // because a flow action writes without this lock.
  const unchangedSince = (current) => (current ? { ifMatch: current.etag } : { ifNoneMatch: '*' });
  async function write(target, current, body, { contentType, ...entry }) {
    const item = await target.provider.put(target.key, body, {
      ...unchangedSince(current),
      contentType: contentType || DEFAULT_TYPE,
    });
    await record(target, item, { created: current?.created ?? item.lastModified, ...entry });
    return view(target, item);
  }
  /** Writes a blob: properties are { contentType, headers, metadata, tags }. */
  async function put(account, name, blob, body, properties, guard) {
    await existing(account, name);
    const target = locate(account, name, blob);
    return exclusive(target.key, async () => {
      const current = await head(account, name, blob);
      guard(current);
      return write(target, current, body, { ...properties, blocks: [] });
    });
  }
  /** Changes a blob's metadata or HTTP headers: a new version of the same bytes, as each of these writes has its own ETag. */
  async function update(account, name, blob, changes, guard) {
    const target = locate(account, name, blob);
    return exclusive(target.key, async () => {
      const current = await found(account, name, blob);
      guard(current);
      const { contentType, headers, metadata, tags, blocks } = { ...current, ...changes };
      const source = await target.provider.get(target.key);
      try {
        return await write(target, current, source.body, { contentType, headers, metadata, tags, blocks });
      } finally {
        releaseBody(source.body); // a write that fails early has not read it
      }
    });
  }
  /** Index tags are no part of a blob's version: its ETag stays. */
  async function setTags(account, name, blob, tags, guard) {
    const target = locate(account, name, blob);
    return exclusive(target.key, async () => {
      const current = await found(account, name, blob);
      guard(current);
      const { created, contentType, headers, metadata, blocks, etag: version } = current;
      await record(target, { etag: version, contentType }, { created, headers, metadata, blocks, tags });
    });
  }
  async function remove(account, name, blob, guard) {
    const target = locate(account, name, blob);
    return exclusive(target.key, async () => {
      const current = await found(account, name, blob);
      guard(current);
      await target.provider.delete(target.key, { ifMatch: current.etag });
      await change((all) => {
        delete all[target.id].blobs[blob];
      });
    });
  }
  const read = (account, name, blob, options) => {
    const target = locate(account, name, blob);
    return target.provider.get(target.key, options);
  };
  /** Every blob of the container in name order; contentType needs a separate read for a blob a flow wrote. */
  async function list(account, name) {
    await existing(account, name);
    const provider = providerFor(containerId(account, name)),
      root = blobContainerKey(account, name);
    const items = (await objects(provider, root)).map((item) => ({
      item,
      name: blobNameOf(item.key.slice(root.length)),
    }));
    return items
      .toSorted((a, b) => ordinal(a.name, b.name))
      .map(({ item, name: blob }) => ({
        name: blob,
        details: async () => view(locate(account, name, blob), item.contentType ? item : await headOf(provider, item)),
      }));
  }
  const headOf = async (provider, item) => (await provider.head(item.key)) ?? item;
  /** The blobs whose tags pass matches(container, tags), across the account or in one container. */
  async function findByTags(account, only, matches) {
    const results = [];
    for (const { name, blobs } of only ? [await existing(account, only)] : await containers(account))
      for (const [blob, { tags = {} }] of Object.entries(blobs))
        if (Object.keys(tags).length && matches(name, tags)) {
          // The entry may describe a blob that a flow has replaced or deleted since.
          const current = await head(account, name, blob);
          if (current && Object.keys(current.tags).length) results.push({ container: name, name: blob, tags });
        }
    // The order of the names the pages continue after: container `a-b` comes before `a/`.
    const place = ({ container: owner, name }) => `${owner}/${name}`;
    return results.sort((a, b) => ordinal(place(a), place(b)));
  }

  // --- Blocks: staged as objects of their own until a block list names them.
  const stagingPrefix = (account, name, blob) => `${BLOCKS}${account}/${name}/${sha256(blob)}/`;
  const blockKey = (prefix, id) => prefix + Buffer.from(id).toString('hex');
  async function stage(account, name, blob, id, body) {
    await existing(account, name);
    const { provider } = locate(account, name, blob); // also refuses a name the store cannot hold
    await provider.put(blockKey(stagingPrefix(account, name, blob), id), body, {});
  }
  async function stagedBlocks(account, name, blob) {
    const { provider } = locate(account, name, blob),
      prefix = stagingPrefix(account, name, blob);
    const items = await objects(provider, prefix);
    return items.map(({ key, size }) => ({ id: Buffer.from(key.slice(prefix.length), 'hex').toString(), size, key }));
  }
  /** Writes the blob from a block list: [{ id, from: 'Latest' | 'Uncommitted' | 'Committed' }]. */
  async function commit(account, name, blob, entries, properties, guard) {
    await existing(account, name);
    const target = locate(account, name, blob);
    return exclusive(target.key, async () => {
      const current = await head(account, name, blob);
      guard(current);
      const staged = new Map((await stagedBlocks(account, name, blob)).map((block) => [block.id, block]));
      const committed = committedBlocks(current);
      const blocks = entries.map(({ id, from }) => {
        const block =
          (from === 'Committed' ? null : staged.get(id)) ?? (from === 'Uncommitted' ? null : committed.get(id));
        if (!block) throw fail('InvalidBlockList');
        return block;
      });
      async function* content() {
        for (const { key, range } of blocks) {
          if (range && range.end < range.start) continue;
          yield* (await target.provider.get(key ?? target.key, range ? { range } : {})).body;
        }
      }
      const result = await write(target, current, content(), {
        ...properties,
        blocks: blocks.map(({ id, size }) => ({ id, size })),
      });
      await deleteAll(target.provider, [...staged.values()]);
      return result;
    });
  }
  // A committed block is a range of the blob it was committed to.
  function committedBlocks(current) {
    const blocks = new Map();
    let start = 0;
    for (const { id, size } of current?.blocks ?? []) {
      blocks.set(id, { id, size, range: { start, end: start + size - 1 } });
      start += size;
    }
    return blocks;
  }

  return {
    container,
    existing,
    createContainer,
    setContainerMetadata,
    deleteContainer,
    containers,
    head,
    found,
    put,
    update,
    setTags,
    remove,
    read,
    list,
    findByTags,
    stage,
    stagedBlocks,
    commit,
    /** Deletes the bytes of every blob of these accounts; the state sections are the reset's own. */
    clear: (accounts) =>
      clearBlobs(
        new Set([defaultStorage, ...bindings.map(({ storage }) => storage)].map((id) => providerOf(id))),
        accounts,
      ),
  };
}
