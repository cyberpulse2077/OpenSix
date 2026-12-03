import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { murmurName64 } from '../app/rpf9.mjs';
import { recoverNames, vocabularyOf } from '../app/name-recovery.mjs';
import { previewRbf } from '../app/resource-preview.mjs';

// The hashing and the derivation run in the Rust worker (its own tests: native/preview/src/derive.rs). These tests run the real worker through
// the host code, with a small index of rows that carry real name hashes.
const worker = new URL('../app/worker/opensix-preview.exe', import.meta.url);
const haveWorker = existsSync(worker);

function fakeIndex(rowNames, labels = [], names = []) {
  const hashes = rowNames.map(name => murmurName64(Buffer.from(name)));
  const hi = Uint32Array.from(hashes, hash => parseInt(hash.slice(0, 8), 16));
  const lo = Uint32Array.from(hashes, hash => parseInt(hash.slice(8), 16));
  return {
    count: rowNames.length, hi, lo,
    labels: new Map(labels),
    names: new Map(names),
    rowsWithHash: (high, low) => [...hi].flatMap((value, row) => (value === high && lo[row] === low ? [row] : [])),
  };
}

test('names come from labels and the base names of verified paths, lower case', () => {
  const index = fakeIndex([], [[0, { labels: ['Hello_World'], match: -1 }]], [[1, { path: 'common:/data/Levels/Map.dat' }]]);
  const vocabulary = vocabularyOf(index);
  assert.ok(vocabulary.has('hello_world') && vocabulary.has('map.dat') && vocabulary.has('map'));
});

test('the hits of the worker name the unnamed rows that carry the hash, and no named row', async () => {
  const index = fakeIndex(['fx_smoke', 'fx_smoke', 'fx_smoke_hi'], [[0, { labels: ['fx_smoke'], match: 0 }]]);
  let sent = null;
  const run = async (request, files) => {
    sent = { request, targets: files['targets.bin'].length / 8, vocabulary: files['entry.bin'].toString() };
    return { result: { found: [[murmurName64(Buffer.from('fx_smoke')), 'fx_smoke', 'fx_smoke'], [murmurName64(Buffer.from('fx_smoke_hi')), 'fx_smoke_hi', 'fx_smoke']] } };
  };
  const found = await recoverNames(index, { run });
  assert.equal(sent.request.kind, 'deriveNames');
  assert.equal(sent.targets, 2, 'only the rows without a name are sent');
  assert.equal(sent.vocabulary, 'fx_smoke');
  assert.equal(found.has(0), false, 'a row that a label already names is left alone');
  assert.equal(found.get(1).name, 'fx_smoke');
  assert.equal(found.get(2).name, 'fx_smoke_hi');
});

test('the real worker derives suffixed names, the same name for another file and chained suffixes', { skip: !haveWorker }, async () => {
  const index = fakeIndex(['prop_chair_01', 'prop_chair_01_lod2', 'prop_chair_01', 'prop_chair_01_lod2_hi', 'something_unrelated'],
    [[0, { labels: ['prop_chair_01'], match: 0 }]]);
  const found = await recoverNames(index);
  assert.equal(found.get(1)?.name, 'prop_chair_01_lod2');
  assert.equal(found.get(2)?.name, 'prop_chair_01', 'a file of another kind with the very same name');
  assert.equal(found.get(3)?.name, 'prop_chair_01_lod2_hi', 'two suffixes in two rounds');
  assert.equal(found.has(0), false);
  assert.equal(found.has(4), false, 'a name nothing derives to stays unknown');
});

test('the real worker decodes RBF binary XML', { skip: !haveWorker }, async () => {
  const bytes = Buffer.concat([Buffer.from('RBF0'), Buffer.from([0xfb, 0xff, 1, 0]), Buffer.from([0, 0, 4, 0]), Buffer.from('Root'),
    Buffer.from([0, 0, 0, 0, 0, 0]), Buffer.from([0xff, 0xff])]);
  const preview = await previewRbf(bytes);
  assert.equal(preview.value, '<?xml version="1.0" encoding="UTF-8"?>\n<Root/>\n');
  assert.match(preview.note, /RBF binary XML · Root · 1 elements/);
  const broken = await previewRbf(Buffer.from('RBF0'));
  assert.match(broken.note, /could not be decoded/);
});

test('a derived name is shown in the explorer but is not a label that outfits match by', async () => {
  const { GameIndex } = await import('../app/library-index.mjs');
  const index = new GameIndex({ archives: [] }, { hi: new Uint32Array(3), lo: new Uint32Array(3), flags: new Uint8Array(3), type: new Uint8Array(3) });
  index.extensionOf = () => 'zdd';
  index.labels.set(0, { labels: ['dressblouson_fr1_003_slim_mid_full'], match: 0 });
  index.names.set(1, { path: 'common:/data/shoes.zdd' });
  index.derived.set(2, 'hand_fr1_000_nude_cull');
  assert.equal(index.nameOf(2).path, 'hand_fr1_000_nude_cull.zdd', 'the explorer shows the derived name');
  assert.equal(index.labelOrPath(0), 'dressblouson_fr1_003_slim_mid_full');
  assert.equal(index.labelOrPath(1), 'common:/data/shoes.zdd');
  assert.equal(index.labelOrPath(2), null, 'a row that only a derived name names has no label');
});
