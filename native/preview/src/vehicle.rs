// Vehicles as the game-data exporter library assembles them: the vehicle command of its command line (the decoder's command-line source, GPL-3.0-only) with the command line
// arguments replaced by the job's options. The model, its configurations, the parts fitted to each, the paint, the rims and tyres, the plate and the window tint are
// the decoder's; this file reads the options, runs the command and puts the model in the job folder. See third_party for where the code comes from.
use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use game_core::{export::{self, ExportOptions, LodSelection}, vehexport, vehicles};
use std::path::{Path, PathBuf};

// The vehicle data of the game (`vehicles.json`: model info, configurations, paint palettes), built once into the work folder.
fn data(workspace: &export::Workspace) -> Result<Value> {
    let file = workspace.work.join("vehicles").join("vehicles.json");
    if !file.is_file() {
        vehicles::build(workspace, &workspace.work)?;
    }
    serde_json::from_slice(&std::fs::read(&file).with_context(|| format!("read {}", file.display()))?).map_err(Into::into)
}

fn find<'a>(all: &'a Value, name: &str) -> Result<&'a Value> {
    let want = name.to_ascii_lowercase();
    all["vehicles"].as_array().into_iter().flatten().find(|v| v["model"].as_str().is_some_and(|model| model.eq_ignore_ascii_case(&want))).ok_or_else(|| anyhow!("no vehicle named {name}"))
}

// Every vehicle: its model name and how many configurations it has.
pub fn list(game: &Path, work: &Path) -> Result<Value> {
    let workspace = export::Workspace::new(game, work);
    let all = data(&workspace)?;
    let rows: Vec<Value> = all["vehicles"].as_array().into_iter().flatten().map(|v| json!({"model": v["model"], "configurations": v["configurations"].as_array().map_or(0, |c| c.len())})).collect();
    Ok(json!({"type": "vehicles", "vehicles": rows}))
}

// One vehicle's configurations (body colour, parts) and the parts that have models.
pub fn parts(game: &Path, work: &Path, name: &str) -> Result<Value> {
    let workspace = export::Workspace::new(game, work);
    let all = data(&workspace)?;
    let vehicle = find(&all, name)?;
    let archive = workspace.resolve("levels.rpf")?;
    let index = workspace.load_index(&archive)?;
    let configurations: Vec<Value> = vehicle["configurations"].as_array().into_iter().flatten().enumerate()
        .map(|(i, c)| json!({"config": i, "colour": c["colour"]["rgb"], "parts": c["parts"].as_array().map_or(0, |p| p.len())})).collect();
    Ok(json!({"type": "vehicleParts", "vehicle": name.to_ascii_lowercase(), "configurations": configurations, "parts": vehexport::list_parts(&index, vehicle),
        "lods": vehexport::vehicle_available_lods(&index, &name.to_ascii_lowercase())}))
}

pub struct Job {
    pub game: PathBuf,
    pub work: PathBuf,
    pub out: PathBuf,
    pub model: String,
    pub options: Value,
}

fn text(options: &Value, key: &str) -> Option<String> { options[key].as_str().filter(|value| !value.is_empty()).map(str::to_string) }
fn hex_parts(options: &Value, key: &str) -> Result<Vec<u32>> {
    options[key].as_array().into_iter().flatten().filter_map(Value::as_str)
        .map(|part| u32::from_str_radix(part.trim(), 16).map_err(|_| anyhow!("{part} is not a part name (8 hex digits)"))).collect()
}

