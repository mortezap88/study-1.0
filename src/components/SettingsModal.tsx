import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Loader2, Square, Upload, Volume2, X } from 'lucide-react';
import { talkApi } from '../api/talkClient';
import type { GeminiModel, LiveSttModel, ThinkingLevel, TtsVoice } from '../types/talk';
import { base64ToUint8Array, pcm16BytesToFloat32 } from '../utils/audioMath';

interface SettingsModalProps {
  isOpen: boolean;
  currentGeminiModel: GeminiModel;
  currentTextbookModel: GeminiModel;
  currentFullscreen: boolean;
  currentHideUserMessages: boolean;
  currentThinkingLevel: ThinkingLevel;
  currentTtsVoice: TtsVoice;
  currentTtsEnabled: boolean;
  currentLiveSttModel: LiveSttModel;
  isFirebaseConnected: boolean;
  userDisplayName?: string | null;
  userEmail?: string | null;
  onSignInWithGoogle: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onSave: (
    geminiModel: GeminiModel,
    ttsVoice: TtsVoice,
    ttsEnabled: boolean,
    liveSttModel: LiveSttModel,
    textbookModel: GeminiModel,
    fullscreen: boolean,
    hideUserMessages: boolean
  ) => void;
  onClose: () => void;
}

const GEMINI_MODEL_OPTIONS: Array<{
  value: GeminiModel;
  label: string;
  description: string;
}> = [
  {
    value: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    description: 'Default · balanced reasoning, supports Extra High thinking',
  },
  {
    value: 'gemini-4-helium',
    label: 'Gemini 4 Helium',
    description: 'Gemini 4 · supports Extra High thinking',
  },
  {
    value: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash Lite',
    description: 'Lightweight & low-latency for fast chat and memory updates',
  },
  {
    value: 'muse-ember-1.1-free',
    label: 'Muse Ember 1.1',
    description: 'OpenRouter · all thinking levels (off = low effort)',
  },
];

const TTS_VOICE_OPTIONS: Array<{
  value: TtsVoice;
  label: string;
  description: string;
}> = [
  {
    value: 'Zephyr',
    label: 'Zephyr',
    description: 'Bright, balanced & clear (Default)',
  },
  {
    value: 'Kore',
    label: 'Kore',
    description: 'Warm, calm & articulate',
  },
  {
    value: 'Puck',
    label: 'Puck',
    description: 'Upbeat, lively & expressive',
  },
  {
    value: 'Charon',
    label: 'Charon',
    description: 'Deep, steady & informative',
  },
  {
    value: 'Fenrir',
    label: 'Fenrir',
    description: 'Bold, resonant & energetic',
  },
];

const LIVE_STT_OPTIONS: Array<{
  value: LiveSttModel;
  label: string;
  description: string;
}> = [
  {
    value: 'gemini-transcribe-live-1',
    label: 'Gemini Transcribe Live 1',
    description: 'Newest · streaming live transcription · 2s silence ends a turn',
  },
  {
    value: 'gemini-3.5-transcribe-live',
    label: 'Gemini 3.5 Transcribe Live',
    description: 'Previous generation · streaming live transcription',
  },
];

