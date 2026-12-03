// The decoder's strand hair of an outfit (`outfit <character> --hair`): the strand pieces of the outfit's hair, brows, lashes and beard, grown the way
// The decoder grows them (its strand generation, colour tables, settling against the body and hat), then written into the model as flat ribbons that the 3D
// view can draw. The body of `pieces` is the `--hair` block of the `outfit` command of the decoder's command line (the decoder's command-line source,
// GPL-3.0-only) without animals, Alembic and extra styles.
use anyhow::{anyhow, ensure, Result};
use serde_json::{json, Value};
use game_core::{
    export::Workspace,
    gltf::StrandPrim,
    groom, hairexport, hairsets, hairtables, hairtone, headskin, outfit, pedlook,
    scan::{ArchiveIndex, Entry},
};
use std::collections::HashMap;

// The strand pieces of an outfit as the decoder's strand primitives (and a report of each piece). `model` is the model GLB that was written, `results` the
// export report (it holds the head's baked skin transform of a posed body).
pub fn pieces(ws: &Workspace, a: &game_core::game::ArchiveInfo, ix: &ArchiveIndex, prefix: &str, look: usize, sel: &[&Entry], model: &[u8], results: &Value) -> Result<(Vec<StrandPrim>, Vec<Value>)> {
    let slots: Vec<String> = ["hair", "brows", "lashes", "beard"].iter().map(|s| s.to_string()).collect();
    let ped = pedlook::look(&ws.game, a, ix, prefix).map_err(|e| anyhow!(e))?;
    let pieces = hairexport::character_grooms(&ws.work, a, &ix.entries, &ped, look, &slots).map_err(|e| anyhow!(e))?;
    // The colours the viewer gives each slot: the game's strand tables, else the items' presets.
    let outfit_of = ped.outfits.get(look);
    let raw_tables = hairtables::load_or_build(ws, a).ok();
    let tables = raw_tables.as_ref().map(hairtone::StrandData::from_json);
    let presets = hairtone::Table::load_or_build(ws).ok();
    // The strand parameter sets that the hair assets name (widths along the strands).
    let asset_sets = hairsets::get(&ws.work, a, &ix.entries);
    let cat = groom::catalog_cached(&ws.work, a, &ix.entries)?;
    let o = hairexport::Options { density: 1.0, max_strands: 0, points: 0, guides: true, settle: true };
    let (mut prims, mut rows) = (Vec::new(), Vec::new());
    // The head as written, to find which of its UV sets the root UVs are in.
    let mut head = hairexport::head_from_glb(model);
    let baked_head_rage = baked_in(results, "baked_head_skin_rage");
    let baked_head_gltf = baked_in(results, "baked_head_skin_gltf");
    if let (Some(h), Some(bg)) = (head.as_mut(), baked_head_gltf.as_ref()) {
        outfit::unshape_head_uvs_for_hair(h, bg);
    }
    // Body-shape and pose skinning transforms of the model's bones, placed on each hair node.
    let joint_skins = hairexport::glb_joint_skins(model);
    // A hat of the outfit: the scalp hair is pressed under it.
    let hats: Vec<String> = outfit_of.map(|of| of.parts.iter().filter(|p| p.slot == "hat").map(|p| p.drawable.to_ascii_lowercase()).collect()).unwrap_or_default();
    let hat = hairexport::hat_shell(model, &hats);
    // The body's colliders (the human body and garment bounds).
    let colliders = if o.settle { hairexport::character_colliders(a, &ix.entries, model, &hats) } else { None };
    // Base-head to sculpted-head deformer cache keyed by the groom's authored rig class (fr1 lashes on fb1 or fo1 heads).
    let head_entry: Option<(&Entry, String)> = sel.iter().copied().find(|e| e.name.as_deref().is_some_and(headskin::is_head)).and_then(|e| Some((e, e.name.clone()?)));
    let mut head_conforms: HashMap<String, Option<hairexport::HeadConform>> = HashMap::new();
    let mut mat_maps: HashMap<u64, Option<groom::MatMap>> = HashMap::new();
    for (slot, placeholder, grooms, confidence) in &pieces {
        let wardrobe_mm = outfit_of.and_then(|of| hairexport::slot_mat_map(of, slot, raw_tables.as_ref()));
        for off in grooms {
            let mut g = groom::load(a, &ix.entries, *off)?;
            let conformed = head_entry
                .as_ref()
                .and_then(|(he, hn)| {
                    let gcls = hairexport::shared_groom_rig_class(placeholder, hn, prefix)?;
                    let hc = head_conforms.entry(gcls.clone()).or_insert_with(|| hairexport::HeadConform::from_archive_for_class(a, &ix.entries, he, &gcls));
                    hc.as_ref()
                })
                .is_some_and(|hc| hc.conform_groom(&mut g));
            let bones = cat.iter().find(|c| c.off == *off).map(|c| c.bones.clone()).unwrap_or_default();
            let is_head_hair = matches!(slot.to_ascii_lowercase().as_str(), "hair" | "brows" | "lashes" | "beard") || bones.iter().any(|b| b.to_ascii_lowercase().ends_with("_head"));
            let name = format!("{}_{off:x}", slot.replace(' ', "_"));
            let mut ex = json!({"slot": slot, "placeholder": placeholder, "groom": format!("{off:x}"), "bones": bones});
            if conformed {
                ex["head_conformed"] = json!(true);
            }
            let uv_set = hairexport::tag_uv_set(&g, head.as_ref(), &mut ex);
            let colour = outfit_of.and_then(|of| hairexport::slot_colour(of, slot, tables.as_ref(), presets.as_ref()));
            let guid = outfit_of.and_then(|of| of.parts.iter().find(|p| p.strands && p.slot == *slot)).and_then(|p| p.guid.as_deref());
            let pset = hairexport::slot_param_set(asset_sets, guid, slot);
            let params = pset.and_then(|n| tables.as_ref()?.param_set(n));
            if hat.is_some() && slot == "hair" {
                ex["under_hat"] = json!(hats);
            }
            if let Some((c, set)) = &colour {
                ex["colour_set"] = json!(format!("{set:08x}"));
                ex["colour_source"] = json!(match c {
                    hairexport::HairColour::Set(_) => "strand tables",
                    hairexport::HairColour::Presets(_) => "item presets",
                });
            }
            if let (Some(n), Some(_)) = (pset, params) {
                ex["param_set"] = json!(format!("{n:08x}"));
            }
            let (mm_hash, mm_src, mm_tex) = if let Some((tex, h)) = wardrobe_mm.as_ref() {
                if mat_maps.entry(*h).or_insert_with(|| groom::MatMap::load(&ws.game, *h)).is_some() {
                    (*h, Some("wardrobe"), Some(tex.as_str()))
                } else if g.mat_map != 0 {
                    mat_maps.entry(g.mat_map).or_insert_with(|| groom::MatMap::load(&ws.game, g.mat_map));
                    (g.mat_map, Some("groom"), None)
                } else {
                    (0, None, None)
                }
            } else if g.mat_map != 0 {
                mat_maps.entry(g.mat_map).or_insert_with(|| groom::MatMap::load(&ws.game, g.mat_map));
                (g.mat_map, Some("groom"), None)
            } else {
                (0, None, None)
            };
            let mat_map = (mm_hash != 0).then(|| mat_maps.get(&mm_hash).and_then(|o| o.as_ref())).flatten();
            if mat_map.is_some() {
                ex["mat_map"] = json!(format!("{mm_hash:016x}"));
                if let Some(src) = mm_src {
                    ex["mat_map_source"] = json!(src);
                }
                if let Some(tex) = mm_tex {
                    ex["mat_map_texture"] = json!(tex);
                }
            }
            let (mut p, mut sum) = hairexport::piece_with_skin_and_mat_map(
                &g,
                &name,
                &o,
                colour.as_ref().map(|c| &c.0),
                None,
                params,
                colliders.as_ref().map(|c| &c.0),
                hat.as_ref().filter(|_| slot == "hair"),
                mat_map,
                ex,
            );
            if let (true, Some(br)) = (is_head_hair, baked_head_rage.as_ref()) {
                outfit::bake_head_skin_into_strands(&mut p, br);
            }
            if let Some(xform) = hairexport::piece_skin_transform(slot, &bones, &joint_skins) {
                for sp in &mut p {
                    sp.transform = Some(xform);
                }
            }
            let (mut total, mut count) = ([0.0f64; 3], 0usize);
            for sp in &p { for c in &sp.colour { for i in 0..3 { total[i] += c[i] as f64; } count += 1; } }
            sum["mean_colour"] = json!(if count > 0 { total.map(|v| (v / count as f64 * 1000.0).round() / 1000.0) } else { [0.0; 3] });
            sum["points"] = json!(count);
            sum["head_uv_set"] = json!(uv_set);
            sum["colour_set"] = json!(colour.as_ref().map(|c| format!("{:08x}", c.1)));
            sum["slot"] = json!(slot);
            sum["placeholder"] = json!(placeholder);
            sum["confidence"] = json!(confidence);
            rows.push(sum);
            prims.extend(p);
        }
    }
    Ok((prims, rows))
}

