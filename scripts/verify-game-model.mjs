// node scripts/verify-game-model.mjs weapon <model name>... [--preset n] [--with a,b] [--without slot,slot] [--lod n] [--keep folder]
// node scripts/verify-game-model.mjs interior <query>... [--rooms a,b] [--entity-sets a,b] [--no-textures] [--keep folder]
// Exports a weapon or an interior with the decoder's code (the preview worker) and runs deterministic checks on the GLB and on what the decoder reports; exit code 1 when a
// check fails. Needs the game folder (OPENSIX_GAME_DIR) and the decoder's indexes (OPENSIX_INDEX_DIR; interiors also need the index of levels.rpf).
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseGlb } from '../app/glb-animation.mjs';
import { geometryChecks, khronosValidation, skinChecks, textureChecks } from './glb-verify.mjs';
import { explainZeroNormals, interiorCounts, isPlaceholder, sizeInMetres, texturesFound, trianglesOf, vehicleConfiguration, vehiclePaint, vehiclePieces, weaponFinish, weaponPieceSet, weaponPieces } from './model-checks.mjs';

const args = process.argv.slice(2);
const [mode, ...rest] = args;
const option = name => { const at = rest.indexOf(name); if (at < 0) return null; const [, value] = rest.splice(at, 2); return value; };
const flag = name => { const at = rest.indexOf(name); if (at < 0) return false; rest.splice(at, 1); return true; };
const list = value => (value ? value.split(',').filter(Boolean) : []);
const preset = option('--preset'), withParts = list(option('--with')), without = list(option('--without')), lod = Number(option('--lod') ?? 0);
const rooms = list(option('--rooms')), entitySets = list(option('--entity-sets')), noTextures = flag('--no-textures');
const layers = { all_entity_sets: flag('--all-entity-sets'), portals: flag('--portals'), probes: flag('--probes'), collision: flag('--collision') };
const config = Number(option('--config') ?? 0), paint = option('--paint'), finish = option('--finish');
const keep = option('--keep');
const queries = rest.filter(item => !item.startsWith('--'));
if (!['weapon', 'interior', 'vehicle'].includes(mode) || !queries.length) { console.error('usage: verify-game-model.mjs weapon|interior <name>... [options]'); process.exit(2); }
const game = process.env.OPENSIX_GAME_DIR ?? 'X:/GTA6-PC/GTA6.Xbox.v1.0.2.1';
const work = process.env.OPENSIX_INDEX_DIR;
if (!work) { console.error('Set OPENSIX_INDEX_DIR to the decoder\'s work folder.'); process.exit(2); }
const { buildAssetPreview, previewFolder, runWorker } = await import(pathToFileURL(fileURLToPath(new URL('../app/asset-preview.mjs', import.meta.url))).href);

const check = (id, pass, detail) => ({ id, pass: Boolean(pass), detail });
const report = (title, checks, seconds) => {
  console.log('\n== ' + title + (seconds ? ' (' + seconds + ' s)' : '') + ': ' + (checks.every(item => item.pass) ? 'PASS' : 'FAIL'));
  for (const item of checks) console.log((item.pass ? '  pass ' : '  FAIL ') + item.id + '  ' + JSON.stringify(item.detail));
  return checks.every(item => item.pass);
};
const viewerRenders = file => {
  try { execFileSync(process.execPath, [fileURLToPath(new URL('./render-agree.mjs', import.meta.url)), '--load-only', file], { stdio: 'pipe', timeout: 420_000 }); return check('viewer-renders-it', true, { loader: 'three.js in WebGL, lit materials, no shader errors, pixels drawn' }); }
  catch (error) { return check('viewer-renders-it', false, { output: String(error.stdout ?? error.message).split('\n').filter(Boolean).slice(-3) }); }
};
// `no-raw-tint-mask-as-colour` is a check for ped accessories, whose colour textures must not be the tint masks of their palettes. Interior materials have black-and-white
// and strongly coloured pictures (posters, calendars, signs) that the mask rule (red and blue at the ends of their range) also matches, so it is not applied to them.
const common = async (bytes, json, bin, { tintMasks = true } = {}) => [explainZeroNormals(await khronosValidation(bytes), { json, bin }), ...geometryChecks({ json, bin }), ...(json.skins?.length ? skinChecks({ json, bin }) : []), ...textureChecks({ json, bin }).filter(item => tintMasks || item.id !== 'no-raw-tint-mask-as-colour')];

let failed = false;

