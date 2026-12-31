import { assertKnownOptions } from './known-options.mjs';
import { requiredArgument } from './required-argument.mjs';
import { createJsonTextCoalescer } from './json-text.mjs';
import { createReadStream } from 'node:fs';
import { open, stat, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { DataError } from './data-error.mjs';
import {
  createFragmentAssembler,
  jsonChunks,
  jsonFragmentRecords,
  parseJsonStream,
  hashStateFile,
  writeJsonStream,
} from './state-stream.mjs';
import { pagedRecordsOf, recordTablesCreated } from './record-tables.mjs';
import { hasRecordGraph } from './record-clone.mjs';
import { encodeRecordReferences, decodeRecordReferences, restoreRecordReferences } from './record-state.mjs';
import { cloneStateData } from './state-clone.mjs';
import { waitOutSharingHold } from './record-file-lease.mjs';
import { applyMember, FileSections } from './state-members.mjs';
import { textLines } from './text-lines.mjs';
import { keepLength, keepOriginal } from './start-writes.mjs';
import { assertSectionShapes } from './state-import.mjs';

const magicOf = (format) => `{"$paqvilo":"mirage-state-journal-v${format}"}\n`;
// v1 holds plain operations and v2 adds record references. v3 has both and the member operations of a large section
// (state-members.mjs), which earlier releases cannot apply: they refuse its header as a newer format.
const FORMATS = new Map([1, 2, 3].map((format) => [magicOf(format), format]));
const FORMAT = 3;
// A journal header of a later format: v4 and above.
const NEWER_MAGIC = /^\{"\$paqvilo":"mirage-state-journal-v([4-9]|[1-9]\d+)"/;
// The committed transactions after a checkpoint may take as many bytes as the checkpoint itself. A commit that needs more
// writes a checkpoint; half of it makes a compaction due. A checkpoint below the threshold (0 journals a state of any
// size) may be followed by this many: a state smaller than its own changes would write a checkpoint with every commit.
const MINIMUM_TAIL_BYTES = 16 * 1024 * 1024;
const overLimit = Symbol('journal limit');
const STATE_VERSION = 1;
const NO_STATE = 'StateFileInvalid';
const DATA_SECTIONS = ['tables', 'mappings', 'simulator', 'dataverse'];
const STATE_KEYS = new Set([
  'version',
  'rowVersion',
  'permissions',
  'plugins',
  'presets',
  'settings',
  'personaCatalog',
  'provenance',
  'recordDates',
  ...DATA_SECTIONS,
]);
// A smaller state is rewritten whole with every commit, as plain JSON: at this size that costs about as much as a journal
// commit, and a larger one would pay for its size (its table definitions, mostly) with every created row.
const DEFAULT_JOURNAL_THRESHOLD = 1024 * 1024;
const DEFAULT_COMPACTION_IDLE_MS = 2000;
// The characters an append collects before it writes them (state-stream.mjs WRITE_CHARACTERS).
const APPEND_CHARACTERS = 512 * 1024;
const REPLAY_BUFFER_ENTRIES = 4096;
const REPLAY_BUFFER_BYTES = 8 * 1024 * 1024;
const ROW_OPERATIONS = new Set(['table', 'insert', 'set', 'delete']);
const TABLE_OPERATION = /^\{"op":"(table|table-value|remove-table|insert|set|delete)","table":/;
const conflict = () =>
  new DataError(
    'Local state changed outside this runtime; restart the simulator from the updated state file before writing',
    409,
    'StateConflict',
  );
const newerState = (format, file) =>
  new DataError(
    file
      ? `The local state file ${file} was written by a newer Paqvilo (${format}); this release cannot read it. It is left as it is. Open it with that Paqvilo release, or pass --state <other file>.`
      : `The state was written by a newer Paqvilo (${format}); this release cannot read it. Use that Paqvilo release.`,
    400,
    'StateVersion',
  );
const noState = (file, reason) =>
  new DataError(
    `The file ${file} is not a Mirage state: ${reason}. It is left as it is. Pass the path of a state file, or of a file that does not exist yet.`,
    400,
    NO_STATE,
  );
/**
 * The failure of a state file whose content cannot be parsed or fails its integrity check: the bare parser message names
 * neither the file nor what to do, and V8's text about a damaged line quotes it. Any other failure (a lock, a
 * permission, a newer format) explains itself.
 */
function unreadableState(file, cause) {
  if (cause.code === 'EISDIR') return noState(file, 'it is a folder');
  if (!(cause instanceof SyntaxError) && cause.code !== 'StateIntegrity') return cause;
  const reason = cause.message.endsWith(' is not valid JSON') ? 'a line is not valid JSON' : cause.message;
  const message = `The local state file ${file} cannot be read: ${reason}. It is left as it is. Move it aside to start from the sources and the preset, or pass --state <other file>; put a good copy back to keep its data.`;
  const failure = new DataError(message, cause.status ?? 400, cause.code ?? NO_STATE);
  return Object.assign(failure, { cause });
}
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** The first section of another shape than a runtime starts on, or null. A newer release may have other shapes. */
function sectionReason(value) {
  if (value.version > STATE_VERSION) return null;
  if (value.personaCatalog !== undefined && !isObject(value.personaCatalog)) return 'personaCatalog must be an object';
  try {
    assertSectionShapes(value);
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    return error.message;
  }
  return null;
}
/** Why `value`, the parsed content of a JSON file, is no state, or null. A state may lack any section, even all of them. */
function noStateReason(value) {
  if (Array.isArray(value)) return 'it holds a JSON list';
  if (!isObject(value)) return 'it holds no JSON object';
  if (
    !DATA_SECTIONS.some((section) => isObject(value[section])) &&
    !Object.keys(value).every((key) => STATE_KEYS.has(key))
  )
    return 'it holds JSON without a section of a state';
  return sectionReason(value);
}
/** Refuses JSON that is no state: a runtime would start on it and write its own state over the file. */
function assertStateContent(state, file) {
  const reason = noStateReason(state);
  if (reason) throw noState(file, reason);
}
/** Refuses a state of a later version than this release writes. A state without a version is an ordinary state. */
export function assertStateVersion(state, file) {
  const version = state?.version;
  if (typeof version === 'number' && version > STATE_VERSION) throw newerState(`state version ${version}`, file);
}
// NTFS updates ChangeTime on the first read/open when last-access updates are
// enabled. That is not a content change. Retain inode, size and nanosecond mtime
// checks on Windows. Reload verifies journal checksums; the signature does not
// detect an in-place equal-size edit that deliberately restores the exact mtime.
export const stateFileSignature = (info, platform = process.platform) =>
  [info.dev, info.ino, info.size, info.mtimeNs, ...(platform === 'win32' ? [] : [info.ctimeNs])].join(':');
const signature = stateFileSignature;
const identity = (info) => [info.dev, info.ino].join(':');
const fileSignature = async (file) => signature(await stat(file, { bigint: true }));
async function firstBytes(file, length) {
  const handle = await open(file, 'r');
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(length));
    return buffer.subarray(0, bytesRead).toString();
  } finally {
    await handle.close();
  }
}
const put = (object, key, value) =>
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });

