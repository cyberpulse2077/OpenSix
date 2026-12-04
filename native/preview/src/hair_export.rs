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

// The narrowest ribbon that is written (metres): a tip that tapers to nothing would be a triangle with no area. (The game floors the width of every step of
// a strand at a micrometre in the mean width that its level of detail uses; it draws every strand at least about two pixels wide, see HAIR_MIN_WIDTH.)
const MIN_WIDTH: f32 = 0.00001;
// The game widens a strand by the inverse of the share of strands it draws, and never by more than this factor (`max(0.01, share)` in the strand vertex program).
const MAX_WIDENING: f32 = 100.0;
// The game draws every strand at least about two pixels wide (about 1.4 mm for each metre of distance on a screen 1,440 pixels high) and fades a strand thinner
// than that by the share of the pixel that it covers, with a dithered coverage. A model cannot say how far it is from the camera or dither, so each kind of
// strand gets a floor that suits a character seen from about half a metre to a metre and a half. Without one a character whose strands are hardly thinned (a
// stride of one or two) has ribbons of 0.1 to 0.3 mm that are lost, and brows and lashes much fainter than the old ribbons were.
// A floor is the least FINAL width of a ribbon: it applies after the widening by the strands left out, so a ribbon that the widening has already made wider
// keeps its width and its taper (applying it to the strand's own width before the widening made every ribbon 0.6 mm times the stride wide). The values were
// chosen by comparing the ribbons with a coverage model of the game's hair on six characters (see docs/verification.md): head hair and beards 0.6 mm where
// no strand is left out and 1 mm where strands are, brows 0.4 mm, lashes 0.5 mm (at 0.25 mm the lashes covered 3 to 17 points less of what the game draws
// than the old ones did; at 0.5 mm they cover as much, with the same triangles).
const HAIR_MIN_WIDTH: f32 = 0.0006;
const HAIR_MIN_WIDTH_THINNED: f32 = 0.001;
const BROWS_MIN_WIDTH: f32 = 0.0004;
const LASHES_MIN_WIDTH: f32 = 0.0005;

// Brows and lashes keep every strand: a strand left out of a brow is a gap, and they are few triangles (about 5 % of the budget). The other pieces share the rest.
fn keeps_every_strand(piece: &StrandPrim) -> bool {
    matches!(piece.extras["slot"].as_str(), Some("brows" | "lashes"))
}

// The least width of a ribbon of a piece of this slot, after the widening (see HAIR_MIN_WIDTH).
fn ribbon_floor(slot: &str, stride: usize) -> f32 {
    match slot {
        "hair" | "beard" => if stride > 1 { HAIR_MIN_WIDTH_THINNED } else { HAIR_MIN_WIDTH },
        "brows" => BROWS_MIN_WIDTH,
        "lashes" => LASHES_MIN_WIDTH,
        _ => 0.0,
    }
}

// A step between two points that coincide has no length: it would be a triangle with no area, so it is not written (and not counted).
fn collapsed(p: [f32; 3], q: [f32; 3]) -> bool {
    (p[0] - q[0]).abs() + (p[1] - q[1]).abs() + (p[2] - q[2]).abs() < 1e-7
}

// The triangles that a piece makes with every strand kept: the steps that are drawn (two crossed ribbons of two triangles each). The tails of strands that
// the decoder collapsed to a point are not drawn, so they do not count against the budget.
fn drawn_triangles(p: &StrandPrim) -> usize {
    p.positions.chunks_exact(p.k).map(|line| line.windows(2).filter(|w| !collapsed(w[0], w[1])).count() * 4).sum()
}

// The part of `v` that is perpendicular to the unit vector `t`, as a unit vector (None when v lies along t).
fn perpendicular_to(v: [f32; 3], t: [f32; 3]) -> Option<[f32; 3]> {
    let d = v[0] * t[0] + v[1] * t[1] + v[2] * t[2];
    let o = [v[0] - t[0] * d, v[1] - t[1] * d, v[2] - t[2] * d];
    let l = (o[0] * o[0] + o[1] * o[1] + o[2] * o[2]).sqrt();
    (l > 1e-6).then(|| o.map(|c| c / l))
}

