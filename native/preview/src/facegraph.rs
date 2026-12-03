// Face expression networks of ped heads, adapted from a third-party decoder's `facegraph.rs` (GPL-3.0, see third_party).
//
// Heads store no morph targets. The game deforms a face on the GPU with a compute graph (an archive "ComputeGraph", extension `zcg`, with its
// constants, `zcgc`, both stored under the head drawable's own name id, and for LOD1 under `<head>_lod1`). The graph has no activation and no
// biases, so it is linear in its inputs: input `i` at weight `w` moves the face by `w * basis[i]`, which is exactly a shape key.
//
// Graph system page: u32 0x10 = byte length of the op records, ptr 0x18 = first record (0x60). A record is u32 `stage << 8 | op` and a fixed
// number of u32 fields per op. Buffer handles encode the storage kind in the low 3 bits (0 = input, 2 = constants, 3 = scratch, 5 = output) and
// the byte offset in `handle >> 3`.
//
// The head's LOD0 mesh stream 8 (format 0x8c, 16 bytes per vertex) is not skinning on heads: the high u16 of its first word is the graph vertex
// plus 1 (0xffff = not driven), and the high u16 of its fourth word is the tag 0xb600.
//
// Left out here: the expression formula solver that maps the facial clip controls to the inputs (so the inputs keep the neutral names
// `face_000` ...), the neural graph-MLP deformers of the protagonist heads, the animal graphs and the shared base heads of generic NPCs.
use anyhow::{bail, ensure, Result};
use std::collections::HashMap;

/// u32 count of each op's record, header included.
fn record_len(op: u8) -> Option<usize> {
    Some(match op {
        0x0b => 10,
        0x2e => 24,
        0x2f => 39,
        0x35 => 12,
        0x36 => 40,
        0x3c => 25,
        0x43 | 0x44 => 6,
        _ => return None,
    })
}

#[derive(Clone, Debug)]
pub struct Op {
    pub stage: u32,
    pub op: u8,
    pub f: Vec<u32>,
}

#[derive(Clone, Debug)]
pub struct Graph {
    /// Pairs the graph with its constants.
    pub id: u64,
    pub inputs: usize,
    pub outputs: usize,
    pub ops: Vec<Op>,
}

impl Graph {
    /// Driven vertices (3 outputs each).
    pub fn vertices(&self) -> usize {
        self.outputs / 3
    }
}

fn u32le(b: &[u8], o: usize) -> Option<u32> {
    b.get(o..o + 4).map(|x| u32::from_le_bytes(x.try_into().unwrap()))
}
fn u64le(b: &[u8], o: usize) -> Option<u64> {
    b.get(o..o + 8).map(|x| u64::from_le_bytes(x.try_into().unwrap()))
}

/// Parse a face graph's system page. `None` for anything else (other
/// compute graphs use ops this reader does not run).
pub fn parse(sys: &[u8]) -> Option<Graph> {
    if sys.len() < 0x60 || u64le(sys, 0x18)? != 0x5000_0060 {
        return None;
    }
    let n = u32le(sys, 0x10)? as usize;
    let end = (0x60 + n).min(sys.len());
    let mut o = 0x60;
    let mut ops = Vec::new();
    while o + 4 <= end {
        let h = u32le(sys, o)?;
        let op = (h & 0xff) as u8;
        if op == 0 {
            break;
        }
        let len = record_len(op)?;
        let f: Vec<u32> = (1..len).map(|k| u32le(sys, o + 4 * k)).collect::<Option<_>>()?;
        ops.push(Op { stage: h >> 8, op, f });
        o += 4 * len;
    }
    let gathers: Vec<&Op> = ops.iter().filter(|x| x.op == 0x3c).collect();
    if gathers.len() != 2 || !ops.iter().any(|x| matches!(x.op, 0x2e | 0x2f)) {
        return None;
    }
    let (inputs, outputs) = (gathers[0].f[5] as usize, gathers[1].f[5] as usize);
    if inputs == 0 || outputs == 0 || outputs % 3 != 0 {
        return None;
    }
    Some(Graph { id: u64le(sys, 0x48)?, inputs, outputs, ops })
}

/// The id of a constants resource (system page of 176 bytes).
pub fn constants_id(sys: &[u8]) -> Option<u64> {
    (sys.len() == 176 && u64le(sys, 0x10)? == 0x5000_0030).then(|| u64le(sys, 0x20)).flatten()
}

/// Batched row-major buffer: `rows` x `w`.
struct Buf {
    w: usize,
    d: Vec<f32>,
}

fn const_off(v: u32) -> usize {
    (v >> 7) as usize * 16
}

