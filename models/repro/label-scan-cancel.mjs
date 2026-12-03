// node models/repro/label-scan-cancel.mjs
// Runs scanLabels() of app/library-index.mjs on the real game index (built here, in a throw-away data folder), cancels it in the middle and measures how long it
// keeps going. The library cancels a scan by making isCancelled() true (forget(), another game folder); scanLabels asked it once per archive, at the moment it
// handed every archive to the worker pool, so the pool went on with its whole queue. Passes when the scan has stopped within 5 s of the cancellation and says
// complete: false, and no progress or file writes come from it later; exit code 1 otherwise. The game folder is only read; the data folder is removed.
// Needs the game folder (OPENSIX_GAME_DIR). The label and texture jobs of the library are switched off (OPENSIX_NO_LABEL_SCAN): only the scan under test runs.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.OPENSIX_NO_LABEL_SCAN = '1';
const game = (process.env.OPENSIX_GAME_DIR ?? 'X:/GTA6-PC/GTA6.Xbox.v1.0.2.1').replace(/[\\/]+$/, '');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const app = fileURLToPath(new URL('../../app/', import.meta.url));
const { Library } = await import(pathToFileURL(join(app, 'library.mjs')).href);
const { scanLabels, scanRigs } = await import(pathToFileURL(process.argv[2] ?? join(app, 'library-index.mjs')).href);

