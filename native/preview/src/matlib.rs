// Layered-material library of the game's clothing (`ped_standard_muv`): the colour, tile, tint-mask layers and wear numbers that a
// wardrobe item's GarmentPreset (`e13ebaf8`) selects. Adapted from a third-party decoder's `matlib.rs` (GPL-3.0, see third_party): the part of
// it that reads a parsed library file and answers per-sub-material questions. Loading the files from the archives, the weapon index
// and the transmission records are left out; the host supplies the file's bytes.
//
// Layered-material libraries: the data behind the per-material parameter
// block of the clothing and weapon shaders (`ped_standard_muv`, `weapon`).
//
// Those shaders bind no colour texture. A material has up to 8
// sub-materials (picked per vertex or by the `materialid` texture) and the
// game builds one parameter block per material from a **layered preset**:
// `0xF00` bytes for clothing (`ped_standard_muv*`, tail holds preset wear
// pivots, stitches, dirt, sheen/anisotropy and cloth wind) and `0xFD0` bytes
// for weapons (`weapon`, tail holds per-sub-material abrasion colour,
// metallic/roughness/height/roughness-variation-blend and threshold range).
// The presets live in two PSO files of data.rpf with root struct
// `8419ab01`: a large one for clothing (7,994 base materials, 13,071
// presets) and a small one for weapons (556 / 2,635). The root holds four
// hash maps keyed by a name hash:
//
// ```text
// 42fa4d39 -> 6cc4c278 base material (a fabric, a leather, a metal):
//                      03e52760 = its tile, 04be3aea = its profile (or 0)
// fd540657 -> 756aef9c layered preset: per sub-material 4a1ebc36 = base
//                      material, 4bee7340 = tile override, cfc17384 =
//                      profile override (0 = none), plus parameter overrides
// 951cf6e3 -> 83021d7a tile: the tiling surface textures `tilematerialmap`
//                      and `tilenormalmap` with `tilescale`, `tilesheen` ...
// 2d71e4f7 -> 440c9ecb profile: scattering / absorption / transmission
//                      numbers (not interpreted)
// ```
//
// Every record is four parameter lists: floats `1652fce8`, textures
// `0f208402` (64-bit texture hash), colours `fc24d9c5` (u32 0xAABBGGRR: red in the low byte) and
// ints `9f6b5b03`. A parameter is `Name` (joaat of a lower-case name;
// recovered names live in `names::DERIVED`), `Index`
// (element of an array parameter, 255 = scalar), `Value` and `aadeb53e`,
// the sub-material 0..7 (255 = the whole record).
//
// What points at a preset:
// - a wardrobe item's `GarmentPreset` (`e13ebaf8`): clothing library;
// - a weapon family file's component record `85492dc3`, field `72f5e33e`
//   (its `873ef899` is the joaat of the component's model name, e.g.
//   `w_ar_adb_01_barrel_01`; 972 of 1,006 resolve to a model), and its
//   variant record `6724161c`: `14b064c2` = preset, `c763edb4` = the part
//   the variant recolours (`frame`, `body` ...): weapon library.
//
// Colour (read from the game's block builder): parameter `tiletint`
// (`f574261b`) has four entries per sub-material. Entry 0 is the base colour; the game
// blends it towards entry 1 by a runtime entity wear/variation byte
// (0 = entry 0, 255 = entry 1; static/fallback builders pass 0, and a wardrobe
// item's `Tint0..2` bytes are unrelated). The blended sRGB
// colour is expanded to the three stops of the shader's gradient map
// ([`stops`]). Entries 2 and 3 give a second colour set the same way. A
// preset's own entry wins; without one the sub-material's base material
// supplies it.
//
// Tint-mask layers (read from the clothing pixel shader and the block
// builder; [`Library::layers`]): over the base colour the shader lays up
// to four layers per sub-material. Layer L has a mask texture
// `tintmaskmap[L]` (red channel), sampled on the tiling UV set through
// its own transform (`tintmaskscale[2L, 2L+1]`, `tintmaskrotation[L]`,
// `tintmasktranslation[2L, 2L+1]`), an opacity `tintmaskopacity[L]`, a
// flag word `tintmaskflags[L]` (bit 2 inverts the mask) and a colour
// `tintmasktint[L]` that is expanded to gradient stops like the base
// colour. In order L = 0..3:
//
// ```text
// m = invert ? 1 - mask : mask
// t = m * opacity * tint.alpha
// colour = lerp(colour, gradient(tint, g), t)        // g: the tile's grey value
// ```
//
// `tintmasktint[4 + L]` is layer L's colour in the second colour set
// (the one built on `tiletint[2..3]`). Over the tile's base colour, a
// sub-material may also apply `tintablepatternmap` (`f4f6bfcc`): either
// a full-colour overlay print (when `tintablepatterntint[0]` alpha is 0)
// or a 3-channel tinted pattern (`tintablepatterntint[0..2]` for set A,
// `[3..5]` for set B), blended by `tintablepatternopacity * pattern.a`.
//
// `speculartex` (`c6f46e79`) then modulates linear albedo in three stages
// (decoded from `ped_standard_muv` and the `0xF00` block builder):
// 1. **R (colour set B):** `lerp(col_A, col_B, albedovariationblendamount * R)`.
// 2. **G (curvature):** symmetric gain S-curve with `curvaturemultiplier`,
//    sRGB→linear, then pivoted Overlay against `srgb_to_linear(curvatureblendmidtone)`
//    (`8d9c4984`) with weight `curvatureblendamount`.
// 3. **B (abrasion linear light):** `saturate(c + 2 * (B - abrasionmapblendmidtone))`
//    (`7d578005`) with weight `abrasionmapblendamount` (`2830b00c`).
// (`speculartex2`, `739e3d0d`, carries dirt / roughness / sheen / micro-normal
// masks on `ped_standard_muv`, not albedo.)
// The other colour parameters are `stitchtint` (3, per preset), `dirttint`,
// `sheencolor`, `engravingcolor`.
//
// Stitches, abrasion, sheen and anisotropy (decoded from `ped_standard_muv`,
// `ped_standard_muv_anisotropy_sheen` and `weapon` pixel shaders):
// - **Clothing stitches:** sampled on `TEXCOORD_2` from `ped_stitches_d`
//   (RGBA: tint1 mask, greyscale, tint2 mask, coverage), `ped_stitches_n`
//   (tangent normal) and `ped_stitches_ma` (`dmask:0x3`: R = metallic, G =
//   roughness), composited with weight `stitchesblendamount * ped_stitches_d.A`
//   (and wetness/porosity neutralized toward `126/255`).
// - **Weapon abrasion (`0xFD0` tail):** `speculartex.B` compared against
//   `abrasionthreshold` ± `abrasionthresholdrange` produces a smoothstep wear
//   mask that blends albedo toward `abrasioncolor`, metallic toward
//   `abrasionmetallic`, roughness toward `lerp(abrasionroughness,
//   Overlay(abrasionroughness, tile_roughness), abrasionroughnessvariationblendamount)`,
//   and height toward `abrasionheight`.
// - **Clothing sheen & anisotropy:** `ped_standard_muv_anisotropy_sheen`
//   writes `GBuffer5` with sheen-only (type 7, gated by `sheencutoffthreshold`,
//   colour `lerp(sqrt(albedo), sheencolor, sheenblend) * mask`, alpha
//   `sheenfallbackroughness + spec_AA`, albedo scaled by `sheenfadealbedo`),
//   anisotropy-only (type 2, tangent frame + signed anisotropy), or combined
//   (type 18, RG anisotropy + BA RGB555 sRGB sheen colour).
//
// Defaults ([`Defaults`]): a parameter that neither a preset nor its base
// material sets takes the game's default, from the file
// `$(target)/data/dynamic_art/muv_parameter_default_values` (content type
// `DYNAMIC_ART_MUV_PARAMETER_DEFAULTS_FILE`, a PSO in data.rpf that only
// the archive's table of contents reaches). Its root `e5f515b3` holds the
// same four lists as a record, as maps from parameter name to one value
// (no index or sub-material). The game builds its starting parameter
// blocks from them; a name missing from the file is 0.

