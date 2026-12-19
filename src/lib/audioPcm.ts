export const TARGET_SAMPLE_RATE = 16000;

/**
 * Downsamples (or copies if already matching) mono Float32 PCM audio to targetSampleRate
 * using box-averaged buckets for decimation and linear interpolation for fractional ratios.
 */
export function resampleFloat32(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate: number = TARGET_SAMPLE_RATE,
): Float32Array {
  if (input.length === 0 || inputSampleRate <= 0 || targetSampleRate <= 0) {
    return new Float32Array(0);
  }
  if (inputSampleRate === targetSampleRate) {
    return input.slice();
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  if (ratio > 1) {
    for (let i = 0; i < outputLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      if (end <= start) {
        output[i] = input[Math.min(start, input.length - 1)];
        continue;
      }
      let sum = 0;
      for (let j = start; j < end; j++) {
        sum += input[j];
      }
      output[i] = sum / (end - start);
    }
    return output;
  }

  for (let i = 0; i < outputLength; i++) {
    const pos = i * ratio;
    const low = Math.floor(pos);
    const high = Math.min(input.length - 1, low + 1);
    const frac = pos - low;
    output[i] = input[low] * (1 - frac) + input[high] * frac;
  }
  return output;
}

/**
 * Converts normalized Float32 samples [-1, 1] into signed 16-bit PCM integers.
 */
export function float32ToInt16Pcm(samples: Float32Array): Int16Array {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
  }
  return pcm;
}

/**
 * Encodes signed 16-bit little-endian PCM into a base64 string safe for WebSocket JSON payloads.
 */
export function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Computes root-mean-square signal amplitude in [0, 1].
 */
export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) {
    sumSquares += samples[i] * samples[i];
  }
  return Math.min(1, Math.sqrt(sumSquares / samples.length));
}

/**
 * Full pipeline from Web Audio mono channel buffer to base64 16kHz 16-bit LE PCM.
 */
export function encodeMicFrameToBase64(
  channelData: Float32Array,
  inputSampleRate: number,
): string {
  const resampled = resampleFloat32(channelData, inputSampleRate, TARGET_SAMPLE_RATE);
  const pcm = float32ToInt16Pcm(resampled);
  return int16ToBase64(pcm);
}