fn baked_in(results: &Value, key: &str) -> Option<[f32; 16]> {
    results["rig"][key].as_array().filter(|list| list.len() == 16).map(|list| std::array::from_fn(|i| list[i].as_f64().unwrap_or(0.0) as f32))
}

fn pad4(bytes: &mut Vec<u8>) {
    while bytes.len() % 4 != 0 {
        bytes.push(0);
    }
}

// Writes the strands into the model GLB as flat ribbons (one mesh and one node per piece, as the decoder's strand writer makes one node per piece). Each
// strand is a ribbon in the tangent plane of the head, `half` wide at the root and thinner towards the tip, coloured by the strand's colour.
// `budget` caps the triangles of all pieces together: every n-th strand is kept and the ribbons are widened to cover what the others covered.
pub fn add_ribbons(glb: &[u8], prims: &[StrandPrim], half: f32, budget: usize) -> Result<(Vec<u8>, usize)> {
    ensure!(glb.len() > 28 && &glb[0..4] == b"glTF", "Invalid model");
    let json_length = u32::from_le_bytes(glb[12..16].try_into()?) as usize;
    let json_end = 20 + json_length;
    let bin_length = u32::from_le_bytes(glb[json_end..json_end + 4].try_into()?) as usize;
    let mut root: Value = serde_json::from_slice(&glb[20..json_end])?;
    let mut bin = glb[json_end + 8..json_end + 8 + bin_length].to_vec();
    let material = {
        let list = root["materials"].as_array_mut().ok_or_else(|| anyhow!("The model has no materials"))?;
        list.push(json!({"name": "hair", "doubleSided": true, "pbrMetallicRoughness": {"baseColorFactor": [1.0, 1.0, 1.0, 1.0], "metallicFactor": 0.0, "roughnessFactor": 0.6},
            "extras": {"note": "display ribbons along the strands that the decoder grows; COLOR_0 is the strand colour"}}));
        list.len() - 1
    };
    let whole: usize = prims.iter().filter(|p| p.k >= 2 && p.positions.len() % p.k == 0).map(|p| p.positions.len() / p.k * (p.k - 1) * 2).sum();
    let stride = whole.div_ceil(budget.max(1)).max(1);
    let half = half * (stride as f32).sqrt();
    let mut triangles = 0usize;
    for piece in prims.iter().filter(|p| p.k >= 2 && !p.positions.is_empty() && p.positions.len() % p.k == 0) {
        let k = piece.k;
        let up = |v: [f32; 3]| [v[0], v[2], -v[1]];
        let points: Vec<[f32; 3]> = piece.positions.iter().map(|&v| up(v)).collect();
        let centre = {
            let n = points.len() as f32;
            let sum = points.iter().fold([0.0f32; 3], |s, p| [s[0] + p[0], s[1] + p[1], s[2] + p[2]]);
            [sum[0] / n, sum[1] / n, sum[2] / n]
        };
        let mut positions: Vec<[f32; 3]> = Vec::with_capacity(points.len() * 2);
        let mut normals: Vec<[f32; 3]> = Vec::with_capacity(points.len() * 2);
        let mut colours: Vec<[f32; 4]> = Vec::with_capacity(points.len() * 2);
        let mut indices: Vec<u32> = Vec::new();
        for strand in (0..points.len() / k).step_by(stride) {
            let line = &points[strand * k..(strand + 1) * k];
            let base = positions.len() as u32;
            for (j, point) in line.iter().enumerate() {
                let (before, after) = (line[j.saturating_sub(1)], line[(j + 1).min(k - 1)]);
                let tangent = [after[0] - before[0], after[1] - before[1], after[2] - before[2]];
                // The ribbon lies against the head: its normal points away from the middle of the piece, level with the ground.
                let mut normal = [point[0] - centre[0], 0.0, point[2] - centre[2]];
                let length = (normal[0] * normal[0] + normal[2] * normal[2]).sqrt();
                normal = if length > 1e-6 { [normal[0] / length, 0.0, normal[2] / length] } else { [0.0, 0.0, 1.0] };
                let mut side = [tangent[1] * normal[2] - tangent[2] * normal[1], tangent[2] * normal[0] - tangent[0] * normal[2], tangent[0] * normal[1] - tangent[1] * normal[0]];
                let side_length = (side[0] * side[0] + side[1] * side[1] + side[2] * side[2]).sqrt();
                side = if side_length > 1e-9 { side.map(|v| v / side_length) } else { [1.0, 0.0, 0.0] };
                let radius = half * (1.0 - 0.6 * j as f32 / (k - 1) as f32);
                let colour = piece.colour.get(strand * k + j).copied().unwrap_or([0.1, 0.07, 0.05, 1.0]);
                for sign in [-1.0f32, 1.0] {
                    positions.push([point[0] + side[0] * radius * sign, point[1] + side[1] * radius * sign, point[2] + side[2] * radius * sign]);
                    normals.push(normal);
                    colours.push([colour[0], colour[1], colour[2], 1.0]);
                }
            }
            for j in 0..k as u32 - 1 {
                // A step between two points that coincide has no length: it would be a triangle with no area.
                let (p, q) = (line[j as usize], line[j as usize + 1]);
                if (p[0] - q[0]).abs() + (p[1] - q[1]).abs() + (p[2] - q[2]).abs() < 1e-7 { continue; }
                let v = base + j * 2;
                indices.extend_from_slice(&[v, v + 1, v + 3, v, v + 3, v + 2]);
            }
        }
        if indices.is_empty() {
            continue;
        }
        triangles += indices.len() / 3;
        let mut add = |data: &[u8], target: Option<u32>, bin: &mut Vec<u8>, root: &mut Value| -> usize {
            let offset = bin.len();
            bin.extend_from_slice(data);
            pad4(bin);
            let views = root["bufferViews"].as_array_mut().expect("bufferViews");
            let mut view = json!({"buffer": 0, "byteOffset": offset, "byteLength": data.len()});
            if let Some(target) = target {
                view["target"] = json!(target);
            }
            views.push(view);
            views.len() - 1
        };
        let bounds = |list: &[[f32; 3]]| {
            let mut low = [f32::MAX; 3];
            let mut high = [f32::MIN; 3];
            for p in list {
                for axis in 0..3 {
                    low[axis] = low[axis].min(p[axis]);
                    high[axis] = high[axis].max(p[axis]);
                }
            }
            (low, high)
        };
        let flat3 = |list: &[[f32; 3]]| list.iter().flat_map(|p| p.iter().flat_map(|v| v.to_le_bytes())).collect::<Vec<u8>>();
        let (low, high) = bounds(&positions);
        let position_view = add(&flat3(&positions), Some(34962), &mut bin, &mut root);
        let normal_view = add(&flat3(&normals), Some(34962), &mut bin, &mut root);
        let colour_view = add(&colours.iter().flat_map(|c| c.iter().flat_map(|v| v.to_le_bytes())).collect::<Vec<u8>>(), Some(34962), &mut bin, &mut root);
        let index_view = add(&indices.iter().flat_map(|i| i.to_le_bytes()).collect::<Vec<u8>>(), Some(34963), &mut bin, &mut root);
        let first = root["accessors"].as_array().map_or(0, |a| a.len());
        root["accessors"].as_array_mut().ok_or_else(|| anyhow!("The model has no accessors"))?.extend([
            json!({"bufferView": position_view, "componentType": 5126, "count": positions.len(), "type": "VEC3", "min": low, "max": high}),
            json!({"bufferView": normal_view, "componentType": 5126, "count": normals.len(), "type": "VEC3"}),
            json!({"bufferView": colour_view, "componentType": 5126, "count": colours.len(), "type": "VEC4"}),
            json!({"bufferView": index_view, "componentType": 5125, "count": indices.len(), "type": "SCALAR"}),
        ]);
        let meshes = root["meshes"].as_array_mut().ok_or_else(|| anyhow!("The model has no meshes"))?;
        meshes.push(json!({"name": piece.name, "primitives": [{"attributes": {"POSITION": first, "NORMAL": first + 1, "COLOR_0": first + 2}, "indices": first + 3, "material": material, "mode": 4}], "extras": piece.extras}));
        let mesh = meshes.len() - 1;
        let nodes = root["nodes"].as_array_mut().ok_or_else(|| anyhow!("The model has no nodes"))?;
        let mut node = json!({"name": piece.name, "mesh": mesh});
        if let Some(matrix) = piece.transform {
            node["matrix"] = json!(matrix);
        }
        nodes.push(node);
        let node_index = nodes.len() - 1;
        let scene = root["scene"].as_u64().unwrap_or(0) as usize;
        if let Some(children) = root["scenes"][scene]["nodes"].as_array_mut() {
            children.push(json!(node_index));
        }
    }
    if let Some(buffers) = root["buffers"].as_array_mut() {
        buffers[0]["byteLength"] = json!(bin.len());
    }
    let mut text = serde_json::to_vec(&root)?;
    while text.len() % 4 != 0 {
        text.push(b' ');
    }
    let mut out = Vec::with_capacity(28 + text.len() + bin.len());
    out.extend_from_slice(b"glTF");
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&((28 + text.len() + bin.len()) as u32).to_le_bytes());
    out.extend_from_slice(&(text.len() as u32).to_le_bytes());
    out.extend_from_slice(b"JSON");
    out.extend_from_slice(&text);
    out.extend_from_slice(&(bin.len() as u32).to_le_bytes());
    out.extend_from_slice(b"BIN\0");
    out.extend_from_slice(&bin);
    Ok((out, triangles))
}

