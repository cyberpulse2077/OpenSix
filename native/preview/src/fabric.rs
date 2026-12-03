// The fabric of a garment preset, baked into the garment's colour texture: the tiling texture of each sub-material under its colour
// gradient, an optional pattern, the tint-mask layers (trims, washes, prints) and the three `speculartex` stages that the game's
// `ped_standard_muv` shader applies. Adapted from the library's `fabric.rs` (GPL-3.0, see third_party): the part that bakes the colour.
// Left out are the weave left to the shader, the metal and roughness texture, the seam stitches, dirt, sheen and the glass records.
// The textures come from the host's loader, because the worker has no index of the texture pools of its own.

use crate::matlib::{self, Library};
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

/// Shader slot of `speculartex` (`joaat("speculartex")`), whose R/G/B channels
/// drive Colour Set B wear, curvature Overlay, and Linear Light on
/// `ped_standard_muv`, and whose A channel carries the garment cutout / alpha
/// mask on `ped_standard_muv_cutout*` and `ped_standard_muv_alpha*`.
pub const SPECULAR_PARAM: &str = "c6f46e79";
/// Shader slot of `speculartex2` (`joaat("speculartex2")`), whose green channel
/// modulates roughness via pivoted Overlay on `ped_standard_muv`.
pub const SPECULAR2_PARAM: &str = "739e3d0d";
/// `joaat("hardalphablend")`: optional cutout edge-sharpening constant (0..1)
/// on `ped_standard_muv_cutout*`.
pub const HARD_ALPHA_BLEND_PARAM: &str = "e9437406";

/// `ped_standard_muv_cutout*` shader name hashes: Stage 1 discards on
/// `speculartex.A < 0.5`, Stage 2 combines `min(speculartex.A, tilematerialmap.A)`
/// with optional `hardalphablend` sharpening and discards at `< 0.5`.
pub const PED_MUV_CUTOUT_SHADERS: &[&str] = &[
    "c78a3e26", // ped_standard_muv_cutout
    "6f3c7994", // ped_standard_muv_cutout_secmo
    "6bbcfeda", // ped_standard_lod_muv_cutout
    "1df84fef", // ped_standard_muv_blendshape_cutout
];

/// `ped_standard_muv_alpha*` shader name hashes: opacity is
/// `speculartex.A * tilematerialmap.A`.
pub const PED_MUV_ALPHA_SHADERS: &[&str] = &[
    "1c43a65b", // ped_standard_muv_alpha
    "10cdeb80", // ped_standard_muv_alpha_secmo
    "9880a0c9", // ped_standard_muv_alpha_blendshape
    "ff74d1ad", // ped_standard_lod_muv_alpha
];

/// `ped_standard_muv*` opaque shader name hashes (layered fabric / wearable multi-UV shader variants).
const PED_MUV_OPAQUE_SHADERS: &[&str] = &[
    "d5ed50f4", // ped_standard_muv
    "dd5f5fb4", // ped_standard_muv_secmo
    "39ddb9ca", // ped_standard_muv_secmo (secondary motion: the skirts, sleeves and loose cloth of most garments)
    "73055d06", // ped_standard_muv_blendshape
    "ea8d09d0", // ped_standard_lod_muv
];

/// True when `shader_hash` is any `ped_standard_*muv*` shader (opaque, cutout or alpha).
pub fn is_muv_shader(shader_hash: &str) -> bool {
    PED_MUV_OPAQUE_SHADERS.contains(&shader_hash)
        || PED_MUV_CUTOUT_SHADERS.contains(&shader_hash)
        || PED_MUV_ALPHA_SHADERS.contains(&shader_hash)
        || game_core::names::shader(shader_hash).is_some_and(|n| n.contains("_muv"))
}

/// Apply `ped_standard_muv_cutout`'s `hardalphablend` sharpening around `0.5`:
/// `eps = max(1e-4, 1 - h)`, `lo = sat(0.5 - eps)`, `hi = sat(0.5 + eps)`,
/// `lerp(alpha, sat((alpha - lo) / (hi - lo)), h)`. No-op when `h <= 0`.
pub fn apply_hard_alpha_blend(alpha: f32, hard_alpha_blend: f32) -> f32 {
    let a = alpha.clamp(0.0, 1.0);
    let h = hard_alpha_blend.clamp(0.0, 1.0);
    if h <= 0.0 {
        return a;
    }
    let eps = (1.0 - h).max(1e-4);
    let lo = (0.5 - eps).clamp(0.0, 1.0);
    let hi = (0.5 + eps).clamp(0.0, 1.0);
    let sharp = ((a - lo) / (hi - lo)).clamp(0.0, 1.0);
    a + (sharp - a) * h
}

/// One channel of a tiling texture with its mip chain.
pub struct Tex {
    mips: Vec<(u32, u32, Vec<u8>)>,
}

