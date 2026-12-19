import type { GeminiModel, ThinkingLevel } from '../types/talk';

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (diffSec < 45) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  const diffMonths = Math.floor(diffDays / 30);
  return `${diffMonths}mo ago`;
}

export function createId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export function computeComposerLayout(
  scrollHeight: number,
  borderHeight = 2,
  minHeight = 36,
  maxHeight = 180
): { heightPx: number; overflowY: 'hidden' | 'auto' } {
  const naturalHeight = Math.max(minHeight, Math.ceil(scrollHeight + borderHeight));
  if (naturalHeight > maxHeight) {
    return { heightPx: maxHeight, overflowY: 'auto' };
  }
  return { heightPx: naturalHeight, overflowY: 'hidden' };
}

export function computeComposerNarrowTextWidth({
  containerWidthPx,
  horizontalPaddingPx,
  controlsWidthPx,
  gapPx = 6,
}: {
  containerWidthPx: number;
  horizontalPaddingPx: number;
  controlsWidthPx: number;
  gapPx?: number;
}): number {
  const safeContainer = Number.isFinite(containerWidthPx) ? containerWidthPx : 0;
  const safePadding = Number.isFinite(horizontalPaddingPx) ? horizontalPaddingPx : 0;
  const safeControls = Number.isFinite(controlsWidthPx) ? controlsWidthPx : 40;
  const safeGap = Number.isFinite(gapPx) ? gapPx : 6;
  return Math.max(80, Math.floor(safeContainer - safePadding - safeControls - safeGap));
}

export function resolveComposerMultiLineMode({
  text,
  narrowScrollHeightPx,
  singleLineCeilingPx = 32,
}: {
  text: string;
  narrowScrollHeightPx: number;
  singleLineCeilingPx?: number;
}): boolean {
  if (!text) return false;
  if (text.includes('\n')) return true;
  if (!Number.isFinite(narrowScrollHeightPx)) return false;
  return narrowScrollHeightPx > singleLineCeilingPx;
}

export function computeMultiLineTextMaxHeight({
  maxComposerHeightPx,
  bottomBarHeightPx = 44,
}: {
  maxComposerHeightPx: number;
  bottomBarHeightPx?: number;
}): number {
  const safeMax = Number.isFinite(maxComposerHeightPx) ? maxComposerHeightPx : 260;
  const safeBar = Number.isFinite(bottomBarHeightPx) ? bottomBarHeightPx : 44;
  return Math.max(120, safeMax - safeBar);
}

export interface ComposerShapeLayout {
  totalLines: number;
  contentHeightPx: number;
  boxHeightPx: number;
  overflowY: 'hidden' | 'auto';
  shapeHeightPx: number;
  shapeTopInsetPx: number;
  shapeWidthPx: number;
}

export function computeComposerShapeLayout({
  text,
  lineCount,
  lastLineWidthPx,
  narrowTextWidthPx,
  penultimateLineBottomPx,
  lastLineBottomPx,
  lineHeightPx = 22,
  verticalPaddingPx = 18,
  minBoxHeightPx = 40,
  controlsReserveWidthPx = 48,
  maxHeightPx = 648,
}: {
  text: string;
  lineCount: number;
  lastLineWidthPx: number;
  narrowTextWidthPx: number;
  penultimateLineBottomPx?: number;
  lastLineBottomPx?: number;
  lineHeightPx?: number;
  verticalPaddingPx?: number;
  minBoxHeightPx?: number;
  controlsReserveWidthPx?: number;
  maxHeightPx?: number;
}): ComposerShapeLayout {
  const safeReserveW = Math.max(30, Math.ceil(controlsReserveWidthPx));
  const minContentBoxH = Math.max(lineHeightPx, minBoxHeightPx - verticalPaddingPx);
  if (!text) {
    return {
      totalLines: 1,
      contentHeightPx: minBoxHeightPx,
      boxHeightPx: minBoxHeightPx,
      overflowY: 'hidden',
      shapeHeightPx: minContentBoxH,
      shapeTopInsetPx: 0,
      shapeWidthPx: safeReserveW,
    };
  }

  const safeLines = Math.max(1, Math.round(lineCount));
  const lastLineHitsControls =
    Number.isFinite(lastLineWidthPx) &&
    Number.isFinite(narrowTextWidthPx) &&
    lastLineWidthPx > narrowTextWidthPx;
  const totalLines = lastLineHitsControls ? safeLines + 1 : safeLines;

  const measuredLastBottom =
    typeof lastLineBottomPx === 'number' && Number.isFinite(lastLineBottomPx) && lastLineBottomPx > 0
      ? Math.ceil(lastLineBottomPx)
      : safeLines * lineHeightPx;
  const effectiveBottom = lastLineHitsControls
    ? measuredLastBottom + lineHeightPx
    : measuredLastBottom;

  const shapeHeightPx = Math.max(minContentBoxH, effectiveBottom);
  const contentHeightPx = Math.max(minBoxHeightPx, verticalPaddingPx + effectiveBottom);
  const safeMax = Math.max(minBoxHeightPx, Math.floor(maxHeightPx));
  const overflowY = contentHeightPx > safeMax ? 'auto' : 'hidden';
  const boxHeightPx = Math.min(contentHeightPx, safeMax);

  let shapeTopInsetPx = 0;
  if (totalLines > 1) {
    if (lastLineHitsControls) {
      shapeTopInsetPx = measuredLastBottom + 1;
    } else if (
      typeof penultimateLineBottomPx === 'number' &&
      Number.isFinite(penultimateLineBottomPx) &&
      penultimateLineBottomPx > 0
    ) {
      shapeTopInsetPx = Math.ceil(penultimateLineBottomPx) + 1;
    } else {
      shapeTopInsetPx = (totalLines - 1) * lineHeightPx;
    }
  }

  return {
    totalLines,
    contentHeightPx,
    boxHeightPx,
    overflowY,
    shapeHeightPx,
    shapeTopInsetPx,
    shapeWidthPx: safeReserveW,
  };
}

export function supportsXhighThinking(model: GeminiModel): boolean {
  return model === 'gemini-4-hydrogen' || model === 'gemini-4-helium' || model === 'muse-ember-1.1-free';
}

export function supportsMaxThinking(model: GeminiModel): boolean {
  return model === 'muse-ember-1.1-free';
}

export function normalizeThinkingLevelForModel(
  level: ThinkingLevel,
  model: GeminiModel
): ThinkingLevel {
  if (level === 'max' && !supportsMaxThinking(model)) {
    return supportsXhighThinking(model) ? 'xhigh' : 'high';
  }
  if (level === 'xhigh' && !supportsXhighThinking(model)) {
    return 'high';
  }
  return level;
}