if (mode === 'weapon') {
  const presets = JSON.parse(readFileSync(join(work, 'index', 'material_presets.json'), 'utf8')).presets;
  for (const query of queries) {
    const started = Date.now();
    const base = { archive: '', name: '', game, work };
    const { result: listing } = await runWorker({ ...base, kind: 'gameWeaponParts', options: { query } });
    const info = listing.result;
    let result;
    try { result = await buildAssetPreview({ ...base, kind: 'gameWeapon', options: { query, preset, with: withParts, without, lod } }, null, null); }
    catch (error) {
      // a drawable with no faces in the game's data: the worker says so (the decoder's own count) instead of writing a GLB with no mesh
      const empty = /has no triangles in the game's data: the decoder decodes its drawable with (\d+) vertices and no faces/.exec(error.message);
      if (!empty) throw error;
      const pass = report(query, [check('weapon-has-no-faces-in-the-game', true, { vertices: Number(empty[1]), triangles: 0, lod, note: 'the decoder decodes the drawable without a triangle; the worker reports it and writes no model' })], Math.round((Date.now() - started) / 1000));
      if (!pass) failed = true;
      continue;
    }
    const folder = previewFolder(result.id), file = join(folder, 'model.glb');
    if (keep) { mkdirSync(keep, { recursive: true }); copyFileSync(file, join(keep, query + (preset ? '-preset' + preset : '') + (withParts.length || without.length ? '-custom' : '') + '.glb')); }
    const bytes = readFileSync(file);
    const { json, bin } = parseGlb(new Uint8Array(bytes));
    const details = result.report;
    const checks = await common(bytes, json, bin);

    checks.push(weaponPieces(json, details.pieces));
    checks.push(weaponPieceSet(details.pieces, info, { preset, withParts, without, unmounted: details.unmounted ?? [] }));
    if (isPlaceholder(json)) {
      // the game's own empty drawable (one triangle): nothing to measure beyond the container and the piece accounting above
      checks.push(check('weapon-is-a-placeholder-drawable', true, { triangles: trianglesOf(json), extentNote: 'one triangle of a few millimetres in the game data; no finish, size or picture to check' }));
    } else {
      checks.push(weaponFinish({ json, bin }, presets));
      checks.push(texturesFound(json, 'weapon-textures-found'));
      checks.push(sizeInMetres(json, 0.01, 2.5, 'weapon-size-in-metres'));
      checks.push(viewerRenders(file));
    }
    const pass = report(query + (preset !== null ? ' preset ' + preset : '') + (withParts.length ? ' with ' + withParts.join('+') : '') + (without.length ? ' without ' + without.join('+') : ''), checks, Math.round((Date.now() - started) / 1000));
    if (!pass) failed = true;
  }
} else if (mode === 'vehicle') {
  for (const query of queries) {
    const started = Date.now();
    const base = { archive: '', name: '', game, work };
    const { result: listing } = await runWorker({ ...base, kind: 'gameVehicleParts', options: { query } });
    const result = await buildAssetPreview({ ...base, kind: 'gameVehicle', options: { query, config, paint: paint ?? undefined, finish: finish ?? undefined, lod: lod ? String(lod) : undefined } }, null, null);
    const folder = previewFolder(result.id), file = join(folder, 'model.glb');
    if (keep) { mkdirSync(keep, { recursive: true }); copyFileSync(file, join(keep, query + (config ? '-config' + config : '') + (paint ? '-paint' : '') + '.glb')); }
    const bytes = readFileSync(file);
    const { json, bin } = parseGlb(new Uint8Array(bytes));
    const details = result.report;
    const checks = await common(bytes, json, bin, { tintMasks: false });
    checks.push(vehiclePieces(json, details.pieces));
    checks.push(vehicleConfiguration(json, config, listing.configurations));
    if (paint || finish) checks.push(vehiclePaint(json, details, { paint, finish }));
    checks.push(texturesFound(json, 'vehicle-textures-found'));
    checks.push(sizeInMetres(json, 0.3, 40, 'vehicle-size-in-metres'));
    checks.push(viewerRenders(file));
    const pass = report(query + (config ? ' configuration ' + config : '') + (paint ? ' paint ' + paint : ''), checks, Math.round((Date.now() - started) / 1000));
    if (!pass) failed = true;
  }
} else {
  for (const query of queries) {
    const started = Date.now();
    const base = { archive: '', name: '', game, work };
    const result = await buildAssetPreview({ ...base, kind: 'gameInterior', options: { query, rooms, entity_sets: entitySets, no_textures: noTextures, ...layers } }, null, null);
    const folder = previewFolder(result.id), file = join(folder, 'model.glb');
    if (keep) { mkdirSync(keep, { recursive: true }); copyFileSync(file, join(keep, String(result.report.slug ?? query).replace(/[^\w.-]/g, '_') + '.glb')); }
    const bytes = readFileSync(file);
    const { json, bin } = parseGlb(new Uint8Array(bytes));
    const details = result.report;
    const checks = await common(bytes, json, bin, { tintMasks: false });
    // what the decoder reports against what is in the file
    const triangles = trianglesOf(json);
    const instanced = (json.nodes ?? []).reduce((sum, node) => sum + (node.extensions?.EXT_mesh_gpu_instancing ? json.accessors[Object.values(node.extensions.EXT_mesh_gpu_instancing.attributes)[0]].count : 0), 0);
    const lights = json.extensions?.KHR_lights_punctual?.lights?.length ?? 0;
    checks.push(check('interior-has-geometry', triangles > 0, { triangles, instancedProps: instanced, reportedTriangles: details.triangles }));
    checks.push(interiorCounts(json, details));
    checks.push(check('interior-lights-as-reported', lights === details.lights_exported, { inFile: lights, reported: details.lights_exported }));
    checks.push(check('interior-nothing-unresolved', details.unresolved_models === 0 && details.decode_failed_models === 0, { unresolvedModels: details.unresolved_models, decodeFailedModels: details.decode_failed_models, uniqueModels: details.unique_models }));
    checks.push(check('interior-manifest-written', existsSync(join(folder, 'scene.json')), { files: readdirSync(folder).slice(0, 8) }));
    checks.push(sizeInMetres(json, 1, 2000, 'interior-size-in-metres'));
    checks.push(viewerRenders(file));
    const pass = report((details.display_name ?? query) + ' (' + details.rooms?.length + ' rooms, ' + details.placed_instances + ' props)', checks, Math.round((Date.now() - started) / 1000));
    if (!pass) failed = true;
  }
}
process.exit(failed ? 1 : 0);
