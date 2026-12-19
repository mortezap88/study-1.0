import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseSttEngine,
  computeMaxComposerHeight,
  concatFloat32Chunks,
  createInitialEqualizerState,
  DEFAULT_DICTATION_PLACEHOLDER,
  EQ_REST_HEIGHT,
  getVocalEnergy,
  mergeDictationTranscript,
  pickSupportedAudioMimeType,
  shouldTriggerHttpSttFallback,
  stepEqualizerFrame,
} from './liveDictation';

test('mergeDictationTranscript formats confirmed, interim placeholder, multi-line base text, and final commit cleanly', () => {
  const initial = mergeDictationTranscript({
    baseText: '',
    confirmedTranscript: '',
    interimTranscript: '',
  });
  assert.equal(initial.confirmedDisplay, '');
  assert.equal(initial.tentativeDisplay, DEFAULT_DICTATION_PLACEHOLDER);
  assert.equal(initial.fullCommitted, '');
  assert.equal(initial.isRtl, false);

  const midSpeech = mergeDictationTranscript({
    baseText: 'Explain',
    confirmedTranscript: 'why the curve',
    interimTranscript: 'shifts right',
  });
  assert.equal(midSpeech.confirmedDisplay, 'Explain why the curve');
  assert.equal(midSpeech.tentativeDisplay, ' shifts right');
  assert.equal(midSpeech.fullCommitted, 'Explain why the curve shifts right');
  assert.equal(midSpeech.isRtl, false);

  const noSpeechWithPrefix = mergeDictationTranscript({
    baseText: 'Draft prompt ',
    confirmedTranscript: '',
    interimTranscript: '',
  });
  assert.equal(noSpeechWithPrefix.confirmedDisplay, 'Draft prompt');
  assert.equal(noSpeechWithPrefix.tentativeDisplay, ' Listening...');
  assert.equal(noSpeechWithPrefix.fullCommitted, 'Draft prompt ');

  const multiLineBase = mergeDictationTranscript({
    baseText: 'First paragraph.\nSecond paragraph.',
    confirmedTranscript: 'And spoken follow-up',
    interimTranscript: 'here',
  });
  assert.equal(multiLineBase.confirmedDisplay, 'First paragraph.\nSecond paragraph. And spoken follow-up');
  assert.equal(multiLineBase.fullCommitted, 'First paragraph.\nSecond paragraph. And spoken follow-up here');
});

test('mergeDictationTranscript detects Persian RTL text cleanly', () => {
  const rtlView = mergeDictationTranscript({
    baseText: '',
    confirmedTranscript: 'اثر بوهر چیست',
    interimTranscript: 'توضیح بده',
  });
  assert.equal(rtlView.isRtl, true);
  assert.equal(rtlView.confirmedDisplay, 'اثر بوهر چیست');
  assert.equal(rtlView.tentativeDisplay, ' توضیح بده');
  assert.equal(rtlView.fullCommitted, 'اثر بوهر چیست توضیح بده');
});

test('computeMaxComposerHeight gives full multi-line headroom while fitting viewport', () => {
  const activeMax = computeMaxComposerHeight(900, false);
  assert.ok(activeMax >= 600, `expected generous active composer ceiling >= 600, got ${activeMax}`);

  const firstMsgMax = computeMaxComposerHeight(900, true);
  assert.ok(firstMsgMax >= 450 && firstMsgMax < activeMax, `expected hero-safe ceiling, got ${firstMsgMax}`);
});

