# Using OpenSix

## First launch and the explorer

On the first launch OpenSix looks for `game_scarlett_master.exe` on your fixed drives and lists what it finds. Choose a folder from the list or use **Browse**. OpenSix checks the executable, saves the folder in its own data folder (`%APPDATA%OpenSix`), and opens it on every later launch. **Archive → Game folder** changes the choice. OpenSix only reads the game folder. It writes its settings and index inside `%APPDATA%OpenSix`.

The left tree shows the game folder, its `.rpf` archives, their nested archives, and the folders formed by entries whose paths are known. Click a node to open it. The list shows each file's icon, type, size and offset. Entries without a recovered path appear as their 64-bit hash in a monospaced font. A name that comes from a label stored inside a model carries a **label** badge. Entries whose hash matches a verified path show that path. Use the back, forward and up buttons (`Alt+Left`, `Alt+Right`, `Backspace`), the breadcrumb, `F5` to refresh, and `Ctrl+F` for search. Sort by clicking a column. Right-click an entry for **Preview**, **Extract file**, **Save stored bytes**, **Export model as GLB or FBX**, **Copy full path**, **Copy name** and **Copy hash**. The details pane shows the full archive path and the preview.

The first launch also builds a search index in the background. The first part walks every archive directory (about two minutes). The second part reads the system page of each model to collect the drawable labels it stores. This takes several minutes the first time and a USB hard drive is slower, and the progress shows at the bottom of the tree. The index is saved, so search is instant on later launches, and an interrupted scan resumes. **Archive → Rebuild search index** discards it. OpenSix rebuilds it automatically when an archive file changes.

## Searching the game

Type in the search box at the top. By default it searches every nested archive. Choose **This location** to search below the folder you are viewing. The search matches names, labels and hashes together:

| You type | OpenSix finds |
| --- | --- |
| `lucia` | Names and model labels that contain the text |
| `cs_jason_*fullbody*` | Wildcards. `*` matches any text and `?` one character |
| `hash:ab0d9aeda6791d76` or a full 8 or 16 digit hash | Entries with that 64-bit or 32-bit hash. A shorter prefix needs `hash:` or `0x` first |
| `ext:zdd` or `type:zft,zdr` | Entries with that extension |
| `hash:996fdba2db30cc12` | Also finds the texture pool entry with that key. A model's **Texture dependencies** list shows each material texture's key with a **Find in game** button |
| `bc7 1024x1024 peds` | Texture pool entries by format, size and pool path |

Use the chips under the heading to limit results to models, textures, animations and other types. Double-click a result to open its archive with the entry selected. Each result lists its full archive path. If a model-name scan is still running, the heading says so and more results appear as it advances. A result's name is never invented. It is either a verified path, a label stored in the model whose hash matches the entry (marked **label**), or the entry's hash.

## Weapons and interiors

**Assets → Weapons** and **Assets → Interiors** run the decoder's own exporters in the preview worker and show the result in the 3D view; **Save GLB** writes the same model. Both read the game through the decoder's indexes (the first use offers to build them; the indexes are kept and built once).

