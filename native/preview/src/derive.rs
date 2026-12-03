// Exact names for archive rows by derivation. An entry's name is a 64-bit hash (the first half of MurmurHash3 x64 128 of its lower-case name,
// with the length kept to a byte), and the game's files hold no name strings, so a name is known only when a string hashes to it. The host
// hands this worker the strings that the install itself holds (the labels inside models and the base names of verified paths) and the hashes of
// the rows that have no name yet. The files of one thing share its name with a suffix (`_lod1`, `_cull_00`, `_hi`, `_dtl` ...), and a file of
// another kind often has the very same name (a particle dictionary named like its model), so every string is tried plain and with each suffix.
// Only a full 64-bit match names a row: no name is a guess. A name found is a base for the next round.
use rayon::prelude::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};

// Suffixes that are kept whatever the data says (the learned ones come on top).
const FIXED_SUFFIXES: &[&str] = &["_lod", "_lod1", "_lod2", "_lod3", "_lod4", "_slod", "_slod1", "_slod2", "_slod3", "_slod4", "_hi", "_mid", "_low", "_cull_00", "_cull_01",
    "_cull", "_full", "_dtl", "_details", "_detail", "_cloth", "_dmg", "_a", "_b", "_c", "_01", "_02", "_03", "_04", "_05", "_base", "_hairline", "_fringe", "_filler",
    "_tattooprojection", "_children", "_frag_", "_frag", "_anim", "_col", "_collision", "_bound", "_ytyp", "_manifest"];
const LEARNED: usize = 60;
const ROUNDS: usize = 3;
const CHUNK: usize = 4096;

const A: u64 = 0x87c3_7b91_1142_53d5;
const B: u64 = 0x4cf5_ad43_2745_937f;

fn mix(mut value: u64) -> u64 {
    value = (value ^ value >> 33).wrapping_mul(0xff51_afd7_ed55_8ccd);
    value = (value ^ value >> 33).wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    value ^ value >> 33
}

// The 64-bit name hash of the archive index (`murmurName64` of app/rpf9.mjs): MurmurHash3 x64 128, first half, length kept to a byte.
pub fn name_hash(bytes: &[u8]) -> u64 {
    let (mut a, mut b) = (0u64, 0u64);
    let lane_a = |n: u64| n.wrapping_mul(A).rotate_left(31).wrapping_mul(B);
    let lane_b = |n: u64| n.wrapping_mul(B).rotate_left(33).wrapping_mul(A);
    let end = bytes.len() - bytes.len() % 16;
    for block in bytes[..end].chunks_exact(16) {
        let k1 = u64::from_le_bytes(block[..8].try_into().unwrap());
        let k2 = u64::from_le_bytes(block[8..].try_into().unwrap());
        a = (a ^ lane_a(k1)).rotate_left(27).wrapping_add(b).wrapping_mul(5).wrapping_add(0x52dc_e729);
        b = (b ^ lane_b(k2)).rotate_left(31).wrapping_add(a).wrapping_mul(5).wrapping_add(0x3849_5ab5);
    }
    let mut tail = [0u8; 16];
    tail[..bytes.len() - end].copy_from_slice(&bytes[end..]);
    a ^= lane_a(u64::from_le_bytes(tail[..8].try_into().unwrap()));
    b ^= lane_b(u64::from_le_bytes(tail[8..].try_into().unwrap()));
    let length = (bytes.len() & 255) as u64;
    a = (a ^ length).wrapping_add(b ^ length);
    b = (b ^ length).wrapping_add(a);
    mix(a).wrapping_add(mix(b))
}

// The hashes are well mixed already, so a set of them needs no second hash.
#[derive(Default)]
struct Identity(u64);
impl Hasher for Identity {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, bytes: &[u8]) { for &byte in bytes { self.0 = self.0.rotate_left(8) ^ byte as u64; } }
    fn write_u64(&mut self, value: u64) { self.0 = value; }
}
type HashSetOf = HashSet<u64, BuildHasherDefault<Identity>>;

// The suffixes that pairs of strings in the vocabulary differ by (`a` and `a_lod2`), most frequent first.
pub fn learn_suffixes(vocabulary: &[String], limit: usize) -> Vec<String> {
    let known: HashSet<&str> = vocabulary.iter().map(String::as_str).collect();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for text in vocabulary {
        let Some(at) = text.rfind('_') else { continue };
        if at > 0 && known.contains(&text[..at]) { *counts.entry(&text[at..]).or_default() += 1; }
    }
    let mut list: Vec<(&str, usize)> = counts.into_iter().collect();
    list.sort_by(|x, y| y.1.cmp(&x.1).then(x.0.cmp(y.0)));
    list.into_iter().take(limit).map(|(suffix, _)| suffix.to_string()).collect()
}

pub struct Derived {
    // (hash, name, the string it was derived from), in the order found.
    pub found: Vec<(u64, String, String)>,
    pub tested: u64,
}

