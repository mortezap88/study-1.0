import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { talkApi } from './api/talkClient';
import { AuthGate } from './components/AuthGate';
import { ChatManagerDrawer } from './components/ChatManagerDrawer';
import { ChatTab } from './components/ChatTab';
import { MemoryPanel } from './components/MemoryPanel';
import { NotesTab } from './components/NotesTab';
import { QuestionsTab } from './components/QuestionsTab';
import { RightPanelSwitcher } from './components/RightPanelSwitcher';
import { SettingsModal } from './components/SettingsModal';
import { SplitScrollDivider } from './components/SplitScrollDivider';
import { TextbookTab } from './components/TextbookTab';
import { WorkspaceRail } from './components/WorkspaceRail';
import { WindowControls } from './components/WindowControls';
import { useTokenBudgetMetrics } from './hooks/useTokenBudgetMetrics';
import { playButtonTick, playScrollTick, primeTactileAudio } from './utils/tactileSounds';
import { useFirebaseAuth } from './firebase/AuthContext';
import { firestoreWorkspaceStore } from './firebase/firestoreStore';
import type {
  AppSettings,
  ChatAttachment,
  ChatItem,
  ChatMemory,
  ChatMessage,
  FlashcardItem,
  GeminiModel,
  MemoryPack,
  ModeTab,
  NoteData,
  StoredQuestion,
  TextbookData,
  ThemeMode,
  ThinkingLevel,
  LiveSttModel,
  TtsVoice,
} from './types/talk';
import { createId, dedupeById, normalizeThinkingLevelForModel } from './utils/formatters';
import { processSelectedFiles } from './utils/fileAttachments';
import { pendingVoiceStore } from './utils/pendingVoiceStore';
import {
  analyzeActiveWindow,
  assembleContextPrompt,
  commitStage2Package,
  commitStage3Package,
  COMPACTION_TRIGGER_TOKENS,
  createEmptyMemory,
  estimateMessageTokens,
  estimateTokens,
  getStage2Packs,
  getStage3Packs,
  insertRollingPack,
  needsCompaction,
  needsStage2Reanalysis,
  needsStage3Reanalysis,
  sanitizeConsolidatedMemory,
  sanitizeMemoryPackOutput,
  selectCompactionChunk,
  selectStage2Batch,
  selectStage3Batch,
  STAGE1_SLOTS,
  STAGE2_BATCH_SIZE,
  STAGE2_SLOTS,
  STAGE3_BATCH_SIZE,
  STAGE3_SLOTS,
} from './utils/memoryEngine';
import { parseChatIntent, parseQaSuggestions, type ParsedQaSuggestion } from './utils/qaParser';
import {
  removeChatMessageAttachmentWithMemory,
  removeChatMessageWithMemory,
} from './utils/chatDeletion';
import {
  clearTextbookScrollPosition,
  loadWorkspaceUiState,
  saveWorkspaceUiState,
} from './utils/textbookScrollState';
import {
  extractWebImageQueries,
  normalizeWebImageKey,
  type WebImageSlotState,
} from './utils/webImages';

const EMPTY_NOTE: NoteData = { title: '', body: '', tags: [], updatedAt: 0 };
const EMPTY_TEXTBOOK: TextbookData = { title: '', body: '', images: [], updatedAt: 0 };

function applyThemeClass(mode: ThemeMode): void {
  const root = document.documentElement;
  if (mode === 'dark') {
    root.classList.add('dark');
  } else if (mode === 'light') {
    root.classList.remove('dark');
  } else {
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    root.classList.toggle('dark', Boolean(prefersDark));
  }
}

