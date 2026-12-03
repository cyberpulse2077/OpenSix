// node scripts/inspect-garment-parts.mjs <model.glb> <garment name regex> [x0 y0 z0 x1 y1 z1]
// Where does a patch of colour on a garment come from? A ped garment mesh stores, in the green byte of each vertex's raw colour (_COLOR0), the number of the
// sub-material that the vertex belongs to (byte / 4, 0 to 7); the garment's colour preset lists a colour for each sub-material, and its tint-mask layers paint
// over them. This script lists, per part number, the triangles, where they are, the preset's colour and the mean colour of the baked texture under them. With
// a box (model space, metres) it lists which parts the triangles inside it belong to: a patch that belongs to one part of the mesh is in the game's mesh data.
import { readFileSync } from 'node:fs';
import { parseGlb } from '../app/glb-animation.mjs';
import { readAccessor } from '../app/glb-read.mjs';
import { decodePng } from '../app/ped-finish.mjs';

const [file, pattern, ...box] = process.argv.slice(2);
if (!file || !pattern) { console.error('usage: inspect-garment-parts.mjs <model.glb> <regex> [x0 y0 z0 x1 y1 z1]'); process.exit(2); }
const { json, bin } = parseGlb(new Uint8Array(readFileSync(file)));
const re = new RegExp(pattern, 'i');
const bounds = box.length === 6 ? box.map(Number) : null;

for (const node of json.nodes) {
  if (node.mesh === undefined || !re.test(node.name ?? '')) continue;
  json.meshes[node.mesh].primitives.forEach((primitive, index) => {
    const material = json.materials[primitive.material];
    const texture = material.pbrMetallicRoughness?.baseColorTexture;
    const fabric = material.extras?.ped_tint;
    const preset = fabric?.preset_colours ?? [];
    const position = readAccessor(json, bin, primitive.attributes.POSITION).data;
    const colour = primitive.attributes._COLOR0 === undefined ? null : readAccessor(json, bin, primitive.attributes._COLOR0).data;
    const uv = readAccessor(json, bin, primitive.attributes['TEXCOORD_' + (texture?.texCoord ?? 0)]).data;
    const indices = readAccessor(json, bin, primitive.indices).data;
    let image = null;
    if (texture) {
      const view = json.bufferViews[json.images[json.textures[texture.index].source].bufferView];
      image = decodePng(Buffer.from(bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength)));
    }
    const texel = (u, v) => {
      const x = Math.min(image.width - 1, Math.floor((((u % 1) + 1) % 1) * image.width)), y = Math.min(image.height - 1, Math.floor((((v % 1) + 1) % 1) * image.height));
      const at = (y * image.width + x) * image.channels;
      return [image.data[at], image.data[at + 1], image.data[at + 2]];
    };
    const parts = new Map();
    const inside = new Map();
    for (let t = 0; t + 2 < indices.length; t += 3) {
      const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
      const part = colour ? (Math.round(colour[a * 4 + 1] * 255) >> 2) & 7 : -1;
      const centre = [0, 1, 2].map(k => (position[a * 3 + k] + position[b * 3 + k] + position[c * 3 + k]) / 3);
      const entry = parts.get(part) ?? parts.set(part, { triangles: 0, lo: [Infinity, Infinity, Infinity], hi: [-Infinity, -Infinity, -Infinity], sum: [0, 0, 0] }).get(part);
      entry.triangles++;
      centre.forEach((value, k) => { entry.lo[k] = Math.min(entry.lo[k], value); entry.hi[k] = Math.max(entry.hi[k], value); });
      if (image) { const rgb = texel((uv[a * 2] + uv[b * 2] + uv[c * 2]) / 3, (uv[a * 2 + 1] + uv[b * 2 + 1] + uv[c * 2 + 1]) / 3); rgb.forEach((value, k) => { entry.sum[k] += value; }); }
      if (bounds && centre.every((value, k) => value >= bounds[k] && value <= bounds[k + 3])) inside.set(part, (inside.get(part) ?? 0) + 1);
    }
    console.log(node.name + ' primitive ' + index + '  material ' + material.name + '  preset ' + (fabric?.preset ?? 'none') + '  texture ' + (image ? image.width + 'x' + image.height : 'none'));
    for (const [part, entry] of [...parts].sort((x, y) => x[0] - y[0])) {
      const mean = image ? entry.sum.map(value => Math.round(value / entry.triangles)) : null;
      console.log('  part ' + part + '  triangles ' + String(entry.triangles).padStart(5) + '  preset colour ' + JSON.stringify(preset[part] ?? null) + '  mean baked colour ' + JSON.stringify(mean) + '  from ' + entry.lo.map(v => v.toFixed(2)).join(',') + ' to ' + entry.hi.map(v => v.toFixed(2)).join(','));
    }
    if (bounds) console.log('  triangles inside the box by part: ' + JSON.stringify([...inside].sort((x, y) => x[0] - y[0])));
  });
}
