import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

interface PanelScrollbarProps {
  scrollRef: RefObject<HTMLDivElement | HTMLTextAreaElement | null>;
  /** Track top inset in px (matches prototype 10px; larger when the track
   *  starts below the docked tab-selector row). */
  topOffset?: number;
}

/**
 * Exact permanent panel scrollbar from the adaptive-workspace design:
 * a 10px groove track with a thin rounded thumb (4px, 6px on hover/drag,
 * blue while dragging), always rendered but visible only when the content
 * overflows. Dragging the thumb scrubs the container; clicking the track
 * jumps proportionally. The native scrollbar is hidden via
 * .panel-scroll-custom on the container this is attached to.
 */
export function PanelScrollbar({ scrollRef, topOffset = 10 }: PanelScrollbarProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const [hasOverflow, setHasOverflow] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{ startY: number; startScrollTop: number } | null>(null);
  const metricsRef = useRef({ maxThumbTop: 1, maxScroll: 0 });

  const sync = useCallback(() => {
    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    const thumbEl = thumbRef.current;
    if (!scrollEl || !trackEl || !thumbEl) return;

    const scrollHeight = scrollEl.scrollHeight;
    const clientHeight = scrollEl.clientHeight;
    const maxScroll = scrollHeight - clientHeight;

    if (maxScroll <= 2) {
      metricsRef.current = { maxThumbTop: 1, maxScroll: 0 };
      setHasOverflow((prev) => (prev ? false : prev));
      return;
    }

    setHasOverflow((prev) => (prev ? prev : true));

    const trackHeight = trackEl.clientHeight;
    if (trackHeight <= 0) return;

    const thumbHeight = Math.max(28, (clientHeight / scrollHeight) * trackHeight);
    const maxThumbTop = Math.max(1, trackHeight - thumbHeight);
    metricsRef.current = { maxThumbTop, maxScroll };

    const thumbTop = (scrollEl.scrollTop / maxScroll) * maxThumbTop;
    thumbEl.style.height = `${thumbHeight}px`;
    thumbEl.style.transform = `translate(-50%, ${thumbTop}px)`;
  }, [scrollRef]);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    if (!scrollEl || !trackEl) return;

    let rafId: number | null = null;
    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        sync();
      });
    };

    sync();
    scrollEl.addEventListener('scroll', scheduleSync, { passive: true });

    const ro =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleSync) : null;
    ro?.observe(scrollEl);
    ro?.observe(trackEl);

    const mo =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(scheduleSync)
        : null;
    mo?.observe(scrollEl, { childList: true, subtree: true, characterData: true });

    window.addEventListener('resize', scheduleSync);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      scrollEl.removeEventListener('scroll', scheduleSync);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener('resize', scheduleSync);
    };
  }, [scrollRef, sync]);

  const handleThumbPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      thumbRef.current?.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic/inactive pointer (no capture available) — drag still works
      // via the element's pointermove handler bubbling from the thumb area.
    }
    dragRef.current = { startY: e.clientY, startScrollTop: scrollEl.scrollTop };
    setIsDragging(true);
  };

  const handleThumbPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const scrollEl = scrollRef.current;
    const drag = dragRef.current;
    if (!scrollEl || !drag) return;
    const { maxThumbTop, maxScroll } = metricsRef.current;
    const deltaY = e.clientY - drag.startY;
    scrollEl.scrollTop = drag.startScrollTop + (deltaY / maxThumbTop) * maxScroll;
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setIsDragging(false);
    try {
      if (thumbRef.current?.hasPointerCapture(e.pointerId)) {
        thumbRef.current.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Capture was never taken (synthetic pointer) — nothing to release.
    }
  };

  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    if (!scrollEl || !trackEl || e.button !== 0) return;
    if (e.target !== trackEl) return; // thumb handles its own drag

    const rect = trackEl.getBoundingClientRect();
    const thumbHeight = thumbRef.current?.offsetHeight ?? 28;
    const ratio = Math.max(
      0,
      Math.min(
        1,
        (e.clientY - rect.top - thumbHeight / 2) / (rect.height - thumbHeight)
      )
    );
    scrollEl.scrollTo({
      top: ratio * (scrollEl.scrollHeight - scrollEl.clientHeight),
      behavior: 'smooth',
    });
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    scrollEl.scrollTop += e.deltaY;
  };

  return (
    <div
      ref={trackRef}
      aria-hidden="true"
      onPointerDown={handleTrackPointerDown}
      onWheel={handleWheel}
      style={{ top: topOffset }}
      className={`panel-sb-track ${hasOverflow ? 'has-overflow' : ''} ${
        isDragging ? 'is-dragging' : ''
      }`}
    >
      <div
        ref={thumbRef}
        onPointerDown={handleThumbPointerDown}
        onPointerMove={handleThumbPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="panel-sb-thumb"
      />
    </div>
  );
}
