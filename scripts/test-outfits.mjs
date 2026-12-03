// Tests for outfit selection, slot rules, kit expansion and tint palettes. Run: node --test scripts/test-outfits.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { partGroup, partItem } from '../app/characters.mjs';
import { defaultOutfitId, describeOutfit, pickLook, signature } from '../app/outfit-look.mjs';
import { DEFAULT_TINT_PALETTE, expandKit, outfitRoots, wornState } from '../app/wardrobe-catalog.mjs';
import { decodePng, encodePng, samplePalette, tintWithPalette } from '../app/ped-finish.mjs';

const item = (label, rowIndex = 1) => ({ label, group: partGroup(label), rowIndex });

test('slot words come from the token before the fit tag', () => {
  assert.equal(partItem('cs_jason_haircaesar_mr1_000_straight_l02_non_sf_n_full'), 'haircaesar');
  assert.equal(partGroup('cs_jason_haircaesar_mr1_000_straight_l02_non_sf_n_full'), 'hair');
  assert.equal(partGroup('shoescanvas_mr1_001_low_fh_full'), 'feet');
  assert.equal(partGroup('shortscargo_mr1_001_regular_mw_long_full'), 'bottom');
  assert.equal(partGroup('tshirtcrewneck_mr1_012_regular_cc_un_short_full'), 'top');
  assert.equal(partGroup('s01_watchsports_mr1_000_regular_ws00_full'), 'watch');
  assert.equal(partGroup('head_mr1_cau_000_m_eyes'), 'head eyes');
});

test('a bracelet is not a bra', () => {
  assert.equal(partGroup('braceletchain_fr1_004_small_ws00_full'), 'wrist');
  assert.equal(partGroup('brabalcony_fr1_000_regular_ws00_full'), 'top');
  assert.equal(partGroup('brasports_fr1_000_regular_ws00_full'), 'top');
});

test('the look takes one garment per slot, skipping helpers and alternatives', () => {
  const look = pickLook([
    item('invisible_brabalcony_fr1_000_regular_ws00_full', 1), item('hiddenpoly_fr1_001_regular_ws00_full', 2),
    item('tshirtcrewneck_mr1_012_regular_cc_un_short_alt_00', 3), item('tshirtcrewneck_mr1_012_regular_cc_un_short_full', 4),
    item('pantsjeans_mr1_014_slim_mw_long_holsterright_alt_00', 5), item('pantsjeans_mr1_014_slim_mw_long_full', 6),
    item('shoessneakers_mr1_018_low_fh_full', 7), item('s01_watchsports_mr1_000_regular_ws00_full', 8),
    item('chesthairfull_mr1_003_curly_regular_full', 9), item('hatcapcasual_mr1_008_regular_ws00_full', 10),
  ]).map(entry => entry.rowIndex);
  assert.deepEqual(look, [4, 6, 7, 10]);
});

test('an alternative is worn when a garment has no plain version', () => {
  const look = pickLook([item('pantsjeans_mr1_014_slim_mw_long_alt_00', 1)]);
  assert.equal(look.length, 1);
});

test('a full-body piece replaces the top and bottom', () => {
  const look = pickLook([item('tshirtcrewneck_mr1_012_regular_cc_un_short_full', 1), item('pantsjeans_mr1_014_slim_mw_long_full', 2), item('dressmini_fr1_000_slim_high_full', 3)]);
  assert.deepEqual(look.map(entry => entry.rowIndex), [3]);
});

test('outfits are described by their main garments', () => {
  assert.equal(describeOutfit([item('tshirtcrewneck_mr1_012_regular_cc_un_short_full'), item('shortscargo_mr1_001_regular_mw_long_full'), item('shoescanvas_mr1_001_low_fh_full')]),
    'tshirtcrewneck · shortscargo · shoescanvas');
  assert.equal(describeOutfit([item('beardstubble_mr1_000_straight_l02_m_full')]), 'body only');
});

