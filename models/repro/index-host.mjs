// node models/repro/index-host.mjs
// Runs the real app/game-host.mjs with the real worker (opensix-preview.exe --game-index) on a throw-away data folder and replays what models/IndexHost.tla
// found about the 'close' handler: start(); stop(); start() in one turn (library.forget(), then the folder is chosen again). The killed first child's 'close'
// arrives after the second start and does `child = null; progress = failed`, so:
//   * progress is "failed" until the live builder prints its next progress line (this heals it within a second or so);
//   * stop() no longer knows the live builder: library.forget() cannot stop it, and the next start() may be accepted while it still runs.
// The check that counts: stop() stops the builder that is running. A second part starts the build from two hosts on one data folder (two OpenSix windows):
// exactly one builder may run, the other host must show it as running, and the folder must be free again when the builder is stopped.
// Needs the game folder (OPENSIX_GAME_DIR). Every worker that it starts is killed at the end and its data folder is deleted; the game folder is only read.
// Exit code 1 when a check fails (a bug), 0 when none does.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const game = process.env.OPENSIX_GAME_DIR ?? 'X:/GTA6-PC/GTA6.Xbox.v1.0.2.1';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const { createGameHost } = await import(pathToFileURL(fileURLToPath(new URL('../../app/game-host.mjs', import.meta.url))).href);

// The builders that belong to one data folder, by its unique name in their command line.
function builders(needle) {
  const script = `Get-CimInstance Win32_Process -Filter "Name='opensix-preview.exe'" | Where-Object { $_.CommandLine -like '*${needle}*' } | ForEach-Object { $_.ProcessId }`;
  const run = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
  return run.stdout.split(/\s+/).filter(Boolean).map(Number);
}
const killAll = needle => { for (const pid of builders(needle)) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); };

const data = mkdtempSync(join(tmpdir(), 'opensix-host-repro-'));
const needle = basename(data);
let failed = false;
try {
  // Control: without the early stop(), stop() does stop the builder (so it is the late 'close' that breaks it below).
  const control = createGameHost({ gameDir: game, dataDir: data });
  control.start();
  await sleep(2500);
  const running = builders(needle).length;
  control.stop();
  await sleep(2500);
  const stopped = builders(needle).length;
  console.log('control, start(); stop():                builders alive before:', running, ' after:', stopped);
  if (running !== 1 || stopped !== 0) throw new Error('The control failed: the check below would prove nothing.');
  killAll(needle);
  await sleep(1000);

  const host = createGameHost({ gameDir: game, dataDir: data });
  host.start(); host.stop(); host.start();
  await sleep(300);
  const early = await host.status();
  console.log('300 ms after start(); stop(); start():  host says', JSON.stringify({ state: early.state, error: early.error ?? null }), ' builders alive:', builders(needle).length);
  await sleep(3000);
  const later = await host.status();
  const alive = builders(needle).length;
  console.log('3 s later:                               host says', JSON.stringify({ state: later.state }), ' builders alive:', alive);
  host.stop();
  await sleep(3000);
  const left = builders(needle).length;
  console.log('after stop():                            builders alive:', left);
  console.log((left > 0 ? 'BUG  ' : 'ok   ') + 'stop() stops the builder that is running');
  if (left > 0) failed = true;
  killAll(needle);
  await sleep(1000);

  // Two OpenSix windows on one data folder (each has a host of its own, nothing in the host knows of the other): one builder, the other window shows it as
  // running, and when the builder ends the folder is free (the lock goes with the process, however it ends).
  const a = createGameHost({ gameDir: game, dataDir: data }), b = createGameHost({ gameDir: game, dataDir: data });
  a.start();
  await sleep(2500);
  b.start();
  await sleep(2500);
  const both = builders(needle).length;
  const sa = await a.status(), sb = await b.status();
  console.log('two hosts, one folder:                   builders alive:', both, ' host A says', sa.state, ' host B says', sb.state, '(building: ' + sb.building + ')');
  const one = both === 1, shown = sb.state === 'running' && sb.building === true;
  console.log((one ? 'ok   ' : 'BUG  ') + 'one builder per work folder');
  console.log((shown ? 'ok   ' : 'BUG  ') + 'the other window shows the build as running');
  a.stop();
  await sleep(2500);
  const sb2 = await b.status();
  const freed = sb2.building === false && sb2.state !== 'running';
  console.log('the builder was stopped:                 host B says', sb2.state, '(building: ' + sb2.building + ')');
  console.log((freed ? 'ok   ' : 'BUG  ') + 'the lock goes with the builder');
  b.start();
  await sleep(2500);
  const next = builders(needle).length;
  console.log((next === 1 ? 'ok   ' : 'BUG  ') + 'the next build can start (builders alive: ' + next + ')');
  if (!one || !shown || !freed || next !== 1) failed = true;
} finally {
  killAll(needle);
  await sleep(1500);
  rmSync(data, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
