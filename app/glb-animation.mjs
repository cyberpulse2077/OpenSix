// Reads and rewrites binary glTF files for the animation player and its exports: find the skeleton, put a baked animation into a model,
// or cut a model down to its skeleton. No imports (works on Uint8Array), so it runs in the main process and in the renderer.
import { compose, decompose, multiply } from './anim-bake.mjs';

const GLB_MAGIC = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
const FLOAT = 5126;

const align4 = n => Math.ceil(n / 4) * 4;

export function parseGlb(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 20 || view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) throw new Error('Not a binary glTF file');
  let at = 12, json = null, bin = new Uint8Array(0);
  while (at + 8 <= bytes.length) {
    const length = view.getUint32(at, true), type = view.getUint32(at + 4, true);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === JSON_CHUNK) json = JSON.parse(new TextDecoder().decode(body));
    else if (type === BIN_CHUNK && !bin.length) bin = body;
    at += 8 + align4(length);
  }
  if (!json) throw new Error('The glTF file has no JSON chunk');
  return { json, bin };
}

export function packGlb({ json, bin }) {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = align4(text.length), binLength = align4(bin.length);
  const total = 12 + 8 + jsonLength + (bin.length ? 8 + binLength : 0);
  const out = new Uint8Array(total), view = new DataView(out.buffer);
  view.setUint32(0, GLB_MAGIC, true); view.setUint32(4, 2, true); view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true); view.setUint32(16, JSON_CHUNK, true);
  out.set(text, 20); out.fill(0x20, 20 + text.length, 20 + jsonLength);
  if (bin.length) {
    const at = 20 + jsonLength;
    view.setUint32(at, binLength, true); view.setUint32(at + 4, BIN_CHUNK, true);
    out.set(bin, at + 8);
  }
  return out;
}

// The skeleton of the first skin, parents first. `nodes[j]` is the glTF node of joint j.
export function skeletonOf(json) {
  const skin = json.skins?.[0];
  if (!skin?.joints?.length) throw new Error('The model has no skeleton');
  const parentNode = new Map();
  json.nodes.forEach((node, index) => (node.children ?? []).forEach(child => parentNode.set(child, index)));
  const inSkin = new Set(skin.joints);
  const rest = node => {
    if (node.matrix) { const parts = decompose(node.matrix); return { t: parts.t, q: parts.q }; }
    return { t: node.translation ?? [0, 0, 0], q: node.rotation ?? [0, 0, 0, 1] };
  };
  // Parents before children, keeping the skin's order otherwise.
  const order = [], placed = new Set();
  const place = node => {
    if (placed.has(node)) return;
    const parent = parentNode.get(node);
    if (parent !== undefined && inSkin.has(parent)) place(parent);
    placed.add(node); order.push(node);
  };
  skin.joints.forEach(place);
  const slot = new Map(order.map((node, j) => [node, j]));
  return {
    names: order.map(node => json.nodes[node].name ?? 'node' + node),
    parents: order.map(node => { const p = parentNode.get(node); return p !== undefined && slot.has(p) ? slot.get(p) : -1; }),
    restT: order.map(node => rest(json.nodes[node]).t),
    restR: order.map(node => rest(json.nodes[node]).q),
    nodes: order,
  };
}

// Joint nodes that are written as a matrix cannot be animated: give them translation, rotation and scale.
function toTrs(json, nodes) {
  for (const index of nodes) {
    const node = json.nodes[index];
    if (!node.matrix) continue;
    const parts = decompose(node.matrix);
    node.translation = parts.t; node.rotation = parts.q;
    if (parts.s.some(s => Math.abs(s - 1) > 1e-6)) node.scale = parts.s; else delete node.scale;
    delete node.matrix;
  }
}

// Adds one animation to the model (replacing any it has). `baked` is the result of `bake()`; `skeleton` is `skeletonOf(json)`.
export function withAnimation({ json, bin }, skeleton, baked, name) {
  const next = structuredClone(json);
  toTrs(next, skeleton.nodes);
  const chunks = [bin];
  let length = align4(bin.length);
  const pad = new Uint8Array(length - bin.length);
  if (pad.length) chunks.push(pad);
  next.buffers = [{ byteLength: 0 }];
  next.bufferViews ??= []; next.accessors ??= [];
  const add = (floats, type, count, min, max) => {
    const view = next.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: floats.byteLength }) - 1;
    const accessor = { bufferView: view, componentType: FLOAT, count, type };
    if (min) { accessor.min = min; accessor.max = max; }
    chunks.push(new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength));
    length += floats.byteLength; // float arrays are multiples of 4 bytes
    return next.accessors.push(accessor) - 1;
  };
  const times = Float32Array.from(baked.times);
  const input = add(times, 'SCALAR', times.length, [times[0]], [times[times.length - 1]]);
  const samplers = [], channels = [];
  for (const channel of baked.channels) {
    const components = channel.path === 'rotation' ? 4 : 3;
    const output = add(channel.values, components === 4 ? 'VEC4' : 'VEC3', channel.values.length / components);
    channels.push({ sampler: samplers.push({ input, output, interpolation: 'LINEAR' }) - 1, target: { node: skeleton.nodes[channel.joint], path: channel.path } });
  }
  next.animations = [{ name, channels, samplers }];
  const merged = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { merged.set(chunk, at); at += chunk.length; }
  next.buffers[0].byteLength = length;
  return { json: next, bin: merged };
}

