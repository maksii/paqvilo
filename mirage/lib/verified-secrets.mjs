// Which secrets a slow hash check already accepted, so a client that sends its secret with every request pays for the
// slow hash once (dataverse-auth.mjs verifySecret).
//
// Threat model. The simulator listens on loopback and keeps slow salted hashes in its state file, so that a copied
// state file does not give its secrets away. This memo must not weaken that, nor ever accept more than the slow check:
// - An entry is a fact that cannot become false: "this secret has this stored record's hash". It is found only through
//   the stored record itself (its salt and hash), so a record that was replaced or removed is never asked for again and
//   its secret stops working at once; nothing has to be cleared for that.
// - It holds no secret and nothing derived from one that works outside this process: an entry is a key derived from
//   the secret (HKDF-SHA-256) for this record alone, under a random key of this process that is in no file, log or
//   answer. The derivation is a fast one on purpose: an entry is no stored password hash, it lives and ends with the
//   process, and a slow one would cost what the memo saves.
// - Only accepted secrets are kept. A wrong secret matches no entry, so it costs the slow hash every time, as before.
// - Entries are compared in constant time, and the oldest unused one leaves when the memo is full.
import { hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * A memo of accepted secrets, at most `limit` records. `record` is the text that names one stored hash record (its
 * salt and hash, at most 1024 bytes of text: HKDF takes no longer context), `secret` the text that was presented.
 */
export function createVerifiedSecrets({ limit = 64 } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('limit must be a positive integer');
  const key = randomBytes(32);
  const tags = new Map();
  // The secret is the input key material, the key of this process the salt and the record the context: the three
  // are separate inputs, so no record and secret join to the text of another pair.
  const tagOf = (record, secret) => Buffer.from(hkdfSync('sha256', secret, key, record, 32));
  return {
    /** Whether the slow check accepted exactly this secret for exactly this record before. */
    has(record, secret) {
      const known = tags.get(record);
      if (!known || !timingSafeEqual(known, tagOf(record, secret))) return false;
      // The most recently used record leaves last.
      tags.delete(record);
      tags.set(record, known);
      return true;
    },
    /** Records that the slow check accepted this secret for this record. Call it for nothing else. */
    add(record, secret) {
      tags.delete(record);
      while (tags.size >= limit) tags.delete(tags.keys().next().value);
      tags.set(record, tagOf(record, secret));
    },
    get size() {
      return tags.size;
    },
  };
}
