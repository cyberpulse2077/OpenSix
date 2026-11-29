// Tests for the animation player's baking and timeline logic. Run: node --test scripts/test-animation.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FPS, KIND, bake, compose, decompose, gridKeyCount, invert, joaat, mirrorPlan, multiply, parseTracks, pickTracks, slerp } from '../app/anim-bake.mjs';

const close = (a, b, epsilon = 1e-5, message) => {
  assert.equal(a.length, b.length, message);
  a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) <= epsilon, `${message ?? ''} [${i}] ${x} vs ${b[i]}`));
};

// A track as the worker's file gives it.
const track = (bone, kind, value, hz, times, values) => ({ bone, kind, value, binding: 0, hz, times: Float64Array.from(times), values: Float64Array.from(values), comps: value === 0 ? 4 : 3 });
const rotationTrack = (name, hz, times, quats) => track(joaat(name), KIND.ROTATION, 0, hz, times, quats.flat());
const translationTrack = (name, hz, times, vectors) => track(joaat(name), KIND.TRANSLATION, 2, hz, times, vectors.flat());

// A small symmetric skeleton: root, spine, two arms with hands, an arm bone that has no partner, and a bone under it.
const skeleton = {
  names: ['SKEL_ROOT', 'SKEL_Spine', 'SKEL_L_Arm', 'SKEL_R_Arm', 'SKEL_L_Hand', 'SKEL_R_Hand', 'SKEL_L_Extra', 'MH_Under'],
  parents: [-1, 0, 1, 1, 2, 3, 1, 6],
  restT: [[0, 0, 0], [0, 1, 0], [0.2, 0.1, 0], [-0.2, 0.1, 0], [0.3, 0, 0], [-0.3, 0, 0], [0.1, 0.2, 0], [0, 0.1, 0]],
  restR: Array.from({ length: 8 }, () => [0, 0, 0, 1]),
};
const joint = name => skeleton.names.indexOf(name);
const channelOf = (result, name, path) => result.channels.find(c => c.joint === joint(name) && c.path === path);

test('bone ids are the one-at-a-time hash of the lower-case name', () => {
  assert.equal(joaat('bonerotation'), KIND.ROTATION);
  assert.equal(joaat('BoneTranslation'), KIND.TRANSLATION);
  assert.equal(joaat('bonescale'), KIND.SCALE);
  assert.equal(joaat('SKEL_ROOT'), 0x6686685c);
});

test('a clip gets keys at k/30 from the start to its end', () => {
  assert.equal(FPS, 30);
  assert.equal(gridKeyCount(1.8), 55);
  assert.equal(gridKeyCount(1), 31);
  assert.equal(gridKeyCount(1 / 30), 2);
  assert.equal(gridKeyCount(2.23), 68);
  assert.equal(gridKeyCount(0), 2);
});

test('the 30 Hz version of a track is kept in preference to slower ones', () => {
  const slow = track(5, KIND.ROTATION, 0, 10, [0, 0.1], [0, 0, 0, 1, 0, 0, 0, 1]);
  const fast = track(5, KIND.ROTATION, 0, 30, [0, 1 / 30], [0, 0, 0, 1, 0, 0, 0, 1]);
  const mid = track(5, KIND.ROTATION, 0, 15, [0, 0.0667], [0, 0, 0, 1, 0, 0, 0, 1]);
  assert.deepEqual(pickTracks([slow, mid, fast]), [fast]);
  assert.deepEqual(pickTracks([slow, mid]), [mid], 'without 30 Hz, the densest');
  const other = track(5, KIND.TRANSLATION, 2, 10, [0, 0.1], [0, 0, 0, 0, 0, 0]);
  assert.equal(pickTracks([slow, other]).length, 2, 'different kinds are different tracks');
});

test('keys that are already on the 30 fps grid come out exactly as stored', () => {
  const q = [[0, 0, 0, 1], [0, 0, Math.sin(0.1), Math.cos(0.1)], [0, 0, Math.sin(0.25), Math.cos(0.25)], [0, 0, Math.sin(0.5), Math.cos(0.5)]];
  const times = [0, 1 / 30, 2 / 30, 3 / 30].map(t => Math.fround(t));
  const result = bake({ tracks: { duration: 0.1, items: [rotationTrack('SKEL_Spine', 30, times, q)] }, skeleton });
  assert.equal(result.frames, 4);
  const values = channelOf(result, 'SKEL_Spine', 'rotation').values;
  q.forEach((quat, k) => close([...values.subarray(k * 4, k * 4 + 4)], quat.map(Math.fround), 1e-7, 'frame ' + k));
  assert.equal(result.stats.native30, 1);
  assert.equal(result.stats.filled, 0);
});

