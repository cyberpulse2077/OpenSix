// node scripts/verify-character.mjs <character>... [--look n] [--keep folder] [--baseline] [--render] [--glb file]
// Exports each character with the decoder's code (the preview worker) and runs the deterministic checks of glb-verify.mjs on the GLB; exit code 1 when a check fails.
// Needs the game folder (OPENSIX_GAME_DIR) and the decoder's indexes (OPENSIX_INDEX_DIR, built by the app's "Build the game index").
// --baseline: also checks that the geometry is what the decoder's code wrote, vertex for vertex (the export with OpenSix's additions off). --render: also draws the
// character with the viewer's library in a real WebGL context (scripts/render-agree.mjs).
// With --glb file, checks an existing GLB instead.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseGlb } from '../app/glb-animation.mjs';
import { decodePng } from '../app/ped-finish.mjs';
import { readAccessor } from '../app/glb-read.mjs';
import { imageBytes, verifyGlb } from './glb-verify.mjs';

const args = process.argv.slice(2);
const option = name => { const at = args.indexOf(name); if (at < 0) return null; const [, value] = args.splice(at, 2); return value; };
const look = Number(option('--look') ?? 0);
const keep = option('--keep');
const glbFile = option('--glb');
const render = args.includes('--render') ? (args.splice(args.indexOf('--render'), 1), true) : false;
const baseline = args.includes('--baseline') ? (args.splice(args.indexOf('--baseline'), 1), true) : false;
const characters = args.filter(item => !item.startsWith('--'));

const app = pathToFileURL(new URL('../app/', import.meta.url).pathname.replace(/^\//, '')).href + '/';
const { buildAssetPreview, previewFolder, runWorker } = await import(app + 'asset-preview.mjs');
const game = process.env.OPENSIX_GAME_DIR ?? 'X:/GTA6-PC/GTA6.Xbox.v1.0.2.1';
const work = process.env.OPENSIX_INDEX_DIR;

const show = (name, report, extra = {}) => {
  console.log('\n== ' + name + (extra.seconds ? ' (' + extra.seconds + ' s)' : '') + ': ' + (report.pass ? 'PASS' : 'FAIL'));
  for (const item of report.checks) console.log((item.pass ? '  pass ' : '  FAIL ') + item.id + '  ' + JSON.stringify(item.detail));
};

let failed = false;
if (glbFile) {
  const report = await verifyGlb(readFileSync(glbFile));
  show(glbFile, report);
  failed = !report.pass;
  if (render) { try { execFileSync(process.execPath, [fileURLToPath(new URL('./render-agree.mjs', import.meta.url)), glbFile], { stdio: 'inherit' }); } catch { failed = true; } }
} else {
  if (!work) { console.error('Set OPENSIX_INDEX_DIR to the decoder\'s work folder.'); process.exit(2); }
  for (const character of characters) {
    const started = Date.now();
    const result = await buildAssetPreview({ kind: 'gameOutfit', archive: '', name: '', game, work, character, look }, null, null);
    const folder = previewFolder(result.id);
    const path = join(folder, 'model.glb');
    if (keep) { mkdirSync(keep, { recursive: true }); copyFileSync(path, join(keep, character + '.glb')); }
    const report = await verifyGlb(readFileSync(path), { morphs: {}, covering: result.report?.covering_parts ?? null });
    for (const mask of result.report?.post?.tint_masks ?? []) console.log('  tint mask coloured: ' + JSON.stringify({ material: mask.material, palette: mask.palette, row: mask.row, applied: mask.applied.slice(0, 60) }));
    show(character, report, { seconds: Math.round((Date.now() - started) / 1000) });
    if (!report.pass) failed = true;
    if (render) { try { execFileSync(process.execPath, [fileURLToPath(new URL('./render-agree.mjs', import.meta.url)), path], { stdio: 'inherit' }); } catch { failed = true; } }
    // The jewellery whose tint mask was coloured must come out in the colour that the game's own colour tag for the item names.
    {
      const { result: looked } = await runWorker({ kind: 'gameLook', archive: '', name: '', game, work, character });
      const tags = new Map(looked.look.outfits[look].parts.map(part => [part.drawable, part.colour_tag]));
      const { json, bin } = parseGlb(new Uint8Array(readFileSync(path)));
      for (const mask of result.report?.post?.tint_masks ?? []) {
        const part = String(mask.material).split('/')[0];
        const tag = tags.get(part);
        const material = json.materials.find(item => item.name === mask.material);
        const source = json.textures[material.pbrMetallicRoughness.baseColorTexture.index].source;
        const image = decodePng(Buffer.from(imageBytes(json, bin, source)));
        let total = [0, 0, 0], count = 0;
        for (let i = 0; i < image.width * image.height; i++) { const o = i * image.channels; if (image.channels === 4 && image.data[o + 3] < 16) continue; for (let k = 0; k < 3; k++) total[k] += image.data[o + k]; count++; }
        const mean = total.map(value => Math.round(value / count));
        const spread = Math.max(...mean) - Math.min(...mean);
        const rule = { silver: spread <= 12, white: spread <= 25 && Math.min(...mean) > 150, black: Math.max(...mean) < 90, gold: mean[0] > mean[1] && mean[1] > mean[2] && spread >= 25 }[tag];
        if (rule === undefined) { console.log('  info  ' + part + ' colour tag ' + JSON.stringify(tag) + ' baked mean ' + JSON.stringify(mean) + ' (no rule for this tag)'); continue; }
        console.log('  ' + (rule ? 'pass ' : 'FAIL ') + 'jewellery-colour-matches-tag  ' + JSON.stringify({ part, tag, bakedMeanRgb: mean, spread }));
        if (!rule) failed = true;
      }
    }
    if (baseline) {
      // The same export with OpenSix's additions off (OPENSIX_SKIP_POST): the geometry must be what the decoder's code wrote, vertex for vertex, in the same order.
      process.env.OPENSIX_SKIP_POST = '1';
      const plain = await buildAssetPreview({ kind: 'gameOutfit', archive: '', name: '', game, work, character, look }, null, null);
      delete process.env.OPENSIX_SKIP_POST;
      const read = file => parseGlb(new Uint8Array(readFileSync(file)));
      const before = read(join(previewFolder(plain.id), 'model.glb')), after = read(path);
      const mismatch = [];
      const primitives = ({ json }) => json.meshes.flatMap((mesh, m) => mesh.primitives.map((primitive, p) => ({ name: (json.nodes.find(node => node.mesh === m)?.name ?? 'mesh ' + m) + '#' + p, primitive })));
      const a = primitives(before), b = primitives(after);
      if (a.length !== b.length) mismatch.push('primitive count ' + a.length + ' vs ' + b.length);
      else a.forEach((entry, i) => {
        const own = { ...entry.primitive.attributes, indices: entry.primitive.indices }, other = { ...b[i].primitive.attributes, indices: b[i].primitive.indices };
        for (const attribute of Object.keys(own)) {
          const x = readAccessor(before.json, before.bin, own[attribute]).data, y = readAccessor(after.json, after.bin, other[attribute]).data;
          if (x.length !== y.length || x.some((value, k) => value !== y[k])) { mismatch.push(entry.name + ' ' + attribute); break; }
        }
      });
      const pass = mismatch.length === 0;
      console.log('  ' + (pass ? 'pass ' : 'FAIL ') + 'geometry-unchanged-by-opensix  ' + JSON.stringify({ primitivesCompared: a.length, different: mismatch.slice(0, 6) }));
      if (!pass) failed = true;
    }
  }
}
process.exit(failed ? 1 : 0);