/// The linear map of a graph: `basis[i * outputs + k]` = output `k` for
/// control `i` at 1 and every other control at 0. `constants` is the
/// constants resource's graphics page.
pub fn basis(g: &Graph, constants: &[u8]) -> Result<Vec<f32>> {
    use rayon::prelude::*;
    let rows = g.inputs;
    let mut bufs: HashMap<u32, Buf> = HashMap::new();
    let zero = |w: usize| Buf { w, d: vec![0.0; rows * w] };
    let indices = |off: usize, n: usize| -> Result<Vec<usize>> {
        let b = constants.get(off..off + 4 * n).ok_or_else(|| anyhow::anyhow!("gather indices out of range"))?;
        Ok(b.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap()) as usize).collect())
    };
    let mut first_gather = true;
    let mut out_handle = None;
    for op in &g.ops {
        let f = &op.f;
        match op.op {
            0x0b => {}
            0x3c => {
                let n = f[5] as usize;
                let p = indices(const_off(f[2]), n)?;
                let src = if first_gather {
                    // the controls: identity rows
                    let mut b = zero(g.inputs);
                    for i in 0..rows {
                        b.d[i * g.inputs + i] = 1.0;
                    }
                    b
                } else {
                    bufs.remove(&f[1]).unwrap_or_else(|| zero(n))
                };
                ensure!(p.iter().all(|&i| i < src.w), "gather index past the source");
                let mut o = zero(n);
                for r in 0..rows {
                    for (k, &i) in p.iter().enumerate() {
                        o.d[r * n + k] = src.d[r * src.w + i];
                    }
                }
                if !first_gather {
                    out_handle = Some(f[0]);
                }
                first_gather = false;
                bufs.insert(f[0], o);
            }
            0x36 => {
                let (w, a, n) = (f[3] as usize, f[14] as usize, f[19] as usize);
                let src = bufs.entry(f[1]).or_insert_with(|| zero(w));
                ensure!(a + n <= src.w, "slice past the buffer");
                let mut o = zero(n);
                for r in 0..rows {
                    o.d[r * n..(r + 1) * n].copy_from_slice(&src.d[r * src.w + a..r * src.w + a + n]);
                }
                bufs.insert(f[0], o);
            }
            0x2e | 0x2f => {
                let (k, n) = (f[4] as usize, f[5] as usize);
                let off = const_off(f[2]);
                let wb = constants.get(off..off + 2 * k * n).ok_or_else(|| anyhow::anyhow!("weights out of range"))?;
                let wt: Vec<f32> = wb.chunks_exact(2).map(|c| crate::strands::f16(u16::from_le_bytes([c[0], c[1]]))).collect();
                // as K x N, row-major
                let w: Vec<f32> = if op.op == 0x2f { (0..k * n).map(|x| wt[(x % n) * k + x / n]).collect() } else { wt };
                let src = bufs.get(&f[1]).ok_or_else(|| anyhow::anyhow!("matmul input {:x} not set", f[1]))?;
                ensure!(src.w == k, "matmul width {} != {k}", src.w);
                let mut o = zero(n);
                o.d.par_chunks_mut(n).enumerate().for_each(|(r, out)| {
                    let x = &src.d[r * k..(r + 1) * k];
                    for (j, &xv) in x.iter().enumerate() {
                        if xv != 0.0 {
                            let row = &w[j * n..(j + 1) * n];
                            for (y, &wv) in out.iter_mut().zip(row) {
                                *y += xv * wv;
                            }
                        }
                    }
                });
                bufs.insert(f[0], o);
            }
            0x35 => {
                let (a, b) = (bufs.get(&f[5]).ok_or_else(|| anyhow::anyhow!("concat input"))?, bufs.get(&f[6]).ok_or_else(|| anyhow::anyhow!("concat input"))?);
                let w = a.w + b.w;
                let mut o = zero(w);
                for r in 0..rows {
                    o.d[r * w..r * w + a.w].copy_from_slice(&a.d[r * a.w..(r + 1) * a.w]);
                    o.d[r * w + a.w..(r + 1) * w].copy_from_slice(&b.d[r * b.w..(r + 1) * b.w]);
                }
                bufs.insert(f[0], o);
            }
            0x43 | 0x44 => {
                let (dsto, srco, n) = (f[2] as usize, f[3] as usize, f[4] as usize);
                let src = bufs.remove(&f[1]).ok_or_else(|| anyhow::anyhow!("place source {:x} not set", f[1]))?;
                ensure!(srco + n <= src.w, "place past the source");
                let min_w = if f[0] == 3 { g.outputs } else { dsto + n };
                let mut dst = bufs.remove(&f[0]).unwrap_or_else(|| zero(min_w));
                if dst.w < dsto + n {
                    let mut d2 = zero(dsto + n);
                    for r in 0..rows {
                        d2.d[r * d2.w..r * d2.w + dst.w].copy_from_slice(&dst.d[r * dst.w..(r + 1) * dst.w]);
                    }
                    dst = d2;
                }
                for r in 0..rows {
                    let s = &src.d[r * src.w + srco..r * src.w + srco + n];
                    let d = &mut dst.d[r * dst.w + dsto..r * dst.w + dsto + n];
                    if op.op == 0x43 {
                        d.copy_from_slice(s);
                    } else {
                        for (a, b) in d.iter_mut().zip(s) {
                            *a += b;
                        }
                    }
                }
                if f[1] != f[0] {
                    bufs.insert(f[1], src);
                }
                bufs.insert(f[0], dst);
            }
            x => bail!("op {x:#x} not supported"),
        }
    }
    let h = out_handle.ok_or_else(|| anyhow::anyhow!("no output gather"))?;
    let o = bufs.remove(&h).unwrap();
    ensure!(o.w == g.outputs, "output width {} != {}", o.w, g.outputs);
    Ok(o.d)
}

