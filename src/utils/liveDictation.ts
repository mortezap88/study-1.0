export interface MergeDictationParams {
  baseText: string;
  confirmedTranscript: string;
  interimTranscript: string;
  placeholder?: string;
}

export interface MergedDictationView {
  confirmedDisplay: string;
  tentativeDisplay: string;
  fullCommitted: string;
  isRtl: boolean;
}

const RTL_CHAR_RE = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

export const DEFAULT_DICTATION_PLACEHOLDER = 'Listening...';

function collapseInlineSpaces(text: string): string {
  return text.replace(/[ \t]+/g, ' ').trim();
}

function joinBaseAndSpoken(base: string, spoken: string): string {
  if (!base.trim()) return spoken;
  if (!spoken) return base.trimEnd();
  if (/\n[ \t]*$/.test(base)) {
    return `${base.replace(/[ \t]+$/, '')}${spoken}`;
  }
  return `${base.trimEnd()} ${spoken}`;
}

/**
 * Pure formatting and merge helpers for live bilingual dictation.
 * Preserves multi-line paragraphs in `baseText`, separates confirmed from tentative text,
 * and detects RTL scripts cleanly.
 */
export function mergeDictationTranscript({
  baseText,
  confirmedTranscript,
  interimTranscript,
  placeholder = DEFAULT_DICTATION_PLACEHOLDER,
}: MergeDictationParams): MergedDictationView {
  const cleanFinal = collapseInlineSpaces(confirmedTranscript);
  const cleanInterim = collapseInlineSpaces(interimTranscript);

  const confirmedDisplay = cleanFinal
    ? joinBaseAndSpoken(baseText, cleanFinal).trimStart()
    : baseText.trimEnd().trimStart();

  let tentativeDisplay = '';
  if (cleanInterim) {
    if (!confirmedDisplay) {
      tentativeDisplay = cleanInterim;
    } else if (!cleanFinal && /\n[ \t]*$/.test(baseText)) {
      tentativeDisplay = `\n${cleanInterim}`;
    } else {
      tentativeDisplay = ` ${cleanInterim}`;
    }
  } else if (!cleanFinal) {
    if (!confirmedDisplay) {
      tentativeDisplay = placeholder;
    } else if (/\n[ \t]*$/.test(baseText)) {
      tentativeDisplay = `\n${placeholder}`;
    } else {
      tentativeDisplay = ` ${placeholder}`;
    }
  }

  const spokenCombined = [cleanFinal, cleanInterim === placeholder ? '' : cleanInterim]
    .filter(Boolean)
    .join(' ');

  const fullCommitted = spokenCombined
    ? joinBaseAndSpoken(baseText, spokenCombined).trim()
    : baseText;

  const sampleText = `${cleanInterim} ${cleanFinal} ${baseText}`.trim();
  const isRtl = RTL_CHAR_RE.test(sampleText);

  return {
    confirmedDisplay,
    tentativeDisplay,
    fullCommitted,
    isRtl,
  };
}

/**
 * Computes a generous vertical ceiling for the chat composer so users can view
 * multi-line typed or dictated messages in full without cutting off at a small cap,
 * while preventing overflow past the top of the viewport.
 */
export function computeMaxComposerHeight(
  viewportHeight: number,
  isFirstMessageMode: boolean
): number {
  const safeHeight = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 900;
  if (isFirstMessageMode) {
    const bottomSpacerPx = Math.min(260, Math.max(16, Math.round(safeHeight * 0.28)));
    return Math.max(160, safeHeight - bottomSpacerPx - 156);
  }
  return Math.max(260, Math.floor(safeHeight * 0.72));
}

export const EQ_REST_HEIGHT: number = 4.5;
export const EQ_ARCH_WEIGHTS = [0.72, 0.92, 1.0, 0.92, 0.72] as const;
export const EQ_BAR_PHASES = [2.4, 0.8, 4.1, 1.6, 3.4] as const;

export interface EqualizerState {
  heights: number[];
  peakTracker: number;
}

export function createInitialEqualizerState(): EqualizerState {
  return {
    heights: EQ_ARCH_WEIGHTS.map((): number => EQ_REST_HEIGHT),
    peakTracker: 55,
  };
}

