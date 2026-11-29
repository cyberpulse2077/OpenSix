// Reads the game's rig data: the rig dictionaries (RIG0 programs, by joaat of their path) and the rig-set manager (which rigs a ped runs, in
// which group and at which priority), both found in anim.rpf. Runs in the main process; the programs themselves run in rig-vm.mjs.
import { joaat } from './anim-bake.mjs';
import { partBones } from './glb-read.mjs';
import { parseRig } from './rig-vm.mjs';

const SYSTEM_BASE = 0x50000000;
// The rig-set manager in the supported game build; other builds are found by looking for its header.
const RIG_SET_HASH = '27b40c11f3f04259';

// A rig dictionary resource: header +0x48 pointer to hash buckets, +0x50 their count; entry {u32 joaat(path), u64 wrapper, u64 next};
// wrapper +0x20 pointer to the rig ("RIG" + byte 2 + u32 size, then the "RIG0" blob of that size at +0x100).
export function parseRigDictionary(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offsetOf = at => {
    if (at + 8 > bytes.length) return -1;
    const value = view.getBigUint64(at, true);
    return value === 0n ? -1 : Number(value & 0x0fffffffn);
  };
  const rigs = new Map();
  if (bytes.length < 0x58) return rigs;
  const buckets = offsetOf(0x48), count = view.getUint32(0x50, true);
  if (buckets < 0 || count === 0 || count > 1 << 20 || buckets + 8 * count > bytes.length) return rigs;
  for (let i = 0; i < count; i++) {
    let entry = view.getBigUint64(buckets + 8 * i, true), guard = 0;
    while (entry !== 0n && guard++ < 4096) {
      const at = Number(entry & 0x0fffffffn);
      if (at + 24 > bytes.length) break;
      const hash = view.getUint32(at, true), wrapper = offsetOf(at + 8);
      if (wrapper >= 0 && wrapper + 0x28 <= bytes.length) {
        const rig = offsetOf(wrapper + 0x20);
        if (rig >= 0 && rig + 0x108 <= bytes.length && bytes[rig] === 0x52 && bytes[rig + 1] === 0x49 && bytes[rig + 2] === 0x47) {
          const size = view.getUint32(rig + 4, true);
          if (rig + 0x100 + size <= bytes.length) rigs.set(hash, bytes.subarray(rig + 0x100, rig + 0x100 + size));
        }
      }
      entry = view.getBigUint64(at + 16, true);
    }
  }
  return rigs;
}

// The rig-set manager is a RAGE binary format file ("RBF0"): rig sets keyed by path, each with entries of {dictionary, rig path, group,
// priority}. Only these few fields are read.
export function parseRigSets(bytes) {
  const sets = [];
  const text = (at, length) => Buffer.from(bytes.buffer, bytes.byteOffset + at, length).toString('latin1').replace(/\0+$/, '');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let current = null, entry = null;
  for (let i = 8; i < bytes.length - 6;) {
    if (bytes[i] === 0x03 && bytes[i + 1] === 0x60) {
      let p = i + 2;
      if (bytes[p] === 0x03 && bytes[p + 1] === 0x00 && text(p + 2, 3) === 'key') p += 5;
      const length = dv.getUint16(p, true);
      if (length > 0 && length < 200) {
        const value = text(p + 2, length);
        if (value.startsWith('anim/rigset/')) { current = { key: value, entries: [] }; sets.push(current); entry = null; i = p + 2 + length; continue; }
      }
    }
    if (bytes[i] === 0xfd && bytes[i + 1] === 0xff && current) {
      const length = dv.getUint32(i + 2, true);
      if (length > 0 && length < 300 && i + 6 + length <= bytes.length) {
        const value = text(i + 6, length);
        if (/^(generated|pipelined|canonical)@(source|legacy)$/.test(value)) { entry = { dictionary: value }; current.entries.push(entry); }
        else if (entry && value.startsWith('anim/rig/')) entry.rig = value;
        else if (entry && entry.rig && entry.group === undefined) entry.group = value;
        i += 6 + length; continue;
      }
    }
    if (bytes[i] === 0x08 && bytes[i + 1] === 0x10 && entry) {
      let p = i + 2;
      if (bytes[p] === 0x08 && bytes[p + 1] === 0x00 && text(p + 2, 8) === 'Priority') p += 10;
      entry.priority = dv.getUint32(p, true); i = p + 4; continue;
    }
    i++;
  }
  return sets;
}