function apply(state, entry, recordReferences = false, owned = null) {
  if (recordReferences) decodeRecordReferences(entry);
  if (entry.op === 'section') put(state, entry.key, entry.value);
  else if (entry.op === 'remove-section') delete state[entry.key];
  else if (entry.op === 'member' || entry.op === 'remove-member') applyMember(state, entry, owned);
  else if (entry.op === 'table') put(state.tables, entry.table, []);
  else if (entry.op === 'table-value') put(state.tables, entry.table, entry.value);
  else if (entry.op === 'remove-table') delete state.tables[entry.table];
  else if (entry.op === 'insert') state.tables[entry.table].splice(entry.index, 0, entry.row);
  else if (entry.op === 'set') state.tables[entry.table][entry.index] = entry.row;
  else if (entry.op === 'delete') state.tables[entry.table].splice(entry.index, 1);
  else throw new DataError('Unknown local state journal operation', 500, 'StateIntegrity');
}

// A large transaction is private until its checksum verifies. Copy only a
// touched table's array, sharing unchanged rows and sections with the prefix.
// Journal operations replace rows; they never mutate a shared row's fields. A
// member operation copies the shared containers on its path.
function journalCandidate(state, recordReferences) {
  const next = { ...state };
  if (Object.hasOwn(state, 'tables')) {
    const tables = state.tables;
    if (Array.isArray(tables)) {
      next.tables = new Array(tables.length);
      for (const name of Object.keys(tables)) put(next.tables, name, tables[name]);
    } else if (tables && typeof tables === 'object') next.tables = { ...tables };
  }
  const owned = new Set(),
    members = new WeakSet();
  return {
    state: next,
    apply(entry) {
      const table = String(entry.table);
      if ((entry.op === 'insert' || entry.op === 'set' || entry.op === 'delete') && !owned.has(table)) {
        const rows = next.tables?.[table];
        if (Array.isArray(rows)) {
          put(next.tables, table, rows.slice());
          owned.add(table);
        }
      }
      apply(next, entry, recordReferences, members);
      if (entry.op === 'table') owned.add(table);
      else if (entry.op === 'remove-table') owned.delete(table);
      else if (entry.op === 'section' && entry.key === 'tables') {
        owned.clear();
        for (const name of Object.keys(entry.value ?? {})) owned.add(name);
      } else if (entry.op === 'remove-section' && entry.key === 'tables') owned.clear();
    },
  };
}