use game_core::meta7a::{field_name, Meta};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

/// Root struct of a library file.
pub const ROOT: u32 = 0x8419_ab01;
pub const BASE: u32 = 0x6cc4_c278;
pub const PRESET: u32 = 0x756a_ef9c;
pub const TILE: u32 = 0x8302_1d7a;
pub const PROFILE: u32 = 0x440c_9ecb;
/// The colour parameter: 4 entries per sub-material.
pub const COLOUR: u32 = 0xf574_261b;
/// `abrasionmetallic` (`0e555ef5`) and `abrasionroughness` (`83472381`):
/// packed alongside `abrasionheight` (`c6646f71`, default `0.494118` =
/// `126/255`) and `abrasioncolor` (`6fdc43f9`) by the weapon material block
/// builder after `abrasionthreshold` (`42a9cc0c`) and
/// `abrasionthresholdrange` (`444977ac`).
pub const METALLIC: u32 = 0x0e55_5ef5;
pub const ROUGHNESS: u32 = 0x8347_2381;
/// Weapon abrasion height (`abrasionheight`, default `0.494118` = `126/255`).
pub const ABRASION_HEIGHT: u32 = 0xc664_6f71;
/// Weapon abrasion roughness variation blend
/// (`abrasionroughnessvariationblendamount`, default `0.0`): blends flat
/// `abrasionroughness` against `Overlay(abrasionroughness, tile_roughness)`.
pub const ABRASION_ROUGHNESS_VARIATION_BLEND: u32 = 0x28b5_8568;
/// Clothing `speculartex.R` colour-set A→B variation blend weight
/// (`albedovariationblendamount`, preset-level, default `0.0`).
pub const ALBEDO_VARIATION_BLEND: u32 = 0x8dff_d2cd;
/// Clothing `speculartex.G` curvature S-curve + pivoted Overlay parameters
/// (`curvatureblendamount` default `0.0`, `curvaturemultiplier` default `1.0`,
/// preset-level pivot `curvatureblendmidtone` default `0.5`).
pub const CURVATURE_BLEND: u32 = 0x5864_5355;
pub const CURVATURE_MULTIPLIER: u32 = 0xfb7f_02d8;
pub const CURVATURE_MIDTONE: u32 = 0x8d9c_4984;
/// Clothing `speculartex.B` pivoted Linear Light parameters
/// (`abrasionmapblendamount` default `0.0`, preset-level pivot
/// `abrasionmapblendmidtone` default `0.5`).
pub const ABRASION_MAP_BLEND: u32 = 0x2830_b00c;
pub const ABRASION_MAP_MIDTONE: u32 = 0x7d57_8005;
/// Clothing roughness-map blend amount (`roughnessmapblendamount`, default `1.0`)
/// and midtone pivot (`roughnessmapblendmidtone`, preset-level, default `0.5`).
pub const ROUGHNESS_MAP_BLEND: u32 = 0xcf86_f980;
pub const ROUGHNESS_MAP_MIDTONE: u32 = 0x913f_3671;
/// Clothing tile roughness multiplier (`tileroughnessmultiplier`, default `1.0`)
/// and scalar metallic (`tilemetallic`, default `0.0`).
pub const TILE_ROUGHNESS_MULT: u32 = 0xba09_f178;
pub const TILE_METALLIC: u32 = 0x6c75_b6b2;
/// Clothing tile flag words (`tileflags` and `tilepresetflags`, default `0`);
/// bit `0x10000` selects `tilematerialmap.B` instead of scalar `tilemetallic`.
pub const TILE_FLAGS: u32 = 0x521a_cac3;
pub const TILE_PRESET_FLAGS: u32 = 0x424e_c6e2;
/// Clothing seam-stitch blend amount (`stitchesblendamount`, preset-level, default `1.0`).
pub const STITCHES_BLEND: u32 = 0x22a0_3a4c;
/// Clothing seam-stitch 3-channel tint colours (`stitchtint[0..=2]`, preset-level sRGB RGBA8).
pub const STITCH_TINT: u32 = 0x1c85_bdf6;

