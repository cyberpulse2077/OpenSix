// Playback state of the animation player, without any DOM or three.js: frame and time, play, pause, stop, restart, stepping, loop and
// speed. The player calls `tick(seconds)` every rendered frame and reads `state` to draw the pose and the controls.

export const FPS = 30;

export function createTimeline({ fps = FPS } = {}) {
  let frames = 1, time = 0, playing = false, loop = true, speed = 1;
  const duration = () => (frames - 1) / fps;
  const clamp = t => Math.min(Math.max(t, 0), duration());
  const frameOf = t => Math.round(t * fps);

  return {
    // A new clip: `count` keys (keys at 0, 1/fps, ... (count - 1)/fps). Starts from the first frame, playing unless told otherwise.
    reset(count, { play = true } = {}) { frames = Math.max(1, Math.floor(count)); time = 0; playing = play && frames > 1; },
    // The same clip with different keys (mirror, root motion): keep the position.
    setFrames(count) { frames = Math.max(1, Math.floor(count)); time = clamp(time); if (frames < 2) playing = false; },
    play() { if (frames < 2) return; if (time >= duration() - 1e-9) time = 0; playing = true; },
    pause() { playing = false; },
    toggle() { if (playing) playing = false; else this.play(); },
    // Back to the first frame and stopped.
    stop() { playing = false; time = 0; },
    // Back to the first frame and playing.
    restart() { time = 0; playing = frames > 1; },
    seek(seconds) { time = clamp(seconds); },
    seekFrame(frame) { time = clamp(Math.round(frame) / fps); },
    // One frame at a time; pauses. Past either end it wraps when looping and stops there otherwise.
    step(delta) {
      playing = false;
      const target = frameOf(time) + delta;
      if (loop && frames > 1) time = ((target % frames) + frames) % frames / fps;
      else time = clamp(target / fps);
    },
    setLoop(on) { loop = Boolean(on); },
    setSpeed(value) { speed = Math.min(Math.max(Number(value) || 1, 0.05), 4); },
    // Advance by `seconds` of real time. Returns true when the position changed.
    tick(seconds) {
      if (!playing) return false;
      time += seconds * speed;
      const end = duration();
      if (time >= end) {
        if (loop && end > 0) time %= end;
        else { time = end; playing = false; }
      }
      return true;
    },
    get state() { return { fps, frames, time, frame: frameOf(time), duration: duration(), playing, loop, speed }; },
  };
}

// The value of a baked channel at `time` seconds (`values`: frames x components, keys every 1/fps): a lerp between the two keys around
// it, or a slerp for a quaternion (the keys have been made to take the short way round). Written into `out`.
export function sampleChannel(values, components, time, fps, out) {
  const frames = values.length / components;
  const position = Math.min(Math.max(time * fps, 0), frames - 1);
  const a = Math.min(Math.floor(position + 1e-9), frames - 1), b = Math.min(a + 1, frames - 1), t = position - a;
  const base = a * components, next = b * components;
  if (t < 1e-9 || a === b) { for (let i = 0; i < components; i++) out[i] = values[base + i]; return out; }
  if (components === 4) {
    let dot = 0;
    for (let i = 0; i < 4; i++) dot += values[base + i] * values[next + i];
    const sign = dot < 0 ? -1 : 1;
    dot = Math.abs(dot);
    let s0, s1;
    if (dot > 0.9995) { s0 = 1 - t; s1 = t * sign; } else {
      const angle = Math.acos(Math.min(1, dot)), sine = Math.sin(angle);
      s0 = Math.sin((1 - t) * angle) / sine; s1 = Math.sin(t * angle) / sine * sign;
    }
    let length = 0;
    for (let i = 0; i < 4; i++) { out[i] = s0 * values[base + i] + s1 * values[next + i]; length += out[i] * out[i]; }
    length = Math.sqrt(length) || 1;
    for (let i = 0; i < 4; i++) out[i] /= length;
    return out;
  }
  for (let i = 0; i < components; i++) out[i] = values[base + i] + (values[next + i] - values[base + i]) * t;
  return out;
}