A weapon is listed with its number of parts and retail presets. Choose one to see its slots: each slot offers the default part, the other parts that fit it, and none. You can also choose one of the retail presets of the weapon (the set of parts and finishes that the game ships), and a level of detail. The model is the weapon skeleton with every fitted part, the layered-material finish of each part (its colours from the game's material library, as vertex colours) and the game's textures.

A vehicle is listed with its configurations. Choose one to see them (each with its body colour and the number of parts the game fits), and set the body paint (hex, or the configuration's own), the paint finish, the window tint, the plate text, whether the wheels are fitted and the lamps lit, and a level of detail. The model is the vehicle with the parts of the chosen configuration fitted (bumpers, bed or box, light bars, the stock alternatives that the parts choose), its paint, the rims and tyres on the wheel bones, the plate and the window tint, skinned to the vehicle's skeleton. The first use builds the vehicle data once, together with the interior index.

An interior is a building that the game builds from a shell, its rooms and the props placed in them. The list is every interior of `levels.rpf` (about 76 GB on the checked build), which the decoder scans once for its index and for the map files that hold interiors: that takes a long time on a hard disk, so the dialog builds it only when you ask. Choose an interior to see its rooms and optional entity sets, tick what to include (lights, portals, collision, reflection probes, textures; the collision is found by a scan of `levels.rpf` and takes about six minutes) and choose a level of detail. The model is the shell with every prop in place, as one instanced scene with the lights of the interior; a large interior takes a few minutes and several hundred megabytes.

The index build limits itself to six threads: scanning a 76 GB archive on every core at once exhausted the memory of the machine that it was developed on.

## Characters

A character is a set of drawables whose embedded labels share a prefix, such as `cs_lucia`. Searching for a name shows the matching characters above the results. Choose **Preview and export**, or open **Assets → Characters**. The dialog lists the character's parts by slot, preselects a complete cutscene body and head when the character has one, assembles the parts on one skeleton with their textures, and shows the result in 3D. **Save GLB** and **Save FBX** write the same model. The preview and both exports carry the skeleton, skin weights, three UV layers and the base-color texture OpenSix could resolve.

A modular character such as `player_story000_00` or `player_story000_01` has its own wardrobe kit in `packs.rpf`, a file named after the character that OpenSix finds by itself. The kit lists the character's outfits (230 for Jason, 271 for Lucia). The dialog has an **Outfit** choice, and the first one is a dressed look that the game defines more than once, so the character does not start undressed. An outfit names each garment, its textures and its colour. Garments come from the whole game, not only from the character's own labels, so an outfit can wear `shoescanvas` or `cs_jason_haircaesar`. Some outfits are only swimwear or underwear. Body helpers (hidden polygons, anatomy, body hair) and invisible placeholder garments are left out. A cutscene character such as `cs_petra_navarro` or `cs_annabelle` has a kit as well. Its kit gives the character's own head the face texture (the kit lists the head by name), and that texture sets the skin tone of the shared arms, hands, legs and feet.

When an outfit names several states of one garment (open or closed, with a holster), the plain one is worn. A garment has no colour texture: its colour is the layered-material preset that its kit item names (`GarmentPreset`), a record in the clothing material library of `data.rpf` with a colour, a fabric texture and tint-mask layers for each of the garment's sub-materials. OpenSix reads the presets that an outfit wears once, keeps them in its settings folder (`garment-fabrics.json`) and bakes each garment's colour texture from them, so a dress, a jumpsuit or a skirt comes out in the colour and weave that the game gives it. The palette tints do not colour these garments. A garment with no preset in the library, or when the library cannot be read, is coloured the old way: the game's 21 tint palettes are read from `textures.rpf` once and the garment's shade map is coloured with the palette row of its first tint (the other two tints are not decoded), and a garment that names no tint gets a **Fabric colour** choice: **Natural** keeps the shade map and jeans start as denim blue. Stockings, nails, rings and chains carry a tint mask as their colour texture, and they are coloured through the palette row of their tint (the alpha channel of the stockings is kept). All colours are baked into the exported textures, so GLB and FBX both carry them. A garment is stored in several copies, one for each detail level. OpenSix reads the vertex count of each copy when it assembles a garment and uses the one with the most vertices, because the size of the entry does not say which that is; the counts are kept in `copy-detail.json` in the settings folder.

Hair, eyebrows, eyelashes and beards are drawn from the strand grooms of `packs.rpf`. A hair drawable in a model is a placeholder of one triangle; OpenSix finds the groom files of each by name (a groom's name is the placeholder's name and a piece word such as `base`, `fringe` or `hairline`), draws their strands as flat ribbons and attaches them to the head bone, so they turn with the head in the animation player. The colour is the item's hair colour preset. The ribbons are a display of the stored guide strands and the strands that the game grows between them, not the game's hair shader, and they do not move on their own. A character with no wardrobe kit gets a neutral dark brown. Hair adds many triangles (a bob is about 160,000), which also go into the exported GLB and FBX.

A modular character is dressed over the shared arms and hands (`hand_…`) and legs and feet (`feet_…`) that the game stores without a character prefix. They are listed under **Hands** and **Feet skin** and selected by default, with the variant that matches the sleeves and the bottom garment so that skin does not show through the clothes. Their skin tone comes from the head texture. Ped clothing is skinned to the game's shared ped skeleton (the `ambient_malebody` and `ambient_femalebody` fragments), so the assembled model has the full ped bone set and a game clip such as a locomotion idle plays on it (139 of 145 bone tracks map for Jason). A watch is authored relative to the wrist bone and is not placed yet, so it is listed but not worn by default. At the top of the dialog, **Preview outfit** is the main preview. It exports the character with the decoder's own code instead of OpenSix's assembly: the outfit from the game's outfit list (choose it in **Outfit**), the drawable each item uses, the head with its own face texture, the painted skin of the body with the character's skin tone, tattoos and makeup, the garment colours, the skin that a garment hides, the skin overlays, the painted scalp, brows and beard, and strand hair grown by the decoder's generation and colour tables. It needs the decoder's indexes of `common.rpf`, `data.rpf` and `packs.rpf`, which OpenSix builds in the background when you press **Build the game index** (about two minutes on a hard disk, once; they are kept in `%APPDATA%\OpenSix\game-index` and take about 160 MB). The part list below does not apply to this preview. Its strands are drawn as ribbons, thinned to about 500,000 triangles: two ribbons cross along each strand that is kept (one lies against the head, one stands on it, because a model cannot turn a ribbon toward the camera as the game does). A ribbon is as wide at each point as the strand is there (the width and thickness curve of the strand's material in the game's tables, or the groom's own width and taper) times the number of strands that were left out, the way the game widens the strands that it thins, so that the ribbons that are kept cover what all the strands covered; every ribbon has a least width after that widening, which stands in for the game's minimum width of about two pixels and its dithered coverage (head hair and beards 0.6 mm where no strand is left out and 1 mm where strands are, brows 0.4 mm, lashes 0.5 mm), and brows and lashes keep every strand while the rest of the hair shares what is left of the budget. The seam stitches of the garments are baked with the game's addressing of the stitch atlas, so they come out as thin double lines along the seams. A single character takes 20 to 90 seconds. **Preview assembled character**, under the part list, is OpenSix's own assembly, which finds hair pieces by name and can lose some; its hair ribbons are the older kind (flat, with a width from the groom's stored width), and the animation player still plays that assembly.