// `targets`: the 64-bit hashes of rows that have no name.
pub fn derive(vocabulary: Vec<String>, targets: &[u64]) -> Derived {
    let wanted: HashSetOf = targets.iter().copied().collect();
    let mut suffixes: Vec<String> = FIXED_SUFFIXES.iter().map(|s| s.to_string()).collect();
    for learned in learn_suffixes(&vocabulary, LEARNED) { if !suffixes.contains(&learned) { suffixes.push(learned); } }
    let mut seen: HashSet<String> = vocabulary.iter().cloned().collect();
    let mut queue = vocabulary;
    let mut done = HashSetOf::default();
    let mut found = Vec::new();
    let mut tested = 0u64;
    for _ in 0..ROUNDS {
        if queue.is_empty() { break; }
        let hits: Vec<Vec<(u64, String, String)>> = queue.par_chunks(CHUNK).map(|chunk| {
            let mut local = Vec::new();
            let mut buffer = Vec::with_capacity(256);
            for base in chunk {
                let mut check = |candidate: &[u8]| {
                    let hash = name_hash(candidate);
                    if wanted.contains(&hash) && !done.contains(&hash) {
                        local.push((hash, String::from_utf8_lossy(candidate).into_owned(), base.clone()));
                    }
                };
                check(base.as_bytes());
                for suffix in &suffixes {
                    buffer.clear();
                    buffer.extend_from_slice(base.as_bytes());
                    buffer.extend_from_slice(suffix.as_bytes());
                    check(&buffer);
                }
            }
            local
        }).collect();
        tested += queue.len() as u64 * (suffixes.len() as u64 + 1);
        let mut fresh = Vec::new();
        for (hash, name, base) in hits.into_iter().flatten() {
            if !done.insert(hash) { continue; }
            // A name found now is a base for the next round.
            if seen.insert(name.clone()) { fresh.push(name.clone()); }
            found.push((hash, name, base));
        }
        queue = fresh;
    }
    Derived { found, tested }
}

// The worker job: `entry.bin` holds the vocabulary (one lower-case string a line), `targets.bin` the hashes (u64, little endian).
pub fn job(vocabulary: &[u8], targets: &[u8]) -> Value {
    let words: Vec<String> = String::from_utf8_lossy(vocabulary).lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_string).collect();
    let hashes: Vec<u64> = targets.chunks_exact(8).map(|chunk| u64::from_le_bytes(chunk.try_into().unwrap())).collect();
    let words_count = words.len();
    let derived = derive(words, &hashes);
    let found: Vec<Value> = derived.found.iter().map(|(hash, name, base)| json!([format!("{hash:016x}"), name, base])).collect();
    json!({"type":"derivedNames","found":found,"tested":derived.tested,"vocabulary":words_count,"targets":hashes.len()})
}

#[cfg(test)]
mod tests {
    use super::*;

    // Values of `murmurName64` of app/rpf9.mjs, which hashed the archive index.
    #[test]
    fn name_hash_matches_the_index_hash() {
        assert_eq!(name_hash(b""), 0);
        assert_eq!(name_hash(b"a"), 0x85555565f6597889);
        assert_eq!(name_hash(b"prop_chair_01"), 0xdbc74c8e3b79c75a);
        assert_eq!(name_hash(b"sixteen_bytes___"), 0x1a24f8cfc54dfcb5);
        assert_eq!(name_hash(b"prop_chair_01_lod2_and_more_text_to_pass_32"), 0xbdddc8ae918e1164);
        assert_eq!(name_hash(&[b'x'; 300]), 0xf1e12a2bcfc78ab3);
    }

    fn words(list: &[&str]) -> Vec<String> { list.iter().map(|s| s.to_string()).collect() }
    fn hashes(list: &[&str]) -> Vec<u64> { list.iter().map(|s| name_hash(s.as_bytes())).collect() }

    #[test]
    fn a_name_with_a_known_suffix_is_found() {
        let derived = derive(words(&["prop_chair_01"]), &hashes(&["prop_chair_01_lod2", "prop_chair_01_cull_00", "something_unrelated"]));
        let names: Vec<&str> = derived.found.iter().map(|item| item.1.as_str()).collect();
        assert_eq!(names, ["prop_chair_01_lod2", "prop_chair_01_cull_00"]);
    }

    #[test]
    fn the_same_name_and_chained_suffixes_are_found() {
        let derived = derive(words(&["fx_smoke"]), &hashes(&["fx_smoke", "fx_smoke_hi", "fx_smoke_hi_lod1"]));
        let names: Vec<&str> = derived.found.iter().map(|item| item.1.as_str()).collect();
        assert_eq!(names, ["fx_smoke", "fx_smoke_hi", "fx_smoke_hi_lod1"], "two suffixes need two rounds");
    }

    #[test]
    fn suffixes_are_learned_from_pairs_of_names_that_differ_by_one() {
        let vocabulary = words(&["a", "a_x1", "b", "b_x1", "c", "c_y2", "d_z"]);
        assert_eq!(learn_suffixes(&vocabulary, 2), ["_x1", "_y2"]);
    }

    #[test]
    fn the_job_reads_text_and_hashes() {
        let targets: Vec<u8> = hashes(&["tree_01_lod3"]).iter().flat_map(|hash| hash.to_le_bytes()).collect();
        let result = job(b"tree_01\n\n", &targets);
        assert_eq!(result["found"][0][1], "tree_01_lod3");
        assert_eq!(result["found"][0][0], format!("{:016x}", name_hash(b"tree_01_lod3")));
    }
}
