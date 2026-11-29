// Tests for the rig programs and for the culling of the skin under garments. Run: node --test scripts/test-rigs.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRig } from '../app/rig-vm.mjs';
import { CULL_SUFFIX, cullBody, isCullPart, isSkinPart } from '../app/body-cull.mjs';
import { fillGarmentRigSets, garmentRigSets, poseStack } from '../app/rig-data.mjs';
import { fitGarments } from '../app/garment-fit.mjs';
import { restPrimitives } from '../app/glb-read.mjs';

const close = (a, b, epsilon = 1e-5, message) => {
  assert.equal(a.length, b.length, message);
  a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) <= epsilon, `${message ?? ''} [${i}] ${x} vs ${b[i]}`));
};

// One block of the surface-frames opcode (0x84): groups of 8 lanes. A lane has a position register `a`, a rotation register `q` (4), a scale
// register `b` (3), a weight, a constant offset `k` and a constant rotation `c`; a group writes a position and a rotation. The expected values
// below were taken from the game's own interpreter run on the same blocks.
function surfaceFrames(groups) {
  const G = groups.length, laneRegisters = 20, groupRegisters = 8 * laneRegisters + 10;
  const bytes = new Uint8Array(4 + 308 * G), view = new DataView(bytes.buffer);
  view.setUint32(0, G, true);
  const base = g => 10 + g * groupRegisters;
  let at = 4;
  groups.forEach((lanes, g) => { for (let e = 0; e < 8; e++) { const r = base(g) + e * laneRegisters; for (const v of [r, r + 3, r + 7]) { view.setUint16(at, v, true); at += 2; } } });
  groups.forEach(lanes => { for (let e = 0; e < 8; e++) { view.setFloat32(at, lanes[e]?.w ?? 0, true); at += 4; } });
  groups.forEach(lanes => { for (let c = 0; c < 3; c++) for (let e = 0; e < 8; e++) { view.setFloat32(at, (lanes[e]?.k ?? [0, 0, 0])[c], true); at += 4; } });
  groups.forEach(lanes => { for (let c = 0; c < 4; c++) for (let e = 0; e < 8; e++) { view.setFloat32(at, (lanes[e]?.c ?? [0, 0, 0, 1])[c], true); at += 4; } });
  groups.forEach((_, g) => { const out = base(g) + 8 * laneRegisters; view.setUint16(at, out, true); at += 2; view.setUint16(at, out + 3, true); at += 2; });
  const R = new Float32Array(base(G) + 8);
  groups.forEach((lanes, g) => { for (let e = 0; e < 8; e++) { const r = base(g) + e * laneRegisters, l = lanes[e] ?? {}; R.set(l.a ?? [0, 0, 0], r); R.set(l.q ?? [0, 0, 0, 1], r + 3); R.set(l.b ?? [0, 0, 0], r + 7); } });
  runRig({ view, blocks: [{ op: 0x84, at: 0, end: bytes.length }] }, R);
  return groups.map((_, g) => { const out = base(g) + 8 * laneRegisters; return { position: [...R.subarray(out, out + 3)], rotation: [...R.subarray(out + 3, out + 7)] }; });
}

