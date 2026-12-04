// What OpenSix adds to the GLB that the decoder's outfit export writes. The geometry, the skin and the garments stay exactly as the decoder's code wrote them (they are the
// game's own meshes); nothing here moves a vertex. Each pass is measured by the independent checks of scripts/glb-verify.mjs.
//
// * `bake_tint_masks`: a ring, an earring or a piercing binds a tint mask as its colour texture (red and blue at the ends of their range, green the shade).
//   Shown as it is, it is a green, orange and blue glyph. The decoder colours a shade map through the item's palette row with `pedtint::bake_alpha`; the same
//   function colours the mask, through the part's tint (grey when the part has none).
// * `mark_covering_parts`: the garments that hide skin in the game's data (their hide masks) are written into the scene's extras, so that a check run on the
//   file alone knows which garments are cover (a necklace is not).
use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use game_core::pedtint;
use std::{collections::{HashMap, HashSet}, path::Path};

pub struct Glb {
    pub root: Value,
    pub bin: Vec<u8>,
}

pub fn read(path: &Path) -> Result<Glb> {
    let bytes = std::fs::read(path)?;
    ensure!(bytes.len() > 28 && &bytes[0..4] == b"glTF", "Invalid model");
    let json_length = u32::from_le_bytes(bytes[12..16].try_into()?) as usize;
    let json_end = 20 + json_length;
    let bin_length = u32::from_le_bytes(bytes[json_end..json_end + 4].try_into()?) as usize;
    Ok(Glb { root: serde_json::from_slice(&bytes[20..json_end])?, bin: bytes[json_end + 8..json_end + 8 + bin_length].to_vec() })
}