test('a 10 Hz track is filled in between its keys by lerp and slerp', () => {
  const half = Math.PI / 2; // a quarter turn about z at the second key
  const q0 = [0, 0, 0, 1], q1 = [0, 0, Math.sin(half / 2), Math.cos(half / 2)];
  const result = bake({
    tracks: { duration: 0.1, items: [
      rotationTrack('SKEL_Spine', 10, [0, 0.1], [q0, q1]),
      translationTrack('SKEL_Spine', 10, [0, 0.1], [[0, 1, 0], [0.3, 1, 0]]),
    ] },
    skeleton,
  });
  assert.equal(result.stats.filled, 2);
  const rotation = channelOf(result, 'SKEL_Spine', 'rotation').values, position = channelOf(result, 'SKEL_Spine', 'translation').values;
  // the second grid key (1/30 s) is a third of the way
  close([...rotation.subarray(4, 8)], slerp(q0, q1, 1 / 3), 1e-6);
  close([...rotation.subarray(4, 8)], [0, 0, Math.sin(half / 6), Math.cos(half / 6)], 1e-6);
  close([...position.subarray(3, 6)], [0.1, 1, 0], 1e-6);
  close([...position.subarray(9, 12)], [0.3, 1, 0], 1e-6, 'the last key is the clip end');
});

test('slerp takes the short way round', () => {
  const a = [0, 0, 0, 1], b = [0, 0, -Math.sin(0.1), -Math.cos(0.1)]; // the same rotation as [0,0,sin(.1),cos(.1)]
  close(slerp(a, b, 0.5), [0, 0, Math.sin(0.05), Math.cos(0.05)], 1e-7);
});

test('matrices compose, invert and decompose', () => {
  const q = [0.1, 0.5, -0.3, 0.8]; const n = Math.hypot(...q); const unit = q.map(x => x / n);
  const m = compose([1, 2, 3], unit, [1, 1, 1]);
  close(multiply(m, invert(m)), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 1e-9);
  const parts = decompose(m);
  close(parts.t, [1, 2, 3], 1e-9);
  close(parts.q, unit, 1e-9);
});

test('mirroring pairs left and right bones, mirrors the centre with itself and lets an unpaired side bone follow its parent', () => {
  const plan = mirrorPlan(skeleton);
  assert.equal(plan.partner[joint('SKEL_L_Arm')], joint('SKEL_R_Arm'));
  assert.equal(plan.partner[joint('SKEL_R_Hand')], joint('SKEL_L_Hand'));
  assert.equal(plan.partner[joint('SKEL_Spine')], joint('SKEL_Spine'));
  assert.equal(plan.partner[joint('SKEL_L_Extra')], -1, 'a side bone with no partner');
  assert.equal(plan.partner[joint('MH_Under')], -1, 'a bone under a side bone with no partner');
  assert.deepEqual(plan.stats, { pairs: 2, centre: 2, unpaired: 2, asymmetric: 0 });
});

test('mirroring moves the motion of the left arm to the right arm', () => {
  const angle = 0.6;
  const q = [[0, 0, 0, 1], [0, 0, Math.sin(angle / 2), Math.cos(angle / 2)], [0, 0, Math.sin(angle), Math.cos(angle)]];
  const items = [rotationTrack('SKEL_L_Arm', 30, [0, 1 / 30, 2 / 30], q)];
  const result = bake({ tracks: { duration: 2 / 30, items }, skeleton, mirror: true });
  const right = channelOf(result, 'SKEL_R_Arm', 'rotation').values;
  // A turn about z reflected across x is the opposite turn.
  q.forEach((quat, k) => close([...right.subarray(k * 4, k * 4 + 4)], [quat[0], -quat[1], -quat[2], quat[3]], 1e-6, 'right arm frame ' + k));
  const left = channelOf(result, 'SKEL_L_Arm', 'rotation').values;
  for (let k = 0; k < 3; k++) close([...left.subarray(k * 4, k * 4 + 4)], [0, 0, 0, 1], 1e-6, 'the left arm is now at rest');
  assert.equal(channelOf(result, 'SKEL_L_Extra', 'rotation'), undefined, 'the unpaired bone keeps its local transform');
});

