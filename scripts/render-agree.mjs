// node scripts/render-agree.mjs <model.glb>... [--size 1500]
// What does the viewer show? The model is drawn with three.js, the library of the viewer, through WebGL (software SwiftShader, so the same on every machine) in
// flat colours (skin red, covering garment green, any other opaque surface blue; hair, eyes and see-through materials hidden), orthographically from the six views
// of glb-verify.mjs at 2 mm pixels, and the owner of every pixel is read back. Twice:
//   * three.js as it loads the file (the first four joints of a vertex, rescaled): what the viewer showed before app/skin-influences.mjs;
//   * the viewer: all the joints of the file, through app/skin-influences.mjs.
// Each is compared with the software rasteriser of glb-verify.mjs, which skins with every joint as the glTF specification says (app/glb-read.mjs
// restPrimitives), and the small islands of skin that are surrounded by garment (what the owner saw as specks) are counted in both.
// Exit code 1 when the viewer, as it is now, differs from the rasteriser in more than 0.1 % of the covered pixels (the one-pixel fill-rule differences at the borders
// of the regions) or in more than 0.01 % inside a region, or has more small skin islands than it.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { packGlb, parseGlb } from '../app/glb-animation.mjs';
import { restPrimitives } from '../app/glb-read.mjs';
import { FRAME, VIEWS, materialKind, ownerMap, skinIslands, triangleList } from './glb-verify.mjs';

const args = process.argv.slice(2);
const sizeAt = args.indexOf('--size');
const size = sizeAt >= 0 ? Number(args.splice(sizeAt, 2)[1]) : 1500;
const loadOnly = args.includes('--load-only') ? (args.splice(args.indexOf('--load-only'), 1), true) : false;
const files = args.filter(item => !item.startsWith('--'));
const pixel = (FRAME.hi[0] - FRAME.lo[0]) / size;
const electron = createRequire(new URL('../app/package.json', import.meta.url))('electron');
const smallIslands = (map, side) => skinIslands(map, side, side).filter(island => island.surrounded && island.members.length <= 40).length;

