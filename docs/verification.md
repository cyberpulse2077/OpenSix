# Verifying exported characters

Nothing about a character export is judged by looking at it. `scripts/verify-character.mjs` exports a character with the decoder's code (the preview worker) and runs
the checks of `scripts/glb-verify.mjs` on the GLB; the exit code is 1 when a check fails. `scripts/test-verify.mjs` holds the controls: synthetic files with the
defect that each check looks for (it must fail) and without it (it must pass).

```powershell
$env:OPENSIX_INDEX_DIR = "$env:APPDATA\OpenSix\game-index\<game key>"   # The decoder's indexes, built by "Build the game index"
node scripts/verify-character.mjs cs_annabelle cs_andrea cs_petra_navarro --baseline --render --keep scratch
node scripts/verify-character.mjs --glb model.glb --render          # a file on its own (it carries the garments that hide skin in its scene extras)
node scripts/render-agree.mjs model.glb                             # only the real-renderer check
node scripts/inspect-garment-parts.mjs model.glb pantsjeans -0.05 -0.12 0.08 0.05 0.05 0.14
```

`--baseline` exports the character a second time with OpenSix's additions off (`OPENSIX_SKIP_POST=1`) and compares every vertex attribute and index with the file
The decoder's code wrote. `--render` runs `scripts/render-agree.mjs`.

## The geometry is the game's

The skin and the garments of an exported character are the game's own meshes, as the decoder's code writes them. OpenSix moves no vertex: `geometry-unchanged-by-opensix`
compares every attribute and index of every primitive with the export made with the additions off, and they are equal. Two things are added
(`native/preview/src/model_post.rs`): the tint masks that the export binds as colour textures are coloured (below), and the garments that hide skin in the game's
data are named in the scene's extras so that a check on the file alone knows which garments are cover (a necklace is not).

## Why skin showed through clothing (and what was not the cause)