test('surface frames: a lane is its position plus its rotated offset, blended by weight; rotations are summed on one side of the sphere', () => {
  const s = Math.SQRT1_2;
  const [moved, half, scaled, composed, opposite, idle, lane7] = surfaceFrames([
    [{ w: 1, a: [1, 2, 3] }],
    [{ w: 0.5, a: [1, 2, 3], k: [1, 0, 0] }],
    [{ w: 1, q: [0, 0, s, s], k: [1, 0, 0], b: [2, 0, 0] }],
    [{ w: 1, q: [0, 0, s, s], c: [s, 0, 0, s] }],
    [{ w: 1, q: [0, 0, s, s] }, { w: 1, q: [0, 0, -s, -s] }],
    [{ w: 0, a: [5, 5, 5] }],
    [0, 0, 0, 0, 0, 0, 0].map(() => ({})).concat([{ w: 1, a: [4, 5, 6], q: [0, 0, s, s] }]),
  ]);
  close(moved.position, [1, 2, 3], 1e-6); close(moved.rotation, [0, 0, 0, 1], 1e-6);
  close(half.position, [0.5, 1, 1.5], 1e-6, 'the weight scales the position; a zero scale kills the offset');
  close(scaled.position, [0, 2, 0], 1e-6, 'the offset times the scale, turned by the rotation');
  close(composed.rotation, [0.5, 0.5, 0.5, 0.5], 1e-6, 'the lane rotation times the constant rotation');
  close(opposite.rotation, [0, 0, s, s], 1e-6, 'opposite signs describe one rotation and add up, not cancel');
  close(idle.position, [0, 0, 0], 1e-6); close(idle.rotation, [0, 0, 0, 1], 1e-6, 'nothing to blend gives the identity');
  close(lane7.position, [4, 5, 6], 1e-6, 'every one of the 8 lanes counts');
});

// A body patch (5 x 5 vertices in the z = 0 plane) under a cull surface (the same grid, 2 mm above it), as a small skinned glTF.
function cullModel() {
  const parts = [];
  let size = 0;
  const bufferViews = [], accessors = [];
  const add = (typed, type, componentType, count) => {
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    while (size % 4) { parts.push(new Uint8Array(1)); size++; }
    bufferViews.push({ buffer: 0, byteOffset: size, byteLength: bytes.length }); parts.push(bytes); size += bytes.length;
    accessors.push({ bufferView: bufferViews.length - 1, componentType, count, type });
    return accessors.length - 1;
  };
  const grid = z => { const out = []; for (let j = 0; j < 5; j++) for (let i = 0; i < 5; i++) out.push(i, j, z); return Float32Array.from(out); };
  const cells = () => { const out = []; for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) { const a = j * 5 + i; out.push(a, a + 1, a + 6, a, a + 6, a + 5); } return Uint16Array.from(out); };
  const joints = Uint8Array.from(Array.from({ length: 25 }, () => [0, 0, 0, 0]).flat()), weights = Float32Array.from(Array.from({ length: 25 }, () => [1, 0, 0, 0]).flat());
  const prim = z => ({ attributes: { POSITION: add(grid(z), 'VEC3', 5126, 25), JOINTS_0: add(joints, 'VEC4', 5121, 25), WEIGHTS_0: add(weights, 'VEC4', 5126, 25) }, indices: add(cells(), 'SCALAR', 5123, 96) });
  const body = prim(0), cull = prim(0.002);
  const one = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const ibm = add(Float32Array.from([...one, ...one]), 'MAT4', 5126, 2);
  const bin = new Uint8Array(size); let at = 0; for (const p of parts) { bin.set(p, at); at += p.length; }
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: size }], bufferViews, accessors,
    nodes: [{ name: 'root', children: [1, 2, 4, 6] }, { name: 'SKEL_ROOT' }, { name: 'hand_fr1_000_full/model0', children: [3] }, { name: 'geom00_0', mesh: 0, skin: 0 },
      { name: 'shirt_fr1_000_regular_un' + CULL_SUFFIX + '/model0', children: [5] }, { name: 'geom00_0', mesh: 1, skin: 0 }, { name: 'GM_CULL_C_Spine5_CF' }],
    meshes: [{ primitives: [body] }, { primitives: [cull] }], skins: [{ joints: [1, 6], inverseBindMatrices: ibm }], scenes: [{ nodes: [0] }], scene: 0,
  };
  return { json, bin };
}

