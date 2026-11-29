// Runs the game's rig programs over a baked clip, so that the helper bones (twist, muscle, corrective and garment bones) that clips do not
// animate follow the pose the way they do in the game. Pure functions over the arrays that anim-bake.mjs makes; no imports but the VM.
import { COMPONENT_SIZE, canRun, createRegisters, parseRig, runRig } from './rig-vm.mjs';

// Splits the host's payload ({ rigs: [{ hash, stage, priority, offset, length }], data }) into parsed programs.
export function prepareRigs(payload) {
  const out = [];
  for (const item of payload?.rigs ?? []) {
    const rig = parseRig(payload.data.subarray(item.offset, item.offset + item.length));
    if (rig && canRun(rig)) out.push({ ...item, rig });
  }
  return out;
}

// Conversions between the game's Z-up bone frames and glTF's Y-up: (x, y, z) <-> (x, z, -y).
const toGame3 = v => [v[0], -v[2], v[1]], toGame4 = q => [q[0], -q[2], q[1], q[3]];
const fromGame3 = v => [v[0], v[2], -v[1]], fromGame4 = q => [q[0], q[2], -q[1], q[3]];

// `translation[j][k]` and `rotation[j][k]` hold every joint's local transform per frame (glTF space) and are updated in place for the
// joints the rigs write. Returns the scale tracks the rigs wrote ({ [joint]: array per frame }) and which joints were touched.
export function applyRigs({ skeleton, translation, rotation, frames, rigs, controls = new Map(), hashOf }) {
  const count = skeleton.names.length;
  const joint = new Map();
  skeleton.names.forEach((name, j) => { const h = hashOf(name); if (!joint.has(h)) joint.set(h, j); });
  const scale = new Array(count).fill(null);
  const touched = new Set();
  const registers = rigs.map(item => createRegisters(item.rig));
  const T = new Array(count), Q = new Array(count), S = new Array(count);
  for (let k = 0; k < frames; k++) {
    for (let j = 0; j < count; j++) { T[j] = translation[j][k]; Q[j] = rotation[j][k]; S[j] = scale[j] ? scale[j][k] : [1, 1, 1]; }
    rigs.forEach((item, r) => {
      const { rig } = item, R = registers[r];
      R.fill(0);
      for (const track of rig.inputs) {
        if (track.kind === 1) { R[track.register] = controls.get(track.hash) ?? 0; continue; }
        if (track.kind !== 3) continue;
        const j = joint.get(track.hash);
        if (j === undefined) continue;
        if (track.component === 0) R.set(toGame3(T[j]), track.register);
        else if (track.component === 1) R.set(toGame4(Q[j]), track.register);
        else R.set(S[j], track.register);
      }
      runRig(rig, R);
      for (const track of rig.outputs) {
        if (track.kind !== 3) continue;
        const j = joint.get(track.hash);
        if (j === undefined) continue;
        const at = track.register;
        if (track.component === 0) T[j] = fromGame3([R[at], R[at + 1], R[at + 2]]);
        else if (track.component === 1) Q[j] = fromGame4([R[at], R[at + 1], R[at + 2], R[at + 3]]);
        else { if (!scale[j]) scale[j] = Array.from({ length: frames }, () => [1, 1, 1]); S[j] = [R[at], R[at + 1], R[at + 2]]; scale[j][k] = S[j]; }
        touched.add(j);
      }
    });
    for (const j of touched) { translation[j][k] = T[j]; rotation[j][k] = Q[j]; if (scale[j]) scale[j][k] = S[j]; }
  }
  return { scale, touched };
}

export { COMPONENT_SIZE };