impl Tex {
    fn new(w: u32, h: u32, px: Vec<u8>) -> Tex {
        let mut mips = vec![(w, h, px)];
        loop {
            let (pw, ph, p) = mips.last().unwrap();
            if *pw <= 1 && *ph <= 1 {
                break;
            }
            let (nw, nh) = ((*pw / 2).max(1), (*ph / 2).max(1));
            let mut n = Vec::with_capacity((nw * nh) as usize);
            for y in 0..nh {
                for x in 0..nw {
                    let at = |dx: u32, dy: u32| p[(((y * 2 + dy).min(ph - 1)) * pw + (x * 2 + dx).min(pw - 1)) as usize] as u32;
                    n.push(((at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1) + 2) / 4) as u8);
                }
            }
            mips.push((nw, nh, n));
        }
        Tex { mips }
    }

    fn level(&self, l: usize, u: f32, v: f32) -> f32 {
        let (w, h, p) = &self.mips[l];
        let (x, y) = (u * *w as f32 - 0.5, v * *h as f32 - 0.5);
        let (x0, y0) = (x.floor(), y.floor());
        let (fx, fy) = (x - x0, y - y0);
        let at = |dx: i64, dy: i64| p[((y0 as i64 + dy).rem_euclid(*h as i64) * *w as i64 + (x0 as i64 + dx).rem_euclid(*w as i64)) as usize] as f32;
        ((at(0, 0) * (1.0 - fx) + at(1, 0) * fx) * (1.0 - fy) + (at(0, 1) * (1.0 - fx) + at(1, 1) * fx) * fy) / 255.0
    }

    /// Mean value 0..1 (the last mip).
    pub fn mean(&self) -> f32 {
        self.mips.last().and_then(|l| l.2.first()).map_or(0.5, |&v| v as f32 / 255.0)
    }

    /// The top level as grey RGBA8, for a GPU texture.
    pub fn rgba(&self) -> (u32, u32, Vec<u8>) {
        let (w, h, p) = &self.mips[0];
        (*w, *h, p.iter().flat_map(|&v| [v, v, v, 255]).collect())
    }

    /// Value 0..1 at (u, v), repeating; `foot` = how much of the texture
    /// (in u, v units) one output texel covers.
    fn sample(&self, u: f32, v: f32, foot: f32) -> f32 {
        let lod = (foot * self.mips[0].0 as f32).max(1.0).log2().min((self.mips.len() - 1) as f32);
        let l = lod.floor() as usize;
        let a = self.level(l, u, v);
        if l + 1 >= self.mips.len() {
            return a;
        }
        a + (self.level(l + 1, u, v) - a) * (lod - l as f32)
    }
}

/// Four-channel RGBA8 tiling texture with its mip chain (for `tintablepatternmap`).
struct RgbaTex {
    mips: Vec<(u32, u32, Vec<u8>)>,
    srgb: bool,
}

impl RgbaTex {
    fn new(w: u32, h: u32, px: Vec<u8>, srgb: bool) -> RgbaTex {
        let mut mips = vec![(w, h, px)];
        loop {
            let (pw, ph, p) = mips.last().unwrap();
            if *pw <= 1 && *ph <= 1 {
                break;
            }
            let (nw, nh) = ((*pw / 2).max(1), (*ph / 2).max(1));
            let mut n = Vec::with_capacity((nw * nh * 4) as usize);
            for y in 0..nh {
                for x in 0..nw {
                    let mut sum = [2u32; 4];
                    for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                        let idx = ((((y * 2 + dy).min(ph - 1)) * pw + (x * 2 + dx).min(pw - 1)) * 4) as usize;
                        for ch in 0..4 {
                            sum[ch] += p[idx + ch] as u32;
                        }
                    }
                    for ch in 0..4 {
                        n.push((sum[ch] / 4) as u8);
                    }
                }
            }
            mips.push((nw, nh, n));
        }
        RgbaTex { mips, srgb }
    }

    fn level(&self, l: usize, u: f32, v: f32) -> [f32; 4] {
        let (w, h, p) = &self.mips[l];
        let (x, y) = (u * *w as f32 - 0.5, v * *h as f32 - 0.5);
        let (x0, y0) = (x.floor(), y.floor());
        let (fx, fy) = (x - x0, y - y0);
        let at = |dx: i64, dy: i64| {
            let i = (((y0 as i64 + dy).rem_euclid(*h as i64) * *w as i64 + (x0 as i64 + dx).rem_euclid(*w as i64)) * 4) as usize;
            [p[i] as f32, p[i + 1] as f32, p[i + 2] as f32, p[i + 3] as f32]
        };
        let (c00, c10, c01, c11) = (at(0, 0), at(1, 0), at(0, 1), at(1, 1));
        std::array::from_fn(|ch| {
            let v = ((c00[ch] * (1.0 - fx) + c10[ch] * fx) * (1.0 - fy) + (c01[ch] * (1.0 - fx) + c11[ch] * fx) * fy) / 255.0;
            if self.srgb && ch < 3 { srgb_to_linear(v) } else { v }
        })
    }

    fn sample(&self, u: f32, v: f32, foot: f32) -> [f32; 4] {
        let lod = (foot * self.mips[0].0 as f32).max(1.0).log2().min((self.mips.len() - 1) as f32);
        let l = lod.floor() as usize;
        let a = self.level(l, u, v);
        if l + 1 >= self.mips.len() {
            return a;
        }
        let b = self.level(l + 1, u, v);
        let f = lod - l as f32;
        std::array::from_fn(|ch| a[ch] + (b[ch] - a[ch]) * f)
    }
}

