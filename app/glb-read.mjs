// Reads the parts of a binary glTF that the character tools need: accessor data, which part a mesh node belongs to, and which bones a part uses.
// Pure functions over a parsed glTF ({ json, bin }); no imports.

const COMPONENT = { 5120: [1, 'getInt8'], 5121: [1, 'getUint8'], 5122: [2, 'getInt16'], 5123: [2, 'getUint16'], 5125: [4, 'getUint32'], 5126: [4, 'getFloat32'] };
const TYPE_SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const NORMALISE = { 5121: 255, 5123: 65535, 5120: 127, 5122: 32767 };

export function readAccessor(json, bin, index) {
  const accessor = json.accessors[index], view = json.bufferViews[accessor.bufferView];
  const [size, getter] = COMPONENT[accessor.componentType], comps = TYPE_SIZE[accessor.type];
  const stride = view.byteStride ?? size * comps;
  const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const out = new Float64Array(accessor.count * comps);
  const scale = accessor.normalized ? NORMALISE[accessor.componentType] : 0;
  for (let i = 0; i < accessor.count; i++) {
    for (let k = 0; k < comps; k++) {
      const value = dv[getter](start + i * stride + k * size, true);
      out[i * comps + k] = scale ? Math.max(value / scale, -1) : value;
    }
  }
  return { data: out, comps, count: accessor.count };
}

// The part a mesh node belongs to: the nodes of a part are `<part>/model0`; the first part is the root node's own name.
export function partOf(json, parentOf, nodeIndex) {
  for (let at = nodeIndex; at !== undefined; at = parentOf.get(at)) {
    const name = json.nodes[at].name ?? '';
    const match = /^(.*)\/model\d+$/.exec(name);
    if (match) return match[1];
    if (/^model\d+$/.test(name)) { const parent = parentOf.get(at); return parent === undefined ? null : json.nodes[parent].name ?? null; }
  }
  return null;
}

// The bones each part really uses (weight above zero in any of its primitives): Map(part name -> Set(joint name)).
export function partBones(model) {
  const { json, bin } = model;
  const parentOf = new Map();
  json.nodes.forEach((node, index) => (node.children ?? []).forEach(child => parentOf.set(child, index)));
  const out = new Map();
  json.nodes.forEach((node, nodeIndex) => {
    if (node.mesh === undefined || node.skin === undefined) return;
    const part = partOf(json, parentOf, nodeIndex);
    if (!part) return;
    const names = json.skins[node.skin].joints.map(joint => json.nodes[joint].name ?? '');
    const used = out.get(part) ?? out.set(part, new Set()).get(part);
    for (const primitive of json.meshes[node.mesh].primitives) {
      const a = primitive.attributes;
      for (const [joints, weights] of [[a.JOINTS_0, a.WEIGHTS_0], [a.JOINTS_1, a.WEIGHTS_1]]) {
        if (joints === undefined || weights === undefined) continue;
        const j = readAccessor(json, bin, joints).data, w = readAccessor(json, bin, weights).data;
        for (let i = 0; i < w.length; i++) if (w[i] > 0) used.add(names[j[i]]);
      }
    }
  });
  return out;
}

// ----- 4x4 matrices, column-major as in glTF -----
export const identity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
export function multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let v = 0; for (let k = 0; k < 4; k++) v += a[k * 4 + r] * b[c * 4 + k]; out[c * 4 + r] = v; }
  return out;
}
export function localMatrix(node) {
  if (node.matrix) return node.matrix;
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1], t = node.translation ?? [0, 0, 0], s = node.scale ?? [1, 1, 1];
  const m = [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0, 2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0, 2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0, t[0], t[1], t[2], 1];
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) m[c * 4 + r] *= s[c];
  return m;
}

