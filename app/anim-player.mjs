// The animation player: browse the ped and player clips of the game, play one on a demo character, look at its rig, and export it at 30 fps.
// The heavy work is elsewhere: the worker decodes a clip's tracks, anim-bake.mjs turns them into 30 fps keys (with mirror and root motion),
// and the main process puts the result into a GLB or FBX. This file is the window, the three.js scene and the controls.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { useEightInfluences } from './skin-influences.mjs';
import { VirtualList } from './virtual-list.mjs';
import { prepareRigs } from './rig-stack.mjs';
import { bake, parseTracks } from './anim-bake.mjs';
import { parseGlb, skeletonOf } from './glb-animation.mjs';
import { createTimeline, sampleChannel, FPS } from './anim-timeline.mjs';
import { expressionPanel } from './expression-panel.mjs';
import { bodyPanel } from './body-panel.mjs';
import { rigInputs } from './body-controls.mjs';

const CHARACTERS = [['Jason', 'player_story000_01'], ['Lucia', 'player_story000_00']];

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
const labelled = (text, control) => { const label = make('label', 'anim-check'); label.append(control, make('span', '', text)); return label; };
const checkbox = checked => { const input = make('input'); input.type = 'checkbox'; input.checked = checked; return input; };
const button = (text, onClick, className = '') => { const b = make('button', className, text); b.type = 'button'; b.addEventListener('click', onClick); return b; };
const shortName = name => name.split('@').slice(1).join('@') || name;
// The end of a name tells the sets apart; the group is already chosen above the list.
const tailName = name => name.split('@').slice(-3).join(' › ');