The characters carry up to eight joint influences per vertex: `JOINTS_0`/`WEIGHTS_0` and a second set `JOINTS_1`/`WEIGHTS_1`. On `cs_annabelle` 99 % of the dress
vertices, all the underwear and 45 % of the body skin have a second set, holding up to 35 % of the weight. three.js, the library of the viewer, reads only the
first set and rescales it to sum to 1 (`GLTFLoader` calls `normalizeSkinWeights`). The viewer therefore moved those vertices by the wrong joints (up to 24 mm on the
body, 19 mm on the dress), skin and garment (different vertices, different second sets) went wrong differently, and skin that lies inside the garment in the file
came out through it. `app/skin-influences.mjs` puts the second set back into the vertex shader of the materials of the meshes that have one (position and normal,
and the shadow's depth material) and scales the first set's weights back by what the second leaves. It is used by the model viewer, its debug views and the animation
player. Nothing in the file changes.

`scripts/render-agree.mjs` draws the character with three.js through WebGL (software SwiftShader, 24-bit depth buffer, so the same on every machine) in flat colours:
skin, covering garment and anything else, orthographically from six directions at 2 mm pixels, and reads the owner of every pixel. It does so twice, with three.js as it
loads the file (four joints) and with the viewer (all joints), and compares both with the software rasteriser of `glb-verify.mjs`, which skins as the glTF specification
says. It also compiles the viewer's own lit materials with the second set and fails on any shader error (the test breaks the shader on purpose to prove it would).

What was ruled out first, each by measurement: the hide masks (every rule, "all", "any" or "two" vertices of a triangle in a hidden region, gives the same triangles),
the body shape preset (`anim.rpf` indexed; the numbers did not change), a per-material depth bias (the rasteriser state of every shader item is identical in the game's
data), and the depth precision of the viewer (below). Earlier versions of these checks reported defects that were not in the file: they skipped front faces that are
nearly edge-on to the camera (a GPU draws them) and tied surfaces closer than 0.8 mm (the viewer resolves 0.09 mm), and `fit_skin_under_cloth`, which pushed skin
vertices under the garments, was written to make those measurements pass. It is gone.

## The checks

| Check | How it is measured |
| --- | --- |
| `khronos-validator` | The Khronos glTF-Validator (`gltf-validator`, a dev dependency of the app folder): no errors. |
| `finite-positions`, `index-range`, `accessor-bounds`, `unit-normals`, `degenerate-triangles` | Every accessor is read: finite values, indices inside the vertex count, stored min and max equal to the data, unit normals, no zero-area triangles (under 0.5 %). |
| `skin-weights` | Joint indices inside the skin, no negative weight, the weights of a vertex (both sets) add up to 1. |
| `textures-decode` | Every image decodes as a PNG with a size. |
| `no-raw-tint-mask-as-colour` | No material's colour texture is a tint mask (at least 97 % of its pixels have red and blue at the ends of their range). A material whose colour texture the decoder baked from the garment's preset (`extras.ped_tint.png`, a `fabric_<preset>_<hash>.png`) is a picture by construction and is not tested: a white or cream garment has red and blue at the top of their range as a mask has, and so has its green. |
| `garment-bake-follows-preset` | Under the triangles of each sub-material of a garment (the green byte of the vertex colour / 4) the baked texture averages to about that sub-material's colour in the garment's preset. |
| `geometry-unchanged-by-opensix` (`--baseline`) | Every attribute and index of every primitive equals the export with OpenSix's additions off. |
| `no-skin-coincident-with-cloth` | No skin triangle lies within the viewer's depth step of a covering garment's triangle facing the same way. A covering garment is one that hides skin in the game's data (its hide masks), opaque; a necklace is not cover. |
| `no-skin-through-clothing` | No island of skin that no garment covers, under 3 cm², within 3 cm of a garment. Vertices are welded by position, so a UV seam does not split an island. |
| `no-z-buffer-ties-skin-vs-cloth` | A software rasteriser draws skin and covering garments from six directions (orthographic, 3 mm pixels; a back face of a one-sided material is culled, an edge-on front face is drawn, both faces of a double-sided material are, as the viewer does). A pixel where skin and cloth are within the viewer's depth step is tied; the check fails on a 2 by 2 block of tied pixels (an area), not on the one-pixel line where two surfaces cross. |
| `no-skin-dots-on-cloth` | The same pictures at 2 mm: no island of at most 40 skin pixels surrounded by covering garment where the cloth behind the skin is at most 3 mm behind it (skin poking through, or showing through a hole). A small patch of skin well in front of the cloth behind it, such as the chest in the open collar of a blouse, is an opening in the garment and is counted apart. |
| `viewer-shows-what-the-file-says`, `viewer-materials-compile-with-eight-joints` (`--render`) | The viewer, drawn with three.js in WebGL, differs from the rasteriser in at most 0.1 % of the covered pixels (one-pixel fill-rule differences at the borders of regions) and 0.01 % inside a region, has no more small skin islands than it, and its lit materials compile with the second joint set. |
| `morph-targets-valid`, `face-keys-left-right-pairs`, `three-loads-morph-keys` | Every shape key is finite, moves something, moves no vertex more than 15 cm, and its sparse indices are inside the mesh. Left and right single keys (`l_…`, `r_…`) are of similar size (within 0.7 to 1.43 for 90 %) and act on opposite sides of the face. three.js, the viewer's own loader, reads every key name at its index and its decoded deltas equal an independent reader's. |
| `jewellery-colour-matches-tag` | A ring or earring whose tint mask was coloured comes out in the colour of the item's colour tag in the game's look data (silver: neutral; gold: red over green over blue). |

The depth step is the viewer's: `app/asset-viewer.mjs` frames the bounding sphere (radius R) with the camera at (1.45, 0.85, 2.7) R, near plane R / 150, and a WebGL depth
buffer of 24 bits resolves z² / (near · 2²⁴) at distance z: 0.09 to 0.10 mm for these characters (`viewerDepthResolution`). A viewer zoomed out further resolves less.

## What OpenSix adds to the export (`native/preview/src/model_post.rs`)

* `bake_tint_masks` colours a tint mask used as a colour texture through the part's tint palette row with the decoder's own `pedtint::bake_alpha` (grey when the part has no tint).
* `mark_covering_parts` writes the names of the garments that hide skin into `scenes[0].extras.opensix.covering_parts`.

## Seam stitches and hair ribbons (December 4, 2026)

**Stitches.** The decoder bakes the seam stitches of a garment into its colour, metal and roughness and normal textures from a shared atlas. The game samples that
atlas with the garment's third UV set unchanged through a wrapping sampler; the decoder used to clamp the horizontal coordinate, so on garments whose seams are all
outside 0 to 1 (Lucia's jeans shorts) every ribbon landed on the empty first column or the solid last column of the atlas and the baked stitches were 10 to 20
texels wide (12 to 20 on the shorts) instead of one or two. The change is `third_party/sixng/stitch-atlas-wrap.patch`. It is pinned by tests inside the patch
(`fabric::tests`: the atlas wraps both ways, a coordinate a whole number of tiles away bakes the same texels, a smaller normal map takes the mean of the texels it
covers); each fails with the old code put back. Run them with `cargo test --no-default-features --lib fabric` in `.deps/sixng/crates/sixng-core`. On the 55
character exports of a before-and-after run (the shipped worker and the new one, the same game index), the non-hair geometry of all 55 was identical byte for byte,
every changed texture belonged to a garment with seam stitches, and the textures that moved most were the ones with the wide bands (a tactical vest 52 % of its
texels changed, trousers 49 %). The baked width of the bands on the shorts, measured by re-implementing the bake from the decoder's own data readers, went from a
mean of 20.1 texels (2048 wide) to 1.6; painted texels from 441,442 to 93,229. The address mode of the sampler is inferred from the shader's sampler tables (see
`third_party/sixng/README.md`); the data agree with it: 54 % of the shorts' ribbon triangles have a fractional coordinate within 0.02 of one of the two stitch
styles' centres in the atlas (8 % by chance, none with the clamp).

**Hair ribbons.** `hair_export.rs` draws each kept strand as two crossed ribbons (one lies against the head, one stands on it; both are at right angles to the
strand). The ribbon against the head is shaded with the head's normal and the one that stands with the normal of its own face, on the side its triangles wind to:
a double-sided material flips a vertex normal on the back of a face, so the head's normal on the ribbon that stands made it 0.4 to 0.55 times as bright as the other
from the front and 1.4 times as bright from the back in the viewer's lights (an independent measurement on six characters). A test reads the triangles and the
normals back from the GLB and checks that every vertex normal is on the side its triangle winds to. The width at every point is the decoder's `_WIDTH` of that point
times the number of strands left out (the game divides the width of a strand by the share of strands it draws), but not less than a floor that applies after that
widening: head hair and beards 0.6 mm where no strand is left out and 1 mm where strands are, brows 0.4 mm, lashes 0.5 mm (0.25 mm covered 3 to 17 points less of the
game's lashes than the old ribbons did). Brows and lashes keep every strand; the other pieces share what is left of the 500,000-triangle budget, and the stride that
thins them counts the steps that are drawn, not the collapsed tails of strands (a test pins it). Its unit tests (`cargo test hair_export` in `native/preview`) read
the ribbon vertices back from the GLB and compare the distance of the two
vertices of every point with the expected width, and pin that the floor is the least final width and not a multiple of the stride. (A first version applied the floor
to the strand's own width before the widening, which made every head-hair ribbon 0.6 mm times the stride wide, up to 11 mm; its test used no thinned strands and a
before-and-after run on 36 exports caught it.) A run on six characters of an earlier build compared 1,288,697 ribbon points with max(`_WIDTH`, 10 micrometres) times the
widening: the worst difference was 0.06 micrometres, and the summed width times length of the kept strands matched the full set to 0.33 %. On the final exports of
Lucia, Jason, Andrea and Annabelle the head-hair ribbons are 2.0 mm wide at the median at a stride of 10, 1.0 mm (the floor) at 4, 2.6 mm at 15 and 1.0 mm at 5, brows
0.4 mm and lashes 0.5 mm with every strand kept, and the ribbons are at most 485,544 triangles (seven characters exported, Andrea the most). What is **not** reproduced:
the game turns each ribbon toward the camera and draws a strand at least about two pixels wide with a dithered coverage, which a model cannot say; the crossed ribbons
and the floors stand in for them. In a software rasteriser that draws the game's coverage model for comparison (a mean over three views and three distances, on
Lucia, Jason, Chester, Zach, Andrea and Annabelle), flat ribbons at the game's widths covered 64 to 95 % of the area where the game is at least 90 % opaque (the
character whose strands are hardly thinned, Chester, was worst), the old export 90 to 98 % (96.4, 98.2, 90.4, 97.8, 96.0 and 97.2 %), and the finished crossed ribbons
97.6, 99.0, 98.4, 99.7, 98.6 and 98.0 % (the worst of the nine pictures 95.7 %). The ribbon area outside what the game draws is 1.1, 2.1, 3.3, 10.0, 1.7 and 1.1 % (10 %
for Zach, whose strands are not thinned and sit on the 0.6 mm floor; the old export 8.6 % for him). Lashes at 0.5 mm cover 98.2, 85.5, 96.1, 86.0 and 100 % of what the
game draws solid for Lucia, Jason, Andrea, Annabelle and Chester (the old ribbons 95.9, 88.5, 87.6 and 88.4 % for the first four; at 0.25 mm they covered 3 to 17 points
less). The model is a reconstruction, not the game: it says how the ribbons compare with each other and with the old export, not how the game looks. On the real exports
97.6 to 99.9 % of the vertex normals are on the side their triangle winds to; the rest belong to ribbons that twist where a strand turns sharply (a twisted step is
0.3 to 3 % of the steps), which is not fixed.

