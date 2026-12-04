// Deterministic checks of an exported character GLB. Nothing here looks at a picture: every check reads the file and answers pass or fail with numbers.
// The container is validated by the Khronos glTF-Validator (gltf-validator, the reference implementation); the rest checks what that validator does not know
// about: finite geometry, skin weights, texture decoding, raw tint masks used as colour, surfaces that coincide (z-fighting), skin that shows through
// clothing, and morph targets.
import { createRequire } from 'node:module';
import { parseGlb, packGlb } from '../app/glb-animation.mjs';
import { readAccessor, restPrimitives, nearestOnTriangle, sub, dot } from '../app/glb-read.mjs';
import { decodePng, maskShare, MASK_SHARE } from '../app/ped-finish.mjs';

// The validator is a dev dependency of the app folder.
const validator = createRequire(new URL('../app/package.json', import.meta.url))('gltf-validator');

const check = (id, pass, detail) => ({ id, pass: Boolean(pass), detail });
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = v => Math.hypot(v[0], v[1], v[2]);
const unit = v => { const n = length(v); return n > 1e-12 ? [v[0] / n, v[1] / n, v[2] / n] : [0, 0, 0]; };

// What a material is, from the decoder's own classification (`extras.classification.family`) and its alpha mode: 'hair', 'eyes', 'skin', 'sheer' (blended or
// cut out: stockings, lace, lenses: it does not hide what is under it), 'cloth' (opaque layered fabric) or 'accessory' (any other opaque surface: jewellery).
export function materialKind(material) {
  if (material?.name === 'hair') return 'hair';
  const family = String(material?.extras?.classification?.family ?? '').toLowerCase();
  if (family.includes('eyes')) return 'eyes';
  if (family.includes('skin') || family.includes('head')) return 'skin';
  if ((material?.alphaMode ?? 'OPAQUE') !== 'OPAQUE') return 'sheer';
  return family.includes('clothing') ? 'cloth' : 'accessory';
}

export function imageBytes(json, bin, index) {
  const image = json.images?.[index];
  if (!image) return null;
  if (image.bufferView !== undefined) {
    const view = json.bufferViews[image.bufferView];
    return bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
  }
  if (image.uri?.startsWith('data:')) return Buffer.from(image.uri.split(',')[1], 'base64');
  return null;
}

// ----- the container -----
export async function khronosValidation(bytes) {
  const report = await validator.validateBytes(new Uint8Array(bytes), { maxIssues: 0, ignoredIssues: ['UNUSED_OBJECT', 'NODE_EMPTY'] });
  const { numErrors, numWarnings, numInfos } = report.issues;
  const first = report.issues.messages.filter(m => m.severity === 0).slice(0, 4).map(m => m.code + ' ' + m.pointer);
  return check('khronos-validator', numErrors === 0, { version: validator.version(), errors: numErrors, warnings: numWarnings, infos: numInfos, first });
}

// ----- accessors: ranges, finite values, bounds, indices -----
export function geometryChecks({ json, bin }) {
  const out = [];
  const bad = [];
  let triangles = 0, degenerate = 0, nonFinite = 0, outOfRange = 0, boundsOff = 0, badNormals = 0, normalsTotal = 0;
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives) {
    if ((primitive.mode ?? 4) !== 4) continue;
    const position = readAccessor(json, bin, primitive.attributes.POSITION);
    for (const value of position.data) if (!Number.isFinite(value)) nonFinite++;
    const accessor = json.accessors[primitive.attributes.POSITION];
    if (accessor.min && accessor.max) {
      for (let axis = 0; axis < 3; axis++) {
        let low = Infinity, high = -Infinity;
        for (let i = 0; i < position.count; i++) { const v = position.data[i * 3 + axis]; if (v < low) low = v; if (v > high) high = v; }
        if (Math.abs(low - accessor.min[axis]) > 1e-4 || Math.abs(high - accessor.max[axis]) > 1e-4) boundsOff++;
      }
    }
    if (primitive.attributes.NORMAL !== undefined) {
      const normals = readAccessor(json, bin, primitive.attributes.NORMAL);
      for (let i = 0; i < normals.count; i++) { normalsTotal++; if (Math.abs(Math.hypot(normals.data[i * 3], normals.data[i * 3 + 1], normals.data[i * 3 + 2]) - 1) > 0.02) badNormals++; }
    }
    if (primitive.indices === undefined) continue;
    const indices = readAccessor(json, bin, primitive.indices).data;
    if (indices.length % 3) bad.push('index count not a multiple of 3');
    for (let t = 0; t + 2 < indices.length; t += 3) {
      triangles++;
      const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
      if (a >= position.count || b >= position.count || c >= position.count) { outOfRange++; continue; }
      if (a === b || b === c || a === c) { degenerate++; continue; }
      const pa = [position.data[a * 3], position.data[a * 3 + 1], position.data[a * 3 + 2]];
      const pb = [position.data[b * 3], position.data[b * 3 + 1], position.data[b * 3 + 2]];
      const pc = [position.data[c * 3], position.data[c * 3 + 1], position.data[c * 3 + 2]];
      if (length(cross(sub(pb, pa), sub(pc, pa))) < 1e-14) degenerate++;
    }
  }
  out.push(check('finite-positions', nonFinite === 0, { nonFinite }));
  out.push(check('index-range', outOfRange === 0 && bad.length === 0, { outOfRange, problems: bad.slice(0, 3) }));
  out.push(check('accessor-bounds', boundsOff === 0, { primitivesWithWrongMinMax: boundsOff }));
  out.push(check('unit-normals', normalsTotal === 0 || badNormals / normalsTotal < 0.001, { normals: normalsTotal, notUnit: badNormals }));
  out.push(check('degenerate-triangles', triangles === 0 || degenerate / triangles < 0.005, { triangles, degenerate, share: triangles ? +(degenerate / triangles).toFixed(5) : 0 }));
  return out;
}

