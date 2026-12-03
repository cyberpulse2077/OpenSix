// Tests for app/skin-influences.mjs (the viewer's skinning with all the joints of the file). Run: node --test scripts/test-skin-influences.mjs
// The shaders themselves are checked by scripts/render-agree.mjs, which draws a character with them in a real WebGL context.
import assert from 'node:assert/strict';
import test from 'node:test';
// the same copy of three.js that app/skin-influences.mjs resolves
const THREE = await import(new URL('../app/node_modules/three/build/three.module.js', import.meta.url).href);
const { hasSecondSet, patchedClone, useEightInfluences } = await import('../app/skin-influences.mjs');

// A skinned mesh of one triangle. `second`: weights of the second joint set (null: the mesh has none). The first set is stored rescaled to sum to 1, as
// GLTFLoader leaves it (it calls normalizeSkinWeights).
function skinnedMesh({ first, second }) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  const joints = (list) => new THREE.Uint16BufferAttribute(list.flatMap(() => [0, 1, 2, 3]), 4);
  geometry.setAttribute('skinIndex', joints([0, 1, 2]));
  const sum = first.reduce((a, b) => a + b, 0);
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute([0, 1, 2].flatMap(() => first.map(w => w / sum)), 4));
  if (second) {
    geometry.setAttribute('joints_1', joints([0, 1, 2]));
    geometry.setAttribute('weights_1', new THREE.Float32BufferAttribute([0, 1, 2].flatMap(() => second), 4));
  }
  const mesh = new THREE.SkinnedMesh(geometry, new THREE.MeshStandardMaterial({ name: 'dress' }));
  mesh.bind(new THREE.Skeleton([new THREE.Bone(), new THREE.Bone(), new THREE.Bone(), new THREE.Bone()]));
  return mesh;
}

test('a mesh with a second joint set gets the first set\'s weights back and a material that reads the second', () => {
  const mesh = skinnedMesh({ first: [0.3, 0.2, 0.1, 0.1], second: [0.2, 0.1, 0, 0] });
  const root = new THREE.Group(); root.add(mesh);
  const material = mesh.material;
  assert.equal(hasSecondSet(mesh), true);
  assert.equal(useEightInfluences(root), 1);
  const weights = mesh.geometry.getAttribute('skinWeight');
  // the file said 0.3, 0.2, 0.1, 0.1 and 0.2, 0.1: the first set holds 0.7 of the weight
  assert.deepEqual([weights.getX(0), weights.getY(0), weights.getZ(0), weights.getW(0)].map(v => +v.toFixed(6)), [0.3, 0.2, 0.1, 0.1]);
  assert.notEqual(mesh.material, material, 'a clone, never the shared material');
  assert.equal(mesh.material.name, 'dress');
  assert.ok(mesh.customDepthMaterial, 'the shadow is cast with all the joints too');
  // the material's shader gains the second set, in the position and in the normal
  const shader = { vertexShader: '#include <skinning_pars_vertex>\n#include <skinning_vertex>\n#include <skinnormal_vertex>\n' };
  mesh.material.onBeforeCompile(shader, null);
  assert.match(shader.vertexShader, /attribute vec4 joints_1/);
  assert.equal((shader.vertexShader.match(/weights_1\./g) ?? []).length, 8, 'four joints in the position and four in the normal');
  assert.doesNotMatch(shader.vertexShader, /#include <skinning_vertex>/);
  assert.notEqual(mesh.material.customProgramCacheKey(), new THREE.MeshStandardMaterial().customProgramCacheKey(), 'its own program');
});

test('a mesh without a second joint set is left alone', () => {
  const mesh = skinnedMesh({ first: [0.4, 0.3, 0.2, 0.1], second: null });
  const root = new THREE.Group(); root.add(mesh);
  const material = mesh.material;
  assert.equal(hasSecondSet(mesh), false);
  assert.equal(useEightInfluences(root), 0);
  assert.equal(mesh.material, material);
  assert.ok(!mesh.customDepthMaterial);
  assert.deepEqual([...mesh.geometry.getAttribute('skinWeight').array.slice(0, 4)].map(v => +v.toFixed(6)), [0.4, 0.3, 0.2, 0.1]);
});

test('running it twice does not scale the weights twice, and a patched material is not patched again', () => {
  const mesh = skinnedMesh({ first: [0.3, 0.2, 0.1, 0.1], second: [0.2, 0.1, 0, 0] });
  const root = new THREE.Group(); root.add(mesh);
  useEightInfluences(root);
  const patched = mesh.material;
  useEightInfluences(root);
  assert.equal(mesh.material, patched);
  assert.equal(+mesh.geometry.getAttribute('skinWeight').getX(0).toFixed(6), 0.3);
  assert.equal(patchedClone(patched), patched);
});
