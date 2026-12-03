// node models/repro/dialog-stale-ticket.mjs
// Runs the real app/game-ui.mjs (Interiors tab) in a hidden Electron window with a stubbed lib() and a stubbed 3D view, and replays what
// models/GameDialog.tla found: typing in the filter box bumps the shared `ticket`, so the reply of an export that is already running is dropped and the
// "Exporting ..." line stays, and a list read that was started before an export is dropped and "Reading the interiors ..." stays.
// Prints what is on screen at each point; exit code 1 when the dialog is left in either state (the bug), 0 when it is not.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const app = fileURLToPath(new URL('../../app/', import.meta.url));
const electron = createRequire(join(app, 'package.json'))('electron');
const folder = mkdtempSync(join(tmpdir(), 'opensix-dialog-repro-'));
try {
  // The file under test: app/game-ui.mjs, or the path given (a changed copy). Whatever './asset-viewer.mjs' resolves to beside it is replaced by the stub.
  const target = process.argv[2] ? resolve(process.argv[2]) : join(app, 'game-ui.mjs');
  const gameUi = pathToFileURL(target).href;
  const viewer = pathToFileURL(join(dirname(target), 'asset-viewer.mjs')).href;
  const page = readFileSync(join(here, 'dialog-page.html.template'), 'utf8')
    .replace('@@VIEWER@@', viewer).replace('@@STUB@@', pathToFileURL(join(here, 'stub-viewer.mjs')).href).replace('@@GAMEUI@@', gameUi);
  const pageFile = join(folder, 'page.html'), resultFile = join(folder, 'result.json');
  writeFileSync(pageFile, page);
  const code = await new Promise(resolve => {
    const child = spawn(electron, [join(here, 'dialog-main.cjs'), pageFile, resultFile, join(folder, 'profile')], { stdio: 'ignore', windowsHide: true });
    const started = Date.now();
    const stop = value => { clearInterval(poll); spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); resolve(value); };
    const poll = setInterval(() => {
      if (existsSync(resultFile)) { try { JSON.parse(readFileSync(resultFile, 'utf8')); stop(0); } catch { /* still being written */ } }
      else if (Date.now() - started > 60_000) stop('timeout');
    }, 50);
    child.on('exit', value => { if (!existsSync(resultFile)) stop(value ?? 1); });
  });
  if (code === 'timeout' || !existsSync(resultFile)) throw new Error('the page did not answer');
  const result = JSON.parse(readFileSync(resultFile, 'utf8'));
  if (result.error) throw new Error(result.error);
  console.log(JSON.stringify(result, null, 2));
  const stuckBanner = /Exporting/.test(result.exportFinishedAfterTyping.banner) || result.exportFinishedAfterTyping.modelsShown === 0;
  const stuckList = /Reading/.test(result.afterBothFinished.list);
  console.log((stuckBanner ? 'BUG  ' : 'ok   ') + 'export finished after typing in the filter: banner "' + result.exportFinishedAfterTyping.banner + '", models shown ' + result.exportFinishedAfterTyping.modelsShown);
  console.log((stuckList ? 'BUG  ' : 'ok   ') + 'list read that began before the export: list says "' + result.afterBothFinished.list + '"');
  process.exitCode = stuckBanner || stuckList ? 1 : 0;
} finally { rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); }   // the Electron profile is inside it