// ----- skinning -----
export function skinChecks({ json, bin }) {
  let vertices = 0, jointOut = 0, negative = 0, notNormalised = 0, unweighted = 0;
  for (const node of json.nodes ?? []) {
    if (node.mesh === undefined || node.skin === undefined) continue;
    const joints = json.skins[node.skin].joints.length;
    for (const primitive of json.meshes[node.mesh].primitives) {
      const a = primitive.attributes;
      if (a.JOINTS_0 === undefined || a.WEIGHTS_0 === undefined) continue;
      const sets = [[a.JOINTS_0, a.WEIGHTS_0], [a.JOINTS_1, a.WEIGHTS_1]].filter(([j, w]) => j !== undefined && w !== undefined).map(([j, w]) => [readAccessor(json, bin, j).data, readAccessor(json, bin, w).data]);
      const count = json.accessors[a.POSITION].count;
      for (let v = 0; v < count; v++) {
        let sum = 0;
        vertices++;
        for (const [js, ws] of sets) for (let k = 0; k < 4; k++) {
          const weight = ws[v * 4 + k];
          if (weight < 0) negative++;
          if (weight > 0 && js[v * 4 + k] >= joints) jointOut++;
          sum += weight;
        }
        if (sum === 0) unweighted++; else if (Math.abs(sum - 1) > 0.01) notNormalised++;
      }
    }
  }
  return [check('skin-weights', jointOut === 0 && negative === 0 && notNormalised === 0, { skinnedVertices: vertices, jointOutOfRange: jointOut, negative, notNormalised, unweighted })];
}

// ----- textures -----
export function textureChecks({ json, bin }) {
  const out = [];
  const failures = [];
  let decoded = 0;
  const dims = new Map();
  for (let i = 0; i < (json.images?.length ?? 0); i++) {
    const bytes = imageBytes(json, bin, i);
    if (!bytes) { failures.push('image ' + i + ' has no data'); continue; }
    try {
      const image = decodePng(Buffer.from(bytes));
      if (!(image.width > 0 && image.height > 0)) failures.push('image ' + i + ' has no size');
      else { decoded++; dims.set(i, image); }
    } catch (error) { failures.push('image ' + i + ': ' + error.message); }
  }
  out.push(check('textures-decode', failures.length === 0, { images: json.images?.length ?? 0, decoded, failures: failures.slice(0, 4) }));
  // A tint mask (red and blue at the ends of their range, green the shade) must not be a material's colour: it is a recipe for a colour, not a picture. An image
  // whose pixels are all the same (the 4 by 4 solid white that the game gives a grenade as its colour texture) has no shade and is a plain colour.
  const uniform = image => { for (let i = image.channels; i < image.width * image.height * image.channels; i++) if (image.data[i] !== image.data[i % image.channels]) return false; return true; };
  // A material whose colour texture the decoder baked from the garment's preset (extras.ped_tint.png, a fabric_<preset>_<hash>.png) is a picture whatever its
  // pixels are: a white or cream garment has red and blue at the top of their range, as a mask has, and so has its green. Only a raw texture can be a mask.
  const raw = [];
  json.materials?.forEach((material, index) => {
    const texture = material.pbrMetallicRoughness?.baseColorTexture;
    if (!texture) return;
    if (typeof material.extras?.ped_tint?.png === 'string') return;
    const source = json.textures[texture.index].source;
    const image = dims.get(source);
    if (!image) return;
    const share = maskShare(image);
    if (share >= MASK_SHARE && !uniform(image)) raw.push({ material: index, name: material.name, image: source, maskShare: +share.toFixed(3), size: image.width + 'x' + image.height });
  });
  out.push(check('no-raw-tint-mask-as-colour', raw.length === 0, { rawMasks: raw }));
  return out;
}

// ----- garment colour: the bake follows the game's data -----
// A layered ped garment stores in each vertex's raw colour (_COLOR0, green byte / 4) the number of its sub-material (0 to 7); its colour preset lists a colour per
// sub-material and the exporter bakes them into one texture. Under the triangles of a part the baked texture must average to about that part's preset colour
// (the weave, wear and tint-mask layers shade it, so the tolerance is wide). A colour patch on a garment that matches its part's preset colour is in the game's
// mesh and preset data; one that does not is the exporter's.
export function garmentBakeChecks({ json, bin }, { tolerance = 60, minimum = 40 } = {}) {
  const outliers = [];
  let parts = 0, matching = 0, garments = 0;
  for (const node of json.nodes ?? []) {
    if (node.mesh === undefined) continue;
    for (const primitive of json.meshes[node.mesh].primitives) {
      const material = json.materials[primitive.material];
      const preset = material?.extras?.ped_tint?.preset_colours;
      const texture = material?.pbrMetallicRoughness?.baseColorTexture;
      if (!preset || !texture || primitive.attributes._COLOR0 === undefined) continue;
      const bytes = imageBytes(json, bin, json.textures[texture.index].source);
      if (!bytes) continue;
      const image = decodePng(Buffer.from(bytes));
      const colour = readAccessor(json, bin, primitive.attributes._COLOR0).data;
      const uv = readAccessor(json, bin, primitive.attributes['TEXCOORD_' + (texture.texCoord ?? 0)]).data;
      const indices = readAccessor(json, bin, primitive.indices).data;
      const sums = new Map();
      for (let tri = 0; tri + 2 < indices.length; tri += 3) {
        const [a, b, c] = [indices[tri], indices[tri + 1], indices[tri + 2]];
        const part = (Math.round(colour[a * 4 + 1] * 255) >> 2) & 7;
        const u = (uv[a * 2] + uv[b * 2] + uv[c * 2]) / 3, v = (uv[a * 2 + 1] + uv[b * 2 + 1] + uv[c * 2 + 1]) / 3;
        const x = Math.min(image.width - 1, Math.floor((((u % 1) + 1) % 1) * image.width)), y = Math.min(image.height - 1, Math.floor((((v % 1) + 1) % 1) * image.height));
        const at = (y * image.width + x) * image.channels;
        const entry = sums.get(part) ?? sums.set(part, { n: 0, rgb: [0, 0, 0] }).get(part);
        entry.n++; for (let k = 0; k < 3; k++) entry.rgb[k] += image.data[at + k];
      }
      garments++;
      for (const [part, entry] of sums) {
        if (entry.n < minimum || !preset[part]) continue;
        parts++;
        const mean = entry.rgb.map(value => value / entry.n);
        const distance = Math.hypot(mean[0] - preset[part][0], mean[1] - preset[part][1], mean[2] - preset[part][2]);
        if (distance <= tolerance) matching++; else outliers.push({ garment: String(material.name).split('/')[0], part, triangles: entry.n, presetColour: preset[part], bakedMean: mean.map(Math.round), distance: Math.round(distance) });
      }
    }
  }
  return [check('garment-bake-follows-preset', parts === 0 || matching / parts >= 0.75, { garments, partsChecked: parts, withinTolerance: matching, tolerance, outliers: outliers.slice(0, 5) })];
}