/// Index format version of [`Index`].
pub const VERSION: u32 = 7;

/// One parameter: (name hash, index, sub-material, value).
pub type Param<T> = (u32, u8, u8, T);

mod texture_params {
    use super::Param;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S: Serializer>(list: &[Param<u64>], serializer: S) -> Result<S::Ok, S::Error> {
        list.iter().map(|(name, index, sub, hash)| (*name, *index, *sub, format!("{hash:016x}"))).collect::<Vec<_>>().serialize(serializer)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<Param<u64>>, D::Error> {
        let list: Vec<(u32, u8, u8, String)> = Vec::deserialize(deserializer)?;
        list.into_iter().map(|(name, index, sub, hash)| u64::from_str_radix(&hash, 16).map(|hash| (name, index, sub, hash)).map_err(serde::de::Error::custom)).collect()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub floats: Vec<Param<f32>>,
    /// 64-bit texture hashes (written as hex text, which JSON numbers cannot hold exactly).
    #[serde(with = "texture_params")]
    pub textures: Vec<Param<u64>>,
    /// 0xAABBGGRR.
    pub colours: Vec<Param<u32>>,
    pub ints: Vec<Param<i64>>,
    /// Base-material names per sub-material (presets only).
    pub bases: [u32; 8],
    /// Tile names: a preset's override per sub-material (0 = the base
    /// material's), or a base material's own tile in element 0.
    pub tiles: [u32; 8],
    /// Profile names, laid out like `tiles`.
    pub profiles: [u32; 8],
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Library {
    pub base: HashMap<u32, Record>,
    pub presets: HashMap<u32, Record>,
    pub tiles: HashMap<u32, Record>,
    pub profiles: HashMap<u32, Record>,
    /// The game's parameter defaults (empty when the file was not read).
    #[serde(default)]
    pub defaults: Defaults,
}

/// Root struct of the parameter-defaults file.
pub const DEFAULTS_ROOT: u32 = 0xe5f5_15b3;

/// The game's default for each parameter, by name hash (see the module
/// notes). Keys are hex in JSON.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Defaults {
    pub floats: BTreeMap<String, f32>,
    pub colours: BTreeMap<String, u32>,
    pub ints: BTreeMap<String, i64>,
    pub textures: BTreeMap<String, String>,
}

impl Defaults {
    /// From the decoded root object of the defaults file (`Pso::root_json`).
    pub fn from_root(v: &Value) -> Defaults {
        fn map<T>(v: &Value, list: u32, val: impl Fn(&Value) -> Option<T>) -> BTreeMap<String, T> {
            v[field_name(list)].as_array().into_iter().flatten().filter_map(|e| Some((format!("{:08x}", e["key"].as_u64()?), val(&e["value"])?))).collect()
        }
        Defaults {
            floats: map(v, 0x1652_fce8, |x| x.as_f64().map(|f| f as f32)),
            colours: map(v, 0xfc24_d9c5, |x| x.as_u64().map(|c| c as u32)),
            ints: map(v, 0x9f6b_5b03, |x| x.as_i64()),
            textures: map(v, 0x0f20_8402, |x| Some(x.as_str()?.to_string())),
        }
    }


    pub fn is_empty(&self) -> bool {
        self.floats.is_empty() && self.colours.is_empty() && self.ints.is_empty() && self.textures.is_empty()
    }

    pub fn float(&self, name: u32) -> Option<f32> {
        self.floats.get(&format!("{name:08x}")).copied()
    }
    pub fn colour(&self, name: u32) -> Option<u32> {
        self.colours.get(&format!("{name:08x}")).copied()
    }
    pub fn int(&self, name: u32) -> Option<i64> {
        self.ints.get(&format!("{name:08x}")).copied()
    }
    pub fn texture(&self, name: u32) -> Option<u64> {
        u64::from_str_radix(self.textures.get(&format!("{name:08x}"))?, 16).ok()
    }
}

/// One tint-mask layer of a sub-material (see the module notes).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Layer {
    pub layer: u8,
    /// `tintmaskmap` texture hash (hex); the mask is its red channel.
    pub mask_map: String,
    /// `tintmasktint[layer]` and `[4 + layer]`, sRGB RGBA.
    pub tint: Option<[u8; 4]>,
    pub tint2: Option<[u8; 4]>,
    pub opacity: f32,
    /// `tintmaskroughness[layer]` and `tintmaskroughnessopacity[layer]`.
    #[serde(default)]
    pub roughness: f32,
    #[serde(default)]
    pub roughness_opacity: f32,
    /// `tintmaskmetallic[layer]` and `tintmaskmetallicopacity[layer]`.
    #[serde(default)]
    pub metallic: f32,
    #[serde(default)]
    pub metallic_opacity: f32,
    pub flags: u32,
    /// Bit 2 of the flags: the mask is used as 1 - mask.
    pub invert: bool,
    pub scale: [Option<f32>; 2],
    pub rotation: Option<f32>,
    pub translation: [Option<f32>; 2],
}

/// The tiling surface of one sub-material.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Tile {
    /// Tile name hash (hex).
    pub tile: String,
    /// `tilematerialmap` and `tilenormalmap` texture hashes (hex, empty = none).
    pub material_map: String,
    pub normal_map: String,
    /// `tilescale` and `tilerotation` (radians): the preset's value for the
    /// sub-material, else the base material's, else the tile's own.
    pub scale: Option<f32>,
    pub rotation: Option<f32>,
}