// The rig set that deforms a ped's body, from the body type in its garment names (`mr1_000_…` -> MR_000_Deformation).
export function bodyRigSet(sets, bodyType) {
  const wanted = bodyType.toUpperCase().slice(0, 2) + '_000_Deformation';
  return sets.find(set => /\/ped\/human\//.test(set.key) && set.key.endsWith('/body/' + wanted)) ?? null;
}

// A rig set lists one rig several times in one group, once per level of detail (`Heels_HH_Close_Female`, `Heels_HH_Close_LOD2_Female`,
// priorities one apart). They are alternatives: the game runs the one for the detail level of the ped on screen. Each one rewrites the same
// bones from the pose in front of it, so running them all poses the foot twice (a high heel then bends 79 degrees instead of 40). The
// most detailed one is the one to run.
const LOD_MARK = /^LOD(\d)_|_LOD(\d)(?=_)/;
function detailOf(rig) {
  const mark = LOD_MARK.exec(rig.split('/').pop());
  return { level: mark ? Number(mark[1] ?? mark[2]) : 0, family: rig.split('/').pop().replace(/^LOD\d_/, '').replace(/_LOD\d(?=_)/, '') };
}

// The rigs of one or more rig sets that move the skeleton while it is posed, in the order the game runs them: by stage (the `[1]`
// and `[2]` of the group name), then by priority. Of the levels of detail of one rig, the most detailed runs.
export function poseStack(sets) {
  const stack = [];
  sets.forEach((set, setIndex) => {
    const own = [];
    const best = new Map();
    set.entries.forEach((entry, entryIndex) => {
      const match = /^deformation(?:\[(\d)\])?$/.exec(entry.group ?? '');
      if (!match || !entry.rig) return;
      const { level, family } = detailOf(entry.rig);
      const key = entry.group + '|' + family;
      best.set(key, Math.min(best.get(key) ?? level, level));
      own.push({ entry, entryIndex, match, level, key });
    });
    for (const { entry, entryIndex, match, level, key } of own) {
      if (level > best.get(key)) continue;
      stack.push({ ...entry, stage: match[1] ? Number(match[1]) : 0, order: setIndex * 100000 + entryIndex, hash: joaat(entry.rig.toLowerCase()) });
    }
  });
  stack.sort((a, b) => a.stage - b.stage || a.priority - b.priority || a.order - b.order);
 
  return stack;
}

// Finds and reads the rig data of a library (its rig dictionaries and the rig-set manager). Cached per library revision.
export async function loadRigData(library) {
  const index = library.index;
  const dictionaries = new Map();
  let sets = null;
  const small = [];
  for (let row = 0; row < index.count; row++) {
    if (index.isArchive(row)) continue;
    const extension = index.extensionOf(index.type[row]);
    if (extension === 'zrd') {
      const bytes = await library.readRow(row, 64 * 1024 * 1024);
      for (const [hash, blob] of parseRigDictionary(bytes)) dictionaries.set(hash, blob);
    } else if (index.hash64(row) === RIG_SET_HASH) small.unshift(row);
    else if ((extension === 'bin' || extension === 'zmt') && index.size[row] > 1000 * 1024 && index.size[row] < 1800 * 1024) small.push(row);
  }
  for (const row of small) {
    const head = await library.readRowPrefix(row, 64);
    if (Buffer.from(head.subarray(0, 4)).toString('latin1') === 'RBF0' && Buffer.from(head).toString('latin1').includes('crRigSetManager')) {
      sets = parseRigSets(await library.readRow(row, 16 * 1024 * 1024));
      break;
    }
  }
  return { dictionaries, sets: sets ?? [] };
}

export { SYSTEM_BASE };

// ----- which garment rig sets a character's clothes use -----
// The game keeps this link in data this tool does not read, so it is worked out from the garment's file name and the rig set names, which
// share their vocabulary: `tshirtcrewneck_mr1_012_regular_cc_un_short_full` is a T-shirt, regular fit, short sleeves, and the rig sets
// `garment/tShirts/Male_TShirt_TorsoRegular` and `…_SleeveRegularShort` are its torso and sleeves. Pieces that match nothing get no
// garment rigs (their helper bones then keep the rest pose).
const FAMILIES = [
  [/^tshirt/, 'tShirts'], [/^tanktop/, 'tankTops'], [/^sweatshirt/, 'sweatshirts'], [/^hoodie/, 'hoodies'], [/^shirt/, 'shirts'], [/^(jacket|blazer|bomber|cardigan)/, 'jackets'],
  [/^coat/, 'coats'], [/^(vest|waistcoat)/, 'vests'], [/^gilet/, 'gilets'], [/^(dressjumpsuit|jumpsuit|overalls|fullbody)/, 'fullBody'], [/^dress/, 'dress'], [/^skirt/, 'skirts'], [/^shorts/, 'shorts'], [/^(pants|trousers|jeans)/, 'pants'],
  [/^(bra|bikini|tube)/, 'bras'], [/^(shoes|boots|heels|sandals|sneakers)/, 'heels'], [/^apron/, 'aprons'], [/^armou?r/, 'armor'], [/^basebottoms/, 'baseBottoms'],
];
const SHARED_SET_FAMILIES = new Set(['baseBottoms']);
const SYNONYMS = { mw: ['mid', 'waist'], hw: ['high', 'waist'], lw: ['low', 'waist'], ulw: ['ultra', 'low', 'waist'], slim: ['tight'], skin: ['tight', 'skin'], skintight: ['tight', 'skin'], un: ['untucked'], tu: ['tucked'] };
const NOT_WORDS = new Set(['full', 'alt', 'cull', 'holster']);
const OPEN_SHOES = /slider|sandal|flip|flop|strap|peep|open|slide/;
const camelTokens = text => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_]+/).filter(Boolean);

