// Which skeleton does a clip dictionary animate? A clip dictionary (a RAGE crClipDictionary resource) lists, for every animation,
// its tracks as {bone id, track kind, value type}, where the bone id is joaat(lowercase bone name). Counting how many distinct
// bones of the shared ped skeleton the tracks name separates ped and player clips (over 100 distinct bones) from animal,
// prop and vehicle clips (under 50). No imports: this runs in the index worker thread and in tests.

const POINTER_SPACE = 5n;

function pointer(bytes, at) {
  if (at < 0 || at + 8 > bytes.length) return null;
  const value = bytes.readBigUInt64LE(at);
  if (value >> 28n !== POINTER_SPACE) return null;
  const offset = Number(value & 0x0fffffffn);
  return offset < bytes.length ? offset : null;
}

// (key hash, value offset) of every node of an atMap: buckets of linked 24-byte nodes {u32 hash, u32, ptr value, ptr next}.
function mapEntries(bytes, buckets, count) {
  const out = [];
  for (let bucket = 0; bucket < count; bucket++) {
    let node = pointer(bytes, buckets + 8 * bucket), guard = 0;
    while (node !== null && node + 24 <= bytes.length && guard++ <= 4096) {
      const value = pointer(bytes, node + 8);
      if (value !== null) out.push([bytes.readUInt32LE(node), value]);
      node = pointer(bytes, node + 16);
    }
  }
  return out;
}

export function isClipDictionary(bytes) {
  return bytes.length > 0x88 && pointer(bytes, 0x08) !== null && pointer(bytes, 0x48) !== null &&
    bytes.subarray(0x10, 0x38).every(byte => byte === 0);
}

// The bone ids that rotation or translation tracks (quaternion and vector3 value types) name, excluding the mover (id 0).
export function trackedBones(bytes) {
  const bones = new Set();
  if (!isClipDictionary(bytes)) return bones;
  const dictionaries = pointer(bytes, 0x70);
  if (dictionaries === null || 0x7a > bytes.length) return bones;
  const count = bytes.readUInt16LE(0x78);
  for (let i = 0; i < count; i++) {
    const dictionary = pointer(bytes, dictionaries + 16 * i);
    if (dictionary === null || dictionary + 0x52 > bytes.length) continue;
    const buckets = pointer(bytes, dictionary + 0x48);
    if (buckets === null) continue;
    for (const [, animation] of mapEntries(bytes, buckets, bytes.readUInt16LE(dictionary + 0x50))) {
      if (animation + 0x6a > bytes.length) continue;
      const tracks = pointer(bytes, animation + 0x60);
      if (tracks === null) continue;
      const total = bytes.readUInt16LE(animation + 0x68);
      for (let t = 0; t < total && tracks + 12 * t + 12 <= bytes.length; t++) {
        const bone = bytes.readUInt32LE(tracks + 12 * t), value = bytes.readUInt32LE(tracks + 12 * t + 8);
        if (bone !== 0 && (value === 0 || value === 2)) bones.add(bone);
      }
    }
  }
  return bones;
}

// How many distinct bones of the ped skeleton (`ped`: a Set of u32 ids) a dictionary animates.
export function pedBoneCount(bytes, ped) {
  let count = 0;
  for (const bone of trackedBones(bytes)) if (ped.has(bone)) count++;
  return count;
}

// A dictionary that animates at least this many distinct ped bones is a ped or player clip dictionary. In a sample of 1,500
// dictionaries, people clips had 100 to 149 and animal clips 30 to 49.
export const PED_BONES_MIN = 80;