struct PatternLayer {
    map: Arc<RgbaTex>,
    opacity: f32,
    scale: [f32; 2],
    rot: (f32, f32),
    shift: [f32; 2],
    /// Colour Set A `tintablepatterntint[0..2]` (linear stops + alpha 0..1).
    tints: [Option<([[f32; 3]; 3], f32)>; 3],
    /// Colour Set B `tintablepatterntint[3..5]` (linear stops + alpha 0..1).
    tints_b: [Option<([[f32; 3]; 3], f32)>; 3],
}

struct Layer {
    mask: Arc<Tex>,
    /// gradient stops of the tint (linear) and its weight (opacity x alpha)
    stops: [[f32; 3]; 3],
    weight: f32,
    /// Colour Set B (`tintmasktint[4 + L]`): stops (linear) and weight (opacity x alpha)
    stops_b: Option<([[f32; 3]; 3], f32)>,
    invert: bool,
    scale: [f32; 2],
    rot: (f32, f32),
    shift: [f32; 2],
}

#[derive(Default)]
struct Sub {
    stops: Option<[[f32; 3]; 3]>,
    alpha: f32,
    /// Colour Set B (`tiletint[2]`): stops (linear) and alpha.
    stops_b: Option<[[f32; 3]; 3]>,
    alpha_b: f32,
    tile: Option<Arc<Tex>>,
    /// The tile's material map alpha: how much of the glass shader's opacity the texel has.
    cover: Option<Arc<Tex>>,
    scale: f32,
    rot: (f32, f32),
    pattern: Option<PatternLayer>,
    layers: Vec<Layer>,
    /// `curvatureblendamount` (`58645355`)
    curv_blend: f32,
    /// `curvaturemultiplier` (`fb7f02d8`)
    curv_mult: f32,
    /// `abrasionmapblendamount` (`2830b00c`): Linear Light blend weight for `speculartex.B`
    detail_blend: f32,
}

/// What a garment preset says about its eight sub-materials.
pub struct Fabric {
    subs: Vec<Sub>,
    /// `albedovariationblendamount` (`8dffd2cd`): Colour Set B weight x `speculartex.R`.
    albedo_var: f32,
    /// `srgb_to_linear(curvatureblendmidtone)` (`8d9c4984`): curvature Overlay pivot in linear space.
    curv_pivot_lin: f32,
    /// `abrasionmapblendmidtone` (`7d578005`): Linear Light pivot for `speculartex.B`.
    detail_pivot: f32,
}

/// The tiling, mask and pattern textures of a preset, decoded on demand by the host: its loader returns the first mip as RGBA8 and
/// whether the stored format is sRGB. Each is decoded once.
pub struct Textures<'a> {
    load: Box<dyn Fn(u64) -> Option<(u32, u32, Vec<u8>, bool)> + 'a>,
    plain: RefCell<HashMap<(u64, usize), Option<Arc<Tex>>>>,
    rgba: RefCell<HashMap<u64, Option<Arc<RgbaTex>>>>,
    /// The hashes asked for that the loader could not supply.
    pub missing: RefCell<Vec<u64>>,
}

impl<'a> Textures<'a> {
    pub fn new(load: impl Fn(u64) -> Option<(u32, u32, Vec<u8>, bool)> + 'a) -> Self {
        Textures { load: Box::new(load), plain: Default::default(), rgba: Default::default(), missing: Default::default() }
    }

    /// One channel (0 = red, 1 = green, 3 = alpha) of a texture.
    fn channel(&self, hash: &str, channel: usize) -> Option<Arc<Tex>> {
        let h = u64::from_str_radix(hash, 16).ok().filter(|&h| h != 0)?;
        if let Some(t) = self.plain.borrow().get(&(h, channel)) {
            return t.clone();
        }
        let t = (self.load)(h).map(|(w, hh, rgba, _)| Arc::new(Tex::new(w, hh, rgba.chunks_exact(4).map(|p| p[channel]).collect())));
        if t.is_none() {
            self.missing.borrow_mut().push(h);
        }
        self.plain.borrow_mut().insert((h, channel), t.clone());
        t
    }

    fn full(&self, hash: &str) -> Option<Arc<RgbaTex>> {
        let h = u64::from_str_radix(hash, 16).ok().filter(|&h| h != 0)?;
        if let Some(t) = self.rgba.borrow().get(&h) {
            return t.clone();
        }
        let t = (self.load)(h).map(|(w, hh, rgba, srgb)| Arc::new(RgbaTex::new(w, hh, rgba, srgb)));
        if t.is_none() {
            self.missing.borrow_mut().push(h);
        }
        self.rgba.borrow_mut().insert(h, t.clone());
        t
    }
}