#[cfg(test)]
mod tests {
    use super::*;

    // A GLB with no geometry: the lists that `add_ribbons` appends to, one scene.
    fn empty_model() -> Vec<u8> {
        let root = json!({"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": []}], "nodes": [], "meshes": [], "materials": [],
            "accessors": [], "bufferViews": [], "buffers": [{"byteLength": 4}]});
        let mut text = serde_json::to_vec(&root).unwrap();
        while text.len() % 4 != 0 { text.push(b' '); }
        let bin = [0u8; 4];
        let mut out = Vec::new();
        out.extend_from_slice(b"glTF");
        out.extend_from_slice(&2u32.to_le_bytes());
        out.extend_from_slice(&((28 + text.len() + bin.len()) as u32).to_le_bytes());
        out.extend_from_slice(&(text.len() as u32).to_le_bytes());
        out.extend_from_slice(b"JSON");
        out.extend_from_slice(&text);
        out.extend_from_slice(&(bin.len() as u32).to_le_bytes());
        out.extend_from_slice(b"BIN\0");
        out.extend_from_slice(&bin);
        out
    }

    fn piece(strands: usize, k: usize) -> StrandPrim {
        let mut positions = Vec::new();
        for s in 0..strands {
            for j in 0..k { positions.push([s as f32 * 0.01, 0.0, -(j as f32) * 0.02]); }
        }
        let n = positions.len();
        StrandPrim { name: "hair_a".into(), k, positions, uv: vec![], colour: vec![[0.4, 0.3, 0.2, 1.0]; n], attrs: vec![], transform: None, extras: json!({"slot": "hair"}) }
    }

    #[test]
    fn strands_become_ribbons_in_the_model() {
        let (glb, triangles) = add_ribbons(&empty_model(), &[piece(3, 5)], 0.0005, usize::MAX).unwrap();
        assert_eq!(triangles, 3 * 4 * 2, "two triangles for each of the k - 1 steps of each strand");
        let length = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
        let root: Value = serde_json::from_slice(&glb[20..20 + length]).unwrap();
        assert_eq!(root["meshes"].as_array().unwrap().len(), 1);
        assert_eq!(root["meshes"][0]["primitives"][0]["mode"], 4);
        assert_eq!(root["scenes"][0]["nodes"], json!([0]), "the piece is a node of the scene");
        assert_eq!(root["accessors"].as_array().unwrap().len(), 4);
        // glb_triangles counts what was written.
        let path = std::env::temp_dir().join("opensix-ribbon-test.glb");
        std::fs::write(&path, &glb).unwrap();
        assert_eq!(crate::outfit_export::glb_triangles(&path), 24);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn a_budget_thins_the_strands_evenly() {
        // 12 strands of 5 points make 96 triangles; a budget of 40 keeps every third strand.
        let (_, triangles) = add_ribbons(&empty_model(), &[piece(12, 5)], 0.0005, 40).unwrap();
        assert_eq!(triangles, 4 * 4 * 2);
    }

    #[test]
    fn a_piece_without_whole_strands_is_left_out() {
        let mut broken = piece(2, 4);
        broken.positions.pop();
        let (_, triangles) = add_ribbons(&empty_model(), &[broken], 0.0005, usize::MAX).unwrap();
        assert_eq!(triangles, 0);
    }
}
