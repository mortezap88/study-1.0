export const FINALIZE_DELAY_MS = 2000;
export const SETTLED_HIGHLIGHT_MS = 650;
const MAX_UNDO_HISTORY = 80;
const MANUAL_UNDO_COALESCE_MS = 850;

const LEADING_PUNCTUATION_RE = /^[,.;:!?)\]}%…'’”"]/;
const NO_SPACE_AFTER_RE = /[\s([{'"“‘/\-—]$/;
const NO_SPACE_BEFORE_RE = /^[\s,.;:!?)\]}%…'’”"/\-—]/;

export interface TextSelection {
  start: number;
  end: number;
}

export interface HistorySnapshot {
  text: string;
  selection: TextSelection;
}

export interface PendingSegment {
  id: number;
  start: number;
  baseBefore: string;
  baseAfter: string;
  committedText: string;
  interimText: string;
  spokenText: string;
  committedDisplayLength: number;
  leadingSpace: boolean;
  trailingSpace: boolean;
  rawLength: number;
  lastActivityAt: number;
  undoSnapshot: HistorySnapshot;
}

export interface SettledHighlight {
  id: number;
  start: number;
  end: number;
  at: number;
}

export interface TranscriptEditorState {
  text: string;
  selection: TextSelection;
  pending: PendingSegment | null;
  lastSettled: SettledHighlight | null;
  undoStack: HistorySnapshot[];
  redoStack: HistorySnapshot[];
  lastManualEditAt: number;
  nextSegmentId: number;
}

export interface VisualSegments {
  before: string;
  pendingCommitted: string;
  pendingInterim: string;
  settled: string;
  settledId: number | null;
  pendingId: number | null;
  after: string;
}

export interface IncomingTranscriptEvent {
  kind: "interim" | "final";
  text: string;
  now: number;
}

export interface HoldTranscriptBuffer {
  committed: string;
  interim: string;
}

interface WordToken {
  start: number;
  end: number;
  key: string;
}

function normalizeWordKey(raw: string): string {
  return raw.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").replace(/[’']/g, "");
}

function compactAlnum(raw: string): string {
  return raw.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function tokenizeWords(text: string): WordToken[] {
  const tokens: WordToken[] = [];
  const regex = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const key = normalizeWordKey(match[0]);
    if (key.length > 0) {
      tokens.push({ start: match.index, end: match.index + match[0].length, key });
    }
  }
  return tokens;
}

function hasStrongerEndingPunctuation(text: string): boolean {
  return /[.!?…,:;]$/.test(text.trim());
}

function clampSelection(textLength: number, selection: TextSelection): TextSelection {
  const start = Math.max(0, Math.min(textLength, selection.start));
  const end = Math.max(start, Math.min(textLength, selection.end));
  return { start, end };
}

function normalizeChunk(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").trim();
}

function pushHistory(stack: HistorySnapshot[], snapshot: HistorySnapshot): HistorySnapshot[] {
  const top = stack[stack.length - 1];
  if (top && top.text === snapshot.text) {
    return stack;
  }
  const next = [...stack, snapshot];
  if (next.length > MAX_UNDO_HISTORY) {
    next.shift();
  }
  return next;
}

/**
 * Finds an overlap where a suffix of `existing` matches a prefix of `incoming`
 * ignoring case and surrounding punctuation, returning the character indices to splice cleanly
 * so Gemini revisions like punctuation edits never repeat words.
 */
function findNormalizedOverlap(
  existing: string,
  incoming: string,
  minWords: number,
): { existingCut: number; incomingStart: number; matchedWords: number } | null {
  const left = tokenizeWords(existing);
  const right = tokenizeWords(incoming);
  const maxWords = Math.min(left.length, right.length);

  for (let count = maxWords; count >= minWords; count--) {
    let matches = true;
    for (let i = 0; i < count; i++) {
      if (left[left.length - count + i].key !== right[i].key) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return {
        existingCut: left[left.length - count].start,
        incomingStart: right[count]?.start ?? incoming.length,
        matchedWords: count,
      };
    }
  }
  return null;
}

function joinWithPunctuationSpacing(left: string, right: string): string {
  const cleanLeft = left.trimEnd();
  const cleanRight = right.trimStart();
  if (!cleanLeft) return cleanRight;
  if (!cleanRight) return cleanLeft;
  return LEADING_PUNCTUATION_RE.test(cleanRight)
    ? `${cleanLeft}${cleanRight}`
    : `${cleanLeft} ${cleanRight}`;
}

export function mergeFinalChunk(existing: string, incomingRaw: string): string {
  const incoming = normalizeChunk(incomingRaw);
  if (!incoming) return existing;
  if (!existing) return incoming;

  const leftCompact = compactAlnum(existing);
  const rightCompact = compactAlnum(incoming);

  // Cumulative rewrite or compound-word spacing tweak (e.g. "Hello, space bar" -> "Hello spacebar world").
  if (leftCompact && rightCompact) {
    if (rightCompact === leftCompact) {
      return hasStrongerEndingPunctuation(existing) && !hasStrongerEndingPunctuation(incoming)
        ? existing
        : incoming;
    }
    if (rightCompact.startsWith(leftCompact)) {
      return incoming;
    }
    if (leftCompact.startsWith(rightCompact)) {
      return existing;
    }
    const rightWords = tokenizeWords(incoming);
    if (rightWords.length >= 2 && leftCompact.endsWith(rightCompact)) {
      return existing;
    }
  }

  // Exact single-word or multi-word echo at the end with overlapping revision.
  const overlap = findNormalizedOverlap(existing, incoming, 2);
  if (overlap) {
    const prefix = existing.slice(0, overlap.existingCut);
    return joinWithPunctuationSpacing(prefix, incoming);
  }

  return joinWithPunctuationSpacing(existing, incoming);
}

export function joinSpokenText(
  committed: string,
  interimRaw: string,
): { spoken: string; committedDisplayLength: number } {
  const interim = normalizeChunk(interimRaw);
  if (!committed) {
    return { spoken: interim, committedDisplayLength: 0 };
  }
  if (!interim) {
    return { spoken: committed, committedDisplayLength: committed.length };
  }

  const leftCompact = compactAlnum(committed);
  const rightCompact = compactAlnum(interim);
  if (leftCompact && rightCompact) {
    if (rightCompact === leftCompact || leftCompact.startsWith(rightCompact)) {
      return { spoken: committed, committedDisplayLength: committed.length };
    }
    if (rightCompact.startsWith(leftCompact)) {
      return { spoken: interim, committedDisplayLength: Math.min(committed.length, interim.length) };
    }
    if (tokenizeWords(interim).length >= 2 && leftCompact.endsWith(rightCompact)) {
      return { spoken: committed, committedDisplayLength: committed.length };
    }
  }

  const overlap = findNormalizedOverlap(committed, interim, 2);
  if (overlap) {
    const remainder = interim.slice(overlap.incomingStart).trimStart();
    if (!remainder) {
      return { spoken: committed, committedDisplayLength: committed.length };
    }
    return {
      spoken: joinWithPunctuationSpacing(committed, remainder),
      committedDisplayLength: committed.length,
    };
  }

  return {
    spoken: joinWithPunctuationSpacing(committed, interim),
    committedDisplayLength: committed.length,
  };
}

export function createHoldTranscriptBuffer(): HoldTranscriptBuffer {
  return { committed: "", interim: "" };
}

export function appendToHoldTranscriptBuffer(
  buffer: HoldTranscriptBuffer,
  kind: "interim" | "final",
  rawText: string,
): HoldTranscriptBuffer {
  const clean = normalizeChunk(rawText);
  if (!clean) return buffer;
  if (kind === "final") {
    return {
      committed: mergeFinalChunk(buffer.committed, clean),
      interim: "",
    };
  }
  return {
    committed: buffer.committed,
    interim: clean,
  };
}

export function commitHoldTranscriptBufferInterim(
  buffer: HoldTranscriptBuffer,
): HoldTranscriptBuffer {
  if (!buffer.interim) return buffer;
  return {
    committed: mergeFinalChunk(buffer.committed, buffer.interim),
    interim: "",
  };
}

export function applyBufferedTranscript(
  state: TranscriptEditorState,
  buffer: HoldTranscriptBuffer,
  now: number,
  finalize: boolean = false,
): TranscriptEditorState {
  let next = state;
  if (buffer.committed) {
    next = applyIncomingTranscript(next, { kind: "final", text: buffer.committed, now });
  }
  if (buffer.interim) {
    next = applyIncomingTranscript(next, { kind: "interim", text: buffer.interim, now });
  }
  return finalize && next.pending ? finalizePending(next, now) : next;
}

export function computeSmartSpacing(
  before: string,
  after: string,
  spoken: string,
): { leadingSpace: boolean; trailingSpace: boolean } {
  if (!spoken) {
    return { leadingSpace: false, trailingSpace: false };
  }
  const leadingSpace =
    before.length > 0 &&
    !NO_SPACE_AFTER_RE.test(before) &&
    !LEADING_PUNCTUATION_RE.test(spoken);

  const trailingSpace =
    after.length > 0 &&
    !NO_SPACE_BEFORE_RE.test(after) &&
    !/\s$/.test(spoken);

  return { leadingSpace, trailingSpace };
}

export function getPendingVisualRange(pending: PendingSegment): TextSelection {
  const start = pending.start + (pending.leadingSpace ? 1 : 0);
  const end = start + pending.spokenText.length;
  return { start, end };
}

export function createInitialState(initialText: string = ""): TranscriptEditorState {
  const end = initialText.length;
  return {
    text: initialText,
    selection: { start: end, end },
    pending: null,
    lastSettled: null,
    undoStack: [],
    redoStack: [],
    lastManualEditAt: 0,
    nextSegmentId: 1,
  };
}

export function applyIncomingTranscript(
  state: TranscriptEditorState,
  event: IncomingTranscriptEvent,
): TranscriptEditorState {
  const cleanIncoming = normalizeChunk(event.text);
  const existing = state.pending;

  if (!existing) {
    if (!cleanIncoming) return state;
    const sel = clampSelection(state.text.length, state.selection);
    const baseBefore = state.text.slice(0, sel.start);
    const baseAfter = state.text.slice(sel.end);
    const committedText = event.kind === "final" ? cleanIncoming : "";
    const interimText = event.kind === "interim" ? cleanIncoming : "";
    const { spoken, committedDisplayLength } = joinSpokenText(committedText, interimText);
    const { leadingSpace, trailingSpace } = computeSmartSpacing(baseBefore, baseAfter, spoken);
    const inserted = `${leadingSpace ? " " : ""}${spoken}${trailingSpace ? " " : ""}`;
    const nextText = `${baseBefore}${inserted}${baseAfter}`;
    const caretPos = sel.start + (leadingSpace ? 1 : 0) + spoken.length;

    return {
      ...state,
      text: nextText,
      selection: { start: caretPos, end: caretPos },
      lastSettled: null,
      nextSegmentId: state.nextSegmentId + 1,
      pending: {
        id: state.nextSegmentId,
        start: sel.start,
        baseBefore,
        baseAfter,
        committedText,
        interimText,
        spokenText: spoken,
        committedDisplayLength,
        leadingSpace,
        trailingSpace,
        rawLength: inserted.length,
        lastActivityAt: event.now,
        undoSnapshot: { text: state.text, selection: sel },
      },
    };
  }

  const nextCommitted =
    event.kind === "final"
      ? mergeFinalChunk(existing.committedText, cleanIncoming)
      : existing.committedText;
  const nextInterim = event.kind === "interim" ? cleanIncoming : "";

  const { spoken, committedDisplayLength } = joinSpokenText(nextCommitted, nextInterim);
  if (!spoken) {
    const revertedText = `${existing.baseBefore}${existing.baseAfter}`;
    return {
      ...state,
      text: revertedText,
      selection: { start: existing.start, end: existing.start },
      pending: null,
    };
  }

  const { leadingSpace, trailingSpace } = computeSmartSpacing(
    existing.baseBefore,
    existing.baseAfter,
    spoken,
  );
  const inserted = `${leadingSpace ? " " : ""}${spoken}${trailingSpace ? " " : ""}`;
  const nextText = `${existing.baseBefore}${inserted}${existing.baseAfter}`;
  const caretPos = existing.start + (leadingSpace ? 1 : 0) + spoken.length;

  return {
    ...state,
    text: nextText,
    selection: { start: caretPos, end: caretPos },
    pending: {
      ...existing,
      committedText: nextCommitted,
      interimText: nextInterim,
      spokenText: spoken,
      committedDisplayLength,
      leadingSpace,
      trailingSpace,
      rawLength: inserted.length,
      lastActivityAt: event.now,
    },
  };
}

/**
 * Extends the 1.5s silence timer when sustained microphone speech energy is active
 * while awaiting the next transcript fragment from Gemini.
 */
export function touchPendingSpeechActivity(
  state: TranscriptEditorState,
  now: number,
): TranscriptEditorState {
  if (!state.pending || now <= state.pending.lastActivityAt) {
    return state;
  }
  return {
    ...state,
    pending: {
      ...state.pending,
      lastActivityAt: now,
    },
  };
}

export function finalizePending(
  state: TranscriptEditorState,
  now: number,
): TranscriptEditorState {
  const pending = state.pending;
  if (!pending) return state;

  const range = getPendingVisualRange(pending);
  return {
    ...state,
    pending: null,
    lastSettled:
      range.end > range.start
        ? { id: pending.id, start: range.start, end: range.end, at: now }
        : state.lastSettled,
    undoStack: pushHistory(state.undoStack, pending.undoSnapshot),
    redoStack: [],
  };
}

export function applySelectionChange(
  state: TranscriptEditorState,
  rawSelection: TextSelection,
  now: number,
): TranscriptEditorState {
  const nextSelection = clampSelection(state.text.length, rawSelection);
  if (
    nextSelection.start === state.selection.start &&
    nextSelection.end === state.selection.end
  ) {
    return state;
  }

  if (!state.pending) {
    return {
      ...state,
      selection: nextSelection,
    };
  }

  const range = getPendingVisualRange(state.pending);
  const stillAtPendingTip =
    nextSelection.start === nextSelection.end && nextSelection.start === range.end;
  if (stillAtPendingTip) {
    return {
      ...state,
      selection: nextSelection,
    };
  }

  // User intentionally moved the caret or selected text: lock current phrase in place
  // without altering string length so the chosen caret index remains exact.
  const finalized = finalizePending(state, now);
  return {
    ...finalized,
    selection: clampSelection(finalized.text.length, nextSelection),
  };
}

export function applyManualChange(
  state: TranscriptEditorState,
  nextText: string,
  rawSelection: TextSelection,
  now: number,
): TranscriptEditorState {
  const baseState = state.pending ? finalizePending(state, now) : state;
  const nextSelection = clampSelection(nextText.length, rawSelection);

  if (nextText === baseState.text) {
    return {
      ...baseState,
      selection: nextSelection,
    };
  }

  const deltaLen = Math.abs(nextText.length - baseState.text.length);
  const timedOut = now - baseState.lastManualEditAt > MANUAL_UNDO_COALESCE_MS;
  const insertedChar =
    nextText.length === baseState.text.length + 1 && nextSelection.start > 0
      ? nextText[nextSelection.start - 1]
      : "";
  const hitBoundary = insertedChar === " " || insertedChar === "\n";
  const shouldPush =
    state.pending !== null || baseState.undoStack.length === 0 || deltaLen > 1 || timedOut || hitBoundary;

  return {
    ...baseState,
    text: nextText,
    selection: nextSelection,
    lastSettled: null,
    undoStack: shouldPush
      ? pushHistory(baseState.undoStack, {
          text: baseState.text,
          selection: baseState.selection,
        })
      : baseState.undoStack,
    redoStack: [],
    lastManualEditAt: now,
  };
}

export function applyUndo(state: TranscriptEditorState, now: number): TranscriptEditorState {
  const base = state.pending ? finalizePending(state, now) : state;
  if (base.undoStack.length === 0) return state;

  const previous = base.undoStack[base.undoStack.length - 1];
  const nextUndo = base.undoStack.slice(0, -1);
  const nextRedo = pushHistory(base.redoStack, {
    text: base.text,
    selection: base.selection,
  });

  return {
    ...base,
    text: previous.text,
    selection: clampSelection(previous.text.length, previous.selection),
    lastSettled: null,
    undoStack: nextUndo,
    redoStack: nextRedo,
    lastManualEditAt: 0,
  };
}

export function applyRedo(state: TranscriptEditorState): TranscriptEditorState {
  if (state.pending || state.redoStack.length === 0) return state;

  const next = state.redoStack[state.redoStack.length - 1];
  const nextRedo = state.redoStack.slice(0, -1);
  const nextUndo = pushHistory(state.undoStack, {
    text: state.text,
    selection: state.selection,
  });

  return {
    ...state,
    text: next.text,
    selection: clampSelection(next.text.length, next.selection),
    lastSettled: null,
    undoStack: nextUndo,
    redoStack: nextRedo,
    lastManualEditAt: 0,
  };
}

export function clearDocument(state: TranscriptEditorState): TranscriptEditorState {
  if (!state.text && !state.pending) return state;
  const snapshot = state.pending
    ? state.pending.undoSnapshot
    : { text: state.text, selection: state.selection };

  return {
    ...state,
    text: "",
    selection: { start: 0, end: 0 },
    pending: null,
    lastSettled: null,
    undoStack: snapshot.text ? pushHistory(state.undoStack, snapshot) : state.undoStack,
    redoStack: [],
    lastManualEditAt: 0,
  };
}

export function clearExpiredSettled(
  state: TranscriptEditorState,
  now: number,
): TranscriptEditorState {
  if (!state.lastSettled) return state;
  if (now - state.lastSettled.at < SETTLED_HIGHLIGHT_MS) return state;
  return {
    ...state,
    lastSettled: null,
  };
}

export function getSilenceProgress(
  pending: PendingSegment | null,
  now: number,
  delayMs: number = FINALIZE_DELAY_MS,
): { progress: number; remainingMs: number; readyToFinalize: boolean } {
  if (!pending) {
    return { progress: 0, remainingMs: delayMs, readyToFinalize: false };
  }
  const elapsed = Math.max(0, now - pending.lastActivityAt);
  const progress = Math.min(1, elapsed / delayMs);
  const remainingMs = Math.max(0, delayMs - elapsed);
  return {
    progress,
    remainingMs,
    readyToFinalize: elapsed >= delayMs,
  };
}

export function getVisualSegments(state: TranscriptEditorState): VisualSegments {
  const { text, pending, lastSettled } = state;

  if (pending) {
    const range = getPendingVisualRange(pending);
    const splitAt = Math.min(range.end, range.start + pending.committedDisplayLength);
    return {
      before: text.slice(0, range.start),
      pendingCommitted: text.slice(range.start, splitAt),
      pendingInterim: text.slice(splitAt, range.end),
      settled: "",
      settledId: null,
      pendingId: pending.id,
      after: text.slice(range.end),
    };
  }

  if (lastSettled && lastSettled.end <= text.length && lastSettled.start < lastSettled.end) {
    return {
      before: text.slice(0, lastSettled.start),
      pendingCommitted: "",
      pendingInterim: "",
      settled: text.slice(lastSettled.start, lastSettled.end),
      settledId: lastSettled.id,
      pendingId: null,
      after: text.slice(lastSettled.end),
    };
  }

  return {
    before: text,
    pendingCommitted: "",
    pendingInterim: "",
    settled: "",
    settledId: null,
    pendingId: null,
    after: "",
  };
}

export function getWordCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export interface CookingSpan {
  id: number;
  start: number;
  rawLength: number;
  leadingSpace: boolean;
  trailingSpace: boolean;
  committedText: string;
  interimText: string;
  spokenText: string;
  committedDisplayLength: number;
  flushing: boolean;
  lastActivityAt: number;
}

export interface MultiUtteranceEditorState {
  text: string;
  selection: TextSelection;
  cooking: CookingSpan[];
  settled: SettledHighlight[];
  undoStack: HistorySnapshot[];
  redoStack: HistorySnapshot[];
  lastManualEditAt: number;
}

export type DocumentRun =
  | { kind: "plain"; key: string; start: number; text: string }
  | {
      kind: "cooking";
      key: string;
      id: number;
      start: number;
      committedText: string;
      interimText: string;
      text: string;
    }
  | { kind: "settled"; key: string; id: number; start: number; text: string };

export function getCookingVisualRange(span: CookingSpan): TextSelection {
  const start = span.start + (span.leadingSpace ? 1 : 0);
  const end = start + span.spokenText.length;
  return { start, end };
}

export function createMultiEditorState(initialText: string = ""): MultiUtteranceEditorState {
  const end = initialText.length;
  return {
    text: initialText,
    selection: { start: end, end },
    cooking: [],
    settled: [],
    undoStack: [],
    redoStack: [],
    lastManualEditAt: 0,
  };
}

function shiftPosAfterSplice(
  pos: number,
  spanStart: number,
  oldEnd: number,
  oldRawLength: number,
  delta: number,
  fallbackPos: number,
): number {
  if (pos >= oldEnd) {
    return Math.max(0, pos + delta);
  }
  if (oldRawLength > 0 && pos <= spanStart) {
    return pos;
  }
  return fallbackPos;
}

function shiftSettledAfterSplice(
  settled: SettledHighlight[],
  spanStart: number,
  oldEnd: number,
  oldRawLength: number,
  delta: number,
  nextTextLength: number,
): SettledHighlight[] {
  const next: SettledHighlight[] = [];
  for (const item of settled) {
    if (item.start >= oldEnd) {
      const start = Math.max(0, item.start + delta);
      const end = Math.min(nextTextLength, item.end + delta);
      if (end > start) next.push({ ...item, start, end });
    } else if (oldRawLength > 0 && item.end <= spanStart) {
      next.push(item);
    }
  }
  return next;
}

function spliceCookingSpanAt(
  state: MultiUtteranceEditorState,
  index: number,
  nextCommitted: string,
  nextInterim: string,
  flushing: boolean,
  now: number,
): MultiUtteranceEditorState {
  const span = state.cooking[index];
  if (!span) return state;

  const { spoken, committedDisplayLength } = joinSpokenText(nextCommitted, nextInterim);
  const oldEnd = span.start + span.rawLength;
  const before = state.text.slice(0, span.start);
  const after = state.text.slice(oldEnd);

  const { leadingSpace, trailingSpace } = spoken
    ? computeSmartSpacing(before, after, spoken)
    : { leadingSpace: false, trailingSpace: false };
  const inserted = spoken ? `${leadingSpace ? " " : ""}${spoken}${trailingSpace ? " " : ""}` : "";
  const nextText = `${before}${inserted}${after}`;
  const delta = inserted.length - span.rawLength;
  const spanTip = span.start + (leadingSpace ? 1 : 0) + spoken.length;

  const updatedSpan: CookingSpan = {
    ...span,
    rawLength: inserted.length,
    leadingSpace,
    trailingSpace,
    committedText: nextCommitted,
    interimText: nextInterim,
    spokenText: spoken,
    committedDisplayLength,
    flushing,
    lastActivityAt: now,
  };

  const nextCooking = state.cooking.map((entry, i) => {
    if (i === index) return updatedSpan;
    if (i > index) return { ...entry, start: entry.start + delta };
    return entry;
  });

  const nextSelection: TextSelection = {
    start: shiftPosAfterSplice(state.selection.start, span.start, oldEnd, span.rawLength, delta, spanTip),
    end: shiftPosAfterSplice(state.selection.end, span.start, oldEnd, span.rawLength, delta, spanTip),
  };

  // When a caret rests immediately after a span that just grew a trailing glue space to protect
  // a following word, keep the caret cleanly right after the spoken text rather than past the space.
  const wasRestingAtVisualTip =
    state.selection.start === state.selection.end &&
    state.selection.start === getCookingVisualRange(span).end &&
    index === state.cooking.length - 1;
  const clampedSelection = clampSelection(
    nextText.length,
    wasRestingAtVisualTip ? { start: spanTip, end: spanTip } : nextSelection,
  );

  return {
    ...state,
    text: nextText,
    selection: clampedSelection,
    cooking: nextCooking,
    settled: shiftSettledAfterSplice(state.settled, span.start, oldEnd, span.rawLength, delta, nextText.length),
  };
}

/**
 * Registers a newly released hold utterance as its own anchored cooking span without disturbing
 * or prematurely finalizing any previously released utterances that are still cooking.
 */
export function registerCookingSpan(
  state: MultiUtteranceEditorState,
  options: {
    id: number;
    buffer: HoldTranscriptBuffer;
    flushing: boolean;
    now: number;
  },
): { state: MultiUtteranceEditorState; cancelledIds: number[] } {
  const { id, buffer, flushing, now } = options;
  const hasText = Boolean(normalizeChunk(buffer.committed) || normalizeChunk(buffer.interim));
  if (!hasText && !flushing) {
    return { state, cancelledIds: [] };
  }

  const sel = clampSelection(state.text.length, state.selection);
  let baseText = state.text;
  let nextUndo = state.undoStack;
  let nextRedo = state.redoStack;
  let nextCooking = state.cooking;
  let nextSettled = state.settled;
  const cancelledIds: number[] = [];

  if (sel.end > sel.start) {
    const delta = -(sel.end - sel.start);
    nextUndo = pushHistory(nextUndo, { text: state.text, selection: sel });
    nextRedo = [];
    baseText = `${state.text.slice(0, sel.start)}${state.text.slice(sel.end)}`;
    const kept: CookingSpan[] = [];
    for (const entry of state.cooking) {
      const entryEnd = entry.start + entry.rawLength;
      if (entryEnd <= sel.start) {
        kept.push(entry);
      } else if (entry.start >= sel.end) {
        kept.push({ ...entry, start: entry.start + delta });
      } else {
        cancelledIds.push(entry.id);
      }
    }
    nextCooking = kept;
    nextSettled = shiftSettledAfterSplice(state.settled, sel.start, sel.end, sel.end - sel.start, delta, baseText.length);
  }

  // If the caret sits inside a still-cooking span's raw glue region, snap outside so siblings never nest.
  let anchor = sel.start;
  let insertAt = nextCooking.length;
  for (let i = 0; i < nextCooking.length; i++) {
    const entry = nextCooking[i];
    const entryEnd = entry.start + entry.rawLength;
    if (anchor < entry.start) {
      insertAt = i;
      break;
    }
    if (anchor > entry.start && anchor < entryEnd) {
      const visualEnd = getCookingVisualRange(entry).end;
      if (anchor >= visualEnd) {
        anchor = entryEnd;
      } else {
        cancelledIds.push(entry.id);
        nextCooking = nextCooking.filter((item) => item.id !== entry.id);
        i -= 1;
        continue;
      }
    }
    // Equal zero-length or touching anchors stay ordered chronologically (new utterance after existing).
    insertAt = i + 1;
  }

  const placeholder: CookingSpan = {
    id,
    start: anchor,
    rawLength: 0,
    leadingSpace: false,
    trailingSpace: false,
    committedText: "",
    interimText: "",
    spokenText: "",
    committedDisplayLength: 0,
    flushing,
    lastActivityAt: now,
  };

  const withPlaceholder: MultiUtteranceEditorState = {
    ...state,
    text: baseText,
    selection: { start: anchor, end: anchor },
    cooking: [...nextCooking.slice(0, insertAt), placeholder, ...nextCooking.slice(insertAt)],
    settled: nextSettled,
    undoStack: nextUndo,
    redoStack: nextRedo,
  };

  if (!hasText) {
    return { state: withPlaceholder, cancelledIds };
  }

  const committed = normalizeChunk(buffer.committed);
  const interim = normalizeChunk(buffer.interim);
  const populated = spliceCookingSpanAt(withPlaceholder, insertAt, committed, interim, flushing, now);
  return { state: populated, cancelledIds };
}

export function applyCookingTranscript(
  state: MultiUtteranceEditorState,
  utteranceId: number,
  kind: "interim" | "final",
  rawText: string,
  now: number,
): MultiUtteranceEditorState {
  const index = state.cooking.findIndex((entry) => entry.id === utteranceId);
  if (index === -1) return state;

  const clean = normalizeChunk(rawText);
  if (!clean) return state;

  const span = state.cooking[index];
  const nextCommitted = kind === "final" ? mergeFinalChunk(span.committedText, clean) : span.committedText;
  const nextInterim = kind === "interim" ? clean : "";
  return spliceCookingSpanAt(state, index, nextCommitted, nextInterim, span.flushing, now);
}

export function markCookingSpanFlushed(
  state: MultiUtteranceEditorState,
  utteranceId: number,
  now: number,
): MultiUtteranceEditorState {
  const index = state.cooking.findIndex((entry) => entry.id === utteranceId);
  if (index === -1) return state;

  const span = state.cooking[index];
  if (!span.spokenText) {
    return {
      ...state,
      cooking: state.cooking.filter((entry) => entry.id !== utteranceId),
    };
  }
  if (!span.flushing) return state;

  return {
    ...state,
    cooking: state.cooking.map((entry, i) =>
      i === index ? { ...entry, flushing: false, lastActivityAt: now } : entry,
    ),
  };
}

export function finalizeCookingSpan(
  state: MultiUtteranceEditorState,
  utteranceId: number,
  now: number,
): { state: MultiUtteranceEditorState; finalizedText: boolean } {
  const span = state.cooking.find((entry) => entry.id === utteranceId);
  if (!span) return { state, finalizedText: false };

  const remaining = state.cooking.filter((entry) => entry.id !== utteranceId);
  const range = getCookingVisualRange(span);
  if (range.end <= range.start) {
    return { state: { ...state, cooking: remaining }, finalizedText: false };
  }

  const withoutSpan = `${state.text.slice(0, span.start)}${state.text.slice(span.start + span.rawLength)}`;
  return {
    finalizedText: true,
    state: {
      ...state,
      cooking: remaining,
      settled: [...state.settled, { id: span.id, start: range.start, end: range.end, at: now }],
      undoStack: pushHistory(state.undoStack, {
        text: withoutSpan,
        selection: { start: span.start, end: span.start },
      }),
      redoStack: [],
    },
  };
}

export function setMultiSelection(
  state: MultiUtteranceEditorState,
  rawSelection: TextSelection,
): MultiUtteranceEditorState {
  const next = clampSelection(state.text.length, rawSelection);
  if (next.start === state.selection.start && next.end === state.selection.end) {
    return state;
  }
  return { ...state, selection: next };
}

/**
 * Applies a manual edit to the textarea while preserving any unrelated cooking utterances
 * located strictly before or after the edited slice. Only utterances whose text was directly
 * edited are released and returned in `cancelledIds`.
 */
export function applyMultiManualChange(
  state: MultiUtteranceEditorState,
  nextText: string,
  rawSelection: TextSelection,
  now: number,
): { state: MultiUtteranceEditorState; cancelledIds: number[] } {
  const nextSelection = clampSelection(nextText.length, rawSelection);
  if (nextText === state.text) {
    return { state: setMultiSelection(state, nextSelection), cancelledIds: [] };
  }

  const prevText = state.text;
  const minLen = Math.min(prevText.length, nextText.length);
  let prefix = 0;
  while (prefix < minLen && prevText[prefix] === nextText[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevText[prevText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const editStart = prefix;
  const editEnd = prevText.length - suffix;
  const delta = nextText.length - prevText.length;

  const nextCooking: CookingSpan[] = [];
  const cancelledIds: number[] = [];
  for (const span of state.cooking) {
    const spanEnd = span.start + span.rawLength;
    if (
      (span.rawLength > 0 && editEnd <= span.start) ||
      (span.rawLength === 0 &&
        (editEnd < span.start ||
          (editEnd === span.start && nextSelection.start <= span.start + Math.max(0, delta))))
    ) {
      nextCooking.push({ ...span, start: Math.max(0, span.start + delta) });
    } else if (editStart >= spanEnd) {
      nextCooking.push(span);
    } else {
      cancelledIds.push(span.id);
    }
  }

  const deltaLen = Math.abs(delta);
  const timedOut = now - state.lastManualEditAt > MANUAL_UNDO_COALESCE_MS;
  const insertedChar =
    nextText.length === prevText.length + 1 && nextSelection.start > 0
      ? nextText[nextSelection.start - 1]
      : "";
  const hitBoundary = insertedChar === " " || insertedChar === "\n";
  const shouldPush =
    cancelledIds.length > 0 || state.undoStack.length === 0 || deltaLen > 1 || timedOut || hitBoundary;

  return {
    cancelledIds,
    state: {
      ...state,
      text: nextText,
      selection: nextSelection,
      cooking: nextCooking,
      settled: shiftSettledAfterSplice(state.settled, editStart, editEnd, editEnd - editStart, delta, nextText.length),
      undoStack: shouldPush
        ? pushHistory(state.undoStack, { text: prevText, selection: state.selection })
        : state.undoStack,
      redoStack: [],
      lastManualEditAt: now,
    },
  };
}

export function clearExpiredMultiSettled(
  state: MultiUtteranceEditorState,
  now: number,
): MultiUtteranceEditorState {
  if (state.settled.length === 0) return state;
  const remaining = state.settled.filter((item) => now - item.at < SETTLED_HIGHLIGHT_MS);
  if (remaining.length === state.settled.length) return state;
  return { ...state, settled: remaining };
}

export function applyMultiUndo(state: MultiUtteranceEditorState): {
  state: MultiUtteranceEditorState;
  cancelledIds: number[];
} {
  const nonEmptyCooking = state.cooking.filter((entry) => entry.spokenText.length > 0);
  if (nonEmptyCooking.length > 0) {
    const latest = nonEmptyCooking[nonEmptyCooking.length - 1];
    const withoutLatest = `${state.text.slice(0, latest.start)}${state.text.slice(latest.start + latest.rawLength)}`;
    const delta = -latest.rawLength;
    return {
      cancelledIds: [latest.id],
      state: {
        ...state,
        text: withoutLatest,
        selection: clampSelection(withoutLatest.length, { start: latest.start, end: latest.start }),
        cooking: state.cooking
          .filter((entry) => entry.id !== latest.id)
          .map((entry) => (entry.start >= latest.start + latest.rawLength ? { ...entry, start: entry.start + delta } : entry)),
        settled: [],
        redoStack: pushHistory(state.redoStack, { text: state.text, selection: state.selection }),
        lastManualEditAt: 0,
      },
    };
  }

  if (state.undoStack.length === 0) {
    return { state, cancelledIds: [] };
  }
  const previous = state.undoStack[state.undoStack.length - 1];
  return {
    cancelledIds: state.cooking.map((entry) => entry.id),
    state: {
      ...state,
      text: previous.text,
      selection: clampSelection(previous.text.length, previous.selection),
      cooking: [],
      settled: [],
      undoStack: state.undoStack.slice(0, -1),
      redoStack: pushHistory(state.redoStack, { text: state.text, selection: state.selection }),
      lastManualEditAt: 0,
    },
  };
}

export function applyMultiRedo(state: MultiUtteranceEditorState): MultiUtteranceEditorState {
  if (state.cooking.length > 0 || state.redoStack.length === 0) return state;
  const next = state.redoStack[state.redoStack.length - 1];
  return {
    ...state,
    text: next.text,
    selection: clampSelection(next.text.length, next.selection),
    settled: [],
    undoStack: pushHistory(state.undoStack, { text: state.text, selection: state.selection }),
    redoStack: state.redoStack.slice(0, -1),
    lastManualEditAt: 0,
  };
}

export function clearMultiDocument(state: MultiUtteranceEditorState): {
  state: MultiUtteranceEditorState;
  cancelledIds: number[];
} {
  if (!state.text && state.cooking.length === 0) {
    return { state, cancelledIds: [] };
  }
  return {
    cancelledIds: state.cooking.map((entry) => entry.id),
    state: {
      ...state,
      text: "",
      selection: { start: 0, end: 0 },
      cooking: [],
      settled: [],
      undoStack: state.text ? pushHistory(state.undoStack, { text: state.text, selection: state.selection }) : state.undoStack,
      redoStack: [],
      lastManualEditAt: 0,
    },
  };
}

export function getDocumentRuns(state: MultiUtteranceEditorState): DocumentRun[] {
  const { text, cooking, settled } = state;
  type Marker =
    | { kind: "cooking"; start: number; end: number; span: CookingSpan }
    | { kind: "settled"; start: number; end: number; item: SettledHighlight };

  const markers: Marker[] = [];
  for (const span of cooking) {
    const range = getCookingVisualRange(span);
    if (range.end > range.start && range.end <= text.length) {
      markers.push({ kind: "cooking", start: range.start, end: range.end, span });
    }
  }
  for (const item of settled) {
    if (item.end > item.start && item.end <= text.length) {
      markers.push({ kind: "settled", start: item.start, end: item.end, item });
    }
  }
  markers.sort((a, b) => a.start - b.start || (a.kind === "cooking" ? -1 : 1));

  const runs: DocumentRun[] = [];
  let cursor = 0;
  for (const marker of markers) {
    if (marker.start < cursor) continue;
    if (marker.start > cursor) {
      runs.push({
        kind: "plain",
        key: `plain-${cursor}`,
        start: cursor,
        text: text.slice(cursor, marker.start),
      });
    }
    const slice = text.slice(marker.start, marker.end);
    if (marker.kind === "cooking") {
      const splitAt = Math.min(slice.length, marker.span.committedDisplayLength);
      runs.push({
        kind: "cooking",
        key: `cooking-${marker.span.id}`,
        id: marker.span.id,
        start: marker.start,
        committedText: slice.slice(0, splitAt),
        interimText: slice.slice(splitAt),
        text: slice,
      });
    } else {
      runs.push({
        kind: "settled",
        key: `settled-${marker.item.id}`,
        id: marker.item.id,
        start: marker.start,
        text: slice,
      });
    }
    cursor = marker.end;
  }

  if (cursor < text.length || runs.length === 0) {
    runs.push({
      kind: "plain",
      key: `plain-${cursor}`,
      start: cursor,
      text: text.slice(cursor),
    });
  }

  return runs;
}
