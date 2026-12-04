import assert from 'node:assert/strict';
import test from 'node:test';
import { packGlb } from '../app/glb-animation.mjs';
import { encodePng } from '../app/ped-finish.mjs';
import { coincidentSurfaces, geometryChecks, morphChecks, seeThroughPixels, skinDots, skinSpeckCheck, textureChecks, verifyGlb, viewerDepthResolution, zFightPixels } from './glb-verify.mjs';
import { restPrimitives } from '../app/glb-read.mjs';
import { explainZeroNormals, interiorCounts, isPlaceholder, vehicleConfiguration, vehiclePaint, vehiclePieces, sizeInMetres, texturesFound, weaponFinish, weaponPieceSet, weaponPieces } from './model-checks.mjs';
import { parseGlb } from '../app/glb-animation.mjs';

// Positive and negative controls for the checks of glb-verify.mjs: each check must fail on a file that has the defect it looks for and pass on one that has not.
// A synthetic character is a list of parts; each part is one primitive with a material family (`skin` or `cloth`) and a triangle list.
const SKIN = 'ped body skin (PBR model 29)', CLOTH = 'ped clothing multi-UV layered fabric';

function quad(z, size = 0.2, flip = false) {
  const positions = [-size, -size, z, size, -size, z, size, size, z, -size, size, z];
  const indices = flip ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3];
  return { positions, indices };
}

// A flat n by n grid of small quads (1 cm cells at the default size): a garment is made of small triangles.
function grid(z, half = 0.3, n = 30) {
  const positions = [], indices = [];
  for (let y = 0; y <= n; y++) for (let x = 0; x <= n; x++) positions.push(-half + (2 * half * x) / n, -half + (2 * half * y) / n, z);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { const a = y * (n + 1) + x; indices.push(a, a + 1, a + n + 2, a, a + n + 2, a + n + 1); }
  return { positions, indices };
}

// A closed cube of half-size s, every face outward; with  the top face is left out.
function cube(s, open = false) {
  const positions = [-s, -s, -s, s, -s, -s, s, s, -s, -s, s, -s, -s, -s, s, s, -s, s, s, s, s, -s, s, s];
  const faces = [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [1, 2, 6], [1, 6, 5], [3, 0, 4], [3, 4, 7]];
  return { positions, indices: faces.slice(0, open ? 10 : 12).flat() };
}

function model(parts, { images = [], morphTargets = null } = {}) {
  const chunks = [];
  const views = [], accessors = [], meshes = [], nodes = [], materials = [];
  const add = (array, target) => {
    const bytes = Buffer.from(array.buffer, array.byteOffset, array.byteLength);
    const offset = chunks.reduce((sum, c) => sum + c.length, 0);
    chunks.push(bytes, Buffer.alloc((4 - bytes.length % 4) % 4));
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...(target ? { target } : {}) });
    return views.length - 1;
  };
  parts.forEach((part, i) => {
    const positions = new Float32Array(part.positions);
    const [lo, hi] = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
    for (let v = 0; v < positions.length / 3; v++) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], positions[v * 3 + k]); hi[k] = Math.max(hi[k], positions[v * 3 + k]); }
    const hasNaN = positions.some(value => Number.isNaN(value));
    accessors.push({ bufferView: add(positions, 34962), componentType: 5126, count: positions.length / 3, type: 'VEC3', ...(hasNaN ? {} : { min: lo, max: hi }) });
    const position = accessors.length - 1;
    accessors.push({ bufferView: add(new Uint32Array(part.indices), 34963), componentType: 5125, count: part.indices.length, type: 'SCALAR' });
    const indices = accessors.length - 1;
    materials.push({ name: part.name + '/shader', alphaMode: part.alpha ?? 'OPAQUE', extras: { classification: { family: part.family }, ...(part.extras ?? {}) }, pbrMetallicRoughness: part.texture === undefined ? {} : { baseColorTexture: { index: part.texture } } });
    const primitive = { attributes: { POSITION: position }, indices, material: i };
    for (const [attribute, values] of Object.entries({ COLOR_0: part.colors, _COLOR0: part.rawColors, NORMAL: part.normals })) {
      if (!values) continue;
      const width = attribute === 'NORMAL' ? 3 : 4;
      accessors.push({ bufferView: add(new Float32Array(values), 34962), componentType: 5126, count: values.length / width, type: width === 3 ? 'VEC3' : 'VEC4' });
      primitive.attributes[attribute] = accessors.length - 1;
    }
    if (part.targets) {
      primitive.targets = part.targets.map(target => {
        const sparse = { count: target.indices.length, indices: { bufferView: add(new Uint32Array(target.indices)), componentType: 5125 }, values: { bufferView: add(new Float32Array(target.values)) } };
        accessors.push({ componentType: 5126, count: positions.length / 3, type: 'VEC3', sparse });
        return { POSITION: accessors.length - 1 };
      });
    }
    meshes.push({ name: part.name + '/geom', primitives: [primitive], ...(part.targets ? { extras: { targetNames: part.targets.map((_, k) => 'face_' + String(k).padStart(3, '0') + '_key') } } : {}) });
    nodes.push({ name: part.name + '/geom', mesh: i });
  });
  const imageList = images.map(png => ({ bufferView: add(new Uint8Array(png)), mimeType: 'image/png' }));
  const json = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes, meshes, materials, accessors, bufferViews: views, buffers: [{ byteLength: chunks.reduce((s, c) => s + c.length, 0) }],
    ...(imageList.length ? { images: imageList, textures: imageList.map((_, source) => ({ source })) } : {}) };
  const bin = new Uint8Array(Buffer.concat(chunks));
  const packed = packGlb({ json, bin });
  return { bytes: packed, ...parseGlb(packed) };
}

