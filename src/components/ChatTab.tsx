import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  Check,
  ChevronLeft,
  Copy,
  FileText,
  Image as ImageIcon,
  Loader2,
  Mic,
  RotateCw,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import type {
  ChatAttachment,
  ChatMessage,
  GeminiModel,
  StoredQuestion,
  LiveSttModel,
  TtsVoice,
} from '../types/talk';
import { classifyFileForIngestion } from '../utils/docExtractor';
import {
  splitAssistantMessageByQa,
  type ParsedQaSuggestion,
} from '../utils/qaParser';
import {
  computeComposerShapeLayout,
} from '../utils/formatters';
import {
  formatVoiceDurationShort,
  pendingVoiceStore,
  type PendingVoiceRecording,
} from '../utils/pendingVoiceStore';
import { isRedoShortcut, isUndoShortcut } from '../utils/undoHistory';
import { RichInlineText, RichMessage, type WebImageSlotState } from './RichMessage';
import { LaserCheck } from './LaserCheck';
import { OpalMicButton } from './OpalMicButton';
import { ChatWaitingHero } from './ChatWaitingStage';
import { detectDominantDirection } from '../utils/pathwayLayout';
import {
  computeRmsLevel,
  downsampleFloat32,
  float32ToPcm16Bytes,
  uint8ArrayToBase64,
} from '../utils/audioMath';
import { appendTranscriptSegment } from '../utils/turnParser';import { encodeMonoWav } from '../utils/voiceChunker';
import {
  computeMaxComposerHeight,
  computeSyntheticFallbackEnergy,
  concatFloat32Chunks,
  createInitialEqualizerState,
  DEFAULT_HTTP_FALLBACK_READY_TIMEOUT_MS,
  EQ_REST_HEIGHT,
  getVocalEnergy,
  mergeDictationTranscript,
  pickSupportedAudioMimeType,
  shouldTriggerHttpSttFallback,
  stepEqualizerFrame,
  type EqualizerState,
  type MergedDictationView,
} from '../utils/liveDictation';
import { LiveTranscriptBox } from './LiveTranscriptBox';
import { useLiveTranscription } from '../hooks/useLiveTranscription';
import { usePersistedScroll } from '../hooks/usePersistedScroll';
import { scrollDebug } from '../utils/scrollDebug';
import {
  applyCookingTranscript,
  applyMultiManualChange,
  applyMultiRedo,
  applyMultiUndo,
  appendToHoldTranscriptBuffer,
  clearExpiredMultiSettled,
  commitHoldTranscriptBufferInterim,
  createHoldTranscriptBuffer,
  createMultiEditorState,
  FINALIZE_DELAY_MS,
  finalizeCookingSpan,
  getCookingVisualRange,
  markCookingSpanFlushed,
  registerCookingSpan,
  SETTLED_HIGHLIGHT_MS,
  setMultiSelection,
  type HoldTranscriptBuffer,
  type MultiUtteranceEditorState,
  type TextSelection,
} from '../lib/transcriptEditor';
import {
  SPACE_HOLD_THRESHOLD_MS,
  transitionSpaceAbort,
  transitionSpaceHoldTimer,
  transitionSpaceKeyDown,
  transitionSpaceKeyUp,
  type SpaceHoldPhase,
} from '../lib/spaceHold';
import { clampContextMenuPosition } from '../utils/chatDeletion';

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

type ChatContextTarget =
  | { kind: 'message'; messageId: string; selectedText: string }
  | {
      kind: 'messageAttachment';
      messageId: string;
      attachmentId: string;
      attachmentKind: 'image' | 'file';
      canDeleteOnlyAttachment: boolean;
    }
  | { kind: 'pendingAttachment'; attachmentId: string; attachmentKind: 'image' | 'file' }
  | { kind: 'failedVoice'; voiceId: string };

interface ChatContextMenuState {
  clientX: number;
  clientY: number;
  target: ChatContextTarget;
}