// `parts`: the names of the garment parts of the look (file names without extension). `gender`: 'male' or 'female'.
export function garmentRigSets(sets, gender, parts) {
  const chosen = new Map();
  for (const full of parts) {
    const match = /(?:^|_)([a-z]+)_([mf][a-z]\d)_(\d{3})_([a-z0-9_]+)$/.exec(full);
    if (!match) continue;
    const category = match[1];
    const family = FAMILIES.find(([pattern]) => pattern.test(category))?.[1];
    if (!family) continue;
    // `full` ends every file name (the complete mesh, not a cut), `alt` and `cull` mark variants: none of them is a word of the garment.
    // In a dress's name the last word is the length of the skirt, and the rig sets call the longest one `FullLength`, not `Long`.
    const dressWords = family === 'dress' ? { long: ['full'] } : {};
    const words = new Set(match[4].split('_').filter(word => !NOT_WORDS.has(word) && !/^\d+$/.test(word)).flatMap(word => dressWords[word] ?? SYNONYMS[word] ?? [word]));
    for (const piece of category.match(/[a-z]+/g) ?? []) words.add(piece);
    const candidates = sets.filter(set => new RegExp('/ped/human/' + gender + '/garment/' + family + '/[^/]*$').test(set.key) && !/(SecMoHair|Cull|Collar|Bounds)/.test(set.key));
    if (family === 'heels') {
      const heel = ['fh', 'sh', 'mh', 'hh'].find(code => words.has(code));
      if (!heel) continue;
      const open = [...words, category].some(word => OPEN_SHOES.test(word));
      const wanted = 'Heels_' + heel.toUpperCase() + '_' + (open ? 'Open' : 'Close');
      const set = candidates.find(item => item.key.endsWith('/' + (gender === 'male' ? 'Male_' : 'Female_') + wanted));
      if (set) chosen.set(set.key, set);
      continue;
    }
    // One rig set per role (torso, sleeves, or the whole piece): the one that shares the most words with the garment, and the fewest others.
    const roles = new Map();
    for (const set of candidates) {
      const tail = set.key.split('/').pop().replace(/^(Male|Female)_/, '');
      // A dress is one piece whatever its sleeves (`DressMidLengthLooseLongSleeve` is a whole dress, not the sleeves of one).
      const whole = family === 'dress' || family === 'fullBody';
      const role = whole ? 'piece' : /Torso/.test(tail) ? 'torso' : /Sleeve/.test(tail) ? 'sleeve' : /Hem/.test(tail) ? 'hem' : 'piece';
      if (/Additive$/.test(tail) || /^Hem/.test(tail)) continue;
      const tokens = camelTokens(tail);
      const shared = tokens.filter(token => words.has(token)).length;
      const extra = tokens.filter(token => !words.has(token) && !['sleeve', 'torso', 'tshirt', 'tshirts', 'shirt', 'shirts', 'garment'].includes(token)).length;
      const score = shared * 10 - extra + (tokens.includes('regular') ? 1 : 0);
      if (!roles.has(role) || score > roles.get(role).score) roles.set(role, { set, score, shared });
    }
    for (const { set, shared } of roles.values()) if (shared > 0 || /Regular/.test(set.key)) chosen.set(set.key, set);
    // The tights, stockings and leggings of `baseBottoms` share one set (`GarmentLowerBase`), so there are no words to tell them apart by:
    // the family that the file name gives is the set.
    if (SHARED_SET_FAMILIES.has(family)) for (const set of candidates) chosen.set(set.key, set);
  }
  return [...chosen.values()];
}

