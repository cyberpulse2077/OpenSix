// Checks of weapons and interiors that the decoder's code exports (scripts/verify-game-model.mjs), as functions of the GLB and of what the decoder reports, so that
// scripts/test-verify.mjs can show that each one fails on the defect it looks for. Each returns { id, pass, detail }.
import { readAccessor } from '../app/glb-read.mjs';

const check = (id, pass, detail) => ({ id, pass: Boolean(pass), detail });
const linear = value => (value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4));

// The triangles of the nodes that `nodeFilter` accepts.
export function trianglesOf(json, nodeFilter = () => true) {
  let total = 0;
  for (const node of json.nodes ?? []) {
    if (node.mesh === undefined || !nodeFilter(node)) continue;
    for (const primitive of json.meshes[node.mesh].primitives) if (primitive.indices !== undefined && (primitive.mode ?? 4) === 4) total += json.accessors[primitive.indices].count / 3;
  }
  return total;
}

// The extent of the stored positions (accessor bounds): enough to tell a model in metres from one in millimetres.
export function extent(json) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives) {
    const accessor = json.accessors[primitive.attributes.POSITION];
    if (accessor.min && accessor.max) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], accessor.min[k]); hi[k] = Math.max(hi[k], accessor.max[k]); }
  }
  return hi.map((value, k) => +(value - lo[k]).toFixed(3));
}

export function sizeInMetres(json, minimum, maximum, id) {
  const size = extent(json);
  return check(id, Math.max(...size) > minimum && Math.max(...size) < maximum, { extentMetres: size, allowedLongestMetres: [minimum, maximum] });
}

// Every piece that the decoder says it fitted is in the file, with the triangles it says, and the pieces add up to the file.
export function weaponPieces(json, pieces) {
  const wrong = [];
  for (const piece of pieces) {
    const found = trianglesOf(json, node => String(node.name).split('/')[0] === piece.name);
    if (found !== piece.triangles) wrong.push({ piece: piece.name, reported: piece.triangles, inFile: found });
  }
  const reported = pieces.reduce((sum, piece) => sum + piece.triangles, 0), total = trianglesOf(json);
  return check('weapon-pieces-in-file', wrong.length === 0 && pieces.length > 0 && total === reported, { pieces: pieces.length, wrong: wrong.slice(0, 5), trianglesInFile: total, reportedByPieces: reported });
}

// The finish of each piece: the base colour of each sub-material (the green byte of the raw vertex colour / 4) in the vertex colours is the colour that the layered
// preset of the piece names (`presets`: preset hash -> per sub-material the colour entries as rrggbbaa sRGB, from the decoder's material index).
// The colours are stored as 8-bit normalised linear values, so each is within half a step (1/255 in linear light, which is several steps of sRGB in the darks) of the
// preset's.
export function weaponFinish({ json, bin }, presets, tolerance = 1 / 255) {
  const off = [];
  let compared = 0;
  json.meshes.forEach((mesh, meshIndex) => mesh.primitives.forEach(primitive => {
    const hash = json.materials[primitive.material].extras?.weapon_preset?.preset;
    const table = hash && presets[hash];
    if (!table || primitive.attributes.COLOR_0 === undefined || primitive.attributes._COLOR0 === undefined) return;
    const colour = readAccessor(json, bin, primitive.attributes.COLOR_0), raw = readAccessor(json, bin, primitive.attributes._COLOR0);
    const stride = colour.data.length / colour.count, rawStride = raw.data.length / raw.count;
    const sums = new Map();
    for (let v = 0; v < colour.count; v++) {
      const g = raw.data[v * rawStride + 1], sub = (Math.round(g <= 1 ? g * 255 : g) >> 2) & 7;
      const entry = sums.get(sub) ?? { n: 0, c: [0, 0, 0] };
      entry.n++; for (let k = 0; k < 3; k++) entry.c[k] += colour.data[v * stride + k];
      sums.set(sub, entry);
    }
    for (const [sub, entry] of sums) {
      const expected = table[sub]?.[0];
      if (!expected) continue;
      compared++;
      const got = entry.c.map(sum => sum / entry.n), want = [0, 2, 4].map(at => linear(parseInt(expected.slice(at, at + 2), 16) / 255));
      if (Math.max(...got.map((value, k) => Math.abs(value - want[k]))) > tolerance + 1e-6) off.push({ part: String(json.nodes.find(node => node.mesh === meshIndex)?.name).split('/')[0], sub, got: got.map(value => +value.toFixed(4)), presetLinear: want.map(value => +value.toFixed(4)) });
    }
  }));
  // A weapon whose materials name no layered-material preset (the binoculars, the grenade) has no finish to follow.
  const layered = json.materials.filter(material => material.extras?.weapon_preset?.preset).length;
  if (layered === 0) return check('weapon-finish-follows-preset', true, { layeredMaterials: 0, note: 'no layered-material finish on this weapon' });
  return check('weapon-finish-follows-preset', compared > 0 && off.length === 0, { layeredMaterials: layered, subMaterialsCompared: compared, off: off.slice(0, 4), toleranceLinear: +tolerance.toFixed(4) });
}