test('cull surfaces leave out the skin under them but not skin beyond their border, and are not part of the model', () => {
  assert.ok(isCullPart('shirt_fr1_000_regular_un' + CULL_SUFFIX) && !isCullPart('shirt_fr1_000_regular_un_full'));
  assert.ok(isSkinPart('hand_fr1_000_full') && isSkinPart('feet_mr1_000_shortshigh_a02') && !isSkinPart('shirt_fr1_000_regular_un_full'));
  const { model, stats } = cullBody(cullModel());
  assert.deepEqual(stats.skinParts, ['hand_fr1_000_full']);
  // The 3 x 3 vertices inside the surface's border lie on it; the ring of 16 on the border does not count, so only the 2 x 2 cells between
  // the 9 are removed: 8 of the 32 triangles.
  assert.equal(stats.coveredVertices, 9);
  assert.equal(stats.trianglesBefore, 32);
  assert.equal(stats.trianglesRemoved, 8);
  const body = model.json.meshes[0].primitives[0];
  assert.equal(model.json.accessors[body.indices].count, 24 * 3);
  assert.equal(model.json.nodes[5].mesh, undefined, 'the cull drawable is gone from the model');
  assert.equal(model.json.nodes[3].mesh, 0, 'the body stays');
  assert.equal(model.json.buffers[0].byteLength, model.bin.length);
  assert.equal(stats.droppedJoints, 1);
  assert.deepEqual(model.json.skins[0].joints, [1], 'the bone of the cull drawable is dropped from the end of the joint list');
  assert.equal(model.json.accessors[model.json.skins[0].inverseBindMatrices].count, 1);
  assert.ok(!model.json.nodes[0].children.includes(6));
  const view = new DataView(model.bin.buffer, model.bin.byteOffset), accessor = model.json.accessors[body.indices], start = model.json.bufferViews[accessor.bufferView].byteOffset;
  const kept = Array.from({ length: accessor.count }, (_, i) => view.getUint16(start + i * 2, true));
  assert.ok(kept.every(v => v < 25), 'every kept index names a vertex');
  // The four cells between the nine inner vertices (6, 7, 8, 11, 12, 13, 16, 17, 18) are gone: no triangle has all three corners among them.
  const inner = new Set([6, 7, 8, 11, 12, 13, 16, 17, 18]);
  for (let i = 0; i < kept.length; i += 3) assert.ok(![kept[i], kept[i + 1], kept[i + 2]].every(v => inner.has(v)), 'no inner triangle remains');
});

test('a model without cull drawables is returned as it was', () => {
  const model = cullModel();
  model.json.nodes[4].name = 'shirt_fr1_000_regular_un_full/model0';
  const { model: out, stats } = cullBody(model);
  assert.equal(stats, null);
  assert.equal(out, model);
});

test('a rig set lists a rig once per level of detail and only the most detailed one is run', () => {
  const entry = (rig, group, priority) => ({ dictionary: 'generated@source', rig: 'anim/rig/' + rig, group, priority });
  const heels = { key: 'anim/rigset/ped/human/female/garment/heels/Female_Heels_HH_Close', entries: [
    entry('Heels_HH_Close_Female', 'deformation[1]', 2211), entry('Heels_HH_Close_LOD2_Female', 'deformation[1]', 2212), entry('Heels_HH_Close_Female', 'identity', 2211) ] };
  const body = { key: 'anim/rigset/ped/human/male/body/MR_000_Deformation', entries: [
    entry('LOD0_Body_Shapes_Male', 'deformation', 1501), entry('LOD2_Body_Shapes_Male', 'deformation', 1502), entry('LOD3_Body_Shapes_Male', 'deformation', 1503), entry('Body_Pose_Male', 'deformation', 1600) ] };
  const names = sets => poseStack(sets).map(item => item.rig.split('/').pop());
  assert.deepEqual(names([heels]), ['Heels_HH_Close_Female']);
  assert.deepEqual(names([body, heels]), ['LOD0_Body_Shapes_Male', 'Body_Pose_Male', 'Heels_HH_Close_Female']);
  // a rig that exists at one level only is kept, whatever the level
  const lone = { key: 'anim/rigset/x', entries: [entry('LOD2_Only_Female', 'deformation', 1)] };
  assert.deepEqual(names([lone]), ['LOD2_Only_Female']);
});