// Writes the strands into the model GLB as ribbons (one mesh and one node per piece, as the decoder's strand writer makes one node per piece). Each strand
// is two ribbons that cross along it: one in the tangent plane of the head and one standing on it, so that a strand is seen from every side, coloured by the
// strand's colour (the game turns a ribbon toward the camera, which a model cannot). The width at every point is the decoder's `_WIDTH` of that point (the
// width and thickness curve of the strand's parameter ramp, or the groom's own width and taper: the game's strand width law), centred on the strand.
// A piece without `_WIDTH` falls back to `half` at the root, thinning to 40% at the tip.
// `budget` is the number of triangles that all pieces together are thinned to: every n-th strand is kept and the ribbons are widened by n, as the game
// widens the strands it thins (the width is divided by the share drawn), so that the kept strands cover what all of them covered. n is the least whole
// number that brings the triangles that are drawn (not the collapsed tails of strands) to the budget; the strands that are kept can differ a little from
// the mean of all, so the result can be a little over or under it.
// The two ribbons of a point are shaded alike where they can be: the one that lies against the head with the head's normal, the one that stands on it with
// the normal of its own face (the side its triangles wind to), so that a double-sided material turns it to the viewer like the other and neither is dark.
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
            "extras": {"note": "display ribbons along the strands that the decoder grows, two crossed ribbons for each strand that is kept; COLOR_0 is the strand colour; the width of a ribbon at a point is the strand's _WIDTH there times the number of strands left out (the game widens thinned strands by the share it draws), at least 0.6 to 1 mm for head hair and beards, 0.4 mm for brows and 0.5 mm for lashes (which keep every strand)"}}));
        list.len() - 1
    };
    // Two crossed ribbons of two triangles for each step of a strand. Brows and lashes keep every strand; the other pieces are thinned alike by what is left.
    let usable = |p: &&StrandPrim| p.k >= 2 && p.positions.len() % p.k == 0;
    let whole_kept: usize = prims.iter().filter(usable).filter(|p| keeps_every_strand(p)).map(|p| drawn_triangles(p)).sum();
    let whole_thinned: usize = prims.iter().filter(usable).filter(|p| !keeps_every_strand(p)).map(|p| drawn_triangles(p)).sum();
    let room = budget.saturating_sub(whole_kept).max(budget / 4).max(1);
    let thinned_stride = whole_thinned.div_ceil(room).max(1);
    let mut triangles = 0usize;
    for piece in prims.iter().filter(|p| p.k >= 2 && !p.positions.is_empty() && p.positions.len() % p.k == 0) {
        let k = piece.k;
        let widths: Option<&[f32]> = piece.attrs.iter().find(|a| a.0 == "_WIDTH" && a.1.len() == piece.positions.len()).map(|a| a.1.as_slice());
        let stride = if keeps_every_strand(piece) { 1 } else { thinned_stride };
        let widening = (stride as f32).min(MAX_WIDENING);
        // The least width that a ribbon of this piece is drawn at, after the widening.
        let floor = ribbon_floor(piece.extras["slot"].as_str().unwrap_or(""), stride);
        let up = |v: [f32; 3]| [v[0], v[2], -v[1]];
        let points: Vec<[f32; 3]> = piece.positions.iter().map(|&v| up(v)).collect();
        let centre = {
            let n = points.len() as f32;
            let sum = points.iter().fold([0.0f32; 3], |s, p| [s[0] + p[0], s[1] + p[1], s[2] + p[2]]);
            [sum[0] / n, sum[1] / n, sum[2] / n]
        };
        let mut positions: Vec<[f32; 3]> = Vec::with_capacity(points.len() * 4);
        let mut normals: Vec<[f32; 3]> = Vec::with_capacity(points.len() * 4);
        let mut colours: Vec<[f32; 4]> = Vec::with_capacity(points.len() * 4);
        let mut indices: Vec<u32> = Vec::new();
        for strand in (0..points.len() / k).step_by(stride) {
            let line = &points[strand * k..(strand + 1) * k];
            let base = positions.len() as u32;
            for (j, point) in line.iter().enumerate() {
                let (before, after) = (line[j.saturating_sub(1)], line[(j + 1).min(k - 1)]);
                let tangent = [after[0] - before[0], after[1] - before[1], after[2] - before[2]];
                let tangent_length = (tangent[0] * tangent[0] + tangent[1] * tangent[1] + tangent[2] * tangent[2]).sqrt();
                // The ribbon lies against the head: its normal points away from the middle of the piece, level with the ground.
                let mut normal = [point[0] - centre[0], 0.0, point[2] - centre[2]];
                let length = (normal[0] * normal[0] + normal[2] * normal[2]).sqrt();
                normal = if length > 1e-6 { [normal[0] / length, 0.0, normal[2] / length] } else { [0.0, 0.0, 1.0] };
                let mut side = [tangent[1] * normal[2] - tangent[2] * normal[1], tangent[2] * normal[0] - tangent[0] * normal[2], tangent[0] * normal[1] - tangent[1] * normal[0]];
                let side_length = (side[0] * side[0] + side[1] * side[1] + side[2] * side[2]).sqrt();
                side = if side_length > 1e-9 { side.map(|v| v / side_length) } else { [1.0, 0.0, 0.0] };
                // The second ribbon stands on the first: its offset is the part of the normal that is perpendicular to the strand (so that both ribbons are as wide
                // across the strand as they say, whichever way it runs), or the up direction where the strand runs along the normal.
                let across = if tangent_length > 1e-9 {
                    let t = tangent.map(|v| v / tangent_length);
                    perpendicular_to(normal, t).or_else(|| perpendicular_to([0.0, 1.0, 0.0], t)).unwrap_or(normal)
                } else { normal };
                // The full width of the ribbon: the strand's width here times the strands left out, and not less than the floor of the piece.
                let full = match widths.map(|w| w[strand * k + j]).filter(|w| w.is_finite()) {
                    Some(width) => width.max(MIN_WIDTH) * widening,
                    None => 2.0 * half * widening * (1.0 - 0.6 * j as f32 / (k - 1) as f32),
                };
                let radius = 0.5 * full.max(floor);
                let colour = piece.colour.get(strand * k + j).copied().unwrap_or([0.1, 0.07, 0.05, 1.0]);
                // The first ribbon lies against the head (offset along `side`) and faces along its normal. The second stands on it (offset along `across`): its
                // face is across the strand, on the side that its triangles wind to (`across` turned toward the way the strand runs). A normal that stays the head's
                // normal is perpendicular to this face, and a double-sided material flips it on the back of the face, so the ribbon that stands was lit 0.4 to 0.55
                // times as bright as the other from the front and 1.4 times as bright from the back (measured with the viewer's lights); with the normal of its own
                // face it is lit like the first from every side. (A normal on the wrong side of the winding is the dark ribbon of the first version.)
                let face = match tangent_length > 1e-9 {
                    true => {
                        let t = tangent.map(|v| v / tangent_length);
                        let n = [across[1] * t[2] - across[2] * t[1], across[2] * t[0] - across[0] * t[2], across[0] * t[1] - across[1] * t[0]];
                        let l = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
                        if l > 1e-6 { n.map(|v| v / l) } else { normal }
                    }
                    false => normal,
                };
                for (offset, shade) in [(side, normal), (across, face)] {
                    for sign in [-1.0f32, 1.0] {
                        positions.push([point[0] + offset[0] * radius * sign, point[1] + offset[1] * radius * sign, point[2] + offset[2] * radius * sign]);
                        normals.push(shade);
                        colours.push([colour[0], colour[1], colour[2], 1.0]);
                    }
                }
            }
            for j in 0..k as u32 - 1 {
                if collapsed(line[j as usize], line[j as usize + 1]) { continue; }
                // Four vertices for each point: the two of the ribbon against the head, then the two of the ribbon that stands on it.
                let v = base + j * 4;
                indices.extend_from_slice(&[v, v + 1, v + 5, v, v + 5, v + 4, v + 2, v + 3, v + 7, v + 2, v + 7, v + 6]);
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
        let mut extras = piece.extras.clone();
        if extras.is_object() {
            extras["ribbon"] = json!({"stride": stride, "width_factor": widening, "crossed": true, "floor_m": floor,
                "width": if widths.is_some() { "_WIDTH of each point times width_factor, at least floor_m" } else { "fallback times width_factor, at least floor_m" }});
        }
        meshes.push(json!({"name": piece.name, "primitives": [{"attributes": {"POSITION": first, "NORMAL": first + 1, "COLOR_0": first + 2}, "indices": first + 3, "material": material, "mode": 4}], "extras": extras}));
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

    // A piece with a width at every point whose slot has neither a floor nor an exemption from the thinning (the tests of the width law use it; the slots of
    // the game, which have floors, are tested by name).
    fn piece_with_width(strands: usize, k: usize, width: impl Fn(usize) -> f32) -> StrandPrim {
        let mut p = piece(strands, k);
        let widths: Vec<f32> = (0..strands * k).map(|i| width(i % k)).collect();
        p.attrs = vec![("_WIDTH".into(), widths)];
        p.extras = json!({"slot": "other"});
        p
    }

    fn in_slot(mut p: StrandPrim, slot: &str) -> StrandPrim {
        p.extras = json!({"slot": slot});
        p
    }

    // The JSON of the model and the vertices of mesh `mesh`.
    fn read_mesh(glb: &[u8], mesh: usize) -> (Value, Vec<[f32; 3]>) {
        let length = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
        let root: Value = serde_json::from_slice(&glb[20..20 + length]).unwrap();
        let bin = &glb[20 + length + 8..];
        let accessor = &root["meshes"][mesh]["primitives"][0]["attributes"]["POSITION"];
        let accessor = &root["accessors"][accessor.as_u64().unwrap() as usize];
        let view = &root["bufferViews"][accessor["bufferView"].as_u64().unwrap() as usize];
        let start = view["byteOffset"].as_u64().unwrap() as usize;
        let count = accessor["count"].as_u64().unwrap() as usize;
        let vertices = (0..count).map(|i| std::array::from_fn(|c| f32::from_le_bytes(bin[start + i * 12 + c * 4..start + i * 12 + c * 4 + 4].try_into().unwrap()))).collect();
        (root, vertices)
    }

    fn read_back(glb: &[u8]) -> (Value, Vec<[f32; 3]>) {
        read_mesh(glb, 0)
    }

    // The width of the two ribbons at every point of mesh `mesh`: each point makes four vertices, two for the ribbon against the head and two for the one standing on it.
    fn mesh_widths(glb: &[u8], mesh: usize) -> Vec<[f32; 2]> {
        let (_, v) = read_mesh(glb, mesh);
        let distance = |a: [f32; 3], b: [f32; 3]| ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2) + (a[2] - b[2]).powi(2)).sqrt();
        (0..v.len() / 4).map(|p| [distance(v[4 * p], v[4 * p + 1]), distance(v[4 * p + 2], v[4 * p + 3])]).collect()
    }

    fn point_widths(glb: &[u8]) -> Vec<[f32; 2]> {
        mesh_widths(glb, 0)
    }

    // The normals of mesh 0.
    fn read_normals(glb: &[u8]) -> Vec<[f32; 3]> {
        let length = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
        let root: Value = serde_json::from_slice(&glb[20..20 + length]).unwrap();
        let bin = &glb[20 + length + 8..];
        let accessor = &root["accessors"][root["meshes"][0]["primitives"][0]["attributes"]["NORMAL"].as_u64().unwrap() as usize];
        let view = &root["bufferViews"][accessor["bufferView"].as_u64().unwrap() as usize];
        let start = view["byteOffset"].as_u64().unwrap() as usize;
        (0..accessor["count"].as_u64().unwrap() as usize).map(|i| std::array::from_fn(|c| f32::from_le_bytes(bin[start + i * 12 + c * 4..start + i * 12 + c * 4 + 4].try_into().unwrap()))).collect()
    }

    #[test]
    fn strands_become_ribbons_in_the_model() {
        let (glb, triangles) = add_ribbons(&empty_model(), &[piece(3, 5)], 0.0005, usize::MAX).unwrap();
        assert_eq!(triangles, 3 * 4 * 4, "two ribbons of two triangles for each of the k - 1 steps of each strand");
        let (root, vertices) = read_back(&glb);
        assert_eq!(root["meshes"].as_array().unwrap().len(), 1);
        assert_eq!(root["meshes"][0]["primitives"][0]["mode"], 4);
        assert_eq!(root["scenes"][0]["nodes"], json!([0]), "the piece is a node of the scene");
        assert_eq!(root["accessors"].as_array().unwrap().len(), 4);
        assert_eq!(vertices.len(), 3 * 5 * 4, "four vertices for each point");
        assert_eq!(root["meshes"][0]["extras"]["ribbon"]["crossed"], true);
        // glb_triangles counts what was written.
        let path = std::env::temp_dir().join("opensix-ribbon-test.glb");
        std::fs::write(&path, &glb).unwrap();
        assert_eq!(crate::outfit_export::glb_triangles(&path), 48);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn the_two_ribbons_of_a_strand_stand_across_each_other_and_across_the_strand() {
        // The strand runs along the model's z (along y after the turn to y-up). Each ribbon is offset from the strand at right angles to it, the two offsets are at right
        // angles to each other, both ribbons are centred on the strand, and each ribbon's two vertices share a normal (see the test of the normals).
        let (glb, _) = add_ribbons(&empty_model(), &[piece_with_width(1, 5, |_| 0.0004)], 0.0005, usize::MAX).unwrap();
        let (_, v) = read_back(&glb);
        let normals = read_normals(&glb);
        let sub = |a: [f32; 3], b: [f32; 3]| [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
        let dot = |a: [f32; 3], b: [f32; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        let along = [0.0f32, 1.0, 0.0];
        for p in 0..5 {
            let (first, second) = (sub(v[4 * p + 1], v[4 * p]), sub(v[4 * p + 3], v[4 * p + 2]));
            let (lf, ls) = (dot(first, first).sqrt(), dot(second, second).sqrt());
            assert!((lf - 0.0004).abs() < 1e-6 && (ls - 0.0004).abs() < 1e-6, "point {p}: {lf} {ls}");
            assert!(dot(first, second).abs() < 1e-9, "point {p}: the ribbons cross at a right angle");
            assert!(dot(first, along).abs() < 1e-9 && dot(second, along).abs() < 1e-9, "point {p}: both ribbons are across the strand");
            let mid = |a: [f32; 3], b: [f32; 3]| [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0, (a[2] + b[2]) / 2.0];
            let (ca, cb) = (mid(v[4 * p], v[4 * p + 1]), mid(v[4 * p + 2], v[4 * p + 3]));
            assert!(dot(sub(ca, cb), sub(ca, cb)).sqrt() < 1e-7, "point {p}: both ribbons are centred on the strand");
            assert!(normals[4 * p] == normals[4 * p + 1] && normals[4 * p + 2] == normals[4 * p + 3], "point {p}: the two vertices of a ribbon share a normal");
        }
    }

    #[test]
    fn each_ribbon_is_shaded_with_the_normal_of_the_side_its_triangles_face() {
        // Three strands side by side, so that the head's normal differs between them. A double-sided material flips a vertex normal on the back of a face, so the
        // normal has to be on the side that the triangles wind to (the front): otherwise the ribbon is lit as if it faced away. The first ribbon faces along the
        // head's normal, the second (which stands on it) across the strand.
        let (glb, triangles) = add_ribbons(&empty_model(), &[piece_with_width(3, 5, |_| 0.0004)], 0.0005, usize::MAX).unwrap();
        let (root, v) = read_back(&glb);
        let normals = read_normals(&glb);
        let index_view = &root["bufferViews"][root["accessors"][root["meshes"][0]["primitives"][0]["indices"].as_u64().unwrap() as usize]["bufferView"].as_u64().unwrap() as usize];
        let start = index_view["byteOffset"].as_u64().unwrap() as usize;
        let length = u32::from_le_bytes(glb[12..16].try_into().unwrap()) as usize;
        let bin = &glb[20 + length + 8..];
        let indices: Vec<usize> = (0..triangles * 3).map(|i| u32::from_le_bytes(bin[start + i * 4..start + i * 4 + 4].try_into().unwrap()) as usize).collect();
        let sub = |a: [f32; 3], b: [f32; 3]| [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
        let cross = |a: [f32; 3], b: [f32; 3]| [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        let dot = |a: [f32; 3], b: [f32; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        let (mut first, mut second) = (0, 0);
        for t in indices.chunks_exact(3) {
            let face = cross(sub(v[t[1]], v[t[0]]), sub(v[t[2]], v[t[0]]));
            let length = dot(face, face).sqrt();
            for &i in t {
                assert!((dot(normals[i], normals[i]) - 1.0).abs() < 1e-5, "a unit normal");
                assert!(dot(normals[i], face) / length > 0.99, "vertex {i}: the normal is on the side the triangle winds to: {}", dot(normals[i], face) / length);
            }
            if t[0] % 4 < 2 { first += 1 } else { second += 1 }
        }
        assert_eq!((first, second), (3 * 4 * 2, 3 * 4 * 2), "two triangles for each step of each ribbon");
    }

    #[test]
    fn a_budget_thins_the_strands_evenly() {
        // 12 strands of 5 points make 192 triangles with two ribbons each; a budget of 40 keeps every fifth strand.
        let (_, triangles) = add_ribbons(&empty_model(), &[piece(12, 5)], 0.0005, 40).unwrap();
        assert_eq!(triangles, 3 * 4 * 4);
    }

    #[test]
    fn a_piece_without_whole_strands_is_left_out() {
        let mut broken = piece(2, 4);
        broken.positions.pop();
        let (_, triangles) = add_ribbons(&empty_model(), &[broken], 0.0005, usize::MAX).unwrap();
        assert_eq!(triangles, 0);
    }

    #[test]
    fn a_ribbon_is_as_wide_as_the_strand_is_at_every_point() {
        // A taper written by the decoder (0.24 mm at the root, 0.12 mm in the middle, 0.06 mm at the tip) is the ribbon's width, whatever the old constants were.
        let taper = |j: usize| [0.00024f32, 0.00018, 0.00012, 0.00009, 0.00006][j];
        let (glb, _) = add_ribbons(&empty_model(), &[piece_with_width(3, 5, taper)], 0.0005, usize::MAX).unwrap();
        for (i, widths) in point_widths(&glb).iter().enumerate() {
            for width in widths {
                assert!((width - taper(i % 5)).abs() < 2e-7, "point {i}: {width} against {}", taper(i % 5));
            }
        }
    }

    #[test]
    fn thinned_strands_are_widened_by_the_strands_left_out() {
        // 12 strands of 5 points make 192 triangles; a budget of 64 keeps every third strand: each ribbon is three times as wide, linearly (the game divides the
        // width by the share).
        let (glb, triangles) = add_ribbons(&empty_model(), &[piece_with_width(12, 5, |_| 0.0002)], 0.0005, 64).unwrap();
        assert_eq!(triangles, 4 * 4 * 4);
        for widths in point_widths(&glb) {
            for width in widths {
                assert!((width - 0.0006).abs() < 5e-7, "{width}");
            }
        }
        let (root, _) = read_back(&glb);
        assert_eq!(root["meshes"][0]["extras"]["ribbon"]["stride"], 3);
        assert_eq!(root["meshes"][0]["extras"]["ribbon"]["width_factor"], 3.0);
    }

    #[test]
    fn the_widening_has_a_ceiling_and_a_tip_keeps_a_width() {
        // 1,000 strands of 5 points under a budget of 40 triangles: a stride of 400 is widened by 100 at most (the game clamps the share at 0.01).
        let (glb, _) = add_ribbons(&empty_model(), &[piece_with_width(1000, 5, |j| if j == 4 { 0.0 } else { 0.0001 })], 0.0005, 40).unwrap();
        let widths = point_widths(&glb);
        assert!((widths[0][0] - 0.01).abs() < 2e-6, "{}", widths[0][0]);
        // A tip that tapers to nothing is not a point: the narrowest ribbon (10 micrometres) times the widening.
        assert!((widths[4][0] - MIN_WIDTH * 100.0).abs() < 2e-6 && (widths[4][1] - MIN_WIDTH * 100.0).abs() < 2e-6, "{:?}", widths[4]);
    }

    #[test]
    fn every_slot_has_its_floor_and_it_is_the_least_final_width() {
        // Strands of 0.1 mm, none left out: hair and beard at least 0.6 mm, brows 0.4 mm, lashes 0.5 mm, other slots their own width.
        for (slot, expected) in [("hair", HAIR_MIN_WIDTH), ("beard", HAIR_MIN_WIDTH), ("brows", BROWS_MIN_WIDTH), ("lashes", LASHES_MIN_WIDTH), ("other", 0.0001)] {
            let (glb, _) = add_ribbons(&empty_model(), &[in_slot(piece_with_width(2, 5, |_| 0.0001), slot)], 0.0005, usize::MAX).unwrap();
            for widths in point_widths(&glb) {
                assert!((widths[0] - expected).abs() < 1e-7 && (widths[1] - expected).abs() < 1e-7, "{slot}: {widths:?} against {expected}");
            }
        }
        // A strand that is wider than the floor keeps its own width.
        let (glb, _) = add_ribbons(&empty_model(), &[in_slot(piece_with_width(2, 5, |_| 0.0009), "hair")], 0.0005, usize::MAX).unwrap();
        assert!((point_widths(&glb)[0][0] - 0.0009).abs() < 1e-7);
    }

    #[test]
    fn the_floor_applies_to_the_widened_ribbon_and_not_before_the_widening() {
        // 12 strands of 5 points and a budget of 64 triangles keep every third strand (a widening of 3), and hair that is thinned has a floor of 1 mm. A strand of
        // 0.1 mm is 0.3 mm widened, under the floor, so 1 mm; a strand of 0.5 mm is 1.5 mm widened, over it, so 1.5 mm and not 3 x 1 mm = 3 mm as when the floor
        // was applied before the widening.
        for (strand_width, expected) in [(0.0001f32, HAIR_MIN_WIDTH_THINNED), (0.0005, 0.0015)] {
            let (glb, _) = add_ribbons(&empty_model(), &[in_slot(piece_with_width(12, 5, |_| strand_width), "hair")], 0.0005, 64).unwrap();
            for widths in point_widths(&glb) {
                assert!((widths[0] - expected).abs() < 1e-6 && (widths[1] - expected).abs() < 1e-6, "strand {strand_width}: {widths:?} against {expected}");
            }
            let (root, _) = read_back(&glb);
            assert_eq!(root["meshes"][0]["extras"]["ribbon"]["width_factor"], 3.0);
        }
        // A taper keeps its shape where it is wider than the floor: 0.6 mm at the root and 0.1 mm at the tip, widened by 3, 1.8 mm to the floor of 1 mm.
        let taper = |j: usize| [0.0006f32, 0.0004, 0.0003, 0.00015, 0.0001][j];
        let (glb, _) = add_ribbons(&empty_model(), &[in_slot(piece_with_width(12, 5, taper), "beard")], 0.0005, 64).unwrap();
        let widths = point_widths(&glb);
        for (j, expected) in [0.0018f32, 0.0012, 0.001, 0.001, 0.001].iter().enumerate() {
            assert!((widths[j][0] - expected).abs() < 1e-6, "point {j}: {} against {expected}", widths[j][0]);
        }
    }

    #[test]
    fn brows_and_lashes_keep_every_strand_and_the_others_share_the_rest_of_the_budget() {
        // 40 strands of hair with 5 points (640 triangles), 10 of brows (160) and 6 of lashes (96) under a budget of 400: brows and lashes keep all their strands
        // (256 triangles), which leaves 144 for the hair: a stride of ceil(640 / 144) = 5, so 8 strands (128 triangles).
        let pieces = [in_slot(piece_with_width(40, 5, |_| 0.0003), "hair"), in_slot(piece_with_width(10, 5, |_| 0.0003), "brows"), in_slot(piece_with_width(6, 5, |_| 0.0003), "lashes")];
        let (glb, triangles) = add_ribbons(&empty_model(), &pieces, 0.0005, 400).unwrap();
        assert_eq!(triangles, 128 + 160 + 96);
        let (root, _) = read_back(&glb);
        assert_eq!(root["meshes"][0]["extras"]["ribbon"]["stride"], 5);
        assert_eq!(root["meshes"][1]["extras"]["ribbon"]["stride"], 1);
        assert_eq!(root["meshes"][2]["extras"]["ribbon"]["stride"], 1);
        assert_eq!(root["meshes"][1]["extras"]["ribbon"]["width_factor"], 1.0);
        // The brows keep their strands' width (0.3 mm, under their floor of 0.4 mm), the hair is widened by 5 (1.5 mm, over its floor of 1 mm).
        assert!((mesh_widths(&glb, 1)[0][0] - BROWS_MIN_WIDTH).abs() < 1e-7);
        assert!((mesh_widths(&glb, 0)[0][0] - 0.0015).abs() < 1e-6);
        // Brows and lashes alone over the budget still leave the others a quarter of it.
        let (_, triangles) = add_ribbons(&empty_model(), &[in_slot(piece_with_width(40, 5, |_| 0.0003), "hair"), in_slot(piece_with_width(100, 5, |_| 0.0003), "brows")], 0.0005, 400).unwrap();
        assert_eq!(triangles, 100 * 16 + 6 * 16, "the hair keeps its quarter of the budget: a stride of ceil(640 / 100) = 7 gives 6 strands, which is 96 triangles");
    }

    #[test]
    fn strand_tails_that_collapsed_are_not_counted_against_the_budget() {
        // 20 strands of 6 points whose last three points sit on the fourth: 2 steps are drawn of 5, so 8 triangles for each strand, 160 together (all counted
        // they would be 400). A budget of 200 draws every strand; counting the tails too gave a stride of 2 and half the strands.
        let with_tails = || {
            let mut p = piece_with_width(20, 6, |_| 0.0003);
            for s in 0..20 {
                let tip = p.positions[s * 6 + 2];
                for j in 3..6 { p.positions[s * 6 + j] = tip; }
            }
            p
        };
        let (glb, triangles) = add_ribbons(&empty_model(), &[with_tails()], 0.0005, 200).unwrap();
        assert_eq!(triangles, 160);
        let (root, _) = read_back(&glb);
        assert_eq!(root["meshes"][0]["extras"]["ribbon"]["stride"], 1);
        // Under a budget of 80 it is a stride of 2 (80 triangles are the 10 strands that are kept).
        let (_, triangles) = add_ribbons(&empty_model(), &[with_tails()], 0.0005, 80).unwrap();
        assert_eq!(triangles, 80);
    }

    #[test]
    fn odd_widths_do_not_break_the_ribbons() {
        // NaN and infinity are not widths (the fallback is used), a negative or zero width is the narrowest ribbon, and a list of the wrong length is ignored.
        let mut p = piece_with_width(1, 5, |_| 0.0002);
        p.attrs[0].1 = vec![f32::NAN, f32::INFINITY, -0.0003, 0.0, 0.0002];
        let (glb, triangles) = add_ribbons(&empty_model(), &[p], 0.0005, usize::MAX).unwrap();
        assert_eq!(triangles, 16);
        let widths = point_widths(&glb);
        assert!((widths[0][0] - 0.001).abs() < 1e-6, "NaN: the fallback root, {:?}", widths[0]);
        assert!((widths[1][0] - 0.001 * (1.0 - 0.6 / 4.0)).abs() < 1e-6, "infinity: the fallback at a quarter of the strand, {:?}", widths[1]);
        assert!((widths[2][0] - MIN_WIDTH).abs() < 1e-7 && (widths[3][0] - MIN_WIDTH).abs() < 1e-7, "{widths:?}");
        assert!((widths[4][0] - 0.0002).abs() < 1e-7);
        let (_, vertices) = read_back(&glb);
        assert!(vertices.iter().all(|v| v.iter().all(|c| c.is_finite())), "every vertex is finite");
        let mut short = piece_with_width(2, 5, |_| 0.0002);
        short.attrs[0].1.pop();
        let (glb, _) = add_ribbons(&empty_model(), &[short], 0.0005, usize::MAX).unwrap();
        assert!((point_widths(&glb)[0][0] - 0.001).abs() < 1e-6, "a width list of the wrong length is not used");
    }

    #[test]
    fn pieces_with_different_point_counts_are_widened_alike() {
        // Strand j of a piece with k points reads its own k widths: two pieces of 3 and 7 points, a stride of 2.
        let a = piece_with_width(4, 3, |j| 0.0002 + 0.0001 * j as f32);
        let mut b = piece_with_width(4, 7, |j| 0.0003 + 0.00005 * j as f32);
        b.name = "hair_b".into();
        // whole = 4 * 2 * 4 + 4 * 6 * 4 = 128 triangles; a budget of 64 keeps every second strand.
        let (glb, triangles) = add_ribbons(&empty_model(), &[a, b], 0.0005, 64).unwrap();
        assert_eq!(triangles, 2 * 2 * 4 + 2 * 6 * 4);
        let (root, _) = read_back(&glb);
        assert_eq!(root["meshes"].as_array().unwrap().len(), 2);
        assert_eq!(root["meshes"][0]["extras"]["ribbon"]["stride"], 2);
        assert_eq!(root["meshes"][1]["extras"]["ribbon"]["stride"], 2);
    }

    #[test]
    fn a_piece_without_a_width_keeps_the_old_shape() {
        // 1 mm at the root and 0.4 mm at the tip where there is no floor (the old ribbons); the floor of the slot still applies.
        let (glb, _) = add_ribbons(&empty_model(), &[in_slot(piece(2, 5), "other")], 0.0005, usize::MAX).unwrap();
        let widths = point_widths(&glb);
        assert!((widths[0][0] - 0.001).abs() < 1e-6 && (widths[4][0] - 0.0004).abs() < 1e-6, "{widths:?}");
        let (glb, _) = add_ribbons(&empty_model(), &[piece(2, 5)], 0.0005, usize::MAX).unwrap();
        let widths = point_widths(&glb);
        assert!((widths[0][0] - 0.001).abs() < 1e-6 && (widths[4][0] - HAIR_MIN_WIDTH).abs() < 1e-6, "{widths:?}");
    }
}