function applyJournalCandidate(pending, change) {
  if (pending.failed) return;
  try {
    pending.candidate.apply(change);
  } catch (error) {
    pending.failed = true;
    pending.error = error;
  }
}

function applyJournalCommit(storage, replay, entry, hash) {
  if (!replay.pending || entry.digest !== hash.copy().digest('hex'))
    throw new DataError('Local state journal checksum mismatch', 500, 'StateIntegrity');
  if (replay.committed) {
    if (replay.pending.failed) throw replay.pending.error;
    if (replay.pending.candidate) replay.state = replay.pending.candidate.state;
    else for (const change of replay.pending.entries) apply(replay.state, change, storage.recordReferences);
  }
  replay.pending = null;
  replay.committed = true;
}

function applyJournalBegin(replay) {
  if (replay.pending) throw new DataError('Invalid local state journal boundary', 500, 'StateIntegrity');
  replay.pending = { entries: [], bytes: 0, candidate: null, failed: false };
}

function bufferJournalChange(storage, replay, entry, alreadyHashed, entryStart, rawBytes, bytes) {
  replay.pending.entries.push(entry);
  replay.pending.bytes += alreadyHashed ? bytes - entryStart : rawBytes;
  storage.peakReplayBufferEntries = Math.max(storage.peakReplayBufferEntries, replay.pending.entries.length);
  if (replay.pending.entries.length >= REPLAY_BUFFER_ENTRIES || replay.pending.bytes >= REPLAY_BUFFER_BYTES) {
    replay.pending.candidate = journalCandidate(replay.state, storage.recordReferences);
    storage.streamedReplayTransactions++;
    for (const change of replay.pending.entries) applyJournalCandidate(replay.pending, change);
    replay.pending.entries = null;
  }
}

function applyJournalChange(storage, replay, entry, { wanted, alreadyHashed, entryStart, rawBytes, bytes }) {
  if (!replay.pending) throw new DataError('Uncommitted local state journal operation', 500, 'StateIntegrity');
  if (!wanted(entry)) return;
  if (!replay.committed) apply(replay.state, entry, storage.recordReferences);
  else if (replay.pending.candidate) applyJournalCandidate(replay.pending, entry);
  else bufferJournalChange(storage, replay, entry, alreadyHashed, entryStart, rawBytes, bytes);
}

function applyJournalEntry(
  storage,
  replay,
  entry,
  { retainText, raw, wanted, alreadyHashed, entryStart, rawBytes, bytes, hash },
) {
  if (entry.op === 'insert' || entry.op === 'set') retainText(entry.row);
  if (entry.recordRefs && storage.recordReferences) storage.referencesRead = true;
  if (entry.op === 'commit') applyJournalCommit(storage, replay, entry, hash);
  else if (entry.op === 'begin') applyJournalBegin(replay);
  else applyJournalChange(storage, replay, entry, { wanted, alreadyHashed, entryStart, rawBytes, bytes });
  if (!alreadyHashed) {
    hash.update(raw);
    bytes += rawBytes;
  }
  if (entry.op === 'commit') {
    storage.hash = hash.copy();
    storage.committedBytes = bytes;
    storage.checkpointBytes ??= bytes;
  }
  return bytes;
}

async function verifyJournalTornTail(iterator) {
  // A malformed *committed* record is corruption, not crash recovery.
  // Only a suffix with no later commit marker may be discarded.
  while (true) {
    const next = await iterator.next();
    if (next.done) return;
    let item;
    try {
      item = JSON.parse(next.value);
    } catch {
      continue;
    }
    if (item.op === 'commit')
      throw new DataError('Local state journal contains a damaged committed transaction', 500, 'StateIntegrity');
  }
}

