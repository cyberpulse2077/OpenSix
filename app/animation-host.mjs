// The host side of the animation player: the list of ped and player clip dictionaries, their clips, and the raw tracks of one clip.
// The game folder is only read. Heavy work (decoding a dictionary) happens in the preview worker.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keepLocalExport, pinPreview, previewFolder, runWorker, unpinPreview } from './asset-preview.mjs';
import { PED_BONES_MIN } from './clip-rig.mjs';
import { bake, parseTracks } from './anim-bake.mjs';
import { packGlb, parseGlb, skeletonOf, skeletonOnly, withAnimation } from './glb-animation.mjs';
import { bodyRigSet, garmentRigSets, loadRigData, modelGarmentSets, poseStack } from './rig-data.mjs';
import { prepareRigs } from './rig-stack.mjs';

const DICTIONARY_CACHE = 8;
const CLIPS_CACHE = 300;
const TRACKS_CACHE_BYTES = 192 * 1024 * 1024;

// A small least-recently-used map.
class Lru {
  constructor(limit, weigh = () => 1) { this.limit = limit; this.weigh = weigh; this.items = new Map(); this.total = 0; }
  get(key) { const item = this.items.get(key); if (!item) return undefined; this.items.delete(key); this.items.set(key, item); return item.value; }
  set(key, value) {
    const old = this.items.get(key); if (old) this.total -= old.weight;
    const weight = this.weigh(value); this.items.delete(key); this.items.set(key, { value, weight }); this.total += weight;
    while (this.total > this.limit && this.items.size > 1) { const [first, item] = this.items.entries().next().value; this.items.delete(first); this.total -= item.weight; }
  }
}

export const groupOf = name => name.split('@')[0].replace(/\.zcd$/, '') || '?';
export const queryTokens = query => query.toLowerCase().split(/\s+/).filter(Boolean);
export const matches = (text, tokens) => tokens.every(token => text.includes(token));

