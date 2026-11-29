// Raw tracks of one clip for the animation player, so that the host can bake them (30 fps keys, mirroring, root motion).
//
// `sixng_core::anim::clip_tracks` keeps, for each (bone, track kind), only the first binding that carries it, and leaves out the
// mover (bone id 0, the root motion). Here every binding's tracks are kept, with the animation's own sample rate, so the host
// can choose the version that is sampled at 30 Hz. Key times are already on the clip's time line.
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use sixng_core::anim::{self, track, ValueType};
use std::{collections::BTreeSet, fs, path::Path};

const MAGIC: &[u8; 4] = b"OSCT";
const VERSION: u32 = 1;

struct Candidate {
    bone: u32,
    kind: u32,
    value: ValueType,
    binding: usize,
    source_hz: f32,
    times: Vec<f32>,
    values: Vec<[f32; 4]>,
}

// RAGE is Z-up, the host works in glTF's Y-up: the same conversions as the GLB writer.
fn y_up(kind: u32, value: ValueType, v: [f32; 4]) -> [f32; 4] {
    if kind == track::scale() && value == ValueType::Vector3 {
        return [v[0], v[2], v[1], 0.0];
    }
    match value {
        ValueType::Quaternion => [v[0], v[2], -v[1], v[3]],
        _ => [v[0], v[2], -v[1], 0.0],
    }
}

pub fn clip_tracks(data: &[u8], index: usize, out: &Path) -> Result<Value> {
    let dictionary = anim::ClipDictionary::parse(data)?;
    let clip = dictionary.clips.get(index).context("The clip is missing from the dictionary")?;
    ensure!(clip.kind == 1, "This clip type has no decoded bone animation");
    let duration = clip.duration.max(0.0);
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut bindings = Vec::new();
    for (position, binding) in clip.bindings.iter().enumerate() {
        let animation = &dictionary.animations[binding.animation];
        if animation.frames < 1 {
            continue;
        }
        // The same time mapping as `anim::clip_tracks`: clip time = (animation time - start) / rate.
        let step = if animation.frames > 1 { animation.duration / (animation.frames - 1) as f32 } else { 0.0 };
        let rate = if binding.rate.abs() > 1e-6 { binding.rate } else { 1.0 };
        let epsilon = 1e-3 * step.max(1e-3);
        let mut keys: Vec<(usize, f32)> = Vec::new();
        for frame in 0..animation.frames {
            let time = frame as f32 * step;
            if time + epsilon < binding.start || time - epsilon > binding.end {
                continue;
            }
            let clip_time = ((time - binding.start) / rate).clamp(0.0, duration);
            if keys.last().is_none_or(|key| clip_time > key.1) {
                keys.push((frame, clip_time));
            }
        }
        let source_hz = if step > 0.0 { 1.0 / step } else { 0.0 };
        let mut kept = 0;
        if !keys.is_empty() {
            for item in &animation.tracks {
                if item.value == ValueType::Float || item.frames.len() < animation.frames {
                    continue;
                }
                kept += 1;
                candidates.push(Candidate {
                    bone: item.bone,
                    kind: item.kind,
                    value: item.value,
                    binding: position,
                    source_hz,
                    times: keys.iter().map(|key| key.1).collect(),
                    values: keys.iter().map(|key| y_up(item.kind, item.value, item.frames.get(key.0).copied().unwrap_or([0.0, 0.0, 0.0, 1.0]))).collect(),
                });
            }
        }
        bindings.push(json!({
            "animation":binding.animation,"frames":animation.frames,"hz":source_hz,"rate":binding.rate,"start":binding.start,"end":binding.end,
            "keys":keys.len(),"tracks":kept,
        }));
    }
    ensure!(!candidates.is_empty(), "This clip has no bone tracks");

    let mut file = Vec::new();
    file.extend_from_slice(MAGIC);
    file.extend_from_slice(&VERSION.to_le_bytes());
    file.extend_from_slice(&duration.to_le_bytes());
    file.extend_from_slice(&(candidates.len() as u32).to_le_bytes());
    for item in &candidates {
        let components = if item.value == ValueType::Quaternion { 4 } else { 3 };
        file.extend_from_slice(&item.bone.to_le_bytes());
        file.extend_from_slice(&item.kind.to_le_bytes());
        file.push(if item.value == ValueType::Quaternion { 0 } else { 2 });
        file.push(item.binding as u8);
        file.extend_from_slice(&0u16.to_le_bytes());
        file.extend_from_slice(&item.source_hz.to_le_bytes());
        file.extend_from_slice(&(item.times.len() as u32).to_le_bytes());
        for time in &item.times {
            file.extend_from_slice(&time.to_le_bytes());
        }
        for value in &item.values {
            for component in &value[..components] {
                file.extend_from_slice(&component.to_le_bytes());
            }
        }
    }
    fs::write(out.join("tracks.bin"), &file)?;

    let mover: BTreeSet<String> = candidates.iter().filter(|item| item.bone == 0).map(|item| format!("{:08x}:{}", item.kind, if item.value == ValueType::Quaternion { "q" } else { "v" })).collect();
    let all = anim::all_tracks(&dictionary, clip);
    Ok(json!({
        "type":"clipTracks","file":"tracks.bin","name":clip.short_name(),"duration":duration,"bindings":bindings,
        "candidates":candidates.len(),"mover":mover,
        "floatTracks":all.iter().filter(|item| item.0 != 0 && item.2 == ValueType::Float).count(),
    }))
}
