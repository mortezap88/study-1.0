/**
 * Tactile UI sounds: synthesized mechanical ticks for button clicks and
 * scroll ratchets. No audio assets — short filtered noise bursts through
 * WebAudio, kept very quiet and throttled.
 */

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let buttonNoise: AudioBuffer | null = null;
let scrollNoise: AudioBuffer | null = null;

function ensureContext(): AudioContext | null {
  try {
    if (!ctx) {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.9;
      master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    return ctx;
  } catch {
    return null;
  }
}

function getNoiseBuffer(c: AudioContext, durationMs: number, cache: 'button' | 'scroll'): AudioBuffer {
  if (cache === 'button' && buttonNoise) return buttonNoise;
  if (cache === 'scroll' && scrollNoise) return scrollNoise;
  const len = Math.max(1, Math.floor((c.sampleRate * durationMs) / 1000));
  const buffer = c.createBuffer(1, len, c.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < len; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  if (cache === 'button') buttonNoise = buffer;
  else scrollNoise = buffer;
  return buffer;
}

function playTick(options: {
  cache: 'button' | 'scroll';
  durationMs: number;
  frequency: number;
  q: number;
  peak: number;
}) {
  const c = ensureContext();
  if (!c || !master) return;
  try {
    const now = c.currentTime;
    const src = c.createBufferSource();
    src.buffer = getNoiseBuffer(c, options.durationMs, options.cache);
    const filter = c.createBiquadFilter();
    filter.type = 'bandpass';
    // Slight pitch randomization keeps repeated ticks from sounding robotic.
    filter.frequency.value = options.frequency * (0.92 + Math.random() * 0.16);
    filter.Q.value = options.q;
    const gain = c.createGain();
    const peak = options.peak * (0.85 + Math.random() * 0.3);
    gain.gain.setValueAtTime(peak, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + options.durationMs / 1000);
    src.connect(filter).connect(gain).connect(master);
    src.start(now);
    src.stop(now + options.durationMs / 1000 + 0.01);
  } catch {
    // Ignore audio failures — sounds are decoration only.
  }
}

/** Create/resume the shared AudioContext (call from a user gesture). */
export function primeTactileAudio(): void {
  ensureContext();
}

/** Soft mechanical thock for button/tab activation. */
export function playButtonTick(): void {
  playTick({ cache: 'button', durationMs: 55, frequency: 1500, q: 1.1, peak: 0.14 });
}

/** Synth-key click (mic-test demo recipe): triangle sweep, pitch by latch
 *  state, plus a short noise attack so the press feels mechanical/tactile. */
export function playSynthKeyClick(isChecked: boolean): void {
  const c = ensureContext();
  if (!c || !master) return;
  try {
    const now = c.currentTime;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(isChecked ? 340 : 220, now);
    osc.frequency.exponentialRampToValueAtTime(55, now + 0.035);
    gain.gain.setValueAtTime(0.16, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.035);
    osc.connect(gain);
    gain.connect(master);
    osc.start(now);
    osc.stop(now + 0.04);

    const noise = c.createBufferSource();
    noise.buffer = getNoiseBuffer(c, 18, 'button');
    const bp = c.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 3200;
    bp.Q.value = 1.0;
    const ng = c.createGain();
    ng.gain.setValueAtTime(0.1, now);
    ng.gain.exponentialRampToValueAtTime(0.001, now + 0.018);
    noise.connect(bp).connect(ng).connect(master);
    noise.start(now);
    noise.stop(now + 0.025);
  } catch {
    // Ignore audio failures — sounds are decoration only.
  }
}

/** Short ratchet tick while scrolling. */
export function playScrollTick(): void {
  playTick({ cache: 'scroll', durationMs: 24, frequency: 2600, q: 1.6, peak: 0.05 });
}
