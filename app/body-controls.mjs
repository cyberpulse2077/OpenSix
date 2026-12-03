// The body shape controls of the game's body-shape presets and the rig inputs they drive, from the decoder (GPL-3.0): (name, input for positive values,
// input for negative values, driven by the absolute value). A control with no negative input has no negative range. The head scale is the
// rig scaling BM_Head by 1 + value, so it stops at half size below.
export const BODY_CONTROLS = [
  ['gcweightback', 0x722b3991, 0xe79422cf],
  ['gcweightbelly', 0xefc858c0, 0x74a5940e],
  ['gcweightbutt', 0xb65f7951, 0x1d70bfc2],
  ['gcweightcalf', 0x4c92b04a, 0xb3925c52],
  ['gcweightchest', 0xfbc18785, 0x47164eb7],
  ['gcweightforearm', 0x7e5f130b, 0x49c5ac98],
  ['gcweighthip', 0x0978bf99, 0x596b89f1],
  ['gcweightmuffin', 0xb0c81e7f, 0x9ffec641],
  ['gcweightneck', 0x334633c1, 0xefc4dbff],
  ['gcweightshoulder', 0x6d8264ca, 0xfb039566],
  ['gcweightthigh', 0x525a6395, 0x7636ca63],
  ['gcweightupperarm', 0xc8a41369, 0x5a7029e5],
  ['gcmuscleback', 0x083e8443, null],
  ['gcmusclebelly', 0x860a629a, null],
  ['gcmusclebutt', 0x2267feeb, null],
  ['gcmusclecalf', 0x798aa11f, null],
  ['gcmusclechest', 0xf8ca1901, null],
  ['gcmuscleforearm', 0x33c4e1ea, null],
  ['gcmusclehip', 0xfc1aaed3, null],
  ['gcmusclemuffin', 0x3f088cd7, null],
  ['gcmuscleneck', 0x97d111cf, null],
  ['gcmuscleshoulder', 0xab82da7b, null],
  ['gcmusclethigh', 0x9e37dc2e, null],
  ['gcmuscleupperarm', 0x37657a6b, null],
  ['gcbutt', 0x5a502ae2, null],
  ['gcbreasts', 0x377b0101, 0x48f90678],
  ['gcbreastheight', 0xf9bc636e, 0x12b6dd5f],
  ['gcbreastspacing', 0xb3e7142f, 0x36c800c8],
  ['gcchestheight', 0xa064c82b, 0x9b89a2b0],
  ['gcplasticbreasts', 0x8a7d0c78, 0xb2efcb7f],
  ['gccleavage', 0xf9dc7b4c, 0xc7717edf],
  ['gcbellyround', 0xa1aede2a, null],
  ['gchipwidth', 0x6c83d62b, null],
  ['gchipheight', 0xa64a2b22, 0xee16a69c],
  ['gcheadscale', 0x9c978205, 0x5ebebbe7],
  ['gcmusclebiceps', 0xc0fd5915, null],
  ['gcmuscletriceps', 0xa981e727, null],
];
export const HEAD_SCALE_MIN = -0.5;

export const controlMin = name => (name === 'gcheadscale' ? HEAD_SCALE_MIN : BODY_CONTROLS.find(item => item[0] === name)?.[2] === null ? 0 : -1);

// The rig input values for control values { name: value }: a positive value drives the positive input, a negative one the other.
export function rigInputs(values) {
  const inputs = new Map();
  for (const [name, positive, negative] of BODY_CONTROLS) {
    const value = values[name] ?? 0;
    if (value > 0) inputs.set(positive, value);
    else if (value < 0 && negative !== null) inputs.set(negative, -value);
  }
  return inputs;
}
