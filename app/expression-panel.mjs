// A panel of sliders for the expression shape keys (glTF morph targets) of the heads in a loaded model. The keys are the inputs of the head's face
// network (`face_000` ...); the game's own names for them are not in its files, so they are only numbered. A search box narrows the list, and the
// keys that are set stay at the top.
const element = (tag, text) => {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  return el;
};

const LIST_LIMIT = 48;

// Returns the panel (a <details> element) or null when the model has no shape keys. `onChange` runs after a slider moves (a model that
// is drawn only on demand needs it).
export function expressionPanel(root, onChange = () => {}) {
  const meshes = [];
  root.traverse(object => { if (object.isMesh && object.morphTargetDictionary && object.morphTargetInfluences?.length) meshes.push(object); });
  if (!meshes.length) return null;
  const names = Object.keys(meshes[0].morphTargetDictionary);
  const weights = new Map();
  const apply = (name, value) => {
    for (const mesh of meshes) {
      const index = mesh.morphTargetDictionary?.[name];
      if (index !== undefined) mesh.morphTargetInfluences[index] = value;
    }
    if (value) weights.set(name, value); else weights.delete(name);
    onChange();
  };
  const panel = element('details');
  panel.className = 'expression-panel';
  panel.append(element('summary', 'Expression · ' + names.length + ' shape keys'));
  const search = element('input');
  search.type = 'search';
  search.placeholder = 'Filter, e.g. face_012';
  search.setAttribute('aria-label', 'Filter expression shape keys');
  const reset = element('button', 'Reset expression');
  reset.type = 'button';
  const list = element('div');
  list.className = 'expression-list';
  const note = element('p');
  note.className = 'expression-note';
  panel.append(search, reset, list, note);
  const render = () => {
    const query = search.value.trim().toLowerCase();
    const active = names.filter(name => weights.has(name));
    const rest = names.filter(name => !weights.has(name) && name.toLowerCase().includes(query));
    const shown = [...active.filter(name => name.toLowerCase().includes(query)), ...rest].slice(0, LIST_LIMIT);
    list.replaceChildren();
    for (const name of shown) {
      const row = element('label');
      row.className = 'expression-row';
      const title = element('span', name);
      const slider = element('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '1';
      slider.step = '0.01';
      slider.value = String(weights.get(name) ?? 0);
      slider.setAttribute('aria-label', name);
      const value = element('output', Number(slider.value).toFixed(2));
      slider.addEventListener('input', () => { value.textContent = Number(slider.value).toFixed(2); apply(name, Number(slider.value)); });
      row.append(title, slider, value);
      list.append(row);
    }
    note.textContent = names.filter(name => name.toLowerCase().includes(query)).length > shown.length
      ? 'Showing ' + shown.length + ' of ' + names.filter(name => name.toLowerCase().includes(query)).length + ' keys; filter to find others.' : '';
  };
  search.addEventListener('input', render);
  reset.addEventListener('click', () => { for (const name of [...weights.keys()]) apply(name, 0); render(); });
  render();
  return panel;
}