test('the default outfit is a dressed look that the game defines most often', () => {
  const dressed = [item('tshirtcrewneck_mr1_012_regular_cc_un_short_full'), item('shortscargo_mr1_001_regular_mw_long_full'), item('shoescanvas_mr1_001_low_fh_full')];
  const underwear = [item('undiesboxers_mr1_000_compression_lw_full'), item('hairflow_mr1_000_wavy_l05_non_non_m_full')];
  const outfits = [
    { id: 1, items: underwear }, { id: 2, items: underwear }, { id: 3, items: underwear },
    { id: 4, items: [item('hoodiepullover_mr1_000_regular_cc_un_long_full'), item('pantscargo_mr1_000_regular_mw_long_full'), item('shoescanvas_mr1_001_low_fh_full')] },
    { id: 5, items: dressed }, { id: 6, items: dressed },
  ];
  assert.equal(defaultOutfitId(outfits), 5, 'the repeated dressed look, not the repeated underwear');
  assert.equal(signature(dressed), 'shoescanvas|shortscargo|tshirtcrewneck');
  assert.equal(defaultOutfitId([{ id: 9, items: underwear }]), 9, 'with no dressed look, any outfit');
  assert.equal(defaultOutfitId([]), null);
});

// ----- kit expansion and worn state on a small synthetic catalogue -----
const ZERO = '0000000000000000';
const state = (id, drawable = ZERO, albedo = ZERO) => ({ id, drawable, albedo, normal: ZERO, extra: ZERO });
const preset = (id, parent, states, tints = [255, 255, 255], palette = 0, drawables = []) => ({ id, parent, states, tints, palette, drawables, category: 0 });
function catalogue() {
  const presets = new Map([
    [10, preset(10, 0, [state(7, 'aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb')], [0, 0, 0])],
    [11, preset(11, 10, [], [255, 255, 255])], // inherits state and tint from 10 (unset), so no tint at all
    [12, preset(12, 0, [state(7, 'cccccccccccccccc')], [100, 0, 157], 0xa7c8d8e0)],
    [13, preset(13, 12, [], [255, 255, 255])], // inherits the tint of 12
    [14, preset(14, 0, [state(7, 'dddddddddddddddd')], [19, 19, 19], 0)], // names no palette
    [15, preset(15, 0, [], [255, 255, 255], 0, [0x1234])], // a face: lists its drawable by name hash
  ]);
  const kits = [
    { id: 100, members: [{ child: 10, state: 7 }, { child: 101, state: 0 }] },
    { id: 101, members: [{ child: 12, state: 7 }, { child: 13, state: 7 }] },
    { id: 102, members: [{ child: 14, state: 7 }, { child: 15, state: 7 }, { child: 100, state: 0 }] },
    { id: 103, members: [{ child: 999, state: 7 }] },
  ];
  return { presets, kits };
}

test('outfits are the kits that no other kit contains, and kits nest', () => {
  const catalog = catalogue();
  assert.deepEqual(outfitRoots(catalog).map(kit => kit.id), [102, 103]);
  const entries = expandKit(catalog, catalog.kits[2]).map(entry => entry.preset.id);
  assert.deepEqual(entries, [14, 15, 10, 12, 13], 'kit 102 expands kit 100, which expands kit 101');
  assert.deepEqual(expandKit(catalog, catalog.kits[3]), [], 'a member that is neither preset nor kit is ignored');
});

test('a kit that contains itself does not loop', () => {
  const catalog = catalogue();
  catalog.kits.push({ id: 200, members: [{ child: 201, state: 0 }] }, { id: 201, members: [{ child: 200, state: 0 }, { child: 10, state: 7 }] });
  assert.deepEqual(expandKit(catalog, catalog.kits.at(-2)).map(entry => entry.preset.id), [10]);
});

test('the worn state takes missing values from the parents and resolves the tint chain', () => {
  const catalog = catalogue();
  const inherited = wornState(catalog, catalog.presets.get(11), 7);
  assert.equal(inherited.drawable, 'aaaaaaaaaaaaaaaa');
  assert.equal(inherited.albedo, 'bbbbbbbbbbbbbbbb');
  assert.equal(inherited.tint, null, 'every item up the chain is unset (255 or 0)');
  const tinted = wornState(catalog, catalog.presets.get(13), 7);
  assert.deepEqual(tinted.tint, { palette: 0xa7c8d8e0, rows: [100, 0, 157], item: 12 });
  const defaulted = wornState(catalog, catalog.presets.get(14), 7);
  assert.equal(defaulted.tint.palette, DEFAULT_TINT_PALETTE, 'a tint that names no palette uses the default palette');
  const face = wornState(catalog, catalog.presets.get(15), 7);
  assert.equal(face.drawable, ZERO);
  assert.deepEqual(face.names, [0x1234], 'a preset can list its drawables by name hash');
});

