export interface SplitThumbMetrics {
  scrollable: boolean;
  thumbHeight: number;
  thumbTop: number;
  maxThumbTop: number;
  maxScroll: number;
}

export type DividerDragIntent = 'pending' | 'resize' | 'scroll';

/**
 * Computes the thumb height and offset inside the vertical split divider track
 * so it reflects the left chat's scroll position when overflowing, or rests
 * centered as a minimal grip pill when the chat fits in the viewport.
 */
export function computeSplitThumbMetrics(options: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  trackHeight: number;
  minThumbHeight?: number;
  trackPaddingY?: number;
}): SplitThumbMetrics {
  const minThumbHeight = options.minThumbHeight ?? 32;
  const trackPaddingY = options.trackPaddingY ?? 4;
  const usableTrack = Math.max(0, options.trackHeight - trackPaddingY * 2);
  const maxScroll = Math.max(0, options.scrollHeight - options.clientHeight);

  if (usableTrack <= 0) {
    return {
      scrollable: false,
      thumbHeight: minThumbHeight,
      thumbTop: trackPaddingY,
      maxThumbTop: 0,
      maxScroll: 0,
    };
  }

  if (maxScroll <= 1 || options.scrollHeight <= 0 || options.clientHeight <= 0) {
    const thumbHeight = Math.min(minThumbHeight, usableTrack);
    return {
      scrollable: false,
      thumbHeight,
      thumbTop: trackPaddingY + Math.max(0, (usableTrack - thumbHeight) / 2),
      maxThumbTop: 0,
      maxScroll: 0,
    };
  }

  const visibleRatio = Math.min(1, Math.max(0, options.clientHeight / options.scrollHeight));
  const rawHeight = Math.round(usableTrack * visibleRatio);
  const maxAllowedHeight = Math.max(minThumbHeight, Math.round(usableTrack * 0.85));
  const thumbHeight = Math.min(Math.max(minThumbHeight, rawHeight), maxAllowedHeight, usableTrack);
  const maxThumbTop = Math.max(0, usableTrack - thumbHeight);
  const fraction = Math.min(1, Math.max(0, options.scrollTop / maxScroll));

  return {
    scrollable: true,
    thumbHeight,
    thumbTop: trackPaddingY + fraction * maxThumbTop,
    maxThumbTop,
    maxScroll,
  };
}

export function computeScrollTopFromThumbDrag(options: {
  startScrollTop: number;
  deltaY: number;
  maxScroll: number;
  maxThumbTop: number;
}): number {
  if (options.maxScroll <= 0 || options.maxThumbTop <= 0) return 0;
  const next = options.startScrollTop + (options.deltaY / options.maxThumbTop) * options.maxScroll;
  return Math.min(options.maxScroll, Math.max(0, next));
}

export function computeScrollTopFromTrackClick(options: {
  clickY: number;
  thumbHeight: number;
  trackHeight: number;
  maxScroll: number;
  trackPaddingY?: number;
}): number {
  if (options.maxScroll <= 0 || options.trackHeight <= 0) return 0;
  const trackPaddingY = options.trackPaddingY ?? 4;
  const usableTrack = Math.max(1, options.trackHeight - trackPaddingY * 2);
  const maxThumbTop = Math.max(1, usableTrack - options.thumbHeight);
  const desiredTopInUsable = options.clickY - trackPaddingY - options.thumbHeight / 2;
  const fraction = Math.min(1, Math.max(0, desiredTopInUsable / maxThumbTop));
  return fraction * options.maxScroll;
}

export function resolveDividerDragIntent(options: {
  dx: number;
  dy: number;
  startedOnThumb: boolean;
  scrollable: boolean;
  thresholdPx?: number;
}): DividerDragIntent {
  const thresholdPx = options.thresholdPx ?? 4;
  const absX = Math.abs(options.dx);
  const absY = Math.abs(options.dy);

  if (absX < thresholdPx && absY < thresholdPx) {
    return 'pending';
  }
  if (!options.scrollable) {
    return 'resize';
  }
  if (options.startedOnThumb) {
    return absX > absY * 1.25 ? 'resize' : 'scroll';
  }
  return absY > absX * 1.35 ? 'scroll' : 'resize';
}