impl Fabric {
    /// The fabric of garment preset `preset`; None when the library does not hold it or nothing in it has a colour.
    pub fn from_library(lib: &Library, preset: u32, tex: &Textures) -> Option<Fabric> {
        lib.presets.get(&preset)?;
        let sc = |r: Option<f32>| r.map_or((0.0, 1.0), |r| r.sin_cos());
        let pwear = lib.preset_wear(preset);
        let mut subs = Vec::new();
        for s in 0..8 {
            let Some(c) = lib.colour(preset, s, 0) else {
                subs.push(Sub::default());
                continue;
            };
            let cb = lib.colour(preset, s, 2).filter(|x| x[0] != 0 || x[1] != 0 || x[2] != 0 || x[3] != 0);
            let tile = lib.tile(preset, s);
            let scale = tile.as_ref().and_then(|t| t.scale).unwrap_or(1.0);
            let sw = lib.sub_wear(preset, s);
            let pattern = lib.pattern(preset, s).and_then(|pat| {
                let map = tex.full(&pat.map)?;
                let mk_tint = |c: Option<[u8; 4]>| c.filter(|x| x[3] > 0).map(|x| (matlib::stops([x[0], x[1], x[2]]), x[3] as f32 / 255.0));
                Some(PatternLayer {
                    map,
                    opacity: pat.opacity,
                    scale: [pat.scale[0].unwrap_or(scale), pat.scale[1].or(pat.scale[0]).unwrap_or(scale)],
                    rot: sc(pat.rotation),
                    shift: [pat.translation[0].unwrap_or(0.0), pat.translation[1].unwrap_or(0.0)],
                    tints: pat.tints.map(mk_tint),
                    tints_b: pat.tints2.map(mk_tint),
                })
            });
            let layers = lib
                .layers(preset, s)
                .into_iter()
                .filter_map(|l| {
                    let (stops, weight) = match l.tint {
                        Some(tint) if l.opacity > 0.0 => (matlib::stops([tint[0], tint[1], tint[2]]), l.opacity * tint[3] as f32 / 255.0),
                        _ => ([[0.0; 3]; 3], 0.0),
                    };
                    let stops_b = l.tint2.filter(|t| t[3] > 0 && l.opacity > 0.0).map(|t| (matlib::stops([t[0], t[1], t[2]]), l.opacity * t[3] as f32 / 255.0));
                    if weight <= 0.0 && stops_b.is_none() {
                        return None;
                    }
                    Some(Layer {
                        mask: tex.channel(&l.mask_map, 0)?,
                        stops,
                        weight,
                        stops_b,
                        invert: l.invert,
                        scale: [l.scale[0].unwrap_or(scale), l.scale[1].or(l.scale[0]).unwrap_or(scale)],
                        rot: sc(l.rotation),
                        shift: [l.translation[0].unwrap_or(0.0), l.translation[1].unwrap_or(0.0)],
                    })
                })
                .collect();
            subs.push(Sub {
                stops: Some(matlib::stops([c[0], c[1], c[2]])),
                alpha: c[3] as f32 / 255.0,
                stops_b: cb.map(|x| matlib::stops([x[0], x[1], x[2]])),
                alpha_b: cb.map_or(0.0, |x| x[3] as f32 / 255.0),
                tile: tile.as_ref().and_then(|t| tex.channel(&t.material_map, 1)),
                cover: tile.as_ref().and_then(|t| tex.channel(&t.material_map, 3)),
                scale,
                rot: sc(tile.as_ref().and_then(|t| t.rotation)),
                pattern,
                layers,
                curv_blend: sw.curv_blend,
                curv_mult: sw.curv_mult,
                detail_blend: sw.detail_blend,
            });
        }
        subs.iter().any(|s| s.stops.is_some()).then(|| Fabric { subs, albedo_var: pwear.albedo_var, curv_pivot_lin: srgb_to_linear(pwear.curv_pivot), detail_pivot: pwear.detail_pivot })
    }

    /// The base colour of sub-material `s` (sRGB), for reports.
    pub fn colour(&self, s: usize) -> Option<[u8; 3]> {
        let stops = self.subs.get(s)?.stops?;
        Some(stops[1].map(|c| (srgb(c) * 255.0 + 0.5).clamp(0.0, 255.0) as u8))
    }
}

fn gradient(stops: &[[f32; 3]; 3], g: f32) -> [f32; 3] {
    let (a, b, t) = if g < 0.5 { (&stops[0], &stops[1], 2.0 * g) } else { (&stops[1], &stops[2], 2.0 * (g - 0.5)) };
    [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * t)
}

fn srgb_to_linear(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    if x <= 0.04045 { x / 12.92 } else { ((x + 0.055) / 1.055).powf(2.4) }
}

fn srgb(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    if x <= 0.003_130_8 { x * 12.92 } else { 1.055 * x.powf(1.0 / 2.4) - 0.055 }
}

fn overlay_scalar(base: f32, blend: f32) -> f32 {
    if base < 0.5 { 2.0 * base * blend } else { 1.0 - 2.0 * (1.0 - base) * (1.0 - blend) }
}

fn sample_rgba_bilinear(w: u32, h: u32, px: &[u8], u: f32, v: f32) -> [f32; 4] {
    let x = (u * w as f32 - 0.5).clamp(0.0, (w.saturating_sub(1)) as f32);
    let y = (v * h as f32 - 0.5).clamp(0.0, (h.saturating_sub(1)) as f32);
    let x0 = x.floor() as u32;
    let y0 = y.floor() as u32;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let fx = x - x0 as f32;
    let fy = y - y0 as f32;
    let at = |ix: u32, iy: u32| {
        let i = ((iy * w + ix) * 4) as usize;
        [px[i] as f32, px[i + 1] as f32, px[i + 2] as f32, px[i + 3] as f32]
    };
    let (c00, c10, c01, c11) = (at(x0, y0), at(x1, y0), at(x0, y1), at(x1, y1));
    std::array::from_fn(|ch| ((c00[ch] * (1.0 - fx) + c10[ch] * fx) * (1.0 - fy) + (c01[ch] * (1.0 - fx) + c11[ch] * fx) * fy) / 255.0)
}