// One run of the page: the owner maps (one per view, size by size pixels) of the viewer with or without the second joint set.
async function render(folder, glb, model, covering, eightInfluences, shaded = false) {
  const { json } = model;
  const kinds = json.materials.map(materialKind);
  const parts = json.meshes.map((_, index) => String(json.nodes.find(node => node.mesh === index)?.name ?? '').split('/')[0]);
  const configFile = join(folder, 'config.json'), resultFile = join(folder, 'result.json');
  rmSync(resultFile, { force: true }); // the result of the run before is not this run's
  writeFileSync(configFile, JSON.stringify({ glbUrl: pathToFileURL(glb).href, kinds, parts, covering: [...covering], size, frame: FRAME, eightInfluences, shaded, views: VIEWS.map(view => ({ forward: view.forward })) }));
  // The renderer is stopped, with everything it started, as soon as its result is written: its helper processes (the GPU process) can outlive it by minutes and hold the
  // pipes that were inherited from whoever started this script. One that does not answer in five minutes is a failure, not a wait.
  const code = await new Promise(resolve => {
    const child = spawn(electron, [new URL('./render-agree-main.cjs', import.meta.url).pathname.replace(/^\//, ''), configFile, resultFile], { stdio: 'ignore', windowsHide: true });
    const started = Date.now();
    const stop = value => { clearInterval(poll); try { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else child.kill('SIGKILL'); } catch { /* already gone */ } resolve(value); };
    const poll = setInterval(() => {
      if (existsSync(resultFile)) { try { JSON.parse(readFileSync(resultFile, 'utf8')); stop(0); } catch { /* still being written */ } }
      else if (Date.now() - started > 300_000) stop('timeout');
    }, 50);
    child.on('exit', value => { if (!existsSync(resultFile)) stop(value ?? 1); });
  });
  const result = JSON.parse(readFileSync(resultFile, 'utf8'));
  if (code === 'timeout') throw new Error('the renderer did not answer in 300 s');
  if (code !== 0 || result.error) throw new Error('the renderer failed: ' + (result.error ?? 'exit ' + code));
  return { ...result, maps: result.views.map(text => Uint8Array.from(Buffer.from(text, 'base64'))) };
}

let failed = false;
async function loads(folder, glb, model, covering) {
  const run = await render(folder, glb, model, covering, true, true);
  const drawn = run.maps[0].reduce((sum, value) => sum + (value ? 1 : 0), 0);
  const pass = run.errors.length === 0 && run.drawn > 0 && drawn > 0;
  console.log('  ' + (pass ? 'pass ' : 'FAIL ') + 'viewer-materials-compile-with-eight-joints  ' + JSON.stringify({ meshes: run.drawn, pixelsDrawn: drawn, shaderErrors: run.errors.slice(0, 2) }));
  if (!pass) failed = true;
}
for (const file of files) {
  const model = parseGlb(new Uint8Array(readFileSync(file)));
  const { json, bin } = model;
  const covering = new Set(json.scenes?.[0]?.extras?.opensix?.covering_parts ?? []);
  // the textures play no part in the owner of a pixel: leave them out, the viewer's loader then does not decode forty images
  const bare = structuredClone(json);
  delete bare.textures; delete bare.images; delete bare.samplers;
  for (const material of bare.materials) { for (const key of Object.keys(material)) if (key.endsWith('Texture')) delete material[key]; delete material.extensions; if (material.pbrMetallicRoughness) { delete material.pbrMetallicRoughness.baseColorTexture; delete material.pbrMetallicRoughness.metallicRoughnessTexture; } }
  if (!loadOnly) { delete bare.extensionsUsed; delete bare.extensionsRequired; }
  const folder = mkdtempSync(join(tmpdir(), 'opensix-agree-'));
  try {
    const glb = join(folder, 'model.glb');
    writeFileSync(glb, packGlb({ json: bare, bin }));
    if (loadOnly) { await loads(folder, glb, model, covering); continue; }
    const all = triangleList(restPrimitives(json, bin), json, ['skin', 'cloth', 'accessory']);
    const reference = VIEWS.map(view => ownerMap(all, view, { pixel, covering }));
    const referenceFrames = reference.map(soft => { const frame = new Uint8Array(size * size); for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) frame[y * size + x] = soft.owner[y * soft.width + x]; return frame; });
    console.log('\n== ' + file);
    // The viewer's own materials (lit, standard) with the second joint set: the shaders must compile and draw the figure.
    if (!loadOnly) await loads(folder, glb, model, covering);
    for (const [name, eightInfluences] of [['three.js as it loads the file (first four joints)', false], ['the viewer (all joints)', true]]) {
      const run = await render(folder, glb, model, covering, eightInfluences);
      let covered = 0, differ = 0, inside = 0;
      const rows = [];
      VIEWS.forEach((view, index) => {
        const gl = run.maps[index], soft = referenceFrames[index];
        let viewCovered = 0, viewDiffer = 0, viewInside = 0;
        for (let i = 0; i < gl.length; i++) {
          if (gl[i] || soft[i]) viewCovered++;
          if (gl[i] === soft[i]) continue;
          viewDiffer++;
          // A pixel at the border of a region can fall either way at the exact edge of a triangle (the fill rule of the rasteriser against the renderer's); one with the
          // same owner all around it in both pictures is a real difference.
          const x = i % size, y = (i - x) / size;
          const border = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => { const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= size || ny >= size) return true; const n = ny * size + nx; return gl[n] !== gl[i] || soft[n] !== soft[i]; });
          if (!border) viewInside++;
        }
        rows.push({ view: view.degrees, smallSkinIslandsSurroundedByGarment: { webgl: smallIslands(gl, size), rasteriser: smallIslands(soft, size) }, differentPixels: viewDiffer, insideARegion: viewInside });
        covered += viewCovered; differ += viewDiffer; inside += viewInside;
      });
      const share = covered ? differ / covered : 1;
      const islands = rows.reduce((sum, row) => sum + row.smallSkinIslandsSurroundedByGarment.webgl, 0), expected = rows.reduce((sum, row) => sum + row.smallSkinIslandsSurroundedByGarment.rasteriser, 0);
      console.log('  ' + name + ': renderer ' + run.renderer + ', three r' + run.three + ', depth bits ' + run.depthBits);
      for (const row of rows) console.log('    view ' + String(row.view).padStart(3) + '°  ' + JSON.stringify(row));
      const pass = share <= 0.001 && inside <= 0.0001 * covered && islands <= expected;
      console.log('  ' + (eightInfluences ? (pass ? 'pass ' : 'FAIL ') : 'info ') + (eightInfluences ? 'viewer-shows-what-the-file-says  ' : 'three-js-four-joints (what the viewer showed before)  ') + JSON.stringify({ pixelMm: pixel * 1000, coveredPixels: covered, differentPixels: differ, share: +share.toFixed(6), differentInsideARegion: inside, smallSkinIslands: { webgl: islands, rasteriser: expected }, allowedShare: 0.001, allowedInsideShare: 0.0001 }));
      if (eightInfluences && !pass) failed = true;
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
}
process.exit(failed ? 1 : 0);
