// Interiors the way the decoder exports them (`interior-export`), from the decoder's own index of `levels.rpf` (see game_work.rs). `catalog` and `export` are the
// `interior-export` command of the decoder's command line (the decoder's command-line source, GPL-3.0-only) with its command line arguments replaced by the job's
// options: which interiors exist, their rooms and optional entity sets, the shell and every placed prop with its transform, the textures, the lights, the
// portals, the collision and the reflection probes are all the decoder's.
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use game_core::{
    export::{self, LodSelection},
    interior_export::{self, InteriorExportOptions},
};
use std::path::Path;

fn archive_id() -> &'static str { "levels.rpf" }

// `interior-export --list [--filter ..]`: the interiors of `levels.rpf` with their rooms and entity sets.
pub fn catalog(game: &Path, work: &Path, filter: Option<&str>) -> Result<Value> {
    let ws = export::Workspace::new(game, work);
    let a = ws.resolve(archive_id())?;
    let ix = ws.load_index(&a)?;
    let names = export::model_names(&ws);
    let entries: Vec<&game_core::scan::Entry> = ix.entries.iter().collect();
    let catalog = interior_export::scan_catalog(&ws, &a, &entries, &names, None);
    let matched = interior_export::filter_catalog(&catalog, filter);
    Ok(json!({"type": "gameInteriors", "archive": a.id, "total_interiors": catalog.len(), "matched": matched.len(), "interiors": matched}))
}

fn flag(options: &Value, key: &str) -> bool { options[key].as_bool().unwrap_or(false) }
fn list(options: &Value, key: &str) -> Vec<String> {
    options[key].as_array().map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

// `interior-export <query> -o <dir>`: the interior as one GLB. The decoder writes `<out>/interiors/<slug>/<slug>.glb` with its textures and `scene.json`
// beside it; the worker moves that folder's contents up into the job folder, the GLB as `model.glb`, so that the host finds and serves it like any model.
pub fn export(game: &Path, work: &Path, query: &str, out: &Path, options: &Value) -> Result<Value> {
    let ws = export::Workspace::new(game, work);
    let a = ws.resolve(archive_id())?;
    let ix = ws.load_index(&a)?;
    let staging = out.join("game-interior");
    let lod = match options["lod"].as_str() {
        Some(text) => LodSelection::parse(text).map_err(|e| anyhow!(e))?,
        None => LodSelection::Default,
    };
    let opts = InteriorExportOptions {
        out: staging.clone(),
        rooms: list(options, "rooms"),
        entity_sets: list(options, "entity_sets"),
        all_entity_sets: flag(options, "all_entity_sets"),
        include_proxies: flag(options, "include_proxies"),
        world: flag(options, "world"),
        instance: options["instance"].as_u64().unwrap_or(0) as usize,
        obj: false,
        no_textures: flag(options, "no_textures"),
        include_lights: !flag(options, "no_lights"),
        include_portals: flag(options, "portals"),
        include_collision: flag(options, "collision"),
        collision_id: options["collision_id"].as_str().map(str::to_string),
        include_probes: flag(options, "probes"),
        lod,
    };
    let result = interior_export::export_interior(&ws, &a, &ix, query, &opts)?;
    let folder = staging.join("interiors").join(&result.slug);
    for entry in std::fs::read_dir(&folder)? {
        let entry = entry?;
        let name = entry.file_name();
        let target = if name.to_string_lossy() == format!("{}.glb", result.slug) { out.join("model.glb") } else { out.join(&name) };
        std::fs::rename(entry.path(), target)?;
    }
    // The decoder shares the textures of all interiors in `<out>/textures`, and the GLB names them `../../textures/ttpf/<id>.png` from its own folder. In the job folder they
    // sit beside the model, so the paths lose the two levels (the host embeds images that lie inside the job folder). Only the paths in the container change.
    let shared = staging.join("textures");
    if shared.is_dir() {
        merge(&shared, &out.join("textures"))?;
        let path = out.join("model.glb");
        let mut glb = crate::model_post::read(&path)?;
        let mut changed = 0;
        for image in glb.root["images"].as_array_mut().into_iter().flatten() {
            if let Some(uri) = image["uri"].as_str().and_then(|uri| uri.strip_prefix("../../")).map(str::to_string) {
                image["uri"] = json!(uri);
                changed += 1;
            }
        }
        if changed > 0 {
            crate::model_post::write(&path, &glb)?;
        }
    }
    std::fs::remove_dir_all(&staging)?;
    let mut value = serde_json::to_value(&result)?;
    value["glb_file"] = json!("model.glb");
    Ok(value)
}

// Moves the files of `from` into `to` (created when it is missing), folder by folder.
fn merge(from: &Path, to: &Path) -> Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            merge(&entry.path(), &target)?;
        } else {
            std::fs::rename(entry.path(), target)?;
        }
    }
    Ok(())
}