/// Preset-level `speculartex` (`c6f46e79`) and `speculartex2` (`739e3d0d`)
/// wear/detail parameters (decoded from `ped_standard_muv` and the `0xF00`
/// clothing block builder).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PresetWear {
    /// `albedovariationblendamount` (`8dffd2cd`, block `+0xe20`, default 0.0):
    /// weight of Colour Set B (`tiletint[2]` + `tintmasktint[4..7]`) × `speculartex.R`.
    pub albedo_var: f32,
    /// `curvatureblendmidtone` (`8d9c4984`, block `+0xe18`, default 0.5 sRGB):
    /// curvature Overlay pivot (converted sRGB → linear on CPU before upload).
    pub curv_pivot: f32,
    /// `abrasionmapblendmidtone` (`7d578005`, block `+0xe1c`, default 0.5):
    /// Linear Light pivot for `speculartex.B`.
    pub detail_pivot: f32,
    /// `roughnessmapblendmidtone` (`913f3671`, default 0.5):
    /// pivoted Overlay midpoint for `speculartex2.G` roughness modulation.
    pub roughness_pivot: f32,
}

impl Default for PresetWear {
    fn default() -> Self {
        Self { albedo_var: 0.0, curv_pivot: 0.5, detail_pivot: 0.5, roughness_pivot: 0.5 }
    }
}

/// Preset-level `ped_standard_muv` seam-stitch parameters (`stitchesblendamount`
/// + `stitchtint[0..=2]` sRGB RGBA8, composited over `TEXCOORD_2` from the shared
/// `ped_stitches_d` / `ped_stitches_ma` / `ped_stitches_n` atlas).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StitchParams {
    /// `stitchesblendamount` (`22a03a4c`, default `1.0`): overall stitch coverage multiplier.
    pub blend: f32,
    /// `stitchtint[0..=2]` (`1c85bdf6`, sRGB RGBA8; alpha 0 leaves that tint unused).
    pub tints: [Option<[u8; 4]>; 3],
}

impl Default for StitchParams {
    fn default() -> Self {
        Self { blend: 1.0, tints: [None, None, None] }
    }
}

/// Per-sub-material clothing roughness and metallic parameters (decoded from
/// `ped_standard_muv`'s deferred pixel shader).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SubSurface {
    /// `tileroughnessmultiplier` (`ba09f178`, default 1.0): multiplies `tilematerialmap.R`.
    pub roughness_mult: f32,
    /// `tilemetallic` (`6c75b6b2`, default 0.0): scalar metallic when bit `0x10000`
    /// of `tileflags | tilepresetflags` is clear.
    pub metallic: f32,
    /// True when bit `0x10000` of `tileflags | tilepresetflags` is set:
    /// `tilematerialmap.B` supplies per-texel metallic instead of scalar `tilemetallic`.
    pub use_metal_map: bool,
    /// `roughnessmapblendamount` (`cf86f980`, default 1.0): blend weight for the
    /// `speculartex2.G` pivoted Overlay on roughness.
    pub roughness_blend: f32,
}

impl Default for SubSurface {
    fn default() -> Self {
        Self { roughness_mult: 1.0, metallic: 0.0, use_metal_map: false, roughness_blend: 1.0 }
    }
}

/// Per-sub-material `speculartex` (`c6f46e79`) wear/detail parameters.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SubWear {
    /// `curvatureblendamount` (`58645355`, block `+0x114`, default 0.0).
    pub curv_blend: f32,
    /// `curvaturemultiplier` (`fb7f02d8`, block `+0x94`, default 1.0).
    pub curv_mult: f32,
    /// `abrasionmapblendamount` (`2830b00c`, block `+0x118`, default 0.0):
    /// Linear Light weight for `speculartex.B`.
    pub detail_blend: f32,
}

impl Default for SubWear {
    fn default() -> Self {
        Self { curv_blend: 0.0, curv_mult: 1.0, detail_blend: 0.0 }
    }
}

/// Per-sub-material `tintablepatternmap` (`f4f6bfcc`) pattern overlay.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Pattern {
    /// `tintablepatternmap` 64-bit texture hash (hex).
    pub map: String,
    pub opacity: f32,
    pub scale: [Option<f32>; 2],
    pub rotation: Option<f32>,
    pub translation: [Option<f32>; 2],
    /// `tintablepatterntint[0..2]` (Colour Set A) and `[3..5]` (Colour Set B), sRGB RGBA.
    pub tints: [Option<[u8; 4]>; 3],
    pub tints2: [Option<[u8; 4]>; 3],
}