test('a garment that the file names leave without a rig set gets the set that writes its helper bones; weak matches and matched garments are left alone', () => {
  const set = (name, family) => ({ key: 'anim/rigset/ped/human/female/garment/' + family + '/Female_' + name, entries: [] });
  const sweat = set('SweatshirtLoose', 'sweatshirts'), other = set('Skirts', 'skirts'), big = set('Huge', 'jackets');
  const sets = [sweat, other, big, set('TShirt_TorsoRegular', 'tShirts')];
  const bones = n => Array.from({ length: n }, (_, i) => i + 1);
  const writes = new Map([[sweat.key, new Set(bones(40))], [other.key, new Set([101, 102, 103, 104])], [big.key, new Set([...bones(10), ...Array.from({ length: 90 }, (_, i) => 500 + i)])], [sets[3].key, new Set(bones(10))]]);
  const outputs = s => writes.get(s.key) ?? new Set();
  const pick = (part, hashes, chosen = []) => fillGarmentRigSets(sets, 'female', chosen, new Map([[part, new Set(hashes)]]), outputs).map(item => item.set.key.split('/').pop());
  // a sweatshirt has no name match; the set that writes its bones is found (the jacket set writes ten of them in a hundred: too weak)
  assert.deepEqual(pick('sweatshirtcrewneck_fr1_000_regular_cc_mid_full', bones(30)), ['Female_SweatshirtLoose']);
  // three bones are below the minimum gain: nothing is added
  assert.deepEqual(pick('towelneck_fr1_000_small_ws00_full', [1, 2, 3]), []);
  // bones that no set writes stay as they are
  assert.deepEqual(pick('sweatshirtcrewneck_fr1_000_regular_cc_mid_full', [900, 901, 902, 903, 904]), []);
  // a garment with a name match is not touched, even when bones are left over
  assert.deepEqual(pick('tshirtcrewneck_fr1_001_slim_cc_tu_short_full', bones(30), [sets[3]]), []);
});

// A skin patch of an arm and three garments over it: one lying on it, one 10 cm above it, and one that is skinned to the torso.
function fitModel() {
  const parts = [];
  let size = 0;
  const bufferViews = [], accessors = [];
  const add = (typed, type, componentType, count) => {
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    while (size % 4) { parts.push(new Uint8Array(1)); size++; }
    bufferViews.push({ buffer: 0, byteOffset: size, byteLength: bytes.length }); parts.push(bytes); size += bytes.length;
    accessors.push({ bufferView: bufferViews.length - 1, componentType, count, type });
    return accessors.length - 1;
  };
  const grid = z => { const out = []; for (let j = 0; j < 5; j++) for (let i = 0; i < 5; i++) out.push(i * 0.05, j * 0.05, z); return Float32Array.from(out); };
  const cells = () => { const out = []; for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) { const a = j * 5 + i; out.push(a, a + 1, a + 6, a, a + 6, a + 5); } return Uint16Array.from(out); };
  const prim = (z, joint) => ({
    attributes: {
      POSITION: add(grid(z), 'VEC3', 5126, 25),
      JOINTS_0: add(Uint8Array.from(Array.from({ length: 25 }, () => [joint, 0, 0, 0]).flat()), 'VEC4', 5121, 25),
      WEIGHTS_0: add(Float32Array.from(Array.from({ length: 25 }, () => [1, 0, 0, 0]).flat()), 'VEC4', 5126, 25),
    },
    indices: add(cells(), 'SCALAR', 5123, 96),
  });
  const meshes = [{ primitives: [prim(0, 0)] }, { primitives: [prim(0.005, 1)] }, { primitives: [prim(0.1, 1)] }, { primitives: [prim(0.005, 2)] }];
  const one = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const ibm = add(Float32Array.from([...one, ...one, ...one]), 'MAT4', 5126, 3);
  const bin = new Uint8Array(size); let at = 0; for (const p of parts) { bin.set(p, at); at += p.length; }
  const json = {
    asset: { version: '2.0' }, buffers: [{ byteLength: size }], bufferViews, accessors,
    nodes: [
      { name: 'root', children: [1, 3, 5, 7, 9, 11] }, { name: 'SKEL_L_UpperArm', children: [2] }, { name: 'BM_L_UpperArm' },
      { name: 'hand_fr1_000_full/model0', children: [4] }, { name: 'geom', mesh: 0, skin: 0 },
      { name: 'shirt_near_fr1_000_regular_un_full/model0', children: [6] }, { name: 'geom', mesh: 1, skin: 0 },
      { name: 'shirt_far_fr1_000_regular_un_full/model0', children: [8] }, { name: 'geom', mesh: 2, skin: 0 },
      { name: 'shirt_torso_fr1_000_regular_un_full/model0', children: [10] }, { name: 'geom', mesh: 3, skin: 0 },
      { name: 'SKEL_Spine' },
    ],
    meshes, skins: [{ joints: [1, 2, 11], inverseBindMatrices: ibm }], scenes: [{ nodes: [0] }], scene: 0,
  };
  return { json, bin };
}