test('mirroring twice gives the original motion back', () => {
  const q = [[0, 0, 0, 1], [0.1, 0.2, 0.3, 0.9], [0.3, -0.2, 0.1, 0.9]].map(v => { const n = Math.hypot(...v); return v.map(x => x / n); });
  const base = { duration: 2 / 30, items: [rotationTrack('SKEL_L_Arm', 30, [0, 1 / 30, 2 / 30], q), rotationTrack('SKEL_Spine', 30, [0, 1 / 30, 2 / 30], q.slice().reverse())] };
  const once = bake({ tracks: base, skeleton, mirror: true });
  // Feed the baked channels back in as tracks.
  const again = { duration: base.duration, items: once.channels.map(c => track(joaat(skeleton.names[c.joint]), c.path === 'rotation' ? KIND.ROTATION : KIND.TRANSLATION, c.path === 'rotation' ? 0 : 2, 30, [0, 1 / 30, 2 / 30], [...c.values])) };
  const twice = bake({ tracks: again, skeleton, mirror: true });
  for (const name of ['SKEL_L_Arm', 'SKEL_Spine', 'SKEL_R_Arm']) {
    const original = bake({ tracks: base, skeleton });
    const a = channelOf(twice, name, 'rotation')?.values ?? new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
    const b = channelOf(original, name, 'rotation')?.values ?? new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
    for (let k = 0; k < 3; k++) {
      const x = [...a.subarray(k * 4, k * 4 + 4)], y = [...b.subarray(k * 4, k * 4 + 4)];
      assert.ok(Math.abs(Math.abs(qdotOf(x, y)) - 1) < 1e-6, `${name} frame ${k}`);
    }
  }
});
const qdotOf = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];

test('root motion moves the root joint along the mover path, starting from the rest pose', () => {
  const moverT = track(0, KIND.MOVER_TRANSLATION, 2, 30, [0, 1 / 30, 2 / 30], [-2, 0, 0.75, -1, 0, 0.375, 0, 0, 0]);
  const moverR = track(0, KIND.MOVER_ROTATION, 0, 30, [0, 1 / 30, 2 / 30], [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const tracks = { duration: 2 / 30, items: [moverT, moverR] };
  const still = bake({ tracks, skeleton });
  assert.equal(channelOf(still, 'SKEL_ROOT', 'translation'), undefined, 'in place: the mover is ignored');
  const moving = bake({ tracks, skeleton, rootMotion: true });
  const root = channelOf(moving, 'SKEL_ROOT', 'translation').values;
  close([...root.subarray(0, 3)], [0, 0, 0], 1e-6, 'starts at the rest position');
  close([...root.subarray(6, 9)], [2, 0, -0.75], 1e-6, 'ends where the mover goes');
  assert.ok(moving.stats.rootMotion);
});

test('root motion is relative to the mover\'s first orientation', () => {
  const quarter = [0, Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)]; // a quarter turn about y
  const moverT = track(0, KIND.MOVER_TRANSLATION, 2, 30, [0, 1 / 30], [0, 0, 0, 0, 0, 1]);
  const moverR = track(0, KIND.MOVER_ROTATION, 0, 30, [0, 1 / 30], [...quarter, ...quarter]);
  const result = bake({ tracks: { duration: 1 / 30, items: [moverT, moverR] }, skeleton, rootMotion: true });
  // A step of 1 along z, taken while facing a quarter turn about y, is a step along the model's own z after un-turning.
  const last = [...channelOf(result, 'SKEL_ROOT', 'translation').values.subarray(3, 6)];
  const expected = decompose(multiply(invert(compose([0, 0, 0], quarter)), compose([0, 0, 1], quarter))).t;
  close(last, expected, 1e-6);
});

test('mirrored root motion mirrors the path', () => {
  const moverT = track(0, KIND.MOVER_TRANSLATION, 2, 30, [0, 1 / 30], [0, 0, 0, 0.5, 0, 1]);
  const mirrored = bake({ tracks: { duration: 1 / 30, items: [moverT] }, skeleton, rootMotion: true, mirror: true });
  const root = [...channelOf(mirrored, 'SKEL_ROOT', 'translation').values.subarray(3, 6)];
  close(root, [-0.5, 0, 1], 1e-6);
});

test('the tracks file parses', () => {
  const header = Buffer.alloc(16);
  header.write('OSCT'); header.writeUInt32LE(1, 4); header.writeFloatLE(0.5, 8); header.writeUInt32LE(1, 12);
  const entry = Buffer.alloc(20);
  entry.writeUInt32LE(joaat('SKEL_Spine'), 0); entry.writeUInt32LE(KIND.ROTATION, 4); entry[8] = 0; entry[9] = 2; entry.writeFloatLE(15, 12); entry.writeUInt32LE(2, 16);
  const data = Buffer.alloc(4 * 2 + 4 * 8);
  [0, 0.5, 0, 0, 0, 1, 0, 0, 0, 1].forEach((v, i) => data.writeFloatLE(v, i * 4));
  const parsed = parseTracks(new Uint8Array(Buffer.concat([header, entry, data])));
  assert.equal(parsed.duration, 0.5);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].hz, 15);
  assert.deepEqual([...parsed.items[0].times], [0, 0.5]);
  assert.deepEqual([...parsed.items[0].values], [0, 0, 0, 1, 0, 0, 0, 1]);
  assert.throws(() => parseTracks(new Uint8Array(20)), /Not a clip tracks file/);
});