test('getVocalEnergy and stepEqualizerFrame keep bars calm in silence and bounce symmetrically on speech', () => {
  const initial = createInitialEqualizerState();
  assert.equal(initial.heights.length, 5);
  assert.ok(initial.heights.every((h) => h === EQ_REST_HEIGHT));

  // Quiet background bins below noise gate (-10) stay near calm breathing height (~4-6px)
  const silentBins = new Uint8Array(64).fill(6);
  const quietEnergy = getVocalEnergy(silentBins, initial.peakTracker);
  assert.equal(quietEnergy.energy, 0);

  let heights = initial.heights;
  for (let i = 0; i < 12; i++) {
    heights = stepEqualizerFrame(heights, quietEnergy.energy, i * 16);
  }
  assert.ok(
    heights.every((h) => h >= 3.5 && h <= 6.2),
    `expected calm idle equalizer bars, got ${heights.join(', ')}`
  );

  // Active speech bins (bins 2..16) drive center-arched equalizer bounce well above idle
  const speechBins = new Uint8Array(64).fill(110);
  const loudEnergy = getVocalEnergy(speechBins, quietEnergy.peakTracker);
  assert.ok(loudEnergy.energy > 0.7, `expected strong vocal energy, got ${loudEnergy.energy}`);

  for (let i = 0; i < 8; i++) {
    heights = stepEqualizerFrame(heights, loudEnergy.energy, 200 + i * 24);
  }
  const peakBar = Math.max(...heights);
  assert.ok(peakBar >= 11, `expected speech equalizer bounce >= 11px, got ${peakBar}`);
});

test('chooseSttEngine prioritizes bilingual ws-stt and promotes http-stt before single-language browser SR', () => {
  assert.equal(
    chooseSttEngine({
      hasMediaStream: true,
      wsFailedOrOffline: false,
      hasHttpFallback: true,
      hasSpeechRecognition: true,
    }),
    'ws-stt'
  );
  assert.equal(
    chooseSttEngine({
      hasMediaStream: true,
      wsFailedOrOffline: true,
      hasHttpFallback: true,
      hasSpeechRecognition: true,
    }),
    'http-stt'
  );
  assert.equal(
    chooseSttEngine({
      hasMediaStream: true,
      wsFailedOrOffline: true,
      hasSpeechRecognition: true,
    }),
    'browser-sr'
  );
  assert.equal(
    chooseSttEngine({ hasMediaStream: false, wsFailedOrOffline: false, hasSpeechRecognition: true }),
    'browser-sr'
  );
  assert.equal(
    chooseSttEngine({ hasMediaStream: false, wsFailedOrOffline: true, hasSpeechRecognition: false }),
    'none'
  );
});

test('pickSupportedAudioMimeType picks first supported mime candidate', () => {
  assert.equal(
    pickSupportedAudioMimeType((mime) => mime === 'audio/mp4'),
    'audio/mp4'
  );
  assert.equal(
    pickSupportedAudioMimeType((mime) => mime.startsWith('audio/webm')),
    'audio/webm;codecs=opus'
  );
  assert.equal(pickSupportedAudioMimeType(() => false), undefined);
});

test('shouldTriggerHttpSttFallback triggers on WS ready timeout or stalled speech without WS text', () => {
  assert.equal(
    shouldTriggerHttpSttFallback({
      hasWsTranscript: true,
      wsReadyTimeoutElapsed: true,
      speechDurationMs: 5000,
      msSinceListeningStart: 5000,
    }),
    false
  );
  assert.equal(
    shouldTriggerHttpSttFallback({
      hasWsTranscript: false,
      wsReadyTimeoutElapsed: true,
      speechDurationMs: 0,
      msSinceListeningStart: 3000,
    }),
    true
  );
  assert.equal(
    shouldTriggerHttpSttFallback({
      hasWsTranscript: false,
      wsReadyTimeoutElapsed: false,
      speechDurationMs: 1200,
      msSinceListeningStart: 3500,
    }),
    false
  );
  assert.equal(
    shouldTriggerHttpSttFallback({
      hasWsTranscript: false,
      wsReadyTimeoutElapsed: false,
      speechDurationMs: 2200,
      msSinceListeningStart: 3200,
    }),
    true
  );
});

test('concatFloat32Chunks merges PCM segments in order', () => {
  const merged = concatFloat32Chunks([
    new Float32Array([0.1, 0.2]),
    new Float32Array([-0.3]),
  ]);
  assert.equal(merged.length, 3);
  assert.ok(Math.abs(merged[0] - 0.1) < 1e-6);
  assert.ok(Math.abs(merged[1] - 0.2) < 1e-6);
  assert.ok(Math.abs(merged[2] + 0.3) < 1e-6);
});