impl Fabric {
    fn sub_or_first(&self, s: usize) -> Option<&Sub> {
        self.subs.get(s).filter(|x| x.stops.is_some()).or_else(|| self.subs.iter().find(|x| x.stops.is_some()))
    }


    /// Evaluate Colour Set A (and optional Colour Set B) in linear RGB for
    /// sub-material `s` at tiling UV `uv`; `foot` = the tiling-UV distance one
    /// output texel covers. `flat` takes the tile at its mean value (the shader
    /// draws its weave).
    fn colour_sets(&self, sub: &Sub, uv: [f32; 2], foot: f32, flat: bool, want_b: bool) -> ([f32; 3], Option<[f32; 3]>) {
        let stops = sub.stops.as_ref().unwrap();
        let turn = |p: [f32; 2], (sn, cs): (f32, f32)| [p[0] * cs - p[1] * sn, p[0] * sn + p[1] * cs];
        let g = match &sub.tile {
            Some(t) => {
                let p = turn([uv[0] * sub.scale, uv[1] * sub.scale], sub.rot);
                if flat { t.mean() } else { t.sample(p[0], p[1], foot * sub.scale.abs()) }
            }
            None => 0.5,
        };
        let eval_set = |base_stops: &[[f32; 3]; 3], base_alpha: f32, is_b: bool| -> [f32; 3] {
            let mut c = gradient(base_stops, g).map(|x| x * base_alpha + (1.0 - base_alpha) * g);
            if let Some(pat) = &sub.pattern {
                let p = turn([uv[0] * pat.scale[0], uv[1] * pat.scale[1]], pat.rot);
                let rgba = pat.map.sample(p[0] + pat.shift[0], p[1] + pat.shift[1], foot * pat.scale[0].abs().max(pat.scale[1].abs()));
                let tints = if is_b && pat.tints_b[0].is_some() { &pat.tints_b } else { &pat.tints };
                let p_col = if let Some((st0, a0)) = tints[0] {
                    let g_pat = overlay_scalar(g, rgba[1]);
                    let k0 = gradient(&st0, g_pat);
                    let mut pc = [0, 1, 2].map(|i| rgba[i] * (1.0 - a0) + k0[i] * a0);
                    if let Some((st1, a1)) = tints[1] {
                        let t1 = (a1 * rgba[0]).clamp(0.0, 1.0);
                        let k1 = gradient(&st1, g_pat);
                        pc = [0, 1, 2].map(|i| pc[i] + (k1[i] - pc[i]) * t1);
                    }
                    if let Some((st2, a2)) = tints[2] {
                        let t2 = (a2 * rgba[2]).clamp(0.0, 1.0);
                        let k2 = gradient(&st2, g_pat);
                        pc = [0, 1, 2].map(|i| pc[i] + (k2[i] - pc[i]) * t2);
                    }
                    pc
                } else {
                    [0, 1, 2].map(|i| overlay_scalar(g, rgba[i]))
                };
                let w = (pat.opacity * rgba[3]).clamp(0.0, 1.0);
                c = [0, 1, 2].map(|i| c[i] + (p_col[i] - c[i]) * w);
            }
            for l in &sub.layers {
                let (l_stops, l_weight) = if is_b {
                    match l.stops_b {
                        Some((st, w)) => (st, w),
                        None => continue,
                    }
                } else {
                    if l.weight <= 0.0 {
                        continue;
                    }
                    (l.stops, l.weight)
                };
                let p = turn([uv[0] * l.scale[0], uv[1] * l.scale[1]], l.rot);
                let m = l.mask.sample(p[0] + l.shift[0], p[1] + l.shift[1], foot * l.scale[0].abs().max(l.scale[1].abs()));
                let t = (if l.invert { 1.0 - m } else { m }) * l_weight;
                let k = gradient(&l_stops, g);
                c = [0, 1, 2].map(|i| c[i] + (k[i] - c[i]) * t);
            }
            c
        };
        let ca = eval_set(stops, sub.alpha, false);
        let cb = if want_b { sub.stops_b.as_ref().map(|sb| eval_set(sb, sub.alpha_b, true)) } else { None };
        (ca, cb)
    }