/**
 * Extracts normalized speech-band energy (~375Hz-3kHz, skipping low-end room rumble)
 * with adaptive peak tracking and a silence noise gate.
 */
export function getVocalEnergy(
  freqBins: Uint8Array,
  prevPeakTracker = 55
): { energy: number; peakTracker: number } {
  if (!freqBins || freqBins.length === 0) {
    return { energy: 0, peakTracker: prevPeakTracker };
  }

  let sum = 0;
  const startBin = Math.min(2, Math.max(0, freqBins.length - 1));
  const endBin = Math.min(16, freqBins.length - 1);
  let count = 0;
  for (let b = startBin; b <= endBin; b++) {
    sum += freqBins[b] || 0;
    count++;
  }
  const speechAvg = count > 0 ? sum / count : 0;

  let peakTracker = prevPeakTracker;
  if (speechAvg > peakTracker) {
    peakTracker += (speechAvg - peakTracker) * 0.25;
  } else {
    peakTracker = Math.max(45, peakTracker * 0.997);
  }

  const gated = Math.max(0, speechAvg - 10);
  const energy = Math.min(1, gated / Math.max(30, peakTracker - 10));
  return { energy, peakTracker };
}

export function computeSyntheticFallbackEnergy(timeMs: number): number {
  const phrase = Math.sin(timeMs * 0.0022);
  return phrase < -0.5 ? 0.02 : 0.35 + 0.55 * Math.abs(Math.sin(timeMs * 0.008));
}

/**
 * Steps the 5 balanced equalizer bars smoothly between subtle idle breathing
 * and energetic center-arched vocal bounce.
 */
export function stepEqualizerFrame(
  prevHeights: readonly number[],
  energy: number,
  timeMs: number
): number[] {
  const next: number[] = [];
  for (let i = 0; i < EQ_ARCH_WEIGHTS.length; i++) {
    const prev = prevHeights[i] ?? EQ_REST_HEIGHT;
    const idle = 4 + EQ_ARCH_WEIGHTS[i] * 1.2 + Math.sin(timeMs * 0.004 + i * 0.8) * 0.4;
    const ripple = 0.42 + 0.58 * Math.abs(Math.sin(timeMs * 0.013 + EQ_BAR_PHASES[i]));
    const active = EQ_REST_HEIGHT + energy * EQ_ARCH_WEIGHTS[i] * ripple * 17.5;
    const target = energy > 0.04 ? active : idle;
    const smoothed = prev + (target - prev) * 0.36;
    next.push(Number(smoothed.toFixed(1)));
  }
  return next;
}

export interface EdgeMeterState {
  smoothedVol: number;
  noiseFloor: number;
  floorInitialized: boolean;
}

export function createInitialEdgeMeterState(): EdgeMeterState {
  return {
    smoothedVol: 0,
    noiseFloor: 24,
    floorInitialized: false,
  };
}

export function stepEdgeMeterWidthPct(
  freqBins: Uint8Array | null,
  prevState: EdgeMeterState,
  timeMs = 0
): { widthPct: number; state: EdgeMeterState } {
  if (freqBins && freqBins.length > 0) {
    let sum = 0;
    for (let i = 0; i < freqBins.length; i++) {
      sum += freqBins[i];
    }
    const avg = sum / freqBins.length;

    let noiseFloor = prevState.noiseFloor;
    if (!prevState.floorInitialized) {
      noiseFloor = Math.min(55, Math.max(4, avg));
    } else if (avg < noiseFloor) {
      noiseFloor = noiseFloor * 0.85 + avg * 0.15;
    } else if (avg <= noiseFloor + 12) {
      noiseFloor = noiseFloor * 0.96 + avg * 0.04;
    }

    const gate = noiseFloor + 6;
    const aboveNoise = Math.max(0, avg - gate);
    const target =
      aboveNoise <= 0 ? 0 : Math.min(1, Math.pow(aboveNoise / 48, 0.82));

    const alpha = target > prevState.smoothedVol ? 0.32 : 0.18;
    const nextSmoothed =
      target === 0 && prevState.smoothedVol < 0.01
        ? 0
        : prevState.smoothedVol + (target - prevState.smoothedVol) * alpha;

    const widthPct = Number((3 + nextSmoothed * 97).toFixed(1));
    return {
      widthPct,
      state: {
        smoothedVol: nextSmoothed,
        noiseFloor,
        floorInitialized: true,
      },
    };
  }

  const target =
    0.02 + 0.08 * Math.abs(Math.sin(timeMs * 0.0045) * Math.cos(timeMs * 0.008));
  const nextSmoothed = prevState.smoothedVol + (target - prevState.smoothedVol) * 0.2;
  const widthPct = Number((3 + nextSmoothed * 97).toFixed(1));
  return {
    widthPct,
    state: {
      smoothedVol: nextSmoothed,
      noiseFloor: prevState.noiseFloor,
      floorInitialized: prevState.floorInitialized,
    },
  };
}