A hairstyle drawable is an empty placeholder of one triangle, as are eyebrows, eyelashes and beards, and OpenSix leaves such a drawable out of the assembled model; their strands are drawn from the grooms instead (see above). Under the 3D view of a model with a face network, an **Expression** panel lists the head's shape keys (`face_000` and on) as sliders with a filter box; the game's own names for them are not in its files. A **View** panel switches between shaded, unlit base colour, normals, a UV checker and vertex colour, turns wireframe on, hides or solos one material, offers a fly camera (WASD, Q and E, drag to look, Shift for speed) and copies a screenshot of the 3D view. See [compatibility](compatibility.md).
Searching also finds clip dictionaries. Each dictionary carries its own name, the names of its clips and the animation files it uses. A dictionary's name is shown as its file name when its hash matches the entry, and its clip names are searchable.

## Top menus

Use **Archive** to change the game folder, search, open other files, import paths, and export the selected archive index. When a complete supported `shaders.rpf` is selected, **Export shader index** writes the decoded records and their searchable names and links.

**Archive → Extract matching files** uses the current search, folder and name filter. It creates a new output folder with the decoded files and a report that lists any entries the decoder could not extract.

**World**, **Assets**, and **Data** open separate tool dialogs. Select a file in the archive browser first and choose **Use selected entry**, or use **Open decoded file** to work with an extracted resource. For a resource with separate system and graphics pages, use the corresponding archive entry so OpenSix can read the layout from its directory record.

- **World** opens terrain, placement, navigation and timecycle tools. Navigation tiles can be filtered to road polygons and exported as GLB, FBX or JSON.
- **Assets** opens handling, groom, cloth and particle reports, plus audio-bank and movie playback. For Bink 2, the built-in player supports video, stepping and seeking. **Bink audio tracks** plays and saves supported DCT tracks as WAV. See below for the Bink 1 and synchronized Bink audio helper.
- **Data** opens the localization search, typed PSIN inspection and script XML extraction. Localization CSV preserves game text and quotes spreadsheet formula prefixes as literal text.

## Authoring and conversion

Open an archive with the matching executable, then choose **Archive → Create unsigned RPF9**. Pick a folder of files and a new output path. The new archive stores the files and their relative paths. Reopen it in OpenSix to browse and extract them. This writer uses ordinary file records and a path manifest for OpenSix. Retail signing and resource-aware replacement still require a validated writer for those formats.

