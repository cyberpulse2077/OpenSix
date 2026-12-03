// Debug views for a loaded model: unlit base colour, normals, a UV checker, vertex colour, wireframe, the materials one by one (show, hide, solo),
// a fly camera (WASD to move, Q and E down and up, drag to look, Shift to go faster) and a screenshot of the 3D view.
import * as THREE from 'three';
import { hasSecondSet, patchedClone } from './skin-influences.mjs';

const element = (tag, text) => {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  return el;
};

function checker() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  const context = canvas.getContext('2d');
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    context.fillStyle = (x + y) % 2 ? '#d9d9d9' : '#4a4a4a';
    context.fillRect(x * 32, y * 32, 32, 32);
  }
  // A mark in the first cell, so that mirrored or rotated islands show.
  context.fillStyle = '#d33';
  context.fillRect(0, 0, 32, 32);
  context.fillStyle = '#fff';
  context.font = '24px sans-serif';
  context.fillText('0,0', 2, 24);
  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// `viewer` = { root, renderer, scene, camera, control }. Returns { panel, update }: `update(seconds)` runs every frame (the fly camera).
export function viewControls({ root, renderer, scene, camera, control }) {
  const meshes = [];
  root.traverse(object => { if (object.isMesh) meshes.push(object); });
  if (!meshes.length) return null;
  const original = new Map(meshes.map(mesh => [mesh, mesh.material]));
  const replacements = new Map(), patched = new Map();
  let mode = 'shaded', wireframe = false;
  const swatch = THREE.MeshStandardMaterial;
  const make = (kind, source) => {
    if (kind === 'normals') return new THREE.MeshNormalMaterial({ side: THREE.DoubleSide });
    if (kind === 'unlit') return new THREE.MeshBasicMaterial({ map: source?.map ?? null, color: source?.map ? 0xffffff : (source?.color ?? 0x888888), side: THREE.DoubleSide, transparent: source?.transparent, alphaTest: source?.alphaTest });
    if (kind === 'uv') return new swatch({ map: checker(), roughness: 1, metalness: 0, side: THREE.DoubleSide });
    return new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
  };
  const materialFor = mesh => {
    const source = original.get(mesh);
    if (mode === 'shaded') return source;
    if (mode === 'vertex' && !mesh.geometry.getAttribute('color')) return new THREE.MeshBasicMaterial({ color: 0x777777, side: THREE.DoubleSide });
    const key = mode + ':' + (Array.isArray(source) ? source.map(item => item.uuid).join() : source.uuid);
    if (!replacements.has(key)) replacements.set(key, make(mode, Array.isArray(source) ? source[0] : source));
    return replacements.get(key);
  };
  const refresh = () => {
    for (const mesh of meshes) {
      // the meshes with a second joint set keep all their joints in every view (see skin-influences.mjs)
      const material = materialFor(mesh);
      mesh.material = hasSecondSet(mesh) ? (patched.get(material) ?? patched.set(material, patchedClone(material)).get(material)) : material;
      for (const material of [mesh.material].flat()) { material.wireframe = wireframe; material.needsUpdate = true; }
    }
  };

  const panel = element('details');
  panel.className = 'view-panel';
  panel.append(element('summary', 'View'));
  const select = element('select');
  select.setAttribute('aria-label', 'Shading');
  for (const [value, title] of [['shaded', 'Shaded'], ['unlit', 'Base colour, unlit'], ['normals', 'Normals'], ['uv', 'UV checker'], ['vertex', 'Vertex colour']]) {
    const option = element('option', title);
    option.value = value;
    select.append(option);
  }
  select.addEventListener('change', () => { mode = select.value; refresh(); });
  const wire = element('input');
  wire.type = 'checkbox';
  wire.addEventListener('change', () => { wireframe = wire.checked; refresh(); });
  const wireLabel = element('label', 'Wireframe');
  wireLabel.prepend(wire);

  // Materials: one row each, by name; hide or solo.
  const names = [...new Set(meshes.flatMap(mesh => [original.get(mesh)].flat().map(material => material.name || 'material')))];
  const list = element('div');
  list.className = 'view-materials';
  const checks = new Map();
  const apply = () => {
    for (const mesh of meshes) {
      const name = [original.get(mesh)].flat()[0]?.name || 'material';
      mesh.visible = checks.get(name)?.checked !== false;
    }
  };
  for (const name of names) {
    const row = element('label');
    const box = element('input');
    box.type = 'checkbox';
    box.checked = true;
    box.addEventListener('change', apply);
    checks.set(name, box);
    const solo = element('button', 'Solo');
    solo.type = 'button';
    solo.addEventListener('click', event => { event.preventDefault(); for (const [other, check] of checks) check.checked = other === name; apply(); });
    row.append(box, element('span', name), solo);
    list.append(row);
  }
  const showAll = element('button', 'Show all');
  showAll.type = 'button';
  showAll.addEventListener('click', () => { for (const check of checks.values()) check.checked = true; apply(); });

  // The fly camera.
  const keys = new Set();
  let fly = false, looking = false, yaw = 0, pitch = 0, last = null;
  const flyBox = element('input');
  flyBox.type = 'checkbox';
  const flyLabel = element('label', 'Fly camera (WASD, Q, E, drag to look)');
  flyLabel.prepend(flyBox);
  const element3d = renderer.domElement;
  flyBox.addEventListener('change', () => {
    fly = flyBox.checked;
    control.enabled = !fly;
    if (fly) { const direction = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ'); yaw = direction.y; pitch = direction.x; element3d.tabIndex = 0; element3d.focus(); }
    else control.target.copy(camera.position).add(new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).multiplyScalar(Math.max(camera.position.length(), 1)));
  });
  element3d.addEventListener('keydown', event => { if (fly) { keys.add(event.code); event.preventDefault(); } });
  element3d.addEventListener('keyup', event => keys.delete(event.code));
  element3d.addEventListener('blur', () => keys.clear());
  element3d.addEventListener('pointerdown', event => { if (fly) { looking = true; last = [event.clientX, event.clientY]; element3d.setPointerCapture(event.pointerId); element3d.focus(); } });
  element3d.addEventListener('pointerup', () => { looking = false; });
  element3d.addEventListener('pointermove', event => {
    if (!fly || !looking) return;
    yaw -= (event.clientX - last[0]) * 0.004;
    pitch = Math.max(-1.5, Math.min(1.5, pitch - (event.clientY - last[1]) * 0.004));
    last = [event.clientX, event.clientY];
    camera.quaternion.setFromEuler(new THREE.Euler(pitch, yaw, 0, 'YXZ'));
  });
  const box = new THREE.Box3().setFromObject(root);
  const speed = Math.max(box.getSize(new THREE.Vector3()).length() * 0.35, 0.05);
  const update = seconds => {
    if (!fly || !keys.size) return;
    const step = speed * seconds * (keys.has('ShiftLeft') || keys.has('ShiftRight') ? 3 : 1);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
    if (keys.has('KeyW')) camera.position.addScaledVector(forward, step);
    if (keys.has('KeyS')) camera.position.addScaledVector(forward, -step);
    if (keys.has('KeyD')) camera.position.addScaledVector(right, step);
    if (keys.has('KeyA')) camera.position.addScaledVector(right, -step);
    if (keys.has('KeyE')) camera.position.y += step;
    if (keys.has('KeyQ')) camera.position.y -= step;
  };

  // A screenshot of the 3D view: copied to the clipboard and offered as a PNG file.
  const shot = element('button', 'Screenshot');
  shot.type = 'button';
  shot.addEventListener('click', () => {
    renderer.render(scene, camera);
    element3d.toBlob(async blob => {
      if (!blob) return;
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); shot.textContent = 'Copied to the clipboard'; }
      catch {
        const link = element('a');
        link.href = URL.createObjectURL(blob);
        link.download = 'opensix-view.png';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
        shot.textContent = 'Saved';
      }
      setTimeout(() => { shot.textContent = 'Screenshot'; }, 2000);
    }, 'image/png');
  });
  const materials = element('details');
  materials.append(element('summary', 'Materials · ' + names.length), list, showAll);
  panel.append(select, wireLabel, flyLabel, shot, materials);
  return { panel, update };
}
