// Strand hair, brows, lashes and beards on an assembled character: display ribbons along the strands that the game grows from a groom's
// guides (`strands::Groom::coat`: the game's own generation arithmetic, with its noise and curl), skinned with the bone weights that the
// groom stores for its guides, and coloured by the strand's variant from the item's hair colour preset.
use crate::strands::Groom;
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use game_core::{gltf, resource::Resource};
use std::{collections::HashMap, fs, path::Path};

#[derive(Deserialize)]
pub struct HairPiece {
    pub file: String,
    pub system_size: usize,
    // The groom file's name, for the node.
    pub name: String,
    // The item's two stored hair colours (sRGB bytes, the dark values that the game's light-scattering hair shader takes).
    pub a: [u8; 3],
    pub b: [u8; 3],
}

// Strands drawn for a whole character (the pieces share it by their stored counts) and points kept along each. The game grows tens of
// thousands of strands for a hair style; a tenth of them, wider, covers the head and keeps the model light.
const STRAND_BUDGET: usize = 10_000;
const MAX_POINTS: usize = 12;
const MIN_PER_PIECE: usize = 300;

fn split(bytes: Vec<u8>, size: usize) -> Result<Resource> {
    ensure!(size > 0 && size <= bytes.len(), "Invalid RAGE resource page sizes");
    let mut sys = bytes;
    let gfx = sys.split_off(size);
    Ok(Resource { sys, gfx, gfx_base: 0 })
}

fn load(piece: &HairPiece, out: &Path) -> Result<Groom> {
    ensure!(piece.file.starts_with("hair-") && piece.file.ends_with(".bin") && !piece.file.contains(['/', '\\']), "Invalid hair file");
    let mut resource = split(fs::read(out.join(&piece.file))?, piece.system_size)?;
    ensure!(resource.sys.len() >= 0xE0 && resource.sys[0x1C..0x20] == crate::strands::GROOM_TAG.to_le_bytes(), "This is not a strand groom");
    resource.sys[0x1A] = crate::strands::TYPE_GROOM;
    crate::strands::parse(&resource).context("The groom could not be read")
}

// What the viewer shows of a stored hair colour: its square root (the stored values are dark; drawn as they are, every natural colour is
// almost black). A display choice, not the game's hair shader.
fn display(colour: [u8; 3]) -> [f32; 3] {
    colour.map(|value| (value as f32 / 255.0).sqrt())
}

fn linear(value: f32) -> f32 {
    if value <= 0.04045 { value / 12.92 } else { ((value + 0.055) / 1.055).powf(2.4) }
}

#[derive(Default)]
struct Ribbons {
    positions: Vec<[f32; 3]>,
    normals: Vec<[f32; 3]>,
    tint: Vec<[u8; 4]>,
    joints: Vec<[u16; 4]>,
    weights: Vec<[u8; 4]>,
    indices: Vec<u32>,
}

impl Ribbons {
    // One flat ribbon in the skin's tangent plane along a strand: `half` wide at the root and thinner towards the tip.
    fn strand(&mut self, line: &[[f32; 3]], normal: [f32; 3], half: f32, colour: [u8; 4], skin: ([u16; 4], [u8; 4])) {
        let count = line.len();
        if count < 2 { return; }
        let base = self.positions.len() as u32;
        for (j, point) in line.iter().enumerate() {
            let (before, after) = (line[j.saturating_sub(1)], line[(j + 1).min(count - 1)]);
            let tangent = [after[0] - before[0], after[1] - before[1], after[2] - before[2]];
            let mut side = [tangent[1] * normal[2] - tangent[2] * normal[1], tangent[2] * normal[0] - tangent[0] * normal[2], tangent[0] * normal[1] - tangent[1] * normal[0]];
            let length = (side[0] * side[0] + side[1] * side[1] + side[2] * side[2]).sqrt();
            side = if length > 1e-9 { side.map(|value| value / length) } else { [1.0, 0.0, 0.0] };
            let radius = half * (1.0 - 0.6 * j as f32 / (count - 1) as f32);
            for sign in [-1.0f32, 1.0] {
                self.positions.push([point[0] + side[0] * radius * sign, point[1] + side[1] * radius * sign, point[2] + side[2] * radius * sign]);
                self.normals.push(normal);
                self.tint.push(colour);
                self.joints.push(skin.0);
                self.weights.push(skin.1);
            }
        }
        for j in 0..count as u32 - 1 {
            let v = base + j * 2;
            self.indices.extend_from_slice(&[v, v + 1, v + 3, v, v + 3, v + 2]);
        }
    }
}

