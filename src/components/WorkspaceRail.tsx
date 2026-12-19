import { useEffect, useRef, useState } from 'react';
import {
  Brain,
  Globe,
  History,
  Settings,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { GeminiModel, ThinkingLevel } from '../types/talk';
import type { TokenBudgetMetrics } from '../hooks/useTokenBudgetMetrics';

interface WorkspaceRailProps {
  showSessionButton: boolean;
  onOpenSessionDrawer: () => void;
  webSearchArmed: boolean;
  webSearchDepth: 'low' | 'medium' | 'high';
  onSelectWebSearchDepth: (depth: 'low' | 'medium' | 'high') => void;
  onToggleWebSearch: () => void;
  ttsEnabled: boolean;
  onToggleTts: () => void;
  geminiModel?: GeminiModel;
  thinkingLevel: ThinkingLevel;
  onSelectThinkingLevel: (level: ThinkingLevel) => void;
  tokenMetrics: TokenBudgetMetrics;
  onOpenSettings: () => void;
  settingsOpen?: boolean;
}

const REMEMBERED_THINKING_KEY = 'talk.lastThinkingLevel';

function readRememberedThinking(): ThinkingLevel {
  try {
    const value = localStorage.getItem(REMEMBERED_THINKING_KEY);
    return value === 'minimal' ||
      value === 'low' ||
      value === 'medium' ||
      value === 'high' ||
      value === 'xhigh' ||
      value === 'max'
      ? value
      : 'medium';
  } catch {
    return 'medium';
  }
}

export function WorkspaceRail({
  showSessionButton,
  onOpenSessionDrawer,
  webSearchArmed,
  webSearchDepth,
  onSelectWebSearchDepth,
  onToggleWebSearch,
  ttsEnabled,
  onToggleTts,
  geminiModel,
  thinkingLevel,
  onSelectThinkingLevel,
  tokenMetrics,
  onOpenSettings,
  settingsOpen,
}: WorkspaceRailProps) {
  const [openRailMenu, setOpenRailMenu] = useState<'web' | 'think' | null>(null);
  const [rememberedThinking, setRememberedThinking] = useState<ThinkingLevel>(() =>
    readRememberedThinking()
  );
  const railMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openRailMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (railMenuRef.current && !railMenuRef.current.contains(e.target as Node)) {
        setOpenRailMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenRailMenu(null);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [openRailMenu]);

  const supportsXhigh =
    !geminiModel ||
    geminiModel === 'gemini-4-hydrogen' ||
    geminiModel === 'gemini-4-helium' ||
    geminiModel === 'muse-ember-1.1-free';
  const supportsMax = geminiModel === 'muse-ember-1.1-free';
  // Per-model lists: Hydrogen & Helium off = Low; Flash Lite & Ember off = Minimal.
  const offLevel: ThinkingLevel =
    !geminiModel || geminiModel === 'gemini-4-hydrogen' || geminiModel === 'gemini-4-helium'
      ? 'low'
      : 'minimal';
  const isThinkingOn = thinkingLevel !== offLevel;
  const thinkMenuLevels: ThinkingLevel[] = supportsMax
    ? ['low', 'medium', 'high', 'xhigh', 'max']
    : supportsXhigh
      ? ['medium', 'high', 'xhigh']
      : geminiModel === 'gemini-3.5-flash-lite'
        ? ['low', 'medium', 'high']
        : ['medium', 'high'];
  const rememberedForToggle: ThinkingLevel =
    rememberedThinking === 'max' && !supportsMax
      ? supportsXhigh
        ? 'xhigh'
        : 'high'
      : rememberedThinking === 'xhigh' && !supportsXhigh
        ? 'high'
        : rememberedThinking === offLevel
          ? 'medium'
          : rememberedThinking;

  useEffect(() => {
    if (thinkingLevel === offLevel) return;
    setRememberedThinking(thinkingLevel);
    try {
      localStorage.setItem(REMEMBERED_THINKING_KEY, thinkingLevel);
    } catch {
      // Persistence is best-effort.
    }
  }, [thinkingLevel, offLevel]);

  const chooseThinking = (level: ThinkingLevel) => {
    let next = level;
    if (next === 'xhigh' && !supportsXhigh) next = 'high';
    if (next === 'max' && !supportsMax) next = supportsXhigh ? 'xhigh' : 'high';
    onSelectThinkingLevel(next);
    setOpenRailMenu(null);
  };

  return (
    <div className="flex items-center gap-[2px] select-none">
      <div className="flex items-center gap-[2px] [-webkit-app-region:no-drag]">
        {showSessionButton ? (
          <button
            type="button"
            onClick={onOpenSessionDrawer}
            aria-label="Open Chat Manager"
            aria-expanded={false}
            title="Chat Manager"
            className="talk-bar-btn"
          >
            <History className="w-[14px] h-[14px]" />
          </button>
        ) : null}

        <button
          type="button"
          onClick={onOpenSettings}
          aria-label="Open Settings"
          title="Settings"
          className={`talk-bar-btn ${settingsOpen ? 'open' : ''}`}
        >
          <Settings className="w-[14px] h-[14px]" />
        </button>

        <div ref={railMenuRef} className="relative flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleWebSearch}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setOpenRailMenu((m) => (m === 'web' ? null : 'web'));
            }}
            aria-label="Web search"
            aria-pressed={webSearchArmed}
            title={`Web search: ${webSearchDepth} — right-click to change level`}
            className={`talk-bar-btn ${webSearchArmed ? 'is-active' : ''}`}
          >
            <Globe className="w-[14px] h-[14px]" />
          </button>

          {openRailMenu === 'web' ? (
            <div
              role="menu"
              aria-label="Web search level"
              className="absolute left-0 top-full mt-1 z-50 w-36 rounded-lg border border-[#d8cef0] dark:border-[#3a3049] bg-white dark:bg-[#241d33] p-1 shadow-xl [-webkit-app-region:no-drag]"
            >
              {(['low', 'medium', 'high'] as const).map((level) => (
                <button
                  key={level}
                  type="button"
                  role="menuitemradio"
                  aria-checked={webSearchDepth === level}
                  onClick={() => {
                    onSelectWebSearchDepth(level);
                    setOpenRailMenu(null);
                  }}
                  className={`w-full text-left px-2.5 py-1.5 rounded-md text-xs capitalize transition-colors ${
                    webSearchDepth === level
                      ? 'bg-[#f2eefb] dark:bg-[#2e2440] text-[#4c2882] dark:text-[#c4b5fd]'
                      : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {level}
                </button>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            onClick={onToggleTts}
            aria-label={ttsEnabled ? 'Disable spoken TTS replies' : 'Enable spoken TTS replies'}
            aria-pressed={ttsEnabled}
            title={
              ttsEnabled
                ? 'Spoken replies (TTS): On — click to disable (Listen & Think only)'
                : 'Spoken replies (TTS): Off (Listen & Think only) — click to enable'
            }
            className={`talk-bar-btn ${ttsEnabled ? 'is-active' : ''}`}
          >
            {ttsEnabled ? <Volume2 className="w-[14px] h-[14px]" /> : <VolumeX className="w-[14px] h-[14px]" />}
          </button>

          <button
            type="button"
            onClick={() =>
              onSelectThinkingLevel(isThinkingOn ? offLevel : rememberedForToggle)
            }
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setOpenRailMenu((m) => (m === 'think' ? null : 'think'));
            }}
            aria-label={isThinkingOn ? `Thinking: On (${thinkingLevel})` : `Thinking: Off (${offLevel === 'minimal' ? 'Minimal' : 'Low'})`}
            aria-pressed={isThinkingOn}
            title={isThinkingOn ? `Thinking: ${thinkingLevel} — right-click to change level` : `Thinking: ${offLevel === 'minimal' ? 'Minimal' : 'Low'} (off) — right-click to change level`}
            className={`talk-bar-btn ${isThinkingOn ? 'is-active' : ''}`}
          >
            <Brain className="w-[14px] h-[14px]" />
          </button>

          {openRailMenu === 'think' ? (
            <div
              role="menu"
              aria-label="Thinking level"
              className="absolute right-0 top-full mt-1 z-50 w-36 rounded-lg border border-[#d8cef0] dark:border-[#3a3049] bg-white dark:bg-[#241d33] p-1 shadow-xl [-webkit-app-region:no-drag]"
            >
              {thinkMenuLevels.map((level) => (
                <button
                  key={level}
                  type="button"
                  role="menuitemradio"
                  aria-checked={thinkingLevel === level}
                  onClick={() => chooseThinking(level)}
                  className={`w-full text-left px-2.5 py-1.5 rounded-md text-xs capitalize transition-colors ${
                    thinkingLevel === level
                      ? 'bg-[#f2eefb] dark:bg-[#2e2440] text-[#4c2882] dark:text-[#c4b5fd]'
                      : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {level}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