export type SttEngineChoice = 'ws-stt' | 'http-stt' | 'browser-sr' | 'none';

export const DEFAULT_HTTP_FALLBACK_READY_TIMEOUT_MS = 3000;
export const DEFAULT_HTTP_FALLBACK_SPEECH_MS = 2200;
export const DEFAULT_HTTP_FALLBACK_ELAPSED_MS = 3200;

const AUDIO_RECORDER_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
] as const;

/**
 * Picks the best supported compressed audio MIME type for MediaRecorder,
 * prioritizing Opus-in-WebM for compact streaming uploads.
 */
export function pickSupportedAudioMimeType(
  isTypeSupported?: (mime: string) => boolean
): string | undefined {
  const checker =
    isTypeSupported ??
    (typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function'
      ? (mime: string) => MediaRecorder.isTypeSupported(mime)
      : null);
  if (!checker) return undefined;
  for (const candidate of AUDIO_RECORDER_MIME_CANDIDATES) {
    try {
      if (checker(candidate)) return candidate;
    } catch {
      // Ignore probe errors in restricted environments
    }
  }
  return undefined;
}

/**
 * Determines when live speech capture should promote HTTP `/api/ai/transcribe`
 * bilingual transcription because the WebSocket stream has not delivered text
 * despite ready timeout or sustained active speech.
 */
export function shouldTriggerHttpSttFallback(options: {
  hasWsTranscript: boolean;
  wsReadyTimeoutElapsed: boolean;
  speechDurationMs: number;
  msSinceListeningStart: number;
}): boolean {
  if (options.hasWsTranscript) return false;
  if (options.wsReadyTimeoutElapsed) return true;
  return (
    options.speechDurationMs >= DEFAULT_HTTP_FALLBACK_SPEECH_MS &&
    options.msSinceListeningStart >= DEFAULT_HTTP_FALLBACK_ELAPSED_MS
  );
}

/**
 * Concatenates captured mono Float32 PCM chunks into one contiguous array
 * for fallback WAV encoding when compressed MediaRecorder chunks are unavailable.
 */
export function concatFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  let totalLength = 0;
  for (let i = 0; i < chunks.length; i++) {
    totalLength += chunks[i].length;
  }
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    merged.set(chunks[i], offset);
    offset += chunks[i].length;
  }
  return merged;
}

/**
 * Picks the active live dictation engine. Prefers Talk's bilingual `/ws/stt?lang=en-fa`
 * engine whenever a live microphone stream is available, promotes `/api/ai/transcribe`
 * HTTP fallback when WS fails or stalls, and uses browser SpeechRecognition only when
 * no raw media stream exists.
 */
export function chooseSttEngine(options: {
  hasMediaStream: boolean;
  wsFailedOrOffline: boolean;
  hasHttpFallback?: boolean;
  hasSpeechRecognition: boolean;
}): SttEngineChoice {
  if (options.hasMediaStream && !options.wsFailedOrOffline) {
    return 'ws-stt';
  }
  if (options.hasMediaStream && options.wsFailedOrOffline && options.hasHttpFallback) {
    return 'http-stt';
  }
  if (options.hasSpeechRecognition) {
    return 'browser-sr';
  }
  return 'none';
}