## Results (`cs_annabelle`, `cs_andrea`, `cs_petra_navarro`, look 0, December 3, 2026)

| | Annabelle | Andrea | Petra |
| --- | --- | --- | --- |
| Khronos validator errors | 0 | 0 | 0 |
| Raw tint masks as colour | 1 before, 0 after | 1 before, 0 after | 3 before, 0 after |
| Geometry equal to the decoder's file | 28 primitives | 49 | 28 |
| Skin triangles within the depth step of a covering garment | 0 | 0 | 0 |
| Tied areas (2 by 2 blocks), tied pixels (crossing lines) | 0, 1 | 0, 0 | 0, 0 |
| Skin dots on cloth | 0 | 0 | 0 (6 small openings) |
| Small skin islands in WebGL, three.js with four joints / the viewer | 13 / 0 | 1 / 0 | 8 / 6 |
| WebGL against the rasteriser: pixels that differ / inside a region | 0.050 % / 0 | 0.037 % / 0 | 0.052 % / 0 |
| Shape keys on the two meshes that carry them (head, teeth) | 410, all valid | 399, all valid | 413, all valid |
| Whole suite | passes | passes | passes |

Petra's six small islands are the chest in the open collar of her blouse, seen between the collar flaps (at about −0.013, 0.343, 0.093): the skin is 19 to 22 mm in front of
the cloth behind it, in the file as in the viewer.

