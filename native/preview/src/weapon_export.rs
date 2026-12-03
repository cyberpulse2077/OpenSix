// Weapons the way the decoder exports them (`weapon`), from the decoder's own indexes (see game_work.rs). The bodies of `list`, `parts` and `export` are the
// `weapon` command of the decoder's command line (the decoder's command-line source, GPL-3.0-only) with its command line arguments replaced by `Job`: the weapon
// catalog, the parts and attachments that fit each slot, the retail presets, the layered-material finishes and the model are all the decoder's.
use anyhow::{anyhow, bail, Result};
use serde_json::{json, Value};
use game_core::{export::{self, ExportOptions}, matlib, weapon::WeaponCatalog, weaponexport};
use std::path::{Path, PathBuf};

pub struct Job {
    pub game: PathBuf,
    pub work: PathBuf,
    // A weapon model name (`w_ar_adb_01`), its hash or a unique part of its name.
    pub query: String,
    pub out: PathBuf,
    // A retail preset: its index in the list of the weapon, an 8-digit hash or a unique prefix.
    pub preset: Option<String>,
    // Parts or attachments to fit (a part in an occupied slot replaces that slot's part) and parts or slots to leave out.
    pub with: Vec<String>,
    pub without: Vec<String>,
    // Finish overrides `<slot>=<preset hash>`.
    pub finish: Vec<String>,
    // 0: `_hi` LOD 0, 1: `_mid` LOD 0, 2: `_mid` LOD 1, 3: base.
    pub lod: usize,
}

// `weapon --list`: every weapon with its LODs, parts and presets.
pub fn list(game: &Path, work: &Path) -> Result<Value> {
    let ws = export::Workspace::new(game, work);
    let a = ws.resolve("data")?;
    let ix = ws.load_index(&a)?;
    let catalog = WeaponCatalog::load_or_build(&ws);
    Ok(json!({"type": "gameWeapons", "archive": a.id, "result": weaponexport::list_weapons(&ix, catalog.as_ref())}))
}

// `weapon <name> --list`: the parts, attachments, finishes and retail presets of one weapon.
pub fn parts(game: &Path, work: &Path, query: &str) -> Result<Value> {
    let ws = export::Workspace::new(game, work);
    let a = ws.resolve("data")?;
    let ix = ws.load_index(&a)?;
    let catalog = WeaponCatalog::load_or_build(&ws);
    let presets = matlib::Index::load_or_build(&ws).ok();
    Ok(json!({"type": "gameWeaponParts", "archive": a.id, "result": weaponexport::list_weapon(&ix, query, catalog.as_ref(), presets.as_ref())?}))
}

// `weapon <name> -o model.glb`: the weapon with its fitted parts as one GLB in the job folder.
pub fn export(job: &Job) -> Result<Value> {
    let ws = export::Workspace::new(&job.game, &job.work);
    let a = ws.resolve("data")?;
    let ix = ws.load_index(&a)?;
    let catalog = WeaponCatalog::load_or_build(&ws);
    let presets = matlib::Index::load_or_build(&ws).ok();
    let finishes: Vec<(String, String)> = job.finish.iter().map(|spec| weaponexport::parse_finish_override(spec)).collect::<Result<_>>()?;
    std::fs::create_dir_all(&job.out)?;
    let eo: ExportOptions = serde_json::from_value(json!({"out": job.out, "png": true, "dds": false, "raw": false, "force": true,
        "skip_embedded_textures": false, "body_shape": [], "head_skin": 0}))?;
    let options = weaponexport::WeaponExportOptions { preset: job.preset.as_deref(), with: &job.with, without: &job.without, finishes: &finishes, lod: job.lod };
    let report = weaponexport::export_weapon(&a, &ix, &job.query, &job.out.join("model.glb"), catalog.as_ref(), presets.as_ref(), &options, &eo).map_err(|e| anyhow!("{e:#}"))?;
    // Some weapons are drawables with no faces in the game's data (`w_me_golfclub_01`: four vertices and no triangles at every level of detail). The decoder writes them as a
    // GLB with no mesh, which is not a valid glTF file; say so instead of handing it on.
    if crate::outfit_export::glb_triangles(&job.out.join("model.glb")) == 0 {
        let vertices: u64 = report["pieces"].as_array().into_iter().flatten().filter_map(|piece| piece["vertices"].as_u64()).sum();
        bail!("{} has no triangles in the game's data: the decoder decodes its drawable with {vertices} vertices and no faces at level of detail {}", job.query, job.lod);
    }
    Ok(report)
}