fn params<T>(v: &Value, list: u32, val: impl Fn(&Value) -> Option<T>) -> Vec<Param<T>> {
    let sub = field_name(0xaade_b53e);
    v[field_name(list)]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| Some((p["Name"].as_u64()? as u32, p["Index"].as_u64()? as u8, p[&sub].as_u64()? as u8, val(&p["Value"])?)))
        .collect()
}

/// A record from its decoded JSON object (`Meta::object`).
pub fn record(v: &Value) -> Record {
    let list = |h: u32, single: u32| {
        let mut a = [0u32; 8];
        for (b, x) in a.iter_mut().zip(v[field_name(h)].as_array().into_iter().flatten()) {
            *b = x.as_u64().unwrap_or(0) as u32;
        }
        a[0] = v[field_name(single)].as_u64().map_or(a[0], |x| x as u32);
        a
    };
    let (bases, tiles, profiles) = (list(0x4a1e_bc36, 0), list(0x4bee_7340, 0x03e5_2760), list(0xcfc1_7384, 0x04be_3aea));
    Record {
        floats: params(v, 0x1652_fce8, |x| x.as_f64().map(|f| f as f32)),
        textures: params(v, 0x0f20_8402, |x| u64::from_str_radix(x.as_str()?, 16).ok()),
        colours: params(v, 0xfc24_d9c5, |x| x.as_u64().map(|c| c as u32)),
        ints: params(v, 0x9f6b_5b03, |x| x.as_i64()),
        bases,
        tiles,
        profiles,
    }
}

impl Library {
    /// Read the base-material and preset maps of a parsed library file.
    /// The maps are stored as bucket objects with an entry list `93c495af`
    /// of `{Key, Item}`; entries are taken from every bucket type, by the
    /// struct of their item.
    pub fn from_meta(m: &Meta) -> Library {
        let mut lib = Library::default();
        let (entries, st) = (field_name(0x93c4_95af), |h: u32| format!("{h:08x}"));
        let mut hs: Vec<u32> = m.structs.values().filter(|s| s.members.iter().any(|x| x.hash == 0x93c4_95af)).map(|s| s.hash).collect();
        hs.sort();
        for h in hs {
            for o in m.objects(h) {
                let Some(b) = m.object(h, o, 0) else { continue };
                for e in b[&entries].as_array().into_iter().flatten() {
                    let (Some(k), it) = (e["Key"].as_u64(), &e["Item"]) else { continue };
                    match it["_struct"].as_str() {
                        Some(s) if s == st(BASE) => drop(lib.base.insert(k as u32, record(it))),
                        Some(s) if s == st(PRESET) => drop(lib.presets.insert(k as u32, record(it))),
                        Some(s) if s == st(TILE) => drop(lib.tiles.insert(k as u32, record(it))),
                        Some(s) if s == st(PROFILE) => drop(lib.profiles.insert(k as u32, record(it))),
                        _ => {}
                    }
                }
            }
        }
        lib
    }

    /// Every layered-material library of data.rpf as one (clothing and
    /// weapons; their preset names do not collide). A few seconds.

    /// Colour entry `index` (0..=3) of sub-material `sub` of a preset, as
    /// sRGB RGBA: the preset's own, else its base material's.
    pub fn colour(&self, preset: u32, sub: usize, index: u8) -> Option<[u8; 4]> {
        let p = self.presets.get(&preset)?;
        let own = p.colours.iter().find(|c| c.0 == COLOUR && c.1 == index && c.2 as usize == sub);
        let c = own.or_else(|| self.base.get(p.bases.get(sub)?)?.colours.iter().find(|c| c.0 == COLOUR && c.1 == index))?;
        Some(rgba(c.3))
    }

    /// The tint-mask layers of sub-material `sub` of a preset that have a
    /// mask texture and a non-zero opacity. Each value is the preset's
    /// entry for the sub-material, else its base material's, else the
    /// game's default ([`Defaults`]: opacity 1, scale 1, rotation and
    /// translation 0, flags 8). The tint has no default here: the file's is
    /// transparent black, which leaves the layer out.
    pub fn layers(&self, preset: u32, sub: usize) -> Vec<Layer> {
        let j = game_core::meta7a::joaat;
        let Some(p) = self.presets.get(&preset) else { return Vec::new() };
        let base = p.bases.get(sub).and_then(|b| self.base.get(b));
        fn pick<T: Copy>(own: &[Param<T>], base: Option<&[Param<T>]>, name: u32, index: u8, sub: usize) -> Option<T> {
            own.iter().find(|x| x.0 == name && x.1 == index && x.2 as usize == sub).or_else(|| base?.iter().find(|x| x.0 == name && x.1 == index)).map(|x| x.3)
        }
        let d = &self.defaults;
        let f = |n: &str, i: u8| pick(&p.floats, base.map(|b| &b.floats[..]), j(n), i, sub).or_else(|| d.float(j(n)));
        let c = |i: u8| pick(&p.colours, base.map(|b| &b.colours[..]), j("tintmasktint"), i, sub).map(rgba);
        (0..4u8)
            .filter_map(|l| {
                let mask = pick(&p.textures, base.map(|b| &b.textures[..]), j("tintmaskmap"), l, sub).or_else(|| d.texture(j("tintmaskmap"))).filter(|&h| h != 0)?;
                let opacity = f("tintmaskopacity", l).unwrap_or(0.0).max(0.0);
                let roughness_opacity = f("tintmaskroughnessopacity", l).unwrap_or(0.0).max(0.0);
                let metallic_opacity = f("tintmaskmetallicopacity", l).unwrap_or(0.0).max(0.0);
                if opacity <= 0.0 && roughness_opacity <= 0.0 && metallic_opacity <= 0.0 {
                    return None;
                }
                let roughness = f("tintmaskroughness", l).unwrap_or(0.0);
                let metallic = f("tintmaskmetallic", l).unwrap_or(0.0);
                let flags = pick(&p.ints, base.map(|b| &b.ints[..]), j("tintmaskflags"), l, sub).or_else(|| d.int(j("tintmaskflags"))).unwrap_or(0) as u32;
                Some(Layer {
                    layer: l,
                    mask_map: format!("{mask:016x}"),
                    tint: c(l),
                    tint2: c(4 + l),
                    opacity,
                    roughness,
                    roughness_opacity,
                    metallic,
                    metallic_opacity,
                    flags,
                    invert: flags & 4 != 0,
                    scale: [f("tintmaskscale", 2 * l), f("tintmaskscale", 2 * l + 1)],
                    rotation: f("tintmaskrotation", l),
                    translation: [f("tintmasktranslation", 2 * l), f("tintmasktranslation", 2 * l + 1)],
                })
            })
            .collect()
    }

