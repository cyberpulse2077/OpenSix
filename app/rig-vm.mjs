// The game's rig programs ("RIG0" blobs in the rig dictionaries of anim.rpf): a small register machine over a float register file. A rig
// reads the local transforms of some bones (translation, rotation, scale tracks) and some named float controls, computes with vector and
// quaternion operations, and writes new local transforms for other bones. The ped skeleton's helper bones (garment, muscle, twist and
// heel bones) are moved this way at run time; clips contain no tracks for them.
//
// Rotations are quaternions (x, y, z, w); every vector and rotation is in the game's own Z-up bone frames.

const SECTION = { blocks: 0xe636c3e9, inputs: 0x2316833f, outputs: 0x7224f987, program: 0xb00f0959 };
const EPSILON = 1e-6;

export function parseRig(blob) {
  if (!blob || blob.length < 0x20 || blob[0] !== 0x52 || blob[1] !== 0x49 || blob[2] !== 0x47 || blob[3] !== 0x30) return null;
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const count = view.getUint32(0x10, true);
  const offsets = [];
  for (let i = 0; i < count; i++) offsets.push(view.getUint32(0x14 + 4 * i, true));
  const find = id => offsets.find(offset => offset + 4 <= blob.length && view.getUint32(offset, true) === id);
  const blocksAt = find(SECTION.blocks), inputsAt = find(SECTION.inputs), programAt = find(SECTION.program);
  if (blocksAt === undefined || inputsAt === undefined || programAt === undefined) return null;
  const tracks = at => {
    const out = [];
    const n = view.getUint32(at + 8, true);
    for (let i = 0; i < n; i++) {
      const p = at + 12 + 8 * i;
      out.push({ component: blob[p], kind: blob[p + 1], register: view.getUint16(p + 2, true), hash: view.getUint32(p + 4, true) });
    }
    return out;
  };
  const outputsAt = find(SECTION.outputs);
  const entries = [];
  const blockCount = view.getUint32(blocksAt + 8, true);
  const registers = view.getUint32(blocksAt + 12, true);
  const bodyStart = programAt + 8, bodyEnd = Math.min(blob.length, programAt + view.getUint32(programAt + 4, true));
  for (let i = 0; i < blockCount; i++) {
    const value = view.getUint32(blocksAt + 16 + 4 * i, true);
    if (value >>> 24 === 0xff) break;
    entries.push({ op: value >>> 24, at: bodyStart + (value & 0xffffff) });
  }
  const blocks = entries.map((entry, k) => ({ op: entry.op, at: entry.at, end: k + 1 < entries.length ? entries[k + 1].at : bodyEnd }));
  return { blob, view, registers, inputs: tracks(inputsAt), outputs: outputsAt === undefined ? [] : tracks(outputsAt), blocks, bodyStart, bodyEnd };
}

// Component of a bone track: 0 translation (3 registers), 1 rotation (4), 2 scale (3).
export const COMPONENT_SIZE = [3, 4, 3];

const OP_NAMES = {
  0x20: 'const', 0x21: 'const3', 0x22: 'const4', 0x23: 'copy', 0x24: 'copy3', 0x25: 'copy4',
  0x40: 'add', 0x41: 'add3', 0x42: 'madd', 0x43: 'madd3', 0x44: 'sub', 0x45: 'sub3', 0x46: 'mul', 0x47: 'mul3s', 0x48: 'mul3', 0x49: 'mulOnePlus',
  0x4a: 'addScaledProduct3', 0x4b: 'div3', 0x4c: 'normalize4',
  0x50: 'rotate', 0x51: 'qmul', 0x52: 'qmulPow', 0x53: 'unrotate', 0x54: 'qconjMul', 0x55: 'lerp3', 0x56: 'nlerp', 0x57: 'distance',
  0x60: 'direction', 0x61: 'fromTo', 0x62: 'frame', 0x63: 'axisAngle', 0x68: 'unsupported68',
  0x70: 'weightsDot', 0x71: 'weightsAngle', 0x80: 'unsupported80',
  0x81: 'curve', 0x82: 'curve3', 0x83: 'curve4', 0x84: 'surfaceFrames', 0x85: 'constants', 0x86: 'pass',
};
// The opcodes this VM implements. A rig that uses another one is skipped by the callers (see canRun).
export const IMPLEMENTED = new Set([0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x40, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x4b, 0x4c,
  0x50, 0x51, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x60, 0x61, 0x62, 0x70, 0x71, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86]);