export function SettingsModal({
  isOpen,
  currentGeminiModel,
  currentTextbookModel,
  currentFullscreen,
  currentHideUserMessages,
  currentThinkingLevel,
  currentTtsVoice,
  currentTtsEnabled,
  currentLiveSttModel,
  isFirebaseConnected,
  userDisplayName,
  userEmail,
  onSignInWithGoogle,
  onSignOut,
  onSave,
  onClose,
}: SettingsModalProps) {
  const [draftGeminiModel, setDraftGeminiModel] = useState<GeminiModel>(currentGeminiModel);
  const [draftTextbookModel, setDraftTextbookModel] = useState<GeminiModel>(currentTextbookModel);
  const [draftFullscreen, setDraftFullscreen] = useState<boolean>(currentFullscreen);
  const [draftHideUserMessages, setDraftHideUserMessages] = useState<boolean>(currentHideUserMessages);
  const [draftTtsVoice, setDraftTtsVoice] = useState<TtsVoice>(currentTtsVoice);
  const [draftTtsEnabled, setDraftTtsEnabled] = useState<boolean>(currentTtsEnabled);
  const [draftLiveSttModel, setDraftLiveSttModel] = useState<LiveSttModel>(currentLiveSttModel);
  const [previewingVoice, setPreviewingVoice] = useState<TtsVoice | null>(null);
  const [loadingPreviewVoice, setLoadingPreviewVoice] = useState<TtsVoice | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [backupStatus, setBackupStatus] = useState<string | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const importFileRef = useRef<HTMLInputElement | null>(null);

  const previewGenRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewAudioCtxRef = useRef<AudioContext | null>(null);
  const previewSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());

  const stopVoicePreview = useCallback(() => {
    previewGenRef.current += 1;
    if (previewAbortRef.current) {
      previewAbortRef.current.abort();
      previewAbortRef.current = null;
    }
    for (const source of previewSourcesRef.current) {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        // ignore stopped source
      }
    }
    previewSourcesRef.current.clear();
    setPreviewingVoice(null);
    setLoadingPreviewVoice(null);
  }, []);

  useEffect(() => {
    if (isOpen) {
      setDraftGeminiModel(currentGeminiModel);
      setDraftTextbookModel(currentTextbookModel);
      setDraftFullscreen(currentFullscreen);
      setDraftHideUserMessages(currentHideUserMessages);
      setDraftTtsVoice(currentTtsVoice);
      setDraftTtsEnabled(currentTtsEnabled);
      setDraftLiveSttModel(currentLiveSttModel);
      setPreviewError(null);
    } else {
      stopVoicePreview();
    }
  }, [isOpen, currentGeminiModel, currentTextbookModel, currentFullscreen, currentHideUserMessages, currentTtsVoice, currentTtsEnabled, currentLiveSttModel, stopVoicePreview]);

  useEffect(() => {
    return () => {
      stopVoicePreview();
      if (previewAudioCtxRef.current) {
        void previewAudioCtxRef.current.close().catch(() => {});
        previewAudioCtxRef.current = null;
      }
    };
  }, [stopVoicePreview]);

  const handleClose = useCallback(() => {
    stopVoicePreview();
    onClose();
  }, [onClose, stopVoicePreview]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, handleClose]);

  // Auto-save: every change persists immediately (no Save button needed).
  const persistDraft = useCallback(
    (
      overrides: Partial<{
        geminiModel: GeminiModel;
        textbookModel: GeminiModel;
        ttsVoice: TtsVoice;
        ttsEnabled: boolean;
        liveSttModel: LiveSttModel;
        fullscreen: boolean;
        hideUserMessages: boolean;
      }>
    ) => {
      onSave(
        overrides.geminiModel ?? draftGeminiModel,
        overrides.ttsVoice ?? draftTtsVoice,
        overrides.ttsEnabled ?? draftTtsEnabled,
        overrides.liveSttModel ?? draftLiveSttModel,
        overrides.textbookModel ?? draftTextbookModel,
        overrides.fullscreen ?? draftFullscreen,
        overrides.hideUserMessages ?? draftHideUserMessages
      );
    },
    [draftGeminiModel, draftTextbookModel, draftTtsVoice, draftTtsEnabled, draftLiveSttModel, draftFullscreen, draftHideUserMessages, onSave]
  );

  const handlePreviewVoice = async (voice: TtsVoice) => {
    if (previewingVoice === voice || loadingPreviewVoice === voice) {
      stopVoicePreview();
      return;
    }

    stopVoicePreview();
    setPreviewError(null);
    const playGen = previewGenRef.current;
    const controller = new AbortController();
    previewAbortRef.current = controller;
    setLoadingPreviewVoice(voice);

    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!previewAudioCtxRef.current) {
        previewAudioCtxRef.current = new AudioCtx({ sampleRate: 24000 });
      }
      const ctx = previewAudioCtxRef.current;
      if (ctx.state === 'suspended') {
        await ctx.resume().catch(() => {});
      }

      const res = await fetch('/api/tts/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: `Hi, I am ${voice}, ready to help you study.`,
          voiceName: voice,
        }),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error('Voice preview unavailable.');
      }

      if (playGen !== previewGenRef.current) return;
      setLoadingPreviewVoice(null);
      setPreviewingVoice(voice);

      let nextStartAt = ctx.currentTime + 0.03;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const schedulePcmBase64 = (base64Audio: string) => {
        if (playGen !== previewGenRef.current) return;
        const bytes = base64ToUint8Array(base64Audio);
        const samples = pcm16BytesToFloat32(bytes);
        if (samples.length === 0) return;

        const audioBuffer = ctx.createBuffer(1, samples.length, 24000);
        audioBuffer.getChannelData(0).set(samples);

        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(ctx.destination);

        const startAt = Math.max(ctx.currentTime + 0.02, nextStartAt);
        nextStartAt = startAt + audioBuffer.duration;
        previewSourcesRef.current.add(source);
        source.onended = () => {
          previewSourcesRef.current.delete(source);
          try {
            source.disconnect();
          } catch {
            // ignore
          }
        };
        source.start(startAt);
      };

      while (playGen === previewGenRef.current) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as { audio?: string; error?: string };
            if (parsed.error) throw new Error(parsed.error);
            if (parsed.audio) schedulePcmBase64(parsed.audio);
          } catch (lineErr) {
            if (lineErr instanceof SyntaxError) continue;
            throw lineErr;
          }
        }
      }

      if (buffer.trim() && playGen === previewGenRef.current) {
        try {
          const parsed = JSON.parse(buffer.trim()) as { audio?: string };
          if (parsed.audio) schedulePcmBase64(parsed.audio);
        } catch {
          // ignore
        }
      }

      while (playGen === previewGenRef.current) {
        const remainingMs = (nextStartAt - ctx.currentTime) * 1000;
        if (remainingMs <= 20 && previewSourcesRef.current.size === 0) {
          break;
        }
        await new Promise((resolve) =>
          window.setTimeout(resolve, Math.min(180, Math.max(30, remainingMs)))
        );
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError' && playGen === previewGenRef.current) {
        setPreviewError((err as Error)?.message || 'Voice preview failed.');
      }
    } finally {
      if (previewAbortRef.current === controller) {
        previewAbortRef.current = null;
      }
      if (playGen === previewGenRef.current) {
        setLoadingPreviewVoice(null);
        setPreviewingVoice(null);
      }
    }
  };

  const handleExportWorkspace = async () => {
    setBackupBusy(true);
    setBackupStatus(null);
    try {
      const workspace = await talkApi.exportWorkspace();
      const stamp = new Date().toISOString().slice(0, 10);
      const filename = `talk-workspace-${stamp}.json`;
      const json = JSON.stringify(workspace, null, 2);
      const saveExportFile = window.desktopWindow?.saveExportFile;
      if (typeof saveExportFile === 'function') {
        // Electron: main-process save dialog + direct write (renderer blob
        // downloads are blocked by Controlled Folder Access on this machine).
        const res = await saveExportFile(filename, json);
        if (res?.saved && res.path) {
          setBackupStatus(`Exported ${workspace.chats.length} chat(s) to ${res.path}.`);
        } else if (res?.canceled) {
          setBackupStatus('Export canceled.');
        } else {
          setBackupStatus(
            `Export failed: ${res?.error || 'file was not saved.'} Pick a folder on D: — Windows blocks this app from writing to C:\\Users folders unless it is allowed in Windows Security ransomware settings.`
          );
        }
      } else {
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        setBackupStatus(`Exported ${workspace.chats.length} chat(s) to ${filename}.`);
      }
    } catch (err) {
      setBackupStatus(`Export failed: ${(err as Error)?.message || 'unknown error'}`);
    } finally {
      setBackupBusy(false);
    }
  };

  const handleImportFile = async (file: File) => {
    if (!window.confirm('Import this backup? It replaces ALL current local chats, notes, textbook, questions, and memory in this app.')) {
      return;
    }
    setBackupBusy(true);
    setBackupStatus(null);
    try {
      const raw: unknown = JSON.parse(await file.text());
      await talkApi.importWorkspace(raw);
      setBackupStatus('Import complete. Reloading…');
      window.setTimeout(() => window.location.reload(), 400);
    } catch (err) {
      setBackupStatus(`Import failed: ${(err as Error)?.message || 'invalid backup file'}`);
      setBackupBusy(false);
    }
  };

  if (!isOpen) return null;

  const activeModelSummary = draftTtsEnabled
    ? `${draftGeminiModel} (chat & memory) + ${draftLiveSttModel} (STT) + gemini-3.8-flash-lite-tts (${draftTtsVoice})`
    : `${draftGeminiModel} (chat & memory) + ${draftLiveSttModel} (STT) + TTS disabled`;
  const showXhighNotice =
    (currentThinkingLevel === 'xhigh' &&
      draftGeminiModel !== 'gemini-4-hydrogen' &&
      draftGeminiModel !== 'gemini-4-helium' &&
      draftGeminiModel !== 'muse-ember-1.1-free') ||
    (currentThinkingLevel === 'max' && draftGeminiModel !== 'muse-ember-1.1-free');

  return (
    <div
      className="fixed inset-0 z-40"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        onClick={(e) => e.stopPropagation()}
        className="absolute left-[34px] top-2 flex max-h-[calc(100%-8px)] w-[318px] flex-col overflow-hidden rounded-[13px] border border-[#cbc7e2] dark:border-[#3a3049] bg-white dark:bg-[#241d33] shadow-[0_12px_34px_rgba(48,28,86,0.16)]"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-[#ede9f6] dark:border-[#3a3049] px-2.5 py-2">
          <h2 id="settings-modal-title" className="px-0.5 text-[10.5px] font-bold uppercase tracking-[0.03em] text-[#655f7a] dark:text-[#a79fc0]">
            Settings
          </h2>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close Settings"
            className="inline-flex h-[27px] w-[27px] items-center justify-center rounded-[8px] text-[#655f7a] dark:text-[#a79fc0] hover:bg-[#f5f2fb] dark:hover:bg-[#2a2138]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-4 overflow-y-auto no-scrollbar p-2.5">
          <div>
            <div className="mb-2 px-0.5 text-[10.5px] font-bold uppercase tracking-[0.03em] text-[#655f7a] dark:text-[#a79fc0]">
              Text models (TTT)
            </div>
            <div
              role="radiogroup"
              aria-label="Gemini Model"
              className="space-y-1.5"
            >
              {GEMINI_MODEL_OPTIONS.map(({ value, label, description }) => {
                const selected = draftGeminiModel === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      setDraftGeminiModel(value);
                      persistDraft({ geminiModel: value });
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-[9px] border px-[9px] py-[7px] text-left transition-colors ${
                      selected
                        ? 'border-[#4c2882] bg-[#f2eefb] dark:border-[#7c5cbf] dark:bg-[#2e2440]'
                        : 'border-[#e6e2f2] dark:border-[#3a3049] bg-[#fcfbfe] dark:bg-[#251e35] hover:border-[#cfc6ea] hover:bg-[#f6f3fc] dark:hover:bg-[#2a2138]'
                    }`}
                  >
                    <span className="flex min-w-0 flex-col gap-[1px]">
                      <span className="text-xs font-semibold text-[#1b1726] dark:text-[#ece8f7]">
                        {label}
                      </span>
                      <span className="text-[10.5px] text-[#655f7a] dark:text-[#a79fc0]">
                        {description}
                      </span>
                    </span>
                    <span className={`set-dot ${selected ? 'set-dot-on' : ''}`} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
            {showXhighNotice && (
              <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
                {currentThinkingLevel === 'max'
                  ? 'Max thinking is only available with Muse Ember 1.1 — higher levels adjust down for this model.'
                  : 'Extra High thinking automatically adjusts to High when using this model.'}
              </p>
            )}
            <p className="mt-2.5 text-xs text-slate-500 dark:text-slate-400 font-mono">
              {activeModelSummary}
            </p>
          </div>

          <div className="h-px bg-slate-200 dark:bg-slate-800" />

          <div>
            <div className="mb-2 px-0.5 text-[10.5px] font-bold uppercase tracking-[0.03em] text-[#655f7a] dark:text-[#a79fc0]">
              Textbook input analysis
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-2">
              Model used when importing pages, URLs and files into the textbook.
              Always runs at high thinking, for every model.
            </p>
            <div
              role="radiogroup"
              aria-label="Textbook analysis model"
              className="space-y-1.5"
            >
              {GEMINI_MODEL_OPTIONS.map(({ value, label, description }) => {
                const selected = draftTextbookModel === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      setDraftTextbookModel(value);
                      persistDraft({ textbookModel: value });
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-[9px] border px-[9px] py-[7px] text-left transition-colors ${
                      selected
                        ? 'border-[#4c2882] bg-[#f2eefb] dark:border-[#7c5cbf] dark:bg-[#2e2440]'
                        : 'border-[#e6e2f2] dark:border-[#3a3049] bg-[#fcfbfe] dark:bg-[#251e35] hover:border-[#cfc6ea] hover:bg-[#f6f3fc] dark:hover:bg-[#2a2138]'
                    }`}
                  >
                    <span className="flex min-w-0 flex-col gap-[1px]">
                      <span className="text-xs font-semibold text-[#1b1726] dark:text-[#ece8f7]">
                        {label}
                      </span>
                      <span className="text-[10.5px] text-[#655f7a] dark:text-[#a79fc0]">
                        {description}
                      </span>
                    </span>
                    <span className={`set-dot ${selected ? 'set-dot-on' : ''}`} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="h-px bg-slate-200 dark:bg-slate-800" />

          <div>
            <div className="mb-2 px-0.5 text-[10.5px] font-bold uppercase tracking-[0.03em] text-[#655f7a] dark:text-[#a79fc0]">
              Display
            </div>
            <div className="flex items-center justify-between gap-2 rounded-[9px] border border-[#e6e2f2] dark:border-[#3a3049] bg-[#fcfbfe] dark:bg-[#251e35] px-[9px] py-[7px]">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[#1b1726] dark:text-[#ece8f7]">Fullscreen app</div>
                <div className="text-[10.5px] text-[#655f7a] dark:text-[#a79fc0]">
                  Fill the whole screen, including the bottom dock. F11 toggles too.
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={draftFullscreen}
                aria-label="Fullscreen app"
                onClick={() => {
                  const next = !draftFullscreen;
                  setDraftFullscreen(next);
                  persistDraft({ fullscreen: next });
                }}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[#4c2882] cursor-pointer ${
                  draftFullscreen ? 'bg-[#4c2882] dark:bg-[#6d28d9]' : 'bg-slate-300 dark:bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                    draftFullscreen ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2 rounded-[9px] border border-[#e6e2f2] dark:border-[#3a3049] bg-[#fcfbfe] dark:bg-[#251e35] px-[9px] py-[7px]">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[#1b1726] dark:text-[#ece8f7]">Hide my messages</div>
                <div className="text-[10.5px] text-[#655f7a] dark:text-[#a79fc0]">
                  Show only replies. Your side still counts as context for every answer.
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={draftHideUserMessages}
                aria-label="Hide my messages"
                onClick={() => {
                  const next = !draftHideUserMessages;
                  setDraftHideUserMessages(next);
                  persistDraft({ hideUserMessages: next });
                }}
                className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-[#4c2882] cursor-pointer ${
                  draftHideUserMessages ? 'bg-[#4c2882] dark:bg-[#6d28d9]' : 'bg-slate-300 dark:bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                    draftHideUserMessages ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>

          <div>
            <div className="mb-2 px-0.5 text-[10.5px] font-bold uppercase tracking-[0.03em] text-[#655f7a] dark:text-[#a79fc0]">
              Speech-to-text (STT)
            </div>
            <div
              role="radiogroup"
              aria-label="Live speech-to-text model"
              className="space-y-1.5"
            >
              {LIVE_STT_OPTIONS.map(({ value, label, description }) => {
                const selected = draftLiveSttModel === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      setDraftLiveSttModel(value);
                      persistDraft({ liveSttModel: value });
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-[9px] border px-[9px] py-[7px] text-left transition-colors ${
                      selected
                        ? 'border-[#4c2882] bg-[#f2eefb] dark:border-[#7c5cbf] dark:bg-[#2e2440]'
                        : 'border-[#e6e2f2] dark:border-[#3a3049] bg-[#fcfbfe] dark:bg-[#251e35] hover:border-[#cfc6ea] hover:bg-[#f6f3fc] dark:hover:bg-[#2a2138]'
                    }`}
                  >
                    <span className="flex min-w-0 flex-col gap-[1px]">
                      <span className="text-xs font-semibold text-[#1b1726] dark:text-[#ece8f7]">
                        {label}
                      </span>
                      <span className="text-[10.5px] text-[#655f7a] dark:text-[#a79fc0]">
                        {description}
                      </span>
                    </span>
                    <span className={`set-dot ${selected ? 'set-dot-on' : ''}`} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>

          <div className="h-px bg-slate-200 dark:bg-slate-800" />

          <div>
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <div>
                <div className="px-0.5 text-[10.5px] font-bold uppercase tracking-[0.03em] text-[#655f7a] dark:text-[#a79fc0]">
                  Text-to-speech (TTS)
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {draftTtsEnabled
                    ? 'Speaks replies aloud in live voice mode (Listen → Think → Speak)'
                    : 'TTS disabled — live voice mode cycles strictly between Listening and Thinking'}
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={draftTtsEnabled}
                aria-label="Enable spoken TTS replies"
                onClick={() => {
                  const next = !draftTtsEnabled;
                  setDraftTtsEnabled(next);
                  persistDraft({ ttsEnabled: next });
                  if (!next) stopVoicePreview();
                }}
                className={`relative shrink-0 inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 cursor-pointer ${
                  draftTtsEnabled ? 'bg-[#4c2882] dark:bg-[#6d28d9]' : 'bg-slate-300 dark:bg-slate-700'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                    draftTtsEnabled ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
            <div
              role="radiogroup"
              aria-label="Tutor speaking voice"
              className={`space-y-1.5 transition-opacity ${draftTtsEnabled ? '' : 'opacity-55'}`}
            >
              {TTS_VOICE_OPTIONS.map(({ value, label, description }) => {
                const selected = draftTtsVoice === value;
                const isLoadingPreview = loadingPreviewVoice === value;
                const isPlayingPreview = previewingVoice === value;
                return (
                  <div
                    key={value}
                    role="radio"
                    aria-checked={selected}
                    tabIndex={0}
                    onClick={() => {
                      setDraftTtsVoice(value);
                      persistDraft({ ttsVoice: value });
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setDraftTtsVoice(value);
                        persistDraft({ ttsVoice: value });
                      }
                    }}
                    className={`w-full flex items-center justify-between gap-3 px-3 py-2 rounded-lg border transition-colors cursor-pointer ${
                      selected
                        ? 'border-[#4c2882] bg-[#f2eefb] dark:border-[#7c5cbf] dark:bg-[#2e2440]'
                        : 'border-[#e6e2f2] dark:border-[#3a3049] bg-[#fcfbfe] dark:bg-[#251e35] hover:border-[#cfc6ea] hover:bg-[#f6f3fc] dark:hover:bg-[#2a2138]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 dark:text-slate-100">
                        {label}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {description}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDraftTtsVoice(value);
                        void handlePreviewVoice(value);
                      }}
                      aria-label={
                        isPlayingPreview || isLoadingPreview
                          ? `Stop ${label} preview`
                          : `Preview ${label} voice`
                      }
                      className="shrink-0 h-8 px-2.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center gap-1.5 transition-colors"
                    >
                      {isLoadingPreview ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-600" />
                      ) : isPlayingPreview ? (
                        <Square className="w-3 h-3 fill-current text-amber-500" />
                      ) : (
                        <Volume2 className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                      )}
                      <span>{isPlayingPreview ? 'Stop' : 'Preview'}</span>
                    </button>
                  </div>
                );
              })}
            </div>
            {previewError && (
              <p className="mt-2 text-xs text-rose-600 dark:text-rose-400">{previewError}</p>
            )}
          </div>

          <div className="h-px bg-slate-200 dark:bg-slate-800" />

          <div>
            <div className="mb-2 px-0.5 text-[10.5px] font-bold uppercase tracking-[0.03em] text-[#655f7a] dark:text-[#a79fc0]">
              Export / Import
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-2.5">
              Chats, notes, textbook, questions, memory, and flashcards are saved locally in this app
              (IndexedDB). Export a JSON backup file, or import one to restore / move data.
              Import replaces all current local data.
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                disabled={backupBusy}
                onClick={() => void handleExportWorkspace()}
                className="py-2 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50"
              >
                <Download className="w-4 h-4" />
                Export backup
              </button>
              <button
                type="button"
                disabled={backupBusy}
                onClick={() => importFileRef.current?.click()}
                className="py-2 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-50"
              >
                <Upload className="w-4 h-4" />
                Import backup
              </button>
            </div>
            <input
              ref={importFileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void handleImportFile(file);
              }}
            />
            {backupBusy && (
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-400 inline-flex items-center gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Working…
              </p>
            )}
            {backupStatus && (
              <p className="mt-2 text-xs text-slate-600 dark:text-slate-300">{backupStatus}</p>
            )}
          </div>

        </div>

      </div>
    </div>
  );
}
