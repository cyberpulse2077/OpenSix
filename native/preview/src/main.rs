use anyhow::{anyhow, bail, ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use game_core::{
    anim, audio, bounds, classify::Kind, drawable, export::{self, ExportOptions, ExportedItem},
    game::ArchiveInfo, gltf, outfit, resource::Resource, scan::Entry, texture,
};
use std::{env, fs, io::Cursor, path::{Path, PathBuf}};

mod animation;
mod derive;
mod rbf;
mod hair_export;
mod interior_export;
mod outfit_export;
mod model_post;
mod weapon_export;
mod vehicle;
mod game_work;
// Adapted from a third-party decoder (see third_party): they keep its parameter tables and helpers whole, of which the preview uses some.
#[allow(dead_code)]
mod fabric;
mod face;
#[allow(dead_code)]
mod facegraph;
mod hair;
#[allow(dead_code)]
mod hairgen;
mod inspect;
#[allow(dead_code)]
mod matlib;
// The newer groom reader of the decoder (the pinned core's `groom` is still used by the groom tools).
#[allow(dead_code)]
mod strands;
mod tools;
mod movie;

#[derive(Deserialize)]
struct Request {
    kind: String,
    archive: PathBuf,
    name: String,
    system_size: Option<usize>,
    index: Option<usize>,
    detail: Option<usize>,
    clip_index: Option<usize>,
    appearance: Option<Appearance>,
    #[serde(default)]
    parts: Vec<AssemblyPart>,
    // The shared ped skeletons (the `ambient_malebody` and `ambient_femalebody` fragments of packs.rpf), which ped clothing
    // is skinned to. The host supplies them as files, because the worker has no index of packs.rpf.
    #[serde(default)]
    skeletons: Vec<SkeletonFile>,
    // `garmentLibrary`: the GarmentPreset ids (hex) to take out of the clothing material library (the entry), and the file of the
    // parameter defaults (a small PSO of data.rpf) beside it.
    #[serde(default)]
    presets: Vec<String>,
    #[serde(default)]
    defaults: Option<String>,
    // `model`: the file (in the job folder) that `garmentLibrary` wrote, with the presets of the garments being assembled.
    #[serde(default)]
    fabrics: Option<String>,
    // `model`: strand grooms (hair, brows, lashes, beards) to add to an assembled character, as files of the job folder.
    #[serde(default)]
    hair: Vec<hair::HairPiece>,
    // `gameStatus`, `gameLook`, `gameOutfit`: the game folder, the work folder (its indexes), the character, the outfit of its list, the exact
    // drawable names that replace the outfit's parts, the face variant and a body shape.
    #[serde(default)]
    game: Option<PathBuf>,
    #[serde(default)]
    work: Option<PathBuf>,
    #[serde(default)]
    character: Option<String>,
    #[serde(default)]
    look: Option<usize>,
    #[serde(default)]
    part_names: Vec<String>,
    #[serde(default)]
    head_skin: Option<usize>,
    #[serde(default)]
    shape: Option<String>,
    // `model`: the face network of the main drawable, when it is a head.
    #[serde(default)]
    face: Option<face::FaceFiles>,
    // `gameWeapon*`, `gameInterior*`: what the job is asked for (weapon_export.rs, interior_export.rs), as the host sends it.
    #[serde(default)]
    options: Value,
}


#[derive(Deserialize)]
struct SkeletonFile {
    female: bool,
    system_size: usize,
    file: String,
}

#[derive(Deserialize)]
struct AssemblyPart {
    archive: PathBuf,
    name: String,
    system_size: usize,
    index: Option<usize>,
    detail: Option<usize>,
    wheel_scale: Option<[f32; 2]>,
    appearance: Option<Appearance>,
    // The face network of a head part (files of the job folder).
    #[serde(default)]
    face: Option<face::FaceFiles>,
}

#[derive(Deserialize)]
struct Appearance {
    albedo: String,
    normal: String,
    extra: String,
    palette: String,
    // The garment's layered-material preset (GarmentPreset, hex), whose colours and fabric tiles colour the garment.
    #[serde(default)]
    preset: Option<String>,
}

struct DrawableAsset {
    title: String,
    label: Option<String>,
    groups: Vec<gltf::NodeGroup>,
    materials: Vec<gltf::Material>,
    joints: Vec<gltf::Joint>,
    members: Vec<String>,
    lods: Vec<usize>,
    lod: usize,
    warnings: Vec<String>,
}

fn decode_drawable(archive_path: &Path, name: &str, index: Option<usize>, detail: Option<usize>,
    resource: &Resource, out: &Path) -> Result<DrawableAsset> {
    let mut info = drawable::describe(resource);
    let fragments = drawable::fragment_members(resource, &info);
    let members: Vec<String> = if fragments.is_empty() { info.members.clone() } else {
        fragments.iter().map(|(index, _)| if *index==0 { "Main drawable".into() } else { format!("Fragment child {index}") }).collect()
    };
    let member = index.map(|index| members.get(index).context("Drawable member is missing")).transpose()?;
    if let Some(index) = index {
        if let Some((_,root)) = fragments.get(index) {
            drawable::select_fragment(resource, &mut info, *root)?;
        } else if let Some(name) = member {
            drawable::select_member(resource, &mut info, name)?;
        }
    }
    ensure!(!info.geometries.is_empty(), "This drawable has no triangle geometry");
    let mut item = ExportedItem {
        id: name.into(), archive: archive_path.display().to_string(), kind: "resource".into(),
        rtype: Some("dr".into()), name: info.name.clone(), status: "ok".into(), files: vec![],
        error: None, warnings: vec![],
    };
    let archive = ArchiveInfo {
        id: archive_path.file_name().context("Archive name missing")?.to_string_lossy().into(),
        path: archive_path.into(), size: 0, container: "rpf9".into(),
    };
    let entry = Entry {
        id: name.into(), off: 0, csize: 0, usize: (resource.sys.len()+resource.gfx.len()) as u64,
        streams: vec![], kind: Kind::Resource, sub: "model".into(), ext: "glb".into(),
        name: info.name.clone(), rtype: Some("dr".into()), members: members.clone(),
    };
    // Every other option keeps its default (the options deserialize with defaults).
    let options: ExportOptions = serde_json::from_value(json!({"out":out,"png":true,"dds":false,"raw":false,"force":true,
        "skip_embedded_textures":false,"body_shape":[]}))?;
    let built = export::build_drawable(&archive, &entry, resource, &info, out, member.is_some(), &options, &mut item);
    let mut groups = built.lod_groups;
    if groups.is_empty() { groups.push(Vec::new()); }
    groups[0].extend(built.part_groups);
    let lods = groups.iter().enumerate()
        .filter(|(_, groups)| groups.iter().any(|group| group.prims.iter().any(|p| !p.indices.is_empty())))
        .map(|(index, _)| index).collect::<Vec<_>>();
    let lod = detail.or_else(|| lods.first().copied()).context("No drawable LOD has triangles")?;
    ensure!(lods.contains(&lod), "Drawable LOD is missing");
    let title = info.name.clone().unwrap_or_else(|| name.into());
    Ok(DrawableAsset {title,label:info.name,groups:std::mem::take(&mut groups[lod]),
        materials:built.materials,joints:built.joints,members,lods,lod,warnings:item.warnings})
}

fn install_skeletons(req: &Request, out: &Path) -> Result<()> {
    for skeleton in &req.skeletons {
        ensure!(skeleton.file.starts_with("part-") && skeleton.file.ends_with(".bin") && !skeleton.file.contains(['/', '\\']),
            "Invalid shared skeleton file");
        let resource = split_resource(fs::read(out.join(&skeleton.file))?, skeleton.system_size)?;
        // A fragment without a usable skeleton leaves the clothing bound to its own bones, as before.
        game_core::pedskel::install(skeleton.female, &resource);
    }
    Ok(())
}

fn model(req: &Request, resource: &Resource, out: &Path) -> Result<Value> {
    install_skeletons(req, out)?;
    let mut asset=decode_drawable(&req.archive,&req.name,req.index,req.detail,resource,out)?;
    // The preset colours of the garments (see `apply_fabric`): the library holds only the presets of this outfit.
    let library=match &req.fabrics {
        Some(file) => {
            ensure!(file.starts_with("fabrics") && file.ends_with(".json") && !file.contains(['/', '\\']), "Invalid fabric library file");
            // A library that cannot be read leaves the garments as they were, with a note.
            match serde_json::from_slice::<matlib::Library>(&fs::read(out.join(file))?) {
                Ok(library) => Some(library),
                Err(error) => { asset.warnings.push(format!("The garment fabric library could not be read: {error}")); None }
            }
        }
        None => None,
    };
    let mut fabric_reports: Vec<Value>=Vec::new();
    // Expression shape keys: (index of the group set the head joins, its keys).
    let mut face_sets: Vec<(usize, Vec<face::MorphSet>)>=Vec::new();
    let mut face_report: Vec<Value>=Vec::new();
    if let Some(files)=&req.face {
        match face_net(files,out) {
            Ok(net) => { let sets=face::targets(resource,&asset.groups,&net); face_report.push(json!({"name":asset.title,"keys":sets.iter().map(|set| set.targets.len()).max().unwrap_or(0)})); face_sets.push((0,sets)); }
            Err(error) => face_report.push(json!({"name":asset.title,"status":format!("{error:#}")})),
        }
    }
    if let Some(appearance)=&req.appearance { apply_appearance(&mut asset,&req.archive,appearance,out,library.is_some())?; }
    if let (Some(appearance),Some(library))=(&req.appearance,&library) {
        if let Some(preset)=&appearance.preset { fabric_reports.extend(apply_fabric(&mut asset,&req.archive,preset,library,out)); }
    }
    let DrawableAsset {title,label,mut groups,mut materials,mut joints,members,lods,lod,mut warnings} =
        asset;
    let file = "model.glb";
    let mut assembled = Vec::new();
    let mut group_offsets: Vec<usize>=vec![0];
    if !req.parts.is_empty() {
        let mounts: Vec<_> = joints.iter().enumerate().filter(|(_,joint)| export::is_wheel_mount(&joint.name))
            .map(|(index,joint)|(index,joint.name.clone(),[joint.bind[12],joint.bind[13],joint.bind[14]])).collect();
        let mut group_sets = vec![std::mem::take(&mut groups)];
        let mut skeletons = vec![std::mem::take(&mut joints)];
        for (position, part) in req.parts.iter().enumerate() {
            let data=split_resource(fs::read(out.join(format!("part-{position}.bin")))?,part.system_size)?;
            let mut decoded=decode_drawable(&part.archive,&part.name,part.index,part.detail,&data,out)
                .with_context(|| format!("Could not decode assembly part {}",part.name))?;
            if let Some(appearance)=&part.appearance {
                apply_appearance(&mut decoded,&part.archive,appearance,out,library.is_some())?;
                if let (Some(preset),Some(library))=(&appearance.preset,&library) {
                    fabric_reports.extend(apply_fabric(&mut decoded,&part.archive,preset,library,out));
                }
            }
            if let Some(files)=&part.face {
                match face_net(files,out) {
                    Ok(net) => { let sets=face::targets(&data,&decoded.groups,&net); face_report.push(json!({"name":decoded.title,"keys":sets.iter().map(|set| set.targets.len()).max().unwrap_or(0)})); face_sets.push((group_sets.len(),sets)); }
                    Err(error) => face_report.push(json!({"name":decoded.title,"status":format!("{error:#}")})),
                }
            }
            let material_start=materials.len();
            for geometry in decoded.groups.iter_mut().flat_map(|group| &mut group.prims) {
                geometry.material=geometry.material.map(|i|i+material_start);
            }
            for group in &mut decoded.groups { group.name=format!("{}/{}",decoded.title,group.name); }
            if let Some(scales) = part.wheel_scale {
                ensure!(!mounts.is_empty(), "The vehicle body has no recognized wheel mounts");
                ensure!(decoded.joints.is_empty(), "Wheel meshes must be unrigged");
                ensure!(scales.iter().all(|scale| scale.is_finite() && (0.01..=10.0).contains(scale)),
                    "Enter front and rear wheel scales between 0.01 and 10");
                let part_prims: Vec<_>=decoded.groups.iter().flat_map(|group| &group.prims).collect();
                let mut placements=Vec::with_capacity(mounts.len());
                for (joint,name,translation) in &mounts {
                    let slot=&name.to_ascii_lowercase()[6..];
                    let scale=scales[usize::from(!slot.starts_with("lf") && !slot.starts_with("rf"))];
                    let mirror=slot.starts_with('r');
                    let prims=part_prims.iter().map(|geometry| mount_wheel(geometry,name,*joint as u16,*translation,scale,mirror)).collect();
                    placements.push(gltf::NodeGroup{name:format!("{name}/{}",decoded.title),prims});
                }
                group_sets[0].extend(placements);
            } else {
                group_sets.push(decoded.groups);
                skeletons.push(decoded.joints);
            }
            warnings.extend(decoded.warnings);
            materials.extend(decoded.materials);
            assembled.push(decoded.title);
        }
        ensure!(skeletons.iter().map(Vec::len).sum::<usize>()<u16::MAX as usize,"Assembly has too many bones");
        let (merged,maps)=outfit::merge_skeletons(&skeletons);
        for (set,map) in group_sets.iter_mut().zip(&maps) {
            for primitive in set.iter_mut().flat_map(|group| &mut group.prims) {
                outfit::remap_joints(primitive,map);
            }
        }
        joints=merged;
        group_offsets=group_sets.iter().scan(0,|total,set| { let at=*total; *total+=set.len(); Some(at) }).collect();
        groups=group_sets.into_iter().flatten().collect();
    }
    // The strand hair, brows, lashes and beards: display ribbons along the grooms, attached to the head bone.
    let mut hair_report: Vec<Value>=Vec::new();
    if !req.hair.is_empty() {
        match joints.iter().position(|joint| joint.name.eq_ignore_ascii_case("SKEL_Head")) {
            Some(head) => {
                let (made, report) = hair::groups(&req.hair, out, &joints, head as u16, materials.len());
                for (group, material) in made { groups.push(group); materials.push(material); }
                hair_report.extend(report);
            }
            None => hair_report.push(json!({"status":"the skeleton has no head bone to attach the hair to"})),
        }
    }
    let triangles: usize = groups.iter().flat_map(|group| &group.prims).map(|p| p.indices.len()/3).sum();
    let texture_trace: Vec<_> = materials.iter().map(|material| json!({
        "name":material.name,"details":material.extras
    })).collect();
    let mut animations = Vec::new();
    let mut animation_report = Value::Null;
    if let Some(index) = req.clip_index {
        ensure!(!joints.is_empty(), "This drawable has no skeleton for the selected clip");
        let clip_bytes = fs::read(out.join("clip.bin"))?;
        let dictionary = anim::ClipDictionary::parse(&clip_bytes)?;
        let clip = dictionary.clips.get(index).context("Animation clip is missing")?;
        ensure!(clip.kind == 1, "This clip type has no decoded bone animation");
        let (channels, coverage) = outfit::clip_channels(&dictionary, clip, &joints);
        ensure!(!channels.is_empty(), "The clip and drawable have no compatible animated bones");
        animation_report = json!({"name":clip.short_name(), "coverage":coverage});
        animations.push(gltf::Animation { name:clip.short_name().into(), channels, morph_channels:Vec::new() });
    }
    let options = gltf::GlbOptions { animations:&animations, ..Default::default() };
    let glb = gltf::mesh_glb_with(&title,&groups,&materials,&joints,
        json!({"lod":lod,"animation":animation_report,"parts":assembled}),&options);
    // Add the expression shape keys of the heads as morph targets.
    let glb={
        let indices=face::mesh_indices(&groups);
        let mut pairs: Vec<(usize,&face::MorphSet)>=Vec::new();
        for (set_index,sets) in &face_sets {
            let offset=group_offsets.get(*set_index).copied().unwrap_or(0);
            for set in sets {
                if let Some(Some(mesh))=indices.get(offset+set.group).and_then(|group| group.get(set.prim)) { pairs.push((*mesh,set)); }
            }
        }
        if pairs.is_empty() { glb } else {
            match face::add_morphs(&glb,&pairs) {
                Ok(with) => with,
                Err(error) => { warnings.push(format!("The expression shape keys could not be added: {error:#}")); glb }
            }
        }
    };
    fs::write(out.join(file),glb)?;
    Ok(json!({"type":"model","file":file,"name":title,"items":members,"lods":lods,"detail":lod,
        "index":req.index,"triangles":triangles,"warnings":warnings,"embeddedLabel":label,
        "materials":texture_trace,"animation":animation_report,"parts":assembled,"fabrics":fabric_reports,"hair":hair_report,"face":face_report,
        "wheelMounts":joints.iter().filter(|joint|export::is_wheel_mount(&joint.name)).map(|joint| &joint.name).collect::<Vec<_>>() }))
}

// The face network of a head from its two files of the job folder.
fn face_net(files: &face::FaceFiles, out: &Path) -> Result<std::sync::Arc<facegraph::FaceNet>> {
    for file in [&files.graph,&files.constants] {
        ensure!(file.starts_with("face-") && file.ends_with(".bin") && !file.contains(['/', '\\']),"Invalid face file");
    }
    let graph=split_resource(fs::read(out.join(&files.graph))?,files.graph_system)?;
    let constants=split_resource(fs::read(out.join(&files.constants))?,files.constants_system)?;
    face::net(&graph,&constants)
}

fn apply_appearance(asset: &mut DrawableAsset, path: &Path, appearance: &Appearance, output: &Path, fabric_ready: bool) -> Result<()> {
    let albedo=u64::from_str_radix(&appearance.albedo,16)?;
    let normal=u64::from_str_radix(&appearance.normal,16)?;
    if appearance.extra!="0000000000000000" || appearance.palette!="00000000" {
        asset.warnings.push(format!("{}: extra wardrobe and palette slots are listed in the kit",asset.title));
    }
    if albedo==0 && normal==0 { return Ok(()); }
    let used: std::collections::BTreeSet<_>=asset.groups.iter().flat_map(|group| &group.prims)
        .filter(|primitive| !primitive.uvs.is_empty()).filter_map(|primitive| primitive.material).collect();
    let primary: Vec<_>=used.iter().copied().filter(|&index| asset.materials[index].extras["textures"]
        .as_array().is_some_and(|textures|textures.iter().any(|item|item["param_hash"]=="c8e8c282"))).collect();
    let index=match primary.as_slice() {
        [index] => Some(*index),
        [] if used.len()==1 => used.first().copied(),
        _ => None,
    };
    let Some(index)=index else {
        asset.warnings.push(format!("{}: no unique wardrobe material with UV coordinates",asset.title));
        return Ok(());
    };
    let archive=ArchiveInfo{id:String::new(),path:path.into(),size:0,container:"rpf9".into()};
    let pools=game_core::ttpf::global(&export::game_root(&archive));
    let destination=output.join("textures").join("ttpf");
    let material=&mut asset.materials[index];
    // A clothing shader (`ped_standard_muv*`) binds no colour texture: its colour is the garment's layered-material preset, so the
    // item's albedo names a slot that the shader does not have. The preset colours the garment instead (see `apply_fabric`).
    let shader=material.extras["shader_name_hash"].as_str().unwrap_or_default();
    let by_preset=fabric_ready && appearance.preset.is_some() && fabric::is_muv_shader(shader);
    for (key,field) in [(albedo,"albedo"),(normal,"normal")] {
        if key==0 {continue;}
        if by_preset && field=="albedo" {
            material.extras["wardrobe"]["albedo_unused"]=json!({"key":format!("{key:016x}"),"note":"the clothing shader has no colour texture slot; the garment preset colours it"});
            continue;
        }
        let entry=pools.get(key).and_then(|(store,texture)| {
            game_core::ttpf::write_png(store,texture,&destination,false).ok().map(|(image,_)|(image,store.label()))
        });
        let Some((image,store))=entry else {
            asset.warnings.push(format!("{}: wardrobe {field} {key:016x} is unavailable",asset.title));
            continue;
        };
        let uri=image.strip_prefix(output)?.to_string_lossy().replace('\\',"/");
        if field=="albedo" { material.base_color_uri=Some(uri.clone()); }
        else { material.normal_uri=Some(uri.clone()); }
        material.extras["wardrobe"][field]=json!({"key":format!("{key:016x}"),"store":store,"png":uri});
    }
    Ok(())
}

// The clothing material library of data.rpf (a PSO with root struct 8419ab01, the entry) reduced to the presets that an outfit wears:
// each preset, the base materials and tiles it names, and the parameter defaults (the PSO named by `defaults`). Written as
// `fabrics.json`, which `model` reads back. The report lists the base colour of every sub-material of each preset.
fn garment_library(req: &Request, data: &[u8], out: &Path) -> Result<Value> {
    let pso=game_core::pso::parse(data).filter(|pso| pso.structs.contains_key(&matlib::ROOT)).context("This is not a layered-material library")?;
    let full=matlib::Library::from_meta(&pso.meta());
    ensure!(!full.presets.is_empty(),"The library holds no presets");
    let mut part=matlib::Library::default();
    if let Some(file)=&req.defaults {
        ensure!(file.starts_with("defaults") && file.ends_with(".bin") && !file.contains(['/', '\\']),"Invalid defaults file");
        let bytes=fs::read(out.join(file))?;
        let defaults=game_core::pso::parse(&bytes).filter(|pso| pso.structs.contains_key(&matlib::DEFAULTS_ROOT)).context("This is not a parameter defaults file")?;
        let meta=defaults.meta();
        let root=meta.objects(matlib::DEFAULTS_ROOT).into_iter().next().and_then(|at| meta.object(matlib::DEFAULTS_ROOT,at,0)).context("The defaults file has no root")?;
        part.defaults=matlib::Defaults::from_root(&root);
    }
    let mut report=Vec::new();
    for hex in &req.presets {
        let id=u32::from_str_radix(hex,16).with_context(|| format!("Invalid preset {hex}"))?;
        let Some(preset)=full.presets.get(&id) else { report.push(json!({"preset":hex,"found":false})); continue };
        part.presets.insert(id,preset.clone());
        let mut tiles=Vec::new();
        for base in preset.bases.iter().copied().filter(|&base| base!=0) {
            if let Some(record)=full.base.get(&base) { part.base.insert(base,record.clone()); tiles.push(record.tiles[0]); }
        }
        tiles.extend(preset.tiles.iter().copied());
        for tile in tiles.into_iter().filter(|&tile| tile!=0) {
            if let Some(record)=full.tiles.get(&tile) { part.tiles.insert(tile,record.clone()); }
        }
        let colours=(0..8).map(|sub| part.colour(id,sub,0).map(|c| json!(c))).collect::<Vec<_>>();
        report.push(json!({"preset":hex,"found":true,"colours":colours}));
    }
    fs::write(out.join("fabrics.json"),serde_json::to_vec(&part)?)?;
    Ok(json!({"type":"garmentLibrary","file":"fabrics.json","presets":report,"library":{"presets":full.presets.len(),"base":full.base.len(),"tiles":full.tiles.len()}}))
}

// The garment's colour from its layered-material preset, baked into the base colour texture of each clothing material that has only
// the shade map (`speculartex2`) and no colour texture of its own: the fabric tile under the colour of the sub-material of each texel,
// the tint-mask layers, and the wear stages of `speculartex`. Returns what was done, one record per material.
fn apply_fabric(asset: &mut DrawableAsset, path: &Path, preset: &str, library: &matlib::Library, output: &Path) -> Vec<Value> {
    let mut reports=Vec::new();
    let Ok(id)=u32::from_str_radix(preset,16) else { return reports };
    let used: std::collections::BTreeSet<usize>=asset.groups.iter().flat_map(|group| &group.prims).filter_map(|primitive| primitive.material).collect();
    let archive=ArchiveInfo{id:String::new(),path:path.into(),size:0,container:"rpf9".into()};
    let pools=game_core::ttpf::global(&export::game_root(&archive));
    let textures=fabric::Textures::new(|hash| {
        let (store,texture)=pools.get(hash)?;
        let data=store.data(texture).ok()?;
        let (rgba,width,height)=game_core::ttpf::decode_rgba(texture,&data,0).ok()?;
        Some((width,height,rgba,matches!(texture.dxgi_format,29 | 72 | 75 | 78 | 91 | 99)))
    });
    let Some(fab)=fabric::Fabric::from_library(library,id,&textures) else {
        reports.push(json!({"garment":asset.title,"preset":preset,"status":"the preset is not in the library"}));
        return reports;
    };
    let material_id=format!("{:08x}",game_core::meta7a::joaat("materialid"));
    let destination=output.join("textures").join("ttpf");
    for index in used {
        let material=&asset.materials[index];
        let shader=material.extras["shader_name_hash"].as_str().unwrap_or_default().to_string();
        // Only clothing shaders with a shade map and without a colour texture of their own (those keep theirs).
        if !fabric::is_muv_shader(&shader) || !material.extras["ped_tint"].is_object() || material.extras["wardrobe"]["albedo"].is_object() { continue; }
        let image=|param: &str| -> Option<(u32,u32,Vec<u8>)> {
            let entry=material.extras["textures"].as_array()?.iter().find(|entry| entry["param_hash"]==param && entry["png"].is_string())?;
            let picture=image::open(output.join(entry["png"].as_str()?)).ok()?.to_rgba8();
            Some((picture.width(),picture.height(),picture.into_raw()))
        };
        let shade=image(fabric::SPECULAR2_PARAM);
        let spec=image(fabric::SPECULAR_PARAM);
        let ids=image(&material_id);
        let alpha=material.gltf["alphaMode"].as_str().unwrap_or_default();
        let cutout=fabric::PED_MUV_CUTOUT_SHADERS.contains(&shader.as_str()) || alpha=="MASK";
        let glass=!cutout && (fabric::PED_MUV_ALPHA_SHADERS.contains(&shader.as_str()) || alpha=="BLEND");
        let triangles=fabric_triangles(&asset.groups,index,cutout,glass);
        let (sw,sh,shade_pixels)=match (&shade,&spec) {
            (Some((w,h,p)),_) => (*w,*h,p.as_slice()),
            (None,Some((w,h,p))) => (*w,*h,p.as_slice()),
            _ => { reports.push(json!({"garment":asset.title,"material":index,"preset":preset,"status":"no shade map"})); continue },
        };
        let baked=fabric::bake(sw,sh,shade_pixels,spec.as_ref().map(|(w,h,p)| (*w,*h,p.as_slice())),&triangles,&fab,ids.as_ref().map(|(w,h,p)| (*w,*h,p.as_slice())));
        let Some(baked)=baked else {
            reports.push(json!({"garment":asset.title,"material":index,"preset":preset,"status":"no triangle with a second UV set","triangles":triangles.len()}));
            continue;
        };
        let key=game_core::meta7a::joaat(&format!("{}/{index}/{preset}",asset.title));
        let file=destination.join(format!("fabric_{preset}_{key:08x}.png"));
        if fs::create_dir_all(&destination).is_err() || texture::save_png(&file,&baked.px,baked.w,baked.h).is_err() {
            reports.push(json!({"garment":asset.title,"material":index,"preset":preset,"status":"the baked texture could not be written"}));
            continue;
        }
        let uri=file.strip_prefix(output).map(|relative| relative.to_string_lossy().replace('\\',"/")).unwrap_or_default();
        let colours=(0..8).map(|sub| fab.colour(sub).map(|c| json!(c))).collect::<Vec<_>>();
        let material=&mut asset.materials[index];
        material.base_color_uri=Some(uri.clone());
        if let Some(extras)=material.extras.as_object_mut() { extras.remove("ped_tint"); }
        material.extras["fabric"]=json!({"preset":preset,"png":uri,"width":baked.w,"height":baked.h,"subMaterialColours":colours,
            "withSpeculartex":spec.is_some(),"withMaterialId":ids.is_some(),"triangles":triangles.len(),
            "applied":"base colour = the garment preset's fabric: the tile under the colour gradient of each texel's sub-material, tint-mask layers and the speculartex wear stages. Not applied: seam stitches, dirt, sheen, the tile normal map"});
        reports.push(json!({"garment":asset.title,"material":index,"preset":preset,"status":"baked","png":uri,"colours":colours}));
    }
    if !textures.missing.borrow().is_empty() {
        let missing: Vec<String>=textures.missing.borrow().iter().map(|hash| format!("{hash:016x}")).collect();
        reports.push(json!({"garment":asset.title,"preset":preset,"status":"textures missing from the pools","missing":missing}));
    }
    reports
}

// The triangles of one material for the fabric bake: UV0 (the texture), UV1 (the tiling space) and the part number of the first vertex
// (the raw vertex colour's green byte / 4). Meshes without a second UV set give none.
fn fabric_triangles(groups: &[gltf::NodeGroup], material: usize, cutout: bool, glass: bool) -> Vec<fabric::Tri> {
    let mut out=Vec::new();
    for primitive in groups.iter().flat_map(|group| &group.prims).filter(|primitive| primitive.material==Some(material)) {
        let (Some(first),Some(second))=(primitive.uvs.first(),primitive.uvs.get(1)) else { continue };
        for triangle in primitive.indices.chunks_exact(3) {
            let corner=[triangle[0] as usize,triangle[1] as usize,triangle[2] as usize];
            if corner.iter().any(|&k| k>=first.len() || k>=second.len()) { continue; }
            let sub=primitive.colors.as_ref().and_then(|colours| colours.get(corner[0])).map_or(0,|colour| (colour[1]>>2)&7);
            out.push(fabric::Tri{uv0:corner.map(|k| first[k]),uv1:corner.map(|k| second[k]),sub,per_vertex:false,glass,cutout,hard_alpha:0.0});
        }
    }
    out
}

// Hair colour presets (struct 6f03dd54 of the appearance library, a PSO of data.rpf): two colours as stored, the dark values that a hair
// shader that scatters light takes. The request names the presets (hex hashes) to read; the answer is {hash: {a, b}} in sRGB bytes.
fn hair_presets(req: &Request, data: &[u8]) -> Result<Value> {
    const PRESET: u32=0x6f03_dd54;
    let pso=game_core::pso::parse(data).filter(|pso| pso.structs.contains_key(&PRESET)).context("This is not the appearance library")?;
    let meta=pso.meta();
    let field=game_core::meta7a::field_name;
    let name=field(game_core::meta7a::joaat("name"));
    let bytes=|value: &Value| { let c=value.as_u64().unwrap_or(0) as u32; [c as u8,(c>>8) as u8,(c>>16) as u8] };
    let wanted: std::collections::HashSet<u32>=req.presets.iter().filter_map(|hex| u32::from_str_radix(hex,16).ok()).collect();
    let mut found=serde_json::Map::new();
    for at in meta.objects(PRESET) {
        let Some(record)=meta.object(PRESET,at,0) else { continue };
        let Some(id)=record[&name].as_u64().map(|id| id as u32) else { continue };
        if !wanted.contains(&id) { continue; }
        found.insert(format!("{id:08x}"),json!({"a":bytes(&record[field(0x143a_8221)]),"b":bytes(&record[field(0x8846_6a37)])}));
    }
    Ok(json!({"type":"hairPresets","presets":found}))
}

fn mount_wheel(mesh: &gltf::TriPrim, mount: &str, bone: u16, offset: [f32; 3], scale: f32, mirror: bool) -> gltf::TriPrim {
    let x = if mirror { -1.0 } else { 1.0 };
    let positions=mesh.positions.iter().map(|p|[p[0]*x*scale+offset[0],p[1]*scale+offset[1],p[2]*scale+offset[2]]).collect();
    let normals=mesh.normals.as_ref().map(|values|values.iter().map(|n|[n[0]*x,n[1],n[2]]).collect());
    let tangents=mesh.tangents.as_ref().map(|values|values.iter().map(|t|[t[0]*x,t[1],t[2],t[3]*x]).collect());
    let mut indices=mesh.indices.clone();
    if mirror { for face in indices.chunks_exact_mut(3) { face.swap(1,2); } }
    gltf::TriPrim { name:format!("{mount}/{}",mesh.name),positions,normals,tangents,indices,material:mesh.material,
        uvs:mesh.uvs.clone(), colors:mesh.colors.clone(), tint:mesh.tint.clone(),
        joints:Some(vec![[bone,0,0,0];mesh.positions.len()]), weights:Some(vec![[255,0,0,0];mesh.positions.len()]),
        joints1:None,weights1:None,colors1:None,regions:None,morphs:Vec::new() }
}

fn collision(req: &Request, resource: &Resource, out: &Path) -> Result<Value> {
    let bounds = bounds::decode(resource).context("Unsupported collision bounds")?;
    let triangles: usize = bounds.by_mat.values().map(|(_, indices)| indices.len() / 3).sum();
    ensure!(triangles > 0, "This collision resource has no supported geometry");

    let file = "model.glb";
    let metadata = json!({ "bounds": bounds.bbox, "stats": bounds.stats });
    fs::write(out.join(file), bounds.glb(&req.name, metadata))?;
    Ok(json!({
        "type": "model", "file": file, "items": [], "lods": [0], "detail": 0,
        "index": null, "triangles": triangles, "note": "Collision bounds"
    }))
}

fn textures(req: &Request, resource: &Resource, out: &Path) -> Result<Value> {
    let mut entries = texture::find_textures(resource);
    ensure!(!entries.is_empty(), "This dictionary has no supported texture descriptors");
    let index = req.index.unwrap_or_default();
    let mip = req.detail.unwrap_or_default() as u32;
    let items = entries.iter().enumerate().map(|(i,t)| {
        let title=if t.name.is_empty(){format!("Texture {}",i+1)}else{t.name.clone()};
        json!({"name":title,"width":t.width,"height":t.height,"mips":texture::exportable_mips(t),"format":t.format})
    }).collect::<Vec<_>>();
    let t = entries.get_mut(index).context("Texture index is missing")?;
    let decoded = (|| -> Result<(u32,u32)> {
        ensure!(mip < texture::exportable_mips(t), "Texture mip is missing");
        let (format,bytes,width,height) = if mip == 0 {
            let (format,bytes) = texture::mip0_linear(resource,t,t.height==1)?;
            (format,bytes,t.width,t.height)
        } else {
            texture::mip_linear(resource,t,mip)?
        };
        ensure!(u64::from(width)*u64::from(height)<=16_777_216,"Preview this texture at a smaller mip");
        let rgba = texture::to_rgba(format,&bytes,width,height)?;
        texture::save_png(&out.join("texture.png"),&rgba,width,height)?;
        Ok((width,height))
    })();
    let (file,width,height,note)=match decoded {
        Ok((width,height))=>(Some("texture.png"),width,height,None),
        Err(error)=>(None,t.width,t.height,Some(error.to_string())),
    };
    Ok(json!({"type":"textures","file":file,"items":items,"index":index,"detail":mip,"width":width,"height":height,"note":note}))
}

// The ped tint palettes (64 x 256 colour ramps, one row per colour) of a texture dictionary, untiled to RGBA8 files.
// Clothing without a colour texture is coloured by sampling one of them at the garment's tint row.
fn tint_palettes(resource: &Resource, out: &Path) -> Result<Value> {
    use game_core::{meta7a::joaat, pedtint};
    let wanted: std::collections::HashSet<u32> = pedtint::NAMES.iter().map(|name| joaat(name)).collect();
    let mut items = Vec::new();
    for texture in texture::find_textures(resource) {
        let hash = joaat(&texture.name);
        if !wanted.contains(&hash) || texture.dxgi_format != 29 || texture.mips != 1 { continue; }
        let Some(raw) = resource.gfx.get(texture.data_off as usize..) else { continue };
        let Some(rgba) = pedtint::untile(raw, texture.width, texture.height) else { continue };
        let file = format!("palette-{hash:08x}.rgba");
        fs::write(out.join(&file), &rgba)?;
        items.push(json!({"hash":format!("{hash:08x}"),"name":texture.name,"width":texture.width,"height":texture.height,"file":file}));
    }
    ensure!(!items.is_empty(), "This dictionary has no ped tint palettes");
    Ok(json!({"type":"tintPalettes","items":items}))
}

fn sound(req: &Request, data: &[u8], out: &Path) -> Result<Value> {
    let mut bank = audio::parse_header(data,0).context("Invalid GTA VI ADAT bank")?;
    ensure!(bank.size<=data.len() as u64,"Audio bank chunks exceed the asset size");
    audio::read_formats(&mut Cursor::new(data),&mut bank)?;
    let index = req.index.or_else(|| bank.streams.iter().position(audio::Stream::exportable)).unwrap_or_default();
    let stream = bank.streams.get(index).context("Audio stream is missing")?;
    let items = bank.streams.iter().map(|s| json!({
        "id":format!("{:08x}",s.id),"seconds":s.seconds(),"channels":s.channels,
        "codec":s.layout,"codecId":s.codec,"storedBytes":s.data.1,"exportable":s.exportable()
    })).collect::<Vec<_>>();
    let mut tracks = Vec::new();
    let mut note: Option<String> = None;
    match stream.layout.as_str() {
        "blocks" => {
            let packets = audio::packets(data,stream);
            ensure!(!packets.is_empty(),"No complete Opus packets in this stream");
            fs::write(out.join("track.opus"), audio::ogg_opus(&packets,stream.frames(),"OpenSix"))?;
            tracks.push(json!({"name":"Opus","file":"track.opus","playable":true}));
        }
        "music" => {
            for (i,channel) in audio::music_channels(data,0,stream)?.into_iter().enumerate() {
                if channel.packets.is_empty(){continue;}
                let name=format!("stem-{}.opus",i+1);
                fs::write(out.join(&name),audio::ogg_opus(&channel.packets,channel.frames,"OpenSix"))?;
                tracks.push(json!({"name":format!("Stem {}",i+1),"file":name,"playable":true}));
            }
        }
        "pcm16" | "pcmf32" => {
            let bytes = audio::pcm_wav(audio::stream_data(data,stream)?,stream)?;
            fs::write(out.join("track.wav"),bytes)?;
            tracks.push(json!({"name":"PCM","file":"track.wav","playable":true}));
        }
        "xma2" => {
            let packets=audio::stream_data(data,stream)?;
            let bytes=audio::xma2_riff(packets,stream)?;
            fs::write(out.join("track.xma"),bytes)?;
            tracks.push(json!({"name":"XMA2","file":"track.xma","playable":false}));
            // The decoded copy is what plays in the app and what "Save WAV" writes.
            match xma_wav(packets,stream) {
                Ok((wav,frames,damaged)) => {
                    fs::write(out.join("decoded.wav"),wav)?;
                    tracks.push(json!({"name":"XMA2 decoded to PCM","file":"decoded.wav","playable":true}));
                    if damaged>0 { note=Some(format!("{damaged} of {frames} XMA2 frames could not be decoded and are silent.")); }
                }
                Err(error) => note=Some(format!("The built-in XMA2 decoder could not decode this stream: {error}")),
            }
        }
        _ => {}
    }
    Ok(json!({"type":"bank","items":items,"index":index,"tracks":tracks,"note":note}))
}

// A 16-bit PCM WAV of an XMA2 stream, cut to the format chunk's play length and kept under 128 MiB.
fn xma_wav(packets: &[u8], stream: &audio::Stream) -> Result<(Vec<u8>,usize,usize)> {
    let channels=stream.channels.max(1) as usize;
    let cap=(128usize<<20)/(2*channels);
    let play=if stream.samples>0 { (stream.samples as usize).min(cap) } else { cap };
    // The play length counts the decoder's start delay, which the decoder drops.
    let want=if play>opensix_xma::START_DELAY { play-opensix_xma::START_DELAY } else { play };
    let decoded=opensix_xma::decode(packets,channels,stream.rate,want).map_err(|error| anyhow!(error))?;
    let frames=(decoded.samples.len()/channels).min(play);
    ensure!(frames>0,"The stream decoded to no samples");
    let bytes=frames*channels*2;
    let mut wav=Vec::with_capacity(44+bytes);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&((36+bytes) as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&(channels as u16).to_le_bytes());
    wav.extend_from_slice(&stream.rate.to_le_bytes());
    wav.extend_from_slice(&(stream.rate*channels as u32*2).to_le_bytes());
    wav.extend_from_slice(&((channels*2) as u16).to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(bytes as u32).to_le_bytes());
    for sample in &decoded.samples[..frames*channels] { wav.extend_from_slice(&sample.to_le_bytes()); }
    Ok((wav,decoded.frames,decoded.damaged))
}

fn run() -> Result<Value> {
    let out = PathBuf::from(env::args_os().nth(1).ok_or_else(|| anyhow!("Missing preview directory"))?);
    let request: Request = serde_json::from_slice(&fs::read(out.join("request.json"))?)?;
    if request.kind.starts_with("game") { return game(&request,&out); }
    let data = fs::read(out.join("entry.bin"))?;
    if request.kind=="bank" { return sound(&request,&data,&out); }
    if request.kind=="binkAudio" { return movie::tracks(&data,request.index,&out); }
    if request.kind=="psin" { return inspect::psin(&data,&out); }
    // RBF binary XML as XML (`detail` 1: the whole document; otherwise the first megabyte).
    if request.kind=="rbf" { return rbf_xml(&data,request.detail==Some(1)); }
    // Exact names for archive rows, derived from the strings of the install: `entry.bin` is the vocabulary, `targets.bin` the hashes of the unnamed rows.
    if request.kind=="deriveNames" { return Ok(derive::job(&data,&fs::read(out.join("targets.bin"))?)); }
    if request.kind=="garmentLibrary" { return garment_library(&request,&data,&out); }
    if request.kind=="hairPresets" { return hair_presets(&request,&data); }
    // The whole joined dictionary: its pointers address the system page and the stream after it.
    if request.kind=="clipTracks" { return animation::clip_tracks(&data,request.index.context("Missing clip index")?,&out); }
    if matches!(request.kind.as_str(),"toolText" | "toolPso" | "toolHandling" | "toolScript" | "toolTimecycle") {
        return tools::unpaged(&request.kind,&data,&out);
    }
    let resource=split_resource(data,request.system_size.context("Missing RAGE system page size")?)?;
    if request.kind.starts_with("tool") {
        return tools::resource(&request.kind,&resource,&request.name,request.detail==Some(1),&out);
    }
    match request.kind.as_str() {
        "model" => model(&request,&resource,&out),
        "collision" => collision(&request,&resource,&out),
        "textures" => textures(&request,&resource,&out),
        "tintPalettes" => tint_palettes(&resource,&out),
        "metadata" => inspect::metadata(&resource.sys,&out),
        // Large clip dictionaries continue past the first system page, in the stream that the index counts as graphics.
        "clips" => inspect::clips(&[resource.sys.as_slice(),resource.gfx.as_slice()].concat(),&out),
        "pedBones" => ped_bones(&resource),
        "drawableStats" => drawable_stats(&resource),
        _ => bail!("Unknown preview kind"),
    }
}

// Vertex and triangle counts of each detail level of a drawable, read from the mesh headers and the meshlet index buffers without
// decoding the vertex streams. Copies of one garment differ in their detail level, and the size of the file does not say which one
// has the most geometry (a 416 KB copy can hold fewer vertices than a 415 KB one), so the host compares these counts.
fn drawable_stats(resource: &Resource) -> Result<Value> {
    let info=drawable::describe(resource);
    let slice=|index: usize| {
        let buffer=&info.buffers[index];
        let end=(buffer.gfx_off+buffer.bytes).min(resource.gfx.len() as u64) as usize;
        &resource.gfx[(buffer.gfx_off as usize).min(end)..end]
    };
    let mut levels: std::collections::BTreeMap<usize,(u64,u64)>=Default::default();
    for model in &info.models {
        let level=levels.entry(model.lod).or_default();
        for &geometry in &model.geometries {
            let Some(geometry)=info.geometries.get(geometry) else { continue };
            let Some(header)=info.buffers[geometry.vertex_buffer].mesh_blob.as_ref() else { continue };
            let vertices=header.vertex_count_guess.unwrap_or(0) as usize;
            level.0+=vertices as u64;
            level.1+=(drawable::decode_meshlets(slice(geometry.index_buffer),vertices).0.len()/3) as u64;
        }
    }
    let list=levels.iter().map(|(lod,(vertices,triangles))| json!({"lod":lod,"vertices":vertices,"triangles":triangles})).collect::<Vec<_>>();
    // The first detail level that has geometry is the one the viewer shows.
    let (vertices,triangles)=levels.values().find(|(vertices,_)| *vertices>0).copied().unwrap_or_default();
    Ok(json!({"type":"drawableStats","levels":list,"vertices":vertices,"triangles":triangles}))
}

// Jobs that run the decoder's own character code on its indexes (game_work.rs, outfit_export.rs).
fn game(request: &Request, out: &Path) -> Result<Value> {
    let game=request.game.clone().context("Missing game folder")?;
    let work=request.work.clone().context("Missing index folder")?;
    match request.kind.as_str() {
        "gameStatus" => game_work::status(&game,&work,&["packs.rpf".into(),"data.rpf".into(),"common.rpf".into(),"levels.rpf".into()]),
        "gameLook" => game_work::look(&game,&work,request.character.as_deref().context("Missing character")?),
        "gameOutfit" => {
            let prefix=request.character.clone().context("Missing character")?;
            let job=outfit_export::Job{game,work,prefix:prefix.clone(),look:request.look,
                parts:request.part_names.clone(),out:out.to_path_buf(),head_skin:request.head_skin.unwrap_or(0),body_shape:request.shape.clone(),hair:true};
            let result=outfit_export::export(&job)?;
            let parts=result["parts"].clone();
            let warnings=result["warnings"].clone();
            // The shape of a model preview, so that the 3D view and the export buttons take it as they take any model.
            Ok(json!({"type":"model","name":prefix,"title":prefix,"file":"model.glb","triangles":outfit_export::glb_triangles(&out.join("model.glb")),
                "lods":[],"items":[],"materials":[],"warnings":warnings,"parts":parts,"report":result}))
        }
        "gameWeapons" => weapon_export::list(&game,&work),
        "gameWeaponParts" => weapon_export::parts(&game,&work,&text(&request.options,"query")?),
        "gameWeapon" => {
            let query=text(&request.options,"query")?;
            let job=weapon_export::Job{game,work,query:query.clone(),out:out.to_path_buf(),preset:request.options["preset"].as_str().map(str::to_string),
                with:texts(&request.options,"with"),without:texts(&request.options,"without"),finish:texts(&request.options,"finish"),lod:request.options["lod"].as_u64().unwrap_or(0) as usize};
            let result=weapon_export::export(&job)?;
            Ok(json!({"type":"model","name":query,"title":query,"file":"model.glb","triangles":outfit_export::glb_triangles(&out.join("model.glb")),
                "lods":[],"items":[],"materials":[],"warnings":[],"parts":[],"report":result}))
        }
        "gameVehicles" => vehicle::list(&game,&work),
        "gameVehicleParts" => vehicle::parts(&game,&work,&text(&request.options,"query")?),
        "gameVehicle" => {
            let model=text(&request.options,"query")?;
            let job=vehicle::Job{game,work,out:out.to_path_buf(),model:model.clone(),options:request.options.clone()};
            let result=vehicle::export(&job)?;
            if outfit_export::glb_triangles(&out.join("model.glb"))==0 { bail!("{model} has no triangles in the game's data"); }
            Ok(json!({"type":"model","name":model,"title":model,"file":"model.glb","triangles":outfit_export::glb_triangles(&out.join("model.glb")),
                "lods":[],"items":[],"materials":[],"warnings":[],"parts":[],"report":result}))
        }
        "gameInteriors" => interior_export::catalog(&game,&work,request.options["filter"].as_str()),
        "gameInterior" => {
            let query=text(&request.options,"query")?;
            let result=interior_export::export(&game,&work,&query,out,&request.options)?;
            Ok(json!({"type":"model","name":query,"title":result["display_name"].as_str().unwrap_or(&query),"file":"model.glb","triangles":outfit_export::glb_triangles(&out.join("model.glb")),
                "lods":[],"items":[],"materials":[],"warnings":[],"parts":[],"report":result}))
        }
        _ => bail!("Unknown job"),
    }
}

// A text option of a job, and a list of them.
fn text(options: &Value, key: &str) -> Result<String> {
    options[key].as_str().map(str::to_string).with_context(|| format!("Missing {key}"))
}
fn texts(options: &Value, key: &str) -> Vec<String> {
    options[key].as_array().map(|list| list.iter().filter_map(|item| item.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

fn rbf_xml(data: &[u8], full: bool) -> Result<Value> {
    let (xml,stats)=rbf::to_xml(data).map_err(|error|anyhow!("{error}"))?;
    let limit=1usize<<20;
    let truncated=!full && xml.len()>limit;
    let xml=if truncated {
        let mut end=limit;
        while !xml.is_char_boundary(end) { end-=1; }
        xml[..end].to_string()
    } else { xml };
    Ok(json!({"type":"rbf","xml":xml,"truncated":truncated,"stats":stats}))
}

// The bones of a ped skeleton fragment (`ambient_malebody`, `ambient_femalebody`): name and joaat hash. Clips address bones by hash.
fn ped_bones(resource: &Resource) -> Result<Value> {
    let bones=drawable::find_skeleton(resource);
    ensure!(!bones.is_empty(),"This resource has no skeleton");
    let list=bones.iter().map(|bone| json!({"name":bone.name,"hash":format!("{:08x}",game_core::meta7a::joaat(&bone.name))})).collect::<Vec<_>>();
    Ok(json!({"type":"pedBones","bones":list}))
}

fn split_resource(mut data: Vec<u8>, size: usize) -> Result<Resource> {
    ensure!(size>0 && size<=data.len(),"Invalid RAGE resource page sizes");
    let gfx=data.split_off(size);
    Ok(Resource{sys:data,gfx,gfx_base:0})
}

fn main() -> Result<()> {
    if env::args_os().nth(1).is_some_and(|arg|arg=="--bink-play") {
        return movie::play(env::args_os().skip(2).collect());
    }
    if env::args_os().nth(1).is_some_and(|arg|arg=="--game-index") {
        return game_work::index(env::args_os().skip(2).collect());
    }
    println!("{}",run()?);
    Ok(())
}
