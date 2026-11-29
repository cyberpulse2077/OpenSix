// Hides the skin that clothes cover. Every garment of a ped ships a second, invisible drawable, `<garment>_cull_00`: an open surface that lies on
// the body where the garment covers it, skinned like the garment. The game uses it to leave out the body under the cloth, because that skin
// can only poke through the cloth (the garment and the body are skinned to different bones, so they move a few millimetres apart).
// Here the surfaces are skinned at the rest pose and every body triangle whose three corners lie on one is dropped from the model. The
// body vertices that sit within `reach` of the surface (measured straight onto it, so skin beyond a hem or a neckline stays) count as covered.
// Pure functions over a parsed glTF ({ json, bin }); no imports but the glTF helpers.

import { nearestOnTriangle, restPrimitives } from './glb-read.mjs';

export const CULL_SUFFIX = '_cull_00';
export const DEFAULT_REACH = 0.01;
// The skin parts of a modular ped: arms and hands (`hand_…`), legs and feet (`feet_…`).
export const isSkinPart = name => /^(hand|feet)_[a-z]{2}\d_/.test(name);
export const isCullPart = name => name.endsWith(CULL_SUFFIX);

// ----- the cull surfaces as one triangle soup with a grid over it -----
function buildSurface(cullPrims, cell) {
  const welded = new Map();
  const weld = (primitive, v) => {
    const p = primitive.positions, key = Math.round(p[v * 3] * 1e5) + ',' + Math.round(p[v * 3 + 1] * 1e5) + ',' + Math.round(p[v * 3 + 2] * 1e5);
    let id = welded.get(key);
    if (id === undefined) { id = welded.size; welded.set(key, id); }
    return id;
  };
  const triangles = [];
  for (const primitive of cullPrims) {
    for (let i = 0; i + 2 < primitive.indices.length; i += 3) {
      const ids = [0, 1, 2].map(k => primitive.indices[i + k]);
      const corners = ids.map(v => [primitive.positions[v * 3], primitive.positions[v * 3 + 1], primitive.positions[v * 3 + 2]]);
      triangles.push({ corners, welded: ids.map(v => weld(primitive, v)) });
    }
  }
  // Edges used by one triangle only are the surface's border (seams of the UV layout are welded away).
  const uses = new Map();
  for (const t of triangles) for (let k = 0; k < 3; k++) { const a = t.welded[k], b = t.welded[(k + 1) % 3], key = a < b ? a + ',' + b : b + ',' + a; uses.set(key, (uses.get(key) ?? 0) + 1); }
  const borderVertex = new Set();
  for (const t of triangles) for (let k = 0; k < 3; k++) { const a = t.welded[k], b = t.welded[(k + 1) % 3], key = a < b ? a + ',' + b : b + ',' + a; if (uses.get(key) === 1) { borderVertex.add(a); borderVertex.add(b); } t.border = t.border ?? [false, false, false]; if (uses.get(key) === 1) t.border[k] = true; }
  const grid = new Map();
  const cellKey = (x, y, z) => x + ',' + y + ',' + z;
  triangles.forEach((t, index) => {
    const lo = [0, 1, 2].map(k => Math.min(t.corners[0][k], t.corners[1][k], t.corners[2][k])), hi = [0, 1, 2].map(k => Math.max(t.corners[0][k], t.corners[1][k], t.corners[2][k]));
    for (let x = Math.floor(lo[0] / cell); x <= Math.floor(hi[0] / cell); x++) for (let y = Math.floor(lo[1] / cell); y <= Math.floor(hi[1] / cell); y++) for (let z = Math.floor(lo[2] / cell); z <= Math.floor(hi[2] / cell); z++) {
      const key = cellKey(x, y, z);
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(index);
    }
  });
  return { triangles, borderVertex, grid, cell, cellKey };
}

// Is the point on the surface (within `reach`, measured to the nearest point of the surface, which must not be on its border)?
function covered(surface, p, reach) {
  const { cell } = surface, cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell), cz = Math.floor(p[2] / cell);
  let best = Infinity, hit = null;
  const seen = new Set();
  for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) for (let z = cz - 1; z <= cz + 1; z++) {
    const list = surface.grid.get(surface.cellKey(x, y, z));
    if (!list) continue;
    for (const index of list) {
      if (seen.has(index)) continue;
      seen.add(index);
      const t = surface.triangles[index], { q, region } = nearestOnTriangle(p, t.corners[0], t.corners[1], t.corners[2]);
      const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2;
      if (d < best) { best = d; hit = { t, region }; }
    }
  }
  if (!hit || Math.sqrt(best) > reach) return false;
  const { t, region } = hit;
  if (region === 0) return true;
  if (region <= 3) return !surface.borderVertex.has(t.welded[region - 1]);
  return !t.border[region - 4];
}