const clean = () => model([{ name: 'body', family: SKIN, ...quad(0) }]);
const by = (checks, id) => checks.find(item => item.id === id);

test('the Khronos validator and the geometry checks pass a clean file', async () => {
  const file = clean();
  const report = await verifyGlb(file.bytes);
  assert.equal(report.checks.find(c => c.id === 'khronos-validator').pass, true, JSON.stringify(report.checks[0]));
  for (const item of geometryChecks(file)) assert.equal(item.pass, true, item.id);
});

test('a NaN position, an index past the end and wrong bounds are each caught', () => {
  const nan = model([{ name: 'body', family: SKIN, positions: [0, 0, 0, 1, NaN, 0, 1, 1, 0], indices: [0, 1, 2] }]);
  assert.equal(by(geometryChecks(nan), 'finite-positions').pass, false);
  const outOfRange = model([{ name: 'body', family: SKIN, positions: quad(0).positions, indices: [0, 1, 9] }]);
  assert.equal(by(geometryChecks(outOfRange), 'index-range').pass, false);
  const wrong = clean();
  wrong.json.accessors[0].max = [5, 5, 5];
  assert.equal(by(geometryChecks(wrong), 'accessor-bounds').pass, false);
  const degenerate = model([{ name: 'body', family: SKIN, positions: quad(0).positions, indices: [0, 1, 1, 0, 2, 2, 0, 3, 3, 1, 2, 2] }]);
  assert.equal(by(geometryChecks(degenerate), 'degenerate-triangles').pass, false);
});

test('a tint mask used as the colour texture is caught and a picture is not', () => {
  const side = 16;
  const mask = Buffer.alloc(side * side * 3), picture = Buffer.alloc(side * side * 3);
  for (let i = 0; i < side * side; i++) {
    mask[i * 3] = i % 2 ? 255 : 0; mask[i * 3 + 1] = (i * 7) % 256; mask[i * 3 + 2] = i % 3 ? 0 : 255;
    picture[i * 3] = 100 + (i % 40); picture[i * 3 + 1] = 90 + (i % 30); picture[i * 3 + 2] = 80 + (i % 20);
  }
  const withMask = model([{ name: 'ring', family: CLOTH, texture: 0, ...quad(0) }], { images: [encodePng(side, side, mask)] });
  assert.equal(by(textureChecks(withMask), 'no-raw-tint-mask-as-colour').pass, false);
  const withPicture = model([{ name: 'ring', family: CLOTH, texture: 0, ...quad(0) }], { images: [encodePng(side, side, picture)] });
  assert.equal(by(textureChecks(withPicture), 'no-raw-tint-mask-as-colour').pass, true);
});

test('a solid white colour texture is a plain colour and not a tint mask', () => {
  const side = 4;
  const white = Buffer.alloc(side * side * 4, 255);
  const plain = model([{ name: 'grenade', family: CLOTH, texture: 0, ...quad(0) }], { images: [encodePng(side, side, white, 4)] });
  assert.equal(by(textureChecks(plain), 'no-raw-tint-mask-as-colour').pass, true);
});