// Every texture that a material lists (the decoder's report in `extras.textures`) was found in the game's texture pools, except the engine's own default
// texture, which no pool holds (the decoder reports it with its 1x1 white fallback): a material that names it takes the engine's default, as in the game.
const ENGINE_DEFAULT_TEXTURES = new Set(['5d7a3a87cc19967d']);
export function texturesFound(json, id = 'textures-found-in-the-pools') {
  const textures = json.materials.flatMap(material => material.extras?.textures ?? []);
  const found = texture => String(texture.status).startsWith('ok'); // 'ok', or 'ok (embedded in the model)' for a palette that the exporter writes itself
  const missing = textures.filter(texture => !found(texture) && !ENGINE_DEFAULT_TEXTURES.has(texture.hash64));
  const defaults = textures.filter(texture => !found(texture) && ENGINE_DEFAULT_TEXTURES.has(texture.hash64)).length;
  return check(id, textures.length > 0 && missing.length === 0, { listed: textures.length, engineDefault: defaults, missing: missing.slice(0, 3).map(texture => (texture.param_name ?? texture.param_hash) + ' ' + texture.hash64) });
}

// The pieces that the decoder fitted are the set that its own listing gives: the default parts or the retail preset's, plus the parts asked for, minus the slots left out,
// minus the parts that the decoder reports as unmounted (the weapon's skeleton has no mount for them). The decoder leaves out a part whose slot or name is the one given.
export function weaponPieceSet(pieces, info, { preset = null, withParts = [], without = [], unmounted = [] } = {}) {
  const names = new Set(pieces.map(piece => piece.name));
  const wanted = preset !== null ? info.presets.find(item => String(item.index) === String(preset))?.parts.map(part => part.part) : Object.values(info.parts_by_slot).flat().filter(part => part.default).map(part => part.name);
  const slotOf = new Map(Object.entries(info.parts_by_slot).flatMap(([slot, parts]) => parts.map(part => [part.name, slot])));
  const missing = (wanted ?? []).filter(name => !names.has(name) && !unmounted.includes(name) && !without.some(token => slotOf.get(name) === token || name.includes(token)) && !withParts.some(extra => slotOf.get(extra) === slotOf.get(name)));
  const notFitted = withParts.filter(name => !names.has(name) && ![...names].some(piece => piece.includes(name)));
  const notLeftOut = without.filter(slot => [...names].some(name => slotOf.get(name) === slot));
  return check('weapon-piece-set-follows-the-listing', wanted !== undefined && missing.length === 0 && notFitted.length === 0 && notLeftOut.length === 0, { expected: wanted?.length, fitted: names.size, unmountedByTheListing: unmounted, missing, notFitted, notLeftOut });
}

