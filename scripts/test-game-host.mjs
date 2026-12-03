import assert from 'node:assert/strict';
import test from 'node:test';
import { createGameHost } from '../app/game-host.mjs';

// The worker side is tested in native/preview (hair_export.rs and the decoder sources). These tests cover the host's rules.
test('without a game folder there is nothing to report and nothing to start', async () => {
  const host = createGameHost({ gameDir: null, dataDir: '.' });
  assert.deepEqual(await host.status(), { state: 'none', ready: false });
  assert.throws(() => host.start(), /Choose the game folder first/);
  await assert.rejects(host.look('cs_annabelle'), /Choose the game folder first/);
  await assert.rejects(host.character({ prefix: 'cs_annabelle' }), /Choose the game folder first/);
});

test('stopping a build that never ran is harmless', () => {
  const host = createGameHost({ gameDir: null, dataDir: '.' });
  host.stop();
});

test('weapons and interiors need the game folder too, and the interior index is started apart from the character index', async () => {
  const host = createGameHost({ gameDir: null, dataDir: '.' });
  assert.throws(() => host.startInteriors(), /Choose the game folder first/);
  await assert.rejects(host.weapons(), /Choose the game folder first/);
  await assert.rejects(host.weaponParts('w_ar_adb_01'), /Choose the game folder first/);
  await assert.rejects(host.weapon({ query: 'w_ar_adb_01' }), /Choose the game folder first/);
  await assert.rejects(host.interiors('lab'), /Choose the game folder first/);
  await assert.rejects(host.interior({ query: 'levels.rpf@1' }), /Choose the game folder first/);
});