// The model without its meshes, materials and textures: the skeleton nodes and their inverse bind matrices only. With `proxy`, one
// tiny triangle per joint, weighted to that joint alone, is kept: converters that build a skeleton only from the bones a mesh uses
// (Assimp's FBX writer) then still write the whole skeleton.
export function skeletonOnly({ json, bin }, { proxy = false } = {}) {
  const skin = json.skins?.[0];
  if (!skin) throw new Error('The model has no skeleton');
  const next = { asset: json.asset ?? { version: '2.0' }, scene: 0, scenes: [], nodes: [], skins: [] };
  // Keep the joints and the nodes above them; drop everything that only carries a mesh.
  const parent = new Map();
  json.nodes.forEach((node, index) => (node.children ?? []).forEach(child => parent.set(child, index)));
  const keep = new Set();
  for (const joint of skin.joints) for (let n = joint; n !== undefined; n = parent.get(n)) keep.add(n);
  const slot = new Map();
  [...keep].sort((a, b) => a - b).forEach(index => { slot.set(index, slot.size); });
  for (const [index] of [...slot].sort((a, b) => a[1] - b[1])) {
    const { mesh, skin: _skin, camera, ...node } = json.nodes[index];
    if (node.children) node.children = node.children.filter(child => slot.has(child)).map(child => slot.get(child));
    if (node.children?.length === 0) delete node.children;
    next.nodes.push(node);
  }
  const roots = [...slot.keys()].filter(index => !parent.has(index)).map(index => slot.get(index));
  next.scenes = [{ nodes: roots }];
  next.skins = [{ joints: skin.joints.map(joint => slot.get(joint)), ...(skin.skeleton !== undefined && slot.has(skin.skeleton) ? { skeleton: slot.get(skin.skeleton) } : {}) }];
  next.accessors = []; next.bufferViews = []; next.buffers = [{ byteLength: 0 }];
  let out = new Uint8Array(0);
  if (skin.inverseBindMatrices !== undefined) {
    const accessor = json.accessors[skin.inverseBindMatrices], view = json.bufferViews[accessor.bufferView];
    const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0), size = accessor.count * 64;
    out = bin.slice(start, start + size);
    next.bufferViews.push({ buffer: 0, byteOffset: 0, byteLength: size });
    next.accessors.push({ bufferView: 0, componentType: FLOAT, count: accessor.count, type: 'MAT4' });
    next.skins[0].inverseBindMatrices = 0;
  }
  if (proxy) out = addProxyMesh(next, out);
  next.buffers[0].byteLength = out.length;
  return { json: next, bin: out };
}

const ELEMENT_ARRAY_BUFFER = 34963, ARRAY_BUFFER = 34962, UNSIGNED_SHORT = 5123;
const PROXY_SIZE = 1e-4;

// One 0.1 mm triangle at every joint's rest position, skinned to that joint with full weight.
function addProxyMesh(json, bin) {
  const skeleton = skeletonOf(json);
  const count = skeleton.names.length;
  if (count > 65535 / 3) throw new Error('The skeleton has too many joints for a proxy mesh');
  const world = new Array(count);
  for (let j = 0; j < count; j++) {
    const local = compose(skeleton.restT[j], skeleton.restR[j]);
    world[j] = skeleton.parents[j] < 0 ? local : multiply(world[skeleton.parents[j]], local);
  }
  const positions = new Float32Array(count * 9), joints = new Uint16Array(count * 12), weights = new Float32Array(count * 12), indices = new Uint16Array(count * 3);
  const skinJoint = new Map(json.skins[0].joints.map((node, slot) => [node, slot]));
  for (let j = 0; j < count; j++) {
    const [x, y, z] = [world[j][12], world[j][13], world[j][14]];
    positions.set([x, y, z, x + PROXY_SIZE, y, z, x, y + PROXY_SIZE, z], j * 9);
    for (let v = 0; v < 3; v++) { joints[(j * 3 + v) * 4] = skinJoint.get(skeleton.nodes[j]); weights[(j * 3 + v) * 4] = 1; indices[j * 3 + v] = j * 3 + v; }
  }
  const pieces = [[positions, 'VEC3', count * 3, ARRAY_BUFFER, FLOAT], [joints, 'VEC4', count * 3, ARRAY_BUFFER, UNSIGNED_SHORT],
    [weights, 'VEC4', count * 3, ARRAY_BUFFER, FLOAT], [indices, 'SCALAR', count * 3, ELEMENT_ARRAY_BUFFER, UNSIGNED_SHORT]];
  const chunks = [bin];
  let length = align4(bin.length);
  if (length > bin.length) chunks.push(new Uint8Array(length - bin.length));
  const accessorOf = [];
  for (const [data, type, n, target, componentType] of pieces) {
    const view = json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: data.byteLength, target }) - 1;
    const accessor = { bufferView: view, componentType, count: n, type };
    if (data === positions) { accessor.min = [Math.min(...positions.filter((_, i) => i % 3 === 0)), Math.min(...positions.filter((_, i) => i % 3 === 1)), Math.min(...positions.filter((_, i) => i % 3 === 2))]; accessor.max = [Math.max(...positions.filter((_, i) => i % 3 === 0)), Math.max(...positions.filter((_, i) => i % 3 === 1)), Math.max(...positions.filter((_, i) => i % 3 === 2))]; }
    accessorOf.push(json.accessors.push(accessor) - 1);
    chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    const padded = align4(data.byteLength);
    if (padded > data.byteLength) chunks.push(new Uint8Array(padded - data.byteLength));
    length += padded;
  }
  json.meshes = [{ name: 'OpenSix_skeleton_proxy', primitives: [{ attributes: { POSITION: accessorOf[0], JOINTS_0: accessorOf[1], WEIGHTS_0: accessorOf[2] }, indices: accessorOf[3] }] }];
  json.nodes.push({ name: 'OpenSix_skeleton_proxy', mesh: 0, skin: 0 });
  json.scenes[0].nodes.push(json.nodes.length - 1);
  const merged = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { merged.set(chunk, at); at += chunk.length; }
  return merged;
}