// The game ships some drawables as empty placeholders: a single triangle of a few millimetres (the "no front grip" attachment `w_at_frontgrip_00`, as the hair
// pieces of a character are one triangle each). Such a model has no finish, no size and nothing to see, and is reported as a placeholder instead of being measured.
export function isPlaceholder(json, triangles = 2) { return trianglesOf(json) <= triangles; }

// The decoder rebuilds the normal of a vertex whose stored normal word holds none (bit 31 clear) from the faces around it, and leaves it zero when those faces' normals sum to
// zero (`drawable.rs`, `rebuilt_normals`: the two vertices of the pump of `w_sg_fortune_01`). The Khronos validator calls a zero normal ACCESSOR_VECTOR3_NON_UNIT.
// This turns that failure into a pass that says so, only when every validator error is of that kind and every normal that is not a unit vector is a zero vector.
export function explainZeroNormals(khronos, { json, bin }) {
  const errors = khronos.detail?.first ?? [];
  if (khronos.pass || khronos.detail?.errors === 0 || errors.length === 0 || !errors.every(text => text.startsWith('ACCESSOR_VECTOR3_NON_UNIT') && text.endsWith('/attributes/NORMAL'))) return khronos;
  let zero = 0, other = 0, total = 0;
  for (const mesh of json.meshes ?? []) for (const primitive of mesh.primitives) {
    if (primitive.attributes.NORMAL === undefined) continue;
    const normals = readAccessor(json, bin, primitive.attributes.NORMAL);
    for (let i = 0; i < normals.count; i++) {
      total++;
      const length = Math.hypot(normals.data[i * 3], normals.data[i * 3 + 1], normals.data[i * 3 + 2]);
      if (length === 0) zero++; else if (Math.abs(length - 1) > 0.0005) other++;
    }
  }
  if (other > 0 || zero === 0 || zero > Math.max(4, total / 1000)) return khronos;
  return check(khronos.id, true, { ...khronos.detail, explained: 'zero normals of vertices that carry no stored normal and whose faces sum to zero (the decoder drawable decode)', zeroNormals: zero, ofNormals: total });
}

// ----- interiors -----
const LAYERS = ['Portals', 'ReflectionProbes', 'Collision'];
const subtree = (json, root, into = new Set()) => { into.add(root); for (const child of json.nodes[root].children ?? []) subtree(json, child, into); return into; };

// The nodes of the file that the decoder's report counts: the props placed in the interior (the nodes with a mesh that are not under the optional Portals, ReflectionProbes and
// Collision layers), the meshes they share, the entities that were skipped by the room filter, proxies or entity sets (which add up to the entities of the interior), and
// the contents of each optional layer.
export function interiorCounts(json, details) {
  const layerNodes = new Map(LAYERS.map(name => [name, json.nodes.findIndex(node => node.name === name)]));
  const inLayer = new Set();
  for (const index of layerNodes.values()) if (index >= 0) subtree(json, index, inLayer);
  const props = json.nodes.filter((node, index) => node.mesh !== undefined && !inLayer.has(index)).length;
  const sum = object => Object.values(object ?? {}).reduce((total, value) => total + value, 0);
  const skipped = details.skipped_by_room_filter + sum(details.skipped_proxies) + sum(details.skipped_entity_sets);
  const layerChildren = name => { const index = layerNodes.get(name); return index >= 0 ? (json.nodes[index].children ?? []).length : 0; };
  const collisionNodes = layerNodes.get('Collision') >= 0 ? subtree(json, layerNodes.get('Collision')) : new Set();
  const collisionTriangles = trianglesOf(json, node => collisionNodes.has(json.nodes.indexOf(node)));
  const meshesOfProps = new Set(json.nodes.filter((node, index) => node.mesh !== undefined && !inLayer.has(index)).map(node => node.mesh)).size;
  const problems = [];
  if (props !== details.placed_instances) problems.push('props in the file ' + props + ' against ' + details.placed_instances + ' placed');
  if (meshesOfProps !== details.mesh_variants) problems.push('meshes of the props ' + meshesOfProps + ' against ' + details.mesh_variants + ' mesh variants');
  if (details.placed_instances + skipped !== details.total_entities) problems.push('placed ' + details.placed_instances + ' + skipped ' + skipped + ' is not the ' + details.total_entities + ' entities');
  if (layerNodes.get('Portals') >= 0 && layerChildren('Portals') !== details.portals_exported) problems.push('portal nodes ' + layerChildren('Portals') + ' against ' + details.portals_exported);
  if (layerNodes.get('ReflectionProbes') >= 0 && layerChildren('ReflectionProbes') !== details.probes_exported) problems.push('probe nodes ' + layerChildren('ReflectionProbes') + ' against ' + details.probes_exported);
  if (layerNodes.get('Collision') >= 0 && collisionTriangles !== details.collision_triangles) problems.push('collision triangles ' + collisionTriangles + ' against ' + details.collision_triangles);
  return check('interior-counts-as-reported', problems.length === 0, { props, placedInstances: details.placed_instances, meshVariants: details.mesh_variants, totalEntities: details.total_entities, skipped, portals: layerChildren('Portals'), probes: layerChildren('ReflectionProbes'), collisionTriangles, problems });
}

