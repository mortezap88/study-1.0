import type { ModeTab } from '../types/talk';

export interface TextbookScrollPosition {
  scrollTop: number;
  maxScrollTop: number;
  anchorNodeId?: string;
  anchorOffsetPx?: number;
  anchorHeightPx?: number;
  updatedAt: number;
}

export interface WorkspaceUiState {
  activeChatId: string | null;
  activeTab: ModeTab;
  updatedAt: number;
}

const SCROLL_STORAGE_PREFIX = 'talk_textbook_scroll_v1:';
const UI_STORAGE_PREFIX = 'talk_workspace_ui_v1:';
const VALID_TABS: readonly ModeTab[] = ['notes', 'textbook', 'questions', 'memory'];

const memoryScrollStore = new Map<string, TextbookScrollPosition>();
const memoryUiStore = new Map<string, WorkspaceUiState>();

function resolveScope(scope?: string): string {
  const cleaned = (scope || '').trim();
  return cleaned || 'local';
}

function resolveStorage(customStorage?: Storage | null): Storage | null {
  if (customStorage !== undefined) return customStorage;
  if (typeof localStorage !== 'undefined') return localStorage;
  return null;
}

function getScrollKey(scope: string | undefined, chatId: string): string {
  return `${SCROLL_STORAGE_PREFIX}${resolveScope(scope)}:${chatId}`;
}

function getUiKey(scope: string | undefined): string {
  return `${UI_STORAGE_PREFIX}${resolveScope(scope)}`;
}

export function saveTextbookScrollPosition(
  scope: string | undefined,
  chatId: string,
  pos: TextbookScrollPosition,
  storageOverride?: Storage | null
): void {
  if (!chatId) return;
  const sanitized: TextbookScrollPosition = {
    scrollTop: Math.max(0, Math.round(pos.scrollTop)),
    maxScrollTop: Math.max(0, Math.round(pos.maxScrollTop)),
    ...(pos.anchorNodeId ? { anchorNodeId: pos.anchorNodeId } : {}),
    ...(typeof pos.anchorOffsetPx === 'number' && Number.isFinite(pos.anchorOffsetPx)
      ? { anchorOffsetPx: Math.round(pos.anchorOffsetPx * 10) / 10 }
      : {}),
    ...(typeof pos.anchorHeightPx === 'number' && Number.isFinite(pos.anchorHeightPx)
      ? { anchorHeightPx: Math.max(0, Math.round(pos.anchorHeightPx)) }
      : {}),
    updatedAt: pos.updatedAt || Date.now(),
  };
  const key = getScrollKey(scope, chatId);
  memoryScrollStore.set(key, sanitized);
  const store = resolveStorage(storageOverride);
  if (store) {
    try {
      store.setItem(key, JSON.stringify(sanitized));
    } catch {
      // Ignore storage quota/private mode errors safely
    }
  }
}

export function loadTextbookScrollPosition(
  scope: string | undefined,
  chatId: string,
  storageOverride?: Storage | null
): TextbookScrollPosition | null {
  if (!chatId) return null;
  const key = getScrollKey(scope, chatId);
  const store = resolveStorage(storageOverride);
  if (store) {
    try {
      const raw = store.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<TextbookScrollPosition>;
        if (typeof parsed.scrollTop === 'number' && Number.isFinite(parsed.scrollTop)) {
          const normalized: TextbookScrollPosition = {
            scrollTop: Math.max(0, parsed.scrollTop),
            maxScrollTop:
              typeof parsed.maxScrollTop === 'number' && Number.isFinite(parsed.maxScrollTop)
                ? Math.max(0, parsed.maxScrollTop)
                : 0,
            ...(typeof parsed.anchorNodeId === 'string' && parsed.anchorNodeId
              ? { anchorNodeId: parsed.anchorNodeId }
              : {}),
            ...(typeof parsed.anchorOffsetPx === 'number' && Number.isFinite(parsed.anchorOffsetPx)
              ? { anchorOffsetPx: parsed.anchorOffsetPx }
              : {}),
            ...(typeof parsed.anchorHeightPx === 'number' && Number.isFinite(parsed.anchorHeightPx)
              ? { anchorHeightPx: Math.max(0, parsed.anchorHeightPx) }
              : {}),
            updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
          };
          memoryScrollStore.set(key, normalized);
          return normalized;
        }
      }
    } catch {
      // Fall back to in-memory cache
    }
  }
  return memoryScrollStore.get(key) ?? null;
}