const data = mkdtempSync(join(tmpdir(), 'opensix-scan-repro-'));
let failed = false;
try {
  const library = new Library(data);
  await library.configure(game, { remember: false });
  for (let i = 0; i < 180 && library.indexState.state === 'building'; i++) await sleep(1000);
  if (library.indexState.state !== 'ready' || !library.index) throw new Error('The index did not get built (' + library.indexState.state + ').');
  const directory = library.indexDirectory;
  const files = () => readdirSync(directory).map(name => [name, statSync(join(directory, name)).size].join(':')).sort().join(' ');

  let cancelled = false, cancelledAt = 0, lateProgress = 0, scannedAtCancel = 0, last = null;
  const started = Date.now();
  const scan = scanLabels({
    index: library.index, exe: library.exe, gameDir: library.gameDir, directory, threads: 2, done: library.labelsDone, mode: 'models',
    isCancelled: () => cancelled,
    onProgress: progress => { last = progress; if (cancelled && Date.now() - cancelledAt > 1000) lateProgress++; },
  });
  let settled = null;
  scan.then(result => { settled = { result, at: Date.now() }; }, error => { settled = { error: String(error && error.message || error), at: Date.now() }; });

  // The scan is in the middle of its work when some archives are done and the rest are not.
  for (let i = 0; i < 120 && !(last && last.done > 0 && last.done < last.total) && !settled; i++) await sleep(500);
  if (settled) throw new Error('The scan ended before it could be cancelled (' + JSON.stringify(settled.result ?? settled.error) + '): nothing to measure.');
  scannedAtCancel = last.done;
  console.log('scan running after ' + ((Date.now() - started) / 1000).toFixed(1) + ' s: ' + last.done + ' of ' + last.total + ' rows scanned; cancelling');
  cancelled = true; cancelledAt = Date.now();

  for (let i = 0; i < 40 && !settled; i++) await sleep(500);   // up to 20 s
  const stoppedAfter = settled ? (settled.at - cancelledAt) / 1000 : null;
  const before = files();
  await sleep(3000);
  const wrote = files() !== before;
  console.log(settled
    ? 'the scan ended ' + stoppedAfter.toFixed(1) + ' s after the cancellation: ' + JSON.stringify(settled.result ?? settled.error)
    : 'the scan was still running 20 s after the cancellation (rows scanned then: ' + (last?.done ?? '?') + ', at the cancellation: ' + scannedAtCancel + ')');
  console.log('progress reports more than 1 s after the cancellation: ' + lateProgress + '; files in the index folder changed after the scan ended: ' + wrote);
  const stopped = Boolean(settled) && stoppedAfter <= 5 && settled.result?.complete === false;
  const quiet = lateProgress === 0 && !wrote;
  console.log((stopped ? 'ok   ' : 'BUG  ') + 'the scan stops within 5 s of the cancellation and does not report complete');
  console.log((quiet ? 'ok   ' : 'BUG  ') + 'nothing is reported or written after it');
  if (!stopped || !quiet) failed = true;

  // The next run takes up where this one stopped: the archives that were done are not scanned again, the ones that were cut short are, and the file of
  // labels holds exactly the rows that the runs report (nothing written for a slice that was cut short).
  if (settled?.result) {
    const lines = () => (existsSync(join(directory, 'labels.jsonl')) ? readFileSync(join(directory, 'labels.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0);
    const firstTotal = last.total, found1 = settled.result.found, lines1 = lines();
    let again = false, total2 = null;
    const second = scanLabels({
      index: library.index, exe: library.exe, gameDir: library.gameDir, directory, threads: 2, done: library.labelsDone, mode: 'models',
      isCancelled: () => again, onProgress: progress => { total2 ??= progress.total; },
    });
    await sleep(1500);
    again = true;
    const result2 = await Promise.race([second, sleep(10000).then(() => null)]);
    const lines2 = lines();
    const resumes = total2 !== null && total2 < firstTotal;
    const consistent = result2 !== null && lines1 === found1 && lines2 === found1 + result2.found;
    console.log('second run: ' + total2 + ' rows to scan (the first run had ' + firstTotal + '); lines in labels.jsonl: ' + lines1 + ' after the first run (it found ' + found1 + '), ' + lines2 + ' after the second (it found ' + (result2?.found ?? '?') + ')');
    console.log((resumes ? 'ok   ' : 'BUG  ') + 'the archives that were done are not scanned again');
    console.log((consistent ? 'ok   ' : 'BUG  ') + 'the labels file holds exactly the rows that the runs found');
    if (!resumes || !consistent) failed = true;
  }

  // The scan of the clip dictionaries for the ped skeleton (scanRigs) has the same shape. Its bone list is made up (the real one comes from the label scan):
  // only the way it stops is looked at.
  let stopRigs = false, lastRigs = null, lateRigs = 0, stopRigsAt = 0;
  const rigs = scanRigs({
    index: library.index, exe: library.exe, gameDir: library.gameDir, directory, ped: [1, 2, 3], pedKey: 'repro', done: new Set(), threads: 2,
    isCancelled: () => stopRigs, onProgress: progress => { lastRigs = progress; if (stopRigs && Date.now() - stopRigsAt > 1000) lateRigs++; },
  });
  let rigsSettled = null;
  rigs.then(result => { rigsSettled = { result, at: Date.now() }; }, error => { rigsSettled = { error: String(error && error.message || error), at: Date.now() }; });
  for (let i = 0; i < 120 && !(lastRigs && lastRigs.done > 0 && lastRigs.done < lastRigs.total) && !rigsSettled; i++) await sleep(250);
  if (rigsSettled) {
    console.log('the rig scan ended by itself before it could be cancelled: ' + JSON.stringify(rigsSettled.result ?? rigsSettled.error) + ' (not measured)');
  } else {
    stopRigs = true; stopRigsAt = Date.now();
    for (let i = 0; i < 40 && !rigsSettled; i++) await sleep(500);
    const after = rigsSettled ? (rigsSettled.at - stopRigsAt) / 1000 : null;
    const rigsOk = Boolean(rigsSettled) && after <= 5 && rigsSettled.result?.complete === false && lateRigs === 0;
    console.log('rig scan: ' + (rigsSettled ? 'ended ' + after.toFixed(1) + ' s after the cancellation: ' + JSON.stringify(rigsSettled.result ?? rigsSettled.error) : 'still running 20 s after the cancellation') + '; progress reports later than 1 s after: ' + lateRigs);
    console.log((rigsOk ? 'ok   ' : 'BUG  ') + 'the rig scan stops within 5 s of the cancellation, does not report complete and reports nothing after');
    if (!rigsOk) failed = true;
  }
} catch (error) {
  console.error(String(error && error.message || error));
  failed = true;
} finally {
  // The scan's worker threads end with this process; the data folder is removed by name.
  if (existsSync(data)) rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit(failed ? 1 : 0);