test('a garment that the decoder baked from its preset is a picture, a cream one too, and the same pixels without that record are a raw mask', () => {
  // Red, green and blue all around 228: red and blue are "at the ends" of their range as a mask's are, but the image is a picture of cream cloth.
  const side = 16;
  const cream = Buffer.alloc(side * side * 3);
  for (let i = 0; i < side * side; i++) { cream[i * 3] = 228 + (i % 4); cream[i * 3 + 1] = 226 + (i % 3); cream[i * 3 + 2] = 222 + (i % 5); }
  const part = extras => ({ name: 'tank top', family: CLOTH, texture: 0, ...(extras ? { extras } : {}), ...quad(0) });
  const baked = model([part({ ped_tint: { png: 'textures/ttpf/fabric_89735f4c_d319d469.png', preset: '89735f4c' } })], { images: [encodePng(side, side, cream)] });
  assert.equal(by(textureChecks(baked), 'no-raw-tint-mask-as-colour').pass, true);
  const raw = model([part(null)], { images: [encodePng(side, side, cream)] });
  assert.equal(by(textureChecks(raw), 'no-raw-tint-mask-as-colour').pass, false, 'a texture with these pixels and no baked record is a mask');
});

test('skin lying on an opaque covering garment is a coincident surface and a depth tie, and not once it is under the garment', () => {
  // 0.01 mm above the skin: closer than the viewer's depth step (0.03 mm for a model this size)
  const lying = model([{ name: 'body', family: SKIN, ...quad(0) }, { name: 'dress', family: CLOTH, ...quad(0.00001) }]);
  const covering = new Set(['dress']);
  assert.equal(coincidentSurfaces(lying.json, lying.bin, { covering }).pass, false);
  assert.equal(zFightPixels(lying.json, lying.bin, { covering }).pass, false, 'a depth tie in the z-buffer');
  const under = model([{ name: 'body', family: SKIN, ...quad(-0.02) }, { name: 'dress', family: CLOTH, ...quad(0.00001) }]);
  assert.equal(coincidentSurfaces(under.json, under.bin, { covering }).pass, true);
  assert.equal(zFightPixels(under.json, under.bin, { covering }).pass, true);
  // a part that does not hide skin (a necklace) is not cover, a see-through one does not hide it either
  assert.equal(coincidentSurfaces(lying.json, lying.bin, { covering: new Set() }).pass, true);
  const sheer = model([{ name: 'body', family: SKIN, ...quad(0) }, { name: 'dress', family: CLOTH, alpha: 'BLEND', ...quad(0.00001) }]);
  assert.equal(zFightPixels(sheer.json, sheer.bin, { covering }).pass, true);
});

test('the depth step is the viewer\'s: sphere radius, camera distance 3.18 R, near R / 150, 24 bits', () => {
  // a box of 2 m by 1 m by 1 m: radius = half the diagonal
  const body = model([{ name: 'body', family: SKIN, positions: [-1, -0.5, -0.5, 1, 0.5, 0.5, 1, 0.5, -0.5], indices: [0, 1, 2] }]);
  const { radius, resolution } = viewerDepthResolution(restPrimitives(body.json, body.bin));
  assert.ok(Math.abs(radius - Math.hypot(2, 1, 1) / 2) < 1e-9);
  const distance = Math.hypot(1.45, 0.85, 2.7) * radius, near = radius / 150;
  assert.ok(Math.abs(resolution - distance * distance / (near * 2 ** 24)) < 1e-12);
  assert.ok(resolution > 0.00005 && resolution < 0.0003, 'a standing-figure sized model resolves about a tenth of a millimetre: ' + resolution);
});

test('depth ties: a crossing line is not a tie area, two surfaces on each other are', () => {
  // the cloth crosses the skin at an angle: one line of pixels where the depths are equal
  const crossing = model([{ name: 'body', family: SKIN, ...quad(0, 0.3) }, { name: 'dress', family: CLOTH, positions: [-0.3, -0.3, -0.05, 0.3, -0.3, -0.05, 0.3, 0.3, 0.05, -0.3, 0.3, 0.05], indices: [0, 1, 2, 0, 2, 3] }]);
  const crossed = zFightPixels(crossing.json, crossing.bin, { covering: new Set(['dress']) });
  assert.equal(crossed.pass, true, JSON.stringify(crossed.detail));
  const lying = model([{ name: 'body', family: SKIN, ...quad(0, 0.3) }, { name: 'dress', family: CLOTH, ...quad(0.00001, 0.3) }]);
  const stacked = zFightPixels(lying.json, lying.bin, { covering: new Set(['dress']) });
  assert.equal(stacked.pass, false);
  assert.ok(stacked.detail.tiedAreas2x2 > 100);
});

