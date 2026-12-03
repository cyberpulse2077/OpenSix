// The decoder's own character code, run by the preview worker on the decoder's own indexes of the game archives (native/preview/src/game_work.rs and
// outfit_export.rs). The indexes are built once by the worker in a background process (about five minutes on a hard disk) and kept in
// `<data>/game-index/<game key>`; after that a character is exported by the worker the way the decoder's `outfit` command exports it.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { buildAssetPreview, runWorker, workerPath } from './asset-preview.mjs';

// The archives that the decoder's character and weapon code reads: the wardrobe and models, the appearance and material libraries, the shared tables.
const ARCHIVES = ['common.rpf', 'data.rpf', 'packs.rpf'];
// The interiors are in levels.rpf, 76 GB on the checked build: its index is built on its own, on request.
const INTERIOR_ARCHIVES = ['levels.rpf'];

export function createGameHost(library) {
  let progress = { state: 'idle' };
  let child = null;

  const directory = () => join(library.dataDir, 'game-index', createHash('sha256').update(library.gameDir.toLowerCase()).digest('hex').slice(0, 12));
  const request = (kind, extra = {}) => ({ kind, archive: '', name: '', game: library.gameDir, work: directory(), ...extra });
  const need = () => { if (!library.gameDir) throw new Error('Choose the game folder first.'); };

  async function status() {
    if (!library.gameDir) return { state: 'none', ready: false };
    let ready = false, interiors = false, vehicleData = false, building = false;
    try {
      const { result } = await runWorker(request('gameStatus'));
      ready = result.archives.filter(item => ARCHIVES.includes(item.archive)).every(item => item.indexed) && result.textureUsers === true && result.names === true;
      vehicleData = result.vehicleData === true;
      interiors = result.archives.some(item => INTERIOR_ARCHIVES.includes(item.archive) && item.indexed) && result.interiorEntities === true;
      building = result.building === true;
    } catch { ready = false; }
    // A build that this host did not start holds the folder's lock (another OpenSix window, or one left over from an earlier run): it is running, without a percent.
    if (building && progress.state !== 'running') {
      return { ...progress, ready, interiors, vehicleData, building, state: 'running', archive: '', stage: 'in another window or an earlier run', done: 0, total: 0 };
    }
    return { ...progress, ready, interiors, vehicleData, building, state: ready && progress.state !== 'running' ? 'done' : progress.state };
  }

  // Builds the indexes in a background process; one at a time. The scan is resumable, so stopping it loses little.
  function start(archives = ARCHIVES) {
    need();
    if (progress.state === 'running') return progress;
    progress = { state: 'running', archive: '', stage: 'starting', done: 0, total: 0 };
    const self = spawn(workerPath('opensix-preview.exe'), ['--game-index', library.gameDir, directory(), ...archives], { windowsHide: true });
    child = self;
    // Only the current child may change the state: the 'close' of a child that stop() killed arrives after the next start() and must not clear `child` or
    // mark the new build failed (stop() could then no longer stop it), and a killed child's last progress lines must not make a stopped host "running" again.
    const current = () => child === self;
    let pending = '', errors = '', busy = false;
    self.stdout.on('data', chunk => {
      if (!current()) return;
      pending += chunk;
      for (let at = pending.indexOf('\n'); at >= 0; at = pending.indexOf('\n')) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        try {
          const message = JSON.parse(line);
          if (message.state === 'running') progress = { state: 'running', archive: message.archive, stage: message.stage, done: message.done, total: message.total };
          // The worker found another build holding the folder's lock and ended without doing anything: status() reports that build.
          if (message.state === 'busy') busy = true;
        } catch { /* Not a progress line. */ }
      }
    });
    self.stderr.on('data', chunk => { errors += chunk; });
    self.on('error', error => { if (!current()) return; progress = { state: 'failed', error: error.message }; child = null; });
    self.on('close', code => {
      if (!current()) return;
      child = null;
      if (busy && code === 0) { progress = { state: 'idle' }; return; }
      progress = code === 0 ? { state: 'done' } : { state: 'failed', error: errors.trim().split(/\r?\n/).at(-1) || 'The index worker stopped (' + code + ').' };
    });
    return progress;
  }

  function stop() { child?.kill(); child = null; progress = { state: 'idle' }; }

  // The outfits that the game lists for a character, in the decoder's order (the first is the default look).
  async function look(prefix) {
    need();
    const { result } = await runWorker(request('gameLook', { character: String(prefix) }));
    return { fit: result.look.fit, outfits: result.look.outfits.map((outfit, id) => ({ id, label: outfit.label, parts: outfit.parts.length })) };
  }

  // One outfit of a character, exported by the decoder's code, as a model preview that the 3D view shows.
  async function character({ prefix, look: outfit = 0, headSkin = 0 }) {
    need();
    const result = await buildAssetPreview(request('gameOutfit', { character: String(prefix), look: Number(outfit) || 0, head_skin: Number(headSkin) || 0 }), null, null);
    return { result, parts: result.parts ?? [], single: null };
  }

  // The interiors' index (levels.rpf and the table of which map files hold interiors): built on request, once.
  const startInteriors = () => start(INTERIOR_ARCHIVES);

  // Weapons, as the decoder exports them (native/preview/src/weapon_export.rs): the list, one weapon's parts, attachments and presets, and the model.
  async function weapons() {
    need();
    const { result } = await runWorker(request('gameWeapons'));
    return result.result.items;
  }
  async function weaponParts(query) {
    need();
    const { result } = await runWorker(request('gameWeaponParts', { options: { query: String(query) } }));
    return result.result;
  }
  async function weapon({ query, preset = null, with: fit = [], without = [], finish = [], lod = 0 }) {
    need();
    const list = value => (Array.isArray(value) ? value.map(String) : []);
    const options = { query: String(query), preset: preset === null || preset === undefined || preset === '' ? null : String(preset), with: list(fit), without: list(without), finish: list(finish), lod: Number(lod) || 0 };
    return { result: await buildAssetPreview(request('gameWeapon', { options }), null, null) };
  }

  // Interiors, as the decoder exports them (interior_export.rs): the catalog of levels.rpf, and one interior as a model.
  async function interiors(filter = '') {
    need();
    const { result } = await runWorker(request('gameInteriors', { options: { filter: filter ? String(filter) : null } }));
    return { total: result.total_interiors, matched: result.matched, interiors: result.interiors };
  }
  async function interior({ query, ...choices }) {
    need();
    const options = { query: String(query) };
    for (const key of ['rooms', 'entity_sets']) if (Array.isArray(choices[key])) options[key] = choices[key].map(String);
    for (const key of ['all_entity_sets', 'include_proxies', 'no_textures', 'no_lights', 'portals', 'collision', 'probes', 'world']) if (choices[key]) options[key] = true;
    if (choices.lod !== undefined && choices.lod !== null && choices.lod !== '') options.lod = String(choices.lod);
    return { result: await buildAssetPreview(request('gameInterior', { options }), null, null) };
  }

  // Vehicles (native/preview/src/vehicle.rs): the list, one vehicle's configurations and parts, and the model.
  async function vehicles() {
    need();
    const { result } = await runWorker(request('gameVehicles'));
    return result.vehicles.filter(vehicle => vehicle.model && vehicle.model !== 'null');
  }
  async function vehicleParts(query) {
    need();
    const { result } = await runWorker(request('gameVehicleParts', { options: { query: String(query) } }));
    return result;
  }
  async function vehicle({ query, config = 0, no_wheels: noWheels = false, with: fit = [], without = [], lod = null, paint = '', paint2 = '', pearl = '', finish = '', plate = '', plate_text: plateText = '', window_tint: windowTint = '', rim = '', tyre = '', lamps = '', wear = null }) {
    need();
    const list = value => (Array.isArray(value) ? value.map(String) : []);
    const options = { query: String(query), config: Number(config) || 0, no_wheels: Boolean(noWheels), with: list(fit), without: list(without) };
    const text = { paint, paint2, pearl, finish, plate, plate_text: plateText, window_tint: windowTint, rim, tyre, lamps };
    for (const [key, value] of Object.entries(text)) if (value !== undefined && value !== null && String(value) !== '') options[key] = String(value);
    if (lod !== null && lod !== undefined && String(lod) !== '') options.lod = String(lod);
    if (wear !== null && wear !== undefined && wear !== '') options.wear = Number(wear);
    return { result: await buildAssetPreview(request('gameVehicle', { options }), null, null) };
  }

  return { status, start, startInteriors, stop, look, character, weapons, weaponParts, weapon, interiors, interior, vehicles, vehicleParts, vehicle };
}