    /// Apply the three `speculartex` (`c6f46e79`) albedo stages on linear RGB:
    /// 1. `spec.R` x `albedovariationblendamount` -> Colour Set B lerp
    /// 2. `spec.G` -> curvature gain S-curve + sRGB to linear + pivoted Overlay
    /// 3. `spec.B` -> pivoted Linear Light
    fn apply_specular(&self, sub: &Sub, mut c: [f32; 3], cb: Option<[f32; 3]>, spec_rgb: [f32; 3]) -> [f32; 3] {
        // 1. Colour Set B blend via speculartex.R
        if let Some(cb) = cb {
            let w = (self.albedo_var * spec_rgb[0]).clamp(0.0, 1.0);
            if w > 0.0 {
                c = [0, 1, 2].map(|i| c[i] + (cb[i] - c[i]) * w);
            }
        }
        // 2. Curvature S-curve + sRGB to linear + pivoted Overlay via speculartex.G
        if sub.curv_blend != 0.0 {
            let g = spec_rgb[1].clamp(0.0, 1.0);
            let g_s = if sub.curv_mult == 0.0 {
                0.5
            } else {
                let t = if g < 0.5 { g } else { 1.0 - g };
                let p = (2.0 * t).powf(sub.curv_mult);
                if g < 0.5 { 0.5 * p } else { 1.0 - 0.5 * p }
            };
            let g_lin = srgb_to_linear(g_s);
            let piv = self.curv_pivot_lin.clamp(1e-4, 1.0 - 1e-4);
            let w = sub.curv_blend;
            c = [0, 1, 2].map(|i| {
                let ci = c[i];
                let ov = if ci < piv { (g_lin * ci) / piv } else { 1.0 - ((1.0 - g_lin) * (1.0 - ci)) / (1.0 - piv) };
                ci + (ov - ci) * w
            });
        }
        // 3. Pivoted Linear Light via speculartex.B
        if sub.detail_blend != 0.0 {
            let delta = 2.0 * (spec_rgb[2] - self.detail_pivot);
            let w = sub.detail_blend;
            c = [0, 1, 2].map(|i| {
                let ll = (c[i] + delta).clamp(0.0, 1.0);
                c[i] + (ll - c[i]) * w
            });
        }
        c
    }

    /// The tile's material map alpha of sub-material `s` at tiling UV `uv`
    /// (0..1); None when the sub-material has no tile.
    fn cover(&self, s: usize, uv: [f32; 2], foot: f32) -> Option<f32> {
        let sub = self.subs.get(s)?;
        let t = sub.cover.as_ref()?;
        let p = [uv[0] * sub.scale, uv[1] * sub.scale];
        let (sn, cs) = sub.rot;
        Some(t.sample(p[0] * cs - p[1] * sn, p[0] * sn + p[1] * cs, foot * sub.scale.abs()))
    }
}

/// One triangle of a garment for the bake: its corners in the texture (UV0)
/// and in the tiling space (UV1).
#[derive(Clone, Copy, Debug)]
pub struct Tri {
    pub uv0: [[f32; 2]; 3],
    pub uv1: [[f32; 2]; 3],
    /// The part number of its first vertex (the raw vertex colour's green
    /// byte / 4, 0-7).
    pub sub: u8,
    /// Its material has no `materialid` texture of its own (a lens that
    /// shares its frame's texture): its texels take `sub` even where the
    /// texture's map has one.
    pub per_vertex: bool,
    /// Its material is alpha-blended (`ped_standard_muv_alpha*`): its texels
    /// take `speculartex.A * tilematerialmap.A` as their alpha.
    pub glass: bool,
    /// Its material is cutout (`ped_standard_muv_cutout*`): its texels take
    /// `min(speculartex.A, tilematerialmap.A)` (with optional `hard_alpha`
    /// sharpening around 0.5) as their alpha.
    pub cutout: bool,
    /// `hardalphablend` (`e9437406`, 0..1) when `cutout` is true.
    pub hard_alpha: f32,
}

/// A baked garment texture.
pub struct Baked {
    pub w: u32,
    pub h: u32,
    /// RGBA8, sRGB colour.
    pub px: Vec<u8>,
}

/// Run `f(row, pixels)` over the rows of an RGBA8 image on every core.
fn rows_parallel(px: &mut [u8], row_len: usize, f: impl Fn(usize, &mut [u8]) + Sync) {
    let rows = px.len() / row_len.max(1);
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).clamp(1, 16);
    let per = rows.div_ceil(threads).max(1);
    std::thread::scope(|scope| {
        for (number, chunk) in px.chunks_mut(per * row_len).enumerate() {
            let f = &f;
            scope.spawn(move || {
                for (r, row) in chunk.chunks_exact_mut(row_len).enumerate() {
                    f(number * per + r, row);
                }
            });
        }
    });
}