// ----- surfaces that coincide -----
function triangleList(rest, json, kinds) {
  const list = [];
  for (const entry of rest) {
    const part = String(json.nodes[entry.nodeIndex].name ?? '').split('/')[0];
    const kind = materialKind(json.materials?.[entry.primitive.material]);
    if (!kinds.includes(kind)) continue;
    const double = json.materials?.[entry.primitive.material]?.doubleSided === true; // the viewer draws both faces of such a material
    const { positions, indices } = entry;
    for (let t = 0; t + 2 < indices.length; t += 3) {
      const a = indices[t], b = indices[t + 1], c = indices[t + 2];
      const pa = [positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2]], pb = [positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2]], pc = [positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]];
      const normal = cross(sub(pb, pa), sub(pc, pa));
      const area = length(normal) / 2;
      if (!(area > 1e-10)) continue;
      list.push({ kind, double, primitive: entry.primitiveIndex, node: entry.nodeIndex, part, a: pa, b: pb, c: pc, n: unit(normal), area, centre: [(pa[0] + pb[0] + pc[0]) / 3, (pa[1] + pb[1] + pc[1]) / 3, (pa[2] + pb[2] + pc[2]) / 3], vertices: [a, b, c].map(i => Math.round(positions[i * 3] * 1e4) + ',' + Math.round(positions[i * 3 + 1] * 1e4) + ',' + Math.round(positions[i * 3 + 2] * 1e4)) });
    }
  }
  return list;
}

class Grid {
  constructor(cell) { this.cell = cell; this.cells = new Map(); }
  key(x, y, z) { return Math.floor(x / this.cell) + ',' + Math.floor(y / this.cell) + ',' + Math.floor(z / this.cell); }
  add(item, point) { const k = this.key(point[0], point[1], point[2]); (this.cells.get(k) ?? this.cells.set(k, []).get(k)).push(item); }
  near(point, reach = 1) {
    const out = [];
    const [cx, cy, cz] = [Math.floor(point[0] / this.cell), Math.floor(point[1] / this.cell), Math.floor(point[2] / this.cell)];
    for (let x = -reach; x <= reach; x++) for (let y = -reach; y <= reach; y++) for (let z = -reach; z <= reach; z++) {
      const cell = this.cells.get((cx + x) + ',' + (cy + y) + ',' + (cz + z));
      if (cell) out.push(...cell);
    }
    return out;
  }
}

// ----- what the viewer can tell apart -----
// Two surfaces fight for a pixel only when their depths fall on the same value of the depth buffer. The viewer (app/asset-viewer.mjs) frames the bounding
// sphere of the model (radius R) with the camera at (1.45, 0.85, 2.7) R from its centre, near plane R / 150, and a WebGL depth buffer of 24 bits, whose step at
// distance z is z^2 / (near 2^24). That step (0.09 mm for a standing figure) is the distance under which two surfaces are indistinguishable. A tolerance
// larger than it reports surfaces that the viewer draws apart.
export function viewerDepthResolution(rest) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const entry of rest) for (let i = 0; i < entry.count; i++) for (let k = 0; k < 3; k++) { const value = entry.positions[i * 3 + k]; if (value < lo[k]) lo[k] = value; if (value > hi[k]) hi[k] = value; }
  const radius = Math.max(Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2, 0.001); // THREE.Box3.getBoundingSphere: half the diagonal of the box
  const distance = Math.hypot(1.45, 0.85, 2.7) * radius, near = radius / 150;
  return { radius, distance, near, resolution: distance * distance / (near * 2 ** 24) };
}