// ----- tint palettes -----
function palette() {
  // 64 x 4, row r ramps its red channel from r*10 at texel 2 to r*10+53 at texel 55; green is the row, blue is 7.
  const width = 64, height = 4, rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 4;
    rgba[o] = Math.min(255, y * 10 + Math.min(Math.max(x, 2), 55) - 2); rgba[o + 1] = y; rgba[o + 2] = 7; rgba[o + 3] = 255;
  }
  return { width, height, rgba };
}

test('a palette row is sampled along its ramp at the shade', () => {
  const p = palette();
  assert.deepEqual(samplePalette(p, 1, 0), [10, 1, 7]);
  assert.deepEqual(samplePalette(p, 1, 255), [63, 1, 7]);
  assert.deepEqual(samplePalette(p, 2, 128), [47, 2, 7]);
  assert.deepEqual(samplePalette(p, 99, 0), [30, 3, 7], 'a row past the end clamps to the last row');
});

test('a shade map is coloured by the green channel and written as a PNG', () => {
  const p = palette();
  const shade = { width: 2, height: 1, channels: 4, data: Buffer.from([255, 0, 9, 128, 255, 255, 9, 128]) };
  const png = tintWithPalette(shade, p, 1);
  const back = decodePng(png);
  assert.equal(back.width, 2);
  assert.deepEqual([...back.data.subarray(0, 3)], [10, 1, 7]);
  assert.deepEqual([...back.data.subarray(3, 6)], [63, 1, 7]);
});

test('PNG files round-trip', () => {
  const rgb = Buffer.from(Array.from({ length: 3 * 4 * 3 }, (_, i) => (i * 37) & 255));
  const back = decodePng(encodePng(4, 3, rgb));
  assert.equal(back.width, 4);
  assert.equal(back.height, 3);
  assert.deepEqual([...back.data], [...rgb]);
});

test('the arms that a look wears follow the sleeves of its top, and a dress says nothing about sleeves', async () => {
  const { skinOptions } = await import('../app/characters.mjs');
  const skin = ['hand_fr1_000_full', 'hand_fr1_000_tshirt_a02', 'hand_fr1_000_nude_cull', 'feet_fr1_000_full'].map(name => ({ name, rowIndex: 1 }));
  const hands = top => skinOptions(skin, top ? { label: top } : null, null).find(option => option.default && option.name.startsWith('hand_')).name;
  assert.equal(hands('tshirtcrewneck_fr1_001_regular_cc_un_short_full'), 'hand_fr1_000_tshirt_a02', 'short sleeves: the arms cut for a T-shirt');
  assert.equal(hands('sweatshirtcrewneck_fr1_000_loose_cc_un_long_full'), 'hand_fr1_000_full', 'long sleeves: the whole arms');
  // `mid` is the length of this dress, which has cap sleeves; it is not a sleeve length
  assert.equal(hands('cs_annabelle_dressblouson_fr1_003_slim_mid_full'), 'hand_fr1_000_full');
  assert.equal(hands('jumpsuit_fr1_000_slim_short_full'), 'hand_fr1_000_full');
});

test('an animated character wears the whole shared skin instead of the variants that the game cuts for one kind of garment', async () => {
  const { uncutSkin } = await import('../app/characters.mjs');
  const parts = ['hand_fr1_000_full', 'hand_fr1_000_tshirt_a02', 'feet_fr1_000_full', 'feet_fr1_000_shortshigh_a02', 'feet_mr1_000_pants_a01'].map(name => ({ name }));
  const name = part => uncutSkin({ name: part }, parts).name;
  assert.equal(name('hand_fr1_000_tshirt_a02'), 'hand_fr1_000_full');
  assert.equal(name('feet_fr1_000_shortshigh_a02'), 'feet_fr1_000_full');
  assert.equal(name('hand_fr1_000_full'), 'hand_fr1_000_full');
  assert.equal(name('feet_mr1_000_pants_a01'), 'feet_mr1_000_pants_a01', 'no whole skin of that fit in the list: the part stays');
  assert.equal(name('shirt_fr1_000_regular_un_full'), 'shirt_fr1_000_regular_un_full', 'only skin parts are replaced');
});