The tan patch at the front of Andrea's jeans is in the game's data: the mesh gives the waistband (part 3, 652 triangles, preset colour 67, 37, 19) and the zip (part 1, 372
triangles, preset colour 122, 122, 122) their own sub-materials, and the baked texture under each part averages to its preset colour (71, 51, 39 and 117, 117, 117).

## Weapons and interiors (`scripts/verify-game-model.mjs`)

```powershell
$env:OPENSIX_INDEX_DIR = "$env:APPDATA\OpenSix\game-index\<game key>"
node scripts/verify-game-model.mjs weapon w_ar_adb_01 w_sg_girardi_01 --keep scratch
node scripts/verify-game-model.mjs weapon w_pi_duke_01 --preset 5
node scripts/verify-game-model.mjs weapon w_smg_bzi_01 --without stock
node scripts/verify-game-model.mjs interior <levels.rpf@id or a name> --rooms a,b --keep scratch
node scripts/verify-game-model.mjs vehicle dominator --config 3 --paint ff3300 --finish matte
node scripts/ui-smoke-game.mjs w_pi_duke_01                         # the real app: the Weapons dialog end to end (DOM assertions)
```

A weapon or an interior is exported with the decoder's code and checked on the GLB and against what the decoder reports. The checks that are specific to them are functions of
`scripts/model-checks.mjs`, and `scripts/test-verify.mjs` holds a control for each (it fails on the defect and passes without it).