// Triangles of two different primitives that lie on each other (within `distance`, facing the same way) are drawn in the same pixels: z-fighting. The default
// distance is the viewer's depth resolution.
// `covering`: the names of the parts that hide skin in the game's data (null: every opaque garment counts). A necklace resting on the neck is not cover.
export function coincidentSurfaces(json, bin, { distance = null, covering = null, rest = restPrimitives(json, bin) } = {}) {
  distance ??= viewerDepthResolution(rest).resolution;
  const triangles = triangleList(rest, json, ['skin', 'cloth', 'accessory']);
  const grid = new Grid(distance * 4);
  for (const tri of triangles) grid.add(tri, tri.centre);
  let skinUnderCover = 0, others = 0;
  const examples = [];
  const seen = new Set();
  triangles.forEach((tri, index) => {
    for (const other of grid.near(tri.centre)) {
      if (other === tri || other.primitive === tri.primitive && other.node === tri.node) continue;
      if (other.centre[0] < tri.centre[0] || (other.centre[0] === tri.centre[0] && other.centre[1] < tri.centre[1])) continue;
      if (Math.hypot(...sub(other.centre, tri.centre)) > distance) continue;
      if (Math.abs(dot(other.n, tri.n)) < 0.98) continue;
      const key = index + ':' + triangles.indexOf(other);
      if (seen.has(key)) continue;
      seen.add(key);
      const covers = x => x.kind === 'cloth' && (!covering || covering.has(x.part));
      const skinPair = (tri.kind === 'skin' && covers(other)) || (other.kind === 'skin' && covers(tri));
      if (skinPair) { skinUnderCover++; if (examples.length < 3) examples.push({ parts: [tri.part, other.part], at: tri.centre.map(v => +v.toFixed(3)) }); } else others++;
    }
  });
  return check('no-skin-coincident-with-cloth', skinUnderCover === 0, { triangles: triangles.length, distanceMm: +(distance * 1000).toFixed(3), skinAgainstOpaqueCloth: skinUnderCover, otherLayerPairsInformational: others, examples });
}

// ----- skin that shows through clothing -----
// A skin triangle is covered when a ray from its centre along its outward normal meets clothing within `reach`. The skin that is not covered but lies in a
// tiny island, close to clothing, is skin poking out through the cloth (a speck). Islands are the connected sets of such triangles (shared vertices).
const RAY_EPSILON = 1e-9;
function rayTriangle(origin, direction, tri) {
  const e1 = sub(tri.b, tri.a), e2 = sub(tri.c, tri.a);
  const p = cross(direction, e2);
  const det = dot(e1, p);
  if (Math.abs(det) < RAY_EPSILON) return null;
  const inv = 1 / det;
  const t0 = sub(origin, tri.a);
  const u = dot(t0, p) * inv;
  if (u < 0 || u > 1) return null;
  const q = cross(t0, e1);
  const v = dot(direction, q) * inv;
  if (v < 0 || u + v > 1) return null;
  const t = dot(e2, q) * inv;
  return t > 1e-5 ? t : null;
}

export function skinSpecks(json, bin, { reach = 0.12, near = 0.03, island = 0.0003, rest = restPrimitives(json, bin) } = {}) {
  const skin = triangleList(rest, json, ['skin']);
  const cloth = triangleList(rest, json, ['cloth']);
  const grid = new Grid(0.02);
  for (const tri of cloth) for (const point of [tri.a, tri.b, tri.c, tri.centre]) grid.add(tri, point);
  // orient each skin normal away from the body: the vertex normals of the primitive tell which side is out
  const exposed = [];
  let covered = 0;
  for (const tri of skin) {
    let hit = false;
    for (let step = 0.005; step <= reach && !hit; step += 0.01) {
      const point = [tri.centre[0] + tri.n[0] * step, tri.centre[1] + tri.n[1] * step, tri.centre[2] + tri.n[2] * step];
      for (const other of grid.near(point, 1)) if (rayTriangle(tri.centre, tri.n, other) !== null) { hit = true; break; }
    }
    if (hit) covered++; else exposed.push(tri);
  }
  // connected islands of exposed skin
  const byVertex = new Map();
  exposed.forEach((tri, i) => tri.vertices.forEach(v => (byVertex.get(v) ?? byVertex.set(v, []).get(v)).push(i)));
  const label = new Int32Array(exposed.length).fill(-1);
  const islands = [];
  for (let i = 0; i < exposed.length; i++) {
    if (label[i] >= 0) continue;
    const stack = [i], members = [];
    label[i] = islands.length;
    while (stack.length) {
      const at = stack.pop();
      members.push(at);
      for (const v of exposed[at].vertices) for (const next of byVertex.get(v)) if (label[next] < 0) { label[next] = islands.length; stack.push(next); }
    }
    islands.push(members);
  }
  const specks = [];
  for (const members of islands) {
    const area = members.reduce((sum, i) => sum + exposed[i].area, 0);
    if (area >= island) continue;
    // close to clothing: some corner of the island lies within `near` of a clothing triangle
    let closest = Infinity;
    for (const i of members) for (const point of [exposed[i].a, exposed[i].b, exposed[i].c]) {
      for (const other of grid.near(point, 2)) closest = Math.min(closest, Math.hypot(...sub(point, nearestOnTriangle(point, other.a, other.b, other.c).q)));
    }
    if (closest <= near) specks.push({ triangles: members.length, areaMm2: Math.round(area * 1e6), at: exposed[members[0]].centre.map(v => +v.toFixed(3)), part: exposed[members[0]].part, clothMm: Math.round(closest * 1000) });
  }
  return { covered, exposed: exposed.length, specks };
}

export function skinSpeckCheck(json, bin, options) {
  const { covered, exposed, specks } = skinSpecks(json, bin, options);
  return check('no-skin-through-clothing', specks.length === 0, { skinTrianglesCovered: covered, skinTrianglesExposed: exposed, specks: specks.length, examples: specks.slice(0, 5) });
}