export const canRun = rig => rig.blocks.every(block => IMPLEMENTED.has(block.op));
export const opName = op => OP_NAMES[op] ?? ('0x' + op.toString(16));

function normalize3(x, y, z) {
  const length = Math.hypot(x, y, z);
  return length > 0 ? [x / length, y / length, z / length] : [0, 0, 0];
}

// q · p (Hamilton product), arrays [x, y, z, w].
function qmul(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}
function qnorm(q) {
  const length = Math.hypot(q[0], q[1], q[2], q[3]);
  return length > 0 ? [q[0] / length, q[1] / length, q[2] / length, q[3] / length] : [0, 0, 0, 1];
}
// v rotated by q: v + w·t + q.xyz × t with t = 2 (q.xyz × v).
function rotate(q, v) {
  const [qx, qy, qz, qw] = q;
  const tx = 2 * (qy * v[2] - qz * v[1]), ty = 2 * (qz * v[0] - qx * v[2]), tz = 2 * (qx * v[1] - qy * v[0]);
  return [v[0] + qw * tx + (qy * tz - qz * ty), v[1] + qw * ty + (qz * tx - qx * tz), v[2] + qw * tz + (qx * ty - qy * tx)];
}
// The rotation q scaled by w toward the identity: the normalised blend of the identity and q (taken the short way round).
function qscale(q, w) {
  const flip = q[3] < 0 ? -1 : 1;
  return qnorm([flip * q[0] * w, flip * q[1] * w, flip * q[2] * w, 1 + w * (flip * q[3] - 1)]);
}

export function createRegisters(rig) { return new Float32Array(Math.max(rig.registers, 1) + 8); }

