// Lets tight clothing follow the skin it lies on. The game skins a garment to muscle and garment helper bones (BM_, GM_) and the body to the
// skeleton bones (SKEL_, RB_, MH_). The rig programs move the two sets of bones by slightly different amounts as soon as the character leaves
// the bind pose: the rest of the garment keeps its own look, but a strap over a shoulder or a legging at a knee slides a few millimetres to a
// centimetre against the skin and sinks into it. Where the game hides that is not in the data this tool reads.
// Here, a garment vertex that lies on the skin at rest takes its influences from the skin under it, fading out with distance, whichever limb the
// skin belongs to (see CROSS; with `cross: 0` only skin of the garment vertex's own limb counts). Loose cloth, away from the skin, keeps its own
// skinning. This is an approximation of tight cloth, not the game's own method. Pure functions over a parsed glTF ({ json, bin }).
import { dot, nearestOnTriangle, restPrimitives, sub } from './glb-read.mjs';

// A garment vertex this close to the skin (metres) follows the skin fully; the pull fades to nothing at `fade`.
export const FOLLOW = 0.012;
export const FADE = 0.04;
// How far cloth follows skin that belongs to another limb (1: as far as skin of its own limb, 0: not at all). At the shoulders and hips the skin
// that is left visible next to a garment edge belongs to the arm or the leg while the cloth beside it belongs to the torso; if only the
// cloth of the same limb followed, the edge would sink behind that skin as soon as the limb moves.
export const CROSS = 1;
// The skin the garments lie on: arms, hands, legs and feet, and the head part (neck and collar).
export const isBodyPart = name => /^(hand|feet)_[a-z]{2}\d_/.test(name) || (/(^|_)head_[a-z]{2}\d_/.test(name) && !name.endsWith('_eyes'));
const LIMBS = [['arm left', /^SKEL_L_UpperArm$/], ['arm right', /^SKEL_R_UpperArm$/], ['leg left', /^SKEL_L_Thigh$/], ['leg right', /^SKEL_R_Thigh$/]];

function barycentric(p, a, b, c) {
  const v0 = sub(b, a), v1 = sub(c, a), v2 = sub(p, a);
  const d00 = dot(v0, v0), d01 = dot(v0, v1), d11 = dot(v1, v1), d20 = dot(v2, v0), d21 = dot(v2, v1);
  const denominator = d00 * d11 - d01 * d01;
  if (Math.abs(denominator) < 1e-18) return [1, 0, 0];
  const v = (d11 * d20 - d01 * d21) / denominator, w = (d00 * d21 - d01 * d20) / denominator;
  return [1 - v - w, v, w];
}

// The limb of every joint of a skin, from the joint's ancestors: the arms and legs hang under the upper arm and the thigh; everything
// else (spine, shoulder girdle, neck, head, helper bones of the torso) is the torso.
function jointLimbs(json, skin) {
  const parentOf = new Map();
  json.nodes.forEach((node, index) => (node.children ?? []).forEach(child => parentOf.set(child, index)));
  return skin.joints.map(joint => {
    for (let at = joint; at !== undefined; at = parentOf.get(at)) {
      const name = json.nodes[at].name ?? '';
      for (const [limb, pattern] of LIMBS) if (pattern.test(name)) return limb;
    }
    return 'torso';
  });
}

// The limb that holds most of the weight of an influence list.
function dominantLimb(entries, limbs) {
  const sums = new Map();
  for (const [joint, weight] of entries) sums.set(limbs[joint], (sums.get(limbs[joint]) ?? 0) + weight);
  let best = null, top = -1;
  for (const [limb, sum] of sums) if (sum > top) { top = sum; best = limb; }
  return best;
}