// The groups, materials and a report for every piece. `head` is the head bone's index, where a strand whose guides name no known bone is attached.
pub fn groups(pieces: &[HairPiece], out: &Path, joints: &[gltf::Joint], head: u16, material_start: usize) -> (Vec<(gltf::NodeGroup, gltf::Material)>, Vec<Value>) {
    let by_hash: HashMap<u32, u16> = joints.iter().enumerate().map(|(i, joint)| (game_core::meta7a::joaat(&joint.name.to_ascii_lowercase()), i as u16)).collect();
    let mut report = Vec::new();
    let mut grooms = Vec::new();
    for piece in pieces {
        match load(piece, out) {
            Ok(groom) => grooms.push((piece, groom)),
            Err(error) => report.push(json!({"name": piece.name, "status": format!("{error:#}")})),
        }
    }
    let total: usize = grooms.iter().map(|(_, groom)| groom.stored_strands().max(groom.strands)).sum::<usize>().max(1);
    let mut made = Vec::new();
    for (piece, groom) in grooms {
        let k = groom.points_per_strand;
        if groom.strands == 0 || k < 2 { continue; }
        let step = k.div_ceil(MAX_POINTS).max(1);
        let mut picked: Vec<usize> = (0..k).step_by(step).collect();
        if picked.last() != Some(&(k - 1)) { picked.push(k - 1); }
        let stored = groom.stored_strands();
        let share = if stored > 0 { stored } else { groom.strands };
        let wanted = (STRAND_BUDGET * share / total).max(MIN_PER_PIECE);
        let (a, b) = (display(piece.a), display(piece.b));
        // One colour per strand variant: the first colour to the second, in four steps.
        let colour_of = |variant: u8| {
            let t = (variant & 3) as f32 / 3.0;
            let rgb = [0, 1, 2].map(|i| linear(a[i] + (b[i] - a[i]) * t));
            [(rgb[0] * 255.0 + 0.5) as u8, (rgb[1] * 255.0 + 0.5) as u8, (rgb[2] * 255.0 + 0.5) as u8, 255]
        };
        let head_skin = ([head, 0, 0, 0], [255u8, 0, 0, 0]);
        let mut mesh = Ribbons::default();
        let (mut guide_strands, mut coat_strands) = (0, 0);
        if stored > 0 {
            let coat = groom.coat(1.0);
            let n = coat.guides.len().min(wanted);
            coat_strands = n;
            // The strands are in a fixed shuffled order, so any first part of them covers the scalp evenly; fewer strands are drawn wider.
            let half = 0.5 * groom.width.max(0.0002) * ((coat.guides.len() as f32 / n.max(1) as f32).sqrt()).min(8.0);
            for s in 0..n {
                let line: Vec<[f32; 3]> = picked.iter().map(|&point| coat.points[s * coat.k + point]).collect();
                let (guides, bary) = coat.guides[s];
                let skin = groom.strand_skin(guides, bary, &by_hash).unwrap_or(head_skin);
                mesh.strand(&line, coat.normals[s], half.min(0.004), colour_of(coat.variants.get(s).copied().unwrap_or(0)), skin);
            }
        } else {
            // A groom with no stored counts (brows and lashes of some styles) is drawn as its guides.
            guide_strands = groom.strands;
            let mut centre = [0f32; 3];
            for s in 0..groom.strands { for axis in 0..3 { centre[axis] += groom.points[s * k][axis]; } }
            let centre = centre.map(|sum| sum / groom.strands as f32);
            for s in 0..groom.strands {
                let line: Vec<[f32; 3]> = picked.iter().map(|&point| groom.points[s * k + point]).collect();
                let direction = [line[0][0] - centre[0], line[0][1] - centre[1], line[0][2] - centre[2]];
                let length = (direction[0] * direction[0] + direction[1] * direction[1] + direction[2] * direction[2]).sqrt();
                let normal = if length > 1e-6 { direction.map(|value| value / length) } else { [0.0, 0.0, 1.0] };
                let skin = groom.guide_skin(s, &by_hash).unwrap_or(head_skin);
                mesh.strand(&line, normal, 0.0025, colour_of(0), skin);
            }
        }
        let count = mesh.positions.len();
        if count == 0 { continue; }
        let material = material_start + made.len();
        let primitive = gltf::TriPrim {
            name: piece.name.clone(), positions: mesh.positions, normals: Some(mesh.normals), tangents: None, uvs: vec![], colors: None, tint: Some(mesh.tint),
            indices: mesh.indices, material: Some(material), joints: Some(mesh.joints), weights: Some(mesh.weights), joints1: None, weights1: None,
            colors1: None, regions: None, morphs: Vec::new(),
        };
        let surface = gltf::Material {
            name: "hair".into(), base_color_uri: None, normal_uri: None,
            gltf: json!({"doubleSided": true, "pbrMetallicRoughness": {"baseColorFactor": [1.0, 1.0, 1.0, 1.0], "metallicFactor": 0.0, "roughnessFactor": 0.6}}),
            extras: json!({"note": "display ribbons along the strands that the game grows from the groom's guides (its own generation arithmetic), skinned with the groom's stored bone weights; COLOR_0 is the strand variant's colour from the item's hair preset (two stored colours shown as their square root), not the game's hair shader"}),
        };
        report.push(json!({"name": piece.name, "status": "added", "guideStrands": guide_strands, "strands": coat_strands, "storedStrands": stored, "pointsPerStrand": picked.len(), "vertices": count,
            "skinned": !groom.skin_bones.is_empty()}));
        made.push((gltf::NodeGroup { name: format!("hair/{}", piece.name), prims: vec![primitive] }, surface));
    }
    (made, report)
}