// ----- binary glTF -----
import { packGlb, parseGlb, skeletonOf, skeletonOnly, withAnimation } from '../app/glb-animation.mjs';

// A model with a three-joint skeleton (one joint written as a matrix), a skin and one triangle mesh.
function modelGlb() {
  const floats = new Float32Array([
    // 3 inverse bind matrices
    ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1], ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -0.5, -1, 0, 1],
    // a triangle
    0, 0, 0, 1, 0, 0, 0, 1, 0,
  ]);
  const bin = new Uint8Array(floats.buffer);
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 3] }],
    nodes: [
      { name: 'SKEL_ROOT', children: [1], translation: [0, 0, 0] },
      { name: 'SKEL_Spine', children: [2], matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1] },
      { name: 'SKEL_L_Arm', translation: [0.5, 0, 0] },
      { name: 'body', mesh: 0, skin: 0 },
    ],
    skins: [{ joints: [2, 0, 1], inverseBindMatrices: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 1 }, material: 0 }] }], materials: [{ name: 'skin' }], images: [{ uri: 'x.png' }], textures: [{ source: 0 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'MAT4' }, { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 192 }, { buffer: 0, byteOffset: 192, byteLength: 36 }],
    buffers: [{ byteLength: bin.length }],
  };
  return { json, bin };
}

test('a binary glTF round-trips', () => {
  const model = modelGlb();
  const again = parseGlb(packGlb(model));
  assert.deepEqual(again.json, model.json);
  assert.deepEqual([...again.bin.subarray(0, model.bin.length)], [...model.bin]);
  assert.throws(() => parseGlb(new Uint8Array(32)), /Not a binary glTF/);
});

test('the skeleton comes out parents first, with rest poses from matrices too', () => {
  const found = skeletonOf(modelGlb().json);
  assert.deepEqual(found.names, ['SKEL_ROOT', 'SKEL_Spine', 'SKEL_L_Arm'], 'the skin lists the arm first but its parents come first');
  assert.deepEqual(found.parents, [-1, 0, 1]);
  assert.deepEqual(found.nodes, [0, 1, 2]);
  close(found.restT[1], [0, 1, 0], 1e-9);
  close(found.restR[1], [0, 0, 0, 1], 1e-9);
  assert.throws(() => skeletonOf({ nodes: [] }), /no skeleton/);
});

