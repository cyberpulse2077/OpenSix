// Expression shape keys of a ped head, from the head's face network (see `facegraph`), and the writer that adds them to a GLB as morph targets.
use crate::facegraph::{self, FaceNet};
use anyhow::{ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use game_core::{drawable, gltf, resource::Resource};
use std::sync::Arc;

#[derive(Deserialize)]
pub struct FaceFiles {
    // The graph (`zcg`) and its constants (`zcgc`), as files of the job folder with their system page sizes.
    pub graph: String,
    pub graph_system: usize,
    pub constants: String,
    pub constants_system: usize,
}

// The shape keys of one primitive of the head: its group and primitive in the model, and one offset list per key (model space).
pub struct MorphSet {
    pub group: usize,
    pub prim: usize,
    pub targets: Vec<(String, Vec<[f32; 3]>)>,
}

pub fn net(graph: &Resource, constants: &Resource) -> Result<Arc<FaceNet>> {
    let parsed = facegraph::parse(&graph.sys).context("This is not a face graph")?;
    ensure!(facegraph::constants_id(&constants.sys) == Some(parsed.id), "The constants belong to another graph");
    let basis = facegraph::basis(&parsed, &constants.gfx)?;
    Ok(Arc::new(FaceNet { graph: 0, inputs: parsed.inputs, outputs: parsed.outputs, basis }))
}

// Shape keys for every geometry of the head drawable that names graph vertices in its stream 8, matched to the primitives of `groups` by
// their positions (the primitives are the geometries, in order, with the same vertices).
pub fn targets(head: &Resource, groups: &[gltf::NodeGroup], net: &Arc<FaceNet>) -> Vec<MorphSet> {
    let info = drawable::describe(head);
    let slice = |index: usize| {
        let buffer = &info.buffers[index];
        let end = (buffer.gfx_off + buffer.bytes).min(head.gfx.len() as u64) as usize;
        &head.gfx[(buffer.gfx_off as usize).min(end)..end]
    };
    let mut sets = Vec::new();
    for geometry in &info.geometries {
        let Some(header) = info.buffers[geometry.vertex_buffer].mesh_blob.as_ref() else { continue };
        let Some(&(_, offset, _)) = header.sections.iter().find(|section| section.0 == 8 && section.2 == 0x8c) else { continue };
        let mesh = drawable::decode_mesh(slice(geometry.vertex_buffer), header, slice(geometry.index_buffer));
        let Some(stream8) = slice(geometry.vertex_buffer).get(offset as usize..) else { continue };
        let Some(map) = facegraph::vertex_map(stream8, mesh.positions.len()) else { continue };
        let found = groups.iter().enumerate().flat_map(|(g, group)| group.prims.iter().enumerate().map(move |(p, prim)| (g, p, prim)))
            .find(|(_, _, prim)| prim.positions.len() == mesh.positions.len() && prim.positions.first() == mesh.positions.first() && prim.positions.last() == mesh.positions.last());
        let Some((group, prim, _)) = found else { continue };
        let targets = facegraph::morph_targets(std::slice::from_ref(net), &map);
        if !targets.is_empty() { sets.push(MorphSet { group, prim, targets }); }
    }
    sets
}

fn pad4(bytes: &mut Vec<u8>) { while bytes.len() % 4 != 0 { bytes.push(0); } }

// Adds the shape keys to the meshes of a GLB. `meshes` pairs each set with the glTF mesh index of its primitive (the writer makes one mesh,
// with one primitive, of every non-empty primitive, in order). The offsets are sparse accessors, one per key; the mesh gets zero weights and the
// key names in `extras.targetNames`, as Blender reads them. Offsets are converted from the game's Z-up space to glTF's Y-up.
pub fn add_morphs(glb: &[u8], meshes: &[(usize, &MorphSet)]) -> Result<Vec<u8>> {
    ensure!(glb.len() > 28 && &glb[0..4] == b"glTF", "Invalid model");
    let json_length = u32::from_le_bytes(glb[12..16].try_into()?) as usize;
    let json_end = 20 + json_length;
    let bin_length = u32::from_le_bytes(glb[json_end..json_end + 4].try_into()?) as usize;
    let mut root: Value = serde_json::from_slice(&glb[20..json_end])?;
    let mut bin = glb[json_end + 8..json_end + 8 + bin_length].to_vec();
    for (mesh, set) in meshes {
        let mut accessors = Vec::new();
        for (name, deltas) in &set.targets {
            let moved: Vec<usize> = (0..deltas.len()).filter(|&i| deltas[i].iter().any(|&value| value != 0.0)).collect();
            if moved.is_empty() { continue; }
            let mut indices = Vec::with_capacity(moved.len() * 4);
            let mut values = Vec::with_capacity(moved.len() * 12);
            let mut low = [f32::MAX; 3];
            let mut high = [f32::MIN; 3];
            for &i in &moved {
                indices.extend_from_slice(&(i as u32).to_le_bytes());
                let d = deltas[i];
                let y = [d[0], d[2], -d[1]];
                for axis in 0..3 { low[axis] = low[axis].min(y[axis]); high[axis] = high[axis].max(y[axis]); values.extend_from_slice(&y[axis].to_le_bytes()); }
            }
            let mut view = |data: &[u8], bin: &mut Vec<u8>| {
                let offset = bin.len();
                bin.extend_from_slice(data);
                pad4(bin);
                let views = root["bufferViews"].as_array_mut().expect("bufferViews");
                views.push(json!({"buffer": 0, "byteOffset": offset, "byteLength": data.len()}));
                views.len() - 1
            };
            let index_view = view(&indices, &mut bin);
            let value_view = view(&values, &mut bin);
            let list = root["accessors"].as_array_mut().expect("accessors");
            list.push(json!({"componentType": 5126, "count": deltas.len(), "type": "VEC3", "min": low, "max": high,
                "sparse": {"count": moved.len(), "indices": {"bufferView": index_view, "componentType": 5125}, "values": {"bufferView": value_view}}}));
            accessors.push((list.len() - 1, name.clone()));
        }
        if accessors.is_empty() { continue; }
        let target = &mut root["meshes"][*mesh];
        let primitive = &mut target["primitives"][0];
        primitive["targets"] = Value::Array(accessors.iter().map(|(a, _)| json!({"POSITION": a})).collect());
        target["weights"] = Value::Array(vec![json!(0.0); accessors.len()]);
        target["extras"] = json!({"targetNames": accessors.iter().map(|(_, name)| name.clone()).collect::<Vec<_>>()});
    }
    if let Some(buffers) = root["buffers"].as_array_mut() { buffers[0]["byteLength"] = json!(bin.len()); }
    let mut text = serde_json::to_vec(&root)?;
    while text.len() % 4 != 0 { text.push(b' '); }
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
    Ok(out)
}

// The glTF mesh index of every non-empty primitive of `groups`, in the writer's order.
pub fn mesh_indices(groups: &[gltf::NodeGroup]) -> Vec<Vec<Option<usize>>> {
    let mut next = 0;
    groups.iter().map(|group| group.prims.iter().map(|prim| {
        if prim.positions.is_empty() || prim.indices.is_empty() { None } else { next += 1; Some(next - 1) }
    }).collect()).collect()
}
