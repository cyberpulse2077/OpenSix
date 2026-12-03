// The Weapons and Interiors dialog: weapons and MLO interiors exported by the decoder's own code (native/preview/src/weapon_export.rs, interior_export.rs) from the decoder's
// indexes of the game, shown in the 3D view like any model. This file is only the interface: what a weapon is made of, which parts fit, the finishes, the rooms
// of an interior and every prop in place are the decoder's.
import { renderAsset } from './asset-viewer.mjs';

const node = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
};
const field = (label, control) => { const wrap = node('label', undefined, 'outfit-field'); wrap.append(node('span', label), control); return wrap; };
const check = (label, checked = false) => { const wrap = node('label', undefined, 'check-field'); const box = node('input'); box.type = 'checkbox'; box.checked = checked; wrap.append(box, node('span', label)); return { wrap, box }; };

export function setupGame({ lib }) {
  const dialog = document.getElementById('game-dialog');
  let tab = 'weapons';
  let dispose = null;
  let ticket = 0;
  // The interiors list read has a ticket of its own: typing in the filter box must not drop the reply of an export that is running (and an export started
  // meanwhile must not drop the list). A tab change or closing the dialog still drops both (tabEpoch).
  let listTicket = 0;
  let tabEpoch = 0;
  let poll = null;

  const parts = {};
  const build = () => {
    dialog.replaceChildren();
    const title = node('div', undefined, 'dialog-title');
    const close = node('button', '×'); close.type = 'button'; close.setAttribute('aria-label', 'Close'); close.addEventListener('click', () => dialog.close());
    parts.heading = node('h2');
    title.append(parts.heading, close);
    parts.tabs = node('div', undefined, 'character-actions');
    for (const [id, label] of [['weapons', 'Weapons'], ['vehicles', 'Vehicles'], ['interiors', 'Interiors']]) {
      const button = node('button', label); button.type = 'button'; button.dataset.tab = id;
      button.addEventListener('click', () => show(id));
      parts.tabs.append(button);
    }
    parts.status = node('p', undefined, 'notice'); parts.status.setAttribute('role', 'status'); parts.status.hidden = true;
    parts.body = node('div', undefined, 'character-layout');
    parts.list = node('div', undefined, 'character-list-pane');
    parts.detail = node('div', undefined, 'game-detail');
    parts.body.append(parts.list, parts.detail);
    dialog.append(title, parts.tabs, parts.status, parts.body);
  };
  const say = (text = '', error = false) => { parts.status.textContent = text; parts.status.dataset.error = String(error); parts.status.hidden = !text; };
  const clearPreview = () => { dispose?.(); dispose = null; };

  async function show(which) {
    tab = which;
    ticket++; tabEpoch++;
    clearTimeout(poll);
    clearPreview();
    say();
    parts.heading.textContent = { weapons: 'Weapons', vehicles: 'Vehicles', interiors: 'Interiors' }[which];
    for (const button of parts.tabs.children) button.setAttribute('aria-pressed', String(button.dataset.tab === which));
    parts.list.replaceChildren(node('p', 'Looking at the game index…', 'quiet'));
    parts.detail.replaceChildren();
    const mine = ticket;
    let state;
    try { state = await lib('game-status'); } catch (error) { parts.list.replaceChildren(node('p', error.message, 'quiet')); return; }
    if (mine !== ticket) return;
    const ready = which === 'weapons' ? state.ready : which === 'vehicles' ? state.ready && state.interiors && state.vehicleData : state.ready && state.interiors;
    if (ready) return which === 'weapons' ? weaponList(mine) : which === 'vehicles' ? vehicleList(mine) : interiorList(mine);
    parts.list.replaceChildren();
    if (state.state === 'running') {
      const percent = state.total ? Math.floor(100 * state.done / state.total) + '%' : '';
      parts.list.append(node('p', 'Building the game index: ' + [state.archive, state.stage, percent].filter(Boolean).join(' · ') + '. This runs once, in the background.', 'quiet'));
      poll = setTimeout(() => { if (mine === ticket) show(which); }, 3000);
      return;
    }
    if (state.state === 'failed') parts.list.append(node('p', 'The index stopped: ' + state.error, 'quiet'));
    const start = node('button', which === 'weapons' || !state.ready ? 'Build the game index' : 'Build the vehicle and interior index');
    start.type = 'button';
    start.addEventListener('click', async () => {
      start.disabled = true;
      try { await lib(which === 'weapons' || !state.ready ? 'game-start' : 'game-start-interiors'); } catch (error) { say(error.message, true); }
      show(which);
    });
    parts.list.append(start, node('p', which === 'weapons' || !state.ready
      ? 'The game is read through an index of packs.rpf and data.rpf and a table of its names. Building it takes a few minutes on a hard disk and is done once.'
      : 'The vehicles and interiors are in levels.rpf, which is 76 GB. It is scanned once for the index and for the map files that hold interiors; on a hard disk that takes about half an hour.', 'quiet'));
  }

  function listOf(items, label, choose, filterBox) {
    const list = node('div', undefined, 'character-list');
    list.setAttribute('role', 'listbox');
    for (const item of items.slice(0, 500)) {
      const button = node('button'); button.type = 'button'; button.setAttribute('role', 'option');
      button.append(node('span', item.title), node('small', item.note));
      button.addEventListener('click', () => { for (const other of list.children) other.setAttribute('aria-selected', 'false'); button.setAttribute('aria-selected', 'true'); choose(item); });
      list.append(button);
    }
    if (!items.length) list.append(node('p', 'Nothing matches', 'quiet'));
    parts.list.replaceChildren(filterBox, list, ...(items.length > 500 ? [node('p', 'The first 500 of ' + items.length + '; type to narrow the list.', 'quiet')] : []));
  }

  // ---- weapons ----
  async function weaponList(mine) {
    let all;
    try { all = await lib('game-weapons'); } catch (error) { if (mine === ticket) say(error.message, true); return; }
    if (mine !== ticket) return;
    const filter = node('input'); filter.type = 'search'; filter.placeholder = 'Find a weapon, e.g. w_ar'; filter.setAttribute('aria-label', 'Find a weapon');
    const draw = () => {
      const q = filter.value.trim().toLowerCase();
      const rows = all.filter(row => !q || row.weapon.includes(q) || row.model_hash.startsWith(q)).map(row => ({ id: row.weapon, title: row.weapon, note: row.total_parts + ' parts' + (row.presets ? ' · ' + row.presets + ' presets' : '') }));
      listOf(rows, 'Weapons', item => chooseWeapon(item.id), filter);
      filter.focus({ preventScroll: true });
    };
    let typing;
    filter.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(draw, 150); });
    draw();
    parts.detail.replaceChildren(node('p', all.length + ' weapons. Choose one.', 'quiet'));
  }

  async function chooseWeapon(name) {
    const mine = ++ticket;
    clearPreview();
    say('Reading the parts of ' + name + '…');
    parts.detail.replaceChildren();
    let info;
    try { info = await lib('game-weapon-parts', { query: name }); } catch (error) { if (mine === ticket) say(error.message, true); return; }
    if (mine !== ticket) return;
    say();
    const form = node('div', undefined, 'game-form');
    form.append(node('h3', name));
    const slots = {};
    for (const [slot, options] of Object.entries(info.parts_by_slot ?? {})) {
      const choice = node('select'); choice.setAttribute('aria-label', slot);
      const fitted = options.find(option => option.default);
      choice.append(new Option(fitted ? fitted.name + ' (default)' : 'none', fitted ? '' : '\u0000none'));
      if (fitted) choice.append(new Option('none', '\u0000none'));
      for (const option of options.filter(option => option !== fitted)) choice.append(new Option(option.name, option.name));
      slots[slot] = choice;
      form.append(field(slot, choice));
    }
    const presets = info.presets ?? [];
    const preset = node('select'); preset.setAttribute('aria-label', 'Retail preset');
    preset.append(new Option('The weapon as it is', ''));
    for (const item of presets) preset.append(new Option('Retail preset ' + item.index + ' · ' + item.parts.length + ' parts', String(item.index)));
    if (presets.length) form.append(field('Retail preset', preset));
    const lod = node('select'); lod.setAttribute('aria-label', 'Level of detail');
    for (let level = 0; level < Math.max(1, Math.min(4, info.available_lods ?? 1)); level++) lod.append(new Option(['Highest (_hi)', 'Medium (_mid 0)', 'Medium (_mid 1)', 'Base'][level], String(level)));
    form.append(field('Level of detail', lod));
    const go = node('button', 'Preview'); go.type = 'button';
    go.addEventListener('click', async () => {
      const fit = [], without = [];
      for (const [slot, choice] of Object.entries(slots)) { if (choice.value === '\u0000none') without.push(slot); else if (choice.value) fit.push(choice.value); }
      go.disabled = true; clearPreview(); say('Exporting ' + name + '…');
      const now = ++ticket;
      try {
        const output = await lib('game-weapon', { query: name, preset: preset.value === '' ? null : preset.value, with: fit, without, lod: Number(lod.value) });
        if (now !== ticket) return;
        say();
        showModel(output.result, name);
      } catch (error) { if (now === ticket) say(error.message, true); } finally { go.disabled = false; }
    });
    form.append(go, node('p', 'The parts, attachments, retail presets and finishes as the game builds them.', 'quiet'));
    parts.detail.replaceChildren(form);
  }

  // ---- vehicles ----
  async function vehicleList(mine) {
    let all;
    try { all = await lib('game-vehicles'); } catch (error) { if (mine === ticket) say(error.message, true); return; }
    if (mine !== ticket) return;
    const filter = node('input'); filter.type = 'search'; filter.placeholder = 'Find a vehicle, e.g. dominator'; filter.setAttribute('aria-label', 'Find a vehicle');
    const draw = () => {
      const q = filter.value.trim().toLowerCase();
      const rows = all.filter(row => !q || row.model.includes(q)).map(row => ({ id: row.model, title: row.model, note: row.configurations + (row.configurations === 1 ? ' configuration' : ' configurations') }));
      listOf(rows, 'Vehicles', item => chooseVehicle(item.id), filter);
      filter.focus({ preventScroll: true });
    };
    let typing;
    filter.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(draw, 150); });
    draw();
    parts.detail.replaceChildren(node('p', all.length + ' vehicles. Choose one.', 'quiet'));
  }

  async function chooseVehicle(name) {
    const mine = ++ticket;
    clearPreview();
    say('Reading the configurations of ' + name + '…');
    parts.detail.replaceChildren();
    let info;
    try { info = await lib('game-vehicle-parts', { query: name }); } catch (error) { if (mine === ticket) say(error.message, true); return; }
    if (mine !== ticket) return;
    say();
    const form = node('div', undefined, 'game-form');
    form.append(node('h3', name));
    const configuration = node('select'); configuration.setAttribute('aria-label', 'Configuration');
    for (const entry of info.configurations) configuration.append(new Option('Configuration ' + entry.config + ' · ' + entry.colour + ' · ' + entry.parts + ' parts', String(entry.config)));
    if (info.configurations.length) form.append(field('Configuration', configuration));
    const paint = node('input'); paint.type = 'text'; paint.placeholder = 'RRGGBB, empty: the configuration\'s'; paint.maxLength = 8; paint.setAttribute('aria-label', 'Body paint');
    form.append(field('Body paint', paint));
    const finish = node('select'); finish.setAttribute('aria-label', 'Paint finish');
    for (const [value, title] of [['', 'As stored'], ['metallic', 'Metallic'], ['matte', 'Matte'], ['gloss', 'Gloss'], ['satin', 'Satin'], ['chrome', 'Chrome'], ['chameleon', 'Chameleon']]) finish.append(new Option(title, value));
    form.append(field('Paint finish', finish));
    const tint = node('select'); tint.setAttribute('aria-label', 'Window tint');
    for (const [value, title] of [['', 'As the game has it'], ['0', 'Stock (clear)'], ['1', 'Light smoke'], ['2', 'Dark smoke'], ['3', 'Limo'], ['4', 'Pure black']]) tint.append(new Option(title, value));
    form.append(field('Window tint', tint));
    const plate = node('input'); plate.type = 'text'; plate.placeholder = 'up to 8 characters, empty: the design\'s own'; plate.maxLength = 8; plate.setAttribute('aria-label', 'Plate text');
    form.append(field('Plate text', plate));
    const wheels = check('Wheels', true), lamps = check('Lamps lit', false);
    form.append(wheels.wrap, lamps.wrap);
    const lod = node('select'); lod.setAttribute('aria-label', 'Level of detail');
    for (let level = 0; level < Math.max(1, Math.min(4, info.lods ?? 1)); level++) lod.append(new Option(['Highest', 'Medium (0)', 'Medium (1)', 'Base'][level], String(level)));
    form.append(field('Level of detail', lod));
    const go = node('button', 'Preview'); go.type = 'button';
    go.addEventListener('click', async () => {
      go.disabled = true; clearPreview(); say('Exporting ' + name + '…');
      const now = ++ticket;
      try {
        const output = await lib('game-vehicle', { query: name, config: Number(configuration.value) || 0, paint: paint.value.trim(), finish: finish.value, window_tint: tint.value, plate_text: plate.value.trim(), no_wheels: !wheels.box.checked, lamps: lamps.box.checked ? 'all' : '', lod: lod.value });
        if (now !== ticket) return;
        say();
        showModel(output.result, name);
      } catch (error) { if (now === ticket) say(error.message, true); } finally { go.disabled = false; }
    });
    form.append(go, node('p', 'The model with the parts of the chosen configuration fitted, its paint, rims, tyres, plate and window tint, as the game builds them.', 'quiet'));
    parts.detail.replaceChildren(form, node('div', undefined, 'game-preview'));
  }

  // ---- interiors ----
  async function interiorList(mine) {
    const filter = node('input'); filter.type = 'search'; filter.placeholder = 'Find an interior, room or prop'; filter.setAttribute('aria-label', 'Find an interior');
    let data;
    const draw = async () => {
      const now = ++listTicket, epoch = tabEpoch;
      parts.list.replaceChildren(filter, node('p', 'Reading the interiors of levels.rpf…', 'quiet'));
      try { data = await lib('game-interiors', { filter: filter.value.trim() }); } catch (error) { if (now === listTicket && epoch === tabEpoch) say(error.message, true); return; }
      if (now !== listTicket || epoch !== tabEpoch) return;
      listOf(data.interiors.map(item => ({ item, title: item.display_name, note: item.room_count + ' rooms · ' + item.entity_count + ' props' })), 'Interiors', entry => chooseInterior(entry.item), filter);
      filter.focus({ preventScroll: true });
      parts.detail.replaceChildren(node('p', data.matched + ' of ' + data.total + ' interiors. Choose one.', 'quiet'));
    };
    let typing;
    filter.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(draw, 300); });
    draw();
  }

  function chooseInterior(item) {
    const mine = ++ticket;
    clearPreview();
    say();
    const form = node('div', undefined, 'game-form');
    form.append(node('h3', item.display_name), node('p', item.rooms.length + ' rooms, ' + item.entity_count + ' props, ' + item.portal_count + ' portals, ' + item.entity_set_count + ' optional entity sets.', 'quiet'));
    const rooms = item.rooms.map(room => ({ room, ...check(room, true) }));
    if (rooms.length > 1) { const group = node('details'); group.append(node('summary', 'Rooms')); rooms.forEach(room => group.append(room.wrap)); form.append(group); }
    const sets = item.entity_sets.map(set => ({ set, ...check(set, false) }));
    const allSets = check('All optional entity sets', false);
    if (sets.length) { const group = node('details'); group.append(node('summary', 'Optional entity sets'), allSets.wrap); sets.forEach(set => group.append(set.wrap)); form.append(group); }
    const options = { lights: check('Lights', true), portals: check('Portals'), collision: check('Collision (scans levels.rpf: several minutes)'), probes: check('Reflection probes'), no_textures: check('Geometry only (no textures)') };
    for (const option of Object.values(options)) form.append(option.wrap);
    const lod = node('select'); lod.setAttribute('aria-label', 'Level of detail');
    lod.append(new Option('Highest', ''), new Option('LOD 1', '1'), new Option('LOD 2', '2'));
    form.append(field('Level of detail', lod));
    const go = node('button', 'Preview'); go.type = 'button';
    go.addEventListener('click', async () => {
      go.disabled = true; clearPreview(); say('Exporting ' + item.display_name + '… large interiors take a few minutes.');
      const now = ++ticket;
      const chosen = rooms.filter(room => room.box.checked).map(room => room.room);
      try {
        const output = await lib('game-interior', {
          query: item.file_id, rooms: chosen.length === rooms.length ? [] : chosen, entity_sets: sets.filter(set => set.box.checked).map(set => set.set), all_entity_sets: allSets.box.checked,
          no_lights: !options.lights.box.checked, portals: options.portals.box.checked, collision: options.collision.box.checked, probes: options.probes.box.checked,
          no_textures: options.no_textures.box.checked, lod: lod.value,
        });
        if (now !== ticket) return;
        say();
        showModel(output.result, item.display_name);
      } catch (error) { if (now === ticket) say(error.message, true); } finally { go.disabled = false; }
    });
    form.append(go, node('p', 'The shell and every placed prop in place, textures, lights, portals, collision and reflection probes, as the game builds them.', 'quiet'));
    const host = node('div', undefined, 'game-preview');
    parts.detail.replaceChildren(form, host);
    void mine;
  }

  function showModel(result, name) {
    let host = parts.detail.querySelector('.game-preview');
    if (!host) { host = node('div', undefined, 'game-preview'); parts.detail.append(host); }
    host.replaceChildren(node('p', result.triangles?.toLocaleString() + ' triangles', 'quiet'));
    const save = filename => window.opensix.savePreview(result.id, filename, name).then(saved => { if (saved) say('Saved ' + saved + '.'); }, error => say(error.message, true));
    dispose = renderAsset(host, { ...result, items: [], lods: [] }, () => {}, save, error => say(error.message, true), () => {}, () => {});
  }

  build();
  // The close event arrives after the dialog was closed: when it was opened again in the meantime (open() runs first), the new tab must not be cancelled by it.
  dialog.addEventListener('close', () => { if (dialog.open) return; clearPreview(); clearTimeout(poll); ticket++; tabEpoch++; });
  return { open(which = 'weapons') { build(); dialog.showModal(); show(which); } };
}