// The file-name match above gives some garments nothing (sweatshirts, vests, towels, underwear, tags). The garment itself says which helper
// bones it is skinned to, and a rig set says which it writes, so for a garment the name match left without a set, the set that writes
// the helper bones it is skinned to is added. `need`: Map(part name -> Set(helper bone hash)); `outputs(set)`: the Set of helper bone
// hashes a rig set writes. Candidates are the garment sets of the body type (not the culling, feature, bounds and shoe sets). The best one
// covers many of the missing bones and few others (score: covered bones times the share of the set that the garment uses); a set must
// cover at least MIN_GAIN bones and the garment must use at least MIN_SHARE of the set, so that a couple of bones never pull in a whole
// unrelated set. What no set covers keeps the rest pose, as before.
export const MIN_GAIN = 4;
export const MIN_SHARE = 0.2;
export function fillGarmentRigSets(sets, gender, chosen, need, outputs) {
  const picked = new Map(chosen.map(set => [set.key, set]));
  const pool = sets.filter(set => new RegExp('/ped/human/' + gender + '/garment/').test(set.key) && !/\/(cullVolumes|features|heels|armor|baseBottoms)\//.test(set.key) && !/(Bounds|Cull|SecMoHair|Collar)/.test(set.key));
  const added = [];
  for (const [part, bones] of need) {
    if (garmentRigSets(sets, gender, [part]).length) continue;
    const family = FAMILIES.find(([pattern]) => pattern.test(part.replace(/^(cs_[a-z0-9]+|player_story\d+_\d+)_/, '')))?.[1] ?? '';
    for (;;) {
      const covered = new Set(); for (const set of picked.values()) for (const hash of outputs(set)) covered.add(hash);
      const missing = [...bones].filter(hash => !covered.has(hash));
      if (!missing.length) break;
      let best = null;
      for (const set of pool) {
        if (picked.has(set.key)) continue;
        const out = outputs(set);
        const gain = missing.filter(hash => out.has(hash)).length;
        if (gain < MIN_GAIN || gain / out.size < MIN_SHARE) continue;
        const score = gain * gain / out.size;
        const own = family && set.key.includes('/garment/' + family + '/') ? 1 : 0;
        if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) <= 1e-9 && own > best.own)) best = { set, gain, score, own };
      }
      if (!best) break;
      picked.set(best.set.key, best.set);
      added.push({ part, set: best.set, gain: best.gain, missing: missing.length });
    }
  }
  return added;
}

// The rig sets that the name match left out, found from the garments of an assembled model (`model`: a parsed glTF, { json, bin }).
// `rigData`: { dictionaries, sets }. Sets that were already chosen are not returned.
const HELPER_BONE = /^GM_(U01|L01)/;
const NOT_A_GARMENT = /^(hand|feet|head)_|_cull_00$|_eyes$|^(brows|lashes|teeth|eyecaps|hair|piercing|bracelet|watch|fingernails)/;
export function modelGarmentSets(rigData, gender, chosen, model) {
  const need = new Map();
  for (const [part, used] of partBones(model)) {
    if (NOT_A_GARMENT.test(part.replace(/^(cs_[a-z0-9]+|player_story\d+_\d+)_/, ''))) continue;
    const hashes = [...used].filter(name => HELPER_BONE.test(name)).map(name => joaat(name.toLowerCase()));
    if (hashes.length) need.set(part, new Set(hashes));
  }
  if (!need.size) return [];
  const helpers = new Set();
  for (const node of model.json.nodes) if (node.name && HELPER_BONE.test(node.name)) helpers.add(joaat(node.name.toLowerCase()));
  // All the bones a set writes, kept with the rig data; the helper bones among them, for this model only (a model's skeleton holds the
  // bones of its own garments, so the helper bones differ from model to model).
  const written = (rigData.writtenBones ??= new Map());
  const here = new Map();
  const outputs = set => {
    let out = here.get(set.key);
    if (out) return out;
    let all = written.get(set.key);
    if (!all) {
      all = new Set();
      for (const entry of set.entries) {
        if (!/^(deformation|identity)(\[[12]\])?$/.test(entry.group ?? '') || !entry.rig) continue;
        const blob = rigData.dictionaries.get(joaat(entry.rig.toLowerCase()));
        const rig = blob && parseRig(blob);
        if (rig) for (const output of rig.outputs) if (output.kind === 3) all.add(output.hash);
      }
      written.set(set.key, all);
    }
    out = new Set([...all].filter(hash => helpers.has(hash)));
    here.set(set.key, out);
    return out;
  };
  return fillGarmentRigSets(rigData.sets, gender, chosen, need, outputs).map(item => item.set);
}