// ----- morph targets (the face shape keys) -----
function readSparseOrDense(json, bin, index) {
  const accessor = json.accessors[index];
  const count = accessor.count;
  const data = new Float64Array(count * 3);
  if (accessor.bufferView !== undefined) data.set(readAccessor(json, bin, index).data);
  if (accessor.sparse) {
    const view = id => json.bufferViews[id];
    const at = view(accessor.sparse.indices.bufferView), vals = view(accessor.sparse.values.bufferView);
    const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const size = { 5121: 1, 5123: 2, 5125: 4 }[accessor.sparse.indices.componentType];
    const getter = { 5121: 'getUint8', 5123: 'getUint16', 5125: 'getUint32' }[accessor.sparse.indices.componentType];
    const base = (at.byteOffset ?? 0) + (accessor.sparse.indices.byteOffset ?? 0), valueBase = (vals.byteOffset ?? 0) + (accessor.sparse.values.byteOffset ?? 0);
    for (let i = 0; i < accessor.sparse.count; i++) {
      const target = dv[getter](base + i * size, true);
      if (target >= count) return { error: 'sparse index ' + target + ' out of range ' + count };
      for (let k = 0; k < 3; k++) data[target * 3 + k] = dv.getFloat32(valueBase + (i * 3 + k) * 4, true);
    }
  }
  return { data, count };
}

export function morphChecks({ json, bin }, { expectedKeys = null, maxDelta = 0.15 } = {}) {
  const out = [];
  let meshes = 0, keys = 0, nonFinite = 0, tooBig = 0, biggest = 0, empty = 0;
  const problems = [];
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives) {
    if (!primitive.targets?.length) continue;
    meshes++;
    const count = json.accessors[primitive.attributes.POSITION].count;
    const targetNames = mesh.extras?.targetNames ?? [];
    if (targetNames.length !== primitive.targets.length) problems.push('mesh ' + mesh.name + ' names ' + targetNames.length + ' vs targets ' + primitive.targets.length);
    if (new Set(targetNames).size !== targetNames.length) problems.push('mesh ' + mesh.name + ' repeats a key name');
    primitive.targets.forEach((target, k) => {
      keys++;
      const read = readSparseOrDense(json, bin, target.POSITION);
      if (read.error) { problems.push(read.error); return; }
      if (read.count !== count) problems.push('target ' + k + ' has ' + read.count + ' vertices, the primitive ' + count);
      let moved = 0;
      for (let i = 0; i < read.count; i++) {
        const d = Math.hypot(read.data[i * 3], read.data[i * 3 + 1], read.data[i * 3 + 2]);
        if (!Number.isFinite(d)) { nonFinite++; continue; }
        if (d > 0) moved++;
        if (d > biggest) biggest = d;
        if (d > maxDelta) tooBig++;
      }
      if (!moved) empty++;
    });
  }
  out.push(check('morph-targets-valid', meshes > 0 && nonFinite === 0 && tooBig === 0 && empty === 0 && problems.length === 0, { meshesWithTargets: meshes, keys, nonFinite, deltasOver: maxDelta + ' m: ' + tooBig, keysThatMoveNothing: empty, largestDeltaMm: +(biggest * 1000).toFixed(1), problems: problems.slice(0, 3) }));
  if (expectedKeys !== null) out.push(check('morph-key-count', keys === expectedKeys, { keys, expected: expectedKeys }));
  return out;
}

// The frame of the rasterisers: 3 m by 3 m around the origin in every view, so two files can be compared pixel for pixel.
export const FRAME = { lo: [-1.5, -1.5], hi: [1.5, 1.5] };

// ----- depth ties, measured with a z-buffer -----
// The visible symptom of skin lying on a garment: in some pixel the skin and the garment are at the same depth. A software rasteriser draws every
// front-facing skin and covering-garment triangle from six directions around the figure (orthographic, 3 mm pixels); a pixel where both come within
// `epsilon` of the nearest surface is a depth tie, and the GPU will pick either. `epsilon` is the viewer's depth resolution unless given. A pixel on the line
// where two surfaces cross is also a tie by definition; it is one pixel wide, so a handful of them is a crossing, not a patch of fighting surfaces.
export function zFightPixels(json, bin, { covering = null, epsilon = null, pixel = 0.003, rest = restPrimitives(json, bin) } = {}) {
  epsilon ??= viewerDepthResolution(rest).resolution;
  const all = triangleList(rest, json, ['skin', 'cloth']).filter(tri => tri.kind === 'skin' || !covering || covering.has(tri.part));
  const views = [0, 60, 120, 180, 240, 300].map(degrees => { const a = degrees * Math.PI / 180; return { forward: [-Math.sin(a), 0, -Math.cos(a)], right: [Math.cos(a), 0, -Math.sin(a)] }; });
  let ties = 0, blocks = 0;
  const perView = [], examples = [];
  for (const view of views) {
    const project = point => [dot(point, view.right), point[1], dot(point, view.forward)];
    const faced = [];
    for (const tri of all) if (tri.double || dot(tri.n, view.forward) < 0) faced.push({ kind: tri.kind, part: tri.part, p: [project(tri.a), project(tri.b), project(tri.c)] });
    if (!faced.length) { perView.push(0); continue; }
    const lo = FRAME.lo, hi = FRAME.hi;
    const width = Math.ceil((hi[0] - lo[0]) / pixel) + 1, height = Math.ceil((hi[1] - lo[1]) / pixel) + 1;
    const nearest = new Float32Array(width * height).fill(Infinity);
    const bits = new Uint8Array(width * height);
    const owner = new Map();
    const each = (tri, visit) => {
      const [a, b, c] = tri.p.map(q => [(q[0] - lo[0]) / pixel, (q[1] - lo[1]) / pixel, q[2]]);
      const area = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
      if (Math.abs(area) < 1e-9) return;
      const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), x1 = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), y1 = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const qx = x + 0.5, qy = y + 0.5;
        const w1 = ((qx - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (qy - a[1])) / area, w2 = ((b[0] - a[0]) * (qy - a[1]) - (qx - a[0]) * (b[1] - a[1])) / area, w0 = 1 - w1 - w2;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        visit(y * width + x, w0 * a[2] + w1 * b[2] + w2 * c[2]);
      }
    };
    for (const tri of faced) each(tri, (at, depth) => { if (depth < nearest[at]) nearest[at] = depth; });
    for (const tri of faced) each(tri, (at, depth) => { if (depth <= nearest[at] + epsilon) { bits[at] |= tri.kind === 'skin' ? 1 : 2; (owner.get(at) ?? owner.set(at, []).get(at)).push(tri.part); } });
    let count = 0;
    for (let at = 0; at < bits.length; at++) if (bits[at] === 3) {
      count++;
      if (examples.length < 6) { const parts = [...new Set(owner.get(at))]; const u = lo[0] + ((at % width) + 0.5) * pixel, y = lo[1] + (Math.floor(at / width) + 0.5) * pixel, d = nearest[at]; examples.push({ at: [0, 1, 2].map(k => +(view.right[k] * u + (k === 1 ? y : 0) + view.forward[k] * d).toFixed(3)), parts }); }
    }
    // 2 by 2 blocks of tied pixels: an area, not the one-pixel line where two surfaces cross
    for (let y = 0; y + 1 < height; y++) for (let x = 0; x + 1 < width; x++) { const at = y * width + x; if (bits[at] === 3 && bits[at + 1] === 3 && bits[at + width] === 3 && bits[at + width + 1] === 3) blocks++; }
    perView.push(count);
    ties += count;
  }
  return check('no-z-buffer-ties-skin-vs-cloth', blocks === 0, { views: 6, pixelMm: pixel * 1000, epsilonMm: +(epsilon * 1000).toFixed(3), tiedPixelsPerView: perView, tiedPixels: ties, tiedAreas2x2: blocks, at: examples });
}