    /// Metalness and roughness of sub-material `sub` of a preset (see
    /// [`METALLIC`]): the preset's value for the sub-material, else its
    /// base material's. Without one, metalness is the tile's
    /// `tilemetallic`, else 0, and roughness is 0.5. The defaults file gives
    /// 0 for both, but in the weapon shader these two are blend targets
    /// under a mask, not the base surface, so a missing roughness is not
    /// taken as 0 (mirror-smooth) here.
    pub fn surface(&self, preset: u32, sub: usize) -> Option<[f32; 2]> {
        let p = self.presets.get(&preset)?;
        let base = self.base.get(p.bases.get(sub)?);
        let f = |name: u32| p.floats.iter().find(|x| x.0 == name && x.2 as usize == sub).or_else(|| base?.floats.iter().find(|x| x.0 == name)).map(|x| x.3);
        let tile = Some(p.tiles[sub]).filter(|&t| t != 0).or_else(|| base.map(|b| b.tiles[0])).and_then(|t| self.tiles.get(&t));
        let tile_metal = tile.and_then(|t| t.floats.iter().find(|x| x.0 == game_core::meta7a::joaat("tilemetallic")).map(|x| x.3));
        Some([f(METALLIC).or(tile_metal).unwrap_or(0.0).clamp(0.0, 1.0), f(ROUGHNESS).unwrap_or(0.5).clamp(0.0, 1.0)])
    }

    /// The tiling surface of sub-material `sub` of a preset. `scale` and
    /// `rotation` fall back to the game's defaults (1 and 0).
    pub fn tile(&self, preset: u32, sub: usize) -> Option<Tile> {
        let j = game_core::meta7a::joaat;
        let p = self.presets.get(&preset)?;
        let base = self.base.get(p.bases.get(sub)?);
        let id = Some(p.tiles[sub]).filter(|&t| t != 0).or_else(|| base.map(|b| b.tiles[0]))?;
        let t = self.tiles.get(&id)?;
        let tex = |n: &str| t.textures.iter().find(|x| x.0 == j(n)).filter(|x| x.3 != 0).map(|x| format!("{:016x}", x.3)).unwrap_or_default();
        let num = |n: &str| {
            let own = p.floats.iter().find(|x| x.0 == j(n) && x.2 as usize == sub);
            own.or_else(|| base?.floats.iter().find(|x| x.0 == j(n))).or_else(|| t.floats.iter().find(|x| x.0 == j(n))).map(|x| x.3).or_else(|| self.defaults.float(j(n)))
        };
        Some(Tile { tile: format!("{id:08x}"), material_map: tex("tilematerialmap"), normal_map: tex("tilenormalmap"), scale: num("tilescale"), rotation: num("tilerotation") })
    }

    /// Preset-level `speculartex` (`c6f46e79`) wear/detail parameters (at wear = 0).
    pub fn preset_wear(&self, preset: u32) -> PresetWear {
        let Some(p) = self.presets.get(&preset) else { return PresetWear::default() };
        let j = game_core::meta7a::joaat;
        let pick_scalar = |name: u32, def: f32| {
            p.floats
                .iter()
                .find(|x| x.0 == name && (x.1 == 0 || x.1 == 255) && x.2 == 255)
                .map(|x| x.3)
                .or_else(|| self.defaults.float(name))
                .unwrap_or(def)
        };
        PresetWear {
            albedo_var: pick_scalar(j("albedovariationblendamount"), 0.0),
            curv_pivot: pick_scalar(0x8d9c_4984, 0.5),
            detail_pivot: pick_scalar(0x7d57_8005, 0.5),
            roughness_pivot: pick_scalar(ROUGHNESS_MAP_MIDTONE, 0.5),
        }
    }