test('an animation is added with its keys and values, and matrix joints become translation, rotation, scale', () => {
  const model = modelGlb(), found = skeletonOf(model.json);
  const q = [[0, 0, 0, 1], [0, 0, 0.3826834, 0.9238795], [0, 0, 0.7071068, 0.7071068]];
  const items = [rotationTrack('SKEL_Spine', 30, [0, 1 / 30, 2 / 30], q)];
  const baked = bake({ tracks: { duration: 2 / 30, items }, skeleton: found });
  const result = withAnimation(model, found, baked, 'idle');
  assert.equal(result.json.animations.length, 1);
  const animation = result.json.animations[0];
  assert.equal(animation.name, 'idle');
  assert.equal(animation.channels.length, 1);
  assert.deepEqual(animation.channels[0].target, { node: 1, path: 'rotation' });
  const sampler = animation.samplers[animation.channels[0].sampler];
  const input = result.json.accessors[sampler.input], output = result.json.accessors[sampler.output];
  assert.equal(input.count, 3); assert.deepEqual(input.max, [Math.fround(2 / 30)]);
  assert.equal(output.type, 'VEC4');
  const view = result.json.bufferViews[output.bufferView];
  assert.equal(view.byteOffset % 4, 0);
  const values = new Float32Array(result.bin.buffer.slice(result.bin.byteOffset + view.byteOffset, result.bin.byteOffset + view.byteOffset + view.byteLength));
  close([...values.subarray(4, 8)], q[1].map(Math.fround), 1e-7);
  const spine = result.json.nodes[1];
  assert.equal(spine.matrix, undefined); assert.deepEqual(spine.translation, [0, 1, 0]); assert.ok(spine.rotation);
  assert.equal(result.json.buffers[0].byteLength, result.bin.length);
  assert.equal(model.json.nodes[1].matrix.length, 16, 'the input is not changed');
  // replaced when run again
  assert.equal(withAnimation(result, found, baked, 'second').json.animations.length, 1);
  // and it survives packing
  assert.equal(parseGlb(packGlb(result)).json.animations[0].channels.length, 1);
});

test('the skeleton-only model has no meshes, materials or textures and keeps the skin', () => {
  const model = modelGlb();
  const cut = skeletonOnly(model);
  assert.equal(cut.json.meshes, undefined); assert.equal(cut.json.materials, undefined); assert.equal(cut.json.images, undefined);
  assert.ok(cut.json.nodes.every(node => node.mesh === undefined && node.skin === undefined));
  assert.equal(cut.json.nodes.length, 3, 'the mesh node is gone');
  assert.deepEqual(cut.json.skins[0].joints.map(j => cut.json.nodes[j].name), ['SKEL_L_Arm', 'SKEL_ROOT', 'SKEL_Spine']);
  assert.equal(cut.bin.length, 192, 'only the inverse bind matrices are kept');
  assert.deepEqual([...cut.bin], [...model.bin.subarray(0, 192)]);
  const found = skeletonOf(cut.json);
  assert.deepEqual(found.names, ['SKEL_ROOT', 'SKEL_Spine', 'SKEL_L_Arm']);
  const baked = bake({ tracks: { duration: 1 / 30, items: [rotationTrack('SKEL_Spine', 30, [0, 1 / 30], [[0, 0, 0, 1], [0, 0, 0.7071068, 0.7071068]])] }, skeleton: found });
  assert.equal(withAnimation(cut, found, baked, 'x').json.animations[0].channels.length, 1);
});

test('the proxy mesh gives every joint a tiny triangle weighted to it alone', () => {
  const cut = skeletonOnly(modelGlb(), { proxy: true });
  const { json, bin } = cut;
  assert.equal(json.meshes.length, 1);
  const proxyNode = json.nodes.find(node => node.mesh === 0);
  assert.equal(proxyNode.skin, 0);
  const primitive = json.meshes[0].primitives[0];
  const read = (index, Type) => { const a = json.accessors[index], v = json.bufferViews[a.bufferView]; return new Type(bin.buffer.slice(bin.byteOffset + v.byteOffset, bin.byteOffset + v.byteOffset + v.byteLength)); };
  const joints = read(primitive.attributes.JOINTS_0, Uint16Array), weights = read(primitive.attributes.WEIGHTS_0, Float32Array), positions = read(primitive.attributes.POSITION, Float32Array);
  assert.equal(json.accessors[primitive.attributes.POSITION].count, 9, 'three vertices for each of three joints');
  const used = new Set(); for (let v = 0; v < 9; v++) { used.add(joints[v * 4]); assert.equal(weights[v * 4], 1); assert.equal(joints[v * 4 + 1], 0); }
  assert.deepEqual([...used].sort(), [0, 1, 2], 'every joint of the skin has a triangle');
  // The triangle of joint SKEL_Spine (rest world position 0,1,0) is at that position.
  const spineSlot = json.skins[0].joints.findIndex(node => json.nodes[node].name === 'SKEL_Spine');
  const vertex = [...Array(9).keys()].find(v => joints[v * 4] === spineSlot);
  close([...positions.subarray(vertex * 3, vertex * 3 + 3)], [0, 1, 0], 1e-6);
  assert.equal(json.buffers[0].byteLength, bin.length);
  assert.equal(parseGlb(packGlb(cut)).json.meshes.length, 1);
  const found = skeletonOf(json);
  assert.deepEqual(found.names, ['SKEL_ROOT', 'SKEL_Spine', 'SKEL_L_Arm']);
});