// A pixel whose nearest opaque surface is a back face looks through a hole into the inside of the body or a garment. Counted from the same six views.
export function seeThroughPixels(json, bin, { pixel = 0.003, rest = restPrimitives(json, bin) } = {}) {
  const masks = [];
  const all = triangleList(rest, json, ['skin', 'cloth', 'accessory']);
  const views = [0, 60, 120, 180, 240, 300].map(degrees => { const a = degrees * Math.PI / 180; return { forward: [-Math.sin(a), 0, -Math.cos(a)], right: [Math.cos(a), 0, -Math.sin(a)] }; });
  const perView = [];
  for (const view of views) {
    const project = point => [dot(point, view.right), point[1], dot(point, view.forward)];
    const projected = all.map(tri => ({ back: dot(tri.n, view.forward) > 0, p: [project(tri.a), project(tri.b), project(tri.c)] }));
    const lo = FRAME.lo, hi = FRAME.hi;
    const width = Math.ceil((hi[0] - lo[0]) / pixel) + 1, height = Math.ceil((hi[1] - lo[1]) / pixel) + 1;
    const nearest = new Float32Array(width * height).fill(Infinity), back = new Uint8Array(width * height);
    for (const tri of projected) {
      const [a, b, c] = tri.p.map(q => [(q[0] - lo[0]) / pixel, (q[1] - lo[1]) / pixel, q[2]]);
      const area = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
      if (Math.abs(area) < 1e-9) continue;
      const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), x1 = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
      const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), y1 = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const qx = x + 0.5, qy = y + 0.5;
        const w1 = ((qx - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (qy - a[1])) / area, w2 = ((b[0] - a[0]) * (qy - a[1]) - (qx - a[0]) * (b[1] - a[1])) / area, w0 = 1 - w1 - w2;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const depth = w0 * a[2] + w1 * b[2] + w2 * c[2], at = y * width + x;
        if (depth < nearest[at]) { nearest[at] = depth; back[at] = tri.back ? 1 : 0; }
      }
    }
    let count = 0;
    for (const value of back) count += value;
    perView.push(count);
    masks.push({ back, width, lo, right: view.right, forward: view.forward });
  }
  return { perView, total: perView.reduce((a, b) => a + b, 0), masks, pixel };
}

export const VIEWS = [0, 60, 120, 180, 240, 300].map(degrees => { const a = degrees * Math.PI / 180; return { degrees, forward: [-Math.sin(a), 0, -Math.cos(a)], right: [Math.cos(a), 0, -Math.sin(a)] }; });
export const KIND = { skin: 1, cloth: 2, accessory: 3 };