pub fn write(path: &Path, glb: &Glb) -> Result<()> {
    let mut root = glb.root.clone();
    let mut bin = glb.bin.clone();
    while bin.len() % 4 != 0 {
        bin.push(0);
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
    std::fs::write(path, out)?;
    Ok(())
}

// ----- covering garments -----
// Names the parts that hide skin in the game's data, in `scenes[0].extras.opensix.covering_parts`.
pub fn mark_covering_parts(path: &Path, covering: &HashSet<String>) -> Result<()> {
    let mut glb = read(path)?;
    let mut names: Vec<&String> = covering.iter().collect();
    names.sort();
    glb.root["scenes"][0]["extras"]["opensix"] = json!({"covering_parts": names});
    write(path, &glb)
}

// ----- tint masks -----
// The share of pixels that are not clear whose red and blue lie at the ends of their range: a tint mask, not a picture (a real colour texture varies).
pub fn is_tint_mask(rgba: &[u8]) -> bool {
    let (mut counted, mut ends) = (0usize, 0usize);
    for p in rgba.chunks_exact(4) {
        if p[3] < 16 { continue; }
        counted += 1;
        let end = |v: u8| v < 40 || v > 215;
        if end(p[0]) && end(p[2]) { ends += 1; }
    }
    counted > 0 && ends as f64 / counted as f64 >= 0.97
}

// A material whose colour texture the decoder baked from the garment's preset (its `extras.ped_tint.png`, a `fabric_<preset>_<hash>.png`) is a picture by
// construction, whatever its pixels are: a white or cream garment has red and blue at the top of their range, as a mask has, and so has its green. (Until the seam
// stitches were baked as the game addresses them, the wide bands kept such garments just under the share, by accident.) A raw mask, on a ring or an earring,
// has no such record. `no-raw-tint-mask-as-colour` in `scripts/glb-verify.mjs` follows the same rule.
fn is_baked_picture(material: &Value) -> bool {
    material["extras"]["ped_tint"]["png"].is_string()
}

// Colours every base-colour texture that is a tint mask through the tint of its part. `tints`: part name -> (palette hash, rows).
pub fn bake_tint_masks(path: &Path, game: &Path, tints: &HashMap<String, (u32, [u8; 3])>) -> Result<Vec<Value>> {
    let mut glb = read(path)?;
    let dir = path.parent().context("model folder")?;
    let palettes = pedtint::palettes(game);
    let materials = glb.root["materials"].as_array().cloned().unwrap_or_default();
    let mut report = Vec::new();
    let mut made: HashMap<String, usize> = HashMap::new();
    for (mi, material) in materials.iter().enumerate() {
        if is_baked_picture(material) { continue; }
        let Some(texture) = material["pbrMetallicRoughness"]["baseColorTexture"]["index"].as_u64() else { continue };
        let Some(source) = glb.root["textures"][texture as usize]["source"].as_u64() else { continue };
        let Some(uri) = glb.root["images"][source as usize]["uri"].as_str().map(|u| u.to_string()) else { continue };
        let file = dir.join(uri.replace("%20", " "));
        let Ok(image) = image::open(&file) else { continue };
        let image = image.to_rgba8();
        if !is_tint_mask(image.as_raw()) { continue; }
        let part = material["name"].as_str().unwrap_or("").split('/').next().unwrap_or("").to_string();
        let tint = tints.get(&part).copied();
        let row = tint.filter(|(_, rows)| rows[0] != 255).and_then(|(hash, rows)| palettes.as_ref().ok().and_then(|p| p.get(&hash)).map(|p| (p, rows[0], hash)));
        let stem = file.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let name = match row { Some((_, r, hash)) => format!("{stem}_tint_{hash:08x}_{r:02x}.png"), None => format!("{stem}_shade.png") };
        let keep_alpha = image.as_raw().chunks_exact(4).any(|p| p[3] < 250);
        let slot = match made.get(&name) {
            Some(&index) => index,
            None => {
                let baked = pedtint::bake_alpha(image.as_raw(), row.map(|(p, r, _)| (p, r)), keep_alpha);
                let target = file.with_file_name(&name);
                image::save_buffer(&target, &baked, image.width(), image.height(), image::ColorType::Rgba8)?;
                let relative = Path::new(&uri).with_file_name(&name).to_string_lossy().replace('\\', "/");
                let images = glb.root["images"].as_array_mut().context("images")?;
                images.push(json!({"uri": relative}));
                let image_index = images.len() - 1;
                let textures = glb.root["textures"].as_array_mut().context("textures")?;
                let mut entry = json!({"source": image_index});
                if let Some(sampler) = textures[texture as usize].get("sampler") { entry["sampler"] = sampler.clone(); }
                textures.push(entry);
                made.insert(name.clone(), textures.len() - 1);
                textures.len() - 1
            }
        };
        glb.root["materials"][mi]["pbrMetallicRoughness"]["baseColorTexture"]["index"] = json!(slot);
        report.push(json!({"material": material["name"], "mask": uri, "palette": row.map(|(_, _, h)| format!("{h:08x}")), "row": row.map(|(_, r, _)| r), "output": name,
            "applied": if row.is_some() { "base colour = the part's palette row 0 at the mask's green channel (pedtint::bake_alpha)" } else { "grey shade only: the part has no tint palette" }}));
    }
    if !report.is_empty() { write(path, &glb)?; }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_covering_parts_are_written_into_the_scene_extras_and_nothing_else_changes() {
        let dir = std::env::temp_dir().join(format!("opensix-cover-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = json!({"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": []}], "buffers": [{"byteLength": 4}]});
        let path = dir.join("model.glb");
        write(&path, &Glb { root, bin: vec![1, 2, 3, 4] }).unwrap();
        let covering: HashSet<String> = ["dress", "undies"].iter().map(|s| s.to_string()).collect();
        mark_covering_parts(&path, &covering).unwrap();
        let after = read(&path).unwrap();
        assert_eq!(after.root["scenes"][0]["extras"]["opensix"]["covering_parts"], json!(["dress", "undies"]));
        assert_eq!(after.bin, vec![1, 2, 3, 4], "the binary data is untouched");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_tint_mask_is_recognised_and_a_picture_is_not() {
        let mask: Vec<u8> = (0..64u32).flat_map(|i| [if i % 2 == 0 { 255 } else { 0 }, (i * 4) as u8, if i % 3 == 0 { 255 } else { 0 }, 255]).collect();
        assert!(is_tint_mask(&mask));
        let picture: Vec<u8> = (0..64u32).flat_map(|i| [120 + (i % 7) as u8, 90 + (i % 5) as u8, 100 + (i % 3) as u8, 255]).collect();
        assert!(!is_tint_mask(&picture));
    }

    #[test]
    fn a_garment_that_the_decoder_baked_is_a_picture_and_a_raw_ring_mask_is_not() {
        // Both textures are near white with red and blue above 215 on every pixel, which is what a mask looks like to `is_tint_mask`: a cream garment that the
        // decoder baked from its preset (it carries `ped_tint.png`) must be left alone, a ring texture without that record is coloured as before.
        let dir = std::env::temp_dir().join(format!("opensix-baked-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("textures")).unwrap();
        let cream: Vec<u8> = (0..64u32).flat_map(|i| [228 + (i % 4) as u8, 226 + (i % 3) as u8, 222 + (i % 5) as u8, 255]).collect();
        assert!(is_tint_mask(&cream), "a texture like this is what the classifier alone takes for a mask");
        image::save_buffer(dir.join("textures").join("fabric_89735f4c_d319d469.png"), &cream, 8, 8, image::ColorType::Rgba8).unwrap();
        image::save_buffer(dir.join("textures").join("ring.png"), &cream, 8, 8, image::ColorType::Rgba8).unwrap();
        let root = json!({"asset": {"version": "2.0"}, "images": [{"uri": "textures/fabric_89735f4c_d319d469.png"}, {"uri": "textures/ring.png"}], "textures": [{"source": 0}, {"source": 1}],
            "materials": [
                {"name": "tanktop/s", "extras": {"ped_tint": {"png": "textures/ttpf/fabric_89735f4c_d319d469.png", "preset": "89735f4c"}}, "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}},
                {"name": "ring/s", "pbrMetallicRoughness": {"baseColorTexture": {"index": 1}}}],
            "buffers": [{"byteLength": 4}]});
        let path = dir.join("model.glb");
        write(&path, &Glb { root, bin: vec![0; 4] }).unwrap();
        let report = bake_tint_masks(&path, Path::new("."), &HashMap::new()).unwrap();
        assert_eq!(report.len(), 1, "only the ring");
        assert_eq!(report[0]["material"], "ring/s");
        let after = read(&path).unwrap();
        assert_eq!(after.root["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["index"], 0, "the baked garment keeps its texture");
        assert_ne!(after.root["materials"][1]["pbrMetallicRoughness"]["baseColorTexture"]["index"], 1, "the ring is coloured");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_mask_texture_is_replaced_by_its_shade_in_grey_when_the_part_has_no_tint() {
        let dir = std::env::temp_dir().join(format!("opensix-mask-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("textures")).unwrap();
        let pixels: Vec<u8> = (0..16u32).flat_map(|i| [255, (i * 16) as u8, 0, 255]).collect();
        image::save_buffer(dir.join("textures").join("mask.png"), &pixels, 4, 4, image::ColorType::Rgba8).unwrap();
        let root = json!({"asset": {"version": "2.0"}, "images": [{"uri": "textures/mask.png"}], "textures": [{"source": 0}],
            "materials": [{"name": "ring/s", "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}], "buffers": [{"byteLength": 4}]});
        let path = dir.join("model.glb");
        write(&path, &Glb { root, bin: vec![0; 4] }).unwrap();
        let report = bake_tint_masks(&path, Path::new("."), &HashMap::new()).unwrap();
        assert_eq!(report.len(), 1);
        let after = read(&path).unwrap();
        assert_eq!(after.root["materials"][0]["pbrMetallicRoughness"]["baseColorTexture"]["index"], 1);
        assert_eq!(after.root["images"][1]["uri"], "textures/mask_shade.png");
        let baked = image::open(dir.join("textures").join("mask_shade.png")).unwrap().to_rgba8();
        assert_eq!(baked.get_pixel(1, 0).0, [16, 16, 16, 255], "the shade (green) becomes a grey, red and blue are gone");
        let _ = std::fs::remove_dir_all(dir);
    }
}
