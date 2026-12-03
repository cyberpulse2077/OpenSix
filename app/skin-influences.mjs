// Skins every vertex with all the joints the file gives it.
//
// The exported characters carry up to eight joint influences per vertex: JOINTS_0 / WEIGHTS_0 and a second set JOINTS_1 / WEIGHTS_1 (on the dress of
// cs_annabelle, 99 % of the vertices have a second set, holding up to 35 % of the weight). three.js reads only the first set and then rescales its weights to
// sum to 1 (GLTFLoader calls normalizeSkinWeights), so it moves those vertices by the wrong joints: up to 24 mm off on the body, 19 mm on the dress. Skin and
// garment are made of different vertices with different second sets, so they go wrong differently, and skin that lies inside the garment in the file comes out
// through it in the viewer.
//
// This puts the second set back into the vertex shader of the materials of the skinned meshes that have one. The first set's weights, which the loader
// rescaled by their sum, are scaled back by what the second set leaves (the weights of a vertex add up to 1: scripts/glb-verify.mjs checks it).
import * as THREE from 'three';

const PARS = `
#ifdef USE_SKINNING
attribute vec4 joints_1;
attribute vec4 weights_1;
#endif
`;
// the chunks of three.js (skinning_vertex and skinnormal_vertex) with the second set added
const POSITION = `
#ifdef USE_SKINNING
	vec4 skinVertex = bindMatrix * vec4( transformed, 1.0 );
	vec4 skinned = vec4( 0.0 );
	skinned += boneMatX * skinVertex * skinWeight.x;
	skinned += boneMatY * skinVertex * skinWeight.y;
	skinned += boneMatZ * skinVertex * skinWeight.z;
	skinned += boneMatW * skinVertex * skinWeight.w;
	skinned += getBoneMatrix( joints_1.x ) * skinVertex * weights_1.x;
	skinned += getBoneMatrix( joints_1.y ) * skinVertex * weights_1.y;
	skinned += getBoneMatrix( joints_1.z ) * skinVertex * weights_1.z;
	skinned += getBoneMatrix( joints_1.w ) * skinVertex * weights_1.w;
	transformed = ( bindMatrixInverse * skinned ).xyz;
#endif
`;
const NORMAL = `
#ifdef USE_SKINNING
	mat4 skinMatrix = mat4( 0.0 );
	skinMatrix += skinWeight.x * boneMatX;
	skinMatrix += skinWeight.y * boneMatY;
	skinMatrix += skinWeight.z * boneMatZ;
	skinMatrix += skinWeight.w * boneMatW;
	skinMatrix += weights_1.x * getBoneMatrix( joints_1.x );
	skinMatrix += weights_1.y * getBoneMatrix( joints_1.y );
	skinMatrix += weights_1.z * getBoneMatrix( joints_1.z );
	skinMatrix += weights_1.w * getBoneMatrix( joints_1.w );
	skinMatrix = bindMatrixInverse * skinMatrix * bindMatrix;
	objectNormal = vec4( skinMatrix * vec4( objectNormal, 0.0 ) ).xyz;
	#ifdef USE_TANGENT
		objectTangent = vec4( skinMatrix * vec4( objectTangent, 0.0 ) ).xyz;
	#endif
#endif
`;

// A material that reads the second set. A mesh that has none must not get one (its missing attribute would read as (0, 0, 0, 1): a full weight on joint 0),
// so a material is cloned for the meshes that have a second set and never patched in place.
export function hasSecondSet(mesh) { return Boolean(mesh.isSkinnedMesh && mesh.geometry.getAttribute('joints_1') && mesh.geometry.getAttribute('weights_1')); }
export function patchedClone(material) {
  if (Array.isArray(material)) return material.map(patchedClone);
  return patchMaterial(material.userData.eightInfluences ? material : material.clone());
}
function patchMaterial(material) {
  if (!material || material.userData.eightInfluences) return material;
  material.userData.eightInfluences = true;
  const before = material.onBeforeCompile, key = material.customProgramCacheKey;
  material.onBeforeCompile = function (shader, renderer) {
    before.call(this, shader, renderer);
    shader.vertexShader = shader.vertexShader
      .replace('#include <skinning_pars_vertex>', '#include <skinning_pars_vertex>\n' + PARS)
      .replace('#include <skinning_vertex>', POSITION)
      .replace('#include <skinnormal_vertex>', NORMAL);
  };
  material.customProgramCacheKey = function () { return key.call(this) + '|eight-influences'; };
  material.needsUpdate = true;
  return material;
}

// The meshes of `root` whose geometry has a second joint set: the loader's rescaling of the first set is undone and their materials (and the depth material
// that casts their shadow) take all eight influences. Returns how many meshes it changed.
export function useEightInfluences(root) {
  let changed = 0;
  root.traverse(mesh => {
    if (!mesh.isSkinnedMesh) return;
    if (!hasSecondSet(mesh)) return;
    const geometry = mesh.geometry, weights = geometry.getAttribute('weights_1'), first = geometry.getAttribute('skinWeight');
    if (!geometry.userData.eightInfluences) {
      geometry.userData.eightInfluences = true;
      for (let i = 0; i < first.count; i++) {
        const left = Math.max(0, 1 - (weights.getX(i) + weights.getY(i) + weights.getZ(i) + weights.getW(i)));
        first.setXYZW(i, first.getX(i) * left, first.getY(i) * left, first.getZ(i) * left, first.getW(i) * left);
      }
      first.needsUpdate = true;
    }
    mesh.material = patchedClone(mesh.material);
    mesh.customDepthMaterial = patchMaterial(new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking }));
    changed++;
  });
  return changed;
}
