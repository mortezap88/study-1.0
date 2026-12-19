import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  computeScrollTopFromThumbDrag,
  computeScrollTopFromTrackClick,
  computeSplitThumbMetrics,
  resolveDividerDragIntent,
  type DividerDragIntent,
} from '../utils/splitScrollBar';

interface SplitScrollDividerProps {
  chatScrollEl: HTMLDivElement | null;
  containerEl: HTMLDivElement | null;
  onChangeLeftPanePct: (nextPct: number) => void;
  onResetSplit: () => void;
}

export function SplitScrollDivider({
  chatScrollEl,
  containerEl,
  onChangeLeftPanePct,
  onResetSplit,
}: SplitScrollDividerProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const [activeIntent, setActiveIntent] = useState<'idle' | 'resize' | 'scroll'>('idle');
  const [isScrollable, setIsScrollable] = useState(false);

  const metricsRef = useRef(
    computeSplitThumbMetrics({
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      trackHeight: 0,
    })
  );
  const trackClickTimerRef = useRef<number | null>(null);

  const syncThumb = useCallback(() => {
    const trackEl = trackRef.current;
    const thumbEl = thumbRef.current;
    if (!trackEl || !thumbEl) return;

    const trackHeight = trackEl.clientHeight;
    const metrics = chatScrollEl
      ? computeSplitThumbMetrics({
          scrollTop: chatScrollEl.scrollTop,
          scrollHeight: chatScrollEl.scrollHeight,
          clientHeight: chatScrollEl.clientHeight,
          trackHeight,
        })
      : computeSplitThumbMetrics({
          scrollTop: 0,
          scrollHeight: 0,
          clientHeight: 0,
          trackHeight,
        });

    metricsRef.current = metrics;
    setIsScrollable((prev) => (prev === metrics.scrollable ? prev : metrics.scrollable));

    thumbEl.style.height = `${Math.round(metrics.thumbHeight * 10) / 10}px`;
    thumbEl.style.transform = `translate3d(-50%, ${Math.round(metrics.thumbTop * 10) / 10}px, 0)`;
  }, [chatScrollEl]);

  useEffect(() => {
    syncThumb();

    const trackEl = trackRef.current;
    let rafId: number | null = null;
    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        syncThumb();
      });
    };

    const onScroll = () => syncThumb();
    if (chatScrollEl) {
      chatScrollEl.addEventListener('scroll', onScroll, { passive: true });
    }

    const ro =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;
    if (ro && trackEl) ro.observe(trackEl);
    if (ro && chatScrollEl) {
      ro.observe(chatScrollEl);
      for (const child of Array.from(chatScrollEl.children)) {
        ro.observe(child);
      }
    }

    const mo =
      typeof MutationObserver !== 'undefined' && chatScrollEl
        ? new MutationObserver(scheduleSync)
        : null;
    if (mo && chatScrollEl) {
      mo.observe(chatScrollEl, { childList: true, subtree: true, characterData: true });
    }

    window.addEventListener('resize', scheduleSync);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (chatScrollEl) {
        chatScrollEl.removeEventListener('scroll', onScroll);
      }
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', scheduleSync);
    };
  }, [chatScrollEl, syncThumb]);

  useEffect(() => {
    return () => {
      if (trackClickTimerRef.current !== null) {
        window.clearTimeout(trackClickTimerRef.current);
      }
    };
  }, []);

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();

    if (trackClickTimerRef.current !== null) {
      window.clearTimeout(trackClickTimerRef.current);
      trackClickTimerRef.current = null;
    }

    const thumbEl = thumbRef.current;
    const trackEl = trackRef.current;
    if (!trackEl) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const thumbRect = thumbEl?.getBoundingClientRect();
    const startedOnThumb = Boolean(
      thumbEl &&
        (e.target === thumbEl ||
          (thumbRect &&
            startY >= thumbRect.top - 6 &&
            startY <= thumbRect.bottom + 6))
    );

    const startScrollTop = chatScrollEl?.scrollTop ?? 0;
    const startMetrics = metricsRef.current;
    let lockedIntent: DividerDragIntent = 'pending';

    const updateSplitWidth = (clientX: number) => {
      if (!containerEl) return;
      const rect = containerEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const rawPct = ((clientX - rect.left) / rect.width) * 100;
      const clamped = Math.min(72, Math.max(30, Math.round(rawPct * 10) / 10));
      onChangeLeftPanePct(clamped);
    };

    const updateChatScroll = (clientY: number) => {
      if (!chatScrollEl) return;
      const latestMaxScroll = Math.max(0, chatScrollEl.scrollHeight - chatScrollEl.clientHeight);
      const latestMaxThumbTop = Math.max(1, metricsRef.current.maxThumbTop || startMetrics.maxThumbTop);
      const nextTop = computeScrollTopFromThumbDrag({
        startScrollTop,
        deltaY: clientY - startY,
        maxScroll: latestMaxScroll,
        maxThumbTop: latestMaxThumbTop,
      });
      chatScrollEl.scrollTop = nextTop;
      syncThumb();
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;

      if (lockedIntent === 'pending') {
        const latestScrollable =
          Boolean(chatScrollEl) &&
          (chatScrollEl!.scrollHeight - chatScrollEl!.clientHeight > 1 ||
            startMetrics.scrollable);
        lockedIntent = resolveDividerDragIntent({
          dx,
          dy,
          startedOnThumb,
          scrollable: latestScrollable,
        });
        if (lockedIntent === 'pending') return;

        setActiveIntent(lockedIntent);
        document.body.style.cursor = lockedIntent === 'resize' ? 'col-resize' : 'ns-resize';
        document.body.style.userSelect = 'none';
      }

      if (lockedIntent === 'resize') {
        updateSplitWidth(moveEvent.clientX);
      } else if (lockedIntent === 'scroll') {
        updateChatScroll(moveEvent.clientY);
      }
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      setActiveIntent('idle');

      // Clean single-click on empty track jumps chat scroll smoothly; delayed briefly so dblclick resets width cleanly
      if (
        lockedIntent === 'pending' &&
        !startedOnThumb &&
        chatScrollEl &&
        metricsRef.current.scrollable
      ) {
        const trackRect = trackEl.getBoundingClientRect();
        const clickY = upEvent.clientY - trackRect.top;
        const targetTop = computeScrollTopFromTrackClick({
          clickY,
          thumbHeight: metricsRef.current.thumbHeight,
          trackHeight: trackEl.clientHeight,
          maxScroll: Math.max(0, chatScrollEl.scrollHeight - chatScrollEl.clientHeight),
        });
        trackClickTimerRef.current = window.setTimeout(() => {
          trackClickTimerRef.current = null;
          chatScrollEl.scrollTo({ top: targetTop, behavior: 'smooth' });
        }, 190);
      }
    };

    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  };

  const handleWheel = (e: ReactWheelEvent<HTMLDivElement>) => {
    if (!chatScrollEl) return;
    if (Math.abs(e.deltaY) > 0) {
      chatScrollEl.scrollTop += e.deltaY;
    }
  };

  return (
    <div
      ref={trackRef}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize panels horizontally or scroll chat vertically"
      title={
        isScrollable
          ? 'Drag left/right to resize · Drag pill up/down to scroll chat · Double-click to reset'
          : 'Drag to resize · Double-click to reset'
      }
      onPointerDown={handlePointerDown}
      onWheel={handleWheel}
      onDoubleClick={() => {
        if (trackClickTimerRef.current !== null) {
          window.clearTimeout(trackClickTimerRef.current);
          trackClickTimerRef.current = null;
        }
        onResetSplit();
      }}
      className={`hidden md:block relative w-[6px] shrink-0 select-none transition-colors group ${
        activeIntent === 'resize'
          ? 'cursor-col-resize'
          : activeIntent === 'scroll'
          ? 'cursor-ns-resize'
          : 'cursor-col-resize'
      }`}
    >
      <div
        ref={thumbRef}
        aria-hidden="true"
        style={{
          height: '32px',
          transform: 'translate3d(-50%, 0px, 0)',
        }}
        className={`absolute left-1/2 top-0 w-[3px] rounded-full transition-colors ${
          activeIntent === 'scroll'
            ? 'cursor-grabbing bg-[var(--talk-accent)]'
            : activeIntent === 'resize'
            ? 'cursor-col-resize bg-[var(--talk-accent)]'
            : isScrollable
            ? 'cursor-grab bg-[var(--divider-pill)] group-hover:bg-[var(--talk-accent)]'
            : 'cursor-col-resize bg-[var(--divider-pill)] group-hover:bg-[var(--talk-accent)]'
        }`}
      />
    </div>
  );
}
