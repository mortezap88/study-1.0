import { useEffect, useRef, type RefObject } from 'react';
import { scrollDebug } from '../utils/scrollDebug';

const STORAGE_PREFIX = 'talk.scroll.v1:';
const RESTORE_DEADLINE_MS = 10_000;
const RESTORE_RETRY_MS = 100;
const SETTLE_STABLE_TICKS = 5;
const SUPPRESS_SAVE_MS = 180;

interface SavedScroll {
  top: number;
  anchor?: string;
  anchorOffset?: number;
}

function readSavedScroll(key: string): SavedScroll | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0) {
      return { top: parsed };
    }
    if (parsed && typeof parsed === 'object') {
      const value = parsed as Partial<SavedScroll>;
      if (typeof value.top === 'number' && Number.isFinite(value.top) && value.top >= 0) {
        return {
          top: value.top,
          ...(typeof value.anchor === 'string' && value.anchor ? { anchor: value.anchor } : {}),
          ...(typeof value.anchorOffset === 'number' && Number.isFinite(value.anchorOffset)
            ? { anchorOffset: value.anchorOffset }
            : {}),
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function writeSavedScroll(key: string, value: SavedScroll) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
  } catch {
    // Storage unavailable or full: scrolling still works, it just won't persist.
  }
}

function escapeAttributeValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

interface PersistedScrollOptions {
  /** Data attribute identifying stable anchor rows (e.g. message ids). */
  anchorAttribute?: string;
}

/**
 * Remembers the vertical scroll position of a scrollable element per key
 * (chat / document) and restores it exactly on mount or key change.
 *
 * When an anchor attribute is provided, the first visible row is stored with
 * its pixel offset, so late layout changes above the viewport (images, fonts)
 * still land on the same row. Restoration keeps settling while content loads
 * and stops immediately if the user scrolls or types.
 */
export function usePersistedScroll<T extends HTMLElement>(
  key: string | null | undefined,
  ref: RefObject<T | null>,
  options?: PersistedScrollOptions,
) {
  const anchorAttribute = options?.anchorAttribute;
  const activeKeyRef = useRef<string | null | undefined>(key);
  activeKeyRef.current = key;

  useEffect(() => {
    const el = ref.current;
    if (!el || !key) return;

    const saved = readSavedScroll(key);
    scrollDebug('persist:effect', {
      key,
      savedTop: saved?.top ?? null,
      savedAnchor: saved?.anchor ?? null,
      top: Math.round(el.scrollTop),
      max: el.scrollHeight - el.clientHeight,
    });
    let disposed = false;
    let userTookOver = false;
    let restoring = saved !== null;
    let suppressSaveUntil = 0;
    let retryTimer: number | null = null;
    let saveTimer: number | null = null;
    let lastSaveAt = 0;

    const stopRestoring = () => {
      userTookOver = true;
      restoring = false;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const findAnchor = (id: string): Element | null => {
      if (!anchorAttribute) return null;
      return el.querySelector(`[${anchorAttribute}="${escapeAttributeValue(id)}"]`);
    };

    const resolveTarget = (): { target: number; anchored: boolean } | null => {
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      if (!saved) return null;
      if (saved.anchor && anchorAttribute) {
        const node = findAnchor(saved.anchor);
        if (node) {
          const containerRect = el.getBoundingClientRect();
          const nodeRect = node.getBoundingClientRect();
          const nodeTopInScroll = el.scrollTop + (nodeRect.top - containerRect.top);
          const offset = saved.anchorOffset ?? 0;
          return {
            target: Math.max(0, Math.min(maxScroll, nodeTopInScroll - offset)),
            anchored: true,
          };
        }
      }
      return { target: Math.min(saved.top, maxScroll), anchored: false };
    };

    if (saved) {
      const deadline = performance.now() + RESTORE_DEADLINE_MS;
      let lastHeight = -1;
      let stableTicks = 0;

      const attemptRestore = () => {
        if (disposed || userTookOver) return;
        const resolved = resolveTarget();
        if (resolved === null) return;
        const { target, anchored } = resolved;
        if (Math.abs(el.scrollTop - target) > 1) {
          scrollDebug('persist:apply', {
            key,
            target: Math.round(target),
            top: Math.round(el.scrollTop),
            max: el.scrollHeight - el.clientHeight,
            anchored,
          });
          suppressSaveUntil = performance.now() + SUPPRESS_SAVE_MS;
          el.scrollTop = target;
        }
        const height = el.scrollHeight;
        if (height === lastHeight) {
          stableTicks += 1;
        } else {
          lastHeight = height;
          stableTicks = 0;
        }
        // Never declare success before the content can actually reach the saved
        // spot: with an anchor that means the anchor node must exist; without
        // one the content must be at least as tall as the saved offset. This
        // prevents settling at 0 while messages/documents are still loading.
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        const reachable = saved.anchor && anchorAttribute ? anchored : maxScroll >= saved.top - 1;
        const settled =
          reachable && Math.abs(el.scrollTop - target) <= 1 && stableTicks >= SETTLE_STABLE_TICKS;
        if (settled) {
          restoring = false;
          scrollDebug('persist:settled', { key, top: Math.round(el.scrollTop) });
          return;
        }
        if (performance.now() < deadline) {
          retryTimer = window.setTimeout(attemptRestore, RESTORE_RETRY_MS);
        } else {
          restoring = false;
          scrollDebug('persist:deadline', {
            key,
            top: Math.round(el.scrollTop),
            target: Math.round(target),
            reachable,
          });
        }
      };
      attemptRestore();
    }

    const capture = (): SavedScroll => {
      const position: SavedScroll = { top: el.scrollTop };
      if (anchorAttribute) {
        const containerRect = el.getBoundingClientRect();
        const anchors = el.querySelectorAll(`[${anchorAttribute}]`);
        for (const node of Array.from(anchors)) {
          const rect = node.getBoundingClientRect();
          if (rect.bottom > containerRect.top + 1) {
            const value = node.getAttribute(anchorAttribute);
            if (value) {
              position.anchor = value;
              position.anchorOffset = rect.top - containerRect.top;
            }
            break;
          }
        }
      }
      return position;
    };

    const onScroll = () => {
      if (disposed) return;
      // Ignore clamp scroll events fired while the container is swapping to another
      // key's content (chat switch): they would overwrite the position we just left.
      if (activeKeyRef.current !== key) return;
      if (performance.now() < suppressSaveUntil) return;
      if (restoring) return;
      const persist = () => {
        if (disposed || restoring) return;
        lastSaveAt = performance.now();
        const captured = capture();
        scrollDebug('persist:save', { key, ...captured });
        writeSavedScroll(key, captured);
      };
      if (performance.now() - lastSaveAt >= 80) {
        persist();
      } else if (saveTimer === null) {
        saveTimer = window.setTimeout(() => {
          saveTimer = null;
          persist();
        }, 80);
      }
    };

    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('wheel', stopRestoring, { passive: true });
    el.addEventListener('touchstart', stopRestoring, { passive: true });
    el.addEventListener('pointerdown', stopRestoring);
    el.addEventListener('keydown', stopRestoring);

    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (saveTimer !== null) window.clearTimeout(saveTimer);
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', stopRestoring);
      el.removeEventListener('touchstart', stopRestoring);
      el.removeEventListener('pointerdown', stopRestoring);
      el.removeEventListener('keydown', stopRestoring);
    };
  }, [key, ref, anchorAttribute]);
}


