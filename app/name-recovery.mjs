// Exact names for archive rows by derivation. An entry's name is a 64-bit hash (the first half of MurmurHash3 x64 128 of its lower-case name), and
// the game's files hold no name strings, so a name is known only when a string hashes to it. The strings that the install itself holds (the labels
// inside models and the base names of the verified paths) are the vocabulary; the files of one thing share its name with a suffix (`_lod1`,
// `_cull_00`, `_hi` ...), and a file of another kind often has the very same name. The hashing is done by the Rust preview worker
// (native/preview/src/derive.rs, in parallel); only a full 64-bit match names a row, so no name is a guess. This module collects the strings and
// the hashes of the unnamed rows, runs the worker once and hands the names back to the rows that carry each hash.
import { runWorker } from './asset-preview.mjs';

// The strings of the install that can be a name: the labels of the rows and the base names of the verified paths.
export function vocabularyOf(index) {
  const vocabulary = new Set();
  for (const entry of index.labels.values()) for (const label of entry.labels) if (label.length >= 2 && label.length <= 160) vocabulary.add(label.toLowerCase());
  for (const resolved of index.names.values()) {
    const path = resolved.path?.toLowerCase();
    if (!path) continue;
    const base = path.slice(path.lastIndexOf('/') + 1);
    vocabulary.add(base);
    const dot = base.lastIndexOf('.');
    if (dot > 0) vocabulary.add(base.slice(0, dot));
  }
  return vocabulary;
}

// The hashes (u64 little endian) of the rows that no label or verified path names yet.
function targetsOf(index) {
  const named = new Set();
  for (const row of index.labels.keys()) if (index.labels.get(row)?.match >= 0) named.add(row);
  for (const row of index.names.keys()) named.add(row);
  const words = new Uint32Array(2 * (index.count - named.size));
  let at = 0;
  for (let row = 0; row < index.count; row++) {
    if (named.has(row)) continue;
    words[at++] = index.lo[row];
    words[at++] = index.hi[row];
  }
  return { bytes: Buffer.from(words.buffer, 0, at * 4), named };
}

// Returns Map(row -> { name, from }) for the rows that no label or verified path names yet. `isCancelled` is checked before the job and after it.
export async function recoverNames(index, { isCancelled = () => false, run = runWorker } = {}) {
  const found = new Map();
  const vocabulary = vocabularyOf(index);
  if (!vocabulary.size || isCancelled()) return found;
  const { bytes, named } = targetsOf(index);
  const { result } = await run({ kind: 'deriveNames', archive: '', name: '' }, { 'entry.bin': Buffer.from([...vocabulary].join('\n')), 'targets.bin': bytes });
  if (isCancelled()) return found;
  for (const [hash, name, from] of result.found) {
    for (const row of index.rowsWithHash(parseInt(hash.slice(0, 8), 16), parseInt(hash.slice(8), 16))) {
      if (!named.has(row)) found.set(row, { name, from });
    }
  }
  return found;
}