async function* checkpoint(state) {
  for (const [key, value] of Object.entries(state)) {
    if (key !== 'tables') yield { op: 'section', key, value };
  }
  for (const [table, rows] of Object.entries(state.tables ?? {})) {
    if (pagedRecordsOf(rows)) {
      yield { op: 'table-value', table, value: rows };
      continue;
    }
    yield { op: 'table', table };
    for (let index = 0; index < rows.length; index++) yield { op: 'insert', table, index, row: rows[index] };
  }
}

// A single append contains a begin marker, bounded JSON records and a commit
// checksum. Only checksum-verified commits are visible after a restart. A torn
// tail is retained until the next locked write truncates it to committedBytes.
async function append(
  handle,
  entries,
  hash,
  start,
  { header = false, recordReferences = false, recordStorage, limit = Infinity, signal } = {},
) {
  let bytes = start,
    buffer = '',
    counted = 0;
  // The hash and the byte count take the collected text at once, not line by line. Every line is well-formed text
  // (JSON.stringify escapes a lone surrogate), so the bytes of the lines together are the bytes of each line in turn.
  const count = () => {
    if (counted === buffer.length) return;
    const text = counted ? buffer.slice(counted) : buffer;
    hash.update(text);
    bytes += Buffer.byteLength(text);
    counted = buffer.length;
  };
  const flush = async () => {
    count();
    signal?.throwIfAborted();
    if (bytes >= limit) throw overLimit;
    if (buffer) {
      const text = buffer;
      buffer = '';
      counted = 0;
      await handle.writeFile(text);
    }
  };
  // Every write waits for the thread pool and the event loop, so the lines are collected first (writeJsonStream).
  const write = (value) => {
    buffer += value;
    return buffer.length >= APPEND_CHARACTERS ? flush() : undefined;
  };
  if (header) await write(magicOf(FORMAT));
  await write('{"op":"begin"}\n');
  for await (const source of entries) {
    const entry = recordReferences ? encodeRecordReferences(source, recordStorage) : source;
    const chunks = jsonChunks(entry),
      first = chunks.next(),
      second = chunks.next();
    if (second.done) await write(first.value + '\n');
    else {
      // Large metadata sections, custom presets and large individual records
      // need not fit in one line/string either. Fragment records embed bounded
      // JSON values directly instead of escaping JSON text into strings.
      await write('{"op":"fragments","encoding":"records"}\n');
      for (const record of jsonFragmentRecords(entry)) await write(record + '\n');
      await write('{"op":"end-fragments"}\n');
    }
  }
  count();
  await write(JSON.stringify({ op: 'commit', digest: hash.copy().digest('hex') }) + '\n');
  await flush();
  await handle.sync();
  return { hash, committedBytes: bytes };
}

// r+ writes start at offset zero; use a handle positioned at the committed end through explicit write offsets, including
// after tail recovery.
function positionedAt(handle, start) {
  let position = start;
  return {
    writeFile: async (value) => {
      const buffer = Buffer.from(value);
      let offset = 0;
      while (offset < buffer.length) {
        const result = await handle.write(buffer, offset, buffer.length - offset, position);
        offset += result.bytesWritten;
        position += result.bytesWritten;
      }
    },
    sync: () => handle.sync(),
  };
}