test('skin dots: skin level with the cloth around it is a dot, skin in an opening of the garment and skin behind the cloth are not', () => {
  const covering = new Set(['dress']);
  const dress = { name: 'dress', family: CLOTH, ...grid(0) };
  const triangleAt = z => ({ name: 'body', family: SKIN, positions: [0, 0, z, 0.012, 0, z, 0, 0.012, z], indices: [0, 1, 2] });
  const poking = model([dress, triangleAt(0.002)]);
  assert.equal(skinDots(poking.json, poking.bin, { covering }).pass, false, 'skin 2 mm in front of the cloth, all around it');
  const opening = model([dress, triangleAt(0.02)]);
  const seen = skinDots(opening.json, opening.bin, { covering });
  assert.equal(seen.pass, true, 'skin 20 mm in front of the cloth is an opening, not a dot');
  assert.ok(seen.detail.smallOpeningsInformational > 0);
  const behind = model([dress, triangleAt(-0.02)]);
  assert.equal(skinDots(behind.json, behind.bin, { covering }).pass, true, 'skin behind the cloth is not seen');
  const bare = model([{ name: 'body', family: SKIN, ...grid(0) }]);
  assert.equal(skinDots(bare.json, bare.bin, { covering }).pass, true, 'a big area of skin is not a dot');
});

test('a back face as the nearest surface is counted as see-through', () => {
  const closed = model([{ name: 'body', family: SKIN, ...cube(0.2) }]);
  const holed = model([{ name: 'body', family: SKIN, ...cube(0.2, true) }]);
  assert.equal(seeThroughPixels(closed.json, closed.bin).total, 0, 'a closed body shows only its outside');
  assert.ok(seeThroughPixels(holed.json, holed.bin).total > 0, 'a hole shows the inside');
});

test('skin that pokes through a garment in a small island is reported as a speck', () => {
  // a big garment quad and a tiny skin triangle in front of it, close to it
  const speck = model([{ name: 'dress', family: CLOTH, ...grid(0) }, { name: 'body', family: SKIN, positions: [0, 0, 0.004, 0.01, 0, 0.004, 0, 0.01, 0.004], indices: [0, 1, 2] }]);
  assert.equal(skinSpeckCheck(speck.json, speck.bin).pass, false);
  const bare = model([{ name: 'dress', family: CLOTH, ...grid(0) }, { name: 'body', family: SKIN, positions: [0, 0, 0.004, 0.5, 0, 0.004, 0, 0.5, 0.004], indices: [0, 1, 2] }]);
  assert.equal(skinSpeckCheck(bare.json, bare.bin).pass, true, 'a large exposed area is not a speck');
});

test('morph targets: a sparse index out of range and a key that moves nothing are caught', () => {
  const good = model([{ name: 'head', family: SKIN, ...quad(0), targets: [{ indices: [0, 1], values: [0, 0, 0.01, 0, 0, 0.01] }] }]);
  assert.equal(by(morphChecks(good), 'morph-targets-valid').pass, true, JSON.stringify(by(morphChecks(good), 'morph-targets-valid')));
  const bad = model([{ name: 'head', family: SKIN, ...quad(0), targets: [{ indices: [0, 99], values: [0, 0, 0.01, 0, 0, 0.01] }] }]);
  assert.equal(by(morphChecks(bad), 'morph-targets-valid').pass, false);
  const still = model([{ name: 'head', family: SKIN, ...quad(0), targets: [{ indices: [0], values: [0, 0, 0] }] }]);
  assert.equal(by(morphChecks(still), 'morph-targets-valid').pass, false);
  const huge = model([{ name: 'head', family: SKIN, ...quad(0), targets: [{ indices: [0], values: [0, 0, 5] }] }]);
  assert.equal(by(morphChecks(huge), 'morph-targets-valid').pass, false);
});