test('the lashes of a head are lashes, and the face is the head worn by default', async () => {
  const { outfitOptions } = await import('../app/characters.mjs');
  assert.equal(partGroup('head_fr1_cau_000_m_eyelashes_full'), 'lashes');
  assert.equal(partGroup('head_fr1_cau_000_m_eyes_full'), 'head eyes');
  assert.equal(partGroup('head_fr1_cau_000_m_full'), 'head');
  // The names sort with the lashes before the face; the lashes used to be the first part of the head slot and so the default head.
  const parts = ['eyelashes_full', 'eyes_full', 'full'].map((tail, i) => ({ name: 'cs_petra_navarro_head_fr1_cau_000_m_' + tail, rowIndex: i + 1, size: 100 }));
  const options = outfitOptions(parts, 'cs_petra_navarro');
  const worn = options.filter(option => option.default).map(option => option.label);
  assert.deepEqual(worn.sort(), ['head_fr1_cau_000_m_eyelashes_full', 'head_fr1_cau_000_m_eyes_full', 'head_fr1_cau_000_m_full']);
  assert.equal(options.find(option => option.label.endsWith('_eyelashes_full')).group, 'lashes');
  assert.equal(options.filter(option => option.group === 'head').length, 1);
  assert.equal(options.find(option => option.group === 'head').label, 'head_fr1_cau_000_m_full');
});

test('a face preset in the character\'s own kit gives its head the face texture, by the name of the head', async () => {
  const { taggedVariants, drawableVariants } = await import('../app/wardrobe-catalog.mjs');
  const BASE = 0x44e21c90;
  const catalog = { presets: new Map([[1, { ...preset(1, 0, [state(BASE, 'abababababababab', '9aa868dc5b6dfc4e')], [255, 255, 255], 0, [0xb89cb2a2]) }]]), kits: [] };
  const byName = taggedVariants(catalog);
  assert.equal(byName.get(0xb89cb2a2)[0].albedo, '9aa868dc5b6dfc4e', 'the head named in the preset wears its albedo');
  assert.equal(byName.get(0x1234), undefined);
  assert.equal(drawableVariants(catalog).get('abababababababab')[0].albedo, '9aa868dc5b6dfc4e', 'and the drawable that the state names does too');
});

test('a tint mask is told from a colour texture and is coloured through the palette with its alpha kept', async () => {
  const { maskShare, tintMaskWithPalette, MASK_SHARE } = await import('../app/ped-finish.mjs');
  // A mask holds red and blue at their ends and carries the shade in green (stockings, nails, rings).
  const mask = { width: 2, height: 2, channels: 4, data: Buffer.from([0, 110, 0, 255, 255, 115, 0, 255, 0, 120, 255, 255, 0, 110, 0, 0]) };
  assert.equal(maskShare(mask), 1, 'a clear pixel is not counted, the others are all mask values');
  assert.ok(maskShare(mask) >= MASK_SHARE);
  // A skin or eye picture has red and blue between their ends.
  const colour = { width: 2, height: 1, channels: 4, data: Buffer.from([151, 120, 110, 255, 90, 140, 130, 255]) };
  assert.ok(maskShare(colour) < MASK_SHARE);
  const back = decodePng(tintMaskWithPalette(mask, palette(), 1));
  assert.equal(back.channels, 4);
  assert.deepEqual([...back.data.subarray(0, 3)], [...samplePalette(palette(), 1, 110)], 'the shade is the green channel');
  assert.deepEqual([...back.data].filter((_, i) => i % 4 === 3), [255, 255, 255, 0], 'the alpha channel is kept');
});

test('the copy of a drawable with the most vertices is the detailed one, not the largest entry', async () => {
  const { moreDetailed } = await import('../app/characters.mjs');
  // The tank top of Lucia's outfit: the larger entry holds two detail levels, the smaller one a single richer level.
  const larger = { row: 1212132, size: 416032, vertices: 2611, triangles: 2797 };
  const richer = { row: 1212310, size: 415008, vertices: 4192, triangles: 4987 };
  const low = { row: 1212174, size: 78112, vertices: 600, triangles: 700 };
  assert.equal(moreDetailed(richer, larger), true);
  assert.equal(moreDetailed(larger, richer), false);
  assert.equal([larger, low, richer].reduce((best, copy) => (moreDetailed(copy, best) ? copy : best)).row, 1212310);
  // Equal vertices: more triangles, then the larger entry, then the earlier row.
  assert.equal(moreDetailed({ ...richer, triangles: 5000 }, richer), true);
  assert.equal(moreDetailed({ ...richer, size: 500000 }, richer), true);
  assert.equal(moreDetailed({ ...richer, row: 5 }, richer), true);
  assert.equal(moreDetailed(richer, richer), false);
  assert.equal(moreDetailed({ ...low, vertices: -1, triangles: -1 }, low), false, 'a copy that could not be read never wins');
});