// The skinned primitives of the model, with the part each belongs to and its vertices at the rest pose.
export function restPrimitives(json, bin) {
  const parentOf = new Map();
  json.nodes.forEach((node, index) => (node.children ?? []).forEach(child => parentOf.set(child, index)));
  const worlds = new Array(json.nodes.length);
  const world = index => {
    if (worlds[index]) return worlds[index];
    const local = localMatrix(json.nodes[index]), parent = parentOf.get(index);
    return (worlds[index] = parent === undefined ? local : multiply(world(parent), local));
  };
  const skinMatrices = (json.skins ?? []).map(skin => {
    const ibm = skin.inverseBindMatrices === undefined ? null : readAccessor(json, bin, skin.inverseBindMatrices).data;
    return skin.joints.map((joint, i) => multiply(world(joint), ibm ? Array.from(ibm.subarray(i * 16, i * 16 + 16)) : identity()));
  });
  const out = [];
  json.nodes.forEach((node, nodeIndex) => {
    if (node.mesh === undefined) return;
    const part = partOf(json, parentOf, nodeIndex);
    json.meshes[node.mesh].primitives.forEach((primitive, primitiveIndex) => {
      const a = primitive.attributes;
      if (a.POSITION === undefined || primitive.indices === undefined || (primitive.mode ?? 4) !== 4) return;
      const position = readAccessor(json, bin, a.POSITION);
      const positions = new Float64Array(position.count * 3);
      const matrices = node.skin !== undefined && a.JOINTS_0 !== undefined ? skinMatrices[node.skin] : null;
      let maxJoint = -1;
      // the influences of every vertex as 8 (joint, weight) slots, for the tools that move weights around
      const slotJoints = matrices ? new Uint16Array(position.count * 8) : null, slotWeights = matrices ? new Float32Array(position.count * 8) : null;
      if (matrices) {
        const sets = [[a.JOINTS_0, a.WEIGHTS_0], [a.JOINTS_1, a.WEIGHTS_1]].filter(([j, w]) => j !== undefined && w !== undefined).map(([j, w]) => [readAccessor(json, bin, j).data, readAccessor(json, bin, w).data]);
        for (let v = 0; v < position.count; v++) {
          const x = position.data[v * 3], y = position.data[v * 3 + 1], z = position.data[v * 3 + 2];
          let ox = 0, oy = 0, oz = 0, total = 0;
          for (const [setIndex, [joints, weights]] of sets.entries()) for (let k = 0; k < 4; k++) {
            const w = weights[v * 4 + k];
            slotJoints[v * 8 + setIndex * 4 + k] = joints[v * 4 + k]; slotWeights[v * 8 + setIndex * 4 + k] = w;
            if (w <= 0) continue;
            const m = matrices[joints[v * 4 + k]];
            ox += w * (m[0] * x + m[4] * y + m[8] * z + m[12]); oy += w * (m[1] * x + m[5] * y + m[9] * z + m[13]); oz += w * (m[2] * x + m[6] * y + m[10] * z + m[14]);
            total += w;
            if (joints[v * 4 + k] > maxJoint) maxJoint = joints[v * 4 + k];
          }
          if (total > 0) { positions[v * 3] = ox; positions[v * 3 + 1] = oy; positions[v * 3 + 2] = oz; } else { positions[v * 3] = x; positions[v * 3 + 1] = y; positions[v * 3 + 2] = z; }
        }
      } else {
        const m = world(nodeIndex);
        for (let v = 0; v < position.count; v++) {
          const x = position.data[v * 3], y = position.data[v * 3 + 1], z = position.data[v * 3 + 2];
          positions[v * 3] = m[0] * x + m[4] * y + m[8] * z + m[12]; positions[v * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]; positions[v * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
        }
      }
      out.push({ nodeIndex, skin: node.skin, primitive, primitiveIndex, part, count: position.count, positions, maxJoint, joints: slotJoints, weights: slotWeights, indices: readAccessor(json, bin, primitive.indices).data });
    });
  });
  return out;
}

// ----- points and triangles -----
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// The point of triangle (a, b, c) nearest to p, and which part of the triangle it is on: 0 inside, 1 corner a, 2 corner b, 3 corner c,
// 4 edge ab, 5 edge bc, 6 edge ca (Ericson, Real-Time Collision Detection).
export function nearestOnTriangle(p, a, b, c) {
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return { q: a, region: 1 };
  const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return { q: b, region: 2 };
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const v = d1 / (d1 - d3); return { q: [a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2]], region: 4 }; }
  const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return { q: c, region: 3 };
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const w = d2 / (d2 - d6); return { q: [a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2]], region: 6 }; }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const w = (d4 - d3) / (d4 - d3 + (d5 - d6)); return { q: [b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2])], region: 5 }; }
  const dn = 1 / (va + vb + vc), v = vb * dn, w = vc * dn;
  return { q: [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w], region: 0 };
}
