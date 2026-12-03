// The game library: the configured game folder, its search index and the explorer's folder listings.
// The game folder is only ever read. Everything OpenSix writes goes to its own data directory.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { access, readdir } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import * as workspace from './workspace.mjs';
import { buildIndex, buildTextureIndex, classify, defaultThreads, fingerprint, hashHex, loadIndex, loadLabels, loadRigs, loadTextureIndex,
  poolFingerprint, scanLabels, scanRigs, searchCategories } from './library-index.mjs';
import { PED_BONES_MIN } from './clip-rig.mjs';
import { createAnimationHost } from './animation-host.mjs';
import { createGameHost } from './game-host.mjs';
import { buildAssetPreview, discardPreview, previewFolder, runWorker } from './asset-preview.mjs';
import { decodeWardrobeCatalog, drawableVariants, expandKit, outfitRoots, taggedVariants, wornState } from './wardrobe-catalog.mjs';
import { joaatName32, murmurName64 } from './rpf9.mjs';
import { PIECE_WORDS, WORD_NUMBERS } from './hair-pieces.mjs';
import { recoverNames } from './name-recovery.mjs';
import { defaultOutfitId, describeOutfit, pickLook } from './outfit-look.mjs';
import { fitOf, isSkinName, isWornGarment, legacyLook, isPlaceholderGeometry, listCharacters, moreDetailed, outfitOptions, outfitPrefix, partGroup, partItem, skinOptions, uncutSkin } from './characters.mjs';
import { finishAssembly, fabricColours, skinGroups, tintableGroups } from './ped-finish.mjs';
import { CULL_SUFFIX, cullBody } from './body-cull.mjs';
import { fitGarments } from './garment-fit.mjs';
import { packGlb, parseGlb } from './glb-animation.mjs';

const NO_TEXTURE = '0000000000000000';
// Entry types of drawables: a garment is stored in several copies (detail levels) under one label, and these are the copies.
const MODEL_EXTENSIONS = new Set(['zdd', 'zdr', 'zft']);
// A texture key that the catalogue names for this many states is the game's empty placeholder, not a colour.
const PLACEHOLDER_STATES = 1000;
// Most strand grooms one assembled character gets (a hair style has up to a dozen pieces; so do the brows, lashes and a beard).
const MAX_HAIR_PIECES = 32;

export const EXECUTABLE_NAME = 'game_scarlett_master.exe';
const EXECUTABLE_SIZE = 120181760;
const skipFolders = new Set(['windows', 'programdata', '$recycle.bin', 'system volume information', 'node_modules',
  'appdata', 'recovery', 'perflogs', '$windows.~bt', 'config.msi', 'onedrivetemp', 'intel', 'amd', 'nvidia']);

function fail(message) { throw new Error(message); }

const posix = value => value.split('\\').join('/');

