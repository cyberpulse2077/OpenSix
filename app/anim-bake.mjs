// Bakes the raw tracks of a clip (native/preview/src/animation.rs) onto a skeleton: keys on a 30 fps grid, an optional left/right
// mirror and optional root motion, and the game's rig programs for the helper bones. The player and the exporter run this same code, so a preview is what gets exported.
//
// Spaces: everything here is glTF's Y-up space, which is what the worker writes tracks in and what the skeleton's node transforms
// are in. Matrices are column-major arrays of 16 numbers. Quaternions are [x, y, z, w].

import { applyRigs } from './rig-stack.mjs';

export const FPS = 30;
const GRID_TOLERANCE = 1e-4;

// Track kinds (joaat of the name). The mover kinds are the translation and rotation that every ped clip carries on bone id 0; their
// names are not known, so they were found from the data (all 419 clips surveyed have both).
export const KIND = Object.freeze({
  ROTATION: 0x98e1750c, TRANSLATION: 0xf791a95f, SCALE: 0x7aaa9f60, MOVER_TRANSLATION: 0x7e58c0a0, MOVER_ROTATION: 0x103ca38a,
});

// Jenkins one-at-a-time hash of the lower-case text: how clips name their bones.
export function joaat(text) {
  let hash = 0;
  for (const character of text.toLowerCase()) {
    hash = (hash + character.charCodeAt(0)) >>> 0;
    hash = (hash + (hash << 10)) >>> 0;
    hash = (hash ^ (hash >>> 6)) >>> 0;
  }
  hash = (hash + (hash << 3)) >>> 0;
  hash = (hash ^ (hash >>> 11)) >>> 0;
  return (hash + (hash << 15)) >>> 0;
}

// ----- the tracks file -----
export function parseTracks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 16 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== 'OSCT' || view.getUint32(4, true) !== 1) throw new Error('Not a clip tracks file');
  const duration = view.getFloat32(8, true), count = view.getUint32(12, true);
  let at = 16;
  const items = [];
  for (let i = 0; i < count; i++) {
    if (at + 20 > bytes.length) throw new Error('The clip tracks file is cut short');
    const bone = view.getUint32(at, true), kind = view.getUint32(at + 4, true), value = bytes[at + 8], binding = bytes[at + 9];
    const hz = view.getFloat32(at + 12, true), keys = view.getUint32(at + 16, true);
    at += 20;
    const comps = value === 0 ? 4 : 3;
    if (at + 4 * keys * (1 + comps) > bytes.length) throw new Error('The clip tracks file is cut short');
    const times = new Float64Array(keys), values = new Float64Array(keys * comps);
    for (let k = 0; k < keys; k++) times[k] = view.getFloat32(at + 4 * k, true);
    at += 4 * keys;
    for (let k = 0; k < keys * comps; k++) values[k] = view.getFloat32(at + 4 * k, true);
    at += 4 * keys * comps;
    items.push({ bone, kind, value, binding, hz, times, values, comps });
  }
  return { duration, items };
}

// ----- quaternions and matrices -----
const qdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];

export function slerp(a, b, t) {
  let dot = qdot(a, b);
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  if (dot < 0) { dot = -dot; bx = -bx; by = -by; bz = -bz; bw = -bw; }
  let s0, s1;
  if (dot > 0.9995) { s0 = 1 - t; s1 = t; } else {
    const angle = Math.acos(Math.min(1, dot)), sine = Math.sin(angle);
    s0 = Math.sin((1 - t) * angle) / sine; s1 = Math.sin(t * angle) / sine;
  }
  const out = [s0 * a[0] + s1 * bx, s0 * a[1] + s1 * by, s0 * a[2] + s1 * bz, s0 * a[3] + s1 * bw];
  const length = Math.hypot(...out) || 1;
  return out.map(x => x / length);
}