// ----- weapons and interiors (scripts/model-checks.mjs) -----
// A synthetic weapon: two pieces, each a quad (two triangles) with a layered-material preset, vertex colours and the raw vertex colour whose green byte / 4 is the sub-material.
function weapon({ colour = [0.5, 0.5, 0.5], textures = [{ status: 'ok', param_name: 'speculartex' }], size = 0.4 } = {}) {
  const four = value => [0, 1, 2, 3].flatMap(() => value);
  const part = (name, z) => ({ name, family: CLOTH, ...quad(z, size / 2), colors: four([...colour, 1]), rawColors: four([0, 32 / 255, 0, 1]), extras: { weapon_preset: { mode: 'vertex_submaterial', preset: 'aaaa0001' }, textures } });
  const { json, bin } = model([part('w_x_01_barrel_01', 0), part('w_x_01_stock_01', 0.01)]);
  return { json, bin };
}
const PRESETS = { aaaa0001: [['808080ff', '', '', '']] };

test('weapon pieces: the triangles the decoder reports are the ones in the file', () => {
  const { json } = weapon();
  assert.equal(weaponPieces(json, [{ name: 'w_x_01_barrel_01', triangles: 2 }, { name: 'w_x_01_stock_01', triangles: 2 }]).pass, true);
  assert.equal(weaponPieces(json, [{ name: 'w_x_01_barrel_01', triangles: 3 }, { name: 'w_x_01_stock_01', triangles: 2 }]).pass, false, 'a piece with another count');
  assert.equal(weaponPieces(json, [{ name: 'w_x_01_barrel_01', triangles: 2 }]).pass, false, 'a piece that is in the file and not reported');
  assert.equal(weaponPieces(json, [{ name: 'w_x_01_scope_01', triangles: 2 }, { name: 'w_x_01_stock_01', triangles: 2 }]).pass, false, 'a reported piece that is not in the file');
});

test('weapon finish: the vertex colours are the preset colour of the sub-material, not another', () => {
  const grey = weapon({ colour: [0.2158605, 0.2158605, 0.2158605] }); // sRGB 128
  assert.equal(weaponFinish(grey, PRESETS).pass, true, JSON.stringify(weaponFinish(grey, PRESETS).detail));
  // 8-bit linear: sRGB 28, 12, 7 is 0.0116, 0.0037, 0.0021 in linear light and is stored as 3/255, 1/255, 1/255
  const dark = weapon({ colour: [3 / 255, 1 / 255, 1 / 255] });
  assert.equal(weaponFinish(dark, { aaaa0001: [['1c0c07ff', '', '', '']] }).pass, true, 'a dark colour at the 8-bit step');
  assert.equal(weaponFinish(dark, { aaaa0001: [['3c3c3cff', '', '', '']] }).pass, false, 'another dark colour');
  const red = weapon({ colour: [0.8, 0.1, 0.1] });
  assert.equal(weaponFinish(red, PRESETS).pass, false);
  assert.equal(weaponFinish(grey, {}).pass, false, 'nothing to compare is not a pass');
  const bare = weapon();
  for (const material of bare.json.materials) delete material.extras.weapon_preset;
  assert.equal(weaponFinish(bare, {}).pass, true, 'a weapon with no layered-material finish has nothing to follow');
});

test('weapon piece set: the default parts, a preset, and what was asked for or left out', () => {
  const info = { parts_by_slot: { barrel: [{ name: 'w_x_01_barrel_01', default: true }, { name: 'w_x_01_barrel_02', default: false }], stock: [{ name: 'w_x_01_stock_01', default: true }] }, presets: [{ index: 0, parts: [{ part: 'w_x_01_barrel_02' }, { part: 'w_x_01_stock_01' }] }] };
  const piece = name => ({ name, triangles: 2 });
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_01'), piece('w_x_01_stock_01')], info).pass, true);
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_01')], info).pass, false, 'a default part is missing');
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_02'), piece('w_x_01_stock_01')], info, { preset: 0 }).pass, true);
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_01'), piece('w_x_01_stock_01')], info, { preset: 0 }).pass, false, 'the preset names the second barrel');
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_02'), piece('w_x_01_stock_01')], info, { withParts: ['w_x_01_barrel_02'] }).pass, true, 'a part in an occupied slot replaces the default');
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_01'), piece('w_x_01_stock_01')], info, { withParts: ['w_x_01_barrel_02'] }).pass, false, 'the part that was asked for is not fitted');
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_01')], info, { unmounted: ['w_x_01_stock_01'] }).pass, true, 'the decoder reports the stock as unmounted');
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_01')], info, { unmounted: ['w_x_01_barrel_02'] }).pass, false, 'the stock is missing and not reported unmounted');
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_01')], info, { without: ['stock'] }).pass, true);
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_01'), piece('w_x_01_stock_01')], info, { without: ['stock'] }).pass, false, 'a slot that was left out is still filled');
  assert.equal(weaponPieceSet([piece('w_x_01_barrel_01')], info, { without: ['barrel_02'] }).pass, false, 'the default stock is missing and was not left out');
});