/// Bake the fabric into a garment texture of the size of `speculartex` (or of the shade map without one), enlarged to about 2048 texels
/// so that the weave has room.
///
/// `spec` (`speculartex`, slot `c6f46e79`, RGBA8): its R, G and B channels drive the Colour Set B wear blend, the curvature Overlay and the
/// Linear Light, as in `ped_standard_muv`. Without it `shade` (`speculartex2`, slot `739e3d0d`, RGBA8) is a multiplier (G / 125).
/// `ids` is the garment's `materialid` texture (red channel x 63 is the sub-material of a texel); without it the sub-material is the
/// part number of each triangle. None when no triangle maps into the texture.
pub fn bake(
    sw: u32,
    sh: u32,
    shade: &[u8],
    spec: Option<(u32, u32, &[u8])>,
    tris: &[Tri],
    fab: &Fabric,
    ids: Option<(u32, u32, &[u8])>,
) -> Option<Baked> {
    let spec = spec.filter(|&(w, h, p)| w > 0 && h > 0 && p.len() >= (w * h * 4) as usize);
    let (bw, bh) = match spec {
        Some((w, h, _)) => (w, h),
        None => {
            if sw == 0 || sh == 0 || shade.len() < (sw * sh * 4) as usize {
                return None;
            }
            (sw, sh)
        }
    };
    let up = (2048 / bw.max(bh)).max(1);
    let (w, h) = (bw * up, bh * up);
    let n = (w * h) as usize;
    // the sub-material of every texel, from the materialid texture (nearest texel)
    let ids: Option<Vec<u8>> = ids.filter(|&(iw, ih, p)| iw > 0 && ih > 0 && p.len() >= (iw * ih * 4) as usize).map(|(iw, ih, p)| {
        let mut v = Vec::with_capacity(n);
        for y in 0..h {
            for x in 0..w {
                let (ix, iy) = ((x * iw / w).min(iw - 1), (y * ih / h).min(ih - 1));
                v.push(((p[((iy * iw + ix) * 4) as usize] as u32 * 63 + 127) / 255).min(7) as u8);
            }
        }
        v
    });
    // per texel: tiling UV, its footprint, sub-material (255 = no triangle)
    let mut uv = vec![[0f32; 2]; n];
    let mut foot = vec![0f32; n];
    let mut sub = vec![255u8; n];
    // texels whose sub-material is the triangle's part number (`per_vertex`)
    let mut own = vec![false; n];
    // texels of alpha-blended and cutout materials
    let mut clear = vec![false; n];
    let mut cut = vec![false; n];
    let mut hard = vec![0f32; n];
    for t in tris {
        let p = t.uv0.map(|q| [q[0] * w as f32, q[1] * h as f32]);
        let area = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[2][0] - p[0][0]) * (p[1][1] - p[0][1]);
        if area.abs() < 1e-6 || !area.is_finite() {
            continue;
        }
        let s = t.sub & 7;
        // how far the tiling UV moves per texel, along x and along y
        let d = |k: usize| {
            let (a, b) = (t.uv1[1][k] - t.uv1[0][k], t.uv1[2][k] - t.uv1[0][k]);
            [(a * (p[2][1] - p[0][1]) - b * (p[1][1] - p[0][1])) / area, (b * (p[1][0] - p[0][0]) - a * (p[2][0] - p[0][0])) / area]
        };
        let (du, dv) = (d(0), d(1));
        let f = (du[0] * du[0] + dv[0] * dv[0]).sqrt().max((du[1] * du[1] + dv[1] * dv[1]).sqrt());
        let (x0, x1) = (p.iter().map(|q| q[0]).fold(f32::MAX, f32::min).floor() as i64, p.iter().map(|q| q[0]).fold(f32::MIN, f32::max).ceil() as i64);
        let (y0, y1) = (p.iter().map(|q| q[1]).fold(f32::MAX, f32::min).floor() as i64, p.iter().map(|q| q[1]).fold(f32::MIN, f32::max).ceil() as i64);
        if (x1 - x0) > 4 * w as i64 || (y1 - y0) > 4 * h as i64 {
            continue;
        }
        for y in y0..=y1 {
            for x in x0..=x1 {
                let q = [x as f32 + 0.5, y as f32 + 0.5];
                let b1 = ((q[0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[2][0] - p[0][0]) * (q[1] - p[0][1])) / area;
                let b2 = ((p[1][0] - p[0][0]) * (q[1] - p[0][1]) - (q[0] - p[0][0]) * (p[1][1] - p[0][1])) / area;
                // half a texel of slack, so neighbouring triangles leave no holes
                let e = 0.5 / area.abs().sqrt().max(1.0);
                if b1 < -e || b2 < -e || b1 + b2 > 1.0 + e {
                    continue;
                }
                let k = (y.rem_euclid(h as i64) * w as i64 + x.rem_euclid(w as i64)) as usize;
                uv[k] = [0, 1].map(|i| t.uv1[0][i] + (t.uv1[1][i] - t.uv1[0][i]) * b1 + (t.uv1[2][i] - t.uv1[0][i]) * b2);
                foot[k] = f;
                sub[k] = s;
                own[k] = t.per_vertex;
                clear[k] = t.glass;
                cut[k] = t.cutout;
                hard[k] = t.hard_alpha;
            }
        }
    }
    if sub.iter().all(|&s| s == 255) {
        return None;
    }
    // grow the islands a few texels into the gutters (filtering and mips reach there)
    for _ in 0..4 {
        let prev = sub.clone();
        for y in 0..h as i64 {
            for x in 0..w as i64 {
                let k = (y * w as i64 + x) as usize;
                if prev[k] != 255 {
                    continue;
                }
                for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                    let j = ((y + dy).rem_euclid(h as i64) * w as i64 + (x + dx).rem_euclid(w as i64)) as usize;
                    if prev[j] != 255 {
                        (uv[k], foot[k], sub[k], own[k], clear[k], cut[k], hard[k]) = (uv[j], foot[j], prev[j], own[j], clear[j], cut[j], hard[j]);
                        break;
                    }
                }
            }
        }
    }
    let sub_at = |k: usize| match (&ids, sub[k]) {
        (Some(v), _) if !own[k] => v[k] as usize,
        (Some(_), s) => s as usize,
        (None, 255) => 0,
        (None, s) => s as usize,
    };
    let mut px = vec![0u8; n * 4];
    rows_parallel(&mut px, 4 * w as usize, |y, row| {
        let vf = (y as f32 + 0.5) / h as f32;
        for x in 0..w as usize {
            let k = y * w as usize + x;
            let s = sub_at(k);
            let sub_rec = fab.sub_or_first(s);
            let spec_a = if let Some((spw, sph, spx)) = spec {
                let uf = (x as f32 + 0.5) / w as f32;
                let sp = sample_rgba_bilinear(spw, sph, spx, uf, vf);
                let want_b = fab.albedo_var > 0.0 && sp[0] > 0.0;
                let c = if let Some(sr) = sub_rec {
                    let (ca, cb) = if sub[k] == 255 {
                        (sr.stops.unwrap()[1], want_b.then(|| sr.stops_b.map(|b| b[1])).flatten())
                    } else {
                        fab.colour_sets(sr, uv[k], foot[k], false, want_b)
                    };
                    fab.apply_specular(sr, ca, cb, [sp[0], sp[1], sp[2]])
                } else {
                    [0.5; 3]
                };
                for i in 0..3 {
                    row[x * 4 + i] = (srgb(c[i]) * 255.0 + 0.5).clamp(0.0, 255.0) as u8;
                }
                sp[3]
            } else {
                // without `speculartex` the shade map's green channel (about 125 on plain cloth) multiplies the colour
                let c = if let Some(sr) = sub_rec {
                    if sub[k] == 255 { sr.stops.unwrap()[1] } else { fab.colour_sets(sr, uv[k], foot[k], false, false).0 }
                } else {
                    [0.5; 3]
                };
                let g = shade[((y as u32 / up) * sw + x as u32 / up) as usize * 4 + 1] as f32 / 125.0;
                for i in 0..3 {
                    row[x * 4 + i] = (srgb(c[i]) * g * 255.0).min(255.0) as u8;
                }
                1.0
            };
            row[x * 4 + 3] = if cut[k] {
                // `ped_standard_muv_cutout*`: min(speculartex.A, tilematerialmap.A), sharpened by `hardalphablend` around 0.5
                let tile_a = if sub[k] == 255 { 1.0 } else { fab.cover(s, uv[k], foot[k]).unwrap_or(1.0) };
                (apply_hard_alpha_blend(spec_a.min(tile_a), hard[k]) * 255.0 + 0.5).clamp(0.0, 255.0) as u8
            } else if clear[k] {
                // `ped_standard_muv_alpha*`: speculartex.A * tilematerialmap.A
                let tile_a = if sub[k] == 255 { 1.0 } else { fab.cover(s, uv[k], foot[k]).unwrap_or(1.0) };
                ((spec_a * tile_a).clamp(0.0, 1.0) * 255.0 + 0.5) as u8
            } else {
                255
            };
        }
    });
    Some(Baked { w, h, px })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flat_fabric(colour: [u8; 3]) -> Fabric {
        let sub = Sub { stops: Some(matlib::stops(colour)), alpha: 1.0, scale: 1.0, rot: (0.0, 1.0), ..Default::default() };
        Fabric { subs: vec![sub], albedo_var: 0.0, curv_pivot_lin: 0.5, detail_pivot: 0.5 }
    }

    // two triangles that cover the whole texture, with the tiling space equal to the texture space
    fn square() -> Vec<Tri> {
        let corner = |x: f32, y: f32| [x, y];
        let tri = |a, b, c| Tri { uv0: [a, b, c], uv1: [a, b, c], sub: 0, per_vertex: false, glass: false, cutout: false, hard_alpha: 0.0 };
        vec![
            tri(corner(0.0, 0.0), corner(1.0, 0.0), corner(1.0, 1.0)),
            tri(corner(0.0, 0.0), corner(1.0, 1.0), corner(0.0, 1.0)),
        ]
    }

    #[test]
    fn a_tile_less_sub_material_bakes_to_its_colour() {
        let fab = flat_fabric([13, 28, 140]);
        let shade = vec![255u8; 4 * 4 * 4];
        // without speculartex the shade map's green channel (125 on plain cloth) multiplies the colour, so 125 leaves it as it is
        let shade: Vec<u8> = shade.chunks_exact(4).flat_map(|_| [255, 125, 0, 127]).collect();
        let baked = bake(4, 4, &shade, None, &square(), &fab, None).unwrap();
        assert_eq!((baked.w, baked.h), (2048, 2048));
        let at = (1024 * 2048 + 1024) * 4;
        let [r, g, b] = [baked.px[at], baked.px[at + 1], baked.px[at + 2]];
        // the gradient mid stop at mid grey is the colour itself
        assert!((r as i32 - 13).abs() <= 2 && (g as i32 - 28).abs() <= 2 && (b as i32 - 140).abs() <= 2, "{r} {g} {b}");
        assert_eq!(baked.px[at + 3], 255);
    }

    #[test]
    fn nothing_bakes_without_a_triangle_in_the_texture() {
        let fab = flat_fabric([200, 0, 0]);
        let shade = vec![0u8; 4 * 4 * 4];
        assert!(bake(4, 4, &shade, None, &[], &fab, None).is_none());
    }

    #[test]
    fn each_texture_is_loaded_once_and_a_missing_one_is_reported() {
        let calls = std::cell::Cell::new(0);
        let textures = Textures::new(|hash| {
            calls.set(calls.get() + 1);
            (hash == 5).then(|| (1, 1, vec![10, 20, 30, 40], false))
        });
        assert!(textures.channel("0000000000000005", 1).is_some());
        assert!(textures.channel("0000000000000005", 1).is_some());
        assert!(textures.channel("0000000000000006", 1).is_none());
        assert_eq!(calls.get(), 2);
        assert_eq!(*textures.missing.borrow(), vec![6]);
    }
}