test('a drawable of one triangle is a groom placeholder; a copy that could not be read is not', async () => {
  const { isPlaceholderGeometry } = await import('../app/characters.mjs');
  assert.equal(isPlaceholderGeometry(1), true, 'hair, eyebrows, eyelashes and beards hold one triangle');
  assert.equal(isPlaceholderGeometry(0), true);
  assert.equal(isPlaceholderGeometry(2), false);
  assert.equal(isPlaceholderGeometry(4192), false);
  assert.equal(isPlaceholderGeometry(-1), false, 'unreadable: keep the part');
});

test('a state names the cull drawable of its garment, and a colour variant takes it from its base garment', async () => {
  const { CULL_PARAMETER, wornState } = await import('../app/wardrobe-catalog.mjs');
  const cull = 'cccccccccccccccc';
  const base = preset(20, 0, [{ ...state(7, 'aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'), params: [{ key: 438771172, hash: 'dddddddddddddddd' }, { key: CULL_PARAMETER, hash: cull }] }], [0, 0, 0]);
  const variant = preset(21, 20, [{ ...state(7), params: [] }], [10, 10, 10], 0xa7c8d8e0);
  const bare = preset(22, 0, [state(7, 'eeeeeeeeeeeeeeee')], [0, 0, 0]);
  const catalog = { presets: new Map([[20, base], [21, variant], [22, bare]]), kits: [] };
  assert.equal(wornState(catalog, base, 7).cull, cull);
  assert.equal(wornState(catalog, variant, 7).cull, cull, 'the colour variant has no parameter of its own');
  assert.equal(wornState(catalog, bare, 7).cull, ZERO, 'a garment without a cull drawable names none');
});

test('a garment preset and a hair colour preset are the first ones along the parent chain', async () => {
  const { HAIR_PRESET_TAG, wornState } = await import('../app/wardrobe-catalog.mjs');
  const base = { ...preset(30, 0, [state(7, 'aaaaaaaaaaaaaaaa')], [0, 0, 0]), garment: 0x2eb43c37, tags: [{ key: HAIR_PRESET_TAG, values: [0x25d4fd66] }] };
  const variant = { ...preset(31, 30, [state(7)], [10, 10, 10], 0xa7c8d8e0), garment: 0, tags: [] };
  const own = { ...preset(32, 30, [state(7)], [10, 10, 10], 0xa7c8d8e0), garment: 0x00000abc, tags: [{ key: HAIR_PRESET_TAG, values: [0x0000cbd4] }] };
  const none = { ...preset(33, 0, [state(7, 'bbbbbbbbbbbbbbbb')], [0, 0, 0]), garment: 0, tags: [] };
  const catalog = { presets: new Map([[30, base], [31, variant], [32, own], [33, none]]), kits: [] };
  assert.equal(wornState(catalog, base, 7).garment, '2eb43c37', 'hex, eight digits');
  assert.equal(wornState(catalog, variant, 7).garment, '2eb43c37', 'a colour variant has no preset of its own');
  assert.equal(wornState(catalog, own, 7).garment, '00000abc', 'its own preset wins');
  assert.equal(wornState(catalog, none, 7).garment, null);
  assert.equal(wornState(catalog, variant, 7).hair, '25d4fd66');
  assert.equal(wornState(catalog, own, 7).hair, '0000cbd4');
  assert.equal(wornState(catalog, none, 7).hair, null);
});

test('the groom files of a hair style are named by piece words after its placeholder', async () => {
  const { PIECE_WORDS, WORD_NUMBERS } = await import('../app/hair-pieces.mjs');
  const { murmurName64 } = await import('../app/rpf9.mjs');
  for (const word of ['base', 'hairline', 'fringe', 'nape_filler', 'bunloose']) assert.ok(PIECE_WORDS.includes(word), word);
  assert.ok(WORD_NUMBERS.includes('') && WORD_NUMBERS.includes('2'));
  assert.equal(new Set(PIECE_WORDS).size, PIECE_WORDS.length, 'each word once');
  // the archive lists every file under the name id (the 64-bit murmur hash of its name): the placeholder and one of its grooms
  assert.equal(murmurName64(Buffer.from('cs_annabelle_hairbob_fr1_000_curly_l05_non_sl_n_full')), 'ffb6160323750791');
  assert.equal(murmurName64(Buffer.from('cs_annabelle_hairbob_fr1_000_curly_l05_non_sl_n_base')).length, 16);
});