// Which surface owns each pixel (0 nothing, 1 skin, 2 covering garment, 3 any other opaque surface) when the model is drawn orthographically along `view`: the
// frame is FRAME, pixel (x, y) is at lo + (x + 0.5, y + 0.5) * pixel, y up. A triangle of a one-sided material is drawn when it faces the view, one of a
// double-sided material (every material of the exported characters) from both sides, as the viewer draws it. `nearest` and `clothNearest` are the depth of
// the nearest surface and of the nearest covering garment.
export function ownerMap(all, view, { pixel = 0.002, covering = null } = {}) {
  const project = point => [dot(point, view.right), point[1], dot(point, view.forward)];
  const lo = FRAME.lo, hi = FRAME.hi;
  const width = Math.ceil((hi[0] - lo[0]) / pixel) + 1, height = Math.ceil((hi[1] - lo[1]) / pixel) + 1;
  const nearest = new Float32Array(width * height).fill(Infinity), owner = new Uint8Array(width * height), clothNearest = new Float32Array(width * height).fill(Infinity);
  for (const tri of all) {
    if (!tri.double && dot(tri.n, view.forward) >= 0) continue; // a GPU culls exactly the back faces of a one-sided material: an edge-on front face still covers its pixels
    const kind = tri.kind === 'cloth' && covering && !covering.has(tri.part) ? KIND.accessory : KIND[tri.kind];
    const [a, b, c] = [tri.a, tri.b, tri.c].map(point => { const q = project(point); return [(q[0] - lo[0]) / pixel, (q[1] - lo[1]) / pixel, q[2]]; });
    const area = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
    if (Math.abs(area) < 1e-9) continue;
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0]))), x1 = Math.min(width - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]))), y1 = Math.min(height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const qx = x + 0.5, qy = y + 0.5;
      const w1 = ((qx - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (qy - a[1])) / area, w2 = ((b[0] - a[0]) * (qy - a[1]) - (qx - a[0]) * (b[1] - a[1])) / area, w0 = 1 - w1 - w2;
      if (w0 < 0 || w1 < 0 || w2 < 0) continue;
      const depth = w0 * a[2] + w1 * b[2] + w2 * c[2], at = y * width + x;
      if (depth < nearest[at]) { nearest[at] = depth; owner[at] = kind; }
      if (kind === KIND.cloth && depth < clothNearest[at]) clothNearest[at] = depth;
    }
  }
  return { owner, nearest, clothNearest, width, height };
}

// The 4-connected islands of skin pixels of an owner map, each labelled completely: its pixels, and whether every pixel around it is a covering garment.
export function skinIslands(owner, width, height) {
  const seen = new Uint8Array(width * height), islands = [];
  for (let start = 0; start < owner.length; start++) {
    if (owner[start] !== 1 || seen[start]) continue;
    const stack = [start], members = [];
    seen[start] = 1;
    let surrounded = true;
    while (stack.length) {
      const at = stack.pop();
      members.push(at);
      const x = at % width, y = (at - x) / width;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) { surrounded = false; continue; }
        const next = ny * width + nx;
        if (owner[next] === 1) { if (!seen[next]) { seen[next] = 1; stack.push(next); } }
        else if (owner[next] !== 2) surrounded = false;
      }
    }
    islands.push({ members, surrounded });
  }
  return islands;
}

// ----- skin dots: what is seen -----
// The symptom itself, with no tolerance: draw every front-facing opaque triangle (skin, garments, everything else) with a z-buffer from six directions at 2 mm
// pixels (a back face is culled, an edge-on front face is drawn, as a GPU does), keep which kind owns the nearest surface of each pixel, and find the islands
// of skin pixels (4-connected) that are at most `largest` pixels and whose every neighbouring pixel is a garment: a dot of skin on the cloth. A bare arm, neck
// or face is a big island (or borders something other than a garment).
// A dot is skin at the level of the cloth around it: somewhere in the island the cloth behind the skin is at most `poke` behind it (skin poking through the
// cloth, or showing through a hole in it). A small patch of skin well in front of the cloth behind it (the chest in the open collar of a blouse) is an
// opening in the garment and is counted apart.
// `covering`: the parts that hide skin (null: every opaque garment). Nails, rings and necklaces are other surfaces: skin between them is not a dot.
export function skinDots(json, bin, { pixel = 0.002, largest = 40, poke = 0.003, keep = 6, covering = null, rest = restPrimitives(json, bin) } = {}) {
  const all = triangleList(rest, json, ['skin', 'cloth', 'accessory']);
  const perView = [], examples = [];
  let openings = 0;
  const lo = FRAME.lo;
  for (const view of VIEWS) {
    const { owner, nearest, clothNearest, width, height } = ownerMap(all, view, { pixel, covering });
    let dots = 0;
    for (const { members, surrounded } of skinIslands(owner, width, height)) {
      if (surrounded && members.length <= largest && members.every(at => !(clothNearest[at] - nearest[at] <= poke))) { openings++; continue; }
      if (surrounded && members.length <= largest) {
        dots++;
        if (examples.length < keep) { const at = members[0], u = lo[0] + ((at % width) + 0.5) * pixel, y = lo[1] + (Math.floor(at / width) + 0.5) * pixel; examples.push({ view: perView.length, pixels: members.length, screen: [+u.toFixed(5), +y.toFixed(5)], at: [+(view.right[0] * u + view.forward[0] * nearest[at]).toFixed(3), +y.toFixed(3), +(view.right[2] * u + view.forward[2] * nearest[at]).toFixed(3)] }); }
      }
    }
    perView.push(dots);
  }
  const total = perView.reduce((sum, value) => sum + value, 0);
  return check('no-skin-dots-on-cloth', total === 0, { views: 6, pixelMm: pixel * 1000, largestDotPixels: largest, pokeMm: poke * 1000, dotsPerView: perView, dots: total, smallOpeningsInformational: openings, examples });
}