/// Graph vertex of each mesh vertex, from a head mesh's stream 8 (16 bytes
/// per vertex): `None` where the vertex is not driven.
pub fn vertex_map(stream8: &[u8], vertices: usize) -> Option<Vec<Option<u32>>> {
    let b = stream8.get(..16 * vertices)?;
    let map: Vec<Option<u32>> = b
        .chunks_exact(16)
        .map(|c| {
            let hi = u16::from_le_bytes([c[2], c[3]]);
            (hi != 0 && hi != 0xffff).then(|| hi as u32 - 1)
        })
        .collect();
    // the fourth word's high half is the tag 0xb600 on every vertex: a check
    // that this is a mapping stream and not blend indices
    let ok = b.chunks_exact(16).all(|c| u16::from_le_bytes([c[14], c[15]]) == 0xb600);
    ok.then_some(map)
}

/// A face network ready to use: its linear map and size.
pub struct FaceNet {
    /// Archive offset of the graph resource.
    pub graph: u64,
    pub inputs: usize,
    pub outputs: usize,
    /// `inputs` x `outputs`, row-major (see [`basis`]).
    pub basis: Vec<f32>,
}

impl FaceNet {
    pub fn vertices(&self) -> usize {
        self.outputs / 3
    }

    /// Offset of graph vertex `gv` for control `i` at weight 1.
    pub fn delta(&self, i: usize, gv: usize) -> [f32; 3] {
        let o = i * self.outputs + 3 * gv;
        [self.basis[o], self.basis[o + 1], self.basis[o + 2]]
    }
}

/// Name of control `i` in exports (the controls' own names are not known).
pub fn control_name(i: usize) -> String {
    format!("face_{i:03}")
}

/// Morph targets for one head geometry: one per control that moves it,
/// named by [`control_name`], offsets per mesh vertex in model space.
/// `map` is [`vertex_map`] of the geometry; the network used is the
/// smallest one that covers every graph vertex the mesh names.
pub fn morph_targets(nets: &[std::sync::Arc<FaceNet>], map: &[Option<u32>]) -> Vec<(String, Vec<[f32; 3]>)> {
    morph_targets_named(nets, map, None)
}

/// Like [`morph_targets`], using solver-derived human-readable names when
/// `names` is supplied (falling back to [`control_name`] for any out-of-range
/// index).
pub fn morph_targets_named(
    nets: &[std::sync::Arc<FaceNet>],
    map: &[Option<u32>],
    names: Option<&[String]>,
) -> Vec<(String, Vec<[f32; 3]>)> {
    let Some(top) = map.iter().flatten().max().copied() else { return Vec::new() };
    let Some(net) = nets.iter().find(|n| n.vertices() > top as usize) else { return Vec::new() };
    (0..net.inputs)
        .filter_map(|i| {
            let d: Vec<[f32; 3]> = map
                .iter()
                .map(|g| match g {
                    // below 0.01 mm: zero (keeps the sparse targets small)
                    Some(g) => net.delta(i, *g as usize).map(|x| if x.abs() < 1e-5 { 0.0 } else { x }),
                    None => [0.0; 3],
                })
                .collect();
            let name = names
                .and_then(|ns| ns.get(i))
                .cloned()
                .unwrap_or_else(|| control_name(i));
            d.iter().any(|x| x.iter().any(|&c| c != 0.0)).then_some((name, d))
        })
        .collect()
}