// ----- timeline -----
import { createTimeline, sampleChannel } from '../app/anim-timeline.mjs';

test('the timeline plays, loops, pauses and stops', () => {
  const timeline = createTimeline();
  timeline.reset(31); // 1 second
  assert.equal(timeline.state.duration, 1);
  assert.equal(timeline.state.playing, true);
  timeline.tick(0.25);
  assert.equal(timeline.state.frame, 8, 'a quarter second is frame 7.5, shown as 8');
  timeline.tick(0.9); // past the end: loops
  assert.ok(Math.abs(timeline.state.time - 0.15) < 1e-9);
  assert.equal(timeline.state.playing, true);
  timeline.pause();
  assert.equal(timeline.tick(1), false, 'a paused timeline does not move');
  timeline.stop();
  assert.equal(timeline.state.time, 0); assert.equal(timeline.state.playing, false);
  timeline.restart();
  assert.equal(timeline.state.playing, true); assert.equal(timeline.state.time, 0);
});

test('without loop the timeline ends on the last frame and play starts again from the start', () => {
  const timeline = createTimeline();
  timeline.setLoop(false); timeline.reset(11);
  timeline.tick(5);
  assert.equal(timeline.state.time, 10 / 30); assert.equal(timeline.state.playing, false); assert.equal(timeline.state.frame, 10);
  timeline.play();
  assert.equal(timeline.state.time, 0); assert.equal(timeline.state.playing, true);
});

test('speed scales the time that passes', () => {
  const timeline = createTimeline();
  timeline.reset(61); timeline.setSpeed(0.5);
  timeline.tick(1);
  assert.equal(timeline.state.time, 0.5);
  timeline.setSpeed(100); assert.equal(timeline.state.speed, 4, 'capped');
  timeline.setSpeed(0); assert.equal(timeline.state.speed, 1, 'a missing value falls back to 1');
});

test('stepping moves one frame, pauses, and wraps only when looping', () => {
  const timeline = createTimeline();
  timeline.reset(5);
  timeline.step(1);
  assert.equal(timeline.state.frame, 1); assert.equal(timeline.state.playing, false);
  timeline.step(-2);
  assert.equal(timeline.state.frame, 4, 'stepping back from the first frame wraps to the last when looping');
  timeline.step(1);
  assert.equal(timeline.state.frame, 0);
  timeline.setLoop(false);
  timeline.step(-1); assert.equal(timeline.state.frame, 0);
  timeline.seekFrame(4); timeline.step(1); assert.equal(timeline.state.frame, 4);
  timeline.seek(99); assert.equal(timeline.state.frame, 4);
});

test('keeping the position when the keys change, and a one-frame clip never plays', () => {
  const timeline = createTimeline();
  timeline.reset(31); timeline.seekFrame(20); timeline.pause();
  timeline.setFrames(31); assert.equal(timeline.state.frame, 20);
  timeline.setFrames(11); assert.equal(timeline.state.frame, 10, 'clamped into the shorter clip');
  timeline.reset(1); assert.equal(timeline.state.playing, false);
  timeline.play(); assert.equal(timeline.state.playing, false);
});

test('a baked channel is read exactly on a key and blended between keys', () => {
  const q0 = [0, 0, 0, 1], q1 = [0, 0, Math.sin(0.5), Math.cos(0.5)];
  const rotation = Float32Array.from([...q0, ...q1]);
  const out = [0, 0, 0, 0];
  close([...sampleChannel(rotation, 4, 0, 30, out)], q0, 1e-7);
  close([...sampleChannel(rotation, 4, 1 / 30, 30, out)], q1.map(Math.fround), 1e-7);
  close([...sampleChannel(rotation, 4, 0.5 / 30, 30, out)], [0, 0, Math.sin(0.25), Math.cos(0.25)], 1e-6, 'halfway is half the angle');
  const position = Float32Array.from([0, 0, 0, 2, 4, 6]);
  close([...sampleChannel(position, 3, 0.5 / 30, 30, [0, 0, 0])], [1, 2, 3], 1e-6);
  close([...sampleChannel(position, 3, 5, 30, [0, 0, 0])], [2, 4, 6], 1e-6, 'held after the last key');
});
