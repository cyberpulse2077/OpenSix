// The Characters dialog: pick a character found in the game's model labels, choose its parts,
// preview the assembled and textured model, and export GLB or FBX.
import { renderAsset } from './asset-viewer.mjs';

const el = id => document.getElementById(id);
const node = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
};

export function setupCharacters({ lib, notify, navigate, animate }) {
  const dialog = el('character-dialog');
  const list = el('character-list');
  const partsHost = el('character-parts');
  const previewHost = el('character-preview');
  const status = el('character-status');
  let current = null;       // { prefix, data }
  let dispose = null;
  let ticket = 0;

  function say(text = '', error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
    status.hidden = !text;
  }

  function clearPreview() {
    dispose?.();
    dispose = null;
    previewHost.replaceChildren();
  }

  async function loadList(query = '') {
    const current = ++ticket;
    list.replaceChildren(node('p', 'Loading characters…', 'quiet'));
    try {
      const characters = await lib('characters', { query });
      if (current !== ticket) return;
      list.replaceChildren();
      if (!characters.length) {
        list.append(node('p', 'No characters match. Model names are still being indexed, so more may appear.', 'quiet'));
        return;
      }
      for (const character of characters.slice(0, 400)) {
        const item = node('button');
        item.type = 'button';
        item.setAttribute('role', 'option');
        item.dataset.prefix = character.prefix;
        item.append(node('span', character.prefix), node('small', character.parts + ' parts'));
        item.title = character.location.join('\n');
        item.addEventListener('click', () => choose(character.prefix));
        list.append(item);
      }
    } catch (error) { if (current === ticket) say(error.message, true); }
  }

  async function choose(prefix, outfit = null) {
    say();
    clearPreview();
    for (const item of list.children) item.setAttribute('aria-selected', String(item.dataset?.prefix === prefix));
    partsHost.replaceChildren(node('p', 'Reading parts…', 'quiet'));
    try {
      const data = await lib('character-parts', { prefix, outfit });
      current = { prefix, data };
      drawParts();
    } catch (error) { partsHost.replaceChildren(); say(error.message, true); }
  }

  function drawParts() {
    const { prefix, data } = current;
    partsHost.replaceChildren();
    partsHost.append(node('h3', prefix));
    const locations = [...new Set(data.parts.map(part => part.location))];
    partsHost.append(node('p', 'Stored in ' + locations.join(', '), 'quiet'));
    // The main preview comes first: the decoder's own outfit, hair and skin code on the game index.
    gameControls(partsHost, prefix);
    partsHost.append(node('h4', 'Assemble from parts', 'assembly-title'), node('p', 'OpenSix\'s own assembly of the parts chosen below. It finds hair pieces by name, so a style can lose pieces. It is the one that the animation player plays.', 'quiet'));
    if (data.outfits?.length) {
      // The character's own wardrobe kit lists the outfits that the game defines for it.
      const field = node('label', undefined, 'outfit-field');
      field.append(node('span', 'Outfit'));
      const choice = node('select');
      choice.id = 'character-outfit';
      choice.setAttribute('aria-label', 'Outfit for the assembly');
      data.outfits.forEach((outfit, number) => choice.append(new Option((number + 1) + ' of ' + data.outfits.length + ' · ' + outfit.label, String(outfit.id))));
      choice.value = String(data.outfit);
      choice.addEventListener('change', () => choose(prefix, Number(choice.value)));
      field.append(choice);
      partsHost.append(field, node('p', 'These outfits come from the wardrobe data that the game stores for this character. The first one is the look the game defines most often.', 'quiet'));
    }
    if (data.legacy) partsHost.append(node('p', 'This character has a complete cutscene body and head. They are selected by default.', 'quiet'));
    else if (data.parts.some(part => part.tintable)) {
      partsHost.append(node('p', 'Garments take the colour that the outfit gives them. Where it names none, choose a fabric colour below. Skin parts take their tone from the head texture.', 'quiet'));
    }
    const groups = new Map();
    for (const part of data.parts) (groups.get(part.group) ?? groups.set(part.group, []).get(part.group)).push(part);
    for (const [group, parts] of groups) {
      const section = node('div', undefined, 'part-group');
      section.append(node('h4', group));
      for (const part of parts) {
        const row = node('label', undefined, 'part-row');
        const box = node('input');
        box.type = 'checkbox';
        box.checked = part.default;
        box.dataset.rowIndex = String(part.rowIndex);
        row.append(box, node('span', part.name, 'mono'), node('small', part.copies > 1 ? part.copies + ' detail levels' : ''));
        if (part.variants > 1) {
          // The wardrobe catalogue lists several texture sets (colours) for this garment.
          const choice = node('select');
          choice.setAttribute('aria-label', 'Texture set for ' + part.label);
          choice.dataset.rowIndex = String(part.rowIndex);
          for (let i = 0; i < part.variants; i++) choice.append(new Option('Colour ' + (i + 1) + ' of ' + part.variants, String(i)));
          row.append(choice);
        } else if (part.variants === 1) row.append(node('small', 'textured'));
        if (part.tintable) {
          // The catalogue stores no colour for this garment: the game sets it at run time, so the viewer offers a choice.
          const fabric = node('select');
          fabric.setAttribute('aria-label', 'Fabric colour for ' + part.label);
          fabric.dataset.fabricRow = String(part.rowIndex);
          for (const colour of data.colours) fabric.append(new Option(colour.name, colour.id));
          fabric.value = part.colour;
          row.append(fabric);
        }
        row.title = part.location + '/' + part.name;
        section.append(row);
      }
      partsHost.append(section);
    }
    const actions = node('div', undefined, 'character-actions');
    const preview = node('button', 'Preview assembled character');
    preview.type = 'button';
    preview.addEventListener('click', () => assemble(preview));
    actions.append(preview);
    const archives = [...new Map(data.parts.map(part => [part.ref, part.location])).entries()];
    for (const [ref, location] of archives.slice(0, 3)) {
      const show = node('button', 'Show ' + location.split('/').at(-1) + ' in the explorer');
      show.type = 'button';
      show.addEventListener('click', () => { dialog.close(); navigate?.('rpf:' + ref); });
      actions.append(show);
    }
    partsHost.append(actions);
  }

  // The decoder's own look of the character, exported by the decoder's code from the decoder's indexes (built once in the background).
  function gameControls(host, prefix) {
    const box = node('div', undefined, 'game-box');
    host.append(box);
    const refresh = async () => {
      if (current?.prefix !== prefix || !box.isConnected) return;
      let state;
      try { state = await lib('game-status'); } catch (error) { box.replaceChildren(node('p', error.message, 'quiet')); return; }
      if (current?.prefix !== prefix || !box.isConnected) return;
      box.replaceChildren();
      if (state.ready) {
        let outfits = [];
        try { outfits = (await lib('game-look', { prefix })).outfits; } catch (error) { box.append(node('p', 'The game lists no outfits for this character: ' + error.message, 'quiet')); return; }
        if (current?.prefix !== prefix || !box.isConnected) return;
        const field = node('label', undefined, 'outfit-field');
        field.append(node('span', 'Outfit'));
        const choice = node('select');
        choice.setAttribute('aria-label', 'Outfit');
        outfits.forEach(outfit => choice.append(new Option((outfit.id + 1) + ' of ' + outfits.length + ' · ' + outfit.label, String(outfit.id))));
        field.append(choice);
        const button = node('button', 'Preview outfit');
        button.type = 'button';
        button.classList.add('primary');
        button.addEventListener('click', () => assembleGame(button, prefix, Number(choice.value)));
        box.append(field, button, node('p', 'The model, its textures, skin, face, culls, hair and colours as the game builds them. The part list below does not apply to it.', 'quiet'));
      } else if (state.state === 'running') {
        const percent = state.total ? Math.floor(100 * state.done / state.total) + '%' : '';
        box.append(node('p', 'Building the game index: ' + [state.archive, state.stage, percent].filter(Boolean).join(' · ') + '. This runs once, in the background.', 'quiet'));
        setTimeout(refresh, 2000);
      } else {
        if (state.state === 'failed') box.append(node('p', 'The index stopped: ' + state.error, 'quiet'));
        const build = node('button', 'Build the game index');
        build.type = 'button';
        build.classList.add('primary');
        build.addEventListener('click', async () => { build.disabled = true; try { await lib('game-start'); } catch (error) { say(error.message, true); } refresh(); });
        box.append(build, node('p', 'The game is read through an index of packs.rpf and data.rpf. Building it takes a few minutes on a hard disk and is done once.', 'quiet'));
      }
    };
    // The box is attached to the dialog after this returns.
    setTimeout(refresh, 0);
  }

  async function assembleGame(trigger, prefix, look) {
    trigger.disabled = true;
    clearPreview();
    say('Exporting ' + prefix + '…');
    const mine = ++ticket;
    try {
      const output = await lib('game-character', { prefix, look });
      if (mine !== ticket) return;
      say();
      const result = output.result;
      const save = filename => window.opensix.savePreview(result.id, filename, prefix).then(name => { if (name) say('Saved ' + name + '.'); }, error => say(error.message, true));
      previewHost.append(node('p', result.triangles?.toLocaleString() + ' triangles from ' + (output.parts?.length ?? 1) + ' parts', 'quiet'));
      dispose = renderAsset(previewHost, { ...result, items: [], lods: [] }, () => {}, save, error => say(error.message, true), () => {}, () => {});
    } catch (error) { say(error.message, true); }
    finally { trigger.disabled = false; }
  }

  function selectedRows() {
    return [...partsHost.querySelectorAll('input[type=checkbox]:checked')].map(box => Number(box.dataset.rowIndex));
  }

  async function assemble(trigger) {
    const rows = selectedRows();
    if (!rows.length) return say('Choose at least one part.', true);
    trigger.disabled = true;
    clearPreview();
    say('Assembling ' + rows.length + ' parts and resolving their textures…');
    const mine = ++ticket;
    try {
      const variants = {};
      for (const choice of partsHost.querySelectorAll('select[data-row-index]')) variants[choice.dataset.rowIndex] = Number(choice.value);
      const colours = {};
      for (const choice of partsHost.querySelectorAll('select[data-fabric-row]')) colours[choice.dataset.fabricRow] = choice.value;
      const output = await lib('assemble-character', { prefix: current.prefix, rows, variants, colours, outfit: current.data.outfit });
      if (mine !== ticket) return;
      say();
      let result = output.result;
      let save;
      if (output.single) {
        const preview = await window.opensix.request('/api/preview?' + new URLSearchParams({ archive: output.single.archive, entry: String(output.single.entry) }));
        result = preview;
      }
      save = filename => window.opensix.savePreview(result.id, filename, current.prefix).then(name => { if (name) say('Saved ' + name + '.'); },
        error => say(error.message, true));
      const meta = node('p', result.triangles?.toLocaleString() + ' triangles from ' + (output.parts?.length ?? 1) + ' parts', 'quiet');
      previewHost.append(meta);
      dispose = renderAsset(previewHost, { ...result, items: [], lods: [] }, () => {}, save, error => say(error.message, true), () => {}, () => {});
      // The assembled character can be played on in the animation player; it keeps this preview and its outfit.
      if (animate && result.id) {
        const play = node('button', 'Animate this character');
        play.type = 'button';
        play.addEventListener('click', () => animate({ modelId: result.id, prefix: current.prefix, parts: output.parts ?? null, request: { prefix: current.prefix, rows, variants, colours, outfit: current.data.outfit } }));
        previewHost.append(play);
      }
    } catch (error) { say(error.message, true); }
    finally { trigger.disabled = false; }
  }

  let typing;
  el('character-query').addEventListener('input', event => {
    clearTimeout(typing);
    typing = setTimeout(() => loadList(event.target.value), 200);
  });
  el('close-character').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { clearPreview(); ticket++; });

  return {
    async open(prefix = null, query = '') {
      el('character-query').value = query;
      say();
      clearPreview();
      partsHost.replaceChildren();
      dialog.showModal();
      await loadList(query);
      if (prefix) await choose(prefix);
    },
  };
}