// `garments`: names of the worn garment parts. Returns the model with the new weights, and counts (null when nothing was fitted).
export function fitGarments(model, { garments, body = isBodyPart, follow = FOLLOW, fade = FADE, cross = CROSS } = {}) {
  const { json } = model;
  if (!json.skins?.length || !garments?.length) return { model, stats: null };
  const wanted = new Set(garments);
  const primitives = restPrimitives(json, model.bin).filter(p => p.part && p.joints);
  const skinPrims = primitives.filter(p => body(p.part) && !wanted.has(p.part));
  const garmentPrims = primitives.filter(p => wanted.has(p.part));
  if (!skinPrims.length || !garmentPrims.length) return { model, stats: null };
  const cell = Math.max(fade, 0.03);
  const grid = new Map(), triangles = [];
  const key = (x, y, z) => x + ',' + y + ',' + z;
  for (const prim of skinPrims) {
    for (let i = 0; i + 2 < prim.indices.length; i += 3) {
      const ids = [prim.indices[i], prim.indices[i + 1], prim.indices[i + 2]];
      const corners = ids.map(v => [prim.positions[v * 3], prim.positions[v * 3 + 1], prim.positions[v * 3 + 2]]);
      const index = triangles.push({ prim, ids, corners }) - 1;
      const lo = [0, 1, 2].map(k => Math.min(corners[0][k], corners[1][k], corners[2][k])), hi = [0, 1, 2].map(k => Math.max(corners[0][k], corners[1][k], corners[2][k]));
      for (let x = Math.floor(lo[0] / cell); x <= Math.floor(hi[0] / cell); x++) for (let y = Math.floor(lo[1] / cell); y <= Math.floor(hi[1] / cell); y++) for (let z = Math.floor(lo[2] / cell); z <= Math.floor(hi[2] / cell); z++) {
        const k = key(x, y, z);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(index);
      }
    }
  }
  const limbsOfSkin = json.skins.map(skin => jointLimbs(json, skin));
  const stats = { garmentParts: [...new Set(garmentPrims.map(p => p.part))], skinParts: [...new Set(skinPrims.map(p => p.part))], vertices: 0, followed: 0, partly: 0 };
  const added = [];
  let size = model.bin.length;
  const align = n => (4 - (n % 4)) % 4;
  const push = (typed, type, componentType, count) => {
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    json.bufferViews.push({ buffer: 0, byteOffset: size, byteLength: bytes.length, target: 34962 });
    json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType, count, type });
    added.push(bytes, new Uint8Array(align(bytes.length)));
    size += bytes.length + align(bytes.length);
    return json.accessors.length - 1;
  };
  for (const prim of garmentPrims) {
    const limbs = limbsOfSkin[prim.skin];
    const newJoints = new Uint16Array(prim.count * 8), newWeights = new Float32Array(prim.count * 8);
    let changed = false;
    for (let v = 0; v < prim.count; v++) {
      const own = [];
      for (let k = 0; k < 8; k++) if (prim.weights[v * 8 + k] > 0) own.push([prim.joints[v * 8 + k], prim.weights[v * 8 + k]]);
      let final = own;
      const p = [prim.positions[v * 3], prim.positions[v * 3 + 1], prim.positions[v * 3 + 2]];
      const cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell), cz = Math.floor(p[2] / cell);
      let best = Infinity, hit = null;
      const seen = new Set();
      for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (let z = cz - 1; z <= cz + 1; z++) {
        for (const index of grid.get(key(x, y, z)) ?? []) {
          if (seen.has(index)) continue;
          seen.add(index);
          const t = triangles[index], { q } = nearestOnTriangle(p, t.corners[0], t.corners[1], t.corners[2]);
          const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2;
          if (d < best) { best = d; hit = { t, q }; }
        }
      }
      stats.vertices++;
      if (hit && Math.sqrt(best) < fade) {
        const distance = Math.sqrt(best);
        const [u, vv, w] = barycentric(hit.q, ...hit.t.corners);
        const bary = [u, vv, w];
        const merged = new Map();
        hit.t.ids.forEach((id, c) => { for (let k = 0; k < 8; k++) { const wt = hit.t.prim.weights[id * 8 + k]; if (wt > 0) merged.set(hit.t.prim.joints[id * 8 + k], (merged.get(hit.t.prim.joints[id * 8 + k]) ?? 0) + wt * Math.max(bary[c], 0)); } });
        const skinEntries = [...merged];
        const sameLimb = skinEntries.length && dominantLimb(skinEntries, limbs) === dominantLimb(own, limbs);
        if (skinEntries.length && (sameLimb || cross > 0)) {
          const s = distance <= follow ? 1 : 1 - (distance - follow) / (fade - follow);
          const t = s * s * (3 - 2 * s) * (sameLimb ? 1 : cross);
          if (t > 0) {
            const blend = new Map();
            for (const [j, wt] of own) blend.set(j, (1 - t) * wt);
            const skinTotal = skinEntries.reduce((a, [, wt]) => a + wt, 0) || 1;
            for (const [j, wt] of skinEntries) blend.set(j, (blend.get(j) ?? 0) + t * wt / skinTotal);
            final = [...blend].sort((a, b) => b[1] - a[1]).slice(0, 8);
            const total = final.reduce((a, [, wt]) => a + wt, 0) || 1;
            final = final.map(([j, wt]) => [j, wt / total]);
            changed = true;
            if (t > 0.5) stats.followed++; else stats.partly++;
          }
        }
      }
      final.forEach(([j, wt], k) => { newJoints[v * 8 + k] = j; newWeights[v * 8 + k] = wt; });
    }
    if (!changed) continue;
    const half = (typed, offset, type) => { const out = type === 'u16' ? new Uint16Array(prim.count * 4) : new Float32Array(prim.count * 4); for (let v = 0; v < prim.count; v++) for (let k = 0; k < 4; k++) out[v * 4 + k] = typed[v * 8 + offset + k]; return out; };
    const attributes = prim.primitive.attributes;
    attributes.JOINTS_0 = push(half(newJoints, 0, 'u16'), 'VEC4', 5123, prim.count);
    attributes.WEIGHTS_0 = push(half(newWeights, 0, 'f32'), 'VEC4', 5126, prim.count);
    attributes.JOINTS_1 = push(half(newJoints, 4, 'u16'), 'VEC4', 5123, prim.count);
    attributes.WEIGHTS_1 = push(half(newWeights, 4, 'f32'), 'VEC4', 5126, prim.count);
  }
  if (!added.length) return { model, stats };
  const bin = new Uint8Array(size);
  bin.set(model.bin);
  let at = model.bin.length;
  for (const chunk of added) { bin.set(chunk, at); at += chunk.length; }
  json.buffers[0].byteLength = size;
  return { model: { json, bin }, stats };
}