export function compose(t, q, s = [1, 1, 1]) {
  const [x, y, z, w] = q;
  const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z;
  return [
    (1 - 2 * (yy + zz)) * s[0], 2 * (xy + wz) * s[0], 2 * (xz - wy) * s[0], 0,
    2 * (xy - wz) * s[1], (1 - 2 * (xx + zz)) * s[1], 2 * (yz + wx) * s[1], 0,
    2 * (xz + wy) * s[2], 2 * (yz - wx) * s[2], (1 - 2 * (xx + yy)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

export function multiply(a, b) {
  const out = new Array(16);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      out[column * 4 + row] = a[row] * b[column * 4] + a[4 + row] * b[column * 4 + 1] + a[8 + row] * b[column * 4 + 2] + a[12 + row] * b[column * 4 + 3];
    }
  }
  return out;
}

// The inverse of an affine matrix (rotation, scale and translation; the bottom row is 0 0 0 1).
export function invert(m) {
  const a = m[0], b = m[1], c = m[2], d = m[4], e = m[5], f = m[6], g = m[8], h = m[9], i = m[10];
  const det = a * (e * i - f * h) - d * (b * i - c * h) + g * (b * f - c * e);
  const k = 1 / det;
  const r = [
    (e * i - f * h) * k, (c * h - b * i) * k, (b * f - c * e) * k, 0,
    (f * g - d * i) * k, (a * i - c * g) * k, (c * d - a * f) * k, 0,
    (d * h - e * g) * k, (b * g - a * h) * k, (a * e - b * d) * k, 0,
    0, 0, 0, 1,
  ];
  r[12] = -(r[0] * m[12] + r[4] * m[13] + r[8] * m[14]);
  r[13] = -(r[1] * m[12] + r[5] * m[13] + r[9] * m[14]);
  r[14] = -(r[2] * m[12] + r[6] * m[13] + r[10] * m[14]);
  return r;
}

export function decompose(m) {
  const sx = Math.hypot(m[0], m[1], m[2]), sy = Math.hypot(m[4], m[5], m[6]), sz = Math.hypot(m[8], m[9], m[10]);
  const r = [m[0] / sx, m[1] / sx, m[2] / sx, m[4] / sy, m[5] / sy, m[6] / sy, m[8] / sz, m[9] / sz, m[10] / sz];
  const trace = r[0] + r[4] + r[8];
  let q;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    q = [(r[5] - r[7]) * s, (r[6] - r[2]) * s, (r[1] - r[3]) * s, 0.25 / s];
  } else if (r[0] > r[4] && r[0] > r[8]) {
    const s = 2 * Math.sqrt(1 + r[0] - r[4] - r[8]);
    q = [0.25 * s, (r[3] + r[1]) / s, (r[6] + r[2]) / s, (r[5] - r[7]) / s];
  } else if (r[4] > r[8]) {
    const s = 2 * Math.sqrt(1 + r[4] - r[0] - r[8]);
    q = [(r[3] + r[1]) / s, 0.25 * s, (r[7] + r[5]) / s, (r[6] - r[2]) / s];
  } else {
    const s = 2 * Math.sqrt(1 + r[8] - r[0] - r[4]);
    q = [(r[6] + r[2]) / s, (r[7] + r[5]) / s, 0.25 * s, (r[1] - r[3]) / s];
  }
  const length = Math.hypot(...q) || 1;
  return { t: [m[12], m[13], m[14]], q: q.map(x => x / length), s: [sx, sy, sz] };
}

// The reflection across the plane x = 0, which is the ped's left/right plane.
const MIRROR = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// ----- picking and sampling tracks -----
// For each (bone, kind) the candidates come from the clip's bindings, which are sampled at 30, 15 or 10 Hz. Keep the 30 Hz one, or
// else the densest.
export function pickTracks(items) {
  const best = new Map();
  for (const item of items) {
    const key = item.bone + ':' + item.kind;
    const score = item.hz > 29 && item.hz < 31 ? 1e6 : item.hz;
    const known = best.get(key);
    if (!known || score > known.score) best.set(key, { item, score });
  }
  return [...best.values()].map(entry => entry.item);
}

export function gridKeyCount(duration) {
  return Math.max(1, Math.ceil(duration * FPS - GRID_TOLERANCE)) + 1;
}

// The track's value at time `t` (linear for vectors, slerp for quaternions; held before the first and after the last key).
function sample(item, t) {
  const { times, values, comps } = item;
  const n = times.length;
  const take = k => Array.from(values.subarray(k * comps, k * comps + comps));
  if (n === 1 || t <= times[0] + GRID_TOLERANCE) return take(0);
  if (t >= times[n - 1] - GRID_TOLERANCE) return take(n - 1);
  let low = 0, high = n - 1;
  while (high - low > 1) { const mid = (low + high) >> 1; if (times[mid] <= t) low = mid; else high = mid; }
  if (Math.abs(t - times[low]) < GRID_TOLERANCE) return take(low);
  if (Math.abs(t - times[high]) < GRID_TOLERANCE) return take(high);
  const f = (t - times[low]) / (times[high] - times[low]);
  const a = take(low), b = take(high);
  if (comps === 4) return slerp(a, b, f);
  return a.map((x, i) => x + (b[i] - x) * f);
}