// Runs the program once over the register file `R` (a Float32Array of rig.registers floats, already holding the inputs).
export function runRig(rig, R, trace = null) {
  const view = rig.view;
  const v3 = i => [R[i], R[i + 1], R[i + 2]];
  const v4 = i => [R[i], R[i + 1], R[i + 2], R[i + 3]];
  const set3 = (i, v) => { R[i] = v[0]; R[i + 1] = v[1]; R[i + 2] = v[2]; };
  const set4 = (i, v) => { R[i] = v[0]; R[i + 1] = v[1]; R[i + 2] = v[2]; R[i + 3] = v[3]; };
  for (let blockIndex = 0; blockIndex < rig.blocks.length; blockIndex++) {
    const block = rig.blocks[blockIndex];
    const at = block.at;
    const u16 = offset => view.getUint16(at + offset, true);
    const f32 = offset => view.getFloat32(at + offset, true);
    switch (block.op) {
      case 0x20: R[u16(0)] = f32(2); break;
      case 0x21: { const d = u16(0); R[d] = f32(2); R[d + 1] = f32(6); R[d + 2] = f32(10); break; }
      case 0x22: { const d = u16(0); for (let k = 0; k < 4; k++) R[d + k] = f32(2 + 4 * k); break; }
      case 0x23: R[u16(2)] = R[u16(0)]; break;
      case 0x24: set3(u16(2), v3(u16(0))); break;
      case 0x25: set4(u16(2), v4(u16(0))); break;
      case 0x40: R[u16(4)] = R[u16(0)] + R[u16(2)]; break;
      case 0x41: { const a = v3(u16(0)), b = v3(u16(2)); set3(u16(4), [a[0] + b[0], a[1] + b[1], a[2] + b[2]]); break; }
      case 0x42: R[u16(6)] = R[u16(0)] + R[u16(2)] * R[u16(4)]; break;
      case 0x43: { const a = v3(u16(0)), b = v3(u16(2)), s = R[u16(4)]; set3(u16(6), [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s]); break; }
      case 0x44: R[u16(4)] = R[u16(0)] - R[u16(2)]; break;
      case 0x45: { const a = v3(u16(0)), b = v3(u16(2)); set3(u16(4), [a[0] - b[0], a[1] - b[1], a[2] - b[2]]); break; }
      case 0x46: R[u16(4)] = R[u16(0)] * R[u16(2)]; break;
      case 0x47: { const s = R[u16(0)], b = v3(u16(2)); set3(u16(4), [b[0] * s, b[1] * s, b[2] * s]); break; }
      case 0x48: { const a = v3(u16(0)), b = v3(u16(2)); set3(u16(4), [a[0] * b[0], a[1] * b[1], a[2] * b[2]]); break; }
      case 0x49: R[u16(6)] = R[u16(0)] * (1 + R[u16(2)] * R[u16(4)]); break;
      case 0x4a: { const a = v3(u16(0)), b = v3(u16(2)), s = R[u16(4)]; set3(u16(6), [a[0] + s * a[0] * b[0], a[1] + s * a[1] * b[1], a[2] + s * a[2] * b[2]]); break; }
      case 0x4b: {
        const a = v3(u16(0)), b = v3(u16(2));
        set3(u16(4), b[0] === 0 && b[1] === 0 && b[2] === 0 ? [0, 0, 0] : [a[0] / b[0], a[1] / b[1], a[2] / b[2]]);
        break;
      }
      case 0x4c: set4(u16(2), qnorm(v4(u16(0)))); break;
      case 0x50: set3(u16(4), rotate(v4(u16(0)), v3(u16(2)))); break;
      case 0x51: set4(u16(4), qmul(v4(u16(0)), v4(u16(2)))); break;
      case 0x52: set4(u16(6), qmul(v4(u16(0)), qscale(v4(u16(2)), R[u16(4)]))); break;
      case 0x53: { const q = v4(u16(0)); set3(u16(4), rotate([-q[0], -q[1], -q[2], q[3]], v3(u16(2)))); break; }
      case 0x54: { const a = v4(u16(0)); set4(u16(4), qmul([-a[0], -a[1], -a[2], a[3]], v4(u16(2)))); break; }
      case 0x55: { const a = v3(u16(0)), b = v3(u16(2)), t = R[u16(4)]; set3(u16(6), [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])]); break; }
      case 0x56: {
        const a = v4(u16(0));
        let b = v4(u16(2));
        const t = R[u16(4)];
        if (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0) b = b.map(x => -x);
        set4(u16(6), qnorm([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2]), a[3] + t * (b[3] - a[3])]));
        break;
      }
      case 0x57: { const a = v3(u16(0)), b = v3(u16(2)); const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); R[u16(4)] = d * d >= 1e-12 ? d : 0; break; }
      case 0x60: {
        const a = v3(u16(0)), b = v3(u16(2));
        const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
        const squared = dx * dx + dy * dy + dz * dz;
        set3(u16(4), 1e-5 < squared ? normalize3(dx, dy, dz) : [1, 0, 0]);
        break;
      }
      case 0x61: {
        const a = normalize3(...v3(u16(0))), b = normalize3(...v3(u16(2)));
        const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        let q;
        if (Math.abs(dot - 1) < EPSILON) q = [0, 0, 0, 1];
        else {
          let pick = b;
          if (Math.abs(dot + 1) < EPSILON) {
            const x = Math.abs(a[0]), y = Math.abs(a[1]), z = Math.abs(a[2]);
            pick = x < y ? (x < z ? [1, 0, 0] : [0, 0, 1]) : (y < z ? [0, 1, 0] : [0, 0, 1]);
          }
          q = qnorm([a[1] * pick[2] - a[2] * pick[1], a[2] * pick[0] - a[0] * pick[2], a[0] * pick[1] - a[1] * pick[0], 1 + dot]);
        }
        set4(u16(4), q);
        break;
      }
      case 0x62: {
        // The rotation of the frame whose X axis points from the first point to the second and whose XY plane contains the third.
        const p0 = v3(u16(0)), p1 = v3(u16(2)), p2 = v3(u16(4));
        const u = normalize3(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
        const d = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
        const dotUD = u[0] * d[0] + u[1] * d[1] + u[2] * d[2];
        const v = normalize3(d[0] - dotUD * u[0], d[1] - dotUD * u[1], d[2] - dotUD * u[2]);
        const w = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        // columns u, v, w -> quaternion
        const m00 = u[0], m10 = u[1], m20 = u[2], m01 = v[0], m11 = v[1], m21 = v[2], m02 = w[0], m12 = w[1], m22 = w[2];
        const trace = m00 + m11 + m22;
        let q;
        if (trace > 0) { const s = 0.5 / Math.sqrt(trace + 1); q = [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s]; }
        else if (m00 >= m11 && m00 >= m22) { const s = 2 * Math.sqrt(1 + m00 - m11 - m22); q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]; }
        else if (m11 >= m22) { const s = 2 * Math.sqrt(1 + m11 - m00 - m22); q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]; }
        else { const s = 2 * Math.sqrt(1 + m22 - m00 - m11); q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]; }
        set4(u16(6), q.every(Number.isFinite) && Math.hypot(...q) > 1e-6 ? qnorm(q) : [0, 0, 0, 1]);
        break;
      }
      case 0x70:
      case 0x71: {
        const flags = view.getUint32(at + 0xe, true), count = view.getUint32(at + 0x12, true);
        let a = v3(u16(0));
        const unit = v => normalize3(...v);
        const project = (u) => { const d = a[0] * u[0] + a[1] * u[1] + a[2] * u[2]; return [a[0] - d * u[0], a[1] - d * u[1], a[2] - d * u[2]]; };
        const first = [view.getFloat32(at + 2, true), view.getFloat32(at + 6, true), view.getFloat32(at + 10, true)];
        const hasSecond = (flags | 0) < 0;
        const second = hasSecond ? [view.getFloat32(at + 0x16, true), view.getFloat32(at + 0x1a, true), view.getFloat32(at + 0x1e, true)] : null;
        if (flags & 1) {
          const d = a[0] * first[0] + a[1] * first[1] + a[2] * first[2];
          if (d < 0) {
            const projected = project(first);
            a = projected[0] === 0 && projected[1] === 0 && projected[2] === 0 ? first : unit(projected);
          }
        }
        if ((flags & 2) && second) {
          const projected = project(second);
          const squared = projected[0] ** 2 + projected[1] ** 2 + projected[2] ** 2;
          a = squared > 1e-5 ? unit(projected) : projected;
        }
        let entry = at + (hasSecond ? 0x22 : 0x16);
        for (let j = 0; j < count; j++, entry += 18) {
          const out = view.getUint16(entry, true);
          const n = [view.getFloat32(entry + 2, true), view.getFloat32(entry + 6, true), view.getFloat32(entry + 10, true)];
          const k = view.getFloat32(entry + 14, true);
          const dot = a[0] * n[0] + a[1] * n[1] + a[2] * n[2];
          if (block.op === 0x70) R[out] = Math.max(0, (1 - dot) * k + 1);
          else {
            const x = Math.abs(2 * dot + 2);
            const y = x >= 1.17549435e-38 ? Math.abs(2 - Math.sqrt(x)) : 2;
            const z = y >= 1.17549435e-38 ? Math.sqrt(y) : 0;
            R[out] = Math.max(0, 1 - k * z);
          }
        }
        break;
      }
      case 0x81:
      case 0x82:
      case 0x83: {
        const dst = u16(0);
        let x = R[u16(2)];
        if (view.getUint8(at + 4) & 1) x -= Math.floor(x);
        const n = view.getUint32(at + 8, true);
        const knot = i => view.getFloat32(at + 0xc + 4 * i, true);
        const index = i => view.getUint16(at + 0xc + 4 * n + 2 * i, true);
        let s = n - 2;
        for (let i = 1; i <= n - 2; i++) if (knot(i) >= x) { s = i - 1; break; }
        let t = (x - knot(s)) / (block.op === 0x81 ? knot(s + 1) - knot(s) : Math.max(knot(s + 1) - knot(s), 1e-10));
        t = Math.min(Math.max(t, 0), 1);
        const i0 = index(s), i1 = index(s + 1);
        if (block.op === 0x81) R[dst] = R[i0] + t * (R[i1] - R[i0]);
        else if (block.op === 0x82) { const a = v3(i0), b = v3(i1); set3(dst, [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), a[2] + t * (b[2] - a[2])]); }
        else {
          const a = v4(i0);
          let b = v4(i1);
          if (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0) b = b.map(c => -c);
          set4(dst, qnorm(a.map((c, k) => c + t * (b[k] - c))));
        }
        break;
      }
      case 0x84: {
        // Surface frames: groups of 8 sources blended into one frame each. Per source i: a position a, a rotation q and a scale b (registers),
        // a constant offset k, a constant rotation c and a weight w. The group's position is Σ w·(a + q·(k∘b)) and its rotation is the
        // normalised Σ w·(q·c), the terms turned onto the running sum's side of the 4-sphere first; a sum that is nearly zero gives the identity.
        const groups = view.getUint32(at, true);
        const indexAt = at + 4, weightAt = indexAt + 48 * groups, offsetAt = weightAt + 32 * groups, rotationAt = offsetAt + 96 * groups, outputAt = rotationAt + 128 * groups;
        for (let g = 0; g < groups; g++) {
          let px = 0, py = 0, pz = 0, sum = null;
          for (let e = 0; e < 8; e++) {
            const ia = view.getUint16(indexAt + 48 * g + 6 * e, true), iq = view.getUint16(indexAt + 48 * g + 6 * e + 2, true), ib = view.getUint16(indexAt + 48 * g + 6 * e + 4, true);
            const w = view.getFloat32(weightAt + 32 * g + 4 * e, true);
            const o = offsetAt + 96 * g + 4 * e, c = rotationAt + 128 * g + 4 * e;
            const q = v4(iq), b = v3(ib);
            const moved = rotate(q, [view.getFloat32(o, true) * b[0], view.getFloat32(o + 32, true) * b[1], view.getFloat32(o + 64, true) * b[2]]);
            px += w * (R[ia] + moved[0]); py += w * (R[ia + 1] + moved[1]); pz += w * (R[ia + 2] + moved[2]);
            const r = qmul(q, [view.getFloat32(c, true), view.getFloat32(c + 32, true), view.getFloat32(c + 64, true), view.getFloat32(c + 96, true)]).map(x => x * w);
            if (!sum) sum = r;
            else {
              const flip = sum[0] * r[0] + sum[1] * r[1] + sum[2] * r[2] + sum[3] * r[3] < 0 ? -1 : 1;
              for (let k = 0; k < 4; k++) sum[k] += flip * r[k];
            }
          }
          const out = view.getUint16(outputAt + 4 * g, true), outRotation = view.getUint16(outputAt + 4 * g + 2, true);
          set3(out, [px, py, pz]);
          const length2 = sum[0] * sum[0] + sum[1] * sum[1] + sum[2] * sum[2] + sum[3] * sum[3];
          set4(outRotation, length2 > 1e-5 ? sum.map(x => x / Math.sqrt(length2)) : [0, 0, 0, 1]);
        }
        break;
      }
      case 0x85: { const first = u16(0), n = u16(2); for (let k = 0; k < n; k++) R[first + k] = f32(4 + 4 * k); break; }
      case 0x86: {
        const nTranslation = u16(0), nScale = u16(2), nRotation = u16(4), nScalar = u16(6);
        const total = nTranslation + nScale + nRotation + nScalar;
        let entry = 8;
        let data = 8 + 6 * total;
        for (let k = 0; k < nTranslation; k++, entry += 6, data += 12) {
          const a = u16(entry), w = R[u16(entry + 2)], c = u16(entry + 4);
          R[c] = R[a] + w * f32(data); R[c + 1] = R[a + 1] + w * f32(data + 4); R[c + 2] = R[a + 2] + w * f32(data + 8);
        }
        for (let k = 0; k < nScale; k++, entry += 6, data += 12) {
          const a = u16(entry), w = R[u16(entry + 2)], c = u16(entry + 4);
          const sx = R[a], sy = R[a + 1], sz = R[a + 2];
          R[c] = sx + w * f32(data) * sx; R[c + 1] = sy + w * f32(data + 4) * sy; R[c + 2] = sz + w * f32(data + 8) * sz;
        }
        for (let k = 0; k < nRotation; k++, entry += 6, data += 16) {
          const a = u16(entry), w = R[u16(entry + 2)], c = u16(entry + 4);
          set4(c, qmul(v4(a), qscale([f32(data), f32(data + 4), f32(data + 8), f32(data + 12)], w)));
        }
        for (let k = 0; k < nScalar; k++, entry += 6, data += 4) {
          const a = u16(entry), w = R[u16(entry + 2)], c = u16(entry + 4);
          R[c] = R[a] + w * f32(data);
        }
        break;
      }
      default:
        throw new Error('rig opcode 0x' + block.op.toString(16) + ' (' + opName(block.op) + ') is not implemented');
    }
    if (trace) trace(blockIndex, block, R);
  }
}

// One readable line per block, for checking a rig by eye.
export function describeBlock(rig, block) {
  const view = rig.view, at = block.at;
  const u16 = offset => view.getUint16(at + offset, true);
  const name = opName(block.op);
  switch (block.op) {
    case 0x20: return `${name} r${u16(0)} = ${view.getFloat32(at + 2, true)}`;
    case 0x85: return `${name} r${u16(0)}..r${u16(0) + u16(2) - 1} (${u16(2)} floats)`;
    case 0x86: return `${name} translation ${u16(0)} scale ${u16(2)} rotation ${u16(4)} scalar ${u16(6)}`;
    default: { const regs = []; for (let o = 0; o + 2 <= Math.min(block.end - at, 8); o += 2) regs.push('r' + u16(o)); return `${name} ${regs.join(' ')}`; }
  }
}
