// A character exported the way the decoder exports one (`outfit <character> --look <n>`), from the decoder's own indexes (see game_work.rs). The body of
// `export` is the `outfit` command of the decoder's command line (the decoder's command-line source, GPL-3.0-only), with its command line arguments replaced by
// `Job` and without clips, cutscene scenes, Alembic and strand hair (those come later). What it decides is the decoder's: which outfit, which drawable
// each item uses, the head's face, the painted skin of the body, the tattoos and makeup, the skin tone, the garment colours, which skin a garment
// hides (the cull twins and hide masks) and the skin overlays.
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use game_core::{
    bodyshape,
    export::{self, ExportOptions, PartLayer},
    hairtone, outfit, packparts, pedlook, pedtint, skinoverlay,
};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
};

pub struct Job {
    pub game: PathBuf,
    pub work: PathBuf,
    pub prefix: String,
    // The outfit of the game's outfit list (0: the default look); None: the character's own default parts.
    pub look: Option<usize>,
    // Exact drawable names that replace the outfit's parts (what the host's part list has ticked); empty: the outfit as it is.
    pub parts: Vec<String>,
    pub out: PathBuf,
    pub head_skin: usize,
    pub body_shape: Option<String>,
    // Grow the outfit's strand hair (the decoder's own) and write it into the model.
    pub hair: bool,
}