const RETRY_MODEL_OPTIONS: Array<{ value: GeminiModel; label: string }> = [
  { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  { value: 'gemini-4-helium', label: 'Gemini 4 Helium' },
  { value: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' },
  { value: 'muse-ember-1.1-free', label: 'Muse Ember 1.1' },
];

export interface SendMessageOutcome {
  replyText?: string;
  cancelled?: boolean;
}

interface ChatTabProps {
  chatId: string;
  chatTitle: string;
  messages: ChatMessage[];
  savedQuestions: StoredQuestion[];
  streamingText: string | null;
  isStreaming: boolean;
  isSearchingWeb: boolean;
  fileProcessingStatus?: string | null;
  errorBanner: string | null;
  onDismissError: () => void;
  input: string;
  onChangeInput: (value: string) => void;
  attachments: ChatAttachment[];
  onRemoveAttachment: (id: string) => void;
  onClearAttachments: () => void;
  onProcessFiles: (files: FileList | File[]) => Promise<void>;
  webSearchArmed: boolean;
  onSendMessage: (
    text: string,
    attachments: ChatAttachment[],
    useWebSearch: boolean,
    onDispatched?: () => void
  ) => Promise<SendMessageOutcome | void>;
  onCancelStream: () => void;
  onDeleteMessage: (messageId: string) => void | Promise<void>;
  onDeleteMessageAttachment: (
    messageId: string,
    attachmentId: string
  ) => void | Promise<void>;
  onRetryMessage: (messageId: string, model?: GeminiModel) => void | Promise<void>;
  currentModel: GeminiModel;
  onToggleSuggestedQa: (suggestion: ParsedQaSuggestion, checked: boolean) => void;
  onTranscribeAudio: (blob: Blob, previousTranscript?: string) => Promise<string>;
  ttsVoice?: TtsVoice;
  ttsEnabled?: boolean;
  liveSttModel?: LiveSttModel;
  hideUserMessages?: boolean;
  webImagesByKey?: Record<string, WebImageSlotState>;
  onScrollContainerChange?: (el: HTMLDivElement | null) => void;
}

export function ChatTab({
  chatId,
  chatTitle,
  messages,
  savedQuestions,
  streamingText,
  isStreaming,
  isSearchingWeb,
  fileProcessingStatus,
  errorBanner,
  onDismissError,
  input,
  onChangeInput,
  attachments,
  onRemoveAttachment,
  onClearAttachments,
  onProcessFiles,
  webSearchArmed,
  onSendMessage,
  onCancelStream,
  onDeleteMessage,
  onDeleteMessageAttachment,
  onRetryMessage,
  currentModel,
  onToggleSuggestedQa,
  onTranscribeAudio,
  ttsVoice: _ttsVoice = 'Zephyr',
  ttsEnabled: _ttsEnabled = true,
  liveSttModel = 'gemini-transcribe-live-1',
  hideUserMessages = false,
  webImagesByKey,
  onScrollContainerChange,
}: ChatTabProps) {
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string } | null>(null);
  const [previewTextDoc, setPreviewTextDoc] = useState<{ name: string; content: string } | null>(null);
  const [contextMenu, setContextMenu] = useState<ChatContextMenuState | null>(null);
  const [contextMenuView, setContextMenuView] = useState<'actions' | 'models'>('actions');
  const [contextMenuCoords, setContextMenuCoords] = useState<{ left: number; top: number } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const [brokenImageIds, setBrokenImageIds] = useState<Record<string, boolean>>({});
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [liveEditor, setLiveEditor] = useState<MultiUtteranceEditorState>(() =>
    createMultiEditorState(input)
  );
  const liveEditorRef = useRef(liveEditor);
  liveEditorRef.current = liveEditor;
  const liveTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastSyncedInputRef = useRef(input);
  const holdPhaseRef = useRef<SpaceHoldPhase>('idle');
  const micToggleActiveRef = useRef(false);
  const micToggleTimerRef = useRef<number | null>(null);
  const pendingSubmitRef = useRef(false);
  const holdTimerRef = useRef<number | null>(null);
  const holdStartedInTextareaRef = useRef(false);
  const activeHoldIdRef = useRef<number | null>(null);
  const activeHoldBufferRef = useRef<HoldTranscriptBuffer>(createHoldTranscriptBuffer());
  const submitMessageRef = useRef<() => Promise<void>>(async () => {});
  const cancelAllFlushingRef = useRef<() => void>(() => {});
  const [isFinalizingDictation, setIsFinalizingDictation] = useState(false);
  const [dictationView, setDictationView] = useState<MergedDictationView>(() =>
    mergeDictationTranscript({ baseText: '', confirmedTranscript: '', interimTranscript: '' })
  );
  const [micError, setMicError] = useState<string | null>(null);
  const [composerNotice, setComposerNotice] = useState<string | null>(null);
  const composerNoticeSeqRef = useRef(0);
  const onDismissErrorRef = useRef(onDismissError);
  onDismissErrorRef.current = onDismissError;
  const [failedVoices, setFailedVoices] = useState<PendingVoiceRecording[]>([]);
  const [retryingVoiceId, setRetryingVoiceId] = useState<string | null>(null);
  const [retryingProgress, setRetryingProgress] = useState<{
    voiceId: string;
    current: number;
    total: number;
  } | null>(null);
  const [isComposerFocused, setIsComposerFocused] = useState(false);
  const [isComposerMultiLine, setIsComposerMultiLine] = useState(false);
  const [botExitDir, setBotExitDir] = useState<1 | -1>(() =>
    Math.random() < 0.5 ? 1 : -1
  );

  const textareaRef = useRef<HTMLDivElement | null>(null);
  const composerRowRef = useRef<HTMLDivElement | null>(null);
  const composerMirrorRef = useRef<HTMLDivElement | null>(null);
  const composerControlsRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const liveDictationRef = useRef<HTMLDivElement | null>(null);
  const eqBarsRef = useRef<Array<HTMLSpanElement | null>>([null, null, null, null, null]);

  const isListeningRef = useRef(false);
  const isFinalizingDictationRef = useRef(false);
  const dictationBaseTextRef = useRef('');
  const dictationFinalRef = useRef('');
  const dictationInterimRef = useRef('');
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);

  const micStreamRef = useRef<MediaStream | null>(null);
  const micAudioCtxRef = useRef<AudioContext | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const micProcessorRef = useRef<ScriptProcessorNode | null>(null);
  const micGainRef = useRef<GainNode | null>(null);
  const meterRafRef = useRef<number | null>(null);
  const equalizerStateRef = useRef<EqualizerState>(createInitialEqualizerState());

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const recordedMimeTypeRef = useRef<string>('audio/webm');
  const pcmBackupChunksRef = useRef<Float32Array[]>([]);
  const pcmBackupSampleCountRef = useRef(0);
  const hadSpeechEnergyRef = useRef(false);
  const speechActiveMsRef = useRef(0);
  const lastSpeechTickMsRef = useRef(0);
  const listeningStartedAtMsRef = useRef(0);

  const wsRef = useRef<WebSocket | null>(null);
  const wsReconnectTimerRef = useRef<number | null>(null);
  const wsReadyWatchdogTimerRef = useRef<number | null>(null);
  const wsShouldRunRef = useRef(false);
  const wsBecameReadyRef = useRef(false);
  const wsReceivedTranscriptRef = useRef(false);

  const httpFallbackActiveRef = useRef(false);
  const httpPollTimerRef = useRef<number | null>(null);
  const httpPollFailuresRef = useRef(0);
  const httpNextPollAtRef = useRef(0);
  const httpInFlightRef = useRef(false);
  const httpCoveredMetricRef = useRef(0);

  const dictationSessionCounterRef = useRef(0);
  const activeRecordingIdsRef = useRef<Set<string>>(new Set());
  const isSubmittingRef = useRef(false);
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  const latestInputRef = useRef(input);
  latestInputRef.current = input;

  const onChangeInputRef = useRef(onChangeInput);
  onChangeInputRef.current = onChangeInput;
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  const hasMessagesRef = useRef(messages.length > 0 || streamingText !== null);
  hasMessagesRef.current = messages.length > 0 || streamingText !== null;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const webSearchArmedRef = useRef(webSearchArmed);
  webSearchArmedRef.current = webSearchArmed;
  const onSendMessageRef = useRef(onSendMessage);
  onSendMessageRef.current = onSendMessage;
  const onClearAttachmentsRef = useRef(onClearAttachments);
  onClearAttachmentsRef.current = onClearAttachments;
  const onTranscribeAudioRef = useRef(onTranscribeAudio);
  onTranscribeAudioRef.current = onTranscribeAudio;
  const onScrollContainerChangeRef = useRef(onScrollContainerChange);
  onScrollContainerChangeRef.current = onScrollContainerChange;

  const setScrollContainerRef = (el: HTMLDivElement | null) => {
    if (scrollRef.current === el) return;
    scrollRef.current = el;
    onScrollContainerChangeRef.current?.(el);
  };

  const lastScrolledChatIdRef = useRef(chatId);

  usePersistedScroll(chatId ? `chat:${chatId}` : null, scrollRef, {
    anchorAttribute: 'data-msg-id',
  });

  const stopListeningRef = useRef<(saveResult?: boolean) => void>(() => {});

  const refreshFailedVoicesForChat = async (targetChatId: string) => {
    try {
      const recovered = await pendingVoiceStore.loadRecoverableForChat(
        targetChatId,
        activeRecordingIdsRef.current
      );
      if (chatIdRef.current === targetChatId) {
        setFailedVoices(recovered);
      }
    } catch {
      // ignore IndexedDB read errors in restricted environments
    }
  };

  // On switching chats: leave empty chats unfocused so the bot greets first until user activates the box
  useEffect(() => {
    if (hasMessagesRef.current) {
      textareaRef.current?.focus({ preventScroll: true });
    } else {
      textareaRef.current?.blur();
      setIsComposerFocused(false);
    }
    setShowJumpBottom(false);
    setMicError(null);
    composerNoticeSeqRef.current += 1;
    setComposerNotice(null);
    setFailedVoices([]);
    setRetryingVoiceId(null);
    void refreshFailedVoicesForChat(chatId);
    return () => {
      dictationSessionCounterRef.current += 1;
      isFinalizingDictationRef.current = false;
      setIsFinalizingDictation(false);
      cancelAllFlushingRef.current?.();
      stopListeningRef.current(false);
    };
  }, [chatId]);

  useEffect(() => {
    if (!micError) return;
    const timer = window.setTimeout(() => {
      setMicError(null);
    }, 3200);
    return () => window.clearTimeout(timer);
  }, [micError]);

  // All errors surface inside the composer: the typed text fades out, the
  // error appears, then it fades back and the text returns (crossfade).
  useEffect(() => {
    if (!micError) return;
    const seq = ++composerNoticeSeqRef.current;
    setComposerNotice(micError);
    const timer = window.setTimeout(() => {
      if (composerNoticeSeqRef.current !== seq) return;
      setComposerNotice(null);
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [micError]);

  useEffect(() => {
    if (!errorBanner) return;
    const seq = ++composerNoticeSeqRef.current;
    setComposerNotice(errorBanner);
    const timer = window.setTimeout(() => {
      if (composerNoticeSeqRef.current !== seq) return;
      setComposerNotice(null);
      onDismissErrorRef.current();
    }, 4200);
    return () => window.clearTimeout(timer);
  }, [errorBanner]);

  useEffect(() => {
    if (errorBanner) return;
    composerNoticeSeqRef.current += 1;
    setComposerNotice(null);
  }, [errorBanner]);

  const dismissComposerNotice = () => {
    composerNoticeSeqRef.current += 1;
    setComposerNotice(null);
    setMicError(null);
    onDismissError();
    textareaRef.current?.focus();
  };

  // Keep contentEditable DOM synced when input changes externally (e.g. submit clear, chat switch, voice commit)
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || isListening || isFinalizingDictation) return;
    const currentDomText = (el.textContent ?? '').replace(/\r\n?/g, '\n');
    if (currentDomText !== input) {
      el.textContent = input;
      if (!input) {
        el.innerHTML = '';
      } else if (document.activeElement === el) {
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    }
  }, [input, chatId, isListening, isFinalizingDictation]);

  // Measure full-width line boxes so lines above the mic/wave span full width while the newest
  // bottom line flows cleanly on the left side of the mic/wave via CSS shape-outside.
  useLayoutEffect(() => {
    const syncLayout = () => {
      const dictating = isListening || isFinalizingDictation;
      const activeText = dictating
        ? `${dictationView.confirmedDisplay}${dictationView.tentativeDisplay}`
        : input;

      const rowEl = composerRowRef.current;
      const mirrorEl = composerMirrorRef.current;
      const activeEl = dictating ? liveDictationRef.current : textareaRef.current;
      if (!activeEl) return;

      const maxComposerHeight = computeMaxComposerHeight(
        typeof window !== 'undefined' ? window.innerHeight : 900,
        messages.length === 0 && streamingText === null
      );

      let lineCount = 1;
      let lastLineWidthPx = 0;
      let penultimateLineBottomPx: number | undefined;
      let lastLineBottomPx: number | undefined;

      const rowWidth = rowEl?.clientWidth ?? 0;
      const isSm = typeof window !== 'undefined' && window.innerWidth >= 640;
      const leftPad = isSm ? 16 : 14;
      const rightEdgePad = 6;
      const innerRightPad = isSm ? 8 : 6;
      const fullTextWidth = Math.max(
        120,
        rowWidth > 0 ? rowWidth - leftPad - rightEdgePad - innerRightPad : activeEl.clientWidth
      );
      const measuredControlsW = composerControlsRef.current?.offsetWidth || 0;
      const controlsW = Math.max(30, measuredControlsW || (isStreaming && !dictating ? 90 : 30));
      const controlsRightOffset = 6;
      const controlsReserveWidthPx = Math.max(
        30,
        controlsW + controlsRightOffset + 6 - rightEdgePad - innerRightPad
      );
      const narrowTextWidthPx = Math.max(60, fullTextWidth - controlsReserveWidthPx);

      if (activeText && mirrorEl && fullTextWidth > 0) {
        mirrorEl.style.width = `${fullTextWidth}px`;
        mirrorEl.style.overflowWrap = dictating ? 'anywhere' : 'break-word';
        mirrorEl.style.wordBreak = dictating ? 'break-word' : 'normal';
        const endsWithNewline = activeText.endsWith('\n');
        mirrorEl.textContent = endsWithNewline ? `${activeText}\u200b` : activeText;

        const mirrorRect = mirrorEl.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(mirrorEl);
        const rects = Array.from(range.getClientRects()).filter(
          (r) => r.height > 0 || r.width > 0
        );

        const lines: Array<{ top: number; bottom: number; minLeft: number; maxRight: number }> = [];
        for (const r of rects) {
          const relTop = r.top - mirrorRect.top;
          const relBottom = r.bottom - mirrorRect.top;
          const prev = lines[lines.length - 1];
          if (prev && Math.abs(relTop - prev.top) <= 8) {
            prev.top = Math.min(prev.top, relTop);
            prev.bottom = Math.max(prev.bottom, relBottom);
            prev.minLeft = Math.min(prev.minLeft, r.left);
            prev.maxRight = Math.max(prev.maxRight, r.right);
          } else {
            lines.push({
              top: relTop,
              bottom: relBottom,
              minLeft: r.left,
              maxRight: r.right,
            });
          }
        }

        if (lines.length > 0) {
          lineCount = lines.length;
          lastLineBottomPx = lines[lines.length - 1].bottom;
          if (lines.length > 1) {
            penultimateLineBottomPx = lines[lines.length - 2].bottom;
          }
          lastLineWidthPx = endsWithNewline
            ? 0
            : Math.max(0, lines[lines.length - 1].maxRight - lines[lines.length - 1].minLeft);
        } else {
          const fallbackH = Math.max(22, mirrorEl.scrollHeight);
          lineCount = Math.max(1, Math.round(fallbackH / 22));
          lastLineBottomPx = fallbackH;
          if (lineCount > 1) {
            penultimateLineBottomPx = (lineCount - 1) * 22;
          }
        }
      }

      const layout = computeComposerShapeLayout({
        text: activeText,
        lineCount,
        lastLineWidthPx,
        narrowTextWidthPx,
        penultimateLineBottomPx,
        lastLineBottomPx,
        lineHeightPx: 22,
        verticalPaddingPx: 12,
        minBoxHeightPx: 34,
        controlsReserveWidthPx,
        maxHeightPx: maxComposerHeight,
      });

      setIsComposerMultiLine((prev) => {
        const next = layout.totalLines > 1;
        return prev === next ? prev : next;
      });

      activeEl.style.setProperty('--composer-shape-w', `${layout.shapeWidthPx}px`);
      activeEl.style.setProperty('--composer-shape-h', `${layout.shapeHeightPx}px`);
      activeEl.style.setProperty('--composer-shape-top', `${layout.shapeTopInsetPx}px`);
      activeEl.style.height = `${layout.boxHeightPx}px`;
      activeEl.style.overflowY = layout.overflowY;
    };

    syncLayout();
    window.addEventListener('resize', syncLayout);
    let cancelled = false;
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    const onFontsDone = () => {
      if (!cancelled) syncLayout();
    };
    fonts?.ready?.then(onFontsDone).catch(() => {});
    fonts?.addEventListener?.('loadingdone', onFontsDone);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncLayout) : null;
    if (ro) {
      if (composerRowRef.current) ro.observe(composerRowRef.current);
      if (textareaRef.current) ro.observe(textareaRef.current);
      if (liveDictationRef.current) ro.observe(liveDictationRef.current);
    }
    return () => {
      cancelled = true;
      window.removeEventListener('resize', syncLayout);
      fonts?.removeEventListener?.('loadingdone', onFontsDone);
      ro?.disconnect();
    };
  }, [
    input,
    dictationView,
    chatId,
    isListening,
    isFinalizingDictation,
    messages.length,
    streamingText,
    isStreaming,
  ]);

  // Keep multi-line live dictation scrolled to the bottom when text exceeds viewport height
  useLayoutEffect(() => {
    if (!isListening && !isFinalizingDictation) return;
    const stripEl = liveDictationRef.current;
    if (!stripEl) return;
    stripEl.scrollTop = stripEl.scrollHeight;
  }, [isListening, isFinalizingDictation, dictationView]);

  // ---- Live transcription (mic-test system): hold Space to record ----
  const handleLiveTranscript = useCallback(
    (utteranceId: number, kind: 'interim' | 'final', text: string) => {
      // Live-visible: interim streams at the caret as it arrives, finals
      // commit on pause; the session keeps running until stop/send so
      // accumulated turns stay in the draft. Register the cooking span on
      // first sight of this utterance (and again after a settled span was
      // committed and removed, for the next turn in the same session).
      const now = performance.now();
      setLiveEditor((prev) => {
        const base = prev.cooking.some((s) => s.id === utteranceId)
          ? prev
          : registerCookingSpan(prev, {
              id: utteranceId,
              buffer: createHoldTranscriptBuffer(),
              // flushing:true is required for registerCookingSpan to insert
              // an empty placeholder span (it no-ops otherwise); the settle
              // sweep finalizes any span after 2s of transcript quiet.
              flushing: true,
              now,
            }).state;
        return applyCookingTranscript(base, utteranceId, kind, text, now);
      });
    },
    []
  );

  const handleLiveUtteranceDone = useCallback((utteranceId: number) => {
    const now = performance.now();
    setLiveEditor((prev) => markCookingSpanFlushed(prev, utteranceId, now));
  }, []);

  const handleLiveSessionRotate = useCallback((utteranceId: number) => {
    if (activeHoldIdRef.current === utteranceId) {
      activeHoldBufferRef.current = commitHoldTranscriptBufferInterim(activeHoldBufferRef.current);
    }
  }, []);

  const {
    status: liveStatus,
    errorMessage: liveErrorMessage,
    start: startLive,
    rotate: rotateLiveUtterance,
    stop: stopLive,
    cancelUtterance,
    cancelAllFlushing,
    releaseMicrophone,
  } = useLiveTranscription({
    language: 'en-fa',
    model: liveSttModel,
    onTranscript: handleLiveTranscript,
    onUtteranceDone: handleLiveUtteranceDone,
    onAudioLevel: () => {},
    onSessionRotate: handleLiveSessionRotate,
  });
  const cancelUtteranceRef = useRef(cancelUtterance);
  cancelUtteranceRef.current = cancelUtterance;
  cancelAllFlushingRef.current = cancelAllFlushing;

  useEffect(() => {
    return () => {
      if (micToggleTimerRef.current !== null) {
        window.clearTimeout(micToggleTimerRef.current);
        micToggleTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (liveErrorMessage) setMicError(liveErrorMessage);
  }, [liveErrorMessage]);

  // Keep controlled input <-> live editor in sync both ways.
  useEffect(() => {
    if (liveEditor.text !== lastSyncedInputRef.current) {
      lastSyncedInputRef.current = liveEditor.text;
      onChangeInput(liveEditor.text);
    }
  }, [liveEditor.text, onChangeInput]);

  useEffect(() => {
    if (input !== lastSyncedInputRef.current) {
      lastSyncedInputRef.current = input;
      setLiveEditor(createMultiEditorState(input));
    }
  }, [input]);

  const clearHoldTimer = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  const clearMicToggleTimer = useCallback(() => {
    if (micToggleTimerRef.current !== null) {
      window.clearTimeout(micToggleTimerRef.current);
      micToggleTimerRef.current = null;
    }
  }, []);

  const insertSpaceAtCaret = useCallback(() => {
    const el = liveTextareaRef.current;
    const now = performance.now();
    if (!el || document.activeElement !== el) return;
    const selStart = el.selectionStart ?? el.value.length;
    const selEnd = el.selectionEnd ?? el.value.length;
    el.setRangeText(' ', selStart, selEnd, 'end');
    const nextCaret = el.selectionStart ?? selStart + 1;
    const nextValue = el.value;
    setLiveEditor((prev) => {
      const { state, cancelledIds } = applyMultiManualChange(
        prev,
        nextValue,
        { start: nextCaret, end: nextCaret },
        now
      );
      for (const id of cancelledIds) cancelUtteranceRef.current(id);
      return state;
    });
  }, []);

  const releaseActiveHold = useCallback(
    (immediate: boolean) => {
      micToggleActiveRef.current = false;
      clearMicToggleTimer();
      const holdId = activeHoldIdRef.current;
      activeHoldIdRef.current = null;
      const buffered = activeHoldBufferRef.current;
      activeHoldBufferRef.current = createHoldTranscriptBuffer();

      const { utteranceId, isFlushing } = stopLive(immediate ? { immediate: true } : undefined);
      const resolvedId = holdId ?? utteranceId;
      if (resolvedId === null) return;

      const now = performance.now();
      const el = liveTextareaRef.current;
      const domSnapshot =
        el && document.activeElement === el
          ? {
              value: el.value,
              selection: {
                start: el.selectionStart ?? el.value.length,
                end: el.selectionEnd ?? el.value.length,
              },
            }
          : null;

      setLiveEditor((prev) => {
        const synced =
          domSnapshot && domSnapshot.value === prev.text
            ? setMultiSelection(prev, domSnapshot.selection)
            : prev;
        // Live-visible mode: spans were already applied at the caret as
        // transcripts arrived, so an empty buffer means nothing to register
        // (utteranceDone marks the tail span flushing separately).
        const bufferedText = `${buffered.committed} ${buffered.interim}`.trim();
        if (!bufferedText) {
          return synced;
        }
        const { state: registered, cancelledIds } = registerCookingSpan(synced, {
          id: resolvedId,
          buffer: buffered,
          flushing: isFlushing,
          now,
        });
        for (const id of cancelledIds) cancelUtteranceRef.current(id);
        // On release the caret belongs at the end of the inserted block.
        const span = registered.cooking.find((c) => c.id === resolvedId);
        if (span) {
          const tip = getCookingVisualRange(span).end;
          registered.selection = { start: tip, end: tip };
        }
        return registered;
      });
    },
    [clearMicToggleTimer, stopLive]
  );

  const abortHold = useCallback(
    (immediate: boolean = false) => {
      micToggleActiveRef.current = false;
      clearMicToggleTimer();
      clearHoldTimer();
      const result = transitionSpaceAbort(holdPhaseRef.current);
      holdPhaseRef.current = result.phase;
      holdStartedInTextareaRef.current = false;
      if (result.action === 'end-hold') {
        releaseActiveHold(immediate);
      } else {
        activeHoldIdRef.current = null;
        activeHoldBufferRef.current = createHoldTranscriptBuffer();
      }
    },
    [clearHoldTimer, clearMicToggleTimer, releaseActiveHold]
  );

  // Press-and-hold Space opens an isolated transcription session at the caret.
  // Releasing reveals the buffered phrase as its own cooking STT block.
  useEffect(() => {
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      // Click-toggle recordings belong to the mic button: keyboard use in
      // Settings or other panels must not hijack or stop the session.
      if (micToggleActiveRef.current) return;
      const el = liveTextareaRef.current;
      const inComposer = !!el && document.activeElement === el;
      if (!inComposer && holdPhaseRef.current === 'idle') return;

      const result = transitionSpaceKeyDown(holdPhaseRef.current, {
        key: event.key,
        code: event.code,
        repeat: event.repeat,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        isComposing: event.isComposing,
      });

      if (result.preventDefault) {
        event.preventDefault();
      }
      holdPhaseRef.current = result.phase;

      if (result.action === 'schedule-hold') {
        holdStartedInTextareaRef.current = inComposer;
        clearHoldTimer();
        holdTimerRef.current = window.setTimeout(() => {
          holdTimerRef.current = null;
          const timerResult = transitionSpaceHoldTimer(holdPhaseRef.current);
          holdPhaseRef.current = timerResult.phase;
          if (timerResult.action === 'start-hold') {
            const ta = liveTextareaRef.current;
            if (ta && document.activeElement !== ta) {
              ta.focus();
            }
            activeHoldBufferRef.current = createHoldTranscriptBuffer();
            activeHoldIdRef.current = startLive();
          }
        }, SPACE_HOLD_THRESHOLD_MS);
      } else if (result.action === 'cancel-and-insert-space') {
        clearHoldTimer();
        if (holdStartedInTextareaRef.current) {
          insertSpaceAtCaret();
        }
        holdStartedInTextareaRef.current = false;
      }
    };

    const handleWindowKeyUp = (event: globalThis.KeyboardEvent) => {
      if (micToggleActiveRef.current) return;
      const result = transitionSpaceKeyUp(holdPhaseRef.current, {
        key: event.key,
        code: event.code,
      });
      if (result.preventDefault) {
        event.preventDefault();
      }
      holdPhaseRef.current = result.phase;

      if (result.action === 'cancel-and-insert-space') {
        clearHoldTimer();
        if (holdStartedInTextareaRef.current) {
          insertSpaceAtCaret();
        }
        holdStartedInTextareaRef.current = false;
      } else if (result.action === 'end-hold') {
        clearHoldTimer();
        holdStartedInTextareaRef.current = false;
        // Mic input dies at release; captured audio still flushes and
        // transcribes in the background (no clipped endings).
        releaseActiveHold(false);
      }
    };

    const handleWindowBlur = () => {
      // A click-toggle recording keeps running when the user switches apps or
      // clicks around outside; only keyboard-held Space is released on blur.
      if (micToggleActiveRef.current) return;
      abortHold(false);
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (micToggleActiveRef.current) return;
        abortHold(true);
        cancelAllFlushing();
        releaseMicrophone();
      }
    };

    window.addEventListener('keydown', handleWindowKeyDown, { capture: true });
    window.addEventListener('keyup', handleWindowKeyUp, { capture: true });
    window.addEventListener('blur', handleWindowBlur);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      clearHoldTimer();
      window.removeEventListener('keydown', handleWindowKeyDown, { capture: true });
      window.removeEventListener('keyup', handleWindowKeyUp, { capture: true });
      window.removeEventListener('blur', handleWindowBlur);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [
    abortHold,
    cancelAllFlushing,
    clearHoldTimer,
    insertSpaceAtCaret,
    releaseActiveHold,
    releaseMicrophone,
    startLive,
  ]);

  // Settling sweep: after 2s of transcript silence, move the span from
  // non-finalized RGB ink to finalized theme ink (even while the mic session
  // is still recording). Later speech registers its own cooking span.
  const liveCookingCount = liveEditor.cooking.length;
  useEffect(() => {
    if (liveCookingCount === 0) return;
    let rafId = 0;
    const tick = () => {
      const spans = liveEditorRef.current.cooking;
      const now = performance.now();
      const readyToCommitIds: number[] = [];

      for (const span of spans) {
        if (now - span.lastActivityAt >= FINALIZE_DELAY_MS) {
          readyToCommitIds.push(span.id);
        }
      }

      if (readyToCommitIds.length > 0) {
        setLiveEditor((prev) => {
          let next = prev;
          for (const id of readyToCommitIds) {
            next = finalizeCookingSpan(next, id, now).state;
          }
          return next;
        });
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [liveCookingCount]);

  // Clear expired ink-settle highlight flashes as each finalized utterance finishes fading in.
  const earliestSettledAt = liveEditor.settled[0]?.at ?? null;
  useEffect(() => {
    if (earliestSettledAt === null) return;
    const waitMs = Math.max(40, SETTLED_HIGHLIGHT_MS - (performance.now() - earliestSettledAt) + 40);
    const timer = window.setTimeout(() => {
      setLiveEditor((prev) => clearExpiredMultiSettled(prev, performance.now()));
    }, waitMs);
    return () => window.clearTimeout(timer);
  }, [earliestSettledAt, liveEditor.settled.length]);

  const handleComposerFocus = useCallback(() => {
    setIsComposerFocused(true);
    const el = liveTextareaRef.current;
    if (el && el.value === liveEditorRef.current.text) {
      setLiveEditor((prev) =>
        setMultiSelection(prev, {
          start: el.selectionStart ?? prev.text.length,
          end: el.selectionEnd ?? prev.text.length,
        })
      );
    }
  }, []);

  const handleComposerBlur = useCallback(() => {
    // Only visual focus state: moving to Settings or other panels must not end
    // an active recording.
    setIsComposerFocused(false);
  }, []);

  const handleManualChange = useCallback((nextText: string, selection: TextSelection) => {
    const now = performance.now();
    setLiveEditor((prev) => {
      const { state, cancelledIds } = applyMultiManualChange(prev, nextText, selection, now);
      for (const id of cancelledIds) cancelUtteranceRef.current(id);
      return state;
    });
  }, []);

  const handleSelectionChange = useCallback((selection: TextSelection) => {
    setLiveEditor((prev) => setMultiSelection(prev, selection));
  }, []);

  const handleUndo = useCallback(() => {
    setLiveEditor((prev) => {
      const { state, cancelledIds } = applyMultiUndo(prev);
      for (const id of cancelledIds) cancelUtteranceRef.current(id);
      return state;
    });
  }, []);

  const handleRedo = useCallback(() => {
    setLiveEditor((prev) => applyMultiRedo(prev));
  }, []);

  // Close lightbox or text preview on Escape, and handle Escape/Enter during live dictation
  useEffect(() => {
    setContextMenu(null);
    setContextMenuCoords(null);
  }, [chatId]);

  useEffect(() => {
    if (!lightboxImage && !previewTextDoc && !isListening && !isFinalizingDictation && !contextMenu) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (isListening) {
        if (e.key === 'Escape') {
          e.preventDefault();
          stopListeningRef.current(false);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          stopListeningRef.current(true);
          return;
        }
      }
      if (isFinalizingDictation && e.key === 'Escape') {
        e.preventDefault();
        dictationSessionCounterRef.current += 1;
        isFinalizingDictationRef.current = false;
        setIsFinalizingDictation(false);
        dictationFinalRef.current = '';
        dictationInterimRef.current = '';
        onChangeInputRef.current(dictationBaseTextRef.current);
        return;
      }
      if (e.key === 'Escape') {
        if (contextMenu) {
          setContextMenu(null);
          return;
        }
        setLightboxImage(null);
        setPreviewTextDoc(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxImage, previewTextDoc, isListening, isFinalizingDictation, contextMenu]);

  useEffect(() => {
    if (!contextMenu) {
      setContextMenuCoords(null);
      return;
    }
    const handleDismiss = (e: Event) => {
      if (
        e.target instanceof Node &&
        contextMenuRef.current?.contains(e.target)
      ) {
        return;
      }
      setContextMenu(null);
    };
    const handleViewportChange = () => setContextMenu(null);
    window.addEventListener('pointerdown', handleDismiss, true);
    window.addEventListener('resize', handleViewportChange);
    return () => {
      window.removeEventListener('pointerdown', handleDismiss, true);
      window.removeEventListener('resize', handleViewportChange);
    };
  }, [contextMenu]);

  useLayoutEffect(() => {
    if (!contextMenu || typeof window === 'undefined') return;
    const el = contextMenuRef.current;
    const width = el ? el.offsetWidth : 156;
    const height = el ? el.offsetHeight : 44;
    setContextMenuCoords(
      clampContextMenuPosition(
        contextMenu.clientX,
        contextMenu.clientY,
        width,
        height,
        window.innerWidth,
        window.innerHeight
      )
    );
  }, [contextMenu, contextMenuView]);

  const openChatContextMenu = (
    e: ReactMouseEvent<HTMLElement>,
    target: ChatContextTarget
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenuView('actions');
    setContextMenu({
      clientX: e.clientX,
      clientY: e.clientY,
      target,
    });
  };

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  };

  const syncJumpBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowJumpBottom(distance > 140);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // A chat switch is handled by the persisted-scroll restore; snapping to the
    // bottom here would override the reader's remembered position.
    if (lastScrolledChatIdRef.current !== chatId) {
      lastScrolledChatIdRef.current = chatId;
      scrollDebug('feed:chatchange', { chatId, top: Math.round(el.scrollTop) });
      syncJumpBottom();
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    scrollDebug('feed:effect', {
      chatId,
      top: Math.round(el.scrollTop),
      max: el.scrollHeight - el.clientHeight,
      distance: Math.round(distanceFromBottom),
      msgs: messages.length,
      streaming: Boolean(streamingText),
    });
    if (distanceFromBottom < 180) {
      scrollDebug('feed:snap', {
        chatId,
        top: Math.round(el.scrollTop),
        max: el.scrollHeight - el.clientHeight,
        distance: Math.round(distanceFromBottom),
        msgs: messages.length,
      });
      el.scrollTop = el.scrollHeight;
    }
    syncJumpBottom();
  }, [chatId, messages.length, streamingText]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onResize = () => syncJumpBottom();
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(onResize);
      ro.observe(el);
    }
    return () => {
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
      ro?.disconnect();
    };
  }, [chatId]);

  const handleScroll = () => {
    if (contextMenu) setContextMenu(null);
    syncJumpBottom();
  };

  const handlePaste = async (e: ClipboardEvent<HTMLElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const pastedFiles: File[] = [];
    const seen = new Set<string>();
    const addIfSupported = (file: File | null, forceImage = false) => {
      if (!file) return;
      const isSupported = forceImage || classifyFileForIngestion(file) !== 'unsupported';
      if (!isSupported) return;
      const key = `${file.name}:${file.size}:${file.type}`;
      if (seen.has(key)) return;
      seen.add(key);
      pastedFiles.push(file);
    };
    for (const item of Array.from(dt.items || [])) {
      if (item.kind === 'file') {
        addIfSupported(item.getAsFile(), item.type.startsWith('image/'));
      }
    }
    for (const file of Array.from(dt.files || [])) {
      addIfSupported(file, false);
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      await onProcessFiles(pastedFiles);
    }
  };

  const handleDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingOver(false);
    if (e.dataTransfer?.files?.length) {
      await onProcessFiles(e.dataTransfer.files);
    }
  };

  const syncDictationView = () => {
    setDictationView(
      mergeDictationTranscript({
        baseText: dictationBaseTextRef.current,
        confirmedTranscript: dictationFinalRef.current,
        interimTranscript: dictationInterimRef.current,
      })
    );
  };

  const applyEqualizerHeights = (heights: readonly number[]) => {
    for (let i = 0; i < heights.length; i++) {
      const bar = eqBarsRef.current[i];
      if (bar) {
        bar.style.height = `${heights[i].toFixed(1)}px`;
      }
    }
  };

  const buildSnapshotAudioBlob = (
    chunks: readonly Blob[],
    mimeType: string,
    pcmChunks: readonly Float32Array[]
  ): { blob: Blob | null; metric: number } => {
    let chunkBytes = 0;
    for (let i = 0; i < chunks.length; i++) {
      chunkBytes += chunks[i].size;
    }
    if (chunks.length > 0 && chunkBytes > 0) {
      return {
        blob: new Blob(chunks as BlobPart[], { type: mimeType || 'audio/webm' }),
        metric: chunkBytes,
      };
    }
    if (pcmChunks.length > 0) {
      const merged = concatFloat32Chunks(pcmChunks);
      if (merged.length >= 4800) {
        return {
          blob: encodeMonoWav(merged, 16000),
          metric: merged.length,
        };
      }
    }
    return { blob: null, metric: 0 };
  };

  const teardownLiveCapture = (options?: {
    preserveRecordedAudio?: boolean;
  }): {
    recorder: MediaRecorder | null;
    stream: MediaStream | null;
  } => {
    const preserve = Boolean(options?.preserveRecordedAudio);
    wsShouldRunRef.current = false;
    httpFallbackActiveRef.current = false;

    if (wsReconnectTimerRef.current !== null) {
      window.clearTimeout(wsReconnectTimerRef.current);
      wsReconnectTimerRef.current = null;
    }
    if (wsReadyWatchdogTimerRef.current !== null) {
      window.clearTimeout(wsReadyWatchdogTimerRef.current);
      wsReadyWatchdogTimerRef.current = null;
    }
    if (httpPollTimerRef.current !== null) {
      window.clearInterval(httpPollTimerRef.current);
      httpPollTimerRef.current = null;
    }

    if (wsRef.current) {
      try {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onerror = null;
        wsRef.current.onclose = null;
        wsRef.current.close();
      } catch {
        // ignore close errors
      }
      wsRef.current = null;
    }

    if (meterRafRef.current !== null) {
      window.cancelAnimationFrame(meterRafRef.current);
      meterRafRef.current = null;
    }

    if (micProcessorRef.current) {
      micProcessorRef.current.onaudioprocess = null;
      try {
        micProcessorRef.current.disconnect();
      } catch {
        // ignore
      }
      micProcessorRef.current = null;
    }
    if (micSourceRef.current) {
      try {
        micSourceRef.current.disconnect();
      } catch {
        // ignore
      }
      micSourceRef.current = null;
    }
    if (micGainRef.current) {
      try {
        micGainRef.current.disconnect();
      } catch {
        // ignore
      }
      micGainRef.current = null;
    }
    micAnalyserRef.current = null;

    if (micAudioCtxRef.current && micAudioCtxRef.current.state !== 'closed') {
      void micAudioCtxRef.current.close().catch(() => {});
    }
    micAudioCtxRef.current = null;

    const capturedRecorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    const capturedStream = micStreamRef.current;
    micStreamRef.current = null;

    if (!preserve) {
      if (capturedRecorder) {
        capturedRecorder.ondataavailable = null;
        if (capturedRecorder.state !== 'inactive') {
          try {
            capturedRecorder.stop();
          } catch {
            // ignore stop errors
          }
        }
      }
      if (capturedStream) {
        capturedStream.getTracks().forEach((track) => track.stop());
      }
      recordedChunksRef.current = [];
      pcmBackupChunksRef.current = [];
      pcmBackupSampleCountRef.current = 0;
    }

    equalizerStateRef.current = createInitialEqualizerState();
    applyEqualizerHeights(Array.from({ length: 5 }, () => EQ_REST_HEIGHT));

    return {
      recorder: preserve ? capturedRecorder : null,
      stream: preserve ? capturedStream : null,
    };
  };

  const stopAudioMeterAndSttWs = () => {
    teardownLiveCapture({ preserveRecordedAudio: false });
  };

  const pollHttpTranscription = async (expectedSessionId: number) => {
    if (
      !isListeningRef.current ||
      !httpFallbackActiveRef.current ||
      expectedSessionId !== dictationSessionCounterRef.current ||
      wsReceivedTranscriptRef.current ||
      Date.now() < httpNextPollAtRef.current ||
      httpInFlightRef.current
    ) {
      return;
    }

    if (mediaRecorderRef.current?.state === 'recording') {
      try {
        mediaRecorderRef.current.requestData();
      } catch {
        // ignore requestData errors on unsupported implementations
      }
    }

    const { blob, metric } = buildSnapshotAudioBlob(
      recordedChunksRef.current,
      recordedMimeTypeRef.current,
      pcmBackupChunksRef.current
    );
    if (!blob || blob.size < 400 || metric <= httpCoveredMetricRef.current) {
      return;
    }

    httpInFlightRef.current = true;
    try {
      const text = await onTranscribeAudioRef.current(blob);
      const clean = (text || '').trim();
      if (
        clean &&
        isListeningRef.current &&
        expectedSessionId === dictationSessionCounterRef.current &&
        !wsReceivedTranscriptRef.current
      ) {
        dictationInterimRef.current = clean;
        syncDictationView();
      }
      httpCoveredMetricRef.current = metric;
      httpPollFailuresRef.current = 0;
    } catch {
      // Back off instead of hammering the transcribe API; polling retries
      // automatically and the final flush surfaces persistent failure.
      httpPollFailuresRef.current += 1;
      const backoffMs = Math.min(15_000, 1200 * 2 ** httpPollFailuresRef.current);
      httpNextPollAtRef.current = Date.now() + backoffMs;
    } finally {
      httpInFlightRef.current = false;
    }
  };

  const activateHttpTranscriptionFallback = (expectedSessionId: number) => {
    if (
      httpFallbackActiveRef.current ||
      !isListeningRef.current ||
      expectedSessionId !== dictationSessionCounterRef.current
    ) {
      return;
    }
    httpFallbackActiveRef.current = true;
    httpPollFailuresRef.current = 0;
    httpNextPollAtRef.current = 0;
    void pollHttpTranscription(expectedSessionId);
    if (httpPollTimerRef.current === null) {
      httpPollTimerRef.current = window.setInterval(() => {
        void pollHttpTranscription(expectedSessionId);
      }, 2400);
    }
  };

  const startFallbackMeterLoop = (sessionId: number) => {
    equalizerStateRef.current = createInitialEqualizerState();
    const renderFallbackMeter = (t: number) => {
      if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) return;
      const energy = computeSyntheticFallbackEnergy(t);
      const nextHeights = stepEqualizerFrame(
        equalizerStateRef.current.heights,
        energy,
        t
      );
      equalizerStateRef.current = {
        heights: nextHeights,
        peakTracker: equalizerStateRef.current.peakTracker,
      };
      applyEqualizerHeights(nextHeights);
      meterRafRef.current = window.requestAnimationFrame(renderFallbackMeter);
    };
    meterRafRef.current = window.requestAnimationFrame(renderFallbackMeter);
  };

  const getSpeechRecognitionCtor = (): SpeechRecognitionConstructor | undefined => {
    if (typeof window === 'undefined') return undefined;
    return (
      (
        window as unknown as {
          SpeechRecognition?: SpeechRecognitionConstructor;
          webkitSpeechRecognition?: SpeechRecognitionConstructor;
        }
      ).SpeechRecognition ||
      (
        window as unknown as {
          webkitSpeechRecognition?: SpeechRecognitionConstructor;
        }
      ).webkitSpeechRecognition
    );
  };

  const startBrowserSpeechRecognition = (sessionId: number): boolean => {
    if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) return false;
    if (recognitionRef.current) return true;

    const SpeechRecCtor = getSpeechRecognitionCtor();
    if (!SpeechRecCtor) return false;

    const recognition = new SpeechRecCtor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = navigator.language || 'en-US';
    recognitionRef.current = recognition;

    recognition.onresult = (event) => {
      if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) return;
      let finalTranscript = '';
      let interimTranscript = '';

      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        const transcript = result[0]?.transcript ?? '';
        if (result.isFinal) {
          finalTranscript += transcript;
        } else {
          interimTranscript += transcript;
        }
      }

      dictationFinalRef.current = finalTranscript;
      dictationInterimRef.current = interimTranscript;
      syncDictationView();
    };

    recognition.onerror = (event) => {
      if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) return;
      const errCode = event?.error || '';
      if (errCode && errCode !== 'aborted' && errCode !== 'no-speech') {
        if (
          mediaRecorderRef.current ||
          recordedChunksRef.current.length > 0 ||
          pcmBackupChunksRef.current.length > 0
        ) {
          activateHttpTranscriptionFallback(sessionId);
        } else {
          stopListeningRef.current(true);
        }
      }
    };

    recognition.onend = () => {
      if (
        isListeningRef.current &&
        sessionId === dictationSessionCounterRef.current &&
        recognitionRef.current === recognition &&
        !wsShouldRunRef.current &&
        !httpFallbackActiveRef.current
      ) {
        stopListeningRef.current(true);
      }
    };

    try {
      recognition.start();
      return true;
    } catch {
      if (recognitionRef.current === recognition) {
        recognitionRef.current = null;
      }
      return false;
    }
  };

  const openBilingualSttWebSocket = (
    expectedSessionId: number,
    pendingAudioFrames: string[],
    attemptCount = 0
  ) => {
    if (!wsShouldRunRef.current || expectedSessionId !== dictationSessionCounterRef.current) return;
    if (wsReconnectTimerRef.current !== null) {
      window.clearTimeout(wsReconnectTimerRef.current);
      wsReconnectTimerRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.onopen = null;
        wsRef.current.onmessage = null;
        wsRef.current.onerror = null;
        wsRef.current.onclose = null;
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/stt?lang=en-fa`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    let wsBecameReady = false;
    let fatalHandled = false;
    let socketDisconnected = false;

    const fallbackOrError = (errorMessage?: string) => {
      if (fatalHandled) return;
      fatalHandled = true;
      wsShouldRunRef.current = false;
      pendingAudioFrames.length = 0;
      if (wsReadyWatchdogTimerRef.current !== null) {
        window.clearTimeout(wsReadyWatchdogTimerRef.current);
        wsReadyWatchdogTimerRef.current = null;
      }
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      if (!isListeningRef.current || expectedSessionId !== dictationSessionCounterRef.current) {
        return;
      }
      // Always prefer bilingual HTTP transcription over raw mic audio instead of English-only browser SpeechRecognition
      if (
        micStreamRef.current ||
        mediaRecorderRef.current ||
        recordedChunksRef.current.length > 0 ||
        pcmBackupChunksRef.current.length > 0
      ) {
        activateHttpTranscriptionFallback(expectedSessionId);
      } else if (getSpeechRecognitionCtor()) {
        startBrowserSpeechRecognition(expectedSessionId);
      } else if (errorMessage) {
        setMicError(errorMessage);
        stopListeningRef.current(false);
      }
    };

    ws.onopen = () => {
      if (!wsShouldRunRef.current || expectedSessionId !== dictationSessionCounterRef.current) return;
      while (pendingAudioFrames.length > 0 && ws.readyState === WebSocket.OPEN) {
        const frame = pendingAudioFrames.shift();
        if (frame) {
          ws.send(JSON.stringify({ type: 'audio', data: frame }));
        }
      }
    };

    ws.onmessage = (event) => {
      if (!wsShouldRunRef.current || expectedSessionId !== dictationSessionCounterRef.current) return;
      try {
        const msg = JSON.parse(String(event.data)) as {
          type?: string;
          text?: string;
          message?: string;
        };
        if (msg.type === 'ready') {
          wsBecameReady = true;
          wsBecameReadyRef.current = true;
          if (wsReadyWatchdogTimerRef.current !== null) {
            window.clearTimeout(wsReadyWatchdogTimerRef.current);
            wsReadyWatchdogTimerRef.current = null;
          }
        } else if (msg.type === 'interim' && typeof msg.text === 'string') {
          wsBecameReady = true;
          wsBecameReadyRef.current = true;
          if (msg.text.trim()) {
            wsReceivedTranscriptRef.current = true;
          }
          dictationInterimRef.current = msg.text;
          syncDictationView();
        } else if (msg.type === 'final' && typeof msg.text === 'string') {
          wsBecameReady = true;
          wsBecameReadyRef.current = true;
          if (msg.text.trim()) {
            wsReceivedTranscriptRef.current = true;
          }
          dictationFinalRef.current = appendTranscriptSegment(dictationFinalRef.current, msg.text);
          dictationInterimRef.current = '';
          syncDictationView();
        } else if (msg.type === 'error' && msg.message) {
          if (!wsBecameReady) {
            try {
              ws.close();
            } catch {
              // ignore
            }
            fallbackOrError(msg.message);
          } else {
            setMicError(msg.message);
          }
        }
      } catch {
        // ignore malformed WS messages
      }
    };

    const scheduleWsReconnect = () => {
      if (
        socketDisconnected ||
        fatalHandled ||
        !wsShouldRunRef.current ||
        expectedSessionId !== dictationSessionCounterRef.current
      ) {
        return;
      }
      socketDisconnected = true;
      if (!wsBecameReady && attemptCount >= 1) {
        fallbackOrError('Live bilingual speech service is currently unavailable.');
        return;
      }
      if (wsReconnectTimerRef.current === null) {
        wsReconnectTimerRef.current = window.setTimeout(() => {
          wsReconnectTimerRef.current = null;
          openBilingualSttWebSocket(expectedSessionId, pendingAudioFrames, attemptCount + 1);
        }, wsBecameReady ? 900 : 400);
      }
    };

    ws.onerror = scheduleWsReconnect;
    ws.onclose = scheduleWsReconnect;
  };

  const startWsSttBridgeOnActiveStream = (sessionId: number) => {
    if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) return;
    if (wsShouldRunRef.current) return;
    const stream = micStreamRef.current;
    const audioCtx = micAudioCtxRef.current;
    const source = micSourceRef.current;
    if (!stream || !audioCtx || !source) return;

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (getSpeechRecognitionCtor()) {
        startBrowserSpeechRecognition(sessionId);
      } else {
        setMicError(
          'No internet connection detected. Connect to the internet before using voice dictation.'
        );
        stopListeningRef.current(false);
      }
      return;
    }

    wsShouldRunRef.current = true;
    const pendingAudioFrames: string[] = [];
    const processor = audioCtx.createScriptProcessor(2048, 1, 1);
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;

    processor.onaudioprocess = (ev) => {
      if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) return;
      const rawSamples = ev.inputBuffer.getChannelData(0);
      const downsampled = downsampleFloat32(rawSamples, audioCtx.sampleRate, 16000);

      // Retain bounded 16kHz PCM backup (~90s max) for WAV fallback if MediaRecorder yields no chunks
      if (pcmBackupSampleCountRef.current < 16000 * 90 && downsampled.length > 0) {
        pcmBackupChunksRef.current.push(new Float32Array(downsampled));
        pcmBackupSampleCountRef.current += downsampled.length;
      }

      const nowMs = Date.now();
      const rmsLevel = computeRmsLevel(downsampled);
      if (rmsLevel > 0.02) {
        hadSpeechEnergyRef.current = true;
        const deltaMs =
          lastSpeechTickMsRef.current > 0
            ? Math.min(250, nowMs - lastSpeechTickMsRef.current)
            : 120;
        speechActiveMsRef.current += deltaMs;
        lastSpeechTickMsRef.current = nowMs;
      } else {
        lastSpeechTickMsRef.current = 0;
      }

      if (
        !httpFallbackActiveRef.current &&
        shouldTriggerHttpSttFallback({
          hasWsTranscript: wsReceivedTranscriptRef.current,
          wsReadyTimeoutElapsed: false,
          speechDurationMs: speechActiveMsRef.current,
          msSinceListeningStart: nowMs - listeningStartedAtMsRef.current,
        })
      ) {
        activateHttpTranscriptionFallback(sessionId);
      }

      if (!wsShouldRunRef.current) return;

      const pcmBytes = float32ToPcm16Bytes(downsampled);
      const encoded = uint8ArrayToBase64(pcmBytes);

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'audio', data: encoded }));
      } else if (pendingAudioFrames.length < 30) {
        pendingAudioFrames.push(encoded);
      }
    };

    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(audioCtx.destination);
    micProcessorRef.current = processor;
    micGainRef.current = silentGain;

    if (wsReadyWatchdogTimerRef.current !== null) {
      window.clearTimeout(wsReadyWatchdogTimerRef.current);
    }
    wsReadyWatchdogTimerRef.current = window.setTimeout(() => {
      wsReadyWatchdogTimerRef.current = null;
      if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) return;
      if (
        shouldTriggerHttpSttFallback({
          hasWsTranscript: wsReceivedTranscriptRef.current,
          wsReadyTimeoutElapsed: !wsBecameReadyRef.current,
          speechDurationMs: speechActiveMsRef.current,
          msSinceListeningStart: Date.now() - listeningStartedAtMsRef.current,
        })
      ) {
        activateHttpTranscriptionFallback(sessionId);
      }
    }, DEFAULT_HTTP_FALLBACK_READY_TIMEOUT_MS);

    openBilingualSttWebSocket(sessionId, pendingAudioFrames);
  };

  const startAudioMeter = async (
    sessionId: number,
    prewarmedAudioCtx: AudioContext | null
  ) => {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

    const closePrewarmed = () => {
      if (prewarmedAudioCtx && prewarmedAudioCtx.state !== 'closed') {
        void prewarmedAudioCtx.close().catch(() => {});
      }
    };

    if (!navigator.mediaDevices?.getUserMedia || (!prewarmedAudioCtx && !AudioCtx)) {
      closePrewarmed();
      if (startBrowserSpeechRecognition(sessionId)) {
        startFallbackMeterLoop(sessionId);
      } else {
        setMicError('Microphone access is unavailable in this browser.');
        stopListeningRef.current(false);
      }
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        closePrewarmed();
        return;
      }

      const audioCtx = prewarmedAudioCtx ?? new AudioCtx!();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        if (audioCtx.state !== 'closed') {
          void audioCtx.close().catch(() => {});
        }
        return;
      }

      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);

      micStreamRef.current = stream;
      micAudioCtxRef.current = audioCtx;
      micSourceRef.current = source;
      micAnalyserRef.current = analyser;
      equalizerStateRef.current = createInitialEqualizerState();

      // Start passive compressed MediaRecorder backup alongside live WS streaming
      if (typeof MediaRecorder !== 'undefined') {
        const preferredMime = pickSupportedAudioMimeType();
        recordedMimeTypeRef.current = preferredMime || 'audio/webm';
        try {
          const recorder = preferredMime
            ? new MediaRecorder(stream, { mimeType: preferredMime })
            : new MediaRecorder(stream);
          recordedMimeTypeRef.current = recorder.mimeType || recordedMimeTypeRef.current;
          recorder.ondataavailable = (ev) => {
            if (ev.data && ev.data.size > 0) {
              recordedChunksRef.current.push(ev.data);
            }
          };
          recorder.start(1000);
          mediaRecorderRef.current = recorder;
        } catch {
          mediaRecorderRef.current = null;
        }
      }

      const dataArray = new Uint8Array(analyser.frequencyBinCount);

      const renderRealMeter = (t: number) => {
        if (!isListeningRef.current || sessionId !== dictationSessionCounterRef.current) return;
        analyser.getByteFrequencyData(dataArray);
        const { energy, peakTracker } = getVocalEnergy(
          dataArray,
          equalizerStateRef.current.peakTracker
        );
        if (energy > 0.05) {
          hadSpeechEnergyRef.current = true;
        }
        const nextHeights = stepEqualizerFrame(
          equalizerStateRef.current.heights,
          energy,
          t
        );
        equalizerStateRef.current = {
          heights: nextHeights,
          peakTracker,
        };
        applyEqualizerHeights(nextHeights);
        meterRafRef.current = window.requestAnimationFrame(renderRealMeter);
      };
      meterRafRef.current = window.requestAnimationFrame(renderRealMeter);

      // Use Talk's bilingual /ws/stt?lang=en-fa engine as primary with HTTP fallback backup
      void startWsSttBridgeOnActiveStream(sessionId);
    } catch {
      closePrewarmed();
      if (isListeningRef.current && sessionId === dictationSessionCounterRef.current) {
        if (startBrowserSpeechRecognition(sessionId)) {
          startFallbackMeterLoop(sessionId);
        } else {
          setMicError('Could not access microphone. Please check browser permissions.');
          stopListeningRef.current(false);
        }
      }
    }
  };

  const stopListening = (saveResult = true) => {
    if (!isListeningRef.current) return;
    isListeningRef.current = false;
    const stopSessionId = ++dictationSessionCounterRef.current;

    const base = dictationBaseTextRef.current;
    const confirmed = dictationFinalRef.current;
    const interim = dictationInterimRef.current;
    const wsHadText = wsReceivedTranscriptRef.current;
    const hadBrowserSr = Boolean(recognitionRef.current);
    const hadSpeechEnergy = hadSpeechEnergyRef.current || speechActiveMsRef.current >= 250;
    const elapsedMs = Date.now() - listeningStartedAtMsRef.current;
    const httpWasActive = httpFallbackActiveRef.current;

    if (recognitionRef.current) {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.stop();
      } catch {
        // ignore stop errors
      }
    }

    const merged = mergeDictationTranscript({
      baseText: base,
      confirmedTranscript: confirmed,
      interimTranscript: interim,
    });
    const hasLiveTranscript = Boolean(confirmed.trim() || interim.trim());

    if (!saveResult) {
      stopAudioMeterAndSttWs();
      dictationFinalRef.current = '';
      dictationInterimRef.current = '';
      isFinalizingDictationRef.current = false;
      setIsFinalizingDictation(false);
      setIsListening(false);
      onChangeInputRef.current(base);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
      return;
    }

    // Fast path: live WS or browser SpeechRecognition already delivered text -> commit immediately
    if (wsHadText || (hadBrowserSr && hasLiveTranscript)) {
      stopAudioMeterAndSttWs();
      dictationFinalRef.current = '';
      dictationInterimRef.current = '';
      setIsListening(false);
      if (merged.fullCommitted !== base && merged.fullCommitted.trim().length > 0) {
        onChangeInputRef.current(merged.fullCommitted);
      }
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
      return;
    }

    const canFlushCapturedAudio =
      Boolean(mediaRecorderRef.current) ||
      recordedChunksRef.current.length > 0 ||
      pcmBackupSampleCountRef.current >= 4800;
    const shouldFlushHttp =
      canFlushCapturedAudio &&
      (hadSpeechEnergy || httpWasActive || hasLiveTranscript || elapsedMs >= 600);

    if (!shouldFlushHttp) {
      stopAudioMeterAndSttWs();
      dictationFinalRef.current = '';
      dictationInterimRef.current = '';
      setIsListening(false);
      if (merged.fullCommitted !== base && merged.fullCommitted.trim().length > 0) {
        onChangeInputRef.current(merged.fullCommitted);
      }
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
      });
      return;
    }

    // Preserve captured audio stream cleanly until MediaRecorder flushes its tail chunk
    const { recorder, stream } = teardownLiveCapture({ preserveRecordedAudio: true });
    const capturedMime = recordedMimeTypeRef.current;
    const capturedPcm = pcmBackupChunksRef.current.slice();
    pcmBackupChunksRef.current = [];
    pcmBackupSampleCountRef.current = 0;

    setIsListening(false);
    isFinalizingDictationRef.current = true;
    setIsFinalizingDictation(true);
    setDictationView(
      mergeDictationTranscript({
        baseText: base,
        confirmedTranscript: confirmed,
        interimTranscript: interim,
        placeholder: 'Transcribing...',
      })
    );

    void (async () => {
      try {
        if (recorder && recorder.state !== 'inactive') {
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              window.clearTimeout(timeoutId);
              resolve();
            };
            const timeoutId = window.setTimeout(finish, 600);
            const prevOnStop = recorder.onstop;
            recorder.onstop = (ev) => {
              try {
                prevOnStop?.call(recorder, ev);
              } catch {
                // ignore
              }
              finish();
            };
            try {
              recorder.stop();
            } catch {
              finish();
            }
          });
        }
        if (recorder) {
          recorder.ondataavailable = null;
          recorder.onstop = null;
        }
        if (stream) {
          stream.getTracks().forEach((track) => track.stop());
        }

        const localChunks = recordedChunksRef.current.slice();
        recordedChunksRef.current = [];

        if (stopSessionId !== dictationSessionCounterRef.current) {
          return;
        }

        const { blob } = buildSnapshotAudioBlob(localChunks, capturedMime, capturedPcm);
        let finalSpoken = '';
        if (blob && blob.size >= 300) {
          const transcribed = await Promise.race([
            onTranscribeAudioRef.current(blob),
            new Promise<string>((resolve) =>
              window.setTimeout(() => resolve(''), 20000)
            ),
          ]);
          finalSpoken = (transcribed || '').trim();
        }

        if (stopSessionId !== dictationSessionCounterRef.current) {
          return;
        }

        const resolvedText = finalSpoken || interim.trim();
        const committedView = mergeDictationTranscript({
          baseText: base,
          confirmedTranscript: confirmed,
          interimTranscript: resolvedText,
        });

        dictationFinalRef.current = '';
        dictationInterimRef.current = '';
        isFinalizingDictationRef.current = false;
        setIsFinalizingDictation(false);

        if (committedView.fullCommitted !== base && committedView.fullCommitted.trim().length > 0) {
          onChangeInputRef.current(committedView.fullCommitted);
        } else if (hadSpeechEnergy) {
          setMicError('No speech detected. Please check your microphone and try again.');
        }

        window.requestAnimationFrame(() => {
          textareaRef.current?.focus();
        });
      } catch (err) {
        if (stream) {
          stream.getTracks().forEach((track) => track.stop());
        }
        recordedChunksRef.current = [];
        if (stopSessionId !== dictationSessionCounterRef.current) {
          return;
        }
        const fallbackView = mergeDictationTranscript({
          baseText: base,
          confirmedTranscript: confirmed,
          interimTranscript: interim,
        });
        dictationFinalRef.current = '';
        dictationInterimRef.current = '';
        isFinalizingDictationRef.current = false;
        setIsFinalizingDictation(false);
        if (fallbackView.fullCommitted !== base && fallbackView.fullCommitted.trim().length > 0) {
          onChangeInputRef.current(fallbackView.fullCommitted);
        } else {
          setMicError(
            (err as Error)?.message || 'Voice transcription failed. Please try again.'
          );
        }
      }
    })();
  };
  stopListeningRef.current = stopListening;

  const handleStartListening = () => {
    if (isListeningRef.current || isFinalizingDictationRef.current) return;
    setMicError(null);
    isListeningRef.current = true;
    const sessionId = ++dictationSessionCounterRef.current;

    // Prewarm and resume AudioContext synchronously inside user click gesture
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    let prewarmedAudioCtx: AudioContext | null = null;
    if (AudioCtx) {
      try {
        prewarmedAudioCtx = new AudioCtx();
        if (prewarmedAudioCtx.state === 'suspended') {
          void prewarmedAudioCtx.resume().catch(() => {});
        }
      } catch {
        prewarmedAudioCtx = null;
      }
    }

    recordedChunksRef.current = [];
    pcmBackupChunksRef.current = [];
    pcmBackupSampleCountRef.current = 0;
    hadSpeechEnergyRef.current = false;
    speechActiveMsRef.current = 0;
    lastSpeechTickMsRef.current = 0;
    listeningStartedAtMsRef.current = Date.now();
    wsBecameReadyRef.current = false;
    wsReceivedTranscriptRef.current = false;
    httpFallbackActiveRef.current = false;
    httpInFlightRef.current = false;
    httpCoveredMetricRef.current = 0;

    const currentText = latestInputRef.current;
    dictationBaseTextRef.current = currentText;
    dictationFinalRef.current = '';
    dictationInterimRef.current = '';
    setDictationView(
      mergeDictationTranscript({
        baseText: currentText,
        confirmedTranscript: '',
        interimTranscript: '',
      })
    );
    setIsComposerFocused(true);
    setIsListening(true);

    void startAudioMeter(sessionId, prewarmedAudioCtx);
  };

  const handleDiscardFailedVoice = async (voiceId: string) => {
    setFailedVoices((prev) => prev.filter((v) => v.id !== voiceId));
    await pendingVoiceStore.delete(voiceId).catch(() => {});
  };

  const handleResendVoice = async (voice: PendingVoiceRecording) => {
    if (retryingVoiceId || isListening || isStreamingRef.current) {
      return;
    }
    setMicError(null);
    setRetryingVoiceId(voice.id);
    await pendingVoiceStore.setStatus(voice.id, 'transcribing').catch(() => {});

    const latestSource =
      (await pendingVoiceStore.getRecording(voice.id).catch(() => null)) || voice;
    const orderedChunks = [...latestSource.chunks].sort((a, b) => a.seq - b.seq);
    const pendingTotal = orderedChunks.filter(
      (chunk) =>
        Boolean(chunk.blob && chunk.blob.size > 0) &&
        !(chunk.transcript !== undefined && chunk.transcript.trim().length > 0)
    ).length;
    setRetryingProgress(
      pendingTotal > 0 ? { voiceId: voice.id, current: 1, total: pendingTotal } : null
    );

    let runningTranscript = '';
    const savedPrefix = latestSource.preExistingDraft.trim();
    let pendingCompleted = 0;

    try {
      for (const chunk of orderedChunks) {
        const existingText = chunk.transcript?.trim() ?? '';
        if (
          chunk.transcript !== undefined &&
          (existingText.length > 0 || !chunk.blob || chunk.blob.size === 0)
        ) {
          if (existingText) {
            runningTranscript = runningTranscript
              ? `${runningTranscript} ${existingText}`
              : existingText;
          }
          continue;
        }
        if (!chunk.blob || chunk.blob.size === 0) continue;

        setRetryingProgress(
          pendingTotal > 0
            ? {
                voiceId: voice.id,
                current: Math.min(pendingTotal, pendingCompleted + 1),
                total: pendingTotal,
              }
            : null
        );
        const priorContext = [savedPrefix, runningTranscript].filter(Boolean).join(' ');
        try {
          const transcript = await onTranscribeAudio(
            chunk.blob,
            priorContext || undefined
          );
          const text = (transcript || '').trim();
          await pendingVoiceStore
            .markChunkTranscribed(voice.id, chunk.seq, text)
            .catch(() => {});
          pendingCompleted++;
          if (text) {
            runningTranscript = runningTranscript ? `${runningTranscript} ${text}` : text;
          }
        } catch (err) {
          const errMsg = (err as Error)?.message || 'Voice transcription failed.';
          const updated = await pendingVoiceStore
            .markChunkFailed(voice.id, chunk.seq, errMsg)
            .catch(() => null);
          if (chatIdRef.current === latestSource.chatId) {
            if (updated) {
              setFailedVoices((prev) =>
                prev.map((v) => (v.id === voice.id ? updated : v))
              );
            } else {
              await refreshFailedVoicesForChat(latestSource.chatId);
            }
          }
          return;
        }
      }

      const spoken = runningTranscript.trim();
      if (!spoken) {
        const latestRecord = await pendingVoiceStore.getRecording(voice.id).catch(() => null);
        const hasRetainedAudio = (latestRecord?.chunks || voice.chunks).some(
          (c) => Boolean(c.blob && c.blob.size > 0)
        );
        if (hasRetainedAudio) {
          const updated = await pendingVoiceStore
            .setStatus(
              voice.id,
              'failed',
              'Transcription returned empty text. Tap Resend voice to try again.'
            )
            .catch(() => null);
          if (chatIdRef.current === voice.chatId) {
            if (updated) {
              setFailedVoices((prev) =>
                prev.map((v) => (v.id === voice.id ? updated : v))
              );
            } else {
              await refreshFailedVoicesForChat(voice.chatId);
            }
          }
          return;
        }
        await pendingVoiceStore.delete(voice.id).catch(() => {});
        if (chatIdRef.current === voice.chatId) {
          setFailedVoices((prev) => prev.filter((v) => v.id !== voice.id));
          setMicError('No speech was detected in the recording.');
        }
        return;
      }

      if (isStreamingRef.current) {
        const updated = await pendingVoiceStore
          .setStatus(
            voice.id,
            'failed',
            'Wait for the current reply to finish, then tap Resend voice.'
          )
          .catch(() => null);
        if (chatIdRef.current === voice.chatId && updated) {
          setFailedVoices((prev) =>
            prev.map((v) => (v.id === voice.id ? updated : v))
          );
        }
        return;
      }

      const curDraft = latestInputRef.current.trim();
      const prefix = curDraft || savedPrefix;
      const finalText = prefix ? `${prefix} ${spoken}` : spoken;
      const atts = [...attachmentsRef.current];
      const useSearch = webSearchArmedRef.current;

      let dispatched = false;
      try {
        await onSendMessageRef.current(finalText, atts, useSearch, () => {
          dispatched = true;
          void pendingVoiceStore.delete(voice.id).catch(() => {});
          if (chatIdRef.current === voice.chatId) {
            setFailedVoices((prev) => prev.filter((v) => v.id !== voice.id));
            if (curDraft && curDraft === prefix) {
              latestInputRef.current = '';
              onChangeInputRef.current('');
            }
            onClearAttachmentsRef.current();
          }
        });
        if (!dispatched) {
          await pendingVoiceStore.delete(voice.id).catch(() => {});
          if (chatIdRef.current === voice.chatId) {
            setFailedVoices((prev) => prev.filter((v) => v.id !== voice.id));
          }
        }
      } catch (sendErr) {
        if (!dispatched) {
          const errMsg = (sendErr as Error)?.message || 'Failed to send voice message.';
          const updated = await pendingVoiceStore
            .setStatus(voice.id, 'failed', errMsg)
            .catch(() => null);
          if (chatIdRef.current === voice.chatId) {
            if (updated) {
              setFailedVoices((prev) =>
                prev.map((v) => (v.id === voice.id ? updated : v))
              );
            } else {
              await refreshFailedVoicesForChat(voice.chatId);
            }
          }
        }
      }
    } finally {
      setRetryingVoiceId((curr) => (curr === voice.id ? null : curr));
      setRetryingProgress((curr) => (curr?.voiceId === voice.id ? null : curr));
    }
  };

  const submitMessage = async () => {
    if (isStreaming || isListening || isSubmittingRef.current) return;
    const text = input.trim();
    if (!text && attachments.length === 0) return;
    isSubmittingRef.current = true;
    setMicError(null);
    const submitChatId = chatId;
    const useSearch = webSearchArmed;
    const atts = [...attachments];
    let dispatched = false;
    onChangeInput('');
    try {
      await onSendMessage(text, atts, useSearch, () => {
        dispatched = true;
        isSubmittingRef.current = false;
        if (chatIdRef.current === submitChatId) {
          onClearAttachmentsRef.current();
        }
      });
    } catch {
      if (!dispatched && chatIdRef.current === submitChatId) {
        onChangeInputRef.current(input);
      }
    } finally {
      isSubmittingRef.current = false;
    }
  };
  submitMessageRef.current = submitMessage;

  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && event.shiftKey && !event.nativeEvent.isComposing) {
      const recordingNow = liveStatus === 'listening' || liveStatus === 'connecting';
      if (recordingNow) {
        // Line break while recording: insert the newline at the caret, then
        // rotate the live session so subsequent speech is a new transcription
        // id anchored after the break (mic keeps recording without a gap).
        event.preventDefault();
        const el = event.currentTarget;
        const selStart = el.selectionStart ?? el.value.length;
        const selEnd = el.selectionEnd ?? el.value.length;
        el.setRangeText('\n', selStart, selEnd, 'end');
        const caret = el.selectionStart ?? Math.min(el.value.length, selStart + 1);
        const nextValue = el.value;
        handleManualChange(nextValue, { start: caret, end: caret });
        const nextUtteranceId = rotateLiveUtterance();
        activeHoldIdRef.current = nextUtteranceId;
        activeHoldBufferRef.current = createHoldTranscriptBuffer();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (
        holdPhaseRef.current === 'holding' ||
        liveStatus === 'listening' ||
        liveStatus === 'connecting'
      ) {
        // Send while recording: stop the session, then submit once the
        // tail flush has settled (see pendingSubmit effect below).
        pendingSubmitRef.current = true;
        if (holdPhaseRef.current === 'holding') {
          abortHold(false);
        } else {
          releaseActiveHold(false);
        }
        return;
      }
      if (holdPhaseRef.current === 'arming' || micToggleActiveRef.current) {
        // Mic press was still arming and no session started yet: cancel it
        // silently and send the current draft normally.
        abortHold(false);
      }
      void submitMessageRef.current();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      liveTextareaRef.current?.blur();
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (!mod || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === 'z' && !event.shiftKey) {
      event.preventDefault();
      handleUndo();
    } else if ((key === 'z' && event.shiftKey) || key === 'y') {
      event.preventDefault();
      handleRedo();
    }
  };

  // Liquid mic button: click toggles a dictation session through the exact
  // same Space-hold state machine (180ms arm threshold, interim streams
  // live at the caret, mic killed on stop/send). A quick
  // click-on/click-off before the threshold cancels silently — the
  // keyboard-origin flag is cleared so no literal space is inserted.
  const isLiveDictating = liveStatus === 'listening' || liveStatus === 'connecting';

  // Textbox grows upward unlimited until its top reaches the panel top
  // (viewport minus top bar/frame/padding); beyond that it scrolls inside.
  const [composerMaxH, setComposerMaxH] = useState(() =>
    Math.max(40, (typeof window !== 'undefined' ? window.innerHeight : 800) - 62)
  );
  useEffect(() => {
    const update = () => setComposerMaxH(Math.max(40, window.innerHeight - 62));
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  const handleMicPress = useCallback(() => {
    if (micToggleActiveRef.current) {
      const wasStarted = activeHoldIdRef.current !== null;
      clearMicToggleTimer();
      if (wasStarted) {
        releaseActiveHold(false);
      } else {
        micToggleActiveRef.current = false;
      }
      return;
    }
    if (holdPhaseRef.current !== 'idle') {
      abortHold(false);
      return;
    }
    const ta = liveTextareaRef.current;
    if (ta && document.activeElement !== ta) {
      ta.focus();
    }
    micToggleActiveRef.current = true;
    clearMicToggleTimer();
    micToggleTimerRef.current = window.setTimeout(() => {
      micToggleTimerRef.current = null;
      if (!micToggleActiveRef.current) return;
      activeHoldBufferRef.current = createHoldTranscriptBuffer();
      activeHoldIdRef.current = startLive();
    }, SPACE_HOLD_THRESHOLD_MS);
  }, [abortHold, clearMicToggleTimer, releaseActiveHold, startLive]);

  // Send-while-recording: once the session stops and live spans settle,
  // submit the composed message.
  useEffect(() => {
    if (!pendingSubmitRef.current) return;
    if (liveStatus === 'listening' || liveStatus === 'connecting') return;
    if (liveEditor.cooking.length > 0) return;
    pendingSubmitRef.current = false;
    void submitMessageRef.current();
  }, [liveStatus, liveEditor.cooking.length]);

  const savedQuestionNormalized = useMemo(
    () => new Set(savedQuestions.map((q) => q.question.trim().toLowerCase())),
    [savedQuestions]
  );

  const isFirstMessageMode = messages.length === 0 && streamingText === null;
  const feedMessages = hideUserMessages
    ? messages.filter((msg) => msg.role !== 'user')
    : messages;

  const contextMenuMessage = (() => {
    if (contextMenu?.target.kind !== 'message') return null;
    const messageId = contextMenu.target.messageId;
    return messages.find((msg) => msg.id === messageId) ?? null;
  })();
  const canRetryContextMessage = (() => {
    if (!contextMenuMessage || isStreaming) return false;
    if (contextMenuMessage.role === 'system' || contextMenuMessage.memoryStage) return false;
    let lastUserIndex = -1;
    let lastAssistantIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.memoryStage) continue;
      if (lastUserIndex < 0 && msg.role === 'user') lastUserIndex = i;
      if (lastAssistantIndex < 0 && msg.role === 'assistant') lastAssistantIndex = i;
      if (lastUserIndex >= 0 && lastAssistantIndex >= 0) break;
    }
    if (lastUserIndex < 0) return false;
    const targetIndex = messages.findIndex((msg) => msg.id === contextMenuMessage.id);
    if (contextMenuMessage.role === 'user') return targetIndex === lastUserIndex;
    return targetIndex === lastAssistantIndex && lastAssistantIndex === lastUserIndex + 1;
  })();

  useEffect(() => {
    if (isFirstMessageMode) {
      setBotExitDir(Math.random() < 0.5 ? 1 : -1);
    }
  }, [isFirstMessageMode, chatId]);

  const waitingExitCustom = {
    dir: botExitDir,
    dist: Math.max(320, (scrollRef.current?.clientWidth || 720) * 0.62),
  };

  return (
    <MotionConfig reducedMotion="user">
      <div
        className="relative flex-1 min-h-0 flex flex-col bg-transparent overflow-hidden"
        onDragOver={(e) => {
          e.preventDefault();
          setIsDraggingOver(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) {
            setIsDraggingOver(false);
          }
        }}
        onDrop={handleDrop}
      >
        {/* Top Area: Centered Cute Bot Buddy on empty chat -> Scrollable Message Feed once started */}
        <div
          ref={setScrollContainerRef}
          onScroll={handleScroll}
          className={
            isFirstMessageMode
              ? 'relative z-10 chat-scroll chat-scroll-split-hidden flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 sm:px-8 pt-6 pb-3 flex flex-col items-center justify-end'
              : 'relative z-10 chat-scroll chat-scroll-split-hidden flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 sm:px-6 lg:px-8 pt-6 pb-44'
          }
        >
          <AnimatePresence mode="popLayout" custom={waitingExitCustom}>
            {isFirstMessageMode ? (
              <motion.div
                key="waiting-bot-stage"
                custom={waitingExitCustom}
                variants={{
                  initial: { opacity: 0, scale: 0.96 },
                  animate: {
                    opacity: 1,
                    scale: 1,
                    transition: { duration: 0.32, ease: [0.22, 1, 0.36, 1] as const },
                  },
                  exit: (custom: { dir: 1 | -1; dist: number }) => ({
                    x: custom.dir * custom.dist,
                    rotate: custom.dir * 8,
                    opacity: [1, 1, 0],
                    transition: {
                      x: { duration: 0.84, ease: [0.22, 1, 0.36, 1] as const },
                      rotate: { duration: 0.84, ease: [0.22, 1, 0.36, 1] as const },
                      opacity: { duration: 0.84, times: [0, 0.68, 1], ease: 'linear' as const },
                    },
                  }),
                }}
                initial="initial"
                animate="animate"
                exit="exit"
                className="w-full flex justify-center pointer-events-auto"
              >
                <ChatWaitingHero
                  chatId={chatId}
                  inputValue={input}
                  isComposerFocused={isComposerFocused}
                  isRecording={isListening}
                  textareaRef={textareaRef}
                  onFocusComposer={() => {
                    textareaRef.current?.focus();
                  }}
                  onStopRecording={() => {
                    stopListening(true);
                  }}
                />
              </motion.div>
            ) : (
              <motion.div
                key="active-chat-feed"
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.48, delay: 0.12, ease: [0.22, 1, 0.36, 1] }}
                className="max-w-[78rem] mx-auto"
              >

          {feedMessages.map((msg, idx) => {
            const prevMsg = idx > 0 ? feedMessages[idx - 1] : null;
            const isSameSender =
              Boolean(prevMsg) &&
              !prevMsg?.memoryStage &&
              !msg.memoryStage &&
              prevMsg?.role === msg.role;
            const topGapClass = idx === 0 ? '' : isSameSender ? 'mt-1.5' : 'mt-3.5';

            if (msg.memoryStage) {
              const isMemoryTarget =
                contextMenu?.target.kind === 'message' &&
                contextMenu.target.messageId === msg.id;
              return (
                <div
                  key={msg.id}
                  data-msg-id={msg.id}
                  onContextMenu={(e) =>
                    openChatContextMenu(e, {
                      kind: 'message',
                      messageId: msg.id,
                      selectedText: (window.getSelection()?.toString() || '').trim(),
                    })
                  }
                  className={`${topGapClass} max-w-[68rem] mx-auto p-3.5 rounded-xl border bg-white dark:bg-slate-900 text-xs text-slate-600 dark:text-slate-300 space-y-1 transition-shadow ${
                    isMemoryTarget
                      ? 'border-red-300 dark:border-red-700 ring-2 ring-red-400/35'
                      : 'border-slate-200 dark:border-slate-800'
                  }`}
                >
                  <div className="flex items-center justify-between text-slate-500 dark:text-slate-400 font-medium">
                    <span>Legacy Embedded Memory · Stage {msg.memoryStage}</span>
                  </div>
                  <p className="leading-relaxed text-slate-700 dark:text-slate-300">{msg.content}</p>
                </div>
              );
            }

            const isUser = msg.role === 'user';
            const assistantSegments = !isUser ? splitAssistantMessageByQa(msg.content) : null;
            const hasInlineQa = Boolean(assistantSegments?.some((s) => s.type === 'qa'));
            const isMessageContextTarget =
              contextMenu?.target.kind === 'message' &&
              contextMenu.target.messageId === msg.id;
            const displayAttachments = (msg.attachments || []).filter(
              (a) => a.textbookCode !== 'web_image'
            );
            const canDeleteSingleAtt = Boolean(
              msg.content.trim() || (msg.attachments?.length ?? 0) > 1
            );

            return (
              <div key={msg.id} data-msg-id={msg.id} className={`${topGapClass} flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
                <div
                  onContextMenu={(e) =>
                    openChatContextMenu(e, {
                      kind: 'message',
                      messageId: msg.id,
                      selectedText: (window.getSelection()?.toString() || '').trim(),
                    })
                  }
                  className={`${
                    isUser
                      ? 'max-w-[84%] text-[13px] leading-[1.48] text-[#1b1726] dark:text-[#ece8f7]'
                      : 'w-full max-w-[68rem] rounded-[13px] border border-[#e6e2f2] dark:border-[#3a3049] bg-[#fcfbfe] dark:bg-[#251e35] px-[14px] py-[11px] leading-[1.56] text-[#1b1726] dark:text-[#ece8f7]'
                  } ${
                    isMessageContextTarget
                      ? 'ring-2 ring-red-400/45 dark:ring-red-500/45 transition-shadow'
                      : ''
                  }`}
                >
                  {hasInlineQa && assistantSegments ? (
                    <div className="space-y-3">
                      {assistantSegments.map((seg, sIdx) => {
                        if (seg.type === 'markdown') {
                          return (
                            <RichMessage
                              key={`${msg.id}_md_${sIdx}`}
                              content={seg.content}
                              variant="assistant"
                              webImages={webImagesByKey}
                              attachments={msg.attachments}
                              onZoomImage={setLightboxImage}
                            />
                          );
                        }
                        const item = seg.suggestion;
                        const isChecked = savedQuestionNormalized.has(
                          item.question.trim().toLowerCase()
                        );
                        const qaSample = `${item.question} ${item.answer}`;
                        const qaDir = detectDominantDirection(qaSample, 'ltr');
                        const isPersianQa = /[\u0600-\u06FF]/.test(qaSample);
                        return (
                          <div
                            key={`${msg.id}_qa_${sIdx}`}
                            dir={qaDir}
                            className={`rounded-xl border p-3.5 transition-colors space-y-2 ${
                              isChecked
                                ? 'bg-[#f2eefb] dark:bg-[#2e2440] border-[#d8cef0] dark:border-[#4c3a6b]'
                                : 'bg-[#fcfbfe] dark:bg-[#251e35] border-[#e6e2f2] dark:border-[#3a3049]'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0 flex-1 flex items-start gap-2.5 text-[15px] leading-relaxed">
                                {item.marker ? (
                                  <span className="shrink-0 min-w-[1.45rem] h-[1.45rem] px-1 mt-0.5 rounded-md bg-[#f2eefb] dark:bg-[#2e2440] border border-[#d8cef0] dark:border-[#4c3a6b] text-xs font-semibold tabular-nums text-[#4c2882] dark:text-[#c4b5fd] inline-flex items-center justify-center">
                                    {item.marker}
                                  </span>
                                ) : null}
                                <div
                                  dir="auto"
                                  className="bidi-plaintext flex-1 min-w-0 font-medium text-slate-900 dark:text-slate-100"
                                >
                                  <RichInlineText
                                    text={item.question}
                                    variant="assistant"
                                    parentDir={qaDir}
                                  />
                                </div>
                              </div>
                              <LaserCheck
                                checked={isChecked}
                                onCheckedChange={(next) => onToggleSuggestedQa(item, next)}
                                title="Check to add to your Questions list & EXAM flashcards"
                                ariaLabel={`Save question to list: ${item.question}`}
                              />
                            </div>

                            <div className="text-xs sm:text-[13.5px] text-slate-700 dark:text-slate-300 leading-relaxed ps-0.5">
                              <span className="font-semibold text-slate-700 dark:text-slate-300">
                                {isPersianQa ? 'پاسخ:' : 'Answer:'}{' '}
                              </span>
                              <div className="mt-1">
                                <RichMessage
                                  content={item.answer}
                                  variant="assistant"
                                  webImages={webImagesByKey}
                                  attachments={msg.attachments}
                                  onZoomImage={setLightboxImage}
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <RichMessage
                      content={msg.content}
                      variant={isUser ? 'user' : 'assistant'}
                      webImages={webImagesByKey}
                      attachments={msg.attachments}
                      onZoomImage={setLightboxImage}
                    />
                  )}

                  {/* Image & document attachments */}
                  {displayAttachments.length > 0 ? (
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {displayAttachments
                        .filter((a) => a.kind === 'image' && a.dataUrl)
                        .map((img) => {
                          const isAttTarget =
                            contextMenu?.target.kind === 'messageAttachment' &&
                            contextMenu.target.messageId === msg.id &&
                            contextMenu.target.attachmentId === img.id;
                          return brokenImageIds[img.id] ? (
                            <div
                              key={img.id}
                              onContextMenu={(e) =>
                                openChatContextMenu(e, {
                                  kind: 'messageAttachment',
                                  messageId: msg.id,
                                  attachmentId: img.id,
                                  attachmentKind: 'image',
                                  canDeleteOnlyAttachment: canDeleteSingleAtt,
                                })
                              }
                              className={`inline-flex items-center gap-2 px-3 py-2 rounded-lg border bg-white dark:bg-slate-900 text-xs text-slate-700 dark:text-slate-200 ${
                                isAttTarget
                                  ? 'border-red-400 ring-2 ring-red-400/45'
                                  : 'border-slate-200 dark:border-slate-700'
                              }`}
                            >
                              <ImageIcon className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
                              <span className="max-w-[14rem] truncate">{img.name}</span>
                            </div>
                          ) : (
                            <button
                              key={img.id}
                              type="button"
                              onClick={() =>
                                setLightboxImage({ src: img.dataUrl!, name: img.name })
                              }
                              onContextMenu={(e) =>
                                openChatContextMenu(e, {
                                  kind: 'messageAttachment',
                                  messageId: msg.id,
                                  attachmentId: img.id,
                                  attachmentKind: 'image',
                                  canDeleteOnlyAttachment: canDeleteSingleAtt,
                                })
                              }
                              aria-label={`Zoom image ${img.name}`}
                              className={`group relative rounded-lg overflow-hidden border bg-white dark:bg-slate-950 focus-visible:outline-2 focus-visible:outline-sky-500 ${
                                isAttTarget
                                  ? 'border-red-400 ring-2 ring-red-400/45'
                                  : 'border-slate-200 dark:border-slate-700'
                              }`}
                            >
                              <img
                                src={img.dataUrl}
                                alt={img.name}
                                referrerPolicy="no-referrer"
                                onError={() =>
                                  setBrokenImageIds((prev) => ({ ...prev, [img.id]: true }))
                                }
                                className="h-32 w-48 object-cover transition-transform duration-150 group-hover:scale-105"
                              />
                            </button>
                          );
                        })}
                      {displayAttachments
                        .filter((a) => a.kind === 'text' && a.textContent)
                        .map((docAtt) => {
                          const isDocTarget =
                            contextMenu?.target.kind === 'messageAttachment' &&
                            contextMenu.target.messageId === msg.id &&
                            contextMenu.target.attachmentId === docAtt.id;
                          return (
                            <button
                              key={docAtt.id}
                              type="button"
                              onClick={() =>
                                setPreviewTextDoc({
                                  name: docAtt.name,
                                  content: docAtt.textContent || '',
                                })
                              }
                              onContextMenu={(e) =>
                                openChatContextMenu(e, {
                                  kind: 'messageAttachment',
                                  messageId: msg.id,
                                  attachmentId: docAtt.id,
                                  attachmentKind: 'file',
                                  canDeleteOnlyAttachment: canDeleteSingleAtt,
                                })
                              }
                              aria-label={`Preview attached file ${docAtt.name}`}
                              className={`inline-flex items-center gap-2 px-3 py-2 rounded-lg border bg-white dark:bg-slate-900 hover:border-sky-300 dark:hover:border-sky-700 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors focus-visible:outline-2 focus-visible:outline-sky-500 ${
                                isDocTarget
                                  ? 'border-red-400 ring-2 ring-red-400/45'
                                  : 'border-slate-200 dark:border-slate-700'
                              }`}
                            >
                              <FileText className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
                              <span className="max-w-[15rem] truncate">{docAtt.name}</span>
                            </button>
                          );
                        })}
                    </div>
                  ) : null}

                </div>
              </div>
            );
          })}

          {/* Live streaming assistant reply — also hosts the pre-stream
              thinking sequence: Looking up the web… → Thinking… → text */}
          {streamingText !== null || isSearchingWeb ? (
            <div
              className={`${
                feedMessages.length === 0
                  ? ''
                  : !feedMessages[feedMessages.length - 1]?.memoryStage &&
                    feedMessages[feedMessages.length - 1]?.role === 'assistant'
                  ? 'mt-1.5'
                  : 'mt-3.5'
              } flex flex-col items-start`}
            >
              <div className="w-full max-w-[68rem] rounded-[13px] border border-[#e6e2f2] dark:border-[#3a3049] bg-[#fcfbfe] dark:bg-[#251e35] px-[14px] py-[11px] leading-[1.56] text-[#1b1726] dark:text-[#ece8f7]">
                {streamingText ? (
                  <RichMessage
                    content={streamingText}
                    variant="assistant"
                    webImages={webImagesByKey}
                    onZoomImage={setLightboxImage}
                  />
                ) : (
                  <div className="inline-flex items-center gap-2 text-sm text-slate-500 dark:text-slate-400">
                    <Loader2 className="w-4 h-4 animate-spin text-[#4c2882] dark:text-[#a78bfa]" />
                    <span>{isSearchingWeb ? 'Looking up the web…' : 'Thinking…'}</span>
                  </div>
                )}
              </div>
            </div>
          ) : null}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Drag-over indicator */}
        {isDraggingOver ? (
          <div className="absolute inset-4 z-30 rounded-xl border-2 border-dashed border-[#4c2882] bg-[#f2eefb]/90 dark:bg-[#2e2440]/90 flex items-center justify-center pointer-events-none">
            <p className="font-display text-base font-semibold text-[#4c2882] dark:text-[#c4b5fd]">
              Drop images, PDFs, Word (.docx), or text files to attach
            </p>
          </div>
        ) : null}

        {/* Persistent Prompt Bar: centered on first message, floats directly over the scroll feed once active */}
        <motion.footer
          layout="position"
          layoutDependency={isFirstMessageMode}
          transition={{
            layout: {
              duration: messages.length <= 1 ? 0.78 : 0.22,
              ease: [0.22, 1, 0.36, 1],
            },
          }}
          className={
            isFirstMessageMode
              ? 'pointer-events-none relative z-20 shrink-0 w-full px-[10px] pb-[9px] pt-0 flex flex-col select-none transition-[max-width,padding] duration-[780ms] ease-[cubic-bezier(0.22,1,0.36,1)]'
              : 'pointer-events-none absolute bottom-0 inset-x-0 z-20 w-full px-[10px] pb-[9px] flex flex-col select-none transition-[max-width,padding] duration-[780ms] ease-[cubic-bezier(0.22,1,0.36,1)]'
          }
        >
          {/* Jump-to-bottom button anchored independently above the composer footer so toggling it never shifts the text box */}
          <div className="mb-[6px] flex justify-start">
          <AnimatePresence>
            {!isFirstMessageMode && showJumpBottom ? (
              <motion.div
                key="jump-to-bottom-btn"
                initial={{ opacity: 0, y: 6, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 6, scale: 0.96 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="pointer-events-auto"
              >
                <button
                  type="button"
                  onClick={() => scrollToBottom('smooth')}
                  aria-label="Jump to bottom"
                  title="Jump to bottom"
                  className="talk-down-pill pointer-events-auto focus-visible:outline-2 focus-visible:outline-sky-600"
                >
                  <ArrowDown className="w-[11px] h-[11px]" />
                  Down
                </button>
              </motion.div>
            ) : null}
          </AnimatePresence>
          </div>
          {Boolean(fileProcessingStatus) || attachments.length > 0 ? (
            <div className="pointer-events-auto mb-[6px] w-full rounded-[9px] border border-[#e6e2f2] dark:border-[#3a3049] bg-[#fcfbfe] dark:bg-[#251e35] px-3 py-2 space-y-2 shadow-sm">
              {fileProcessingStatus ? (
                <div className="flex items-center gap-2 text-xs text-sky-700 dark:text-sky-300 font-medium">
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span>{fileProcessingStatus}</span>
                </div>
              ) : null}

              {attachments.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {attachments.map((att) =>
                    att.kind === 'image' && att.dataUrl ? (
                      <div
                        key={att.id}
                        onContextMenu={(e) =>
                          openChatContextMenu(e, {
                            kind: 'pendingAttachment',
                            attachmentId: att.id,
                            attachmentKind: 'image',
                          })
                        }
                        className="relative group rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden bg-slate-50 dark:bg-slate-800"
                      >
                        {brokenImageIds[att.id] ? (
                          <div className="h-14 px-2.5 flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-200 pr-7">
                            <ImageIcon className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
                            <span className="max-w-[9rem] truncate">{att.name}</span>
                          </div>
                        ) : (
                          <img
                            src={att.dataUrl}
                            alt={att.name}
                            title={att.name}
                            referrerPolicy="no-referrer"
                            onError={() =>
                              setBrokenImageIds((prev) => ({ ...prev, [att.id]: true }))
                            }
                            className="h-14 w-20 object-cover"
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => onRemoveAttachment(att.id)}
                          aria-label={`Remove ${att.name}`}
                          className="absolute top-1 right-1 h-5 w-5 rounded-full bg-slate-900/75 text-white inline-flex items-center justify-center hover:bg-slate-900"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ) : (
                      <div
                        key={att.id}
                        onContextMenu={(e) =>
                          openChatContextMenu(e, {
                            kind: 'pendingAttachment',
                            attachmentId: att.id,
                            attachmentKind: 'file',
                          })
                        }
                        className="relative group inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 pl-2.5 pr-7 py-2 text-xs text-slate-700 dark:text-slate-200"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setPreviewTextDoc({
                              name: att.name,
                              content: att.textContent || '',
                            })
                          }
                          aria-label={`Preview ${att.name}`}
                          className="inline-flex items-center gap-1.5 text-left hover:text-sky-700 dark:hover:text-sky-300"
                        >
                          <FileText className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
                          <span className="max-w-[12rem] truncate font-medium">{att.name}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onRemoveAttachment(att.id)}
                          aria-label={`Remove ${att.name}`}
                          className="absolute top-1/2 -translate-y-1/2 right-1.5 h-5 w-5 rounded-full bg-slate-200/80 dark:bg-slate-700 text-slate-700 dark:text-slate-200 inline-flex items-center justify-center hover:bg-slate-300 dark:hover:bg-slate-600"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    )
                  )}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="mb-[6px] w-full">
            <AnimatePresence initial={false}>
                {failedVoices.length > 0 && !isListening && !isFinalizingDictation ? (
                  <motion.div
                    key="integrated-failed-voices"
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                    className="overflow-hidden rounded-[9px] border border-amber-500/25 dark:border-amber-400/20 bg-amber-50/70 dark:bg-amber-500/[0.06]"
                  >
                    <div className="divide-y divide-amber-500/10 dark:divide-amber-400/10">
                      {failedVoices.map((voice) => {
                        const isRetryingThis = retryingVoiceId === voice.id;
                        const durationText =
                          voice.totalDurationMs > 0
                            ? formatVoiceDurationShort(voice.totalDurationMs)
                            : '';
                        return (
                          <div
                            key={voice.id}
                            onContextMenu={(e) =>
                              openChatContextMenu(e, {
                                kind: 'failedVoice',
                                voiceId: voice.id,
                              })
                            }
                            className="flex items-center justify-between gap-3 pl-[14px] pr-2 py-1.5"
                          >
                            <div className="min-w-0 flex-1 flex items-center gap-2">
                              <Mic className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                              <div className="min-w-0 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                                <span className="text-xs font-medium text-slate-800 dark:text-slate-100 whitespace-nowrap tabular-nums">
                                  Voice not sent{durationText ? ` · ${durationText}` : ''}
                                </span>
                                {voice.lastError ? (
                                  <span
                                    title={voice.lastError}
                                    className="text-[11.5px] text-amber-700/90 dark:text-amber-300/80 truncate max-w-[28rem]"
                                  >
                                    {voice.lastError}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => void handleResendVoice(voice)}
                                disabled={Boolean(retryingVoiceId) || isListening || isStreaming}
                                className="h-7 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-55 transition-colors cursor-pointer whitespace-nowrap"
                              >
                                {isRetryingThis ? (
                                  <>
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                    <span>
                                      {retryingProgress?.voiceId === voice.id &&
                                      retryingProgress.total > 1
                                        ? `Sending ${retryingProgress.current}/${retryingProgress.total}…`
                                        : 'Sending…'}
                                    </span>
                                  </>
                                ) : (
                                  <>
                                    <RotateCw className="w-3 h-3" />
                                    <span>Resend voice</span>
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDiscardFailedVoice(voice.id)}
                                disabled={isRetryingThis}
                                aria-label="Discard failed voice"
                                title="Discard saved voice"
                                className="h-7 w-7 rounded-lg hover:bg-amber-500/15 text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 inline-flex items-center justify-center disabled:opacity-40 transition-colors"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </motion.div>
                ) : null}
              </AnimatePresence>
          </div>

          <div className="flex items-end gap-[7px]">
              <form
                data-testid="chat-dictation-box"
                data-listening={isLiveDictating ? 'true' : 'false'}
                data-finalizing={isFinalizingDictation ? 'true' : 'false'}
                onSubmit={(e) => {
                  e.preventDefault();
                  void submitMessage();
                }}
                className={`dictation-box chat-island pointer-events-auto relative z-[3] min-h-[42px] flex-1 ${
                  isLiveDictating ? 'is-listening' : ''
                }`}
              >
                <div
                  className={`flex h-full items-center pl-4 pr-3 transition-opacity duration-300 ease-out ${
                    composerNotice ? 'opacity-0' : 'opacity-100'
                  }`}
                >
              <div
                ref={composerRowRef}
                data-multiline={isComposerMultiLine ? 'true' : 'false'}
                className="relative w-full min-w-0 flex-1 py-0"
              >
                <div
                  ref={composerMirrorRef}
                  aria-hidden="true"
                  dir="auto"
                  className="bidi-plaintext pointer-events-none invisible absolute top-0 left-0 -z-10 whitespace-pre-wrap text-[14.5px] leading-[20px] font-[450] p-0 border-0"
                />

                <div className="relative w-full min-w-0">
                  <LiveTranscriptBox
                    editor={liveEditor}
                    status={liveStatus}
                    isFocused={isComposerFocused}
                    maxHeightPx={composerMaxH}
                    placeholder={
                      isLiveDictating
                        ? 'Listening...'
                        : webSearchArmed
                          ? 'Ask something new from the web...'
                          : 'Ask a question...'
                    }
                    textareaRef={liveTextareaRef}
                    onFocus={handleComposerFocus}
                    onBlur={handleComposerBlur}
                    onChange={handleManualChange}
                    onSelectionChange={handleSelectionChange}
                    onKeyDown={handleComposerKeyDown}
                    onPaste={handlePaste}
                  />
                </div>

                <div
                  ref={composerControlsRef}
                  className="absolute bottom-[2px] right-1.5 z-[2] flex items-center gap-1.5"
                />
              </div>
                </div>
                <AnimatePresence>
                  {composerNotice ? (
                    <motion.button
                      key="composer-notice"
                      type="button"
                      role="alert"
                      aria-live="assertive"
                      data-testid="composer-error-notice"
                      title={composerNotice}
                      onClick={dismissComposerNotice}
                      initial={{ opacity: 0, y: 4, filter: 'blur(3px)' }}
                      animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                      exit={{ opacity: 0, y: -4, filter: 'blur(3px)' }}
                      transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1], delay: 0.06 }}
                      className="bidi-plaintext absolute inset-0 z-[6] flex w-full cursor-text items-center px-4 text-left"
                    >
                      <span className="line-clamp-2 text-[12.5px] font-medium leading-snug text-red-600 sm:text-[13px] dark:text-red-400">
                        {composerNotice}
                      </span>
                    </motion.button>
                  ) : null}
                </AnimatePresence>
              </form>
              <OpalMicButton
                active={isLiveDictating}
                onPress={handleMicPress}
              />
          </div>
        </motion.footer>

        {/* Bottom balance spacer keeps empty-chat position anchored so box grows upward from top */}
        <div
          aria-hidden="true"
          className={
            isFirstMessageMode
              ? 'shrink-0 h-[clamp(16px,28dvh,260px)] pointer-events-none'
              : 'h-0 overflow-hidden pointer-events-none'
          }
        />

        {/* Image Zoom Lightbox */}
        {lightboxImage ? (
          <div
            className="fixed inset-0 z-50 bg-slate-950/80 flex items-center justify-center p-6"
            onClick={() => setLightboxImage(null)}
          >
            <div
              className="relative max-w-6xl max-h-[90vh] flex flex-col items-center gap-3"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                aria-label="Close image zoom"
                className="self-end h-9 px-3 rounded-lg bg-slate-900/90 text-white text-xs font-medium inline-flex items-center gap-1.5 hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
                <span>Close</span>
              </button>
              <img
                src={lightboxImage.src}
                alt={lightboxImage.name}
                referrerPolicy="no-referrer"
                className="max-w-full max-h-[80vh] rounded-xl bg-white object-contain shadow-2xl"
              />
              <div className="text-xs text-slate-300">{lightboxImage.name}</div>
            </div>
          </div>
        ) : null}
        {/* Text Document Preview Modal */}
        {previewTextDoc ? (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Preview ${previewTextDoc.name}`}
            className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-6"
            onClick={() => setPreviewTextDoc(null)}
          >
            <div
              className="relative w-full max-w-2xl max-h-[82vh] rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <FileText className="w-4 h-4 text-sky-600 dark:text-sky-400 shrink-0" />
                  <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                    {previewTextDoc.name}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewTextDoc(null)}
                  aria-label="Close file preview"
                  className="h-7 w-7 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center justify-center shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <pre className="doc-scroll flex-1 min-h-0 overflow-y-auto p-4 text-xs leading-relaxed text-slate-800 dark:text-slate-200 whitespace-pre-wrap break-words font-mono">
                {previewTextDoc.content}
              </pre>
            </div>
          </div>
        ) : null}
        {/* Right-Click Context Menu Popup */}
        {contextMenu && typeof document !== 'undefined'
          ? createPortal(
              <div
                ref={contextMenuRef}
                role="menu"
                aria-label="Chat item actions"
                onContextMenu={(e) => e.preventDefault()}
                style={{
                  left: `${
                    contextMenuCoords?.left ??
                    clampContextMenuPosition(
                      contextMenu.clientX,
                      contextMenu.clientY,
                      156,
                      44,
                      typeof window !== 'undefined' ? window.innerWidth : 1200,
                      typeof window !== 'undefined' ? window.innerHeight : 800
                    ).left
                  }px`,
                  top: `${
                    contextMenuCoords?.top ??
                    clampContextMenuPosition(
                      contextMenu.clientX,
                      contextMenu.clientY,
                      156,
                      44,
                      typeof window !== 'undefined' ? window.innerWidth : 1200,
                      typeof window !== 'undefined' ? window.innerHeight : 800
                    ).top
                  }px`,
                }}
                className="fixed z-[75] min-w-[7.25rem] rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 shadow-lg p-1 flex flex-col gap-0.5 select-none"
              >
                {contextMenu.target.kind === 'message' ? (
                  contextMenuView === 'models' && canRetryContextMessage ? (
                    <>
                      <div className="flex items-center gap-1.5 px-1 pb-0.5">
                        <button
                          type="button"
                          role="menuitem"
                          aria-label="Back to message actions"
                          onClick={() => setContextMenuView('actions')}
                          className="h-5 w-5 rounded-md text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center justify-center transition-colors cursor-pointer"
                        >
                          <ChevronLeft className="w-3.5 h-3.5" />
                        </button>
                        <span className="text-[10px] font-bold uppercase tracking-[0.03em] text-slate-500 dark:text-slate-400">
                          Retry with
                        </span>
                      </div>
                      {RETRY_MODEL_OPTIONS.map(({ value, label }) => {
                        const selected = value === currentModel;
                        return (
                          <button
                            key={value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            onClick={() => {
                              const targetMsgId =
                                contextMenu.target.kind === 'message'
                                  ? contextMenu.target.messageId
                                  : null;
                              setContextMenu(null);
                              setContextMenuView('actions');
                              if (targetMsgId) {
                                void onRetryMessage(targetMsgId, value);
                              }
                            }}
                            className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                          >
                            <Sparkles className="w-3.5 h-3.5 shrink-0 text-[#4c2882] dark:text-[#a78bfa]" />
                            <span className="flex-1 text-left">{label}</span>
                            {selected ? (
                              <Check className="w-3.5 h-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                            ) : null}
                          </button>
                        );
                      })}
                    </>
                  ) : (
                    <>
                      {contextMenu.target.selectedText ? (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const txt = contextMenu.target.kind === 'message'
                              ? contextMenu.target.selectedText
                              : '';
                            if (txt) {
                              void navigator.clipboard?.writeText(txt).catch(() => {});
                            }
                            setContextMenu(null);
                          }}
                          className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-2 transition-colors cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                          <span>Copy</span>
                        </button>
                      ) : null}
                      {canRetryContextMessage ? (
                        <>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              const targetMsgId =
                                contextMenu.target.kind === 'message'
                                  ? contextMenu.target.messageId
                                  : null;
                              setContextMenu(null);
                              if (targetMsgId) {
                                void onRetryMessage(targetMsgId);
                              }
                            }}
                            className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                          >
                            <RotateCw className="w-3.5 h-3.5 shrink-0 text-[#4c2882] dark:text-[#a78bfa]" />
                            <span>Retry</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => setContextMenuView('models')}
                            className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                          >
                            <Sparkles className="w-3.5 h-3.5 shrink-0 text-[#4c2882] dark:text-[#a78bfa]" />
                            <span>Retry with another model</span>
                          </button>
                          <div className="my-0.5 border-t border-slate-200 dark:border-slate-700" />
                        </>
                      ) : null}
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const targetMsgId =
                            contextMenu.target.kind === 'message'
                              ? contextMenu.target.messageId
                              : null;
                          setContextMenu(null);
                          if (targetMsgId) {
                            void onDeleteMessage(targetMsgId);
                          }
                        }}
                        className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 inline-flex items-center gap-2 transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        <span>Delete</span>
                      </button>
                    </>
                  )
                ) : contextMenu.target.kind === 'messageAttachment' ? (
                  <>
                    {contextMenu.target.canDeleteOnlyAttachment ? (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const tgt = contextMenu.target;
                            setContextMenu(null);
                            if (tgt.kind === 'messageAttachment') {
                              void onDeleteMessageAttachment(
                                tgt.messageId,
                                tgt.attachmentId
                              );
                            }
                          }}
                          className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <Trash2 className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            Delete{' '}
                            {contextMenu.target.attachmentKind === 'image'
                              ? 'image'
                              : 'file'}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const tgt = contextMenu.target;
                            setContextMenu(null);
                            if (tgt.kind === 'messageAttachment') {
                              void onDeleteMessage(tgt.messageId);
                            }
                          }}
                          className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <Trash2 className="w-3.5 h-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
                          <span>Delete message</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const tgt = contextMenu.target;
                          setContextMenu(null);
                          if (tgt.kind === 'messageAttachment') {
                            void onDeleteMessageAttachment(
                              tgt.messageId,
                              tgt.attachmentId
                            );
                          }
                        }}
                        className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        <span>Delete</span>
                      </button>
                    )}
                  </>
                ) : contextMenu.target.kind === 'pendingAttachment' ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const tgt = contextMenu.target;
                      setContextMenu(null);
                      if (tgt.kind === 'pendingAttachment') {
                        onRemoveAttachment(tgt.attachmentId);
                      }
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                    <span>Delete</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const tgt = contextMenu.target;
                      setContextMenu(null);
                      if (tgt.kind === 'failedVoice') {
                        void handleDiscardFailedVoice(tgt.voiceId);
                      }
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5 shrink-0" />
                    <span>Delete</span>
                  </button>
                )}
              </div>,
              document.body
            )
          : null}
      </div>
    </MotionConfig>
  );
}