test('a garment that lies on the skin follows the skin\'s bones; cloth away from the skin keeps its own; cloth of another limb follows unless asked not to', () => {
  const garments = ['shirt_near_fr1_000_regular_un_full', 'shirt_far_fr1_000_regular_un_full', 'shirt_torso_fr1_000_regular_un_full'];
  // By default cloth follows skin of another limb too (at a shoulder the cloth is the torso's and the skin the arm's): both the arm
  // garment and the torso garment lie on the patch, so 50 vertices follow.
  assert.equal(fitGarments(fitModel(), { garments }).stats.followed, 50);
  const { model, stats } = fitGarments(fitModel(), { garments, cross: 0 });
  assert.deepEqual(stats.skinParts, ['hand_fr1_000_full']);
  assert.equal(stats.vertices, 75);
  assert.equal(stats.followed, 25, 'only the garment on the skin');
  const byPart = new Map(restPrimitives(model.json, model.bin).map(p => [p.part, p]));
  const first = part => { const p = byPart.get(part); return { joint: p.joints[0], weight: p.weights[0], other: p.weights[1], vertices: p.count }; };
  assert.deepEqual(first('shirt_near_fr1_000_regular_un_full'), { joint: 0, weight: 1, other: 0, vertices: 25 }, 'the skin\'s joint with the whole weight');
  assert.deepEqual(first('shirt_far_fr1_000_regular_un_full'), { joint: 1, weight: 1, other: 0, vertices: 25 }, 'too far from the skin: unchanged');
  assert.deepEqual(first('shirt_torso_fr1_000_regular_un_full'), { joint: 2, weight: 1, other: 0, vertices: 25 }, 'a torso garment does not take arm weights');
  // every vertex of the fitted garment keeps weights that sum to one
  const near = byPart.get('shirt_near_fr1_000_regular_un_full');
  for (let v = 0; v < near.count; v++) { let sum = 0; for (let k = 0; k < 8; k++) sum += near.weights[v * 8 + k]; assert.ok(Math.abs(sum - 1) < 1e-5); }
  assert.equal(model.json.buffers[0].byteLength, model.bin.length);
  // nothing to fit: the model is returned as it was
  assert.equal(fitGarments(fitModel(), { garments: [] }).stats, null);
});