test('textures that a material lists were found, and the size is in metres', () => {
  assert.equal(texturesFound(weapon().json).pass, true);
  assert.equal(texturesFound(weapon({ textures: [{ status: 'ok' }, { status: 'not in any ttpf store', hash64: '5d7a3a87cc19967d', param_name: 'materialid' }] }).json).pass, true, 'the engine default texture is in no pool');
  assert.equal(texturesFound(weapon({ textures: [{ status: 'not in any ttpf store', hash64: '0123456789abcdef', param_name: 'bumptex' }] }).json).pass, false, 'another texture that no pool holds');
  assert.equal(texturesFound(weapon({ textures: [{ status: 'ok (embedded in the model)', hash64: '584f3a883128c1a4', param_name: 'tintpalettetex' }] }).json).pass, true, 'a palette written into the model');
  assert.equal(texturesFound(weapon({ textures: [{ status: 'missing', param_name: 'bumptex' }] }).json).pass, false);
  assert.equal(texturesFound(weapon({ textures: [] }).json).pass, false, 'no textures at all is not found either');
  assert.equal(sizeInMetres(weapon({ size: 0.6 }).json, 0.01, 2.5, 'x').pass, true);
  assert.equal(sizeInMetres(weapon({ size: 0.002 }).json, 0.01, 2.5, 'x').pass, false, 'a weapon of 4 mm');
  assert.equal(sizeInMetres(weapon({ size: 900 }).json, 0.01, 2.5, 'x').pass, false, 'a weapon in millimetres');
});

test('a model of one triangle is a placeholder drawable and a weapon is not', () => {
  const placeholder = model([{ name: 'w_at_frontgrip_00', family: CLOTH, positions: [0, 0, 0, 0.003, 0, 0, 0, 0, 0.002], indices: [0, 1, 2] }]);
  assert.equal(isPlaceholder(placeholder.json), true);
  assert.equal(isPlaceholder(weapon().json), false);
});

test('a zero normal that the decoder could not rebuild is explained, a bad normal or another validator error is not', () => {
  const quadWith = normals => model([{ name: 'w_x_01_pump_01', family: CLOTH, ...quad(0), normals }]);
  const unit = [0, 0, 1];
  const fail = first => ({ id: 'khronos-validator', pass: false, detail: { errors: first.length, first } });
  const nonUnit = ['ACCESSOR_VECTOR3_NON_UNIT /meshes/0/primitives/0/attributes/NORMAL'];
  const withZero = quadWith([...unit, ...unit, ...unit, 0, 0, 0]);
  assert.equal(explainZeroNormals(fail(nonUnit), withZero).pass, true, 'one zero normal');
  assert.equal(explainZeroNormals(fail(nonUnit), quadWith([...unit, ...unit, ...unit, 0, 0, 0.5])).pass, false, 'a normal of length one half is a defect');
  assert.equal(explainZeroNormals(fail(['MESH_PRIMITIVE_INDICES_ACCESSOR_INVALID_FORMAT /meshes/0']), withZero).pass, false, 'another validator error');
  assert.equal(explainZeroNormals(fail(nonUnit), quadWith([...unit, ...unit, ...unit, ...unit])).pass, false, 'no zero normal in the file: nothing explains it');
});

