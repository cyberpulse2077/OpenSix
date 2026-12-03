// node scripts/ui-smoke-game.mjs [weapon name] [interior query] [vehicle name]
// Drives the real app (Electron, the packaged renderer bundle) through the Weapons and Interiors dialogs with the DevTools protocol and asserts on the DOM: the
// list loads, a weapon's slots appear, Preview produces a canvas with a model of the triangles the worker reports. No screenshot is judged.
// Needs OPENSIX_DATA_DIR (a data folder whose game-index/<game key> holds the decoder's indexes), OPENSIX_GAME_DIR, and the rebuilt bundle (npm run build:viewer).
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const weapon = process.argv[2] ?? 'w_pi_duke_01';
const interior = process.argv[3] ?? null;
const vehicle = process.argv[4] ?? null;
const data = process.env.OPENSIX_DATA_DIR, game = process.env.OPENSIX_GAME_DIR ?? 'X:/GTA6-PC/GTA6.Xbox.v1.0.2.1';
if (!data) { console.error('Set OPENSIX_DATA_DIR.'); process.exit(2); }
const appFolder = fileURLToPath(new URL('../app/', import.meta.url));
const electron = createRequire(new URL('../app/package.json', import.meta.url))('electron');
const port = 9333;
// OPENSIX_EXE: the packaged portable OpenSix.exe instead of the app folder run by Electron (the portable one needs 20 s or more to unpack and open).
const launch = process.env.OPENSIX_EXE ? [process.env.OPENSIX_EXE, ['--remote-debugging-port=' + port]] : [electron, ['.', '--remote-debugging-port=' + port]];
const child = spawn(launch[0], launch[1], { cwd: appFolder, stdio: 'ignore', env: { ...process.env, OPENSIX_DATA_DIR: data, OPENSIX_GAME_DIR: game, OPENSIX_NO_LABEL_SCAN: '1', OPENSIX_NO_UPDATE_CHECK: '1' } });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
const assert = (id, pass, detail) => { results.push({ id, pass: Boolean(pass), detail }); console.log((pass ? '  pass ' : '  FAIL ') + id + '  ' + JSON.stringify(detail)); };
let socket;
try {
  let page;
  for (let i = 0; i < 120 && !page; i++) {
    await sleep(500);
    try { page = (await (await fetch('http://127.0.0.1:' + port + '/json')).json()).find(target => target.type === 'page' && target.url.startsWith('opensix://')); } catch { /* not up yet */ }
  }
  if (!page) throw new Error('The app window did not open.');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(resolve => socket.addEventListener('open', resolve));
  let id = 0;
  const pending = new Map();
  socket.addEventListener('message', event => { const message = JSON.parse(event.data); if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); } });
  const send = (method, params = {}) => new Promise(resolve => { const at = ++id; pending.set(at, resolve); socket.send(JSON.stringify({ id: at, method, params })); });
  const evaluate = async expression => { const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (reply.result.exceptionDetails) throw new Error(JSON.stringify(reply.result.exceptionDetails.exception?.description ?? reply.result.exceptionDetails)); return reply.result.result.value; };
  const until = async (expression, seconds, label) => { for (let i = 0; i < seconds * 2; i++) { const value = await evaluate(expression); if (value) return value; await sleep(500); } throw new Error('Timed out waiting for ' + label); };
  const ui = { weapons: 'document.querySelector("#game-dialog")' };
  await sleep(3000);

  console.log('== Weapons');
  await evaluate('document.querySelector("[data-action=weapons]").click()');
  assert('dialog-opens', await until('document.querySelector("#game-dialog")?.open === true', 10, 'the dialog'), {});
  const listed = await until('(() => { const n = document.querySelectorAll("#game-dialog .character-list button").length; return n > 0 ? n : 0; })()', 240, 'the list of weapons');
  assert('weapon-list-loads', listed > 50, { weaponsListed: listed });
  const chosen = await evaluate(`(() => { const b = [...document.querySelectorAll("#game-dialog .character-list button")].find(x => x.firstChild.textContent === ${JSON.stringify(weapon)}); if (!b) return false; b.click(); return true; })()`);
  assert('weapon-in-list', chosen, { weapon });
  const slots = await until('(() => { const n = document.querySelectorAll("#game-dialog .game-form select").length; return n > 3 ? n : 0; })()', 240, 'the slots of the weapon');
  assert('slots-listed', slots > 3, { selects: slots });
  const presetOptions = await evaluate('[...document.querySelectorAll("#game-dialog .game-form select")].filter(s => s.getAttribute("aria-label") === "Retail preset").map(s => s.options.length)[0] ?? 0');
  assert('retail-presets-listed', presetOptions > 1, { options: presetOptions });
  await evaluate('[...document.querySelectorAll("#game-dialog .game-form button")].find(b => b.textContent === "Preview").click()');
  await until('document.querySelector("#game-dialog .game-preview canvas") !== null', 300, 'the 3D view');
  const info = await evaluate('(() => { const p = document.querySelector("#game-dialog .game-preview"); return { text: p.querySelector("p")?.textContent, canvas: p.querySelector("canvas").width + "x" + p.querySelector("canvas").height, status: document.querySelector("#game-dialog .notice").hidden ? "" : document.querySelector("#game-dialog .notice").textContent }; })()');
  assert('weapon-preview-shown', /triangles/.test(info.text ?? '') && info.canvas !== '0x0' && info.status === '', info);
  await evaluate('document.querySelector("#game-dialog").close()');
  await sleep(500);

  if (vehicle) {
    console.log('== Vehicles');
    await evaluate('document.querySelector("[data-action=vehicles]").click()');
    await until('document.querySelector("#game-dialog")?.open === true', 10, 'the dialog');
    const listed = await until('(() => { const n = document.querySelectorAll("#game-dialog .character-list button").length; return n > 0 ? n : 0; })()', 300, 'the list of vehicles');
    assert('vehicle-list-loads', listed > 50, { vehiclesListed: listed });
    const picked = await evaluate(`(() => { const b = [...document.querySelectorAll("#game-dialog .character-list button")].find(x => x.firstChild.textContent === ${JSON.stringify(vehicle)}); if (!b) return false; b.click(); return true; })()`);
    assert('vehicle-in-list', picked, { vehicle });
    await until('document.querySelector("#game-dialog .game-form select") !== null', 120, 'the configurations');
    const configurations = await evaluate('document.querySelector("#game-dialog .game-form select").options.length');
    assert('configurations-listed', configurations > 0, { configurations });
    await evaluate('[...document.querySelectorAll("#game-dialog .game-form button")].find(b => b.textContent === "Preview").click()');
    await until('document.querySelector("#game-dialog .game-preview canvas") !== null', 300, 'the 3D view of the vehicle');
    const text = await evaluate('document.querySelector("#game-dialog .game-preview p")?.textContent');
    assert('vehicle-preview-shown', /triangles/.test(text ?? ''), { text });
    await evaluate('document.querySelector("#game-dialog").close()');
    await sleep(500);
  }
  if (interior) {
    console.log('== Interiors');
    await evaluate('document.querySelector("[data-action=interiors]").click()');
    await until('document.querySelector("#game-dialog")?.open === true', 10, 'the dialog');
    const rows = await until('(() => { const n = document.querySelectorAll("#game-dialog .character-list button").length; return n > 0 ? n : 0; })()', 900, 'the list of interiors');
    assert('interior-list-loads', rows > 0, { interiorsListed: rows });
    const picked = await evaluate(`(() => { const b = [...document.querySelectorAll("#game-dialog .character-list button")].find(x => x.firstChild.textContent.includes(${JSON.stringify(interior)})) ?? document.querySelector("#game-dialog .character-list button"); b.click(); return b.firstChild.textContent; })()`);
    await until('document.querySelector("#game-dialog .game-form") !== null', 60, 'the interior form');
    await evaluate('[...document.querySelectorAll("#game-dialog .game-form button")].find(b => b.textContent === "Preview").click()');
    await until('document.querySelector("#game-dialog .game-preview canvas") !== null', 1200, 'the 3D view of the interior');
    const text = await evaluate('document.querySelector("#game-dialog .game-preview p")?.textContent');
    assert('interior-preview-shown', /triangles/.test(text ?? ''), { interior: picked, text });
  }
} catch (error) {
  assert('no-error', false, { error: String(error.message ?? error) });
} finally {
  try { socket?.close(); } catch { /* closed */ }
  // the app and everything it started (its helper processes would outlive a plain kill)
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else child.kill('SIGKILL');
}
process.exit(results.every(item => item.pass) ? 0 : 1);