export function setupAnimationPlayer({ lib, notify }) {
  const dialog = document.getElementById('anim-dialog');
  let ui = null;
  let stage = null;      // the three.js scene, created when the window opens
  let model = null;      // the shown character
  let dictionaries = { rows: [], names: [], groups: [], checked: null };
  let clip = null;       // { rowIndex, index, name, seconds, tracks (parsed), stats }
  let baked = null, channels = [];
  let rigs = null, rigsTicket = 0;
  let fullscreen = false, countNote = '';
  let dictionaryTicket = 0, clipTicket = 0, modelTicket = 0;
  const timeline = createTimeline();
  const options = { rootMotion: false, mirror: false, helperBones: true, controls: new Map() };
  // The camera view last chosen; `dirty` once the user has orbited, so that a new clip does not take the camera away from them.
  const view = { name: 'quarter', dirty: false };

  // ----- the window -----
  function build() {
    if (ui) return;
    ui = {};
    const shell = make('div', 'anim-shell');
    ui.top = make('header', 'anim-top');
    ui.top.append(make('h2', '', 'Animation player'));
    ui.character = make('select'); ui.character.setAttribute('aria-label', 'Demo character');
    for (const [name, prefix] of CHARACTERS) { const o = make('option', '', name); o.value = prefix; ui.character.append(o); }
    ui.character.addEventListener('change', () => loadCharacter({ prefix: ui.character.value }));
    ui.find = make('input'); ui.find.type = 'search'; ui.find.placeholder = 'Other character, e.g. cs_lucia'; ui.find.maxLength = 100; ui.find.setAttribute('aria-label', 'Find another character');
    ui.findResults = make('select'); ui.findResults.hidden = true; ui.findResults.setAttribute('aria-label', 'Characters found');
    ui.find.addEventListener('keydown', event => { if (event.key === 'Enter') findCharacter(); });
    ui.findResults.addEventListener('change', () => { if (ui.findResults.value) loadCharacter({ prefix: ui.findResults.value }); });
    ui.status = make('span', 'anim-status'); ui.status.setAttribute('role', 'status');
    ui.fullscreen = button('Full screen', () => setFullscreen(!fullscreen));
    ui.close = button('×', () => dialog.close(), 'anim-close'); ui.close.setAttribute('aria-label', 'Close the animation player');
    ui.top.append(ui.character, ui.find, ui.findResults, ui.status, ui.fullscreen, ui.close);

    // browser pane
    ui.browser = make('aside', 'anim-browser');
    ui.search = make('input'); ui.search.type = 'search'; ui.search.placeholder = 'Search animations, e.g. walk, dance, cover'; ui.search.maxLength = 100; ui.search.setAttribute('aria-label', 'Search animations');
    ui.group = make('select'); ui.group.setAttribute('aria-label', 'Animation group');
    let typing = 0;
    ui.search.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(runSearch, 140); });
    ui.group.addEventListener('change', runSearch);
    ui.count = make('p', 'anim-count');
    ui.dictionaryBody = make('div', 'list-body anim-list'); ui.dictionaryBody.tabIndex = 0;
    ui.clipsTitle = make('h3', '', 'Clips');
    ui.clipBody = make('div', 'list-body anim-list anim-clips'); ui.clipBody.tabIndex = 0;
    ui.browser.append(ui.search, ui.group, ui.count, ui.dictionaryBody, ui.clipsTitle, ui.clipBody);
    ui.dictionaries = new VirtualList({
      body: ui.dictionaryBody, rowHeight: 32, keyOf: item => String(item),
      renderRow: (row, position) => { row.replaceChildren(make('span', '', tailName(dictionaries.names[position]))); row.title = dictionaries.names[position]; },
      onSelect: position => chooseDictionary(position),
    });
    ui.clips = new VirtualList({
      body: ui.clipBody, rowHeight: 32, keyOf: item => String(item.index),
      renderRow: (row, item) => { row.replaceChildren(make('span', '', item.name), make('span', 'anim-seconds', item.seconds.toFixed(2) + ' s')); row.title = item.name; },
      onSelect: item => playClip(item),
    });

    // stage
    ui.stage = make('main', 'anim-stage');
    ui.viewport = make('div', 'anim-viewport'); ui.viewport.tabIndex = 0;
    ui.viewport.setAttribute('aria-label', 'Animation preview. Space plays or pauses, the arrow keys step one frame, Home stops.');
    ui.info = make('p', 'anim-info', 'Pick an animation on the left');
    ui.transport = make('div', 'anim-transport');
    ui.play = button('Play', () => { timeline.toggle(); draw(); }, 'primary');
    ui.stop = button('Stop', () => { timeline.stop(); draw(); });
    ui.restart = button('Restart', () => { timeline.restart(); draw(); });
    ui.back = button('Frame back', () => { timeline.step(-1); draw(); });
    ui.forward = button('Frame forward', () => { timeline.step(1); draw(); });
    ui.slider = make('input', 'anim-slider'); ui.slider.type = 'range'; ui.slider.min = '0'; ui.slider.max = '0'; ui.slider.step = '1'; ui.slider.value = '0'; ui.slider.setAttribute('aria-label', 'Timeline');
    ui.slider.addEventListener('input', () => { timeline.pause(); timeline.seekFrame(Number(ui.slider.value)); draw(); });
    ui.readout = make('span', 'anim-readout');
    ui.transport.append(ui.play, ui.stop, ui.restart, ui.back, ui.forward, ui.slider, ui.readout);

    ui.controls = make('div', 'anim-controls');
    ui.speed = make('input'); ui.speed.type = 'range'; ui.speed.min = '0.1'; ui.speed.max = '2'; ui.speed.step = '0.05'; ui.speed.value = '1'; ui.speed.setAttribute('aria-label', 'Playback speed');
    ui.speedText = make('span', 'anim-speed', '×1.00');
    ui.speed.addEventListener('input', () => { timeline.setSpeed(Number(ui.speed.value)); ui.speedText.textContent = '×' + Number(ui.speed.value).toFixed(2); });
    const speed = make('label', 'anim-speed-label'); speed.append(make('span', '', 'Speed'), ui.speed, ui.speedText);
    ui.loop = checkbox(true); ui.loop.addEventListener('change', () => timeline.setLoop(ui.loop.checked));
    ui.root = checkbox(false); ui.root.addEventListener('change', () => { options.rootMotion = ui.root.checked; rebake(); });
    ui.mirror = checkbox(false); ui.mirror.addEventListener('change', () => { options.mirror = ui.mirror.checked; rebake(); });
    ui.helpers = checkbox(true); ui.helpers.addEventListener('change', () => { options.helperBones = ui.helpers.checked; rebake(); });
    ui.skeleton = checkbox(false); ui.skeleton.addEventListener('change', () => { if (stage) stage.helper.visible = ui.skeleton.checked; });
    ui.skin = checkbox(true); ui.skin.addEventListener('change', () => { if (model) model.root.visible = ui.skin.checked; });
    ui.grid = checkbox(true); ui.grid.addEventListener('change', () => { if (stage) stage.grid.visible = ui.grid.checked; });
    ui.shadows = checkbox(true); ui.shadows.addEventListener('change', () => { if (stage) { stage.shadowPlane.visible = ui.shadows.checked; stage.light.castShadow = ui.shadows.checked; } });
    ui.controls.append(speed, labelled('Loop', ui.loop), labelled('Root motion', ui.root), labelled('Mirror', ui.mirror), labelled('Helper bones', ui.helpers),
      labelled('Skeleton', ui.skeleton), labelled('Model', ui.skin), labelled('Grid', ui.grid), labelled('Shadows', ui.shadows));

    ui.views = make('div', 'anim-views');
    ui.views.append(make('span', '', 'View'));
    for (const [name, label] of [['front', 'Front'], ['back', 'Back'], ['left', 'Left'], ['right', 'Right'], ['quarter', 'Reset']]) ui.views.append(button(label, () => setView(name)));
    // The top bar is hidden in full screen, so the way out is here too (Esc and F work as well).
    ui.fullscreenAgain = button('Full screen', () => setFullscreen(!fullscreen));
    ui.views.append(ui.fullscreenAgain);
    ui.exportBar = make('div', 'anim-export');
    ui.format = make('select'); ui.format.setAttribute('aria-label', 'Export format');
    for (const [value, text] of [['glb', 'GLB'], ['fbx', 'FBX']]) { const o = make('option', '', text); o.value = value; ui.format.append(o); }
    ui.withSkin = checkbox(true);
    ui.export = button('Export 30 fps', exportClip, 'primary');
    ui.exportNote = make('span', 'anim-export-note', '');
    ui.exportBar.append(make('span', '', 'Export'), ui.format, labelled('With skin', ui.withSkin), ui.export, ui.exportNote);
    ui.hint = make('p', 'quiet anim-hint', 'Click the preview, then: Space plays or pauses, ← → step a frame, Home stops, L loop, M mirror, R root motion, S skeleton, F full screen. Drag to orbit, right-drag to pan, scroll to zoom.');
    ui.stage.append(ui.viewport, ui.info, ui.transport, ui.controls, ui.views, ui.exportBar, ui.hint);

    shell.append(ui.top, ui.browser, ui.stage);
    dialog.replaceChildren(shell);
    ui.viewport.addEventListener('keydown', keys);
    dialog.addEventListener('close', teardown);
    dialog.addEventListener('cancel', event => { if (fullscreen) { event.preventDefault(); setFullscreen(false); } });
  }

  const setStatus = (text, error = false) => { ui.status.textContent = text; ui.status.dataset.error = String(error); };

  function keys(event) {
    if (event.target !== ui.viewport || event.ctrlKey || event.metaKey || event.altKey) return;
    const handled = {
      ' ': () => timeline.toggle(), ArrowLeft: () => timeline.step(-1), ArrowRight: () => timeline.step(1), Home: () => timeline.stop(),
      l: () => { ui.loop.checked = !ui.loop.checked; timeline.setLoop(ui.loop.checked); },
      m: () => { ui.mirror.checked = !ui.mirror.checked; options.mirror = ui.mirror.checked; rebake(); },
      r: () => { if (!ui.root.disabled) { ui.root.checked = !ui.root.checked; options.rootMotion = ui.root.checked; rebake(); } },
      s: () => { ui.skeleton.checked = !ui.skeleton.checked; if (stage) stage.helper.visible = ui.skeleton.checked; },
      f: () => setFullscreen(!fullscreen),
    }[event.key.length === 1 ? event.key.toLowerCase() : event.key];
    if (!handled) return;
    event.preventDefault();
    handled();
    draw();
  }

  async function setFullscreen(on) {
    fullscreen = Boolean(on);
    dialog.classList.toggle('anim-full', fullscreen);
    ui.fullscreen.textContent = ui.fullscreenAgain.textContent = fullscreen ? 'Leave full screen' : 'Full screen';
    try { await window.opensix.fullscreen(fullscreen); } catch { /* The page layout still fills the window. */ }
    resize();
  }

  // ----- the three.js stage -----
  function createStage() {
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    ui.viewport.replaceChildren(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#0f0f10');
    const camera = new THREE.PerspectiveCamera(38, 1, 0.01, 500);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.addEventListener('start', () => { view.dirty = true; });
    scene.add(new THREE.HemisphereLight(0xffffff, 0x5c5c60, 2.2));
    const light = new THREE.DirectionalLight(0xfff3ea, 2.6);
    light.castShadow = true;
    light.shadow.mapSize.set(2048, 2048);
    light.shadow.bias = -0.0004;
    scene.add(light, light.target);
    const grid = new THREE.GridHelper(40, 80, 0x5c5c60, 0x2c2c2f);
    grid.material.transparent = true; grid.material.opacity = 0.7;
    const shadowPlane = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), new THREE.ShadowMaterial({ opacity: 0.4 }));
    shadowPlane.rotation.x = -Math.PI / 2; shadowPlane.receiveShadow = true;
    scene.add(grid, shadowPlane);
    const resizer = new ResizeObserver(resize);
    resizer.observe(ui.viewport);
    stage = { renderer, scene, camera, controls, light, grid, shadowPlane, resizer, helper: null, clock: new THREE.Clock(), lastPelvis: null };
    renderer.setAnimationLoop(frame);
    resize();
  }

  function resize() {
    if (!stage) return;
    const width = ui.viewport.clientWidth, height = ui.viewport.clientHeight;
    if (!width || !height) return;
    stage.renderer.setSize(width, height, false);
    stage.camera.aspect = width / height;
    stage.camera.updateProjectionMatrix();
  }

  function frame() {
    if (!stage) return;
    const seconds = Math.min(stage.clock.getDelta(), 0.1);
    if (timeline.tick(seconds)) draw();
    stage.controls.update();
    stage.renderer.render(stage.scene, stage.camera);
  }

  function disposeModel() {
    if (!model || !stage) return;
    stage.scene.remove(model.root);
    if (stage.helper) { stage.scene.remove(stage.helper); stage.helper.dispose(); stage.helper = null; }
    model.root.traverse(mesh => {
      if (!mesh.isMesh) return;
      mesh.geometry.dispose();
      mesh.customDepthMaterial?.dispose();
      for (const material of [mesh.material].flat()) {
        for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
        material.dispose();
      }
    });
    model = null; channels = []; baked = null;
  }

  function teardown() {
    clipTicket++; dictionaryTicket++; modelTicket++;
    if (fullscreen) { fullscreen = false; dialog.classList.remove('anim-full'); window.opensix.fullscreen(false).catch(() => {}); }
    if (stage) {
      stage.renderer.setAnimationLoop(null);
      stage.resizer.disconnect();
      disposeModel();
      stage.controls.dispose();
      stage.renderer.dispose();
      stage = null;
    }
    ui.viewport.replaceChildren();
    lib('animation-pin', { id: null }).catch(() => {});
  }

  // ----- the character -----
  async function loadCharacter({ prefix = null, modelId = null, parts = null, request = null }) {
    const ticket = ++modelTicket;
    setStatus('Loading the character…');
    try {
      let id = modelId, name = prefix;
      // The same look as the Characters dialog's, assembled again here with the skin under the garments left out.
      if (request) modelId = null;
      if (!id || request) {
        const out = await lib('assemble-character', { ...(request ?? { prefix }), cull: true });
        id = out.result.id;
        parts = out.parts ?? null;
      }
      await lib('animation-pin', { id });
      const response = await fetch('/asset-preview/' + id + '/model.glb');
      if (!response.ok) throw new Error('The character preview is no longer available.');
      const bytes = await response.arrayBuffer();
      const skeleton = skeletonOf(parseGlb(new Uint8Array(bytes)).json);
      const gltf = await new GLTFLoader().parseAsync(bytes, '');
      useEightInfluences(gltf.scene);
      if (ticket !== modelTicket || !stage) return;
      const bones = await Promise.all(skeleton.nodes.map(node => gltf.parser.getDependency('node', node)));
      if (ticket !== modelTicket || !stage) return;
      disposeModel();
      gltf.scene.traverse(object => { if (object.isMesh) { object.castShadow = true; object.frustumCulled = false; } });
      stage.scene.add(gltf.scene);
      gltf.scene.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(gltf.scene);
      if (box.isEmpty()) throw new Error('The character has no renderable geometry.');
      const named = wanted => skeleton.names.findIndex(joint => joint === wanted);
      const shoulders = ['SKEL_L_UpperArm', 'SKEL_R_UpperArm'].map(named).map(index => (index >= 0 ? bones[index] : null));
      const foot = ['SKEL_L_Foot', 'SKEL_L_Toe0'].map(named).map(index => (index >= 0 ? bones[index] : null));
      const pelvis = named('SKEL_Pelvis');
      model = {
        id, prefix: name, parts, root: gltf.scene, skeleton, bones, box, shoulders, foot, pelvis: pelvis >= 0 ? bones[pelvis] : null,
        rest: bones.map(bone => ({ position: bone.position.clone(), quaternion: bone.quaternion.clone(), scale: bone.scale.clone() })),
        height: box.max.y - box.min.y, centre: box.getCenter(new THREE.Vector3()),
      };
      model.root.visible = ui.skin.checked;
      stage.helper = new THREE.SkeletonHelper(model.root);
      stage.helper.material.depthTest = false;
      stage.helper.renderOrder = 10;
      stage.helper.visible = ui.skeleton.checked;
      stage.scene.add(stage.helper);
      // The ground is at the character's feet. The light and the shadow follow the character's size.
      stage.grid.position.y = box.min.y; stage.shadowPlane.position.y = box.min.y + 0.001;
      const reach = Math.max(model.height * 1.4, 2.5);
      Object.assign(stage.light.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 0.1, far: reach * 6 });
      stage.light.shadow.camera.updateProjectionMatrix();
      stage.camera.near = model.height / 200; stage.camera.far = model.height * 400; stage.camera.updateProjectionMatrix();
      setView('quarter');
      setStatus(skeleton.names.length + ' bones');
      ui.viewport.dataset.ready = 'true';
      // The expression shape keys of the head, when it has a face network.
      ui.expression?.remove();
      ui.expression = expressionPanel(gltf.scene);
      if (ui.expression) ui.stage.insertBefore(ui.expression, ui.views);
      if (!ui.body) { ui.body = bodyPanel(values => { options.controls = rigInputs(values); rebake(); }); ui.stage.insertBefore(ui.body, ui.views); }
      rigs = null;
      loadRigs(name, parts, id, ticket);
      if (clip) rebake(); else draw();
    } catch (error) {
      if (ticket === modelTicket) setStatus(error.message, true);
    }
  }

  // The game's rig programs for the helper bones of this character; clips are baked without them until they arrive.
  async function loadRigs(prefix, parts, modelId, modelTicketNow) {
    const ticket = ++rigsTicket;
    if (!prefix) return;
    try {
      const payload = await lib('animation-rigs', { prefix, parts, modelId });
      if (ticket !== rigsTicket || modelTicketNow !== modelTicket) return;
      rigs = prepareRigs(payload);
      ui.viewport.dataset.rigs = String(rigs.length);
      if (clip || options.controls.size) rebake();
    } catch (error) { ui.viewport.dataset.rigs = '0'; }
  }

  async function findCharacter() {
    const query = ui.find.value.trim();
    if (!query) { ui.findResults.hidden = true; return; }
    try {
      const found = await lib('characters', { query });
      ui.findResults.replaceChildren();
      const first = make('option', '', found.length ? found.length + ' found: choose one' : 'No character found'); first.value = ''; ui.findResults.append(first);
      for (const item of found.slice(0, 60)) { const o = make('option', '', item.prefix + ' (' + item.parts + ' parts)'); o.value = item.prefix; ui.findResults.append(o); }
      ui.findResults.hidden = false;
    } catch (error) { setStatus(error.message, true); }
  }

  // ----- the clips -----
  function groupCounts() {
    ui.group.replaceChildren();
    const all = make('option', '', 'All groups (' + dictionaries.rows.length.toLocaleString() + ')'); all.value = ''; ui.group.append(all);
    for (const [name, count] of dictionaries.groups.slice(0, 30)) { const o = make('option', '', name + ' (' + count.toLocaleString() + ')'); o.value = name; ui.group.append(o); }
  }

  async function loadDictionaries() {
    dictionaries = await lib('animation-list');
    groupCounts();
    const checked = dictionaries.checked;
    countNote = checked && checked.checked < checked.total
      ? ' Still checking the game\'s clip dictionaries for ped animations (' + checked.checked.toLocaleString() + ' of ' + checked.total.toLocaleString() + ').'
      : '';
    showPositions(Array.from({ length: dictionaries.rows.length }, (_, i) => i));
  }

  function showPositions(positions) {
    ui.dictionaries.setItems(positions);
    const total = dictionaries.rows.length;
    ui.count.textContent = (positions.length === total ? total.toLocaleString() : positions.length.toLocaleString() + ' of ' + total.toLocaleString()) + ' animation sets.' + countNote;
  }

  async function runSearch() {
    const query = ui.search.value.trim(), group = ui.group.value;
    if (!query && !group) return showPositions(Array.from({ length: dictionaries.rows.length }, (_, i) => i));
    try { showPositions(await lib('animation-search', { query, group })); } catch (error) { setStatus(error.message, true); }
  }

  let chooseTimer = 0;
  function chooseDictionary(position) {
    clearTimeout(chooseTimer);
    chooseTimer = setTimeout(async () => {
      const ticket = ++dictionaryTicket;
      try {
        const out = await lib('animation-clips', { rowIndex: dictionaries.rows[position] });
        if (ticket !== dictionaryTicket) return;
        ui.clipsTitle.textContent = 'Clips in ' + shortName(dictionaries.names[position]);
        ui.clips.setItems(out.clips);
        if (out.clips.length) ui.clips.select(0, { scroll: false });
      } catch (error) { setStatus(error.message, true); }
    }, 70);
  }

  async function playClip(item) {
    const position = ui.dictionaries.selectedItem();
    if (position === null || !stage) return;
    const ticket = ++clipTicket;
    const rowIndex = dictionaries.rows[position];
    try {
      const out = await lib('animation-tracks', { rowIndex, index: item.index });
      if (ticket !== clipTicket) return;
      clip = { rowIndex, index: item.index, name: item.name, seconds: item.seconds, tracks: parseTracks(out.tracks), stats: out.stats };
      timeline.reset(1);
      rebake({ restart: true });
    } catch (error) { if (ticket === clipTicket) setStatus(error.message, true); }
  }

  // ----- baking and playing -----
  function restPose() {
    if (!model) return;
    model.bones.forEach((bone, i) => { bone.position.copy(model.rest[i].position); bone.quaternion.copy(model.rest[i].quaternion); bone.scale.copy(model.rest[i].scale); });
  }

  // The standing pose with the body shape applied: a clip with no tracks, one frame long.
  function bakeStanding() {
    baked = bake({ tracks: { duration: 0, items: [] }, skeleton: model.skeleton, rigs: options.helperBones && rigs ? rigs : null, controls: options.controls });
    restPose();
    channels = baked.channels.map(channel => ({
      bone: model.bones[channel.joint], values: channel.values, path: channel.path, components: channel.path === 'rotation' ? 4 : 3, out: [0, 0, 0, 0],
    }));
    timeline.reset(baked.frames);
    draw();
  }

  function rebake({ restart = false } = {}) {
    if (!model) { draw(); return; }
    if (!clip) { if (options.controls.size && rigs) bakeStanding(); else { baked = null; channels = []; restPose(); draw(); } return; }
    const moverFound = clip.tracks.items.some(item => item.bone === 0);
    ui.root.disabled = !moverFound;
    if (!moverFound) { ui.root.checked = false; options.rootMotion = false; }
    baked = bake({ tracks: clip.tracks, skeleton: model.skeleton, mirror: options.mirror, rootMotion: options.rootMotion, rigs: options.helperBones && rigs ? rigs : null, controls: options.controls });
    restPose();
    channels = baked.channels.map(channel => ({
      bone: model.bones[channel.joint], values: channel.values, path: channel.path, components: channel.path === 'rotation' ? 4 : 3, out: [0, 0, 0, 0],
    }));
    if (restart) timeline.reset(baked.frames); else timeline.setFrames(baked.frames);
    stage.lastPelvis = null;
    ui.slider.max = String(baked.frames - 1);
    describeClip();
    draw();
    if (view.dirty) recentre(); else setView(view.name);
  }

  function describeClip() {
    const rates = [...new Set(clip.stats.bindings.map(b => Math.round(b.hz)).filter(Boolean))].sort((a, b) => b - a);
    const mapped = baked.stats.tracksUsed, unmapped = baked.stats.unmapped;
    ui.info.textContent = clip.name + ' · ' + baked.duration.toFixed(2) + ' s · ' + baked.frames + ' frames at ' + FPS + ' fps · game keys at ' + rates.join(' / ') + ' Hz · '
      + mapped + ' bone tracks' + (unmapped ? ' (' + unmapped + ' not on this skeleton)' : '') + (baked.stats.mover ? '' : ' · no root motion in this clip')
      + (baked.stats.mirror && baked.stats.mirror.asymmetric ? ' · ' + baked.stats.mirror.asymmetric + ' bone pairs are not symmetric' : '');
    ui.viewport.dataset.clip = clip.name;
  }

  // Poses the character at the timeline's time and refreshes the controls.
  function draw() {
    const state = timeline.state;
    if (model && baked) {
      for (const channel of channels) {
        sampleChannel(channel.values, channel.components, state.time, FPS, channel.out);
        if (channel.path === 'rotation') channel.bone.quaternion.set(channel.out[0], channel.out[1], channel.out[2], channel.out[3]);
        else if (channel.path === 'scale') channel.bone.scale.set(channel.out[0], channel.out[1], channel.out[2]);
        else channel.bone.position.set(channel.out[0], channel.out[1], channel.out[2]);
      }
      follow();
    }
    ui.play.textContent = state.playing ? 'Pause' : 'Play';
    ui.slider.value = String(state.frame);
    ui.readout.textContent = baked ? 'frame ' + (state.frame + 1) + ' / ' + state.frames + ' · ' + state.time.toFixed(2) + ' / ' + state.duration.toFixed(2) + ' s' : '';
    ui.viewport.dataset.frame = String(state.frame);
    ui.viewport.dataset.playing = String(state.playing);
  }

  // With root motion the character walks away from the origin: the camera and the light go with it.
  function follow() {
    if (!stage || !model?.pelvis) return;
    model.root.updateMatrixWorld(true);
    const at = model.pelvis.getWorldPosition(new THREE.Vector3());
    if (stage.lastPelvis && options.rootMotion) {
      const delta = new THREE.Vector3(at.x - stage.lastPelvis.x, 0, at.z - stage.lastPelvis.z);
      stage.camera.position.add(delta); stage.controls.target.add(delta);
    }
    stage.lastPelvis = at;
    ui.viewport.dataset.pelvis = [at.x, at.y, at.z].map(value => value.toFixed(3)).join(',');    stage.light.position.set(at.x + model.height * 1.2, model.box.min.y + model.height * 2.8, at.z + model.height * 1.0);
    stage.light.target.position.set(at.x, model.box.min.y, at.z);
  }

  // After a change that moves the character (a new clip, root motion on or off), put the camera over it again.
  function recentre() {
    if (!stage || !model?.pelvis) return;
    const at = model.pelvis.getWorldPosition(new THREE.Vector3());
    const delta = new THREE.Vector3(at.x - stage.controls.target.x, 0, at.z - stage.controls.target.z);
    stage.camera.position.add(delta); stage.controls.target.add(delta);
    stage.lastPelvis = at;
  }

  // Camera views, from where the character stands and faces NOW: a clip turns the root, so the rest pose and the playing pose face opposite ways.
  // "Left" is the character's own left, found from its shoulders in the current pose.
  function characterAxes() {
    model.root.updateMatrixWorld(true);
    const [left, right] = model.shoulders;
    const sideways = new THREE.Vector3(1, 0, 0);
    if (left && right) {
      sideways.copy(left.getWorldPosition(new THREE.Vector3())).sub(right.getWorldPosition(new THREE.Vector3()));
      sideways.y = 0;
      if (sideways.lengthSq() < 1e-8) sideways.set(1, 0, 0); else sideways.normalize();
    }
    // facing = left × up: a character whose left is +X looks toward +Z
    const forward = new THREE.Vector3().crossVectors(sideways, new THREE.Vector3(0, 1, 0));
    return { left: sideways, forward };
  }

  function setView(name) {
    if (!stage || !model) return;
    view.name = name; view.dirty = false;
    const { left, forward } = characterAxes();
    const mix = (a, x, b, y, lift) => new THREE.Vector3().addScaledVector(a, x).addScaledVector(b, y).setY(lift);
    const direction = {
      front: mix(forward, 1, left, 0, 0.12), back: mix(forward, -1, left, 0, 0.12),
      left: mix(forward, 0, left, 1, 0.12), right: mix(forward, 0, left, -1, 0.12),
      quarter: mix(forward, 0.85, left, 0.55, 0.22),
    }[name];
    const target = new THREE.Vector3(model.centre.x, model.box.min.y + model.height * 0.52, model.centre.z);
    if (model.pelvis) { const at = model.pelvis.getWorldPosition(new THREE.Vector3()); target.x = at.x; target.z = at.z; }
    stage.controls.target.copy(target);
    stage.camera.position.copy(target).addScaledVector(direction.normalize(), model.height * 2.3);
    stage.controls.update();
    // for tests: where the camera is, and the character's left side and facing, as they were when the view was set
    ui.viewport.dataset.view = JSON.stringify({ name, camera: direction.toArray().map(x => +x.toFixed(3)), left: left.toArray().map(x => +x.toFixed(3)), forward: forward.toArray().map(x => +x.toFixed(3)), footPoints: footDirection() });
  }

  // Where the left foot points (toe minus ankle, horizontal), a second opinion on which way the character faces.
  function footDirection() {
    const [ankle, toe] = model.foot;
    if (!ankle || !toe) return null;
    const direction = toe.getWorldPosition(new THREE.Vector3()).sub(ankle.getWorldPosition(new THREE.Vector3()));
    direction.y = 0;
    return direction.normalize().toArray().map(x => +x.toFixed(3));
  }

  // ----- export -----
  async function exportClip() {
    if (!clip || !model) { ui.exportNote.textContent = 'Pick an animation first.'; return; }
    const format = ui.format.value;
    ui.export.disabled = true; ui.exportNote.textContent = 'Preparing…';
    try {
      const out = await lib('animation-export', {
        modelId: model.id, prefix: model.prefix, parts: model.parts ?? null, rowIndex: clip.rowIndex, index: clip.index, mirror: options.mirror, rootMotion: options.rootMotion, withSkin: ui.withSkin.checked, format, helperBones: options.helperBones,
      });
      const suggested = (model.prefix ? model.prefix + '_' : '') + out.name;
      const saved = await window.opensix.savePreview(out.id, format === 'fbx' ? 'model.fbx' : 'model.glb', suggested);
      ui.exportNote.textContent = saved ? 'Saved ' + saved : 'Not saved.';
    } catch (error) { ui.exportNote.textContent = error.message; } finally { ui.export.disabled = false; }
  }

  // ----- opening -----
  return {
    // `request`: how the Characters dialog assembled its character (prefix, rows, variants, colours, outfit); it is assembled again here
    // with culling. `modelId`: a preview that is already assembled; otherwise Jason or the given prefix.
    async open({ modelId = null, prefix = null, parts = null, request = null } = {}) {
      build();
      if (!dialog.open) dialog.showModal();
      if (!stage) createStage();
      ui.viewport.focus();
      const wanted = prefix ?? CHARACTERS[0][1];
      if (CHARACTERS.some(([, value]) => value === wanted)) ui.character.value = wanted;
      const loading = loadCharacter({ prefix: wanted, modelId, parts, request });
      if (!dictionaries.rows.length) { try { await loadDictionaries(); } catch (error) { setStatus(error.message, true); } } else runSearch();
      await loading;
    },
    // A dictionary the user picked elsewhere: find it in the list and play its first clip.
    async showDictionary(rowIndex) {
      await this.open({});
      const position = dictionaries.rows.indexOf(rowIndex);
      if (position < 0) { notify('That clip dictionary does not animate the ped skeleton.', true); return; }
      ui.search.value = ''; ui.group.value = '';
      showPositions(Array.from({ length: dictionaries.rows.length }, (_, i) => i));
      ui.dictionaries.select(position);
    },
  };
}