// ----- the skeleton -----
// `skeleton`: { names: string[], parents: number[] (-1 for a root), restT: [x,y,z][], restR: [x,y,z,w][] } in Y-up, parents first.
function worldMatrices(skeleton, locals) {
  const world = new Array(skeleton.names.length);
  for (let j = 0; j < world.length; j++) {
    const p = skeleton.parents[j];
    world[j] = p < 0 ? locals[j] : multiply(world[p], locals[j]);
  }
  return world;
}

const swapSide = name => {
  const tokens = name.split('_');
  const at = tokens.findIndex(token => token === 'L' || token === 'R');
  if (at < 0) return null;
  tokens[at] = tokens[at] === 'L' ? 'R' : 'L';
  return tokens.join('_');
};

// How the bones pair up for mirroring. A bone is either mirrored with its partner (same name with L and R swapped), a centre bone
// (no side in its name or its ancestors' names, which mirrors with itself), or sided without a partner (it follows its parent).
export function mirrorPlan(skeleton) {
  const count = skeleton.names.length;
  const byName = new Map(skeleton.names.map((name, i) => [name.toLowerCase(), i]));
  const partner = new Int32Array(count).fill(-1), sided = new Array(count).fill(false);
  let pairs = 0, centre = 0, unpaired = 0;
  for (let j = 0; j < count; j++) {
    const own = swapSide(skeleton.names[j]);
    const parent = skeleton.parents[j];
    sided[j] = own !== null || (parent >= 0 && sided[parent]);
    if (own !== null) {
      const other = byName.get(own.toLowerCase());
      if (other !== undefined) { partner[j] = other; pairs++; } else unpaired++;
    } else if (!sided[j]) { partner[j] = j; centre++; } else unpaired++;
  }
  // Rest positions of a pair should be mirror images; count the pairs that are not.
  const rest = worldMatrices(skeleton, skeleton.restT.map((t, j) => compose(t, skeleton.restR[j])));
  let asymmetric = 0;
  for (let j = 0; j < count; j++) {
    const m = partner[j];
    if (m < 0 || m === j) continue;
    const dx = -rest[j][12] - rest[m][12], dy = rest[j][13] - rest[m][13], dz = rest[j][14] - rest[m][14];
    if (Math.hypot(dx, dy, dz) > 0.02) asymmetric++;
  }
  return { partner, sided, rest, stats: { pairs: pairs / 2, centre, unpaired, asymmetric: asymmetric / 2 } };
}