export class Library {
  constructor(dataDir) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    this.settingsPath = join(dataDir, 'settings.json');
    this.settings = this.#readSettings();
    this.gameDir = null;
    this.exe = null;
    this.error = null;
    this.index = null;
    this.indexState = { state: 'none' };
    this.labelState = { state: 'idle' };
    this.textures = null;
    this.textureState = { state: 'idle' };
    this.revision = 0;
    // Counts the game folders that were chosen or forgotten. A background job (index, textures, labels) remembers the number it started under and is stale, and
    // can change nothing, once it differs; a job tested by the folder path alone would come back to life when the same folder is chosen again.
    this.epoch = 0;
    this.topByRel = new Map();
    this.childByParent = new Map();
    this.corpus = null;
    this.characterCache = null;
    this.kitCache = new Map();
    // The animation player's view of the clip dictionaries (list, clips, raw tracks).
    this.animations = createAnimationHost(this);
    // The decoder's own character code on its own indexes (built in the background once).
    this.game = createGameHost(this);
  }

  // ----- settings -----
  #readSettings() {
    try { return JSON.parse(readFileSync(this.settingsPath, 'utf8')); } catch { return {}; }
  }

  // Preferences that are not about the game folder, such as update checking.
  preferences() { return this.settings.preferences ?? {}; }

  savePreferences(patch) {
    this.settings.preferences = { ...this.settings.preferences, ...patch };
    this.#writeSettings();
  }

  #writeSettings() {
    const temporary = this.settingsPath + '.tmp';
    writeFileSync(temporary, JSON.stringify(this.settings, null, 2));
    renameSync(temporary, this.settingsPath);
  }

  // ----- game folder -----
  static findExecutable(path) {
    const start = resolve(path);
    if (!existsSync(start) || !statSync(start).isDirectory()) return null;
    const direct = join(start, EXECUTABLE_NAME);
    if (existsSync(direct)) return { gameDir: start, exe: direct };
    // The chosen folder may hold the game folder (one or two levels down).
    for (const first of readdirSync(start, { withFileTypes: true })) {
      if (!first.isDirectory()) continue;
      const one = join(start, first.name);
      if (existsSync(join(one, EXECUTABLE_NAME))) return { gameDir: one, exe: join(one, EXECUTABLE_NAME) };
      let inner;
      try { inner = readdirSync(one, { withFileTypes: true }); } catch { continue; }
      for (const second of inner) {
        if (second.isDirectory() && existsSync(join(one, second.name, EXECUTABLE_NAME))) {
          return { gameDir: join(one, second.name), exe: join(one, second.name, EXECUTABLE_NAME) };
        }
      }
    }
    return null;
  }

  static async detect({ budgetMs = 25000 } = {}) {
    const found = new Map();
    const deadline = Date.now() + budgetMs;
    const add = dir => {
      const exe = join(dir, EXECUTABLE_NAME);
      try {
        if (statSync(exe).size === EXECUTABLE_SIZE) found.set(dir.toLowerCase(), { gameDir: dir, exe, exact: true });
        else found.set(dir.toLowerCase(), { gameDir: dir, exe, exact: false });
      } catch { /* not a game folder */ }
    };
    for (const candidate of [process.env.OPENSIX_GAME_DIR].filter(Boolean)) {
      const located = Library.findExecutable(candidate);
      if (located) add(located.gameDir);
    }
    const drives = [];
    for (let code = 67; code <= 90; code++) {
      const root = String.fromCharCode(code) + ':\\';
      const reachable = await Promise.race([access(root).then(() => true, () => false), new Promise(done => setTimeout(() => done(false), 1500))]);
      if (reachable) drives.push(root);
    }
    for (const drive of drives) {
      const queue = [{ dir: drive, depth: 0 }];
      for (let visited = 0; queue.length && visited < 5000 && Date.now() < deadline; visited++) {
        const { dir, depth } = queue.shift();
        let entries;
        try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
        if (entries.some(entry => entry.isFile() && entry.name.toLowerCase() === EXECUTABLE_NAME)) { add(dir); continue; }
        if (depth >= 3) continue;
        for (const entry of entries) {
          if (entry.isDirectory() && !skipFolders.has(entry.name.toLowerCase()) && !entry.name.startsWith('.')) {
            queue.push({ dir: join(dir, entry.name), depth: depth + 1 });
          }
        }
      }
    }
    return [...found.values()];
  }

  async init({ gameDir } = {}) {
    const wanted = gameDir ?? process.env.OPENSIX_GAME_DIR ?? this.settings.gameDir;
    if (!wanted) return this.status();
    try { await this.configure(wanted, { remember: false }); }
    catch (error) { this.error = error.message; }
    return this.status();
  }

  async configure(path, { remember = true } = {}) {
    const located = Library.findExecutable(path);
    if (!located) fail('That folder does not contain ' + EXECUTABLE_NAME + '. Choose the folder with the game executable and its .rpf archives.');
    if (statSync(located.exe).size !== EXECUTABLE_SIZE) fail('This ' + EXECUTABLE_NAME + ' is not the supported Scarlett build.');
    workspace.initWorkspace(located.exe);
    // Another folder (or the first after forget()): the jobs of the one before are stale, and their states ("building", "running") are not this folder's, so
    // the new folder's jobs must not be held back by them. Choosing the folder that is already open leaves its running jobs as they are.
    if (located.gameDir !== this.gameDir) {
      this.epoch++;
      this.indexState = { state: 'none' };
      this.labelState = { state: 'idle' };
      this.textures = null;
      this.textureState = { state: 'idle' };
    }
    this.gameDir = located.gameDir;
    this.exe = located.exe;
    this.error = null;
    this.topByRel.clear();
    this.childByParent.clear();
    this.index = null;
    this.corpus = null;
    this.characterCache = null;
    this.kitCache = new Map();
    workspace.setLibraryHooks({
      name: row => this.index?.nameOf(row) ?? null,
      labels: row => this.index?.labels.get(row)?.labels ?? [],
      namesChanged: () => this.refreshNames(),
    });
    if (remember) {
      this.settings.gameDir = located.gameDir;
      this.#writeSettings();
    }
    await this.#openIndex();
    return this.status();
  }

  forget() {
    this.epoch++;
    this.game.stop();
    delete this.settings.gameDir;
    this.#writeSettings();
    this.gameDir = this.exe = this.index = null;
    this.indexState = { state: 'none' };
    this.labelState = { state: 'idle' };
    this.textures = null;
    this.textureState = { state: 'idle' };
  }

  get indexDirectory() {
    const key = createHash('sha256').update(this.gameDir.toLowerCase()).digest('hex').slice(0, 12);
    return join(this.dataDir, 'library', key);
  }

  // ----- index lifecycle -----
  async #openIndex() {
    let loaded = null;
    try { loaded = loadIndex(this.indexDirectory); } catch { loaded = null; }
    const current = fingerprint(this.gameDir, this.exe).hash;
    if (loaded && loaded.header.fingerprintHash === current) {
      this.#attach(loaded);
      this.indexState = { state: 'ready', builtAt: loaded.header.builtAt, archives: loaded.archives.length, rows: loaded.count };
      this.#startLabels();
    } else {
      if (loaded) this.indexState = { state: 'stale' };
      this.rebuild();
    }
  }

  #attach(index) {
    const game = workspace.workspaceGame();
    index.extensionOf = type => game.extension(type);
    this.index = index;
    // Labels found by an earlier scan are searchable immediately.
    this.wardrobeCache = undefined;
    this.labelsDone = loadLabels(this.indexDirectory, index);
    this.#loadDerivedNames(index);
    this.rigsDone = loadRigs(this.indexDirectory, index);
    this.#openTextures();
    this.topByRel.clear();
    this.childByParent.clear();
    index.archives.forEach((archive, number) => {
      if (archive.parent < 0) this.topByRel.set(archive.rel, number);
      else this.childByParent.set(archive.parent + ':' + archive.rowId, number);
    });
    this.refreshNames();
  }

  refreshNames() {
    if (!this.index) return;
    const names = workspace.workspaceNames();
    if (names) this.index.applyNames(names);
    this.#bump();
  }

  #bump() { this.revision++; this.corpus = null; this.characterCache = null; this.kitCache = new Map(); }

  // Texture pools are cheap to index (a second or so each), so they are read whenever the saved index is missing or stale.
  #openTextures() {
    const gameDir = this.gameDir, epoch = this.epoch;
    let loaded = null;
    try { loaded = loadTextureIndex(this.indexDirectory); } catch { loaded = null; }
    let current = null;
    try { current = poolFingerprint(gameDir).hash; } catch { current = null; }
    if (loaded && loaded.header.fingerprintHash === current) {
      this.textures = loaded;
      this.textureState = { state: 'done', found: loaded.count };
      return;
    }
    if (process.env.OPENSIX_NO_LABEL_SCAN || this.textureState.state === 'running') return;
    this.textureState = { state: 'running', done: 0, total: 0, found: 0 };
    buildTextureIndex({
      gameDir, directory: this.indexDirectory, isCancelled: () => this.epoch !== epoch,
      indexPool: path => buildAssetPreview({ kind: 'poolIndex', archive: path }),
      onProgress: progress => { if (this.epoch === epoch) this.textureState = { state: 'running', ...progress }; },
    }).then(index => {
      if (this.epoch !== epoch) return;
      this.textures = index;
      this.textureState = { state: 'done', found: index.count };
      this.#bump();
    }).catch(error => {
      if (this.epoch === epoch) this.textureState = { state: 'failed', error: error.message };
    });
  }

  rebuild() {
    if (this.indexState.state === 'building') return;
    const gameDir = this.gameDir, exe = this.exe, epoch = this.epoch;
    const directory = this.indexDirectory;
    this.indexState = { state: 'building', phase: 'archives', done: 0, total: 0 };
    this.labelState = { state: 'idle' };
    buildIndex({
      gameDir, exe, directory, threads: defaultThreads(4),
      isCancelled: () => this.epoch !== epoch,
      onProgress: progress => { if (this.epoch === epoch) this.indexState = { state: 'building', ...progress }; },
    }).then(index => {
      if (this.epoch !== epoch) return;
      this.#attach(index);
      this.indexState = { state: 'ready', builtAt: index.header.builtAt, archives: index.archives.length, rows: index.count,
        issues: index.header.issues };
      this.#startLabels();
    }).catch(error => {
      if (this.epoch === epoch) this.indexState = { state: 'failed', error: error.message };
    });
  }

  #startLabels() {
    if (!this.index || this.labelState.state === 'running' || process.env.OPENSIX_NO_LABEL_SCAN) return;
    const index = this.index, gameDir = this.gameDir, epoch = this.epoch;
    this.labelState = { state: 'running', done: 0, total: 0, found: 0 };
    let lastBump = 0;
    const run = mode => scanLabels({
      index, exe: this.exe, gameDir, directory: this.indexDirectory, threads: defaultThreads(2), done: this.labelsDone, mode,
      isCancelled: () => this.epoch !== epoch,
      onProgress: progress => {
        if (this.epoch !== epoch) return;
        this.labelState = { state: 'running', ...progress };
        if (Date.now() - lastBump > 1500) { lastBump = Date.now(); this.#bump(); }
      },
    });
    // Models first, then the names stored in clip dictionaries, then which of those dictionaries animate the ped skeleton.
    run('models').then(models => run('clips').then(clips => ({
      scanned: models.scanned + clips.scanned, found: models.found + clips.found, failed: models.failed + clips.failed,
      complete: models.complete && clips.complete,
    }))).then(async result => {
      if (!result.complete || this.epoch !== epoch) return result;
      try {
        const rigs = await this.#scanRigs(index, gameDir, progress => {
          if (this.epoch !== epoch) return;
          this.labelState = { state: 'running', ...progress };
        }, epoch);
        return { ...result, complete: result.complete && rigs.complete, failed: result.failed + (rigs.failed ?? 0) };
      } catch { return { ...result, complete: false }; }
    }).then(async result => {
      if (this.epoch !== epoch) return;
      this.#bump();
      this.labelState = { state: result.complete ? 'done' : 'idle', ...result };
      if (result.complete) { try { await this.#deriveNames(index, epoch); } catch { /* The rows keep the names they have. */ } }
    }).catch(error => {
      if (this.epoch === epoch) this.labelState = { state: 'failed', error: error.message };
    });
  }

  // Names derived from the labels (name-recovery.mjs), saved in the index folder with the number of labelled rows they were derived from.
  #loadDerivedNames(index) {
    try {
      const saved = JSON.parse(readFileSync(join(this.indexDirectory, 'derived-names.json'), 'utf8'));
      if (saved.fingerprint !== index.header.fingerprintHash) return;
      index.derived = new Map(saved.items);
    } catch { /* Not derived yet. */ }
  }

  async #deriveNames(index, epoch) {
    const path = join(this.indexDirectory, 'derived-names.json');
    const labelled = index.labels.size;
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (saved.fingerprint === index.header.fingerprintHash && saved.labelled === labelled) return;
    } catch { /* Derive them. */ }
    const found = await recoverNames(index, { isCancelled: () => this.epoch !== epoch });
    if (this.epoch !== epoch) return;
    index.derived = new Map([...found].map(([row, item]) => [row, item.name]));
    try { writeFileSync(path, JSON.stringify({ fingerprint: index.header.fingerprintHash, labelled, items: [...index.derived] })); } catch { /* It is derived again next time. */ }
    this.#bump();
  }

  // The ids of the bones of the shared ped skeleton (the male and female fragments together), found once and kept in the index folder.
  async #pedBones() {
    const path = join(this.indexDirectory, 'ped-bones.json');
    const fingerprintHash = this.index.header.fingerprintHash;
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (saved.fingerprint === fingerprintHash && saved.list?.length) return saved;
    } catch { /* Not found yet. */ }
    const characters = this.#characters();
    const hashes = new Set();
    for (const name of ['ambient_malebody', 'ambient_femalebody']) {
      const fragment = characters.skeletons.get(name);
      if (!fragment) continue;
      const bytes = await this.readRow(fragment.rowIndex);
      const { result } = await runWorker({ kind: 'pedBones', archive: name, name, system_size: this.index.sys[fragment.rowIndex] }, { 'entry.bin': bytes });
      for (const bone of result.bones) hashes.add(parseInt(bone.hash, 16));
    }
    if (!hashes.size) return null;
    const list = [...hashes].sort((a, b) => a - b);
    const saved = { fingerprint: fingerprintHash, key: createHash('sha256').update(list.join(',')).digest('hex').slice(0, 16), list };
    writeFileSync(path, JSON.stringify(saved));
    return saved;
  }

  async #scanRigs(index, gameDir, onProgress, epoch = this.epoch) {
    const ped = await this.#pedBones();
    if (!ped) return { complete: true, skipped: true };
    this.rigsDone = loadRigs(this.indexDirectory, index, ped.key);
    return scanRigs({ index, exe: this.exe, gameDir, directory: this.indexDirectory, ped: ped.list, pedKey: ped.key, done: this.rigsDone,
      isCancelled: () => this.epoch !== epoch, onProgress });
  }

  // Runs the ped-skeleton pass of the clip index by itself (used by tests; the library runs it after the label scans).
  runRigScan(onProgress = () => {}) { return this.#scanRigs(this.index, this.gameDir, onProgress); }

  // How many clip dictionaries there are, how many have been checked for the ped skeleton, and how many animate it.
  rigStats() {
    const index = this.index;
    let total = 0, checked = 0, ped = 0;
    for (let row = 0; row < index.count; row++) {
      if (index.isArchive(row) || index.extensionOf(index.type[row]) !== 'zcd') continue;
      total++;
      const count = index.rigs?.get(row);
      if (count !== undefined) { checked++; if (count >= PED_BONES_MIN) ped++; }
    }
    return { total, checked, ped };
  }

  status() {
    return {
      configured: Boolean(this.gameDir), gameDir: this.gameDir, exe: this.exe, error: this.error, savedGameDir: this.settings.gameDir ?? null,
      index: this.indexState, labels: this.labelState, textureIndex: this.textureState, revision: this.revision,
      textures: this.textures?.count ?? 0,
      counts: this.index ? { archives: this.index.archives.length, rows: this.index.count,
        named: this.index.names.size, labelled: this.index.labels.size } : null,
    };
  }

  // ----- navigation -----
  archiveRef(archiveIndex) {
    const chain = [];
    for (let at = archiveIndex; at >= 0; at = this.index.archives[at].parent) {
      const archive = this.index.archives[at];
      chain.unshift(archive.parent < 0 ? archive.rel : String(archive.rowId));
    }
    return chain.join('>');
  }

  async #mountRef(ref) {
    const [rel, ...rows] = ref.split('>');
    if (/(^|[\\/])\.\.([\\/]|$)/.test(rel) || /^[\\/]|^[a-z]:/i.test(rel)) fail('Invalid archive reference.');
    let key = await workspace.mountTopLevel(join(this.gameDir, rel));
    let archiveIndex = this.topByRel.get(rel);
    if (this.index && archiveIndex !== undefined) workspace.tagLibraryRows(key, this.index.archives[archiveIndex].rowStart);
    const chain = [{ ref: rel, name: basename(rel) }];
    let at = rel;
    for (const row of rows) {
      key = workspace.mountNestedRow(key, Number(row));
      at += '>' + row;
      archiveIndex = this.index && archiveIndex !== undefined ? this.childByParent.get(archiveIndex + ':' + row) : undefined;
      if (this.index && archiveIndex !== undefined) workspace.tagLibraryRows(key, this.index.archives[archiveIndex].rowStart);
      chain.push({ ref: at, name: workspace.archiveSummary(key).name });
    }
    return { key, archiveIndex, chain };
  }

  #crumbs(id, chain = null) {
    const crumbs = [{ id: 'fs:', name: 'Game folder' }];
    const [scheme, rest = ''] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
    const [path, folder = ''] = rest.split('#');
    if (scheme === 'fs') {
      let accumulated = '';
      for (const part of path.split('/').filter(Boolean)) {
        accumulated += (accumulated ? '/' : '') + part;
        crumbs.push({ id: 'fs:' + accumulated, name: part });
      }
      return crumbs;
    }
    if (scheme === 'pool') {
      const parts = path.split('/');
      let accumulated = '';
      for (const part of parts.slice(0, -1)) { accumulated += (accumulated ? '/' : '') + part; crumbs.push({ id: 'fs:' + accumulated, name: part }); }
      crumbs.push({ id: id, name: parts.at(-1) });
      return crumbs;
    }
    const [rel] = path.split('>');
    const parts = rel.split('/');
    let accumulated = '';
    for (const part of parts.slice(0, -1)) { accumulated += (accumulated ? '/' : '') + part; crumbs.push({ id: 'fs:' + accumulated, name: part }); }
    for (const link of chain ?? [{ ref: rel, name: parts.at(-1) }]) crumbs.push({ id: 'rpf:' + link.ref, name: link.name });
    let accumulatedFolder = '';
    for (const part of folder.split('/').filter(Boolean)) {
      accumulatedFolder += (accumulatedFolder ? '/' : '') + part;
      crumbs.push({ id: 'rpf:' + path + '#' + accumulatedFolder, name: part });
    }
    return crumbs;
  }

  async browse(id) {
    if (!this.gameDir) fail('Choose the game folder first.');
    if (typeof id !== 'string') fail('Invalid location.');
    const scheme = id.slice(0, id.indexOf(':'));
    const rest = id.slice(id.indexOf(':') + 1);
    if (scheme === 'fs') return this.#browseDirectory(rest);
    if (scheme === 'rpf') return this.#browseArchive(id, rest);
    if (scheme === 'pool') return this.#browsePool(id, rest);
    fail('Unknown location.');
  }

  #safeJoin(rel) {
    if (/(^|[\\/])\.\.([\\/]|$)/.test(rel) || /^[a-z]:|^[\\/]/i.test(rel)) fail('Invalid location.');
    return rel ? join(this.gameDir, rel) : this.gameDir;
  }

  #browseDirectory(rel) {
    const dir = this.#safeJoin(rel);
    const entries = readdirSync(dir, { withFileTypes: true });
    const folders = [], items = [];
    for (const entry of entries) {
      const path = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        folders.push({ name: entry.name, path, target: 'fs:' + path, node: 'dir' });
        continue;
      }
      let stat;
      try { stat = statSync(join(dir, entry.name)); } catch { continue; }
      const ext = extname(entry.name).slice(1).toLowerCase();
      const item = { key: 'f:' + path, name: entry.name, ext, size: stat.size, fullPath: path };
      if (ext === 'rpf' || ext === 'rpf9') {
        const number = this.index ? this.topByRel.get(path) : undefined;
        Object.assign(item, { node: 'archive', kind: 'localArchive', category: 'archive', typeLabel: 'RPF9 archive', target: 'rpf:' + path,
          entries: number !== undefined ? this.index.archives[number].rowCount : null });
      } else if (ext === 'ttpf') {
        Object.assign(item, { node: 'pool', kind: 'localPool', category: 'texture', typeLabel: 'Texture pool', target: 'pool:' + path });
      } else {
        Object.assign(item, { node: 'file', kind: 'localFile', category: 'other', typeLabel: ext ? ext.toUpperCase() + ' file' : 'File', target: null });
      }
      items.push(item);
    }
    folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { id: 'fs:' + rel, node: 'dir', title: rel ? basename(rel) : 'Game folder', breadcrumb: this.#crumbs('fs:' + rel),
      folders, items, archive: null, parent: rel ? 'fs:' + rel.split('/').slice(0, -1).join('/') : null,
      summary: folders.length + ' folders · ' + items.length + ' files' };
  }

  async #browseArchive(id, rest) {
    const [path, folder = ''] = rest.split('#');
    const { key, archiveIndex, chain } = await this.#mountRef(path);
    const listing = workspace.browseArchive(key, folder);
    const crumbs = this.#crumbs(id, chain);
    const base = 'rpf:' + path;
    const trail = crumbs.slice(1).map(crumb => crumb.name);
    const items = listing.entries.map(entry => this.#entryItem(entry, key, path, trail));
    const folders = listing.folders.map(item => ({ name: item.name, path: item.path, target: base + '#' + item.path, node: 'folder', count: item.count }));
    const parentPath = folder ? folder.split('/').slice(0, -1).join('/') : null;
    const parent = folder ? base + (parentPath ? '#' + parentPath : '')
      : path.includes('>') ? 'rpf:' + path.slice(0, path.lastIndexOf('>')) : 'fs:' + path.split('/').slice(0, -1).join('/');
    const info = listing.archive;
    return { id, node: 'archive', title: folder ? basename(folder) : info.name, breadcrumb: crumbs, folders, items, archive: key,
      libraryArchive: archiveIndex ?? null, parent,
      summary: info.entries.toLocaleString() + ' entries · ' + info.resolved.toLocaleString() + ' named' +
        (info.headerSignature === 'verified' ? ' · signed header' : ''),
      archiveInfo: info };
  }

  async #browsePool(id, rest) {
    const path = this.#safeJoin(rest);
    const opened = await workspace.dispatch('/api/open-pool', { path });
    const key = opened.selected;
    const listing = workspace.browseArchive(key, '');
    const trail = this.#crumbs(id).slice(1).map(crumb => crumb.name);
    const items = listing.entries.map(entry => ({
      ...entry, key: 'e:' + key + ':' + entry.id, node: 'entry', archiveKey: key, ext: 'ttpf', category: 'texture',
      typeLabel: (entry.shape ?? 'Texture') + (entry.format ? ' · ' + entry.format : ''), fullPath: trail.join('/') + '/' + entry.name,
    }));
    return { id, node: 'pool', title: basename(rest), breadcrumb: this.#crumbs(id), folders: [], items, archive: key,
      parent: 'fs:' + rest.split('/').slice(0, -1).join('/'), summary: items.length.toLocaleString() + ' textures',
      archiveInfo: listing.archive };
  }

  #entryItem(entry, key, archivePath, trail) {
    const ext = entry.kind === 'archive' ? 'rpf' : (entry.type ?? '').toLowerCase();
    const { category, label } = classify(ext, entry.kind);
    const item = { ...entry, key: 'e:' + key + ':' + entry.id, node: entry.kind === 'archive' ? 'archive' : 'entry',
      archiveKey: key, ext, category, typeLabel: label, fullPath: trail.join('/') + '/' + entry.name };
    if (entry.kind === 'archive') {
      item.target = entry.nestedAvailable ? 'rpf:' + archivePath + '>' + entry.id : null;
    }
    return item;
  }

  // Archives and texture pools opened from outside the game folder.
  browseOpened(id) {
    const [scheme, rest] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
    const [key, folder = ''] = rest.split('#');
    if (scheme !== 'open') fail('Unknown location.');
    const listing = workspace.browseArchive(key, folder);
    const info = listing.archive;
    const base = 'open:' + key;
    const trail = [info.name];
    const items = listing.entries.map(entry => info.pool
      ? { ...entry, key: 'e:' + key + ':' + entry.id, node: 'entry', archiveKey: key, ext: 'ttpf', category: 'texture',
          typeLabel: (entry.shape ?? 'Texture') + (entry.format ? ' · ' + entry.format : ''), fullPath: info.name + '/' + entry.name }
      : this.#entryItem(entry, key, '', trail));
    for (const item of items) if (item.node === 'archive') item.target = null;
    const folders = listing.folders.map(item => ({ name: item.name, path: item.path, target: base + '#' + item.path, node: 'folder', count: item.count }));
    const crumbs = [{ id: 'open:' + key, name: info.name }];
    let accumulated = '';
    for (const part of folder.split('/').filter(Boolean)) {
      accumulated += (accumulated ? '/' : '') + part;
      crumbs.push({ id: base + '#' + accumulated, name: part });
    }
    return { id, node: info.pool ? 'pool' : 'archive', title: folder ? folder.split('/').at(-1) : info.name, breadcrumb: crumbs, folders, items,
      archive: key, libraryArchive: null, parent: folder ? base + (folder.includes('/') ? '#' + folder.split('/').slice(0, -1).join('/') : '') : null,
      summary: info.entries.toLocaleString() + (info.pool ? ' textures' : ' entries') + ' · ' + info.resolved.toLocaleString() + ' named', archiveInfo: info };
  }

  // Parent chain of a library archive index, used by search results.
  trailOf(archiveIndex) {
    return this.index.archiveTrail(archiveIndex);
  }

  // ----- opening a search result -----
  async openResult({ archive, row, pool }) {
    if (typeof pool === 'string') {
      const rel = pool;
      const opened = await workspace.dispatch('/api/open-pool', { path: this.#safeJoin(rel) });
      return { key: opened.selected, entry: workspace.describeEntry(opened.selected, row), location: 'pool:' + rel };
    }
    if (!this.index) fail('The search index is not ready.');
    const ref = this.archiveRef(archive);
    const mounted = await this.#mountRef(ref);
    return { key: mounted.key, entry: workspace.describeEntry(mounted.key, row), location: 'rpf:' + ref };
  }

  // ----- search -----
  #corpus() {
    if (this.corpus) return this.corpus;
    const index = this.index;
    const rows = new Set([...index.names.keys(), ...index.labels.keys(), ...index.derived.keys()]);
    const list = [];
    for (const row of rows) {
      const name = index.nameOf(row);
      const labels = index.labels.get(row)?.labels ?? [];
      list.push({ row, text: ((name?.path ?? '') + '\n' + labels.join('\n')).toLowerCase(), name });
    }
    this.corpus = list;
    return list;
  }

  #characters() {
    if (this.characterCache) return this.characterCache;
    const index = this.index;
    const parts = [];
    for (const [rowIndex, entry] of index.labels) {
      if (index.isArchive(rowIndex)) continue;
      for (const label of entry.labels) {
        const name = label.toLowerCase();
        if (outfitPrefix(name)) parts.push({ name, rowIndex, size: index.size[rowIndex] });
      }
    }
    const byPrefix = new Map(), counts = new Map(), copies = new Map();
    for (const part of parts) {
      const prefix = outfitPrefix(part.name);
      (byPrefix.get(prefix) ?? byPrefix.set(prefix, []).get(prefix)).push(part);
      counts.set(part.name, (counts.get(part.name) ?? 0) + 1);
      (copies.get(part.name) ?? copies.set(part.name, []).get(part.name)).push(part.rowIndex);
    }
    // Shared base-body skin (arms and hands, legs and feet) has no character prefix: one entry per name, by fit tag.
    const skin = new Map();
    // The shared ped skeletons that ped clothing is skinned to: the largest copy of each body's fragment.
    const skeletons = new Map();
    for (const [rowIndex, entry] of index.labels) {
      if (index.isArchive(rowIndex)) continue;
      for (const label of entry.labels) {
        const name = label.toLowerCase();
        if (name === 'ambient_malebody' || name === 'ambient_femalebody') {
          const known = skeletons.get(name);
          if (!known || index.size[rowIndex] > known.size) skeletons.set(name, { rowIndex, size: index.size[rowIndex] });
          continue;
        }
        if (!isSkinName(name)) continue;
        const fit = fitOf(name);
        const named = skin.get(fit) ?? skin.set(fit, new Map()).get(fit);
        const record = named.get(name) ?? named.set(name, { name, rowIndex, size: index.size[rowIndex] }).get(name);
        const size = index.size[rowIndex];
        if (size > record.size || (size === record.size && rowIndex < record.rowIndex)) { record.rowIndex = rowIndex; record.size = size; }
        counts.set(name, (counts.get(name) ?? 0) + 1);
        (copies.get(name) ?? copies.set(name, []).get(name)).push(rowIndex);
      }
    }
    this.characterCache = { byPrefix, counts, copies, skin, skeletons, list: listCharacters(byPrefix) };
    return this.characterCache;
  }

  search({ query, categories = [], scope = null, limit = 2000 } = {}) {
    if (!this.index) fail('The search index is still being built.');
    if (typeof query !== 'string' || query.length > 250) fail('Enter a search of up to 250 characters.');
    const index = this.index;
    const parsed = parseQuery(query);
    const wanted = new Set(categories);
    const inScope = scope ? scopeTest(index, scope) : null;
    const matches = new Map();
    const textTokens = parsed.text;
    const consider = (row, score, how) => {
      if (inScope && !inScope(row)) return;
      const ext = index.extension(row);
      if (parsed.ext.length && !parsed.ext.includes(ext)) return;
      if (wanted.size && !wanted.has(classify(ext).category)) return;
      const previous = matches.get(row);
      if (!previous || score < previous.score) matches.set(row, { score, how });
    };
    const hasText = textTokens.length > 0 || parsed.patterns.length > 0;
    const hashes = parsed.hashes;
    if (hasText || hashes.length) {
      for (const item of this.#corpus()) {
        const text = item.text;
        let ok = true, exact = false;
        for (const token of textTokens) if (!text.includes(token)) { ok = false; break; }
        if (ok) for (const pattern of parsed.patterns) if (!pattern.test(text)) { ok = false; break; }
        if (!ok) continue;
        if (hashes.length && !hashes.every(hash => hashMatches(index, item.row, hash))) continue;
        const name = (item.name?.path ?? '').toLowerCase();
        exact = textTokens.length === 1 && (name === textTokens[0] || name.replace(/\.[^.]+$/, '') === textTokens[0]);
        const score = exact ? 0 : name && textTokens.every(token => name.startsWith(token)) ? 1 : name && textTokens.every(token => name.includes(token)) ? 2 : 3;
        consider(item.row, score, name ? (item.name.label ? 'label' : 'name') : 'label');
      }
    }
    if (!hasText && hashes.length) {
      for (let row = 0; row < index.count; row++) {
        if (hashes.every(hash => hashMatches(index, row, hash))) consider(row, 4, 'hash');
      }
    }
    if (!hasText && !hashes.length && parsed.ext.length) {
      for (let row = 0; row < index.count; row++) consider(row, 5, 'type');
    }
    const ordered = [...matches].sort((a, b) => a[1].score - b[1].score || compareRows(index, a[0], b[0]));
    const textures = this.#searchTextures(parsed, wanted, scope, limit);
    const total = ordered.length + textures.total;
    const results = ordered.slice(0, limit).map(([row, info]) => this.#result(row, info));
    for (const texture of textures.results) if (results.length < limit) results.push(texture);
    const needle = textTokens.join('_');
    const characters = !parsed.ext.length && textTokens.length && !hashes.length
      ? this.#characters().list.filter(character => textTokens.every(token => character.prefix.includes(token)) ||
          (needle && character.prefix.includes(needle))).slice(0, 50)
      : [];
    return { total, results, truncated: total > results.length, characters: characters.map(character => ({
      ...character, location: this.#characterLocation(character.prefix) })),
    complete: this.labelState.state === 'done', categories: searchCategories };
  }

  // Texture pool entries have no names, so they match by their key hash, pool path, format and size.
  #searchTextures(parsed, wanted, scope, limit) {
    const none = { total: 0, results: [] };
    const textures = this.textures;
    if (!textures || (!parsed.text.length && !parsed.patterns.length && !parsed.hashes.length)) return none;
    if (parsed.ext.some(ext => ext !== 'dds' && ext !== 'ttpf') || (wanted.size && !wanted.has('texture'))) return none;
    if (scope && scope.archive !== undefined && scope.archive !== null) return none;
    const prefix = scope && typeof scope.dir === 'string' && scope.dir ? scope.dir + '/' : '';
    const tests = [...parsed.text.map(token => value => value.includes(token)), ...parsed.patterns.map(pattern => value => pattern.test(value))];
    // Each token is tested once per pool and per format, not once per texture.
    const poolOk = textures.pools.map(rel => (prefix ? rel.startsWith(prefix) : true));
    const poolText = textures.pools.map(rel => rel.toLowerCase());
    const formatText = textures.formats.map(format => format.toLowerCase());
    const poolHits = tests.map(test => poolText.map(test));
    const formatHits = tests.map(test => formatText.map(test));
    const dimension = parsed.text.map(token => /^(\d+)x(\d+)$/.exec(token));
    const hashes = parsed.hashes;
    const hashMatch = row => hashes.every(hash => {
      const key = textures.hash(row), name = textures.nameHash(row);
      return key.startsWith(hash) || name.startsWith(hash);
    });
    const hits = [];
    let total = 0;
    for (let row = 0; row < textures.count; row++) {
      if (!poolOk[textures.pool[row]]) continue;
      if (hashes.length && !hashMatch(row)) continue;
      let ok = true;
      for (let t = 0; t < tests.length && ok; t++) {
        const dim = t < dimension.length ? dimension[t] : null;
        ok = poolHits[t][textures.pool[row]] || formatHits[t][textures.fmt[row]] ||
          Boolean(dim && Number(dim[1]) === textures.width[row] && Number(dim[2]) === textures.height[row]);
      }
      if (!ok) continue;
      total++;
      if (hits.length < limit) hits.push(row);
    }
    return { total, results: hits.map(row => this.#textureResult(row, hashes.length ? 'hash' : 'type')) };
  }

  #textureResult(row, how) {
    const textures = this.textures;
    const rel = textures.pools[textures.pool[row]];
    const name = textures.poolName(row);
    const format = textures.formats[textures.fmt[row]];
    return {
      key: 't:' + row, pool: rel, row: textures.rowId[row], archive: null, name, resolved: false, nameFromLabel: false,
      nameSource: 'Texture pool key', labels: [], hash64: textures.hash(row), hash32: null, ext: 'dds', category: 'texture',
      typeLabel: 'Texture · ' + format + ' ' + textures.width[row] + '×' + textures.height[row], size: textures.size[row],
      matchedOn: how, location: rel, fullPath: rel + '/' + name, isTexture: true,
    };
  }

  #characterLocation(prefix) {
    const { byPrefix } = this.#characters();
    const names = new Set();
    for (const part of outfitOptions(byPrefix.get(prefix) ?? [], prefix)) names.add(this.index.archiveOf(part.rowIndex));
    return [...names].map(archive => this.index.archiveTrail(archive).map(item => item.name).join('/'));
  }

  #result(row, info) {
    const index = this.index;
    const archive = index.archiveOf(row);
    const rowId = row - index.archives[archive].rowStart;
    const name = index.nameOf(row);
    const labels = index.labels.get(row)?.labels ?? [];
    const hash64 = index.hash64(row);
    const ext = index.extension(row);
    const trail = index.archiveTrail(archive).map(item => item.name);
    const typeInfo = classify(ext);
    return {
      key: 'r:' + row, archive, row: rowId, rowIndex: row,
      name: name?.path ?? hash64 + '.' + ext, resolved: Boolean(name), nameFromLabel: Boolean(name?.label), nameSource: name?.source ?? null,
      labels, hash64, hash32: index.hash32(row), ext, category: typeInfo.category, typeLabel: typeInfo.label,
      size: index.size[row], matchedOn: info.how, location: trail.join('/'),
      fullPath: trail.join('/') + '/' + (name?.path ?? hash64 + '.' + ext), sys: index.sys[row],
      archiveRef: this.archiveRef(archive),
    };
  }

  // ----- characters -----
  listCharacters(query = '') {
    if (!this.index) fail('The search index is still being built.');
    const needle = query.toLowerCase().trim();
    return this.#characters().list.filter(character => !needle || character.prefix.includes(needle))
      .map(character => ({ ...character, location: this.#characterLocation(character.prefix) }));
  }

  // The wardrobe catalogue says which albedo and normal textures each clothing drawable wears. It is found once and cached.
  #wardrobe() { return (this.wardrobeCache ??= this.#loadWardrobe()); }

  async #loadWardrobe() {
    if (!this.index) return null;
    const cachePath = join(this.indexDirectory, 'wardrobe-location.json');
    let location = null;
    try { location = JSON.parse(readFileSync(cachePath, 'utf8')); } catch { location = null; }
    const index = this.index;
    const read = async (ref, row, whole) => {
      const { key } = await this.#mountRef(ref);
      return whole ? workspace.readEntryBytes(key, row) : workspace.readEntryPrefix(key, row, 1024);
    };
    if (location?.fingerprint !== index.header.fingerprintHash) location = null;
    if (!location) {
      // Look through the metadata resources of the top-level archives for the catalogue's root block type.
      outer: for (const [archiveNumber, archive] of index.archives.entries()) {
        if (archive.parent >= 0) continue;
        for (let id = 0; id < archive.rowCount; id++) {
          const row = archive.rowStart + id;
          if (index.extension(row) !== 'zmt' || index.size[row] < 100000 || index.size[row] > 64 * 1024 * 1024) continue;
          let head;
          try { head = await read(this.archiveRef(archiveNumber), id, false); } catch { continue; }
          if (head.toString('ascii', 0, 4) !== 'PSIN') continue;
          let found = false;
          for (let at = 8; at + 16 <= head.length && !found; at += 16) {
            if (head.subarray(at, at + 8).every(byte => byte === 0x70)) break;
            found = head.readUInt32LE(at) === 0x8dcb4cf5;
          }
          if (found) { location = { ref: this.archiveRef(archiveNumber), row: id, fingerprint: index.header.fingerprintHash }; break outer; }
        }
      }
      if (!location) return null;
      try { writeFileSync(cachePath, JSON.stringify(location)); } catch { /* The next launch looks again. */ }
    }
    try {
      const catalog = decodeWardrobeCatalog(await read(location.ref, location.row, true));
      const byHash = drawableVariants(catalog);
      const uses = new Map();
      for (const list of byHash.values()) for (const variant of list) uses.set(variant.albedo, (uses.get(variant.albedo) ?? 0) + 1);
      const placeholders = new Set([...uses].filter(([key, count]) => count >= PLACEHOLDER_STATES).map(([key]) => key));
      return { byHash, byName: taggedVariants(catalog), catalog, placeholders };
    } catch {
      return null;
    }
  }

  // Every copy of each drawable, by lower-case label: library rows of the model entries that carry that label.
  #labelRows() {
    const cache = this.#characters();
    if (cache.labelRows) return cache.labelRows;
    const index = this.index, map = new Map();
    for (const [row, entry] of index.labels ?? []) {
      if (!entry || index.isArchive(row) || !MODEL_EXTENSIONS.has(index.extension(row))) continue;
      for (const label of entry.labels) {
        const key = label.toLowerCase();
        (map.get(key) ?? map.set(key, []).get(key)).push(row);
      }
    }
    cache.labelRows = map;
    return map;
  }

  // Vertices and triangles of the first detail level of each given drawable copy: [vertices, triangles], or [-1, -1] when it cannot
  // be read. A copy is read once; the counts are kept in the library folder, because reading a copy means unpacking it.
  async #detailOf(rows) {
    const path = join(this.indexDirectory, 'copy-detail.json');
    const fingerprint = this.index.header.fingerprintHash;
    if (!this.detailCache) {
      this.detailCache = new Map();
      try {
        const saved = JSON.parse(readFileSync(path, 'utf8'));
        if (saved.fingerprint === fingerprint) for (const [row, counts] of Object.entries(saved.items)) this.detailCache.set(Number(row), counts);
      } catch { /* Nothing saved yet. */ }
    }
    const missing = rows.filter(row => !this.detailCache.has(row));
    let next = 0;
    const work = async () => {
      while (next < missing.length) {
        const row = missing[next++];
        try {
          const { result } = await runWorker({ kind: 'drawableStats', archive: 'copy', name: 'copy', system_size: this.index.sys[row] }, { 'entry.bin': await this.readRow(row) });
          this.detailCache.set(row, [result.vertices, result.triangles]);
        } catch { this.detailCache.set(row, [-1, -1]); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, missing.length) }, work));
    if (missing.length) {
      // A copy that could not be read is not kept: it is tried again next time.
      const items = Object.fromEntries([...this.detailCache].filter(([, counts]) => counts[0] >= 0));
      try { writeFileSync(path, JSON.stringify({ fingerprint, items })); } catch { /* Counted again next time. */ }
    }
    return rows.map(row => this.detailCache.get(row));
  }

  // A drawable of at most one triangle is a placeholder for something that the game draws in another way (hair, eyebrows, eyelashes, beards).
  async #isPlaceholder(row) {
    const [, triangles] = (await this.#detailOf([row]))[0];
    return isPlaceholderGeometry(triangles);
  }

  // The copy of a drawable with the most geometry (see `moreDetailed`), which the size of the entries does not tell.
  async #richestOfLabel(label, fallback) {
    const found = this.#labelRows().get(label.toLowerCase()) ?? [];
    const rows = found.length ? found : [fallback];
    if (rows.length === 1) return rows[0];
    const details = await this.#detailOf(rows);
    const copies = rows.map((row, i) => ({ row, vertices: details[i][0], triangles: details[i][1], size: this.index.size[row] }));
    return copies.reduce((best, copy) => (moreDetailed(copy, best) ? copy : best)).row;
  }

  // Texture variants for a drawable: states that name its archive hash (any detail-level copy) or list its joaat name hash.
  // `own` is the character's own wardrobe kit (see #outfits). It comes first: a cutscene character's face is listed there, by the
  // name of its head drawable, and in no other catalogue.
  #variantsOf(wardrobe, name, rows, own = null) {
    if (!wardrobe && !own) return [];
    const seen = new Set(), list = [];
    const add = variant => {
      // The placeholder albedo would paint the garment black over its real fabric shade map, so it counts as no albedo.
      if (wardrobe?.placeholders?.has(variant.albedo)) variant = { ...variant, albedo: NO_TEXTURE };
      const key = variant.albedo + variant.normal + variant.extra;
      if (!seen.has(key)) { seen.add(key); list.push(variant); }
    };
    const nameHash = parseInt(joaatName32(Buffer.from(name)), 16);
    for (const source of [own, wardrobe]) {
      if (!source) continue;
      for (const rowIndex of rows) for (const variant of source.byHash.get(this.index.hash64(rowIndex)) ?? []) add(variant);
      for (const variant of source.byName.get(nameHash) ?? []) add(variant);
    }
    return list.slice(0, 64);
  }

  async characterParts(prefix, outfitId = null) {
    const { byPrefix, counts, copies: copyRows, skin } = this.#characters();
    const options = outfitOptions(byPrefix.get(prefix) ?? [], prefix);
    if (!options.length) fail('No drawable labels use the prefix ' + prefix + '.');
    const look = legacyLook(options);
    const wardrobe = await this.#wardrobe();
    const index = this.index;
    // The character's own wardrobe kit lists real outfits. One of them is worn by default, so no rule has to guess.
    const outfits = look ? null : await this.#outfits(prefix);
    const withVariants = options.map(option => ({ option, variants: this.#variantsOf(wardrobe, option.name, copyRows.get(option.name) ?? [option.rowIndex], outfits?.own) }));
    // A part with no catalogue entry would render without colour, so prefer one that has an entry within its slot.
    const defaults = new Set(look ?? options.filter(option => option.default).map(option => option.rowIndex));
    const outfit = outfits?.list.find(item => item.id === outfitId) ?? outfits?.list.find(item => item.id === outfits.defaultId) ?? null;
    const worn = new Map();
    if (outfit) {
      defaults.clear();
      const known = new Map(withVariants.map(item => [item.option.rowIndex, item]));
      for (const item of outfit.items) {
        if (!worn.has(item.rowIndex)) worn.set(item.rowIndex, item);
        if (known.has(item.rowIndex)) continue;
        const entry = { option: { rowIndex: item.rowIndex, name: item.label, size: item.size, group: item.group, label: item.label, default: false }, variants: [] };
        withVariants.push(entry);
        known.set(item.rowIndex, entry);
      }
      const covered = new Set();
      for (const item of pickLook(outfit.items)) { defaults.add(item.rowIndex); covered.add(item.group); }
      // Outfits dress the body but do not choose the face: the character's own head stays unless the outfit names one.
      for (const option of options) if (option.default && ['head', 'head eyes', 'lashes'].includes(option.group) && !covered.has(option.group)) defaults.add(option.rowIndex);
    }
    if (!look) {
      for (const item of (outfit ? [] : withVariants)) {
        if (!defaults.has(item.option.rowIndex) || item.variants.length) continue;
        const better = withVariants.find(other => other.option.group === item.option.group && other.variants.length &&
          !other.option.label.includes('_alt_'));
        if (better) { defaults.delete(item.option.rowIndex); defaults.add(better.option.rowIndex); }
      }
      // Under an outer layer the default top is a light underlayer (tee, tank top, bra). A hoodie or sweatshirt under a
      // jacket would be a second jacket.
      if (!outfit && withVariants.some(({ option }) => defaults.has(option.rowIndex) && option.group === 'outer') &&
          !withVariants.some(({ option }) => defaults.has(option.rowIndex) && option.group === 'top')) {
        const tops = withVariants.filter(({ option }) => option.group === 'top' && !option.label.includes('_alt_') && !option.label.includes('holster'));
        for (const word of ['tshirt', 'tanktop', 'bra', 'blouse', 'shirt']) {
          const matches = tops.filter(({ option }) => option.label.startsWith(word));
          const pick = matches.find(item => item.variants.some(variant => variant.albedo !== NO_TEXTURE)) ?? matches[0];
          if (pick) { defaults.add(pick.option.rowIndex); break; }
        }
      }
      // A modular character is dressed over the shared arms, hands, legs and feet, which the character's own labels do not list.
      const available = skin.get(fitOf(options[0].name));
      if (available) {
        const chosen = group => withVariants.find(({ option }) => defaults.has(option.rowIndex) && option.group === group)?.option;
        for (const option of skinOptions([...available.values()], chosen('outer') ?? chosen('top') ?? chosen('full'), chosen('bottom'))) {
          withVariants.push({ option, variants: [] });
          if (option.default) defaults.add(option.rowIndex);
        }
      }
    }
    return {
      prefix, legacy: Boolean(look), wardrobe: Boolean(wardrobe),
      colours: fabricColours.list.map(({ id, name }) => ({ id, name })),
      outfits: (outfits?.list ?? []).map(item => ({ id: item.id, label: item.label })),
      outfit: outfit?.id ?? null,
      parts: withVariants.map(({ option, variants }) => {
        const archive = index.archiveOf(option.rowIndex);
        // A part of the outfit wears the textures that the outfit names for it.
        const item = worn.get(option.rowIndex);
        const appearance = item ? {
          albedo: wardrobe?.placeholders?.has(item.appearance.albedo) ? NO_TEXTURE : item.appearance.albedo,
          normal: item.appearance.normal, extra: item.appearance.extra,
          palette: (item.tint?.palette ?? 0).toString(16).padStart(8, '0'),
        } : null;
        // Garments with no colour texture in the catalogue and no layered-material preset are coloured by the game at run time, so the
        // viewer picks one. A garment with a preset has its colour in the game's data (see `assembleCharacter`).
        const tintable = !look && tintableGroups.has(option.group) && !item?.garment &&
          (appearance ? appearance.albedo === NO_TEXTURE : variants.every(variant => variant.albedo === NO_TEXTURE));
        return {
          appearance, tint: item?.tint ?? null, cull: item?.cull ?? null, garment: item?.garment ?? null, hair: item?.hair ?? null,
          rowIndex: option.rowIndex, archive, row: option.rowIndex - index.archives[archive].rowStart, name: option.name,
          group: option.group, label: option.label, size: option.size, default: defaults.has(option.rowIndex),
          copies: counts.get(option.name) ?? 1, variants: appearance ? 0 : variants.filter(variant => variant.albedo !== NO_TEXTURE).length,
          tintable, colour: tintable ? (item?.tint && item.tint.rows[0] !== 255 ? 'game' : fabricColours.defaultFor(option.label)) : null,
          location: index.archiveTrail(archive).map(item => item.name).join('/'), ref: this.archiveRef(archive),
        };
      }),
    };
  }

  // The clothing material library of data.rpf (a PSO whose root struct is 8419ab01; a smaller one with the same root holds the weapons)
  // and the file of parameter defaults beside it (root e5f515b3): library rows, found once and remembered.
  async #matlibRows() {
    const index = this.index;
    const cachePath = join(this.indexDirectory, 'matlib-location.json');
    try {
      const saved = JSON.parse(readFileSync(cachePath, 'utf8'));
      if (saved.fingerprint === index.header.fingerprintHash && 'appearance' in saved) return saved;
    } catch { /* look for them */ }
    const archiveNumber = index.archives.findIndex(archive => archive.parent < 0 && archive.rel === 'data.rpf');
    if (archiveNumber < 0) return null;
    const archive = index.archives[archiveNumber];
    // `appearance`: the appearance library (root of hair colour presets, struct 6f03dd54), the largest PSO that holds that struct.
    const found = { fingerprint: index.header.fingerprintHash, library: null, defaults: null, appearance: null };
    let largest = 0, largestAppearance = 0;
    for (let id = 0; id < archive.rowCount; id++) {
      const row = archive.rowStart + id;
      const size = index.size[row];
      if (index.extension(row) !== 'zmt' || size < 256 || size > 64 * 1024 * 1024) continue;
      let head;
      try { head = await this.readRowPrefix(row, 32768); } catch { continue; }
      if (head.toString('ascii', 0, 4) !== 'PSIN') continue;
      for (let at = 8; at + 16 <= head.length; at += 16) {
        if (head.subarray(at, at + 8).every(byte => byte === 0x70)) break;
        const type = head.readUInt32LE(at);
        if (type === 0x8419ab01 && size > largest) { largest = size; found.library = row; }
        if (type === 0xe5f515b3 && size < 65536) found.defaults = row;
        if (type === 0x6f03dd54 && size > largestAppearance) { largestAppearance = size; found.appearance = row; }
      }
    }
    if (found.library === null) return null;
    try { writeFileSync(cachePath, JSON.stringify(found)); } catch { /* The next launch looks again. */ }
    return found;
  }

  // The two stored colours of each hair colour preset (hex name hashes), as sRGB bytes: the dark values that a hair shader which scatters light
  // takes (the worker shows their square root). Read from the appearance library of data.rpf once, kept in the library folder. Missing
  // presets are left out.
  async #hairColours(presets) {
    const index = this.index;
    const path = join(this.indexDirectory, 'hair-colours-2.json');
    let cache = { fingerprint: index.header.fingerprintHash, asked: [], colours: {} };
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (saved.fingerprint === cache.fingerprint) cache = saved;
    } catch { /* start a new cache */ }
    const missing = [...new Set(presets)].filter(id => !cache.asked.includes(id));
    if (missing.length) {
      try {
        const rows = await this.#matlibRows();
        if (rows?.appearance != null) {
          const { result } = await runWorker({ kind: 'hairPresets', archive: join(this.gameDir, 'data.rpf'), name: 'hair presets', presets: missing }, { 'entry.bin': await this.readRow(rows.appearance) });
          for (const [id, { a, b }] of Object.entries(result.presets)) cache.colours[id] = { a, b };
          cache.asked.push(...missing);
          try { writeFileSync(path, JSON.stringify(cache)); } catch { /* It is read again next time. */ }
        }
      } catch { /* the hair keeps a neutral colour */ }
    }
    return cache.colours;
  }

  // The face network of a head: its graph (`zcg`) and constants (`zcgc`) are stored under the name id of the head drawable. Null when the
  // head has none (shared base heads and heads of other characters keep theirs elsewhere).
  #faceRows(name) {
    const index = this.index;
    const hash = murmurName64(Buffer.from(name.toLowerCase()));
    const rows = index.rowsWithHash(parseInt(hash.slice(0, 8), 16), parseInt(hash.slice(8), 16));
    const largest = extension => rows.filter(row => index.extension(row) === extension).sort((a, b) => index.size[b] - index.size[a])[0];
    const graph = largest('zcg'), constants = largest('zcgc');
    return graph === undefined || constants === undefined ? null : { graph, constants };
  }

  // Library rows of the strand grooms of a hair, brow, lash or beard placeholder (`<name>_full`): files whose name id is that of
  // `<name>_<piece word><number>`.
  #hairPieces(placeholder) {
    const index = this.index;
    const base = placeholder.toLowerCase().replace(/_full$/, '');
    const rows = [];
    for (const word of PIECE_WORDS) {
      for (const number of WORD_NUMBERS) {
        const hash = murmurName64(Buffer.from(`${base}_${word}${number}`));
        for (const row of index.rowsWithHash(parseInt(hash.slice(0, 8), 16), parseInt(hash.slice(8), 16))) {
          if (index.extension(row) === 'zsm' && !rows.some(item => item.row === row)) rows.push({ row, name: `${base}_${word}${number}` });
        }
      }
    }
    return rows;
  }

  // The reduced fabric library for garment presets (hex ids), as the bytes of the JSON file that the worker's `model` request reads, or
  // null when the library cannot be read. Presets are taken out of the 17 MB library once and kept in the library folder.
  async #fabricLibrary(presets) {
    const index = this.index;
    const path = join(this.indexDirectory, 'garment-fabrics.json');
    let cache = { fingerprint: index.header.fingerprintHash, asked: [], library: { presets: {}, base: {}, tiles: {}, profiles: {}, defaults: {} } };
    try {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      if (saved.fingerprint === cache.fingerprint) cache = saved;
    } catch { /* start a new cache */ }
    const missing = [...new Set(presets)].filter(id => !cache.asked.includes(id));
    if (missing.length) {
      try {
        const rows = await this.#matlibRows();
        if (!rows) return null;
        const files = { 'entry.bin': await this.readRow(rows.library) };
        const request = { kind: 'garmentLibrary', archive: join(this.gameDir, 'data.rpf'), name: 'garment library', presets: missing };
        if (rows.defaults !== null) { files['defaults.bin'] = await this.readRow(rows.defaults); request.defaults = 'defaults.bin'; }
        const { files: out } = await runWorker(request, files);
        const part = JSON.parse(out['fabrics.json'].toString('utf8'));
        for (const key of ['presets', 'base', 'tiles', 'profiles']) Object.assign(cache.library[key], part[key]);
        if (part.defaults && Object.keys(part.defaults.floats ?? {}).length) cache.library.defaults = part.defaults;
        cache.asked.push(...missing);
        try { writeFileSync(path, JSON.stringify(cache)); } catch { /* It is read again next time. */ }
      } catch { return null; }
    }
    // Only the presets that were asked for go to the worker, with what they name.
    const wanted = new Set(presets.map(id => parseInt(id, 16)));
    const library = { presets: {}, base: {}, tiles: {}, profiles: {}, defaults: cache.library.defaults };
    for (const id of wanted) {
      const preset = cache.library.presets[id];
      if (!preset) continue;
      library.presets[id] = preset;
      for (const base of preset.bases) if (base && cache.library.base[base]) library.base[base] = cache.library.base[base];
      for (const tile of [...preset.tiles, ...preset.bases.map(base => cache.library.base[base]?.tiles[0])]) if (tile && cache.library.tiles[tile]) library.tiles[tile] = cache.library.tiles[tile];
    }
    return Buffer.from(JSON.stringify(library));
  }

  // The ped tint palettes (21 colour ramps) from textures.rpf, as Map(joaat of the name -> { width, height, rgba }). They are
  // decoded once by the worker and kept in the library folder. Null when they cannot be found.
  #palettes() {
    return (this.paletteCache ??= this.#loadPalettes().catch(() => null));
  }

  async #loadPalettes() {
    const directory = join(this.indexDirectory, 'palettes');
    const listPath = join(directory, 'palettes.json');
    const fingerprint = this.index.header.fingerprintHash;
    const read = () => {
      const list = JSON.parse(readFileSync(listPath, 'utf8'));
      if (list.fingerprint !== fingerprint) throw new Error('The palettes are from another game build.');
      return new Map(list.items.map(item => [parseInt(item.hash, 16), { width: item.width, height: item.height, rgba: readFileSync(join(directory, item.file)) }]));
    };
    try { return read(); } catch { /* decode them */ }
    const index = this.index;
    const dictionaries = index.archives.findIndex(archive => archive.parent < 0 && archive.rel === 'textures.rpf');
    let found = null;
    scan: for (let number = 0; number < index.archives.length; number++) {
      const archive = index.archives[number];
      if (archive.parent !== dictionaries) continue;
      for (let row = archive.rowStart; row < archive.rowStart + archive.rowCount; row++) {
        if (index.extension(row) !== 'ztd') continue;
        // The names of a dictionary's textures are in its system page.
        const prefix = await this.readRowPrefix(row, Math.min(Math.max(index.sys[row], 4096), 1048576));
        if (prefix.includes('ped_tint_generic_clean')) { found = row; break scan; }
      }
    }
    if (found === null) return null;
    const bytes = await this.readRow(found);
    const preview = await buildAssetPreview({ kind: 'tintPalettes', archive: join(this.gameDir, 'textures.rpf'), name: 'ped tint palettes', system_size: index.sys[found] }, bytes, null, []);
    try {
      mkdirSync(directory, { recursive: true });
      const folder = previewFolder(preview.id);
      for (const item of preview.items) copyFileSync(join(folder, item.file), join(directory, item.file));
      writeFileSync(listPath, JSON.stringify({ fingerprint, items: preview.items }));
    } finally { discardPreview(preview.id); }
    return read();
  }

  // The outfits of a character's own wardrobe kit (<character>.zkit): { list: [{ id, label, items }], defaultId }, or null
  // when the character has no kit.
  async #outfits(prefix) {
    if (this.kitCache.has(prefix)) return this.kitCache.get(prefix);
    let result = null;
    try {
      const index = this.index;
      const hash = murmurName64(Buffer.from(prefix));
      const rows = index.rowsWithHash(parseInt(hash.slice(0, 8), 16), parseInt(hash.slice(8), 16)).filter(row => index.extension(row) === 'zkit');
      if (rows.length) {
        const row = rows.sort((a, b) => index.size[b] - index.size[a])[0];
        const catalog = decodeWardrobeCatalog(await this.readRow(row));
        // `own`: the texture sets that the kit gives to drawables, by archive hash and by name (the face presets of its heads).
        result = { ...this.#resolveOutfits(catalog), own: { byHash: drawableVariants(catalog), byName: taggedVariants(catalog) } };
      }
    } catch { result = null; }
    this.kitCache.set(prefix, result);
    return result;
  }

  // Name hash (joaat) of every model label, for presets that list their drawables by name.
  #drawableNames() {
    const cache = this.#characters();
    if (cache.drawableNames) return cache.drawableNames;
    const index = this.index;
    const names = new Map();
    for (const [row, entry] of index.labels) {
      if (index.isArchive(row) || !['zdd', 'zdr', 'zft'].includes(index.extension(row))) continue;
      for (const label of entry.labels) {
        const key = parseInt(joaatName32(Buffer.from(label.toLowerCase())), 16);
        const known = names.get(key);
        if (known === undefined || index.size[row] > index.size[known]) names.set(key, row);
      }
    }
    cache.drawableNames = names;
    return names;
  }

  #resolveOutfits(catalog) {
    const index = this.index;
    const names = this.#drawableNames();
    const modelExtensions = new Set(['zdd', 'zdr', 'zft']);
    // The largest copy (highest detail) of the model with this archive hash.
    const rowOf = hash => {
      let best = null;
      for (const row of index.rowsWithHash(parseInt(hash.slice(0, 8), 16), parseInt(hash.slice(8), 16))) {
        if (!modelExtensions.has(index.extension(row))) continue;
        if (best === null || index.size[row] > index.size[best] || (index.size[row] === index.size[best] && row < best)) best = row;
      }
      return best;
    };
    const labelOf = row => index.labelOrPath(row)?.toLowerCase() ?? null;
    // The cull drawable that a state names (an archive hash), as a library row; null when it names none or the entry is not in the index.
    const cullOf = hash => {
      if (hash === NO_TEXTURE) return null;
      const rows = index.rowsWithHash(parseInt(hash.slice(0, 8), 16), parseInt(hash.slice(8), 16)).filter(row => modelExtensions.has(index.extension(row)));
      return rows.length ? rows.sort((a, b) => index.size[b] - index.size[a] || a - b)[0] : null;
    };
    const list = [];
    for (const root of outfitRoots(catalog)) {
      const items = [];
      const seen = new Set();
      for (const { preset, state } of expandKit(catalog, root)) {
        const state_ = wornState(catalog, preset, state);
        const rows = [];
        if (state_.drawable !== NO_TEXTURE) { const row = rowOf(state_.drawable); if (row !== null) rows.push(row); }
        else for (const name of state_.names) { const row = names.get(name); if (row !== undefined) rows.push(row); }
        for (const row of rows) {
          const label = labelOf(row);
          if (!label || seen.has(row)) continue;
          seen.add(row);
          items.push({ rowIndex: row, label, group: partGroup(label), size: index.size[row], cull: cullOf(state_.cull),
            appearance: { albedo: state_.albedo, normal: state_.normal, extra: state_.extra }, tint: state_.tint, garment: state_.garment, hair: state_.hair });
        }
      }
      if (pickLook(items).length) list.push({ id: root.id, items, label: describeOutfit(items) });
    }
    return { list, defaultId: defaultOutfitId(list) };
  }

  // The resolved outfits of a character, for inspection.
  async outfitsDebug(prefix) { return this.#outfits(prefix); }

  // The decoded bytes of one indexed entry (a library row index).
  async readRow(rowIndex, limit = 64 * 1024 * 1024) {
    const archive = this.index.archiveOf(rowIndex);
    const { key } = await this.#mountRef(this.archiveRef(archive));
    return workspace.readEntryBytes(key, rowIndex - this.index.archives[archive].rowStart, limit);
  }

  // The first bytes of one indexed entry, without decoding the rest of it.
  async readRowPrefix(rowIndex, length = 4096) {
    const archive = this.index.archiveOf(rowIndex);
    const { key } = await this.#mountRef(this.archiveRef(archive));
    return workspace.readEntryPrefix(key, rowIndex - this.index.archives[archive].rowStart, length);
  }

  // Assemble arbitrary archive rows (library row indexes) on one skeleton, without wardrobe textures.
  async assembleRowIndexes(rowIndexes) {
    const assembly = [];
    for (const rowIndex of rowIndexes) {
      const archive = this.index.archiveOf(rowIndex);
      const mounted = await this.#mountRef(this.archiveRef(archive));
      assembly.push({ archive: mounted.key, entry: rowIndex - this.index.archives[archive].rowStart, index: null, detail: null });
    }
    return workspace.assembleParts(assembly, null);
  }

  // `clip` ({ rowIndex, index }) poses the assembled character with one clip of an indexed clip dictionary.
  async assembleCharacter({ prefix, rows, variants = {}, colours = {}, clip = null, outfit = null, extraRows = [], cull = false }) {
    const { parts, legacy } = await this.characterParts(prefix, outfit);
    const picked = rows?.length ? parts.filter(part => rows.includes(part.rowIndex)) : parts.filter(part => part.default);
    // With the cull drawables the skin under each garment is left out exactly, so the shared skin is used whole: the game's pre-cut variants
    // (`hand_…_tshirt_a02`) leave out what one cut of garment covers, and under a garment with another cut they leave a hole once it moves.
    const chosen = cull ? [...new Set(picked.map(part => (skinGroups.has(part.group) ? uncutSkin(part, parts) : part)))] : picked;
    if (!chosen.length) fail('Choose at least one part.');
    // The first part's meshes carry no part name in the model, so parts that are coloured afterwards (skin, fabric) go later.
    // Garments coloured through a tint palette (a tint mask as colour texture) are found by their part name too.
    // The head also: the garment fit takes its neck from it by name.
    const plain = part => !part.tintable && !part.garment && !skinGroups.has(part.group) && part.group !== 'head' && !(part.tint && part.appearance && part.appearance.albedo !== NO_TEXTURE);
    const ordered = [...chosen.filter(plain), ...chosen.filter(part => !plain(part))];
    // The copy of each part that the model is built from: the one with the most geometry (the list offers one copy of each drawable,
    // chosen by entry size, which cannot tell the detail levels apart).
    const copyOf = new Map();
    for (const part of ordered) copyOf.set(part, await this.#richestOfLabel(part.name, part.rowIndex));
    // Hair, eyebrows, eyelashes and beards are drawn by the game's groom system, and their drawables are placeholders of a single triangle.
    // Such a triangle shows as a speck and carries nothing, so it is not assembled (unless there is nothing else).
    const solid = [];
    for (const part of ordered) if (!(await this.#isPlaceholder(copyOf.get(part)))) solid.push(part);
    const wanted = solid.length ? solid : ordered;
    const placeholders = ordered.filter(part => !wanted.includes(part)).map(part => part.name);
    const wardrobe = await this.#wardrobe();
    const own = legacy ? null : (await this.#outfits(prefix))?.own ?? null;
    const { copies: copyRows } = this.#characters();
    const assembly = [];
    const textured = [];
    const fabrics = [];
    const masks = [];
    const presets = [];
    const faceFiles = {};
    let head = null;
    for (const part of wanted) {
      const copy = copyOf.get(part);
      const copyArchive = this.index.archiveOf(copy);
      const mounted = await this.#mountRef(this.archiveRef(copyArchive));
      const entry = { archive: mounted.key, entry: copy - this.index.archives[copyArchive].rowStart, index: null, detail: null };
      const found = part.appearance ? [] : this.#variantsOf(wardrobe, part.name, copyRows.get(part.name) ?? [part.rowIndex], own);
      const choice = part.appearance ?? found[Math.min(Math.max(Number(variants[part.rowIndex]) || 0, 0), Math.max(found.length - 1, 0))];
      if (choice) {
        entry.appearance = { albedo: choice.albedo, normal: choice.normal, extra: choice.extra, palette: typeof choice.palette === 'string' ? choice.palette : choice.palette.toString(16).padStart(8, '0') };
        // The garment's colour: the layered-material preset that its item names.
        if (part.garment) { entry.appearance.preset = part.garment; presets.push(part.garment); }
        if (choice.albedo !== NO_TEXTURE || choice.normal !== NO_TEXTURE) textured.push(part.name);
        if (part.group === 'head' && choice.albedo !== NO_TEXTURE && !part.label.endsWith('_eyes')) head ??= choice.albedo;
        // A garment with a tint and a colour texture: the texture may be a tint mask, which finishAssembly colours.
        if (choice.albedo !== NO_TEXTURE && part.tint) masks.push({ name: part.name, tint: part.tint });
      }
      if (part.tintable) fabrics.push({ name: part.name, colour: colours[part.rowIndex] ?? part.colour, tint: part.tint });
      // The expression shape keys of a head come from its face network.
      if (part.group === 'head' && !part.label.endsWith('_eyes') && !faceFiles['face-graph-0.bin']) {
        const rows = this.#faceRows(part.name);
        if (rows) {
          faceFiles['face-graph-0.bin'] = await this.readRow(rows.graph);
          faceFiles['face-constants-0.bin'] = await this.readRow(rows.constants);
          entry.face = { graph: 'face-graph-0.bin', graph_system: this.index.sys[rows.graph], constants: 'face-constants-0.bin', constants_system: this.index.sys[rows.constants] };
        }
      }
      assembly.push(entry);
    }
    // The invisible cull drawable of each worn garment (`<garment>_cull_00`), which says what skin the garment covers.
    const culls = cull ? await this.#cullRows(wanted) : [];
    // Other drawables that share the character's skeleton, as plain rows.
    for (const rowIndex of [...extraRows, ...culls]) {
      const archive = this.index.archiveOf(rowIndex);
      const mounted = await this.#mountRef(this.archiveRef(archive));
      assembly.push({ archive: mounted.key, entry: rowIndex - this.index.archives[archive].rowStart, index: null, detail: null });
    }
    // Modular ped clothing is skinned to the shared ped skeleton, which the worker cannot look up by itself.
    const skeletons = [];
    if (!legacy) {
      for (const [name, female] of [['ambient_malebody', false], ['ambient_femalebody', true]]) {
        const found = this.#characters().skeletons.get(name);
        if (!found) continue;
        const archive = this.index.archiveOf(found.rowIndex);
        const mounted = await this.#mountRef(this.archiveRef(archive));
        skeletons.push({ archive: mounted.key, entry: found.rowIndex - this.index.archives[archive].rowStart, female });
      }
    }
    let clipSource = null;
    if (clip) {
      const archive = this.index.archiveOf(clip.rowIndex);
      const mounted = await this.#mountRef(this.archiveRef(archive));
      clipSource = { archive: mounted.key, entry: clip.rowIndex - this.index.archives[archive].rowStart, index: Number(clip.index) || 0 };
    }
    // The layered-material presets of the garments, reduced to a file for the worker (null when the library cannot be read).
    const library = presets.length ? await this.#fabricLibrary(presets) : null;
    // Without the library the garments with a preset and no colour texture are coloured the old way, from their tint.
    if (!library) {
      for (const part of wanted) {
        if (part.garment && !part.tintable && tintableGroups.has(part.group) && (part.appearance?.albedo ?? NO_TEXTURE) === NO_TEXTURE) {
          fabrics.push({ name: part.name, colour: part.tint && part.tint.rows[0] !== 255 ? 'game' : fabricColours.defaultFor(part.label), tint: part.tint });
        }
      }
    }
    // The strand hair of the placeholders: the groom files of each, with the colour that the item's hair preset gives.
    const hair = [], hairFiles = {};
    const hairParts = ordered.filter(part => !wanted.includes(part));
    if (hairParts.length) {
      const colours = await this.#hairColours(hairParts.map(part => part.hair).filter(Boolean));
      const fallback = colours[hairParts.find(part => part.group === 'hair' && part.hair)?.hair] ?? null;
      for (const part of hairParts) {
        // Without a preset: a neutral dark brown (stored values; the worker shows their square root).
        const { a, b } = colours[part.hair] ?? fallback ?? { a: [16, 11, 9], b: [16, 11, 9] };
        for (const { row, name } of this.#hairPieces(part.name)) {
          if (hair.length >= MAX_HAIR_PIECES || this.index.size[row] > 1024 * 1024) continue;
          const file = `hair-${hair.length}.bin`;
          hairFiles[file] = await this.readRow(row);
          hair.push({ file, system_size: this.index.sys[row], name, a, b });
        }
      }
    }
    const result = await workspace.assembleParts(assembly, clipSource, skeletons, library, { hair, hairFiles: { ...hairFiles, ...faceFiles } });
    const palettes = fabrics.some(item => item.tint) || masks.length ? await this.#palettes() : null;
    const finished = finishAssembly(result.id, { head, fabrics, masks, palettes, skin: wanted.filter(part => skinGroups.has(part.group)).map(part => part.name) });
    const worn = wanted.filter(isWornGarment).map(part => part.name);
    const culled = cull ? this.#cullPreview(result.id, worn) : null;
    return { result, parts: wanted.map(part => part.name), placeholders, textured, ...finished, culled };
  }

  // Library rows of the cull drawables of the worn garments. A garment that an outfit names wears the cull drawable that its state names. For
  // any other, the copy with the most geometry of `<name without _full>_cull_00`.
  async #cullRows(parts) {
    const labels = this.#labelRows();
    const rows = [];
    for (const part of parts) {
      let row = part.cull ?? null;
      if (row === null) {
        const match = /^(.*)_full$/.exec(part.name.toLowerCase());
        const label = match ? match[1] + CULL_SUFFIX : null;
        const found = label ? labels.get(label) : null;
        if (found?.length) row = await this.#richestOfLabel(label, found[0]);
      }
      if (row !== null && !rows.includes(row)) rows.push(row);
    }
    return rows;
  }

  // Finishes the model for the animation player: tight garments follow the skin they lie on, and the skin that the garments cover is left
  // out. Returns the counts, or null when nothing changed.
  #cullPreview(id, worn) {
    try {
      const folder = previewFolder(id);
      if (!folder) return null;
      const path = join(folder, 'model.glb');
      const fit = fitGarments(parseGlb(new Uint8Array(readFileSync(path))), { garments: worn });
      const { model, stats } = cullBody(fit.model);
      if (!stats && !fit.stats) return null;
      writeFileSync(path, packGlb(model));
      return { ...(stats ?? {}), fit: fit.stats };
    } catch { return null; }
  }
}

// ----- query parsing -----
function wildcardToPattern(token) {
  const source = token.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(source, 'i');
}

export function parseQuery(query) {
  const tokens = [...query.matchAll(/"([^"]+)"|(\S+)/g)].map(match => (match[1] ?? match[2]).toLowerCase());
  const parsed = { text: [], patterns: [], hashes: [], ext: [] };
  for (const token of tokens) {
    const prefixed = /^(ext|type):(.+)$/.exec(token);
    if (prefixed) { parsed.ext.push(...prefixed[2].split(',').map(value => value.replace(/^\./, ''))); continue; }
    const explicit = /^(?:hash:|0x)([0-9a-f]{4,16})$/.exec(token);
    if (explicit) { parsed.hashes.push(explicit[1]); continue; }
    if (/^(?=.*\d)(?:[0-9a-f]{8}|[0-9a-f]{16})$/.test(token)) { parsed.hashes.push(token); continue; }
    if (token.includes('*') || token.includes('?')) { parsed.patterns.push(wildcardToPattern(token)); continue; }
    parsed.text.push(token);
  }
  return parsed;
}

function hashMatches(index, row, prefix) {
  const hi = index.hi[row].toString(16).padStart(8, '0');
  const lo = index.lo[row].toString(16).padStart(8, '0');
  const h32 = index.flags[row] & 2 ? '' : index.h32[row].toString(16).padStart(8, '0');
  return (hi + lo).startsWith(prefix) || (h32 && h32.startsWith(prefix));
}

function compareRows(index, a, b) {
  const first = index.nameOf(a)?.path ?? '', second = index.nameOf(b)?.path ?? '';
  return first < second ? -1 : first > second ? 1 : a - b;
}

function scopeTest(index, scope) {
  if (scope.archive !== undefined && scope.archive !== null) {
    const included = new Set([scope.archive]);
    index.archives.forEach((archive, number) => { if (included.has(archive.parent)) included.add(number); });
    return row => included.has(index.archiveOf(row));
  }
  if (typeof scope.dir === 'string') {
    const prefix = scope.dir ? scope.dir + '/' : '';
    return row => index.archives[index.archiveOf(row)].rel.startsWith(prefix);
  }
  return null;
}