// ----- the face keys: left and right, and the viewer's own loader -----
export function morphSymmetry({ json, bin }) {
  let pairs = 0, mirrored = 0, balanced = 0;
  const bad = [];
  for (const mesh of json.meshes ?? []) {
    const names = mesh.extras?.targetNames ?? [];
    const primitive = mesh.primitives.find(item => item.targets?.length);
    if (!primitive || names.length < 8) continue;
    const base = key => key.replace(/^face_\d+_/, '');
    const byBase = new Map(names.map((name, k) => [base(name), k]));
    const stats = k => {
      const read = readSparseOrDense(json, bin, primitive.targets[k].POSITION);
      const position = readAccessor(json, bin, primitive.attributes.POSITION).data;
      let total = 0, weighted = 0;
      for (let i = 0; i < read.count; i++) {
        const d = Math.hypot(read.data[i * 3], read.data[i * 3 + 1], read.data[i * 3 + 2]);
        total += d; weighted += d * position[i * 3];
      }
      return { total, x: total ? weighted / total : 0 };
    };
    for (const [key, left] of byBase) {
      // single keys only: the corrective shapes that blend two movements (`…_x_…`) are not mirror images by design
      if (!key.startsWith('l_') || key.includes('_x_')) continue;
      const right = byBase.get('r_' + key.slice(2));
      if (right === undefined) continue;
      const l = stats(left), r = stats(right);
      if (l.total < 1e-6 || r.total < 1e-6) continue;
      pairs++;
      const ratio = l.total / r.total;
      if (ratio > 0.7 && ratio < 1.43) balanced++; else bad.push(key + ' amount ratio ' + ratio.toFixed(2));
      // the two sides of the face: their centres lie on opposite sides of the middle (x = 0)
      if (Math.abs(l.x) < 0.005 || Math.abs(r.x) < 0.005 || Math.sign(l.x) !== Math.sign(r.x)) mirrored++; else bad.push(key + ' both on one side');
    }
  }
  return [check('face-keys-left-right-pairs', pairs >= 10 && balanced / pairs >= 0.9 && mirrored / pairs >= 0.95, { pairs, similarAmount: balanced, onOppositeSides: mirrored, problems: bad.slice(0, 4) })];
}

// three.js reads the same file: the key names reach morphTargetDictionary and its decoded deltas equal an independent reader's.
export async function viewerLoadsMorphs({ json, bin }) {
  const three = await import(new URL('../app/node_modules/three/build/three.module.js', import.meta.url).href);
  const { GLTFLoader } = await import(new URL('../app/node_modules/three/examples/jsm/loaders/GLTFLoader.js', import.meta.url).href);
  // The pictures are not needed to read geometry.
  const plain = structuredClone(json);
  delete plain.images; delete plain.textures; delete plain.samplers;
  for (const material of plain.materials ?? []) for (const slot of ['baseColorTexture', 'metallicRoughnessTexture']) delete material.pbrMetallicRoughness?.[slot];
  for (const material of plain.materials ?? []) { delete material.normalTexture; delete material.occlusionTexture; delete material.emissiveTexture; }
  const packed = packGlb({ json: plain, bin });
  const scene = await new Promise((resolve, reject) => new GLTFLoader().parse(packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength), '', gltf => resolve(gltf.scene), reject));
  let meshes = 0, keys = 0, wrongNames = 0, wrongDeltas = 0, compared = 0;
  const source = (json.meshes ?? []).filter(mesh => mesh.primitives.some(p => p.targets?.length));
  scene.traverse(object => {
    if (!object.isMesh || !object.morphTargetDictionary) return;
    meshes++;
    const mesh = source.find(item => item.extras?.targetNames?.length === Object.keys(object.morphTargetDictionary).length && object.name.startsWith(item.name?.split('/')[0] ?? '\u0000')) ?? source.find(item => item.name === object.name);
    const names = mesh?.extras?.targetNames ?? [];
    names.forEach((name, k) => {
      keys++;
      if (object.morphTargetDictionary[name] !== k) wrongNames++;
      const primitive = mesh.primitives.find(item => item.targets?.length);
      const read = readSparseOrDense(json, bin, primitive.targets[k].POSITION);
      const attribute = object.geometry.morphAttributes.position?.[k];
      if (!attribute) { wrongDeltas++; return; }
      for (let i = 0, seen = 0; i < read.count && seen < 3; i++) {
        if (!read.data[i * 3] && !read.data[i * 3 + 1] && !read.data[i * 3 + 2]) continue;
        seen++; compared++;
        if (Math.abs(attribute.getX(i) - read.data[i * 3]) > 1e-6 || Math.abs(attribute.getY(i) - read.data[i * 3 + 1]) > 1e-6 || Math.abs(attribute.getZ(i) - read.data[i * 3 + 2]) > 1e-6) wrongDeltas++;
      }
    });
  });
  void three;
  return [check('three-loads-morph-keys', meshes > 0 && keys > 0 && wrongNames === 0 && wrongDeltas === 0, { meshesWithKeys: meshes, keys, keyNameIndexMismatches: wrongNames, deltasCompared: compared, deltaMismatches: wrongDeltas })];
}

// ----- everything -----
export async function verifyGlb(bytes, { morphs = null, covering = null } = {}) {
  const model = parseGlb(new Uint8Array(bytes));
  // The export writes which parts hide skin in the game's data into the file (scene extras), so a file can be checked on its own.
  covering ??= model.json.scenes?.[0]?.extras?.opensix?.covering_parts ?? null;
  const rest = restPrimitives(model.json, model.bin);
  const checks = [
    await khronosValidation(bytes),
    ...geometryChecks(model),
    ...skinChecks(model),
    ...textureChecks(model),
    ...garmentBakeChecks(model),
    coincidentSurfaces(model.json, model.bin, { rest, covering: covering ? new Set(covering) : null }),
    skinSpeckCheck(model.json, model.bin, { rest }),
  ];
  checks.push(zFightPixels(model.json, model.bin, { rest, covering: covering ? new Set(covering) : null }), skinDots(model.json, model.bin, { rest, covering: covering ? new Set(covering) : null }));
  if (morphs) checks.push(...morphChecks(model, morphs), ...morphSymmetry(model), ...(await viewerLoadsMorphs(model)));
  return { pass: checks.every(c => c.pass), checks };
}
export { rayTriangle, triangleList, Grid };
