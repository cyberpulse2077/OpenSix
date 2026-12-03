// Sliders for the body shape controls (weight and muscle by region, breasts, hips and so on) of the animation player. The values drive the
// body-shape rig programs that the player already runs for the helper bones, so the clothing follows the shape.
import { BODY_CONTROLS, controlMin } from './body-controls.mjs';

const element = (tag, text) => {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  return el;
};

const title = name => name.replace(/^gc/, '').replace(/^(weight|muscle)/, '$1 ').replace(/(.)(height|spacing|width|scale|round)$/, '$1 $2');

// `onChange(values)` gets { name: value } for the controls that are not zero.
export function bodyPanel(onChange) {
  const panel = element('details');
  panel.className = 'expression-panel body-panel';
  panel.append(element('summary', 'Body shape · weight and muscle'));
  const values = {};
  const reset = element('button', 'Reset body shape');
  reset.type = 'button';
  const list = element('div');
  list.className = 'expression-list';
  const rows = [];
  for (const [name] of BODY_CONTROLS) {
    const row = element('label');
    row.className = 'expression-row';
    const slider = element('input');
    slider.type = 'range';
    slider.min = String(controlMin(name));
    slider.max = '1';
    slider.step = '0.05';
    slider.value = '0';
    slider.setAttribute('aria-label', name);
    const output = element('output', '0.00');
    slider.addEventListener('input', () => {
      const value = Number(slider.value);
      output.textContent = value.toFixed(2);
      if (value) values[name] = value; else delete values[name];
      onChange({ ...values });
    });
    row.append(element('span', title(name)), slider, output);
    rows.push([slider, output, name]);
    list.append(row);
  }
  reset.addEventListener('click', () => {
    for (const [slider, output, name] of rows) { slider.value = '0'; output.textContent = '0.00'; delete values[name]; }
    onChange({});
  });
  const note = element('p', 'Applies to the clip that is playing (or to the standing pose when none is chosen).');
  note.className = 'expression-note';
  panel.append(reset, list, note);
  return panel;
}