// ----- the bake -----
// Returns { frames, duration, times (seconds, k/30), channels: [{ joint, path: 'rotation'|'translation', values: Float32Array }], stats }.
export function bake({ tracks, skeleton, mirror = false, rootMotion = false, rigs = null, controls }) {
  const count = skeleton.names.length;
  const frames = gridKeyCount(tracks.duration);
  const times = Float64Array.from({ length: frames }, (_, k) => k / FPS);
  const jointOf = new Map();
  skeleton.names.forEach((name, j) => { const hash = joaat(name); if (!jointOf.has(hash)) jointOf.set(hash, j); });

  const picked = pickTracks(tracks.items);
  const rotation = new Array(count).fill(null), translation = new Array(count).fill(null);
  let mover = { translation: null, rotation: null };
  let native30 = 0, filled = 0, unmapped = 0;
  for (const item of picked) {
    if (item.bone === 0) {
      if (item.kind === KIND.MOVER_TRANSLATION && item.value === 2) mover.translation = item;
      else if (item.kind === KIND.MOVER_ROTATION && item.value === 0) mover.rotation = item;
      continue;
    }
    const joint = jointOf.get(item.bone);
    const path = item.kind === KIND.ROTATION && item.value === 0 ? rotation : item.kind === KIND.TRANSLATION && item.value === 2 ? translation : null;
    if (!path) continue;
    if (joint === undefined) { unmapped++; continue; }
    path[joint] = item;
    if (item.hz > 29 && item.hz < 31) native30++; else filled++;
  }

  const at = k => Math.min(times[k], tracks.duration);
  // Local transforms per frame: tracked values, else the rest pose.
  const localRotation = new Array(count), localTranslation = new Array(count);
  for (let j = 0; j < count; j++) {
    localRotation[j] = new Array(frames); localTranslation[j] = new Array(frames);
    for (let k = 0; k < frames; k++) {
      localRotation[j][k] = rotation[j] ? sample(rotation[j], at(k)) : skeleton.restR[j];
      localTranslation[j][k] = translation[j] ? sample(translation[j], at(k)) : skeleton.restT[j];
    }
  }

  let plan = null;
  const outRotation = localRotation, outTranslation = localTranslation;
  if (mirror) {
    plan = mirrorPlan(skeleton);
    const restWorld = plan.rest, restInverse = restWorld.map(invert);
    for (let k = 0; k < frames; k++) {
      const locals = skeleton.names.map((_, j) => compose(localTranslation[j][k], localRotation[j][k]));
      const world = worldMatrices(skeleton, locals);
      const mirrored = new Array(count);
      for (let j = 0; j < count; j++) {
        const parent = skeleton.parents[j];
        const m = plan.partner[j];
        let w;
        if (m >= 0) w = multiply(multiply(multiply(MIRROR, multiply(world[m], restInverse[m])), MIRROR), restWorld[j]);
        else w = parent < 0 ? locals[j] : multiply(mirrored[parent], locals[j]);
        mirrored[j] = w;
        const local = parent < 0 ? w : multiply(invert(mirrored[parent]), w);
        const parts = decompose(local);
        outRotation[j][k] = parts.q; outTranslation[j][k] = parts.t;
      }
    }
  }

  // The game's rigs move the helper bones that clips do not animate.
  const rigged = rigs?.length ? applyRigs({ skeleton, translation: outTranslation, rotation: outRotation, frames, rigs, controls, hashOf: joaat }) : null;

  // Root motion: the mover's transform relative to its first key, applied to every root joint.
  let moved = false;
  if (rootMotion && (mover.translation || mover.rotation)) {
    moved = true;
    const state = k => {
      const t = mover.translation ? sample(mover.translation, at(k)) : [0, 0, 0];
      const q = mover.rotation ? sample(mover.rotation, at(k)) : [0, 0, 0, 1];
      return { t, q };
    };
    let first = state(0);
    if (mirror) first = { t: [-first.t[0], first.t[1], first.t[2]], q: [first.q[0], -first.q[1], -first.q[2], first.q[3]] };
    const startInverse = invert(compose(first.t, first.q));
    for (let k = 0; k < frames; k++) {
      let s = state(k);
      if (mirror) s = { t: [-s.t[0], s.t[1], s.t[2]], q: [s.q[0], -s.q[1], -s.q[2], s.q[3]] };
      const move = multiply(startInverse, compose(s.t, s.q));
      for (let j = 0; j < count; j++) {
        if (skeleton.parents[j] >= 0) continue;
        const parts = decompose(multiply(move, compose(outTranslation[j][k], outRotation[j][k])));
        outRotation[j][k] = parts.q; outTranslation[j][k] = parts.t;
      }
    }
  }

  // Channels: a joint gets one when its track drives it or the bake moved it away from the rest pose.
  const channels = [];
  const different = (list, rest, comps) => list.some(value => value.some((x, i) => Math.abs(x - rest[i]) > 1e-6 && (comps === 3 || Math.abs(x + rest[i]) > 1e-6)));
  for (let j = 0; j < count; j++) {
    const roots = skeleton.parents[j] < 0 && moved;
    if (rotation[j] || roots || (mirror && different(outRotation[j], skeleton.restR[j], 4)) || (rigged?.touched.has(j) && different(outRotation[j], skeleton.restR[j], 4))) {
      const values = new Float32Array(frames * 4);
      let previous = null;
      for (let k = 0; k < frames; k++) {
        let q = outRotation[j][k];
        if (previous && qdot(q, previous) < 0) q = q.map(x => -x);
        values.set(q, k * 4); previous = q;
      }
      channels.push({ joint: j, path: 'rotation', values });
    }
    if (translation[j] || roots || (mirror && different(outTranslation[j], skeleton.restT[j], 3)) || (rigged?.touched.has(j) && different(outTranslation[j], skeleton.restT[j], 3))) {
      const values = new Float32Array(frames * 3);
      for (let k = 0; k < frames; k++) values.set(outTranslation[j][k], k * 3);
      channels.push({ joint: j, path: 'translation', values });
    }
    if (rigged?.scale[j] && different(rigged.scale[j], [1, 1, 1], 3)) {
      const values = new Float32Array(frames * 3);
      for (let k = 0; k < frames; k++) values.set(rigged.scale[j][k], k * 3);
      channels.push({ joint: j, path: 'scale', values });
    }
  }

  return {
    frames, duration: tracks.duration, times, channels,
    stats: {
      fps: FPS, frames, duration: tracks.duration, tracksUsed: native30 + filled, native30, filled, unmapped,
      mover: Boolean(mover.translation || mover.rotation), rootMotion: moved, mirror: plan ? plan.stats : null,
      rigs: rigs?.length ?? 0, rigBones: rigged ? rigged.touched.size : 0,
    },
  };
}