pub fn export(job: &Job) -> Result<Value> {
    let ws = export::Workspace::new(&job.game, &job.work);
    let a = ws.resolve("packs.rpf")?;
    let ix = ws.load_index(&a)?;
    let prefix = job.prefix.to_ascii_lowercase();
    let animal = outfit::is_animal(&prefix);
    let opts = if animal { outfit::animal_options(&ix, &prefix) } else { outfit::outfit_options(&ix, &prefix) };
    // A name with no parts of its own is an ad-hoc character made of shared items: its first outfit.
    let auto = job.look.is_none() && !animal && opts.is_empty() && job.parts.is_empty();
    let look: Option<usize> = job.look.or(auto.then_some(0));
    // All parts of the outfit (strands and unresolved items too): the hide masks below are worked out over them.
    let mut look_outfit: Vec<pedlook::LookPart> = Vec::new();
    // The outfit's body-shape preset (its tag).
    let mut look_preset: Option<(Option<String>, Vec<String>)> = None;
    let mut look_parts: Vec<(u64, pedlook::LookPart)> = match look {
        Some(k) => match pedlook::look(&ws.game, &a, &ix, &prefix) {
            Err(_) if auto => Vec::new(),
            Err(e) => bail!(e),
            Ok(l) => match l.outfits.get(k) {
                None if auto => Vec::new(),
                None => bail!("{prefix} has {} outfits (look 0..{})", l.outfits.len(), l.outfits.len().saturating_sub(1)),
                Some(o) => {
                    look_outfit = o.parts.clone();
                    look_preset = Some((o.body_shape.clone(), o.body_preset_items.clone()));
                    let ps = &o.parts;
                    let mut by_name = outfit::dedupe(ix.entries.iter().filter(|e| e.rtype.as_deref() == Some("dr")).filter_map(|e| {
                        let n = e.name.as_ref()?.to_ascii_lowercase();
                        ps.iter().any(|p| !p.strands && p.drawable == n).then_some((n, e))
                    }));
                    // The parts in a content pack (the anatomical inserts).
                    let packs = packparts::get(&ws.game);
                    for p in ps.iter().filter(|p| !p.strands) {
                        if let (false, Some(e)) = (by_name.contains_key(&p.drawable), packs.by_name(&p.drawable)) {
                            by_name.insert(p.drawable.clone(), e);
                        }
                    }
                    ps.iter().filter(|p| !p.strands).filter_map(|p| Some((by_name.get(&p.drawable)?.off, p.clone()))).collect()
                }
            },
        },
        None => Vec::new(),
    };
    if opts.is_empty() && job.parts.is_empty() && look_parts.is_empty() {
        bail!("no parts named {prefix}_<item>_<fit>_… in {} and no outfit for it", a.id);
    }
    // The parts to export: the host's choice, else the outfit's, else the character's default parts.
    let pick_exact = |names: &[String]| -> Result<Vec<u64>> {
        let mut v = Vec::new();
        for name in names {
            let lower = name.to_ascii_lowercase();
            let off = match opts.iter().find(|o| o.name.eq_ignore_ascii_case(&lower)) {
                Some(o) => o.off,
                None => {
                    let any = outfit::dedupe(ix.entries.iter().filter(|e| e.rtype.as_deref() == Some("dr")).filter_map(|e| {
                        let n = e.name.as_ref()?.to_ascii_lowercase();
                        (n == lower).then_some((n, e))
                    }));
                    let pack = || packparts::get(&ws.game).entries.iter().find(|e| e.name.as_deref().is_some_and(|n| n.eq_ignore_ascii_case(&lower)));
                    any.values().next().copied().or_else(pack).map(|e| e.off).ok_or_else(|| anyhow!("no part of {prefix} and no drawable in {} or the content packs is named {name:?}", a.id))?
                }
            };
            v.push(off);
        }
        Ok(v)
    };
    let mut offs: Vec<u64> = if !job.parts.is_empty() {
        pick_exact(&job.parts)?
    } else if !look_parts.is_empty() {
        look_parts.iter().map(|p| p.0).collect()
    } else {
        opts.iter().filter(|o| o.default).map(|o| o.off).collect()
    };
    // Hide masks over the exported parts, by drawable name. A garment another part hides regions of is drawn as its `_cull_00` twin.
    let mut hide_parts: Vec<pedlook::LookPart> = Vec::new();
    let mut hide_twins: HashMap<String, String> = Default::default();
    let mut layers: HashMap<String, PartLayer> = Default::default();
    if !animal {
        let name_of = |off: u64| {
            let e = match packparts::is_pack_key(off) {
                true => packparts::loaded().and_then(|t| t.entries.iter().find(|e| e.off == off)),
                false => ix.entries.iter().find(|e| e.off == off),
            };
            e.and_then(|e| e.name.as_ref()).map(|n| n.to_ascii_lowercase())
        };
        let selected_names: Vec<String> = offs.iter().filter_map(|&o| name_of(o)).collect();
        let same_or_cull_twin = |sel_name: &str, look_drawable: &str| -> bool {
            sel_name == look_drawable || sel_name.strip_suffix("_cull_00").is_some_and(|s| look_drawable.strip_suffix("_full") == Some(s))
        };
        // A subset or replacement chosen by the host: only the parts that are exported hide anything.
        let mut all: Vec<pedlook::LookPart> = if !job.parts.is_empty() {
            look_parts
                .iter()
                .filter_map(|(off, p)| {
                    if offs.contains(off) {
                        Some(p.clone())
                    } else {
                        selected_names.iter().find(|n| same_or_cull_twin(n, &p.drawable)).map(|n| {
                            let mut q = p.clone();
                            q.drawable = n.clone();
                            q
                        })
                    }
                })
                .collect()
        } else {
            look_outfit.clone()
        };
        let extra: Vec<u64> = offs
            .iter()
            .copied()
            .filter(|o| !look_parts.iter().any(|(lo, lp)| lo == o || name_of(*o).is_some_and(|n| same_or_cull_twin(&n, &lp.drawable))))
            .collect();
        if !extra.is_empty() {
            if let Ok(l) = pedlook::look(&ws.game, &a, &ix, &prefix) {
                let worn: Vec<&pedlook::LookPart> = l.outfits.iter().chain(&l.other_variations).flat_map(|o| &o.parts).filter(|p| !p.strands).collect();
                for n in extra.iter().filter_map(|&o| name_of(o)) {
                    if let Some(p) = worn.iter().find(|p| same_or_cull_twin(&n, &p.drawable)) {
                        let mut q = (*p).clone();
                        q.drawable = n;
                        // A part added outside the outfit keeps its cross-layer hides but not the outfit's own variant toggle.
                        q.hides.retain(|h| h.0 != pedlook::SELF_HIDE_LAYER);
                        q.hides_sub.retain(|h| h.0 != pedlook::SELF_HIDE_LAYER);
                        all.push(q);
                    }
                }
            }
        }
        let names: HashSet<String> = ix.entries.iter().filter(|e| e.rtype.as_deref() == Some("dr")).filter_map(|e| e.name.as_ref().map(|n| n.to_ascii_lowercase())).collect();
        let twins = pedlook::cull_twins(&all, |n| names.contains(n));
        for p in &all {
            if let Some(layer) = &p.layer {
                let insert = pedlook::is_skin_insert(&p.slot);
                let garment = !insert && !matches!(p.slot.as_str(), "body upper" | "body lower" | "head" | "eyes" | "teeth");
                let hides = p.hides.iter().filter(|h| h.0 != pedlook::SELF_HIDE_LAYER).map(|h| h.0.clone()).collect();
                layers.insert(twins.get(&p.drawable).unwrap_or(&p.drawable).clone(), PartLayer { layer: layer.clone(), insert, garment, hides });
            }
        }
        hide_parts = all;
        hide_twins = twins.clone();
        let twin_of = outfit::dedupe(ix.entries.iter().filter(|e| e.rtype.as_deref() == Some("dr")).filter_map(|e| {
            let n = e.name.as_ref()?.to_ascii_lowercase();
            twins.values().any(|t| *t == n).then_some((n, e))
        }));
        for off in offs.iter_mut() {
            let Some(t) = name_of(*off).and_then(|n| twins.get(&n)) else { continue };
            let Some(e) = twin_of.get(t) else { continue };
            for lp in look_parts.iter_mut().filter(|lp| lp.0 == *off) {
                lp.0 = e.off;
                lp.1.drawable = t.clone();
            }
            *off = e.off;
        }
    }
    let sel: Vec<&game_core::scan::Entry> = offs
        .iter()
        .filter_map(|o| match packparts::is_pack_key(*o) {
            true => packparts::loaded().and_then(|t| t.entries.iter().find(|e| e.off == *o)),
            false => ix.entries.iter().find(|e| e.off == *o),
        })
        .collect();
    // Without a body shape of the host's, an outfit is posed in its own preset.
    let body_shape = match (&job.body_shape, &look_preset) {
        (Some(s), _) => Some(s.clone()),
        (None, Some((tag, items))) => match bodyshape::outfit_preset(&ws.game, tag.as_deref(), items) {
            None => None,
            Some(Ok(c)) => Some(c.iter().filter(|(_, v)| *v != 0.0).map(|(n, v)| format!("{n}={v}")).collect::<Vec<_>>().join(",")).filter(|s| !s.is_empty()),
            Some(Err(_)) => None,
        },
        (None, None) => None,
    };
    std::fs::create_dir_all(&job.out)?;
    let glb = job.out.join("model.glb");
    let mut eo: ExportOptions = serde_json::from_value(json!({"out": job.out, "png": true, "dds": false, "raw": false, "force": true,
        "skip_embedded_textures": false, "body_shape": [], "head_skin": job.head_skin}))?;
    if let Some(spec) = body_shape.as_deref() {
        eo.body_shape = bodyshape::parse_spec(spec).map_err(|e| anyhow!(e))?;
    }
    for p in look_parts.iter().map(|(_, p)| p).chain(&hide_parts) {
        let key = hide_twins.get(&p.drawable).unwrap_or(&p.drawable);
        // A head's face, a body item's painted skin, or a non-preset MUV accessory's wardrobe textures (bracelets, jewellery).
        let skin_part = matches!(p.slot.as_str(), "head" | "body upper" | "body lower") || pedlook::is_skin_insert(&p.slot);
        if (skin_part || p.preset.is_none()) && !p.skins.is_empty() {
            let pairs: Vec<(u64, u64)> = p
                .skins
                .iter()
                .filter_map(|(a, n)| Some((u64::from_str_radix(a, 16).ok()?, u64::from_str_radix(n, 16).unwrap_or(0))))
                .filter(|&(a, _)| skin_part || !matches!(a, 0x2e67_9672_2388_9f9d | 0xd228_8f45_8ac8_c7e2))
                .collect();
            if !pairs.is_empty() {
                eo.part_skins.entry(key.clone()).or_insert(pairs);
            }
        }
        // Tattoos, makeup and body marks that the outfit bakes into the skin.
        if !p.decorations.is_empty() {
            eo.part_decorations.entry(key.to_ascii_lowercase()).or_insert_with(|| p.decorations.iter().filter_map(|n| u32::from_str_radix(n, 16).ok()).collect());
        }
        if (!p.decorations.is_empty() || !p.skin_overlays.is_empty()) && eo.skin_tone == 0 {
            if let Some(t) = p.skin_tone.as_deref().and_then(|t| u32::from_str_radix(t, 16).ok()) {
                eo.skin_tone = t;
            }
        }
        // As the viewer colours a part: its garment preset (with the preset's fabric) wins over the stored flat colour, else its tint palette.
        if p.preset_colours.iter().any(|c| c.is_some()) {
            eo.part_colours.entry(key.clone()).or_insert_with(|| p.preset_colours.clone());
            if let Some(h) = p.preset.as_deref().and_then(|h| u32::from_str_radix(h, 16).ok()) {
                eo.part_presets.entry(key.clone()).or_insert(h);
            }
        } else if let Some(c) = p.colour {
            eo.part_flat_colours.entry(key.clone()).or_insert([c[1], c[2], c[3]]);
        }
        if let Some((pal, t)) = p.tint.as_ref().and_then(|t| Some((u32::from_str_radix(&t.palette, 16).ok()?, t))) {
            eo.ped_tints.entry(key.clone()).or_insert((pal, t.rows));
        }
    }
    eo.part_layers = layers;
    let _ = pedtint::parse_spec; // the tint option of the decoder's command line is not used here
    let target_lods = eo.lod.resolve_levels(1);
    // Painted hair under-layers (scalp, brows, beard, body hair) and the retail skin overlays (areolae, freckles, moles, scars).
    let fallback_parts: Vec<pedlook::LookPart> = if !animal && look_outfit.is_empty() {
        pedlook::look(&ws.game, &a, &ix, &prefix).ok().and_then(|l| l.outfits.into_iter().next().map(|o| o.parts)).unwrap_or_default()
    } else {
        Vec::new()
    };
    let src_parts = if look_outfit.is_empty() { &fallback_parts } else { &look_outfit };
    if eo.skin_tone == 0 {
        if let Some(t) = src_parts.iter().find_map(|p| p.skin_tone.as_deref().and_then(|s| u32::from_str_radix(s, 16).ok())) {
            eo.skin_tone = t;
        }
    }
    let under_paints: Vec<hairtone::UnderPaint> = if !animal && src_parts.iter().any(|p| p.strands) {
        hairtone::Table::load_or_build(&ws).ok().map(|t| hairtone::under_paints_for_all_zones(src_parts, &t)).unwrap_or_default()
    } else {
        Vec::new()
    };
    let skin_overlay_layers: Vec<(u8, skinoverlay::OverlayLayer)> = if !animal && src_parts.iter().any(|p| !p.skin_overlays.is_empty()) {
        if let Ok(table) = skinoverlay::Table::load_or_build(&ws) {
            let mut seen = HashSet::new();
            let mut out = Vec::new();
            for (s, op) in src_parts.iter().flat_map(|p| &p.skin_overlays) {
                if *op <= 0.0 {
                    continue;
                }
                let Ok(h) = u32::from_str_radix(s, 16) else { continue };
                if seen.insert(h) {
                    for (z, mut l) in table.resolve(h) {
                        l.opacity *= *op;
                        out.push((z, l));
                    }
                }
            }
            out
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };
    let lod_level = *target_lods.first().unwrap_or(&0);
    let mut hidden: HashMap<String, (Vec<String>, Vec<String>)> = Default::default();
    for (i, p) in hide_parts.iter().enumerate() {
        let (own, self_masks) = pedlook::hidden_masks_for_lod(&hide_parts, i, lod_level);
        if !own.is_empty() || !self_masks.is_empty() {
            hidden.insert(hide_twins.get(&p.drawable).unwrap_or(&p.drawable).clone(), (own, self_masks));
        }
    }
    eo.part_hidden = hidden;
    // what the export hides, by part: kept in the report so that the result can be checked against the game's hide masks
    let hidden_report = json!(eo.part_hidden);
    let mut result = outfit::export_outfit_lod_complete(
        &a, Some(&ix), &sel, lod_level, &prefix, &glb, &eo, &[], false, false, None, &[], &under_paints, outfit::RigMode::Native, None, &skin_overlay_layers,
    )?;
    // The geometry stays as the decoder wrote it. Two additions (see model_post.rs): the tint masks that the export binds as colour textures are coloured through
    // the part's tint, and the garments that hide skin in the game's data are named in the scene's extras for the checks.
    let covering: HashSet<String> = eo.part_layers.iter().filter(|(_, layer)| layer.garment && !layer.hides.is_empty()).map(|(name, _)| name.clone()).collect();
    // OPENSIX_SKIP_POST: leave the model exactly as the decoder writes it, to measure what the additions change.
    if std::env::var_os("OPENSIX_SKIP_POST").is_none() {
        let masks = crate::model_post::bake_tint_masks(&glb, &job.game, &eo.ped_tints)?;
        crate::model_post::mark_covering_parts(&glb, &covering)?;
        result["post"] = json!({"tint_masks": masks});
    }
    result["covering_parts"] = json!(covering.iter().collect::<Vec<_>>());
    // The strand hair of the outfit, grown as the decoder grows it and written into the model as ribbons.
    if !animal && job.hair {
        let model = std::fs::read(&glb)?;
        match crate::hair_export::pieces(&ws, &a, &ix, &prefix, look.unwrap_or(0), &sel, &model, &result) {
            Ok((prims, rows)) => {
                // 0.00012 m is the half-width of a piece without a stored width: the median strand thickness of the game's tables is 0.24 mm.
                let (bytes, triangles) = crate::hair_export::add_ribbons(&model, &prims, 0.00012, 500_000)?;
                std::fs::write(&glb, bytes)?;
                result["hair"] = json!({"pieces": rows, "ribbon_triangles": triangles});
            }
            Err(error) => result["hair"] = json!({"error": format!("{error:#}")}),
        }
    }
    result["hidden_masks"] = hidden_report;
    result["parts"] = json!(sel.iter().filter_map(|e| e.name.clone()).collect::<Vec<_>>());
    result["look"] = json!(look);
    Ok(result)
}

// The triangles of a GLB: the sum of the index counts of its primitives.
pub fn glb_triangles(path: &std::path::Path) -> usize {
    let Ok(bytes) = std::fs::read(path) else { return 0 };
    if bytes.len() < 20 || &bytes[..4] != b"glTF" {
        return 0;
    }
    let length = u32::from_le_bytes(bytes[12..16].try_into().unwrap()) as usize;
    let Some(json) = bytes.get(20..20 + length).and_then(|slice| serde_json::from_slice::<Value>(slice).ok()) else { return 0 };
    let counts: Vec<usize> = json["accessors"].as_array().map(|list| list.iter().map(|a| a["count"].as_u64().unwrap_or(0) as usize).collect()).unwrap_or_default();
    json["meshes"].as_array().map_or(0, |meshes| {
        meshes.iter().flat_map(|m| m["primitives"].as_array().into_iter().flatten()).filter_map(|p| p["indices"].as_u64()).map(|i| counts.get(i as usize).copied().unwrap_or(0) / 3).sum()
    })
}