    /// Preset-level `ped_standard_muv` seam-stitch parameters (`stitchesblendamount`
    /// and `stitchtint[0..=2]`).
    ///
    /// Retail presets that author neither `stitchesblendamount` nor any
    /// non-transparent `stitchtint[0..=2]` (e.g. plain garments whose non-seam
    /// `TEXCOORD_2` shells are not parked in an empty atlas cell) resolve to
    /// `blend = 0.0`; presets with any `stitchtint` authored fall back to the
    /// library default (`1.0`).
    pub fn stitches(&self, preset: u32) -> StitchParams {
        let Some(p) = self.presets.get(&preset) else { return StitchParams::default() };
        let explicit_blend = p
            .floats
            .iter()
            .find(|x| x.0 == STITCHES_BLEND && (x.1 == 0 || x.1 == 255) && x.2 == 255)
            .map(|x| x.3);
        let tint_at = |idx: u8| {
            p.colours
                .iter()
                .find(|c| c.0 == STITCH_TINT && c.1 == idx && c.2 == 255)
                .map(|c| rgba(c.3))
                .filter(|c| c[3] > 0)
        };
        let tints = [tint_at(0), tint_at(1), tint_at(2)];
        let blend = match explicit_blend {
            Some(v) => v,
            None if tints.iter().any(Option::is_some) => self.defaults.float(STITCHES_BLEND).unwrap_or(1.0),
            None => 0.0,
        }
        .clamp(0.0, 1.0);
        StitchParams { blend, tints }
    }

    /// Per-sub-material clothing roughness and metallic parameters (at wear = 0):
    /// preset entry for `sub` (else preset sub 255), else base material, else tile, else defaults.
    pub fn sub_surface(&self, preset: u32, sub: usize) -> SubSurface {
        let Some(p) = self.presets.get(&preset) else { return SubSurface::default() };
        let base = p.bases.get(sub).and_then(|b| self.base.get(b));
        let tile = Some(p.tiles.get(sub).copied().unwrap_or(0))
            .filter(|&t| t != 0)
            .or_else(|| base.map(|b| b.tiles[0]))
            .and_then(|t| self.tiles.get(&t));
        let pick_f = |name: u32, def: f32| {
            p.floats
                .iter()
                .find(|x| x.0 == name && (x.1 == 0 || x.1 == 255) && x.2 as usize == sub)
                .or_else(|| p.floats.iter().find(|x| x.0 == name && (x.1 == 0 || x.1 == 255) && x.2 == 255))
                .or_else(|| base?.floats.iter().find(|x| x.0 == name && (x.1 == 0 || x.1 == 255)))
                .or_else(|| tile?.floats.iter().find(|x| x.0 == name && (x.1 == 0 || x.1 == 255)))
                .map(|x| x.3)
                .or_else(|| self.defaults.float(name))
                .unwrap_or(def)
        };
        let pick_i = |name: u32| {
            p.ints
                .iter()
                .find(|x| x.0 == name && (x.1 == 0 || x.1 == 255) && x.2 as usize == sub)
                .or_else(|| p.ints.iter().find(|x| x.0 == name && (x.1 == 0 || x.1 == 255) && x.2 == 255))
                .or_else(|| base?.ints.iter().find(|x| x.0 == name && (x.1 == 0 || x.1 == 255)))
                .or_else(|| tile?.ints.iter().find(|x| x.0 == name && (x.1 == 0 || x.1 == 255)))
                .map(|x| x.3)
                .or_else(|| self.defaults.int(name))
                .unwrap_or(0)
        };
        let flags = (pick_i(TILE_FLAGS) | pick_i(TILE_PRESET_FLAGS)) as u32;
        SubSurface {
            roughness_mult: pick_f(TILE_ROUGHNESS_MULT, 1.0),
            metallic: pick_f(TILE_METALLIC, 0.0).clamp(0.0, 1.0),
            use_metal_map: (flags & 0x1_0000) != 0,
            roughness_blend: pick_f(ROUGHNESS_MAP_BLEND, 1.0).clamp(0.0, 1.0),
        }
    }

    /// Per-sub-material `speculartex` (`c6f46e79`) wear/detail parameters (at wear = 0):
    /// preset entry for `sub` (else preset sub 255), else base material, else defaults.
    pub fn sub_wear(&self, preset: u32, sub: usize) -> SubWear {
        let Some(p) = self.presets.get(&preset) else { return SubWear::default() };
        let base = p.bases.get(sub).and_then(|b| self.base.get(b));
        let j = game_core::meta7a::joaat;
        let pick = |name: u32, def: f32| {
            p.floats
                .iter()
                .find(|x| x.0 == name && (x.1 == 0 || x.1 == 255) && x.2 as usize == sub)
                .or_else(|| p.floats.iter().find(|x| x.0 == name && (x.1 == 0 || x.1 == 255) && x.2 == 255))
                .or_else(|| base?.floats.iter().find(|x| x.0 == name && (x.1 == 0 || x.1 == 255)))
                .map(|x| x.3)
                .or_else(|| self.defaults.float(name))
                .unwrap_or(def)
        };
        SubWear {
            curv_blend: pick(j("curvatureblendamount"), 0.0),
            curv_mult: pick(j("curvaturemultiplier"), 1.0),
            detail_blend: pick(0x2830_b00c, 0.0),
        }
    }