export default function App() {
  const {
    user,
    isAuthReady,
    isSigningIn,
    authError,
    localMode,
    signInWithGoogle,
    signOutUser,
  } = useFirebaseAuth();

  const [chats, setChats] = useState<ChatItem[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ModeTab>('textbook');
  const storageScope = user?.uid || 'local';
  const isWorkspaceHydratedRef = useRef(false);
  const [leftPanePct, setLeftPanePct] = useState<number>(50);
  const [mobilePane, setMobilePane] = useState<'chat' | 'panel'>('chat');
  const mobilePaneRef = useRef<'chat' | 'panel'>('chat');
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const [chatScrollEl, setChatScrollEl] = useState<HTMLDivElement | null>(null);

  const [notesByChat, setNotesByChat] = useState<Record<string, NoteData>>({});
  const [questionsByChat, setQuestionsByChat] = useState<Record<string, StoredQuestion[]>>({});
  const [memoryByChat, setMemoryByChat] = useState<Record<string, ChatMemory>>({});
  const [cardsByChat, setCardsByChat] = useState<Record<string, FlashcardItem[]>>({});
  const [textbooksByChat, setTextbooksByChat] = useState<Record<string, TextbookData>>({});

  const [settings, setSettings] = useState<AppSettings>({
    provider: 'gemini',
    geminiModel: 'gemini-4-hydrogen',
    textbookModel: 'gemini-4-hydrogen',
    fullscreen: false,
    hideUserMessages: false,
    thinkingLevel: 'low',
    themeMode: 'system',
    ttsVoice: 'Zephyr',
    ttsEnabled: true,
    chatModel: 'gemini-4-hydrogen',
    sttModel: 'gemini-3.5-flash-lite',
    liveSttModel: 'gemini-transcribe-live-1',
  });

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isDrawerPinned, setIsDrawerPinned] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  const [isLoading, setIsLoading] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [isSearchingWeb, setIsSearchingWeb] = useState(false);
  const [fileProcessingStatus, setFileProcessingStatus] = useState<string | null>(null);

  const [draftByChat, setDraftByChat] = useState<Record<string, string>>({});
  const [attachmentsByChat, setAttachmentsByChat] = useState<Record<string, ChatAttachment[]>>({});
  const [webSearchArmed, setWebSearchArmed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('talk.webSearchArmed') === '1';
    } catch {
      return false;
    }
  });
  const [webSearchDepth, setWebSearchDepth] = useState<'low' | 'medium' | 'high'>(() => {
    try {
      const value = localStorage.getItem('talk.webSearchDepth');
      return value === 'low' || value === 'medium' || value === 'high' ? value : 'medium';
    } catch {
      return 'medium';
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('talk.webSearchArmed', webSearchArmed ? '1' : '0');
      localStorage.setItem('talk.webSearchDepth', webSearchDepth);
    } catch {
      // Persistence is best-effort; the toggle still works for this session.
    }
  }, [webSearchArmed, webSearchDepth]);
  const [webImageSlotsByKey, setWebImageSlotsByKey] = useState<Record<string, WebImageSlotState>>({});

  // Streaming state keyed by requestId
  const [streamingState, setStreamingState] = useState<{
    requestId: string;
    chatId: string;
    text: string;
  } | null>(null);
  const activeRequestIdRef = useRef<string | null>(null);

  const [compactingChatId, setCompactingChatId] = useState<string | null>(null);
  const [consolidatingChatId, setConsolidatingChatId] = useState<string | null>(null);
  const compactingLocksRef = useRef<Set<string>>(new Set());
  const consolidatingLocksRef = useRef<Set<string>>(new Set());
  const memoryRef = useRef(memoryByChat);
  memoryRef.current = memoryByChat;
  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  const notesRef = useRef(notesByChat);
  notesRef.current = notesByChat;
  const textbooksRef = useRef(textbooksByChat);
  textbooksRef.current = textbooksByChat;
  const questionsRef = useRef(questionsByChat);
  questionsRef.current = questionsByChat;
  const contextLoadSeqRef = useRef<Record<string, number>>({});

  // Apply theme mode & listen to OS preference when 'system'
  useEffect(() => {
    applyThemeClass(settings.themeMode);
    if (settings.themeMode !== 'system' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyThemeClass('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [settings.themeMode]);

  const loadChatContextData = useCallback(async (chatId: string) => {
    const seq = (contextLoadSeqRef.current[chatId] ?? 0) + 1;
    contextLoadSeqRef.current[chatId] = seq;

    const [note, questions, memory, cards, loadedTextbook] = await Promise.all([
      talkApi.kvGet<NoteData>(`note:${chatId}`),
      talkApi.kvGet<StoredQuestion[]>(`questions:${chatId}`),
      talkApi.kvGet<ChatMemory>(`memory:${chatId}`),
      talkApi.listCards(chatId),
      talkApi.kvGet<TextbookData>(`textbook:${chatId}`),
    ]);

    if (contextLoadSeqRef.current[chatId] !== seq) return;

    const resolvedNote = note ?? { ...EMPTY_NOTE, updatedAt: Date.now() };
    const resolvedQuestions = Array.isArray(questions) ? questions : [];
    const resolvedMemory = memory && memory.version === 2 ? memory : createEmptyMemory();
    const resolvedTextbook = loadedTextbook ?? { ...EMPTY_TEXTBOOK };

    notesRef.current = { ...notesRef.current, [chatId]: resolvedNote };
    questionsRef.current = { ...questionsRef.current, [chatId]: resolvedQuestions };
    memoryRef.current = { ...memoryRef.current, [chatId]: resolvedMemory };
    textbooksRef.current = { ...textbooksRef.current, [chatId]: resolvedTextbook };

    setNotesByChat((prev) => ({ ...prev, [chatId]: resolvedNote }));
    setQuestionsByChat((prev) => ({ ...prev, [chatId]: resolvedQuestions }));
    setMemoryByChat((prev) => ({ ...prev, [chatId]: resolvedMemory }));
    setCardsByChat((prev) => ({ ...prev, [chatId]: cards }));
    setTextbooksByChat((prev) => ({ ...prev, [chatId]: resolvedTextbook }));
  }, []);


  // Load workspace once auth state is ready and user is either signed in or in local mode
  useEffect(() => {
    if (!isAuthReady) return;
    isWorkspaceHydratedRef.current = false;
    if (!user && !localMode) {
      setChats([]);
      setActiveChatId(null);
      setNotesByChat({});
      setQuestionsByChat({});
      setMemoryByChat({});
      setCardsByChat({});
      setTextbooksByChat({});
      setIsLoading(false);
      return;
    }

    let mounted = true;
    const scope = user?.uid || 'local';
    setIsLoading(true);
    setErrorBanner(null);
    setNotesByChat({});
    setQuestionsByChat({});
    setMemoryByChat({});
    setCardsByChat({});
    setTextbooksByChat({});

    (async () => {
      try {
        const [loadedChats, loadedSettings] = await Promise.all([
          talkApi.listChats(),
          talkApi.getSettings(),
        ]);
        if (!mounted) return;
        setSettings({
          ...loadedSettings,
          themeMode: 'system',
          textbookModel: loadedSettings.textbookModel ?? loadedSettings.geminiModel,
          fullscreen: loadedSettings.fullscreen ?? false,
          hideUserMessages: loadedSettings.hideUserMessages ?? false,
        });
        const savedUi = loadWorkspaceUiState(scope);
        if (savedUi?.activeTab) {
          setActiveTab(savedUi.activeTab);
        }
        if (loadedChats.length > 0) {
          const dedupedChats = dedupeById(loadedChats);
          const restoredChatId =
            savedUi?.activeChatId && dedupedChats.some((c) => c.id === savedUi.activeChatId)
              ? savedUi.activeChatId
              : dedupedChats[0].id;
          setChats(dedupedChats);
          setActiveChatId(restoredChatId);
          await loadChatContextData(restoredChatId);
          if (mounted) isWorkspaceHydratedRef.current = true;
        } else {
          const fresh = await talkApi.createChat('New study chat');
          if (!mounted) return;
          setChats([fresh]);
          setActiveChatId(fresh.id);
          await loadChatContextData(fresh.id);
          if (mounted) isWorkspaceHydratedRef.current = true;
        }
      } catch (err) {
        if (mounted) {
          setErrorBanner(
            (err as Error).message ||
              (user ? 'Failed to load workspace from Firebase Firestore.' : 'Failed to load workspace.')
          );
        }
      } finally {
        if (mounted) setIsLoading(false);
      }
    })();

    return () => {
      mounted = false;
    };
  }, [isAuthReady, user?.uid, localMode, loadChatContextData]);

  // Tactile UI sounds: soft thock on buttons/tabs, ratchet ticks while scrolling.
  useEffect(() => {
    const prime = () => primeTactileAudio();
    window.addEventListener('pointerdown', prime, { capture: true });
    window.addEventListener('keydown', prime, { capture: true });

    const onClickCapture = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      // Synth keys play their own click sound — skip the generic tick.
      if (t?.closest('.synth-key-socket')) return;
      if (
        t?.closest(
          'button, [role="button"], [role="tab"], a, input[type="checkbox"], input[type="radio"]'
        )
      ) {
        playButtonTick();
      }
    };
    document.addEventListener('click', onClickCapture, { capture: true });

    const lastScrollByEl = new WeakMap<Element, { pos: number; at: number }>();
    const onScrollCapture = (e: Event) => {
      const el = e.target;
      if (!el || !(el instanceof Element)) return;
      if (el.scrollHeight <= el.clientHeight + 4) return;
      const now = performance.now();
      const prev = lastScrollByEl.get(el);
      if (prev && now - prev.at < 55) return;
      const y = el.scrollTop;
      if (prev && Math.abs(y - prev.pos) < 28) return;
      lastScrollByEl.set(el, { pos: y, at: now });
      playScrollTick();
    };
    document.addEventListener('scroll', onScrollCapture, { capture: true });

    return () => {
      window.removeEventListener('pointerdown', prime, { capture: true });
      window.removeEventListener('keydown', prime, { capture: true });
      document.removeEventListener('click', onClickCapture, { capture: true });
      document.removeEventListener('scroll', onScrollCapture, { capture: true });
    };
  }, []);

  // Persist active chat & tab across app close / reload
  useEffect(() => {
    if (!isWorkspaceHydratedRef.current || isLoading || !activeChatId) return;
    saveWorkspaceUiState(storageScope, {
      activeChatId,
      activeTab,
      updatedAt: Date.now(),
    });
  }, [storageScope, activeChatId, activeTab, isLoading]);

  // Real-time Firestore listeners (strictly attached only when authenticated)
  useEffect(() => {
    if (!isAuthReady || !user) return;
    const uid = user.uid;
    const unsubscribeChats = firestoreWorkspaceStore.subscribeChatsMetadata(uid, (metaList) => {
      setChats((prev) => {
        const prevMap = new Map(prev.map((c) => [c.id, c]));
        return dedupeById(
          metaList.map((meta) => {
            const existing = prevMap.get(meta.id);
            return {
              id: meta.id,
              title: meta.title,
              updatedAt: meta.updatedAt,
              messages: existing ? dedupeById(existing.messages) : [],
            };
          })
        );
      });
    });

    return () => {
      unsubscribeChats();
    };
  }, [isAuthReady, user]);

  useEffect(() => {
    if (!isAuthReady || !user || !activeChatId) return;
    const uid = user.uid;
    const chatId = activeChatId;
    const unsubscribeMessages = firestoreWorkspaceStore.subscribeChatMessages(
      uid,
      chatId,
      (remoteMessages) => {
        setChats((prev) =>
          prev.map((c) => {
            if (c.id !== chatId) return c;
            if (remoteMessages.length < c.messages.length && activeRequestIdRef.current) {
              return c;
            }
            return { ...c, messages: dedupeById(remoteMessages) };
          })
        );
      }
    );

    return () => {
      unsubscribeMessages();
    };
  }, [isAuthReady, user, activeChatId]);

  const activeChat = chats.find((c) => c.id === activeChatId) ?? null;
  const activeNote = (activeChatId && notesByChat[activeChatId]) || EMPTY_NOTE;
  const activeQuestions = (activeChatId && questionsByChat[activeChatId]) || [];
  const activeMemory = (activeChatId && memoryByChat[activeChatId]) || createEmptyMemory();
  const activeCards = (activeChatId && cardsByChat[activeChatId]) || [];
  const activeTextbook = (activeChatId && textbooksByChat[activeChatId]) || EMPTY_TEXTBOOK;
  const chatInput = (activeChatId && draftByChat[activeChatId]) || '';
  const pendingAttachments = (activeChatId && attachmentsByChat[activeChatId]) || [];

  const tokenMetrics = useTokenBudgetMetrics({
    chatId: activeChat?.id || '',
    messages: activeChat?.messages || [],
    savedQuestions: activeQuestions,
    note: activeNote,
    memory: activeMemory,
    textbook: activeTextbook,
    geminiModel: settings.geminiModel,
    draftText: chatInput,
    draftAttachments: pendingAttachments,
    webSearchArmed,
  });

  const handleSelectChat = async (chatId: string) => {
    setActiveChatId(chatId);
    setErrorBanner(null);
    if (!isDrawerPinned) {
      setIsDrawerOpen(false);
    }
    if (
      !notesRef.current[chatId] ||
      !memoryRef.current[chatId] ||
      !questionsRef.current[chatId] ||
      !textbooksRef.current[chatId]
    ) {
      try {
        await loadChatContextData(chatId);
      } catch (err) {
        setErrorBanner((err as Error).message || 'Failed to load chat data.');
      }
    }
  };

  const handleCreateChat = async () => {
    try {
      const created = await talkApi.createChat(`Study Session ${chats.length + 1}`);
      setChats((prev) => dedupeById([created, ...prev]));
      setActiveChatId(created.id);
      setMobilePane('chat');
      await loadChatContextData(created.id);
      if (!isDrawerPinned) setIsDrawerOpen(false);
    } catch (err) {
      setErrorBanner((err as Error).message);
    }
  };

  const handleRenameChat = async (chatId: string, newTitle: string) => {
    try {
      const updated = await talkApi.updateChat(chatId, { title: newTitle });
      setChats((prev) => dedupeById(prev.map((c) => (c.id === chatId ? updated : c))));
    } catch (err) {
      setErrorBanner((err as Error).message);
    }
  };

  const handleDeleteChat = async (chatId: string) => {
    try {
      await talkApi.deleteChat(chatId);
      clearTextbookScrollPosition(storageScope, chatId);
      void pendingVoiceStore.deleteByChatId(chatId).catch(() => {});
      setNotesByChat((prev) => {
        const next = { ...prev };
        delete next[chatId];
        return next;
      });
      setQuestionsByChat((prev) => {
        const next = { ...prev };
        delete next[chatId];
        return next;
      });
      setMemoryByChat((prev) => {
        const next = { ...prev };
        delete next[chatId];
        return next;
      });
      setCardsByChat((prev) => {
        const next = { ...prev };
        delete next[chatId];
        return next;
      });
      setTextbooksByChat((prev) => {
        const next = { ...prev };
        delete next[chatId];
        return next;
      });
      setDraftByChat((prev) => {
        const next = { ...prev };
        delete next[chatId];
        return next;
      });
      setAttachmentsByChat((prev) => {
        const next = { ...prev };
        delete next[chatId];
        return next;
      });

      const remaining = chatsRef.current.filter((c) => c.id !== chatId);
      if (remaining.length === 0) {
        const fresh = await talkApi.createChat('New study chat');
        setChats([fresh]);
        setActiveChatId(fresh.id);
        await loadChatContextData(fresh.id);
      } else {
        setChats((prev) => prev.filter((c) => c.id !== chatId));
        if (activeChatId === chatId) {
          setActiveChatId(remaining[0].id);
          await loadChatContextData(remaining[0].id);
        }
      }
    } catch (err) {
      setErrorBanner((err as Error).message);
    }
  };

  const handleDraftNoteChange = (chatId: string, nextNote: NoteData) => {
    notesRef.current = { ...notesRef.current, [chatId]: nextNote };
    setNotesByChat((prev) => ({ ...prev, [chatId]: nextNote }));
  };

  const handleSaveNote = async (chatId: string, nextNote: NoteData) => {
    notesRef.current = { ...notesRef.current, [chatId]: nextNote };
    setNotesByChat((prev) => ({ ...prev, [chatId]: nextNote }));
    await talkApi.kvSet(`note:${chatId}`, nextNote);
  };

  const handleSaveTextbook = async (chatId: string, next: TextbookData) => {
    textbooksRef.current = { ...textbooksRef.current, [chatId]: next };
    setTextbooksByChat((prev) => ({ ...prev, [chatId]: next }));
    await talkApi.kvSet(`textbook:${chatId}`, next);
  };

  // Question + Flashcards synchronization helpers
  const addQuestionAndCard = async (chatId: string, question: string, answer: string) => {
    const chatTitle = chatsRef.current.find((c) => c.id === chatId)?.title || 'General Study';
    const existing = questionsRef.current[chatId] || [];
    const duplicate = existing.find(
      (q) => q.question.trim().toLowerCase() === question.trim().toLowerCase()
    );
    if (duplicate) return;

    const now = Date.now();
    const qId = createId('q');
    const optimisticQ: StoredQuestion = {
      id: qId,
      question,
      answer,
      createdAt: now,
      updatedAt: now,
    };
    const nextList = [...existing, optimisticQ];
    questionsRef.current = { ...questionsRef.current, [chatId]: nextList };
    setQuestionsByChat((prev) => ({ ...prev, [chatId]: nextList }));

    try {
      const card = await talkApi.createCard({
        chatId,
        questionId: qId,
        question,
        answer,
        subject: chatTitle,
      });
      const latestForChat = questionsRef.current[chatId] || nextList;
      const syncedList = latestForChat.map((q) =>
        q.id === qId ? { ...q, flashcardId: card.id } : q
      );
      questionsRef.current = { ...questionsRef.current, [chatId]: syncedList };
      setQuestionsByChat((prev) => ({ ...prev, [chatId]: syncedList }));
      setCardsByChat((prev) => ({ ...prev, [chatId]: [...(prev[chatId] || []), card] }));
      await talkApi.kvSet(`questions:${chatId}`, syncedList);
    } catch (err) {
      const rolledBack = (questionsRef.current[chatId] || []).filter((q) => q.id !== qId);
      questionsRef.current = { ...questionsRef.current, [chatId]: rolledBack };
      setQuestionsByChat((prev) => ({ ...prev, [chatId]: rolledBack }));
      throw err;
    }
  };

  const updateQuestionAndCard = async (
    chatId: string,
    questionId: string,
    question: string,
    answer: string
  ) => {
    const existing = questionsRef.current[chatId] || [];
    const target = existing.find((q) => q.id === questionId);
    if (!target) return;

    const nextList = existing.map((q) =>
      q.id === questionId ? { ...q, question, answer, updatedAt: Date.now() } : q
    );
    questionsRef.current = { ...questionsRef.current, [chatId]: nextList };
    setQuestionsByChat((prev) => ({ ...prev, [chatId]: nextList }));
    await talkApi.kvSet(`questions:${chatId}`, nextList);

    if (target.flashcardId) {
      const updatedCard = await talkApi.updateCard(target.flashcardId, { question, answer });
      setCardsByChat((prev) => ({
        ...prev,
        [chatId]: (prev[chatId] || []).map((c) => (c.id === updatedCard.id ? updatedCard : c)),
      }));
    }
  };

  const deleteQuestionAndCard = async (chatId: string, questionId: string) => {
    const existing = questionsRef.current[chatId] || [];
    const target = existing.find((q) => q.id === questionId);
    if (!target) return;

    const nextList = existing.filter((q) => q.id !== questionId);
    questionsRef.current = { ...questionsRef.current, [chatId]: nextList };
    setQuestionsByChat((prev) => ({ ...prev, [chatId]: nextList }));
    await talkApi.kvSet(`questions:${chatId}`, nextList);

    if (target.flashcardId) {
      await talkApi.deleteCard(target.flashcardId).catch(() => {});
      setCardsByChat((prev) => ({
        ...prev,
        [chatId]: (prev[chatId] || []).filter((c) => c.id !== target.flashcardId),
      }));
    }
  };

  const handleToggleSuggestedQa = async (suggestion: ParsedQaSuggestion, checked: boolean) => {
    if (!activeChatId) return;
    const normalized = suggestion.question.trim().toLowerCase();
    const existing = questionsByChat[activeChatId] || [];
    const match = existing.find((q) => q.question.trim().toLowerCase() === normalized);
    try {
      if (checked && !match) {
        await addQuestionAndCard(activeChatId, suggestion.question, suggestion.answer);
      } else if (!checked && match) {
        await deleteQuestionAndCard(activeChatId, match.id);
      }
    } catch (err) {
      setErrorBanner((err as Error).message);
    }
  };

  // Multi-stage re-analysis: 5 Stage 1 packages -> 1 Stage 2 package; 5 Stage 2 packages -> 1 Stage 3 package
  const runStageReanalysis = useCallback(
    async (
      chatId: string,
      requestedTargetStage: 2 | 3 = 2,
      force = false
    ): Promise<ChatMemory | null> => {
      if (consolidatingLocksRef.current.has(chatId)) return null;
      consolidatingLocksRef.current.add(chatId);
      setConsolidatingChatId(chatId);

      const executeStageStep = async (
        targetStage: 2 | 3,
        stepForce: boolean
      ): Promise<ChatMemory | null> => {
        const startMem = memoryRef.current[chatId] || createEmptyMemory();
        const isStage3 = targetStage === 3;
        const batch = isStage3
          ? selectStage3Batch(startMem.packs || [], STAGE3_BATCH_SIZE)
          : selectStage2Batch(startMem.packs || [], STAGE2_BATCH_SIZE);
        if (batch.batchPacks.length === 0) return null;
        const isFull = isStage3
          ? needsStage3Reanalysis(startMem, STAGE2_SLOTS)
          : needsStage2Reanalysis(startMem, STAGE1_SLOTS);
        if (!stepForce && !isFull) return null;

        const startEpoch = startMem.epoch;
        const priorStagePacks = isStage3
          ? getStage3Packs(startMem.packs || [])
          : getStage2Packs(startMem.packs || []);

        const res = await talkApi.consolidateMemory({
          targetStage,
          existingArchive: startMem.condensedArchive,
          priorStagePacks,
          packs: batch.batchPacks,
        });

        const afterMem = memoryRef.current[chatId] || startMem;
        if (afterMem.epoch !== startEpoch) {
          return null;
        }

        const nextSummary = sanitizeConsolidatedMemory(res.consolidatedMemory || '');
        if (!nextSummary) {
          throw new Error(`Stage ${targetStage} re-analysis returned an empty package.`);
        }

        const rangeStarts = batch.batchPacks
          .map((p) => p.sourceRange?.[0])
          .filter((n): n is number => typeof n === 'number');
        const rangeEnds = batch.batchPacks
          .map((p) => p.sourceRange?.[1])
          .filter((n): n is number => typeof n === 'number');
        const combinedRange: [number, number] | undefined =
          rangeStarts.length > 0 && rangeEnds.length > 0
            ? [Math.min(...rangeStarts), Math.max(...rangeEnds)]
            : undefined;

        const now = Date.now();
        const newPack: MemoryPack = {
          id: createId(isStage3 ? 'pack_s3' : 'pack_s2'),
          stage: targetStage,
          summary: nextSummary,
          bullets: [],
          tokenCount: estimateTokens(nextSummary),
          ...(combinedRange ? { sourceRange: combinedRange } : {}),
          sourcePacks: batch.batchPacks.map((p) => ({
            stage: p.stage,
            summary: p.summary,
            tokenCount: p.tokenCount,
            createdAt: p.createdAt,
          })),
          createdAt: now,
        };

        // Remove the 5 processed source packages ONLY after packing succeeded AND persisted cleanly
        const nextPacks = isStage3
          ? commitStage3Package(afterMem.packs || [], newPack, batch.batchIds, STAGE3_SLOTS)
          : commitStage2Package(afterMem.packs || [], newPack, batch.batchIds, STAGE2_SLOTS);

        const updatedMemory: ChatMemory = {
          ...afterMem,
          version: 2,
          learnerState: [],
          packs: nextPacks,
          updatedAt: now,
          lastError: undefined,
        };

        await talkApi.kvSet(`memory:${chatId}`, updatedMemory);
        memoryRef.current = { ...memoryRef.current, [chatId]: updatedMemory };
        setMemoryByChat((prev) => ({ ...prev, [chatId]: updatedMemory }));
        return updatedMemory;
      };

      try {
        // Before promoting Stage 1 -> Stage 2, ensure Stage 2 has room (promote full Stage 2 -> Stage 3 first)
        if (requestedTargetStage === 2) {
          const currentMem = memoryRef.current[chatId] || createEmptyMemory();
          if (needsStage3Reanalysis(currentMem, STAGE2_SLOTS)) {
            await executeStageStep(3, false);
            const afterStage3 = memoryRef.current[chatId] || currentMem;
            if (needsStage3Reanalysis(afterStage3, STAGE2_SLOTS)) {
              return afterStage3;
            }
          }
        }

        let latest = await executeStageStep(requestedTargetStage, force);
        if (
          requestedTargetStage === 2 &&
          latest &&
          needsStage3Reanalysis(latest, STAGE2_SLOTS)
        ) {
          const cascaded = await executeStageStep(3, false);
          if (cascaded) {
            latest = cascaded;
          }
        }
        return latest;
      } catch (err) {
        const currentMem = memoryRef.current[chatId] || createEmptyMemory();
        const erroredMemory: ChatMemory = {
          ...currentMem,
          lastError: (err as Error).message || `Stage ${requestedTargetStage} re-analysis failed`,
          updatedAt: Date.now(),
        };
        memoryRef.current = { ...memoryRef.current, [chatId]: erroredMemory };
        setMemoryByChat((prev) => ({ ...prev, [chatId]: erroredMemory }));
        await talkApi.kvSet(`memory:${chatId}`, erroredMemory).catch(() => {});
        return null;
      } finally {
        consolidatingLocksRef.current.delete(chatId);
        setConsolidatingChatId((prev) => (prev === chatId ? null : prev));
      }
    },
    []
  );

  // Memory compaction runner (1,000-token chunks into 5-package Stage 1 -> Stage 2 -> Stage 3)
  const runMemoryCompaction = useCallback(
    async (chatId: string, chatMessages: ChatMessage[], force = false) => {
      if (compactingLocksRef.current.has(chatId)) return;
      compactingLocksRef.current.add(chatId);
      const startMem = memoryRef.current[chatId] || createEmptyMemory();
      const startEpoch = startMem.epoch;
      const PACK_FILLER_WORDS = new Set([
        'wait', 'ok', 'okay', 'hi', 'hello', 'hey', 'yes', 'no', 'thanks', 'thank',
        'سلام', 'باشه', 'چشم', 'بله', 'خوب', 'مرسی',
      ]);
      const chunkHasSubstance = (msgs: ChatMessage[]) =>
        msgs.some((m) => {
          const words = (m.content || '').toLowerCase().match(/[\p{L}\p{N}$]+/gu) ?? [];
          const substantive = words.filter((w) => !PACK_FILLER_WORDS.has(w));
          return substantive.length >= 4 || substantive.join(' ').length >= 25;
        });
      setCompactingChatId(chatId);

      try {
        for (let iteration = 0; iteration < 5; iteration++) {
          let latestMem = memoryRef.current[chatId] || startMem;
          if (latestMem.epoch !== startEpoch) {
            return;
          }

          const analysis = analyzeActiveWindow(chatMessages, latestMem.compactedCount);
          let toCompact: ChatMessage[] = [];

          if (analysis.uncompactedOutsideWindow.length > 0) {
            if (!force && analysis.uncompactedOutsideTokens < COMPACTION_TRIGGER_TOKENS) {
              break;
            }
            toCompact = selectCompactionChunk(
              analysis.uncompactedOutsideWindow,
              COMPACTION_TRIGGER_TOKENS
            ).messages;
          } else if (force && iteration === 0 && analysis.uncompactedTotalCount > 2) {
            const sliceCount = Math.max(2, Math.floor(analysis.activeWindow.length / 2));
            toCompact = analysis.activeWindow.slice(0, sliceCount);
          } else {
            break;
          }

          if (toCompact.length === 0) break;

          // Never burn a Stage 1 slot on a filler-only chunk (e.g. "wait"):
          // it stays queued and rides along with the next substantive chunk.
          if (!chunkHasSubstance(toCompact)) {
            break;
          }

          // If all 5 Stage 1 packages are already full before packing a new segment,
          // promote Stage 1 -> Stage 2 first; if promotion fails, keep Waiting to Pack & Stage 1 intact.
          if (needsStage2Reanalysis(latestMem, STAGE1_SLOTS)) {
            const consolidatedBefore = await runStageReanalysis(chatId, 2, false);
            latestMem = memoryRef.current[chatId] || consolidatedBefore || latestMem;
            if (!consolidatedBefore || needsStage2Reanalysis(latestMem, STAGE1_SLOTS)) {
              break;
            }
          }

          const inputTokens = toCompact.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

          const summaryRes = await talkApi.summarizeMemory({
            stage: 1,
            inputTokens,
            messages: toCompact,
          });

          const afterMem = memoryRef.current[chatId] || latestMem;
          if (afterMem.epoch !== startEpoch) {
            return;
          }

          const now = Date.now();
          const cleanedPack = sanitizeMemoryPackOutput(summaryRes);
          if (!cleanedPack.summary) {
            throw new Error('Stage 1 packing returned an empty package.');
          }
          const newPack: MemoryPack = {
            id: createId('pack_s1'),
            stage: 1,
            summary: cleanedPack.summary,
            bullets: cleanedPack.bullets,
            tokenCount: estimateTokens(cleanedPack.summary),
            sourceRange: [afterMem.compactedCount, afterMem.compactedCount + toCompact.length],
            createdAt: now,
          };

          const packs = insertRollingPack(afterMem.packs, newPack, STAGE1_SLOTS);

          // Advance compactedCount (clearing compacted messages from Waiting to Pack & raw context)
          // ONLY after packing succeeded and persisted cleanly.
          const updatedMemory: ChatMemory = {
            ...afterMem,
            version: 2,
            compactedCount: afterMem.compactedCount + toCompact.length,
            compactedTokens: afterMem.compactedTokens + inputTokens,
            epoch: afterMem.epoch,
            learnerState: [],
            packs,
            updatedAt: now,
            lastError: undefined,
          };

          await talkApi.kvSet(`memory:${chatId}`, updatedMemory);
          memoryRef.current = { ...memoryRef.current, [chatId]: updatedMemory };
          setMemoryByChat((prev) => ({ ...prev, [chatId]: updatedMemory }));

          // Once all 5 Stage 1 packages fill up, immediately move them into Stage 2 (cascading to Stage 3 if Stage 2 fills)
          if (needsStage2Reanalysis(updatedMemory, STAGE1_SLOTS)) {
            await runStageReanalysis(chatId, 2, false);
          } else if (needsStage3Reanalysis(updatedMemory, STAGE2_SLOTS)) {
            await runStageReanalysis(chatId, 3, false);
          }

          if (force && analysis.uncompactedOutsideTokens < COMPACTION_TRIGGER_TOKENS) {
            break;
          }
        }
      } catch (err) {
        const currentMem = memoryRef.current[chatId] || startMem;
        const erroredMemory: ChatMemory = {
          ...currentMem,
          lastError: (err as Error).message || 'Memory compaction failed',
          updatedAt: Date.now(),
        };
        memoryRef.current = { ...memoryRef.current, [chatId]: erroredMemory };
        setMemoryByChat((prev) => ({ ...prev, [chatId]: erroredMemory }));
        await talkApi.kvSet(`memory:${chatId}`, erroredMemory).catch(() => {});
      } finally {
        compactingLocksRef.current.delete(chatId);
        setCompactingChatId((prev) => (prev === chatId ? null : prev));
      }
    },
    [runStageReanalysis]
  );

  // Retry & auto-run pending packing/promotion (never drops items on failure; retries until packed & persisted)
  const retryPendingMemoryWork = useCallback(() => {
    if (!isAuthReady || isLoading || !activeChatId) return;
    if (activeRequestIdRef.current) return;
    const mem = memoryRef.current[activeChatId];
    const chat = chatsRef.current.find((c) => c.id === activeChatId);
    if (!mem || !chat) return;

    if (needsStage2Reanalysis(mem, STAGE1_SLOTS)) {
      void runStageReanalysis(activeChatId, 2, false);
    } else if (needsStage3Reanalysis(mem, STAGE2_SLOTS)) {
      void runStageReanalysis(activeChatId, 3, false);
    } else if (needsCompaction(chat.messages, mem)) {
      void runMemoryCompaction(activeChatId, chat.messages, false);
    } else if (mem.lastError) {
      // A previous pack attempt failed: keep retrying the queued chunk
      // (outside the active window) until it packs — originals are only
      // removed after a successful, persisted reinterpretation.
      const analysis = analyzeActiveWindow(chat.messages, mem.compactedCount);
      if (analysis.uncompactedOutsideWindow.length > 0) {
        void runMemoryCompaction(activeChatId, chat.messages, true);
      }
    }
  }, [isAuthReady, isLoading, activeChatId, runStageReanalysis, runMemoryCompaction]);

  useEffect(() => {
    if (!isAuthReady || isLoading || !activeChatId) return;
    if (activeRequestIdRef.current) return;
    const mem = memoryRef.current[activeChatId];
    const chat = chatsRef.current.find((c) => c.id === activeChatId);
    if (!mem || !chat) return;

    const hasPendingStage2 = needsStage2Reanalysis(mem, STAGE1_SLOTS);
    const hasPendingStage3 = needsStage3Reanalysis(mem, STAGE2_SLOTS);
    const hasPendingStage1 = needsCompaction(chat.messages, mem);
    if (!hasPendingStage1 && !hasPendingStage2 && !hasPendingStage3) return;

    if (!mem.lastError) {
      retryPendingMemoryWork();
      return;
    }

    // Constant retry until the pack succeeds — any error type, offline
    // included (the timer skips while offline; the 'online' listener below
    // re-triggers on reconnect). Originals stay queued until then.

    const timer = window.setTimeout(() => {
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        retryPendingMemoryWork();
      }
    }, 6000);

    return () => window.clearTimeout(timer);
  }, [
    isAuthReady,
    isLoading,
    activeChatId,
    compactingChatId,
    consolidatingChatId,
    activeMemory.packs.length,
    activeMemory.compactedCount,
    activeMemory.lastError,
    activeMemory.updatedAt,
    retryPendingMemoryWork,
  ]);

  useEffect(() => {
    const onOnline = () => {
      retryPendingMemoryWork();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [retryPendingMemoryWork]);

  const handleDeletePack = async (packId: string) => {
    if (!activeChatId) return;
    const current = memoryRef.current[activeChatId] || memoryByChat[activeChatId] || createEmptyMemory();
    const updated: ChatMemory = {
      ...current,
      epoch: current.epoch + 1,
      packs: current.packs.filter((p) => p.id !== packId),
      updatedAt: Date.now(),
    };
    memoryRef.current = { ...memoryRef.current, [activeChatId]: updated };
    setMemoryByChat((prev) => ({ ...prev, [activeChatId]: updated }));
    await talkApi.kvSet(`memory:${activeChatId}`, updated);
  };

  const handleClearConsolidatedMemory = async () => {
    if (!activeChatId) return;
    const current = memoryRef.current[activeChatId] || memoryByChat[activeChatId] || createEmptyMemory();
    const updated: ChatMemory = {
      ...current,
      epoch: current.epoch + 1,
      condensedArchive: undefined,
      updatedAt: Date.now(),
    };
    memoryRef.current = { ...memoryRef.current, [activeChatId]: updated };
    setMemoryByChat((prev) => ({ ...prev, [activeChatId]: updated }));
    await talkApi.kvSet(`memory:${activeChatId}`, updated);
  };

  const handleSelectThinkingLevel = async (next: ThinkingLevel) => {
    setSettings((prev) => ({ ...prev, thinkingLevel: next }));
    try {
      const saved = await talkApi.updateSettings({ thinkingLevel: next });
      setSettings(saved);
    } catch {
      // keep optimistic state
    }
  };

  const handleToggleTtsEnabled = async () => {
    const next = !settings.ttsEnabled;
    setSettings((prev) => ({ ...prev, ttsEnabled: next }));
    try {
      const saved = await talkApi.updateSettings({ ttsEnabled: next });
      setSettings(saved);
    } catch {
      // keep optimistic state
    }
  };

  const handleSaveSettings = async (
    geminiModel: GeminiModel,
    ttsVoice: TtsVoice,
    ttsEnabled: boolean,
    liveSttModel: LiveSttModel,
    textbookModel: GeminiModel,
    fullscreen: boolean,
    hideUserMessages: boolean
  ) => {
    const nextThinkingLevel = normalizeThinkingLevelForModel(settings.thinkingLevel, geminiModel);
    setSettings((prev) => ({
      ...prev,
      provider: 'gemini',
      geminiModel,
      textbookModel,
      fullscreen,
      hideUserMessages,
      thinkingLevel: nextThinkingLevel,
      ttsVoice,
      ttsEnabled,
      liveSttModel,
      chatModel: geminiModel,
    }));
    try {
      const saved = await talkApi.updateSettings({
        provider: 'gemini',
        geminiModel,
        textbookModel,
        fullscreen,
        hideUserMessages,
        thinkingLevel: nextThinkingLevel,
        ttsVoice,
        ttsEnabled,
        liveSttModel,
      });
      setSettings(saved);
    } catch (err) {
      setErrorBanner((err as Error).message);
    }
  };

  // Fullscreen display setting (Electron-only; inert in browser preview).
  useEffect(() => {
    window.desktopWindow?.setFullscreen?.(Boolean(settings.fullscreen)).catch(() => {});
  }, [settings.fullscreen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F11') return;
      e.preventDefault();
      const next = !settings.fullscreen;
      window.desktopWindow?.setFullscreen?.(next).catch(() => {});
      setSettings((prev) => ({ ...prev, fullscreen: next }));
      void talkApi
        .updateSettings({ fullscreen: next })
        .then((saved) => setSettings(saved))
        .catch(() => {});
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [settings.fullscreen]);

  const handleCancelStream = async () => {
    const reqId = activeRequestIdRef.current;
    if (reqId) {
      await talkApi.cancelChat(reqId).catch(() => {});
    }
  };

  const applyChatMessageRemovalResult = async (
    chatId: string,
    prevMessages: ChatMessage[],
    prevMemory: ChatMemory,
    nextResult: ReturnType<typeof removeChatMessageWithMemory>
  ) => {
    if (!nextResult.deleted) return;
    setErrorBanner(null);
    setChats((prev) =>
      prev.map((c) =>
        c.id === chatId ? { ...c, messages: nextResult.messages, updatedAt: Date.now() } : c
      )
    );
    if (nextResult.memoryChanged) {
      memoryRef.current = { ...memoryRef.current, [chatId]: nextResult.memory };
      setMemoryByChat((prev) => ({ ...prev, [chatId]: nextResult.memory }));
    }
    try {
      await talkApi.updateChat(chatId, { messages: nextResult.messages });
      if (nextResult.memoryChanged) {
        await talkApi.kvSet(`memory:${chatId}`, nextResult.memory);
      }
    } catch (err) {
      setChats((prev) =>
        prev.map((c) => (c.id === chatId ? { ...c, messages: prevMessages } : c))
      );
      if (nextResult.memoryChanged) {
        memoryRef.current = { ...memoryRef.current, [chatId]: prevMemory };
        setMemoryByChat((prev) => ({ ...prev, [chatId]: prevMemory }));
      }
      setErrorBanner((err as Error).message || 'Failed to delete message.');
    }
  };

  const handleDeleteChatMessage = async (messageId: string) => {
    if (!activeChat) return;
    const targetChat = chatsRef.current.find((c) => c.id === activeChat.id) ?? activeChat;
    const chatId = targetChat.id;
    const prevMessages = targetChat.messages;
    const prevMemory = memoryRef.current[chatId] || createEmptyMemory();
    const res = removeChatMessageWithMemory(prevMessages, prevMemory, messageId);
    await applyChatMessageRemovalResult(chatId, prevMessages, prevMemory, res);
  };

  const handleDeleteChatMessageAttachment = async (
    messageId: string,
    attachmentId: string
  ) => {
    if (!activeChat) return;
    const targetChat = chatsRef.current.find((c) => c.id === activeChat.id) ?? activeChat;
    const chatId = targetChat.id;
    const prevMessages = targetChat.messages;
    const prevMemory = memoryRef.current[chatId] || createEmptyMemory();
    const res = removeChatMessageAttachmentWithMemory(
      prevMessages,
      prevMemory,
      messageId,
      attachmentId
    );
    await applyChatMessageRemovalResult(chatId, prevMessages, prevMemory, res);
  };

  const streamAssistantReply = async ({
    chatId,
    baseMessages,
    insertAt,
    contextMessages,
    useWebSearch,
    searchText,
    modelOverride,
    restoreMessages,
  }: {
    chatId: string;
    baseMessages: ChatMessage[];
    insertAt: number;
    contextMessages: ChatMessage[];
    useWebSearch: boolean;
    searchText: string;
    modelOverride?: GeminiModel;
    restoreMessages?: ChatMessage[];
  }): Promise<{ replyText?: string; cancelled?: boolean }> => {
    const restoreOnFailure = () => {
      if (!restoreMessages) return;
      setChats((prev) =>
        prev.map((c) => (c.id === chatId ? { ...c, messages: restoreMessages } : c))
      );
    };

    // Google Search grounding before sending (when web search is armed)
    const extraSystemNotices: string[] = [];
    let hintUrls: string[] = [];
    if (useWebSearch && searchText.trim()) {
      setIsSearchingWeb(true);
      try {
        const searchRes = await talkApi.webSearch(searchText, webSearchDepth);
        hintUrls = searchRes.results.map((r) => r.url).filter(Boolean);
        const formattedResults = searchRes.results
          .map((r, i) => `${i + 1}. ${r.title} (${r.url})\n${r.content}`)
          .join('\n\n');
        extraSystemNotices.push(
          `## Live Web Search Results (Google Search)\n${searchRes.answer ? `Summary: ${searchRes.answer}\n\n` : ''}${formattedResults}\n\n## Automatic Web Images\nWhenever an image, diagram, chart, photo, anatomical illustration, or real-world visual helps explain the answer, insert a standalone image slot marker on its own line in this exact format:\n[[WEB_IMAGE: concise specific Google image query & caption]]\n\nRules for [[WEB_IMAGE: ...]]:\n- Put each marker on its own line directly where the image box should appear.\n- Write a clear, descriptive 3–8 word search phrase inside the brackets (e.g., "human heart chambers anatomy diagram" or "Bohr effect oxygen hemoglobin dissociation curve") so Google image retrieval can populate the box automatically.\n- Use up to 3 relevant image boxes per reply when visuals genuinely clarify the explanation.`
        );
      } catch (err) {
        setErrorBanner((err as Error).message);
      } finally {
        setIsSearchingWeb(false);
      }
    }

    // If any stage is full (5 packages), roll Stage 1 -> Stage 2 -> Stage 3 before assembling context
    let memoryForContext = memoryRef.current[chatId] || createEmptyMemory();
    if (needsStage2Reanalysis(memoryForContext, STAGE1_SLOTS)) {
      try {
        const consolidated = await runStageReanalysis(chatId, 2, false);
        if (consolidated) {
          memoryForContext = consolidated;
        }
      } catch {
        // never block sending on consolidation failure
      }
    } else if (needsStage3Reanalysis(memoryForContext, STAGE2_SLOTS)) {
      try {
        const consolidated = await runStageReanalysis(chatId, 3, false);
        if (consolidated) {
          memoryForContext = consolidated;
        }
      } catch {
        // never block sending on consolidation failure
      }
    }

    const requestId = createId('req');
    activeRequestIdRef.current = requestId;
    setStreamingState({ requestId, chatId, text: '' });

    const assistantMsgId = createId('msg');
    const startedImageKeys = new Set<string>();
    const resolvedImageAttachments: ChatAttachment[] = [];
    let savedChatMessages: ChatMessage[] | null = null;
    let imagePersistChain = Promise.resolve();

    const attachAndPersistWebImage = (att: ChatAttachment) => {
      imagePersistChain = imagePersistChain.then(async () => {
        if (!savedChatMessages) return;
        const attKey = normalizeWebImageKey(att.caption || att.name || '');
        const targetMsg = savedChatMessages.find((m) => m.id === assistantMsgId);
        if (
          targetMsg?.attachments?.some(
            (e) =>
              e.textbookCode === 'web_image' &&
              normalizeWebImageKey(e.caption || e.name || '') === attKey
          )
        ) {
          return;
        }
        savedChatMessages = savedChatMessages.map((m) =>
          m.id === assistantMsgId
            ? { ...m, attachments: [...(m.attachments || []), att] }
            : m
        );
        const snapshot = savedChatMessages;
        setChats((prev) =>
          prev.map((c) => (c.id === chatId ? { ...c, messages: snapshot } : c))
        );
        try {
          await talkApi.updateChat(chatId, { messages: snapshot });
        } catch {
          // Keep optimistic UI state; subsequent saves will sync
        }
      });
    };

    const triggerWebImageLookups = (markdownText: string) => {
      if (!useWebSearch || !markdownText.includes('[[')) return;
      const queries = extractWebImageQueries(markdownText).slice(0, 3);
      for (const query of queries) {
        const key = normalizeWebImageKey(query);
        if (!key || startedImageKeys.has(key)) continue;
        startedImageKeys.add(key);

        setWebImageSlotsByKey((prev) => ({
          ...prev,
          [key]: { query, status: 'loading', caption: query },
        }));

        void talkApi
          .retrieveWebImage({ query, caption: query, hintUrls })
          .then((res) => {
            if (res.found && res.dataUrl) {
              const caption = (res.caption || query).trim();
              setWebImageSlotsByKey((prev) => ({
                ...prev,
                [key]: {
                  query,
                  status: 'ready',
                  dataUrl: res.dataUrl,
                  caption,
                  sourceUrl: res.sourceUrl,
                  sourceTitle: res.sourceTitle,
                },
              }));
              const att: ChatAttachment = {
                id: createId('webimg'),
                kind: 'image',
                name: (res.sourceTitle || caption).slice(0, 120),
                mimeType: res.mimeType || 'image/jpeg',
                dataUrl: res.dataUrl,
                caption,
                textbookCode: 'web_image',
              };
              resolvedImageAttachments.push(att);
              if (savedChatMessages) {
                attachAndPersistWebImage(att);
              }
              return;
            }
            setWebImageSlotsByKey((prev) => ({
              ...prev,
              [key]: { query, status: 'error', caption: query },
            }));
          })
          .catch(() => {
            setWebImageSlotsByKey((prev) => ({
              ...prev,
              [key]: { query, status: 'error', caption: query },
            }));
          });
      }
    };

    const assembled = assembleContextPrompt({
      memory: memoryForContext,
      note: notesRef.current[chatId],
      textbook: textbooksRef.current[chatId] || EMPTY_TEXTBOOK,
      questions: questionsRef.current[chatId] || [],
      messages: contextMessages,
      extraSystemNotices,
    });

    let accumulated = '';
    let resolvedReply: { replyText?: string; cancelled?: boolean } = {};

    try {
      await talkApi.streamChat(
        {
          requestId,
          chatId,
          messages: assembled.selectedMessages,
          systemPrompt: assembled.systemPrompt,
          thinkingLevel: settings.thinkingLevel,
          textbookImages: assembled.textbookImagesForLatestUser,
          model: modelOverride,
        },
        {
          onChunk: (rid, delta) => {
            if (rid !== activeRequestIdRef.current) return;
            accumulated += delta;
            setStreamingState((prev) =>
              prev && prev.requestId === rid ? { ...prev, text: prev.text + delta } : prev
            );
            triggerWebImageLookups(accumulated);
          },
          onDone: async (rid, fullText, cancelled, usage) => {
            if (rid !== activeRequestIdRef.current) return;
            activeRequestIdRef.current = null;
            setStreamingState(null);

            const finalContent = (fullText || accumulated).trim();
            resolvedReply = {
              replyText: finalContent || undefined,
              cancelled: Boolean(cancelled),
            };
            if (cancelled && restoreMessages) {
              restoreOnFailure();
              return;
            }
            if (!finalContent) {
              if (!cancelled) {
                setErrorBanner('The model returned an empty response. Please try again.');
              }
              restoreOnFailure();
              return;
            }

            triggerWebImageLookups(finalContent);

            const initialAttachments =
              resolvedImageAttachments.length > 0 ? [...resolvedImageAttachments] : undefined;
            const assistantMsg: ChatMessage = {
              id: assistantMsgId,
              role: 'assistant',
              content: finalContent,
              createdAt: Date.now(),
              ...(initialAttachments ? { attachments: initialAttachments } : {}),
              ...(usage ? { tokenUsage: usage } : {}),
            };
            const finalMessages = [...baseMessages];
            finalMessages.splice(
              Math.max(0, Math.min(insertAt, finalMessages.length)),
              0,
              assistantMsg
            );
            setChats((prev) =>
              prev.map((c) =>
                c.id === chatId ? { ...c, messages: finalMessages, updatedAt: Date.now() } : c
              )
            );
            try {
              await talkApi.updateChat(chatId, { messages: finalMessages });
            } catch (err) {
              setErrorBanner((err as Error).message || 'Failed to save assistant reply.');
            }
            savedChatMessages = finalMessages;
            for (const att of resolvedImageAttachments) {
              attachAndPersistWebImage(att);
            }

            // Background compaction runs after reply is saved & composer unlocks
            if (needsCompaction(finalMessages, memoryRef.current[chatId] || createEmptyMemory())) {
              void runMemoryCompaction(chatId, finalMessages, false);
            }
          },
          onError: (rid, error) => {
            if (rid !== activeRequestIdRef.current) return;
            activeRequestIdRef.current = null;
            setStreamingState(null);
            setErrorBanner(error);
            restoreOnFailure();
            resolvedReply = { cancelled: true };
          },
        }
      );
    } catch (err) {
      if (activeRequestIdRef.current === requestId) {
        activeRequestIdRef.current = null;
        setStreamingState(null);
        setErrorBanner((err as Error).message || 'Failed to stream response.');
      }
      restoreOnFailure();
      resolvedReply = { cancelled: true };
    }

    return resolvedReply;
  };

  const handleSendMessage = async (
    text: string,
    attachments: ChatAttachment[],
    useWebSearch: boolean,
    onDispatched?: () => void
  ): Promise<{ replyText?: string; cancelled?: boolean } | void> => {
    if (!activeChat) return;
    const targetChat = chatsRef.current.find((c) => c.id === activeChat.id) ?? activeChat;
    const chatId = targetChat.id;
    const prevMessages = targetChat.messages;
    const prevTitle = targetChat.title;
    setErrorBanner(null);

    const userMsg: ChatMessage = {
      id: createId('msg'),
      role: 'user',
      content: text,
      createdAt: Date.now(),
      attachments: attachments.length > 0 ? attachments : undefined,
    };

    const messagesWithUser = [...prevMessages, userMsg];
    const nextTitle =
      prevMessages.length === 0 && prevTitle.startsWith('Study Session')
        ? text.slice(0, 42) || prevTitle
        : prevTitle;

    setChats((prev) =>
      prev.map((c) =>
        c.id === chatId
          ? { ...c, title: nextTitle, messages: messagesWithUser, updatedAt: Date.now() }
          : c
      )
    );
    try {
      await talkApi.updateChat(chatId, { title: nextTitle, messages: messagesWithUser });
    } catch (err) {
      setChats((prev) =>
        prev.map((c) =>
          c.id === chatId
            ? {
                ...c,
                title: prevTitle,
                messages: c.messages.filter((m) => m.id !== userMsg.id),
              }
            : c
        )
      );
      setErrorBanner((err as Error).message || 'Failed to save your message.');
      throw err;
    }
    onDispatched?.();

    // Check direct chat intents (no AI call)
    const intent = parseChatIntent(text);
    if (intent && attachments.length === 0) {
      try {
        let confirmation: string | null = null;
        if (intent.type === 'add_last_question') {
          const lastAssistant = [...prevMessages]
            .reverse()
            .find((m) => m.role === 'assistant' && !m.memoryStage);
          const parsed = lastAssistant ? parseQaSuggestions(lastAssistant.content) : [];
          const existing = questionsRef.current[chatId] || [];
          const nextToAdd = parsed.find(
            (p) => !existing.some((q) => q.question.trim().toLowerCase() === p.question.trim().toLowerCase())
          ) ?? parsed[0];
          if (nextToAdd) {
            await addQuestionAndCard(chatId, nextToAdd.question, nextToAdd.answer);
            confirmation = `Saved question to your Questions list and created an EXAM flashcard:\n"${nextToAdd.question}"`;
          }
        } else if (intent.type === 'delete_question') {
          const list = questionsRef.current[chatId] || [];
          const target = list[intent.index - 1];
          if (target) {
            await deleteQuestionAndCard(chatId, target.id);
            confirmation = `Deleted question ${intent.index}: "${target.question}"`;
          } else {
            confirmation = `Question ${intent.index} does not exist (there are ${list.length} saved questions).`;
          }
        } else if (intent.type === 'change_question') {
          const list = questionsRef.current[chatId] || [];
          const target = list[intent.index - 1];
          if (target) {
            await updateQuestionAndCard(chatId, target.id, intent.newQuestion, target.answer);
            confirmation = `Updated question ${intent.index} to:\n"${intent.newQuestion}"`;
          } else {
            confirmation = `Question ${intent.index} does not exist (there are ${list.length} saved questions).`;
          }
        }

        if (confirmation !== null) {
          const replyMsg: ChatMessage = {
            id: createId('msg'),
            role: 'assistant',
            content: confirmation,
            createdAt: Date.now(),
          };
          const updatedMessages = [...messagesWithUser, replyMsg];
          setChats((prev) =>
            prev.map((c) => (c.id === chatId ? { ...c, messages: updatedMessages, updatedAt: Date.now() } : c))
          );
          await talkApi.updateChat(chatId, { messages: updatedMessages });
          return { replyText: confirmation };
        }
      } catch (err) {
        setErrorBanner((err as Error).message || 'Failed to update saved questions.');
        return { cancelled: true };
      }
    }

    return streamAssistantReply({
      chatId,
      baseMessages: messagesWithUser,
      insertAt: messagesWithUser.length,
      contextMessages: messagesWithUser,
      useWebSearch,
      searchText: text,
    });
  };

  // Regenerate the latest assistant reply (or answer the latest unanswered user
  // message). Passing a model retries the same turn with a different model.
  const handleRetryChatMessage = async (
    messageId: string,
    modelOverride?: GeminiModel
  ): Promise<void> => {
    if (!activeChat || activeRequestIdRef.current) return;
    const targetChat = chatsRef.current.find((c) => c.id === activeChat.id) ?? activeChat;
    const chatId = targetChat.id;
    const previousMessages = targetChat.messages;
    const targetIndex = previousMessages.findIndex((m) => m.id === messageId);
    if (targetIndex < 0) return;
    const target = previousMessages[targetIndex];
    if (target.role === 'system' || target.memoryStage) return;

    let lastUserIndex = -1;
    for (let i = previousMessages.length - 1; i >= 0; i--) {
      const msg = previousMessages[i];
      if (msg.role === 'user' && !msg.memoryStage) {
        lastUserIndex = i;
        break;
      }
    }
    if (lastUserIndex < 0) return;

    const nextMsg = previousMessages[lastUserIndex + 1];
    const replyIndex =
      nextMsg?.role === 'assistant' && !nextMsg.memoryStage ? lastUserIndex + 1 : -1;

    if (target.role === 'user') {
      if (targetIndex !== lastUserIndex) return;
    } else if (targetIndex !== replyIndex) {
      return;
    }

    const contextMessages = previousMessages.slice(0, lastUserIndex + 1);
    const baseMessages =
      replyIndex >= 0
        ? [
            ...previousMessages.slice(0, replyIndex),
            ...previousMessages.slice(replyIndex + 1),
          ]
        : previousMessages;
    const insertAt = replyIndex >= 0 ? replyIndex : previousMessages.length;

    setErrorBanner(null);
    setChats((prev) =>
      prev.map((c) => (c.id === chatId ? { ...c, messages: baseMessages } : c))
    );

    await streamAssistantReply({
      chatId,
      baseMessages,
      insertAt,
      contextMessages,
      useWebSearch: webSearchArmed,
      searchText: previousMessages[lastUserIndex]?.content || '',
      modelOverride,
      restoreMessages: previousMessages,
    });
  };

  const handleProcessChatFiles = async (files: FileList | File[]) => {
    if (!activeChatId) return;
    const targetChatId = activeChatId;
    const existingCount = (attachmentsByChat[targetChatId] || []).length;
    const { attachments: nextAttachments, errors } = await processSelectedFiles(files, {
      existingAttachmentCount: existingCount,
      geminiModel: settings.geminiModel,
      onStatus: setFileProcessingStatus,
    });
    if (nextAttachments.length > 0) {
      setAttachmentsByChat((prev) => ({
        ...prev,
        [targetChatId]: [...(prev[targetChatId] || []), ...nextAttachments],
      }));
      scrollToMobilePane('chat');
    }
    if (errors.length > 0) {
      setErrorBanner(errors[0]);
    }
  };

  const scrollToMobilePane = (pane: 'chat' | 'panel', behavior: ScrollBehavior = 'smooth') => {
    mobilePaneRef.current = pane;
    setMobilePane(pane);
    const el = splitContainerRef.current;
    if (!el || window.innerWidth >= 768) return;
    el.scrollTo({
      left: pane === 'panel' ? el.clientWidth : 0,
      behavior,
    });
  };

  useEffect(() => {
    const syncScrollOnResize = () => {
      const el = splitContainerRef.current;
      if (!el) return;
      if (window.innerWidth >= 768) {
        if (el.scrollLeft !== 0) el.scrollLeft = 0;
      } else {
        const target = mobilePaneRef.current === 'panel' ? el.clientWidth : 0;
        if (Math.abs(el.scrollLeft - target) > 2) {
          el.scrollLeft = target;
        }
      }
    };
    window.addEventListener('resize', syncScrollOnResize);
    return () => window.removeEventListener('resize', syncScrollOnResize);
  }, []);

  const handleSplitScroll = () => {
    const el = splitContainerRef.current;
    if (!el || window.innerWidth >= 768 || el.clientWidth <= 0) return;
    const nextPane: 'chat' | 'panel' = el.scrollLeft > el.clientWidth * 0.5 ? 'panel' : 'chat';
    if (nextPane !== mobilePaneRef.current) {
      mobilePaneRef.current = nextPane;
      setMobilePane(nextPane);
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const rootStyle = document.documentElement.style;
    const syncViewportHeight = () => {
      const vv = window.visualViewport;
      if (!vv) {
        rootStyle.removeProperty('--app-dvh');
        return;
      }
      if (Math.abs((vv.scale ?? 1) - 1) > 0.05) {
        rootStyle.removeProperty('--app-dvh');
        return;
      }
      rootStyle.setProperty('--app-dvh', `${Math.round(vv.height)}px`);
    };
    syncViewportHeight();
    window.addEventListener('resize', syncViewportHeight);
    window.visualViewport?.addEventListener('resize', syncViewportHeight);
    return () => {
      window.removeEventListener('resize', syncViewportHeight);
      window.visualViewport?.removeEventListener('resize', syncViewportHeight);
      rootStyle.removeProperty('--app-dvh');
    };
  }, []);

  if (!isAuthReady) {
    return (
      <div className="talk-frame-shell h-full flex items-center justify-center text-sm text-slate-500 dark:text-slate-400">
        Connecting to study workspace…
      </div>
    );
  }

  if (!user && !localMode) {
    return (
      <AuthGate
        isSigningIn={isSigningIn}
        authError={authError}
        onSignInWithGoogle={signInWithGoogle}
      />
    );
  }

  return (
    <div className="talk-frame-shell h-full flex flex-col text-slate-900 dark:text-slate-100 overflow-hidden">
      {/* Slim top chrome bar on the frame: chat controls left, right-panel tabs
          and window controls right. The header itself is the frameless drag
          region; every button inside opts out with no-drag. */}
      <header
        className="talk-topbar relative"
        style={{ '--left-pane-width': `${leftPanePct}%` } as CSSProperties}
      >
        <WorkspaceRail
          showSessionButton={!isDrawerOpen && !isDrawerPinned}
          onOpenSessionDrawer={() => setIsDrawerOpen(true)}
          webSearchArmed={webSearchArmed}
          webSearchDepth={webSearchDepth}
          onSelectWebSearchDepth={setWebSearchDepth}
          onToggleWebSearch={() => setWebSearchArmed((v) => !v)}
          ttsEnabled={settings.ttsEnabled}
          onToggleTts={() => void handleToggleTtsEnabled()}
          geminiModel={settings.geminiModel}
          thinkingLevel={settings.thinkingLevel}
          onSelectThinkingLevel={handleSelectThinkingLevel}
          tokenMetrics={tokenMetrics}
          onOpenSettings={() => setIsSettingsOpen((v) => !v)}
          settingsOpen={isSettingsOpen}
        />
        {/* Tab selector: docked in the top bar, centered over the right panel */}
        <div
          className="absolute top-1/2"
          style={{
            left: 'calc(var(--left-pane-width, 50%) + (100% - var(--left-pane-width, 50%)) / 2)',
            transform: 'translate(-50%, -50%)',
          }}
        >
          <RightPanelSwitcher
            activeTab={activeTab}
            onSelectTab={setActiveTab}
            isCompacting={Boolean(
              activeChatId &&
                (compactingChatId === activeChatId || consolidatingChatId === activeChatId)
            )}
            memoryError={activeMemory.lastError}
          />
        </div>
        <div className="flex-1" />
        <WindowControls />
      </header>
      <div className="relative flex-1 min-h-0 flex px-[var(--gutter-size)] pb-[var(--gutter-size)]">
        <ChatManagerDrawer
          chats={chats}
          activeChatId={activeChatId}
          isOpen={isDrawerOpen}
          isPinned={isDrawerPinned}
          isFirebaseConnected={Boolean(user)}
          userDisplayName={user?.displayName}
          userEmail={user?.email}
          onSignInWithGoogle={signInWithGoogle}
          onSignOut={signOutUser}
          onCloseDrawer={() => setIsDrawerOpen(false)}
          onTogglePin={() => {
            setIsDrawerPinned((p) => {
              const next = !p;
              setIsDrawerOpen(next);
              return next;
            });
          }}
          onSelectChat={handleSelectChat}
          onCreateChat={handleCreateChat}
          onRenameChat={handleRenameChat}
          onDeleteChat={handleDeleteChat}
        />

        <main className="relative flex-1 min-w-0 min-h-0 flex flex-col">
          {isLoading || !activeChat ? (
            <div className="flex-1 flex items-center justify-center text-sm text-slate-500 dark:text-slate-400">
              Loading study workspace…
            </div>
          ) : (
            /* Two-Section Split Workspace: Side-by-side on desktop, horizontal swipe between Chat and Study Panel on mobile */
            <div
              ref={splitContainerRef}
                onScroll={handleSplitScroll}
                style={{ '--left-pane-width': `${leftPanePct}%` } as CSSProperties}
                data-mobile-pane={mobilePane}
                className="relative flex-1 min-h-0 flex flex-row overflow-x-auto overflow-y-hidden snap-x snap-mandatory overscroll-x-contain no-scrollbar md:overflow-hidden"
              >
                {/* Left Side: Always-open Chat */}
                <section
                  aria-label="Chat workspace"
                  className="talk-panel w-full shrink-0 snap-start snap-always min-w-0 min-h-0 flex flex-col overflow-hidden md:w-[var(--left-pane-width)] md:shrink-0"
                >
                  <ChatTab
                    chatId={activeChat.id}
                    chatTitle={activeChat.title}
                    messages={activeChat.messages}
                    savedQuestions={activeQuestions}
                    streamingText={
                      streamingState && streamingState.chatId === activeChat.id
                        ? streamingState.text
                        : null
                    }
                    isStreaming={Boolean(streamingState && streamingState.chatId === activeChat.id)}
                    isSearchingWeb={isSearchingWeb}
                    fileProcessingStatus={fileProcessingStatus}
                    errorBanner={errorBanner}
                    onDismissError={() => setErrorBanner(null)}
                    input={chatInput}
                    onChangeInput={(val) =>
                      setDraftByChat((prev) => ({ ...prev, [activeChat.id]: val }))
                    }
                    attachments={pendingAttachments}
                    onRemoveAttachment={(id) =>
                      setAttachmentsByChat((prev) => ({
                        ...prev,
                        [activeChat.id]: (prev[activeChat.id] || []).filter(
                          (item) => item.id !== id
                        ),
                      }))
                    }
                    onClearAttachments={() =>
                      setAttachmentsByChat((prev) => ({ ...prev, [activeChat.id]: [] }))
                    }
                    onProcessFiles={handleProcessChatFiles}
                    webSearchArmed={webSearchArmed}
                    onSendMessage={handleSendMessage}
                    onCancelStream={handleCancelStream}
                    onDeleteMessage={handleDeleteChatMessage}
                    onDeleteMessageAttachment={handleDeleteChatMessageAttachment}
                    onRetryMessage={handleRetryChatMessage}
                    currentModel={settings.geminiModel}
                    onToggleSuggestedQa={handleToggleSuggestedQa}
                    onTranscribeAudio={async (blob, previousTranscript) => {
                      const res = await talkApi.transcribeAudio(blob, { previousTranscript });
                      return res.text;
                    }}
                    ttsVoice={settings.ttsVoice}
                    ttsEnabled={settings.ttsEnabled}
                    liveSttModel={settings.liveSttModel ?? 'gemini-transcribe-live-1'}
                    hideUserMessages={settings.hideUserMessages ?? false}
                    webImagesByKey={webImageSlotsByKey}
                    onScrollContainerChange={setChatScrollEl}
                  />
                  <SettingsModal
                    isOpen={isSettingsOpen}
                    currentGeminiModel={settings.geminiModel}
                    currentTextbookModel={settings.textbookModel ?? settings.geminiModel}
                    currentThinkingLevel={settings.thinkingLevel}
                    currentTtsVoice={settings.ttsVoice}
                    currentTtsEnabled={settings.ttsEnabled}
                    currentLiveSttModel={settings.liveSttModel ?? 'gemini-transcribe-live-1'}
                    currentFullscreen={settings.fullscreen ?? false}
                    currentHideUserMessages={settings.hideUserMessages ?? false}
                    isFirebaseConnected={Boolean(user)}
                    userDisplayName={user?.displayName}
                    userEmail={user?.email}
                    onSignInWithGoogle={signInWithGoogle}
                    onSignOut={signOutUser}
                    onSave={handleSaveSettings}
                    onClose={() => setIsSettingsOpen(false)}
                  />
                </section>

                {/* Unified Split Grip (horizontal resize) & Left-Chat Scroller (vertical thumb) */}
                <SplitScrollDivider
                  chatScrollEl={chatScrollEl}
                  containerEl={splitContainerRef.current}
                  onChangeLeftPanePct={setLeftPanePct}
                  onResetSplit={() => setLeftPanePct(50)}
                />

                {/* Right Side: Notepad / Textbook / Questions / Memory */}
                <section
                  aria-label="Study reference workspace"
                  className="talk-panel w-full shrink-0 snap-start snap-always min-w-0 min-h-0 flex flex-col overflow-hidden md:w-auto md:flex-1 md:shrink"
                >
                  {activeTab === 'notes' ? (
                    <NotesTab
                      key={`notes_${activeChat.id}`}
                      chatId={activeChat.id}
                      note={activeNote}
                      onSaveNote={handleSaveNote}
                      onNoteDraftChange={handleDraftNoteChange}
                    />
                  ) : activeTab === 'textbook' ? (
                    <TextbookTab
                      key={`textbook_${activeChat.id}`}
                      chatId={activeChat.id}
                      storageScope={storageScope}
                      textbook={activeTextbook}
                      geminiModel={settings.textbookModel ?? settings.geminiModel}
                      onSaveTextbook={handleSaveTextbook}
                    />
                  ) : activeTab === 'questions' ? (
                    <QuestionsTab
                      key={`questions_${activeChat.id}`}
                      chatId={activeChat.id}
                      questions={activeQuestions}
                      cards={activeCards}
                      onAddQuestion={(q, a) => addQuestionAndCard(activeChat.id, q, a)}
                      onUpdateQuestion={(id, q, a) => updateQuestionAndCard(activeChat.id, id, q, a)}
                      onDeleteQuestion={(id) => deleteQuestionAndCard(activeChat.id, id)}
                    />
                  ) : (
                    <MemoryPanel
                      key={`memory_${activeChat.id}`}
                      chatId={activeChat.id}
                      memory={activeMemory}
                      messages={activeChat.messages}
                      isCompacting={Boolean(activeChatId && compactingChatId === activeChatId)}
                      isConsolidating={Boolean(activeChatId && consolidatingChatId === activeChatId)}
                      onCompactNow={() => {
                        void runMemoryCompaction(activeChat.id, activeChat.messages, true);
                      }}
                      onConsolidateNow={(targetStage = 2) => {
                        void runStageReanalysis(activeChat.id, targetStage, true);
                      }}
                      onClearConsolidated={handleClearConsolidatedMemory}
                      onDeletePack={handleDeletePack}
                    />
                  )}
                </section>
              </div>
          )}
        </main>
      </div>

      {/* Settings popover is rendered inside the left island (see ChatTab section). */}
    </div>
  );
}