| Check | How it is measured |
| --- | --- |
| `khronos-validator`, geometry, skin weights, `textures-decode` | As for characters. |
| `weapon-pieces-in-file` | Every piece that the decoder says it fitted is a node of the file with the triangles it reports, and the pieces add up to the triangles of the file. |
| `weapon-piece-set-follows-the-listing` | The fitted pieces are the set that the decoder's own listing gives (the default parts, or the retail preset's), plus the parts asked for (`--with`, which replace the part of their slot), minus the slots left out (`--without`: a part is left out when its slot or its name is the one given), minus the parts that the decoder reports as `unmounted` (the weapon's skeleton has no mount for them: the rail and rear sight of `w_rv_duke_01`). |
| `weapon-finish-follows-preset` | Each sub-material of a piece (the green byte of the raw vertex colour / 4) has, in the vertex colours, the base colour that the layered-material preset of the piece names in the decoder's material index, within one step of the 8-bit normalised linear colour. |
| `weapon-textures-found` | Every texture a material lists was found in the game's texture pools, except the engine's own default texture (`5d7a3a87cc19967d`), which no pool holds and the decoder reports with its white fallback. |
| `weapon-size-in-metres` | The longest side is between 1 cm (a cartridge is 3 cm) and 2.5 m. |
| `viewer-renders-it` | `scripts/render-agree.mjs --load-only`: three.js, the viewer's library, loads the file in WebGL with the viewer's lit materials, without a shader error, and draws pixels. |
| `vehicle-pieces-in-file` | The pieces that the exporter reports (the vehicle, its parts, the rims, tyres and brakes on each wheel bone) add up to the triangles of the file, and each piece on a bone (`rim@wheel_lf`) names a joint of the file's skeleton. |
| `vehicle-configuration-as-asked` | The scene's extras hold the configuration that was asked for and its body colour is that configuration's own colour in the vehicle data. |
| `vehicle-paint-as-asked` | A body paint that was asked for is reported as an override and equals the hex in linear light within one 8-bit step; a finish that was asked for is the finish in the file. |
| `vehicle-textures-found`, `vehicle-size-in-metres` | As for weapons (a palette written into the model counts as found); the longest side is between 0.3 m and 40 m. |
| `interior-lights-as-reported`, `interior-nothing-unresolved`, `interior-manifest-written`, `interior-size-in-metres` | The `KHR_lights_punctual` lights in the file are the number the decoder reports, no model is unresolved or fails to decode, `scene.json` is written beside the model, and the extent is between 1 m and 2 km. |

The weapon catalog reads the weapon family files of `packs.rpf` by the names of their fields, so it needs the decoder's table of names (`names::build`, run by the index
builder); without it the catalog is empty and every weapon lists no presets. Found by listing 95 weapons with 0 presets before the table existed and 54 with presets after.

### Results: weapons (December 3, 2026)

All 95 weapons of `data.rpf` were exported with their default parts and checked (`verify-game-model.mjs weapon <all names>`), and these variants: a retail preset (`w_pi_duke_01 --preset 5`), a swapped part at a coarser level of detail (`w_ar_adb_01 --with w_ar_adb_01_barrel_02 --lod 1`), and a slot left out (`w_smg_bzi_01 --without stock`).
The first pass passed 85. The 10 that failed were not defects of the models: each is a case that the checks did not yet allow for, found in the game's data and the decoder's own report, and now has a control in `scripts/test-verify.mjs`:

| Weapons | What it was |
| --- | --- |
| `w_ex_grenade_01`, `w_ex_flashbang_01`, `w_kit_binoculars_01` | The game gives them a 4 by 4 solid white colour texture, which the tint-mask check read as a mask (red and blue at the ends of their range). A tint mask has a shade; an image of one colour is a plain colour. |
| `w_ex_grenade_01`, `w_ex_flashbang_01`, `w_kit_binoculars_01`, `w_lr_hauners_02`, `w_sports_basketball_01`, `w_sports_football_02`, `w_sports_football_03` | Their materials name no layered-material preset, so there is no finish to follow. |
| `w_at_frontgrip_00` | An empty placeholder drawable: one triangle of 3 by 2 mm in the game's data. |
| `w_me_golfclub_01` | A drawable with four vertices and no faces at all four levels of detail, in the decoder's decode. The decoder writes a GLB with no mesh, which is not valid glTF, so the worker now reports "has no triangles in the game's data" and writes no model. |
| `w_sg_fortune_01` | The Khronos validator flags two zero normals on the pump. They are vertices whose stored normal word holds no normal and whose faces around them sum to zero, so the decoder's rebuild (`drawable.rs`, `rebuilt_normals`) leaves them zero. The check accepts that only when every validator error is of that kind and every non-unit normal is a zero vector. This is a limit of the decoder's decode (2 of 35,036 normals of that weapon); it was not worked around in the export. |

Not cross-checked with a second decoder: that the golf club and the placeholder are faceless in the game's data rather than in the decoder's decode.

### Results: interiors (December 3, 2026)