test('stockings, tights and leggings get the one rig set of the base bottoms, which has no words to match by', () => {
  const key = (family, name) => ({ key: 'anim/rigset/ped/human/female/garment/' + family + '/' + name, entries: [] });
  const sets = [key('baseBottoms', 'Female_GarmentLowerBase'), key('dress', 'Female_DressMidLength'), key('skirts', 'Female_SkirtMidLength'), key('pants', 'Female_PantsRegular')];
  const chosen = parts => garmentRigSets(sets, 'female', parts).map(set => set.key.split('/').pop());
  assert.deepEqual(chosen(['basebottomstights_fr1_001_stockings_mw_long_full']), ['Female_GarmentLowerBase']);
  assert.deepEqual(chosen(['dressblouson_fr1_003_slim_mid_full', 'basebottomstights_fr1_001_stockings_mw_long_full']).sort(), ['Female_DressMidLength', 'Female_GarmentLowerBase']);
  assert.deepEqual(chosen(['shoescourts_fr1_003_low_hh_full']), [], 'a garment of another family does not get it');
});

test('a jumpsuit has legs, so it takes the full-body rig set and not a dress skirt', () => {
  const key = (family, name) => ({ key: 'anim/rigset/ped/human/female/garment/' + family + '/' + name, entries: [] });
  const sets = [key('fullBody', 'Female_FullBodyRegular'), key('fullBody', 'Female_FullBodyHoodieRegular'), key('dress', 'Female_DressFullLength'), key('dress', 'Female_DressMidLengthLooseLongSleeve')];
  const chosen = parts => garmentRigSets(sets, 'female', parts).map(set => set.key.split('/').pop());
  assert.deepEqual(chosen(['cs_andrea_dressjumpsuit_fr1_000_slim_long_full']), ['Female_FullBodyRegular']);
  assert.deepEqual(chosen(['jumpsuit_fr1_000_regular_long_full']), ['Female_FullBodyRegular']);
  assert.deepEqual(chosen(['dressblouson_fr1_003_slim_mid_full']).every(name => name.startsWith('Female_Dress')), true, 'a dress still takes the dress sets');
});

test('a dress takes the one dress set that matches its length, and the `full` that ends every file name is not the full length', () => {
  const key = (family, name) => ({ key: 'anim/rigset/ped/human/female/garment/' + family + '/' + name, entries: [] });
  const sets = ['DressFullLength', 'DressMidLength', 'DressShortLength', 'DressMidLengthLooseLongSleeve'].map(name => key('dress', 'Female_' + name));
  const chosen = parts => garmentRigSets(sets, 'female', parts).map(set => set.key.split('/').pop());
  // a mid-length dress with sleeves in its set name is one piece; it is not a "sleeve" set next to a second, full-length set
  assert.deepEqual(chosen(['dressblouson_fr1_003_slim_mid_full']), ['Female_DressMidLength']);
  assert.deepEqual(chosen(['dressmini_fr1_007_slim_high_full']), [], 'no word in common with any set: none rather than a guess');
  // `long` in a dress's name is the length of the skirt, not long sleeves
  assert.deepEqual(chosen(['dresscocktail_fr1_006_slim_long_full']), ['Female_DressFullLength']);
});

test('what lies on the body is fitted and culled: the slot table covers the common cuts, the item word the rest', async () => {
  const { isWornGarment } = await import('../app/characters.mjs');
  const worn = (label, group) => isWornGarment({ label, group });
  assert.equal(worn('tshirtcrewneck_fr1_001_regular_cc_un_short_full', 'top'), true);
  assert.equal(worn('basebottomstights_fr1_001_stockings_mw_long_full', 'basebottomstights'), true, 'stockings have no slot of their own');
  assert.equal(worn('swimsuithalter_fr1_000_compression_ws00_full', 'swimsuithalter'), true);
  assert.equal(worn('hairbob_fr1_000_curly_l05_non_sl_n_full', 'hair'), false);
  assert.equal(worn('braceletchain_fr1_004_small_ws00_full', 'braceletchain'), false);
  assert.equal(worn('piercingsstud_fr1_002_ear_c_ws00_full', 'piercing'), false);
});