export function createAnimationHost(library) {
  const dictionaries = new Lru(DICTIONARY_CACHE, bytes => bytes.length);
  const clipLists = new Lru(CLIPS_CACHE);
  const tracks = new Lru(TRACKS_CACHE_BYTES, value => value.tracks.length);
  let pinnedModel = null;
  let rigData = null, rigRevision = -1;
  const payloads = new Map();
  let listing = null, listingRevision = -1;

  // Every dictionary that animates the ped skeleton, sorted by name. Rebuilt when the index or the rig scan changes.
  function build() {
    const index = library.index;
    const rows = [];
    for (const [row, count] of index.rigs ?? []) {
      if (count < PED_BONES_MIN || index.isArchive(row)) continue;
      const name = (index.nameOf(row)?.path ?? '').replace(/\.zcd$/i, '') || index.hash64(row);
      const labels = (index.labels.get(row)?.labels ?? []).join('\n').toLowerCase();
      rows.push({ row, name, lower: name.toLowerCase() + '\n' + labels });
    }
    rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.row - b.row));
    const groups = new Map();
    for (const item of rows) groups.set(groupOf(item.name), (groups.get(groupOf(item.name)) ?? 0) + 1);
    listing = { rows, groups: [...groups].sort((a, b) => b[1] - a[1]) };
    listingRevision = library.revision;
    return listing;
  }
  const current = () => (listing && listingRevision === library.revision ? listing : build());

  async function dictionaryBytes(rowIndex) {
    const cached = dictionaries.get(rowIndex);
    if (cached) return cached;
    const bytes = await library.readRow(rowIndex, 64 * 1024 * 1024);
    dictionaries.set(rowIndex, bytes);
    return bytes;
  }

  function ensureDictionary(rowIndex) {
    const index = library.index;
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= index.count || index.isArchive(rowIndex) || index.extensionOf(index.type[rowIndex]) !== 'zcd') {
      throw new Error('Choose a clip dictionary.');
    }
    return index;
  }

  const host = {
    // The dictionaries for the browser: names and row indexes in list order, and the groups with their counts.
    list() {
      const { rows, groups } = current();
      return { rows: rows.map(item => item.row), names: rows.map(item => item.name), groups, checked: library.rigStats() };
    },

    // Positions in the list of the dictionaries whose name or clip names contain every word of the query.
    search({ query = '', group = '' } = {}) {
      const { rows } = current();
      const tokens = queryTokens(String(query));
      const wanted = String(group);
      const positions = [];
      for (let i = 0; i < rows.length; i++) {
        if (wanted && groupOf(rows[i].name) !== wanted) continue;
        if (matches(rows[i].lower, tokens)) positions.push(i);
      }
      return positions;
    },

    // The playable clips of a dictionary: name, duration, frames.
    async clips({ rowIndex }) {
      ensureDictionary(rowIndex);
      const cached = clipLists.get(rowIndex);
      if (cached) return cached;
      const bytes = await dictionaryBytes(rowIndex);
      const { result } = await runWorker({ kind: 'clips', archive: 'x', name: 'x', system_size: library.index.sys[rowIndex] }, { 'entry.bin': bytes });
      // `frames` is the number of keys a 30 fps export has (keys at k/30 up to the clip's end), not the game's own frame count: clips
      // often play a window of a longer animation.
      const clips = result.clips.map((clip, index) => ({ index, name: clip.name, seconds: clip.seconds, type: clip.type }))
        .filter(clip => clip.type === 1 && clip.seconds > 0)
        .map(clip => ({ ...clip, frames: Math.max(1, Math.ceil(clip.seconds * 30 - 1e-4)) + 1 }));
      const value = { rowIndex, clips };
      clipLists.set(rowIndex, value);
      return value;
    },

    // The raw tracks of one clip (see native/preview/src/animation.rs for the file) and the worker's statistics.
    async tracks({ rowIndex, index }) {
      ensureDictionary(rowIndex);
      if (!Number.isInteger(index) || index < 0) throw new Error('Choose a clip.');
      const key = rowIndex + ':' + index;
      const cached = tracks.get(key);
      if (cached) return cached;
      const bytes = await dictionaryBytes(rowIndex);
      const { result, files } = await runWorker({ kind: 'clipTracks', archive: 'x', name: 'x', system_size: library.index.sys[rowIndex], index }, { 'entry.bin': bytes });
      const value = { stats: { ...result, file: undefined }, tracks: new Uint8Array(files['tracks.bin']) };
      tracks.set(key, value);
      return value;
    },

    // The rig programs that move a character's helper bones while it is posed (body type from its garment names), as one buffer plus an
    // index: { rigs: [{ hash, name, stage, priority, offset, length }], data }.
    async rigs({ prefix, parts = null, modelId = null }) {
      if (typeof prefix !== 'string' || !prefix) throw new Error('Choose a character.');
      const cacheKey = prefix + '|' + (modelId ?? '') + '|' + (parts ?? []).join(',');
      const cached = payloads.get(cacheKey);
      if (cached && rigRevision === library.revision) return cached;
      if (!rigData || rigRevision !== library.revision) { payloads.clear(); rigData = await loadRigData(library); rigRevision = library.revision; }
      // The parts of the look that is shown, else the character's default look.
      const names = parts ?? (await library.characterParts(prefix)).parts.filter(part => part.default).map(part => part.name);
      const counts = new Map();
      for (const name of names) { const match = /_([mf][a-z])\d_\d{3}/.exec(name); if (match) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1); }
      const body = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      const set = body ? bodyRigSet(rigData.sets, body) : null;
      const gender = body?.startsWith('f') ? 'female' : 'male';
      let garments = set ? garmentRigSets(rigData.sets, gender, names) : [];
      // What the file names leave out is found from the helper bones that the garments of the assembled model are skinned to.
      const folder = set && modelId ? previewFolder(modelId) : null;
      if (folder) {
        try { garments = [...garments, ...modelGarmentSets(rigData, gender, garments, parseGlb(new Uint8Array(readFileSync(join(folder, 'model.glb')))))]; } catch { /* the name match stands */ }
      }
      const stack = set ? poseStack([set, ...garments]).filter(entry => rigData.dictionaries.has(entry.hash)) : [];
      let size = 0;
      for (const entry of stack) size += rigData.dictionaries.get(entry.hash).length;
      const data = new Uint8Array(size);
      const rigs = [];
      let at = 0;
      for (const entry of stack) {
        const blob = rigData.dictionaries.get(entry.hash);
        data.set(blob, at);
        rigs.push({ hash: entry.hash, name: entry.rig.split('/').pop(), stage: entry.stage, priority: entry.priority, offset: at, length: blob.length });
        at += blob.length;
      }
      const value = { body, rigSet: set?.key ?? null, garmentSets: garments.map(item => item.key.split('/').pop()), rigs, data };
      payloads.set(cacheKey, value);
      return value;
    },

    // Keeps the character that the player shows, so that opening other previews does not delete it. One at a time.
    pin(id) {
      if (pinnedModel && pinnedModel !== id) unpinPreview(pinnedModel);
      pinnedModel = id;
      if (id) pinPreview(id);
      return true;
    },

    // The shown character with the chosen clip baked in (30 fps keys, mirror and root motion as asked), kept as a preview whose
    // model.glb can be saved as GLB or converted to FBX. Without skin it is the skeleton and the animation only; for FBX that skeleton
    // carries a tiny proxy mesh, because the FBX writer only writes the bones that a mesh uses.
    async exportClip({ modelId, prefix = null, parts = null, rowIndex, index, mirror = false, rootMotion = false, withSkin = true, format = 'glb', helperBones = true }) {
      const folder = previewFolder(modelId);
      if (!folder) throw new Error('Load the character again before exporting.');
      const model = parseGlb(new Uint8Array(readFileSync(join(folder, 'model.glb'))));
      const base = withSkin ? model : skeletonOnly(model, { proxy: format === 'fbx' });
      const skeleton = skeletonOf(base.json);
      const { tracks } = await host.tracks({ rowIndex, index });
      const { clips } = await host.clips({ rowIndex });
      const clip = clips.find(item => item.index === index);
      const rigs = helperBones && prefix ? prepareRigs(await host.rigs({ prefix, parts, modelId })) : null;
      const baked = bake({ tracks: parseTracks(tracks), skeleton, mirror: Boolean(mirror), rootMotion: Boolean(rootMotion), rigs });
      const glb = withAnimation(base, skeleton, baked, clip?.name ?? 'clip');
      const bytes = packGlb(glb);
      const kept = await keepLocalExport([], async directory => {
        writeFileSync(join(directory, 'model.glb'), bytes);
        return { type: 'model', file: 'model.glb', items: [], lods: [], animationStats: baked.stats };
      });
      return { id: kept.id, name: clip?.name ?? 'clip', stats: baked.stats };
    },
  };
  return host;
}