export function clearTextbookScrollPosition(
  scope: string | undefined,
  chatId: string,
  storageOverride?: Storage | null
): void {
  if (!chatId) return;
  const key = getScrollKey(scope, chatId);
  memoryScrollStore.delete(key);
  const store = resolveStorage(storageOverride);
  if (store) {
    try {
      store.removeItem(key);
    } catch {
      // Ignore storage errors
    }
  }
}

export function saveWorkspaceUiState(
  scope: string | undefined,
  state: WorkspaceUiState,
  storageOverride?: Storage | null
): void {
  const key = getUiKey(scope);
  const sanitized: WorkspaceUiState = {
    activeChatId: state.activeChatId || null,
    activeTab: VALID_TABS.includes(state.activeTab) ? state.activeTab : 'textbook',
    updatedAt: state.updatedAt || Date.now(),
  };
  memoryUiStore.set(key, sanitized);
  const store = resolveStorage(storageOverride);
  if (store) {
    try {
      store.setItem(key, JSON.stringify(sanitized));
    } catch {
      // Ignore storage errors
    }
  }
}

export function loadWorkspaceUiState(
  scope: string | undefined,
  storageOverride?: Storage | null
): WorkspaceUiState | null {
  const key = getUiKey(scope);
  const store = resolveStorage(storageOverride);
  if (store) {
    try {
      const raw = store.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<WorkspaceUiState>;
        const activeTab = VALID_TABS.includes(parsed.activeTab as ModeTab)
          ? (parsed.activeTab as ModeTab)
          : 'textbook';
        const normalized: WorkspaceUiState = {
          activeChatId: typeof parsed.activeChatId === 'string' && parsed.activeChatId ? parsed.activeChatId : null,
          activeTab,
          updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
        };
        memoryUiStore.set(key, normalized);
        return normalized;
      }
    } catch {
      // Fall back to memory store
    }
  }
  return memoryUiStore.get(key) ?? null;
}

export function computeRestoredScrollTop(params: {
  saved: TextbookScrollPosition;
  currentMaxScrollTop: number;
  currentAnchorTopInScrollPx?: number | null;
  currentAnchorHeightPx?: number | null;
}): number {
  const { saved, currentMaxScrollTop, currentAnchorTopInScrollPx, currentAnchorHeightPx } = params;
  const clamp = (val: number) => Math.max(0, Math.min(currentMaxScrollTop, Math.round(val)));
  if (currentMaxScrollTop <= 0) return 0;
  if (saved.scrollTop <= 0) return 0;

  // When layout height matches closely, preserve exact pixel scrollTop
  if (saved.maxScrollTop > 0 && Math.abs(currentMaxScrollTop - saved.maxScrollTop) <= 8) {
    return clamp(saved.scrollTop);
  }

  // Otherwise prefer anchored node offset so resized panes/windows still land on the exact paragraph
  if (
    typeof currentAnchorTopInScrollPx === 'number' &&
    Number.isFinite(currentAnchorTopInScrollPx)
  ) {
    const rawOffset = saved.anchorOffsetPx ?? 0;
    const scaledOffset =
      saved.anchorHeightPx &&
      saved.anchorHeightPx > 0 &&
      currentAnchorHeightPx &&
      currentAnchorHeightPx > 0
        ? rawOffset * (currentAnchorHeightPx / saved.anchorHeightPx)
        : rawOffset;
    return clamp(currentAnchorTopInScrollPx + scaledOffset);
  }

  return clamp(saved.scrollTop);
}