The decoder's catalog of `levels.rpf` lists 1,358 interiors (from 523,524 index entries; the index and the table of map files that hold interiors took about two hours on the hard disk). Exported with the library 0.31.4 and checked:

| Interior | Export | Result |
| --- | --- | --- |
| `int_igm_1_shell` (2 props) | defaults | passes; a 232 m shell, 24 triangles |
| `INT_BCT_1_GFA_BESPOKE` (130 props, 3 rooms, 25 lights) | defaults | passes: 226,349 triangles, 106 models, 367 images, validator 0 errors, no unresolved model |
| the same | `--rooms room_01_918e4ff1` | passes: 105 placed and 25 skipped by the room filter add up to the 130 entities; 17 lights |
| `int_del_1_gfa_bespoke` (171 props, 7 optional entity sets) | `--all-entity-sets --portals --probes` | passes: 171 props, 1 portal, 1 probe, 86 lights, 101 shared meshes |

`interior-counts-as-reported` compares the file with the decoder's report: the props are the nodes with a mesh outside the optional layers, the meshes they share are the decoder's `mesh_variants`, placed plus skipped entities are `total_entities`, and the Portals and ReflectionProbes layers have the exported counts. The collision layer was exported once (it scans `levels.rpf` for the linked bounds, 6 minutes on this disk) and is compared by its triangles.
The app was driven through both dialogs with `scripts/ui-smoke-game.mjs`: the lists load, the preview of `w_pi_duke_01` (11,154 triangles) and of `INT_BCT_1_GFA_BESPOKE` (207,322 triangles) shows in the 3D view.

Not covered: the tint-mask check does not apply to interiors (their posters and signs match the mask rule), the 76 GB index cannot be checked against a second index, and only 4 of the 1,358 interiors were exported.

### Results: vehicles (December 3, 2026)

The vehicle data (365 records, 324 named vehicles, built once from `packs.rpf` and `data.rpf`, about six minutes) and the plate designs are built by the index builder. 26 exports passed every check: a spread of 25 vehicles (cars, a motorcycle, a helicopter, a boat, trucks, trailers and a sprayer, 1 to 19 configurations each) in configuration 0, and `dominator` in configuration 3 with a paint override (`ff3300`) and the matte finish. The Dominator (configuration 0) is 204,053 triangles, 365 joints, in 8 seconds. Eight normals of that file are zero vectors that the decoder leaves (the same rule as the shotgun's pump above).
The real app was driven through the Vehicles dialog: 324 vehicles listed, 9 configurations for the Dominator, preview of 204,053 triangles.

Not covered: livery stickers (they need a saved livery file), the per-part `--with`/`--without` choice in the dialog (the worker accepts it), and 298 of the 324 vehicles.

## The order of events (`models/`)

The checks above are about data. The places where the app's behaviour depends on the order in which things finish (the dialog's replies, the index worker's start, stop and exit, choosing another game folder while an index builds) are modelled in TLA+ and checked with [everystate](https://www.npmjs.com/package/everystate) (`models/README.md`). Each violation that a model found was replayed against the real code, and the same replay is kept as a check (all need the game folder and print `ok` or `BUG` per property, exit code 1 on a bug):

| Check | Replays |
|---|---|
| `node models/repro/dialog-stale-ticket.mjs` | the real `app/game-ui.mjs` in a hidden Electron window with a stubbed `lib()`: an interior export running while the filter box is typed in, and a list read that began before an export |
| `node models/repro/index-host.mjs` | the real `app/game-host.mjs` and worker: `start(); stop(); start()` in one turn, then `stop()` must stop the builder that is running (with a control without the early stop); and two hosts on one data folder (two windows), which must run one builder, show it as running in the other window and free the folder when it is stopped |
| `node models/repro/library-configure.mjs` | the real `Library`: another game folder chosen while the index builds must not leave it "building" with nothing running, and forgetting the folder and choosing it again must end in a built index |
| `node models/repro/label-scan-cancel.mjs` | the real `scanLabels` and `scanRigs` on the real game index: a cancelled scan must stop within 5 s, report `complete: false` and write nothing later, and the next run must continue where it stopped |

Before the fixes of December 3, 2026 each of the four replays failed (typing in the filter dropped the export, `stop()` could not stop the builder after a late `close`, the library stayed "building" for good, a cancelled label scan went on to the end of its queue); after them all pass. The dialog, host and label-scan replays were checked against the code both before and after; the library replay was checked against a copy of the code as it was.