// `model`: { json, bin } of a character with the cull drawables assembled in. Returns the model without the cull drawables and without the
// body triangles they cover (same object when there is nothing to cull), and counts.
export function cullBody(model, { reach = DEFAULT_REACH, skin = isSkinPart } = {}) {
  const { json } = model;
  if (!json.skins?.length || !json.meshes?.length) return { model, stats: null };
  const primitives = restPrimitives(json, model.bin);
  const cullPrims = primitives.filter(p => p.part && isCullPart(p.part));
  if (!cullPrims.length) return { model, stats: null };
  const surface = buildSurface(cullPrims, Math.max(reach * 2, 0.02));
  const skinPrims = primitives.filter(p => p.part && !isCullPart(p.part) && skin(p.part));
  const stats = { cullParts: [...new Set(cullPrims.map(p => p.part))], cullTriangles: surface.triangles.length, skinParts: [...new Set(skinPrims.map(p => p.part))], skinVertices: 0, coveredVertices: 0, trianglesBefore: 0, trianglesRemoved: 0 };
  const added = [];
  let size = model.bin.length;
  const align = n => (4 - (n % 4)) % 4;
  for (const primitive of skinPrims) {
    const flags = new Uint8Array(primitive.count);
    for (let v = 0; v < primitive.count; v++) if (covered(surface, [primitive.positions[v * 3], primitive.positions[v * 3 + 1], primitive.positions[v * 3 + 2]], reach)) flags[v] = 1;
    stats.skinVertices += primitive.count; stats.coveredVertices += flags.reduce((a, b) => a + b, 0);
    const kept = [];
    for (let i = 0; i + 2 < primitive.indices.length; i += 3) {
      stats.trianglesBefore++;
      const a = primitive.indices[i], b = primitive.indices[i + 1], c = primitive.indices[i + 2];
      if (flags[a] && flags[b] && flags[c]) stats.trianglesRemoved++; else kept.push(a, b, c);
    }
    if (kept.length === primitive.indices.length) continue;
    const accessor = json.accessors[primitive.primitive.indices];
    const wide = accessor.componentType === 5125;
    const bytes = new Uint8Array(kept.length * (wide ? 4 : 2));
    const view = new DataView(bytes.buffer);
    kept.forEach((value, i) => (wide ? view.setUint32(i * 4, value, true) : view.setUint16(i * 2, value, true)));
    json.bufferViews.push({ buffer: 0, byteOffset: size, byteLength: bytes.length, target: 34963 });
    json.accessors.push({ bufferView: json.bufferViews.length - 1, componentType: accessor.componentType, count: kept.length, type: 'SCALAR' });
    primitive.primitive.indices = json.accessors.length - 1;
    added.push(bytes, new Uint8Array(align(bytes.length)));
    size += bytes.length + align(bytes.length);
  }
  // The cull drawables are not part of the character that is shown, nor are their own bones (GM_CULL_*), which were added to the end of the
  // joint list and which no other mesh uses.
  for (const primitive of cullPrims) { delete json.nodes[primitive.nodeIndex].mesh; delete json.nodes[primitive.nodeIndex].skin; }
  const droppedJoints = new Set();
  json.skins.forEach((skin, skinIndex) => {
    const used = Math.max(-1, ...primitives.filter(p => !isCullPart(p.part ?? '') && json.nodes[p.nodeIndex].skin === skinIndex).map(p => p.maxJoint));
    let keep = skin.joints.length;
    while (keep > used + 1 && /^GM_CULL_/.test(json.nodes[skin.joints[keep - 1]].name ?? '')) keep--;
    if (keep === skin.joints.length) return;
    const removed = skin.joints.slice(keep);
    removed.forEach(node => droppedJoints.add(node));
    skin.joints = skin.joints.slice(0, keep);
    if (skin.inverseBindMatrices !== undefined) json.accessors[skin.inverseBindMatrices].count = keep;
  });
  if (droppedJoints.size) json.nodes.forEach(node => { if (node.children) node.children = node.children.filter(child => !droppedJoints.has(child)); });
  stats.droppedJoints = droppedJoints.size;
  const bin = new Uint8Array(size);
  bin.set(model.bin);
  let at = model.bin.length;
  for (const chunk of added) { bin.set(chunk, at); at += chunk.length; }
  json.buffers[0].byteLength = size;
  return { model: { json, bin }, stats };
}