// A synthetic interior: a root with two props (one mesh shared by both, one of its own), an optional entity-set group with one more prop, and a Portals group with one quad.
function interior() {
  const file = model([{ name: 'shell', family: CLOTH, ...quad(0) }, { name: 'chair', family: CLOTH, ...quad(1) }, { name: 'portal', family: CLOTH, ...quad(2) }]);
  const { json } = file;
  // nodes: 0 shell (mesh 0), 1 chair (mesh 1), 2 chair again (mesh 1), 3 EntitySet_a group with child 4 (mesh 1), 5 Portals group with child 6 (mesh 2)
  json.nodes = [{ name: 'shell_0', mesh: 0 }, { name: 'chair_1', mesh: 1 }, { name: 'chair_2', mesh: 1 }, { name: 'EntitySet_a', children: [4] }, { name: 'chair_3', mesh: 1 }, { name: 'Portals', children: [6] }, { name: 'portal_0', mesh: 2 }];
  json.scenes = [{ nodes: [0, 1, 2, 3, 5] }];
  return file;
}
const REPORT = { placed_instances: 4, mesh_variants: 2, total_entities: 6, skipped_by_room_filter: 1, skipped_proxies: { a: 1 }, skipped_entity_sets: {}, portals_exported: 1, probes_exported: 0, collision_triangles: 0 };

test('interior counts: the props, shared meshes, skipped entities and layers are the ones the decoder reports', () => {
  const { json } = interior();
  assert.equal(interiorCounts(json, REPORT).pass, true, JSON.stringify(interiorCounts(json, REPORT).detail));
  assert.equal(interiorCounts(json, { ...REPORT, placed_instances: 5 }).pass, false, 'a prop that is not in the file');
  assert.equal(interiorCounts(json, { ...REPORT, mesh_variants: 3 }).pass, false, 'another number of shared meshes');
  assert.equal(interiorCounts(json, { ...REPORT, skipped_by_room_filter: 0 }).pass, false, 'entities that do not add up');
  assert.equal(interiorCounts(json, { ...REPORT, portals_exported: 2 }).pass, false, 'another number of portals');
});

test('vehicle pieces add up to the file and sit on bones of its skeleton, and the configuration and colour are the one asked for', () => {
  const file = model([{ name: 'car_hi', family: CLOTH, ...quad(0) }, { name: 'rim_hi@wheel_lf', family: CLOTH, ...quad(1) }]);
  const { json } = file;
  json.nodes.push({ name: 'wheel_lf' });
  json.skins = [{ joints: [json.nodes.length - 1] }];
  const pieces = [{ name: 'car_hi', triangles: 2 }, { name: 'rim_hi@wheel_lf', triangles: 2 }];
  assert.equal(vehiclePieces(json, pieces).pass, true);
  assert.equal(vehiclePieces(json, [{ name: 'car_hi', triangles: 2 }, { name: 'rim_hi@wheel_lf', triangles: 3 }]).pass, false, 'another number of triangles');
  assert.equal(vehiclePieces(json, [{ name: 'car_hi', triangles: 2 }, { name: 'rim_hi@wheel_xx', triangles: 2 }]).pass, false, 'a piece on a bone that the skeleton does not have');
  json.scenes[0].extras = { configuration: 2, colour: { rgb: '#100202' } };
  const configurations = [{ config: 0, colour: '#ffffff' }, { config: 2, colour: '#100202' }];
  assert.equal(vehicleConfiguration(json, 2, configurations).pass, true);
  assert.equal(vehicleConfiguration(json, 0, configurations).pass, false, 'the file holds configuration 2');
  json.scenes[0].extras.colour.rgb = '#abcdef';
  assert.equal(vehicleConfiguration(json, 2, configurations).pass, false, 'another body colour');
});

test('a vehicle paint that was asked for is the one applied, and the finish is the one in the file', () => {
  const { json } = model([{ name: 'car_hi', family: CLOTH, ...quad(0) }]);
  json.scenes[0].extras = { paint_finish: 'matte' };
  const report = { paint_override: true, paint: [1, 0.0331, 0] };
  assert.equal(vehiclePaint(json, report, { paint: 'ff3300', finish: 'matte' }).pass, true, JSON.stringify(vehiclePaint(json, report, { paint: 'ff3300', finish: 'matte' }).detail));
  assert.equal(vehiclePaint(json, { ...report, paint_override: false }, { paint: 'ff3300' }).pass, false, 'not overridden');
  assert.equal(vehiclePaint(json, { ...report, paint: [0.5, 0.0331, 0] }, { paint: 'ff3300' }).pass, false, 'another paint');
  assert.equal(vehiclePaint(json, report, { finish: 'gloss' }).pass, false, 'another finish');
});
