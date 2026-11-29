# VIctory

OpenSix builds two native pieces from [VIctory](https://github.com/Marvisak/VIctory), revision [63bcca4](https://github.com/Marvisak/VIctory/commit/63bcca43c6a00a758510398fa43096ce7e4f7df0). VIctory is licensed under GPL-3.0 (its BCPack table file has its own terms; see its asset policy). The pieces use one file each from the `victory-formats` crate:

- `native/bcpack/` builds `bcpack.rs` into the library that the texture-pool worker loads to decode BCPack textures.
- `native/xma/` builds `xma.rs` and `xma/tables.rs` into the XMA2 decoder of the preview worker. The decoder follows FFmpeg's `wmaprodec.c` (LGPL-2.1-or-later, used under GPL-3.0-or-later), as its header says.

The build script applies three patches to the pinned checkout, in this order:

- [`external-tables.patch`](external-tables.patch) makes `Tables::builtin`, which embeds VIctory's table file, test-only, because OpenSix reads the table file from beside the executable and does not ship it.
- [`bc7-rotation.patch`](bc7-rotation.patch) applies the channel rotation of a BC7 control word only for modes 4 and 5, the only modes that have one. The control words that the stream selects never set those bits for other modes, but 30 of the 246 dictionary entries do, and the unpatched decoder would swap channels for a block that reuses one. All 98 BCPack textures in the game's five texture pools decode identically with and without it, so the patch has not been seen to change a real texture. It adds a unit test.
- [`xma-module-path.patch`](xma-module-path.patch) names the file of the decoder's table module, because OpenSix compiles `xma.rs` from outside the VIctory tree through a path attribute.