// The vehicle with the parts of one configuration fitted, as one GLB in the job folder (`model.glb`, its textures beside it).
pub fn export(job: &Job) -> Result<Value> {
    let workspace = export::Workspace::new(&job.game, &job.work);
    let all = data(&workspace)?;
    let vehicle = find(&all, &job.model)?;
    let archive = workspace.resolve("levels.rpf")?;
    let index = workspace.load_index(&archive)?;
    let o = &job.options;
    let model = job.model.to_ascii_lowercase();
    std::fs::create_dir_all(&job.out)?;
    let mut export_options: ExportOptions = serde_json::from_value(json!({"out": job.out, "png": true, "dds": false, "raw": false, "force": true,
        "skip_embedded_textures": false, "body_shape": [], "head_skin": 0}))?;
    if let Some(paint) = text(o, "paint") {
        export_options.paint = Some(game_core::material::parse_paint(&paint).ok_or_else(|| anyhow!("paint wants RRGGBB or AARRGGBB hex, got {paint:?}"))?);
    }
    let level = match o["lod"].as_str() {
        Some(level) => LodSelection::parse(level).map_err(|e| anyhow!(e))?,
        None => LodSelection::Default,
    };
    let levels = match &level {
        LodSelection::All => bail!("choose one level of detail"),
        other => other.resolve_levels(1),
    };
    let level = *levels.first().context("level of detail")?;
    export_options.lod = LodSelection::Only(vec![level]);
    let configuration = o["config"].as_u64().unwrap_or(0) as usize;
    let catalog = game_core::vehplates::load_catalog_cached(&workspace).ok();
    // The licence plate: the default design unless another (or none) is asked for.
    let plate_query = text(o, "plate");
    let (plate, plate_label) = if plate_query.as_deref().is_some_and(|p| p.eq_ignore_ascii_case("none") || p.eq_ignore_ascii_case("off")) {
        (None, None)
    } else if let Some(catalog) = catalog.as_ref() {
        let chosen = match plate_query.as_deref() { Some(query) => catalog.find(query), None => catalog.default_plate() };
        match chosen {
            Some(design) => {
                let seed = game_core::meta7a::joaat(&model) ^ (configuration as u32).wrapping_mul(0x9e37_79b9);
                match game_core::vehplates::composite_plate(&workspace.game, design, text(o, "plate_text").as_deref(), seed) { Ok(plate) => (Some(plate), Some(design.label.clone())), Err(_) => (None, None) }
            }
            None => (None, None),
        }
    } else { (None, None) };
    let tint = text(o, "window_tint").and_then(|query| vehexport::resolve_window_tint(&query, catalog.as_ref()));
    let finish = match text(o, "finish") {
        Some(name) => Some(vehexport::PaintFinish::parse(&name).ok_or_else(|| anyhow!("unknown finish '{name}' (metallic, matte, chrome, gloss, stored, chameleon or satin)"))?),
        None => None,
    };
    let colour = |key: &str| -> Result<Option<_>> {
        match text(o, key) { Some(hex) => Ok(Some(game_core::material::parse_paint(&hex).ok_or_else(|| anyhow!("invalid {key} hex '{hex}'"))?)), None => Ok(None) }
    };
    let (rim, tyre, lamps) = (text(o, "rim"), text(o, "tyre"), text(o, "lamps"));
    let overrides = vehexport::VehicleExportOverrides {
        rim: rim.as_deref(),
        tyre: tyre.as_deref(),
        plate: plate.as_ref(),
        plate_label: plate_label.as_deref(),
        window_tint: tint.as_ref().map(|(_, rgba)| *rgba),
        window_tint_label: tint.as_ref().map(|(label, _)| label.as_str()),
        finish,
        paint2: colour("paint2")?,
        pearl: colour("pearl")?,
        pearl_amount: o["pearl_amount"].as_f64().map(|v| (v as f32).clamp(0.0, 1.0)),
        wear: o["wear"].as_f64().map(|v| (v as f32).clamp(0.0, 1.0)),
        lamps: lamps.as_deref(),
    };
    let target = job.out.join("model.glb");
    let wheels = !o["no_wheels"].as_bool().unwrap_or(false);
    let report = vehexport::export_vehicle_with(&archive, &index, vehicle, configuration, &hex_parts(o, "with")?, &hex_parts(o, "without")?, wheels, &[], &overrides, &target, &export_options)
        .map_err(|e| anyhow!("{e:#}"))?;
    Ok(report)
}