    /// Per-sub-material `tintablepatternmap` (`f4f6bfcc`) pattern overlay, when
    /// a non-zero pattern texture and non-zero opacity are resolved.
    pub fn pattern(&self, preset: u32, sub: usize) -> Option<Pattern> {
        let j = game_core::meta7a::joaat;
        let p = self.presets.get(&preset)?;
        let base = p.bases.get(sub).and_then(|b| self.base.get(b));
        fn pick<T: Copy>(own: &[Param<T>], base: Option<&[Param<T>]>, name: u32, index: u8, sub: usize) -> Option<T> {
            let ok_idx = |x: &Param<T>| x.1 == index || (index == 255 && x.1 == 0) || (index == 0 && x.1 == 255);
            own.iter()
                .find(|x| x.0 == name && ok_idx(x) && x.2 as usize == sub)
                .or_else(|| own.iter().find(|x| x.0 == name && ok_idx(x) && x.2 == 255))
                .or_else(|| base?.iter().find(|x| x.0 == name && ok_idx(x)))
                .map(|x| x.3)
        }
        let d = &self.defaults;
        let map = pick(&p.textures, base.map(|b| &b.textures[..]), j("tintablepatternmap"), 255, sub)
            .or_else(|| d.texture(j("tintablepatternmap")))
            .filter(|&h| h != 0)?;
        let f = |n: &str, i: u8| pick(&p.floats, base.map(|b| &b.floats[..]), j(n), i, sub).or_else(|| d.float(j(n)));
        let opacity = f("tintablepatternopacity", 255).unwrap_or(1.0);
        if opacity <= 0.0 {
            return None;
        }
        let c = |i: u8| pick(&p.colours, base.map(|b| &b.colours[..]), j("tintablepatterntint"), i, sub).map(rgba);
        Some(Pattern {
            map: format!("{map:016x}"),
            opacity,
            scale: [f("tintablepatternscale", 0), f("tintablepatternscale", 1)],
            rotation: f("tintablepatternrotation", 255),
            translation: [f("tintablepatterntranslation", 0), f("tintablepatterntranslation", 1)],
            tints: [c(0), c(1), c(2)],
            tints2: [c(3), c(4), c(5)],
        })
    }
}
/// 0xAABBGGRR -> [r, g, b, a]. The byte order was settled with the items'
/// colour tags: presets of items tagged blue hold values such as
/// 0xff684a26, those tagged brown 0xff142e49.
pub fn rgba(c: u32) -> [u8; 4] {
    c.to_le_bytes()
}

fn to_linear(c: u8) -> f32 {
    let x = c as f32 / 255.0;
    if x <= 0.04045 { x / 12.92 } else { ((x + 0.055) / 1.055).powf(2.4) }
}

/// The three gradient stops the game builds from one sub-material colour
/// (sRGB in, linear RGB out): dark = the colour at 0.1 x value, middle =
/// the colour, light = saturation x 0.55 at value x 0.55 + 0.45. The
/// shader maps the fabric texture's grey value g over them (g < 0.5: dark
/// to middle by 2g, else middle to light by 2(g - 0.5)) and mixes the
/// result with plain g by the colour's alpha.
pub fn stops(srgb: [u8; 3]) -> [[f32; 3]; 3] {
    let lin = srgb.map(to_linear);
    let v = lin[0].max(lin[1]).max(lin[2]);
    let light = lin.map(|c| if v > 0.0 { (0.55 * (c / v - 1.0) + 1.0) * (0.55 * v + 0.45) } else { 0.45 });
    [lin.map(|c| 0.1 * c), lin, light]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn library() -> Library {
        let mut lib = Library::default();
        let colour = |sub: u8, abgr: u32| (COLOUR, 0u8, sub, abgr);
        // a base material with the colour of sub-material 0 and a preset that overrides sub-material 1; 64-bit texture hashes that a
        // JSON number could not hold
        lib.base.insert(7, Record { colours: vec![colour(255, 0xff10_2030)], tiles: [9, 0, 0, 0, 0, 0, 0, 0], ..Default::default() });
        lib.presets.insert(
            1,
            Record { bases: [7, 7, 0, 0, 0, 0, 0, 0], colours: vec![colour(1, 0xff40_5060)], textures: vec![(0x1234, 255, 255, 0xffff_ffff_ffff_fff1)], ..Default::default() },
        );
        lib
    }

    #[test]
    fn colours_come_from_the_preset_first_then_the_base_material() {
        let lib = library();
        // red is the low byte
        assert_eq!(lib.colour(1, 0, 0), Some([0x30, 0x20, 0x10, 0xff]));
        assert_eq!(lib.colour(1, 1, 0), Some([0x60, 0x50, 0x40, 0xff]));
        assert_eq!(lib.colour(2, 0, 0), None);
    }

    #[test]
    fn a_library_survives_json_with_exact_texture_hashes() {
        let lib = library();
        let text = serde_json::to_string(&lib).unwrap();
        let back: Library = serde_json::from_str(&text).unwrap();
        assert_eq!(back.presets[&1].textures, vec![(0x1234, 255, 255, 0xffff_ffff_ffff_fff1)]);
        assert_eq!(back.presets[&1], lib.presets[&1]);
        // the file goes through JavaScript's JSON.parse, which keeps hex text exact
        assert!(text.contains("fffffffffffffff1"));
    }

    #[test]
    fn the_gradient_stops_hold_the_colour_in_the_middle() {
        let stops = stops([200, 100, 50]);
        assert!((stops[1][0] - to_linear(200)).abs() < 1e-6);
        assert!(stops[0][0] < stops[1][0] && stops[1][0] < stops[2][0] + 1e-6);
    }
}

#[cfg(test)]
mod defaults_tests {
    use super::*;

    #[test]
    fn a_library_without_defaults_is_read_with_empty_ones() {
        let lib: Library = serde_json::from_str(r#"{"base":{},"presets":{},"tiles":{},"profiles":{},"defaults":{}}"#).unwrap();
        assert!(lib.defaults.is_empty());
        let none: Library = serde_json::from_str(r#"{"base":{},"presets":{},"tiles":{},"profiles":{}}"#).unwrap();
        assert!(none.defaults.is_empty());
    }
}
