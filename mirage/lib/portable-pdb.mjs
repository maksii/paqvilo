// Reads which source documents a .NET assembly was compiled from, with their content hashes, from its portable PDB
// (https://github.com/dotnet/runtime/blob/main/docs/design/specs/PortablePdb-Metadata.md). Pure: it parses bytes only.
import { inflateRawSync } from 'node:zlib';
import { InvalidAssembly, blobAt, peImage, streamsOf, u16, u32, u8 } from './clr-assembly-reader.mjs';

const DEBUG_DIRECTORY = 6;
const CODE_VIEW = 2;
const EMBEDDED_PDB = 17;
const DOCUMENT = 0x30;
// Local safeguard for the simulator process.
const MAX_PDB_BYTES = 64 * 1024 * 1024;
const HASHES = {
  ec1618ff5eaa104d87f76f4963833460: 'sha1',
  '0fd02988b8111342878b770e8597ac16': 'sha256',
};

// The Document table comes first in a standalone PDB, so its rows start right after the row counts.
function documentTable(tables) {
  const low = u32(tables, 8, '#~ stream'),
    high = u32(tables, 12, '#~ stream');
  const bit = 1 << (DOCUMENT - 32);
  if (low !== 0 || (high & (bit - 1)) !== 0) throw new InvalidAssembly('unsupported portable PDB tables');
  if ((high & bit) === 0) return { count: 0, start: 0 };
  let present = 0;
  for (let rest = high; rest !== 0; rest &= rest - 1) present++;
  return { count: u32(tables, 24, '#~ row counts'), start: 24 + present * 4 };
}

// A name is a separator and the blob index of each part.
function documentName(blobs, index) {
  const blob = blobAt(blobs, index);
  if (!blob.length) return '';
  const separator = blob[0] === 0 ? '' : String.fromCodePoint(blob[0]);
  const parts = [];
  for (let offset = 1; offset < blob.length;) {
    const [value, size] = compressed(blob, offset);
    parts.push(blobAt(blobs, value).toString('utf8'));
    offset += size;
  }
  return parts.join(separator);
}

// A compressed unsigned integer (ECMA-335 §23.2) and its size.
function compressed(blob, offset) {
  const first = u8(blob, offset, 'document name');
  if ((first & 0x80) === 0) return [first, 1];
  if ((first & 0xc0) === 0x80) return [((first & 0x3f) << 8) | u8(blob, offset + 1, 'document name'), 2];
  u8(blob, offset + 3, 'document name');
  return [blob.readUInt32BE(offset) & 0x1fffffff, 4];
}

/** `{ id, documents: [{ name, algorithm, hash }] }`; `algorithm` is null for a hash Mirage does not compute. */
export function readPortablePdb(buffer) {
  const streams = streamsOf(buffer);
  const tables = streams.get('#~'),
    header = streams.get('#Pdb');
  if (!tables || !header || header.length < 20) throw new InvalidAssembly('not a portable PDB');
  const blobs = streams.get('#Blob') ?? Buffer.alloc(0),
    guids = streams.get('#GUID') ?? Buffer.alloc(0);
  const heapSizes = u8(tables, 6, '#~ stream');
  const guidSize = heapSizes & 0x2 ? 4 : 2,
    blobSize = heapSizes & 0x4 ? 4 : 2;
  const index = (offset, size) => (size === 4 ? u32 : u16)(tables, offset, 'Document table');
  const { count, start } = documentTable(tables);
  const documents = [];
  for (let row = 0; row < count; row++) {
    const offset = start + row * 2 * (blobSize + guidSize);
    const algorithm = index(offset + blobSize, guidSize);
    documents.push({
      name: documentName(blobs, index(offset, blobSize)),
      algorithm: HASHES[guids.toString('hex', (algorithm - 1) * 16, algorithm * 16)] ?? null,
      hash: blobAt(blobs, index(offset + blobSize + guidSize, blobSize)).toString('hex'),
    });
  }
  return { id: header.toString('hex', 0, 20), documents };
}

/** The PDB identity an assembly names, and its embedded portable PDB: `{ id, embedded }`, each null when absent. */
export function assemblyDebugInfo(buffer) {
  const { directory, offsetOf } = peImage(buffer);
  const { rva, size } = directory(DEBUG_DIRECTORY);
  const result = { id: null, embedded: null };
  if (!rva) return result;
  const start = offsetOf(rva, 'debug directory');
  for (let entry = start; entry + 28 <= start + size; entry += 28) {
    const type = u32(buffer, entry + 12, 'debug directory'),
      length = u32(buffer, entry + 16, 'debug directory'),
      data = u32(buffer, entry + 24, 'debug directory');
    // Other entries, such as the mark of a deterministic build, may have no data.
    if (type !== CODE_VIEW && type !== EMBEDDED_PDB) continue;
    u32(buffer, data + Math.max(length, 24) - 4, 'debug data');
    if (type === CODE_VIEW && buffer.toString('latin1', data, data + 4) === 'RSDS')
      result.id = buffer.toString('hex', data + 4, data + 20) + buffer.toString('hex', entry + 4, entry + 8);
    if (type === EMBEDDED_PDB && buffer.toString('latin1', data, data + 4) === 'MPDB')
      result.embedded = inflateRawSync(buffer.subarray(data + 8, data + length), { maxOutputLength: MAX_PDB_BYTES });
  }
  return result;
}