// Takes a failed append back, and answers whether it did. Never truncate or adopt the identity of an external
// replacement. In particular, an editor's atomic rename can leave our open descriptor pointing at an unlinked file while
// the path belongs to the editor.
async function truncateOwn(file, handle, owned, bytes) {
  const written = await handle.stat({ bigint: true });
  const current = await fileSignature(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (current !== signature(written) || identity(written) !== identity(owned)) return false;
  await handle.truncate(bytes);
  await handle.sync();
  return true;
}

const copyOf = (names) => names && new Set(names);

// Follows an operation the file takes: `tables` holds the names of the tables in it, or is null while they are not known.
function followTable(tables, { op, table }) {
  if (table === undefined) return;
  if (op === 'remove-table') tables?.delete(table);
  else tables?.add(table);
}

// The operations of one transaction as the file takes them. A table is written whole, once, when it is paged (as one
// reference to its pages) or when the file does not hold it: a table that came into the state outside a saved write has no
// operation of its own, and a row operation on it could not be read back. `sectionEntries` collects the section operations
// (FileSections); `tables`, the names of the tables in the file, follows the operations.
async function* appended(entries, { state, rowVersion, sectionEntries, tables }) {
  const whole = new Set();
  const writtenWhole = ({ op, table }) => {
    if (!ROW_OPERATIONS.has(op)) return false;
    const missing = op !== 'table' && tables?.has(table) === false;
    return whole.has(table) || missing || Boolean(pagedRecordsOf(state?.tables?.[table]));
  };
  for await (const entry of entries) {
    if (entry.key !== undefined) sectionEntries.push(entry);
    if (!writtenWhole(entry)) yield entry;
    else if (!whole.has(entry.table)) {
      whole.add(entry.table);
      yield { op: 'table-value', table: entry.table, value: state.tables[entry.table] ?? [] };
    }
    if (entry.op === 'remove-table') whole.delete(entry.table);
    followTable(tables, entry);
  }
  // A version number can be taken without a save; the file always records the current counter.
  if (state && state.rowVersion !== rowVersion && !sectionEntries.some((entry) => entry.key === 'rowVersion'))
    yield { op: 'section', key: 'rowVersion', value: state.rowVersion };
}

export class StateStorage {
  constructor(
    file,
    { journalThresholdBytes = DEFAULT_JOURNAL_THRESHOLD, compactionIdleMs = DEFAULT_COMPACTION_IDLE_MS } = {},
  ) {
    for (const [name, value] of Object.entries({ journalThresholdBytes, compactionIdleMs }))
      if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative safe integer`);
    this.file = file;
    this.compactionIdleMs = compactionIdleMs;
    this.threshold = journalThresholdBytes;
    this.digest = null;
    this.signature = null;
    this.journal = false;
    // What the file holds of each section, for a journal this release may add member operations to; null otherwise.
    this.sections = null;
    // The names of the tables in the file; null while they are not known.
    this.tables = null;
  }
  /** The bytes the journal may reach before a commit writes a checkpoint instead. */
  get limitBytes() {
    const own = this.checkpointBytes;
    const small = this.threshold === 0 || own < this.threshold;
    return own + (small ? Math.max(own, MINIMUM_TAIL_BYTES) : own);
  }
  /** Whether rewriting the checkpoint is worth an idle moment: a long journal, or one this release writes to in an earlier
   * format, where every change of a section is written whole. */
  get compactionDue() {
    if (!this.journal) return false;
    return (
      (this.appended && this.format !== FORMAT) ||
      2 * (this.committedBytes - this.checkpointBytes) > this.limitBytes - this.checkpointBytes
    );
  }
  /** Notes the tables and sections of `state`, exactly as load() returned it: section changes can be journaled by member. */
  noteSections(state) {
    this.tables = new Set(Object.keys(state.tables ?? {}));
    this.sections = this.format === FORMAT ? new FileSections(state) : null;
  }
  /** Release the pages after copying their records, retaining the digest of the state just read. */
  async loadDetached(options) {
    try {
      const state = await this.load(options);
      return this.recordSession ? cloneStateData(state) : state;
    } finally {
      this.recordSession?.close();
    }
  }
  /** The state in the file, or its `sections`; content that cannot be read is refused by naming the file and what to do. */
  async load(options) {
    try {
      return await this.readState(options);
    } catch (error) {
      throw unreadableState(this.file, error);
    }
  }
  /* NOSONAR: single-pass routine, splitting it would change shared state */ async readState({
    sections,
    // Keeps each paged table as its stored descriptor (record-state.mjs recordDescriptorOf): opens and claims no page file.
    describeRecords = false,
  } = {}) {
    this.skippedFragmentEntries = 0;
    this.skippedTableEntries = 0;
    this.peakReplayBufferEntries = 0;
    this.streamedReplayTransactions = 0;
    const retainText = createJsonTextCoalescer();
    const selected = sections ? new Set(sections) : null;
    // The version is always read: it decides whether the sections can be.
    const wanted = (entry) => !selected || entry.key === 'version' || selected.has(entry.key ?? 'tables');
    // The writer puts a table operation's name first. Without the tables section
    // those lines are checksummed but not parsed.
    const skipTables = selected && !selected.has('tables');
    const before = await fileSignature(this.file);
    const prefix = await firstBytes(this.file, Buffer.byteLength(magicOf(FORMAT)));
    const newer = NEWER_MAGIC.exec(prefix);
    if (newer) throw newerState(`state journal v${newer[1]}`, this.file);
    let state;
    this.format = FORMATS.get(prefix) ?? null;
    this.recordReferences = this.format >= 2;
    this.referencesRead = false;
    this.sections = null;
    this.appended = false;
    this.checkpointBytes = undefined;
    if (this.format) {
      this.journal = true;
      state = { tables: {} };
      const hash = createHash('sha256');
      let bytes = 0,
        tail = false;
      const replay = { state, pending: null, committed: false };
      const size = Number((await stat(this.file)).size);
      const stream = createReadStream(this.file, { encoding: 'utf8' });
      const iterator = textLines(stream);
      // Checkpoint rows are applied eagerly to avoid retaining another copy of
      // millions of rows. An incomplete checkpoint is never accepted.
      try {
        while (true) {
          const next = await iterator.next();
          if (next.done) break;
          const line = next.value;
          const raw = line + '\n';
          const rawBytes = Buffer.byteLength(raw),
            entryStart = bytes;
          if (bytes + rawBytes > size) {
            tail = true;
            break;
          }
          if (bytes === 0) {
            hash.update(raw);
            bytes += Buffer.byteLength(raw);
            continue;
          }
          let entry;
          try {
            const table = skipTables && TABLE_OPERATION.exec(line);
            if (table) {
              entry = { op: table[1] };
              this.skippedTableEntries++;
            } else entry = JSON.parse(line);
          } catch (cause) {
            if (!replay.committed) throw cause;
            await verifyJournalTornTail(iterator);
            tail = true;
            break;
          }
          let alreadyHashed = false;
          if (entry.op === 'fragments') {
            hash.update(raw);
            bytes += Buffer.byteLength(raw);
            alreadyHashed = true;
            let incomplete = false;
            if (entry.encoding !== undefined && entry.encoding !== 'records')
              throw new DataError('Unknown state JSON fragment encoding', 500, 'StateIntegrity');
            const records = entry.encoding === 'records';
            // Every line up to the end marker is checksummed, parsed or not.
            async function* lines() {
              while (true) {
                const part = await iterator.next();
                if (part.done || bytes + Buffer.byteLength(part.value + '\n') > size) {
                  incomplete = true;
                  return;
                }
                hash.update(part.value + '\n');
                bytes += Buffer.byteLength(part.value + '\n');
                if (part.value === '{"op":"end-fragments"}') return;
                yield part.value;
              }
            }
            const skip = async (parts, descriptor) => {
              for await (const _part of parts) {
                void _part; // NOSONAR: void is intentional here
                /* Integrity hashes advance in lines(). */
              }
              this.skippedFragmentEntries = (this.skippedFragmentEntries ?? 0) + 1;
              return descriptor;
            };
            try {
              const parts = lines();
              if (records) {
                // The writer emits an operation's identity members before its
                // value, so an unselected operation is skipped without parsing.
                const assembler = createFragmentAssembler(retainText);
                entry = undefined;
                for await (const line of parts) {
                  await assembler.add(line);
                  const { op, key, table } = assembler.root;
                  if (assembler.rootOpen && typeof op === 'string' && (key !== undefined || table !== undefined)) {
                    const descriptor = { op, ...(key !== undefined ? { key } : { table }) };
                    if (!wanted(descriptor)) {
                      entry = await skip(parts, descriptor);
                      break;
                    }
                  }
                }
                if (!incomplete) entry ??= assembler.finish();
              } else {
                async function* chunks() {
                  for await (const line of parts) {
                    const item = JSON.parse(line);
                    if (typeof item.chunk !== 'string')
                      throw new DataError('Invalid state JSON fragment', 500, 'StateIntegrity');
                    yield item.chunk;
                  }
                }
                const legacy = chunks(),
                  first = await legacy.next();
                // The earlier encoding escapes the entry's JSON text into chunk
                // strings. Its bounded first chunk names the operation.
                const header =
                  !first.done &&
                  /^\{"op":"(section|remove-section|table|table-value|remove-table|insert|set|delete)","(key|table)":("(?:[^"\\]|\\.)*")/.exec(
                    first.value,
                  );
                const descriptor = header && { op: header[1], [header[2]]: JSON.parse(header[3]) };
                if (descriptor && !wanted(descriptor)) entry = await skip(legacy, descriptor);
                else {
                  async function* complete() {
                    if (!first.done) yield first.value;
                    yield* legacy;
                  }
                  entry = await parseJsonStream(complete(), { onObject: retainText });
                }
              }
            } catch (cause) {
              if (!incomplete || !replay.committed) throw cause;
              tail = true;
              break;
            }
            if (incomplete) {
              tail = true;
              break;
            }
          }
          bytes = applyJournalEntry(this, replay, entry, {
            retainText,
            raw,
            wanted,
            alreadyHashed,
            entryStart,
            rawBytes,
            bytes,
            hash,
          });
        }
      } finally {
        stream.destroy();
      }
      state = replay.state;
      if (!replay.committed) throw new DataError('Local state checkpoint is incomplete', 500, 'StateIntegrity');
      this.recoveredTail = Boolean(replay.pending || tail);
      this.digest = this.hash.copy().digest('hex');
    } else {
      const hash = createHash('sha256');
      async function* chunks(file) {
        // Hash bytes before decoding, preserving exact-byte conflict checks.
        const stream = createReadStream(file);
        const { StringDecoder } = await import('node:string_decoder');
        const decoder = new StringDecoder('utf8');
        for await (const chunk of stream) {
          hash.update(chunk);
          yield decoder.write(chunk);
        }
        yield decoder.end();
      }
      state = await parseJsonStream(chunks(this.file), { onObject: retainText });
      assertStateContent(state, this.file);
      this.digest = hash.digest('hex');
      // An explicit reload can switch a previously journaled file back to JSON.
      // Never append using offsets and a hash inherited from that previous file.
      this.journal = false;
      this.hash = undefined;
      this.committedBytes = undefined;
      this.recoveredTail = false;
    }
    this.signature = await fileSignature(this.file);
    if (before !== this.signature) throw conflict();
    assertStateVersion(state, this.file);
    this.rowVersion = state.rowVersion;
    if (this.referencesRead && !describeRecords) {
      let restored;
      try {
        restored = await restoreRecordReferences(state, this.file + '.records', { stateOwner: this.file });
      } catch (cause) {
        if (cause.code !== 'ENOENT') throw cause;
        throw Object.assign(new DataError('Local state record pages are missing', 500, 'StateIntegrity'), { cause });
      }
      state = restored.state;
      this.recordSession = restored.session;
      try {
        await this.assertUnchanged();
      } catch (error) {
        this.recordSession?.close();
        this.recordSession = null;
        throw error;
      }
    }
    return selected ? Object.fromEntries(Object.entries(state).filter(([key]) => selected.has(key))) : state;
  }
  async assertUnchanged() {
    let current;
    try {
      current = await fileSignature(this.file);
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw cause;
      current = null;
    }
    if (current !== this.signature) throw conflict();
  }
  isUnchanged() {
    return this.assertUnchanged().then(
      () => true,
      () => false,
    );
  }
  /** Call it before a checkpoint replaces the file. */
  async keepOriginal() {
    await keepOriginal(this.file, { ours: () => this.isUnchanged() });
  }
  async persistedDigest() {
    try {
      // Exact-byte hashes are established at load/checkpoint and advanced for
      // appended commits. Stable file identity avoids re-reading gigabytes for
      // every PATCH. Changed identity is always a conflict, even equal bytes.
      await this.assertUnchanged();
      return this.digest;
    } catch (cause) {
      if (cause.code !== 'StateConflict') throw cause;
      try {
        return await hashStateFile(this.file);
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    }
  }
  /** Writes `state` to `temp`. An aborted `signal` ends it at the next write (an idle compaction another write interrupts). */
  async prepareCheckpoint(temp, state, { signal } = {}) {
    if (recordTablesCreated && hasRecordGraph(state)) {
      const handle = await open(temp, 'wx', 0o600);
      try {
        const sections = new FileSections(state);
        const result = await append(handle, checkpoint(state), createHash('sha256'), 0, {
          header: true,
          recordReferences: true,
          recordStorage: { directory: this.file + '.records' },
          signal,
        });
        return {
          ...result,
          sections,
          tables: Object.keys(state.tables ?? {}),
          digest: result.hash.copy().digest('hex'),
          journal: true,
          rowVersion: state.rowVersion,
        };
      } finally {
        await handle.close();
      }
    }
    // Stop the JSON probe once the threshold is crossed; a 1 GiB checkpoint
    // must not be serialized/written twice merely to choose its format.
    let result = await writeJsonStream(temp, state, { stopAtBytes: this.threshold });
    if (result.bytes >= this.threshold) {
      await rm(temp);
      const handle = await open(temp, 'wx', 0o600);
      try {
        const sections = new FileSections(state);
        result = {
          ...(await append(handle, checkpoint(state), createHash('sha256'), 0, { header: true, signal })),
          sections,
          journal: true,
        };
      } finally {
        await handle.close();
      }
      result.digest = result.hash.copy().digest('hex');
    }
    result.rowVersion = state.rowVersion;
    result.tables = Object.keys(state.tables ?? {});
    return result;
  }
  async checkpointCommitted(result) {
    this.journal = result.journal === true;
    this.format = this.journal ? FORMAT : null;
    this.recordReferences = this.journal;
    this.sections = result.sections ?? null;
    this.tables = new Set(result.tables);
    this.appended = false;
    this.rowVersion = result.rowVersion;
    this.hash = result.hash;
    this.committedBytes = this.checkpointBytes = result.committedBytes;
    this.digest = result.digest;
    this.signature = await fileSignature(this.file);
  }
  canAppend(state) {
    return this.recordReferences || !recordTablesCreated || !hasRecordGraph(state);
  }
  /** Writes the operations and their commit marker after the last committed transaction, on the file this store knows. */
  async #write(handle, opened, entries, { state, sectionEntries, tables }) {
    const { committedBytes, rowVersion } = this;
    if (opened !== this.signature) throw conflict();
    await this.assertUnchanged();
    await handle.truncate(committedBytes);
    // Without a paged table in this process no entry can hold a reference to one.
    const recordReferences = this.recordReferences && recordTablesCreated;
    const result = await append(
      positionedAt(handle, committedBytes),
      appended(entries, { state, rowVersion, sectionEntries, tables }),
      this.hash.copy(),
      committedBytes,
      {
        recordReferences,
        recordStorage: recordReferences ? { directory: this.file + '.records' } : undefined,
        limit: this.limitBytes,
      },
    );
    const written = await handle.stat({ bigint: true });
    if ((await fileSignature(this.file)) !== signature(written) || written.size !== BigInt(result.committedBytes))
      throw conflict();
    return result;
  }
  /**
   * Appends one transaction. False, with the file as it was, when it would pass the bytes a journal may take
   * (limitBytes): the caller writes a checkpoint instead.
   */
  async appendChanges(entries, { state } = {}) {
    await this.assertUnchanged();
    if (this.committedBytes >= this.limitBytes) return false;
    await keepLength(this.file, this.committedBytes, { ours: () => this.isUnchanged() });
    const handle = await waitOutSharingHold(this.file, () => open(this.file, 'r+'));
    const { committedBytes: previousBytes, sections } = this,
      sectionEntries = [],
      tables = copyOf(this.tables);
    let result,
      owned,
      failure,
      rolledBack = false;
    try {
      owned = await handle.stat({ bigint: true });
      result = await this.#write(handle, signature(owned), entries, { state, sectionEntries, tables });
    } catch (error) {
      failure = error;
      if (error.code !== 'StateConflict') rolledBack = await truncateOwn(this.file, handle, owned, previousBytes);
    } finally {
      await handle.close();
    }
    const closed = await stat(this.file, { bigint: true }).catch((cause) => {
      if (cause.code !== 'ENOENT') throw cause;
      return null;
    });
    if (failure) {
      if (rolledBack && closed && identity(closed) === identity(owned) && closed.size === BigInt(previousBytes))
        this.signature = signature(closed);
      if (failure === overLimit && rolledBack) return false;
      throw failure === overLimit ? conflict() : failure;
    }
    if (!closed || identity(closed) !== identity(owned) || closed.size !== BigInt(result.committedBytes))
      throw conflict();
    // Windows may finalize modification timestamps when the write handle closes.
    this.signature = signature(closed);
    this.hash = result.hash;
    this.committedBytes = result.committedBytes;
    this.digest = this.hash.copy().digest('hex');
    this.recoveredTail = false;
    sections?.apply(sectionEntries);
    this.tables = tables;
    if (state) this.rowVersion = state.rowVersion;
    this.appended = true;
    return true;
  }
}

/** Public file reads return ordinary detached data. Runtime owners use
 * StateStorage.load() to retain bounded page storage and close its session. */
export async function readStateFile(file = requiredArgument('readStateFile(file)', 'a state file path'), options) {
  assertKnownOptions('readStateFile(file, options)', options, ['sections', 'describeRecords']);
  return new StateStorage(file).loadDetached(options);
}

/**
 * Refuses a file that is no state, and a state of a newer release, before it is copied. A journal is known by its header
 * and its first transaction, however large it is; a plain JSON state, which stays small, is read.
 */
export async function assertStateFile(file) {
  const [header, first = ''] = (await firstBytes(file, 256)).split(/(?<=\n)/);
  if (FORMATS.has(header)) {
    if (first.startsWith('{"op":"begin"')) return;
    throw new DataError(`The file ${file} is not a Mirage state: its journal holds no data.`, 400, NO_STATE);
  }
  try {
    await new StateStorage(file).readState({ sections: [] });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const message = `The file ${file} is not a Mirage state: it is neither a state journal nor whole JSON.`;
    throw Object.assign(new DataError(message, 400, NO_STATE), { cause: error });
  }
}
