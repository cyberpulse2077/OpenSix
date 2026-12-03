// node models/repro/library-configure.mjs
// Runs the real app/library.mjs (class Library) on the real game folder with a throw-away data folder and replays what models/LibraryIndex.tla found:
// configure(A) starts the library index build; configure(B) while it runs makes A's build stop (its `gameDir !== gameDir` test) but rebuild() returns early
// because indexState is already "building", so no build for B starts, and A's `.catch` ignores the stale folder: indexState stays "building" with no job.
// B is a directory junction to the same game folder (another path of the same install; it is removed with `rmdir`, which does not touch the target).
// The game folder is only read; the data folder and the junction are removed at the end. Exit code 1 when the library is left "building" with nothing
// running (the bug), 0 when it is not. The label and texture scans are switched off (OPENSIX_NO_LABEL_SCAN): only the archive index is looked at.
// A second part forgets the folder and chooses it again while its build runs, and expects that build to end "ready" with the index attached.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OPENSIX_NO_LABEL_SCAN = '1';
const game = (process.env.OPENSIX_GAME_DIR ?? 'X:/GTA6-PC/GTA6.Xbox.v1.0.2.1').replace(/[\\/]+$/, '');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// The file under test: app/library.mjs, or the path given (a changed copy).
const target = process.argv[2] ? pathToFileURL(process.argv[2]).href : pathToFileURL(fileURLToPath(new URL('../../app/library.mjs', import.meta.url))).href;
const { Library } = await import(target);

const work = mkdtempSync(join(tmpdir(), 'opensix-library-repro-'));
const data = join(work, 'data'), junction = join(work, 'second-path');
// The junction goes in the same folder as the data, but the data is removed by name, never by walking `work`.
const made = spawnSync('cmd', ['/c', 'mklink', '/J', junction, game.replace(/\//g, '\\')], { encoding: 'utf8', windowsHide: true });
if (!existsSync(junction)) { console.error('Could not make the junction: ' + made.stdout + made.stderr); rmSync(work, { recursive: true, force: true }); process.exit(2); }

// One sample per second: the state, and how much CPU this process used in that second (a running build uses it, a build that is gone does not).
async function watch(library, seconds) {
  const samples = [];
  let cpu = process.cpuUsage();
  for (let i = 0; i < seconds; i++) {
    await sleep(1000);
    const now = process.cpuUsage(cpu);
    cpu = process.cpuUsage();
    samples.push({ state: JSON.stringify(library.indexState), cpuMs: Math.round((now.user + now.system) / 1000) });
  }
  return samples;
}

let failed = false;
try {
  const library = new Library(data);
  await library.configure(game, { remember: false });
  // The build has only just started (it reads files, so it cannot be done yet): B is chosen while A is certainly building, however warm the file cache is.
  console.log('configure(A):               ', JSON.stringify({ state: library.indexState.state, phase: library.indexState.phase }));
  if (library.indexState.state !== 'building') throw new Error('The control failed: the build of A is not running, so the check below would prove nothing.');

  await library.configure(junction, { remember: false });       // B: the same install by another path, while A is building
  // A's build only looks at the cancellation at the start of each level of nested archives, which can take a while: wait until it has gone idle or the time is up.
  const limit = Number(process.env.OPENSIX_REPRO_SECONDS ?? 45);
  const samples = [];
  while (samples.length < limit) {
    samples.push(...await watch(library, 1));
    const last = samples.slice(-12);
    if (last.length === 12 && last.every(sample => sample.cpuMs < 150) && new Set(last.map(sample => sample.state)).size === 1) break;
  }
  console.log('waited ' + samples.length + ' s after configure(B)');
  const tail = samples.slice(-12);
  const frozen = new Set(tail.map(sample => sample.state)).size === 1 && tail.every(sample => sample.cpuMs < 150);
  console.log('configure(B) during the build; last 12 s:', JSON.stringify({ state: library.indexState.state, gameDir: library.gameDir === junction ? 'B' : 'A' }),
    ' cpu ms per second:', tail.map(sample => sample.cpuMs).join(' '));
  const stuck = library.indexState.state === 'building' && frozen;
  console.log((stuck ? 'BUG  ' : 'ok   ') + 'indexState is "building" only while a build is running (here: ' + (stuck ? 'nothing has changed or run for 12 s' : 'it is not stuck') + ')');
  if (stuck) failed = true;

  // forget() and choosing the folder again while the build runs (the second hole of models/LibraryIndex.tla): the new build must finish and attach the index.
  const second = new Library(join(work, 'data-2'));
  await second.configure(game, { remember: false });
  await sleep(2000);
  second.forget();
  await second.configure(game, { remember: false });
  let ended = null;
  for (let i = 0; i < 150 && !ended; i++) { await sleep(1000); if (second.indexState.state !== 'building') ended = second.indexState.state; }
  const attached = ended === 'ready' && Boolean(second.index);
  console.log((attached ? 'ok   ' : 'BUG  ') + 'forget() and choosing the folder again: the build ends "ready" with the index attached (it ended: ' + JSON.stringify(ended) + ')');
  if (!attached) failed = true;
} catch (error) {
  console.error(String(error && error.message || error));
  failed = true;
} finally {
  spawnSync('cmd', ['/c', 'rmdir', junction], { windowsHide: true });   // removes the junction only
  if (existsSync(junction)) console.error('The junction is still there: ' + junction + ' (remove it with rmdir, not with a recursive delete).');
  else rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