**World → Export GTA V map (YMAP)** takes a decoded placement entry or a placement JSON report. It preserves archetype hashes and transforms. The target game needs the referenced archetypes and models. The **Assets** menu converts local OBJ to YDR or YBN, and DDS to YTD. **Data → Create GTA V archetypes (YTYP)** accepts an archetype JSON document using the [6to5m converter schema](https://github.com/DesignWithTommy/6to5m/blob/5d62e745bb4413d7f21923b23c713b6651728868/src/gta5/meta.rs). These tools write GTA V resources for use in a mod project.

For grooms, select the archive entry or open a `.osgroom` bundle with **Assets → Hair and fur guides**. The bundle preserves the original decoded system and graphics pages. The 3D view displays ribbons along the guide points. OBJ export stores the guides as lines.

Download [OpenSix 1.7.2](https://github.com/cyberpulse2077/OpenSix/releases/latest/download/OpenSix.exe) and run it on Windows x64. The version is in the window title and next to the name in the header, where clicking it opens **About**. It is also in the file's **Properties → Details**, and `OpenSix.exe --version --report <new local file>` writes it to a file (the portable executable does not pass console output through). Choose the game folder from the supported Scarlett build. OpenSix reads the executable in that folder to get the archive format tables, and the game stays closed.

## Archives and filenames

The explorer opens archives and nested archives as folders. Select an entry to see its size, offset, hashes, and available preview. OpenSix rejects incomplete archives. **Open archive** (and **Archive → Open other RPF9**) adds a file or folder from outside the game folder under **Opened files** in the sidebar.

Use **Archive → Import paths** with one candidate path per line. Once the background scan has read the labels, OpenSix also names the files that belong to a labelled thing: a name is hashed plain and with the suffixes that files of one thing share (`_lod1`, `_cull_00`, `_hi`, `_dtl` and about 60 more that the labels themselves show), and a row is named only when the whole 64-bit hash matches. These names show with the **label** badge, the entry details give their source as derived from a known name (about 187,000 rows of the checked build, in a second or two), and the search finds them. They are shown and searched only: the Characters dialog still matches wardrobe items by label. A matching path appears as a verified name. The background index reads the drawable labels stored inside models and makes them searchable. When the 64-bit hash of a label matches its entry, the entry's name is that label plus its extension, shown with a **label** badge. A label can describe an asset even when its original archive path is unknown, and those entries stay unnamed.

**Extract file** saves decoded data. **Save stored bytes** keeps the entry as it was stored in the archive.

## Animation player

Open **Assets → Animation player**, or choose **Animate this character** in the Characters dialog. The left side lists the clip dictionaries that animate the ped skeleton (people, not vehicles or props), with a search box that matches dictionary names and clip names and a group filter. Choose a dictionary, then a clip. The character is Jason, Lucia, or any character you find by name; the same look as in the Characters dialog is used when you come from there.

The controls are play, pause, stop, restart, frame back and forward, a timeline with the frame and time, a speed slider (0.1× to 2×), loop, **Root motion** (the clip's travel, or in place), **Mirror**, **Skeleton**, **Model**, **Grid** and **Shadows**, front, back, left, right and reset views, and full screen. The line under the viewport gives the clip's duration, its frame count at 30 fps and the rates the game stores it at. **Export 30 fps** saves the current clip on the shown character as GLB or FBX, with or without skin; root motion goes onto the root bone.

A clip animates about 140 bones. The rest of a character's roughly 850 bones (muscles, twist bones, garment bones, heels) are moved by small programs that the game runs on top of the clip. OpenSix reads those programs from `anim.rpf` and runs them for the shown body and garments, so the preview and the export move those bones too; **Helper bones** switches that off. Which garment programs belong to a garment is worked out from the garment's file name, because the game's own table was not found; for a garment whose name matches no set (sweatshirts, vests, towels, some underwear), the set that writes the helper bones the garment is skinned to is used instead. A heeled shoe runs one program per heel height: the game lists a full and a reduced-detail copy, and running both would pose the foot twice.

The game also ships an invisible cull drawable for most garments (`<garment>_cull_00`) that marks the skin the garment covers. The player leaves out the body triangles that lie on it, because that skin can only poke through the cloth; skin beyond a hem or neckline stays. For that reason the player dresses the character over the whole shared arms, legs and feet, not over the variants that the game cuts for one kind of garment (`hand_…_tshirt_a02`): under a garment with another cut, such a variant leaves a hole as soon as the arm moves. The Characters dialog keeps showing the variant that fits the look.

Tight clothing is also made to follow the skin it lies on. The game keeps cloth and skin together with data that OpenSix does not read; without it, a strap or a trouser leg slides a few millimetres to a centimetre against the skin and sinks into it. A garment vertex that lies within about 1 cm of the skin takes the skin's bones, fading out to nothing at 4 cm, whichever limb the skin belongs to (at a shoulder the cloth is the torso's and the skin the arm's); loose cloth keeps its own skinning. Stockings and tights count as clothes that are fitted. This is an approximation of tight cloth and not the game's method.

A dress takes one rig set that fits its length (a mid-length dress with sleeves had been given two sets, one full-length and one mid-length with long sleeves, which fought over the same bones).

## Models and animation

Open a drawable, fragment, or dictionary, then choose a drawable and detail level when the asset offers them. Drag to orbit and scroll to zoom. **Material and texture sources** shows the resolved texture references and any gaps. Save GLB or FBX from the preview.

For animation, open a clip dictionary and select **Use clip on a model**. Open a model with compatible bones and use the playback controls to inspect the motion. The preview reports how many bone tracks it mapped.

To combine parts, add each model in **Model assembly** and choose **Preview assembly**. For wheels, add the vehicle body first. Enter front and rear scales and add each wheel component. Open a supported wardrobe catalog and choose **Assemble wardrobe kit** when its drawable archives are open. The kit’s JSON report includes its texture and palette references.

## TTPF texture pools

Select **Open texture pool** and choose a complete `.ttpf` file. Search by key, format, or name. Choose a mip and, for supported layouts, an array slice, cube face, or volume slice. **Save DDS** keeps the chain starting at the first available source mip. When you preview a lower mip, **Save DDS from mip** exports the chain starting there. A PNG export saves the displayed image.

![OpenSix decoding a car wash image from the GTA VI UI texture pool](images/car-wash-preview.png)

The portable EXE includes VIctory’s BCPack decoder. To use it on more textures, [download the matching table file](https://github.com/Marvisak/VIctory/raw/63bcca43c6a00a758510398fa43096ce7e4f7df0/crates/victory-formats/src/bcpack-tables.bin), save it as `bcpack-tables.bin` beside `OpenSix.exe`, and open the pool as usual. OpenSix picks up the file automatically. When a source mip is unavailable, OpenSix can preview a lower mip it can verify.

## Audio and video

Select a track in a supported audio bank to listen or save it. Opus, PCM, XMA2, and music stems play in the app. OpenSix decodes XMA2 itself, so the track list has the original **XMA2** track and a decoded track that you can play and save as **WAV**. If the built-in decoder rejects a stream and [FFmpeg](https://ffmpeg.org/) is on `PATH` (or `OPENSIX_FFMPEG` holds its absolute path), OpenSix tries FFmpeg.

For supported Bink movies, use the `Tools/bink-player.exe` from the [rpf9-explorer v1.3 release](https://github.com/breadbbbb/rpf9-explorer/releases/tag/v1.3). Place it beside OpenSix.exe or set `OPENSIX_BINK_PLAYER` to its absolute path. OpenSix checks that it has the expected helper before starting playback.

## Batch workflows

Use `--report` with a new local file to get JSON Lines from the portable executable. Search gives you the entry ID to use for an export. `--recursive` includes nested archives, `--labels` indexes embedded model labels, and `--names` imports a path list. Leave out `--exe` for a TTPF.

```powershell
.\OpenSix.exe --cli search 'C:\Game\data.rpf' --exe 'C:\Game\game_scarlett_master.exe' --recursive --query zft --report 'C:\Exports\search.jsonl'
.\OpenSix.exe --cli export 'C:\Game\data.rpf' --exe 'C:\Game\game_scarlett_master.exe' --recursive --id '<entry-id>' --out 'C:\Exports\Models' --report 'C:\Exports\export.jsonl'
```

Add `--stored` to export the stored representation of an archive entry. Pass `--id` more than once to extract a batch.

## Updates

OpenSix checks for a newer release by itself. Each time it starts, a few seconds after the window opens, it asks GitHub's public list of releases (`api.github.com/repos/cyberpulse2077/OpenSix/releases/latest`) for the latest stable release and compares its version with the one you run. The request carries only the name `OpenSix` and its version number, with nothing about you, your PC or the game. GitHub sees your IP address, as with any web request. This is the only network request OpenSix makes. A failed check, for example when you are offline, is quiet.

When a newer release exists, a note appears at the bottom right. **Details** shows the release notes and the file's SHA-256. **Open the download page** opens the release page in your browser. **Skip this version** hides the note until a later release. OpenSix never downloads or installs a release itself.

Click the version in the header to open **About**, or choose **Archive → Check for updates**, to check now or to switch the automatic check off. The choice is saved in OpenSix's settings in `%APPDATA%OpenSix`.