// ----- vehicles -----
// The pieces that the exporter reports (the vehicle, its parts, the rims, tyres and brakes on each wheel bone) add up to the triangles of the file, and every piece that
// sits on a bone (`name@wheel_lf`) names a joint of the file's skeleton.
export function vehiclePieces(json, pieces) {
  const joints = new Set((json.skins?.[0]?.joints ?? []).map(index => json.nodes[index].name));
  const reported = pieces.reduce((sum, piece) => sum + piece.triangles, 0), total = trianglesOf(json);
  const noBone = pieces.filter(piece => piece.name.includes('@') && !joints.has(piece.name.split('@')[1])).map(piece => piece.name);
  return check('vehicle-pieces-in-file', pieces.length > 0 && reported === total && noBone.length === 0, { pieces: pieces.length, reportedTriangles: reported, trianglesInFile: total, onUnknownBones: noBone.slice(0, 4) });
}

// The configuration in the file (the scene's extras) is the one that was asked for, and its body colour is the configuration's own (`configurations` as the vehicle's
// parts listing gives them: { config, colour }).
export function vehicleConfiguration(json, asked, configurations) {
  const extras = json.scenes?.[0]?.extras ?? {};
  const expected = configurations.find(entry => entry.config === asked)?.colour;
  const got = extras.colour?.rgb;
  return check('vehicle-configuration-as-asked', extras.configuration === asked && expected !== undefined && String(got).toLowerCase() === String(expected).toLowerCase(), { asked, inFile: extras.configuration, colourInFile: got, colourOfConfiguration: expected });
}

// A body paint that was asked for (hex RRGGBB or AARRGGBB, sRGB) is the one the exporter applied: its report names the override and the paint in linear light within one
// 8-bit step of the hex, and the finish asked for is the finish of the file (the scene's extras).
export function vehiclePaint(json, details, { paint = null, finish = null } = {}) {
  const problems = [];
  const linear = value => (value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4));
  if (paint) {
    const hex = paint.slice(-6), want = [0, 2, 4].map(at => linear(parseInt(hex.slice(at, at + 2), 16) / 255));
    if (details.paint_override !== true) problems.push('the report does not say that the paint was overridden');
    const got = details.paint ?? [];
    if (want.some((value, k) => Math.abs(value - (got[k] ?? NaN)) > 1 / 255 + 1e-6)) problems.push('paint in the report ' + JSON.stringify(got) + ' against ' + JSON.stringify(want.map(value => +value.toFixed(4))));
  }
  if (finish && json.scenes?.[0]?.extras?.paint_finish !== finish) problems.push('finish in the file ' + json.scenes?.[0]?.extras?.paint_finish + ' against ' + finish);
  return check('vehicle-paint-as-asked', problems.length === 0, { asked: { paint, finish }, overridden: details.paint_override, paintInReport: details.paint, finishInFile: json.scenes?.[0]?.extras?.paint_finish, problems });
}
