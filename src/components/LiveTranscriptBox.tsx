import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { LiveSessionStatus } from '../hooks/useLiveTranscription';
import { PanelScrollbar } from './PanelScrollbar';
import {
  getDocumentRuns,
  type MultiUtteranceEditorState,
  type TextSelection,
} from '../lib/transcriptEditor';

interface CaretCoords {
  left: number;
  top: number;
  height: number;
}

interface LiveTranscriptBoxProps {
  editor: MultiUtteranceEditorState;
  status: LiveSessionStatus;
  isFocused: boolean;
  maxHeightPx: number;
  placeholder: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onFocus: () => void;
  onBlur: () => void;
  onChange: (nextText: string, selection: TextSelection) => void;
  onSelectionChange: (selection: TextSelection) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
}

function renderWithCaretMarker(
  text: string,
  caretOffset: number | null,
  markerRef: RefObject<HTMLSpanElement | null>
) {
  if (caretOffset === null || caretOffset < 0 || caretOffset > text.length) {
    return text;
  }
  return (
    <>
      {text.slice(0, caretOffset)}
      <span
        ref={markerRef}
        className="inline-block w-0 h-[1.15em] align-[-0.16em]"
        aria-hidden="true"
      />
      {text.slice(caretOffset)}
    </>
  );
}

export function LiveTranscriptBox({
  editor,
  status,
  isFocused,
  maxHeightPx,
  placeholder,
  textareaRef,
  onFocus,
  onBlur,
  onChange,
  onSelectionChange,
  onKeyDown,
  onPaste,
}: LiveTranscriptBoxProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const caretMarkerRef = useRef<HTMLSpanElement | null>(null);
  const latestTextRef = useRef(editor.text);
  latestTextRef.current = editor.text;
  const lastDomSelectionRef = useRef<{ text: string; start: number; end: number } | null>(null);

  const [mirrorBox, setMirrorBox] = useState<{ width: number; left: number } | null>(null);
  const [caretCoords, setCaretCoords] = useState<CaretCoords | null>(null);

  const runs = getDocumentRuns(editor);
  const hasVisibleCooking = editor.cooking.some((span) => span.spokenText.length > 0);
  const isLive = isFocused && (status === 'listening' || status === 'connecting');
  const isCollapsedCaret = editor.selection.start === editor.selection.end;

  // Auto-grow stage height to fit content (up to the composer max).
  // Measure the mirror's in-flow height (offsetHeight), not textarea
  // scrollHeight (never drops below box height, so it can't shrink back
  // after send).
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    const stage = stageRef.current;
    if (!ta || !stage) return;
    const mirror = mirrorRef.current;
    const contentHeight = mirror ? mirror.offsetHeight : ta.scrollHeight;
    const target = Math.max(40, Math.min(contentHeight || 40, maxHeightPx));
    const next = `${target}px`;
    if (stage.style.height !== next) {
      stage.style.height = next;
    }
  }, [editor.text, maxHeightPx, textareaRef, mirrorBox]);

  // Only push selection into the native textarea for programmatic edits (dictation splices, undo/redo)
  // so React never interferes with active pointer drag-selection or backward selection direction.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || document.activeElement !== el) return;
    if (el.selectionStart !== editor.selection.start || el.selectionEnd !== editor.selection.end) {
      el.setSelectionRange(editor.selection.start, editor.selection.end, el.selectionDirection);
    }
  }, [editor.text, editor.selection.start, editor.selection.end, textareaRef]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const syncBox = () => {
      const nextWidth = el.clientWidth;
      const nextLeft = el.clientLeft;
      setMirrorBox((prev) =>
        prev && prev.width === nextWidth && prev.left === nextLeft
          ? prev
          : { width: nextWidth, left: nextLeft }
      );
      if (mirrorRef.current) {
        mirrorRef.current.style.transform =
          el.scrollTop !== 0 ? `translate3d(0, ${-el.scrollTop}px, 0)` : '';
      }
    };
    syncBox();

    const observer = new ResizeObserver(syncBox);
    observer.observe(el);
    return () => observer.disconnect();
  }, [textareaRef]);

  const measureGeometry = useCallback(() => {
    const mirror = mirrorRef.current;
    if (!mirror) return;
    const mirrorRect = mirror.getBoundingClientRect();
    const marker = caretMarkerRef.current;
    if (marker && isLive && isCollapsedCaret) {
      const rect = marker.getBoundingClientRect();
      setCaretCoords({
        left: rect.left - mirrorRect.left,
        top: rect.top - mirrorRect.top,
        height: Math.max(20, rect.height),
      });
    } else {
      setCaretCoords((prev) => (prev === null ? prev : null));
    }
  }, [isLive, isCollapsedCaret]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (el) {
      if (mirrorRef.current) {
        mirrorRef.current.style.transform =
          el.scrollTop !== 0 ? `translate3d(0, ${-el.scrollTop}px, 0)` : '';
      }
      setMirrorBox((prev) =>
        prev && prev.width === el.clientWidth && prev.left === el.clientLeft
          ? prev
          : { width: el.clientWidth, left: el.clientLeft }
      );
    }
    measureGeometry();
  }, [
    measureGeometry,
    mirrorBox,
    editor.text,
    editor.selection.start,
    editor.selection.end,
    textareaRef,
  ]);

  useEffect(() => {
    if (!document.fonts?.ready) return;
    let active = true;
    document.fonts.ready.then(() => {
      if (active) measureGeometry();
    });
    return () => {
      active = false;
    };
  }, [measureGeometry]);

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    lastDomSelectionRef.current = { text: el.value, start, end };
    if (el.clientWidth !== mirrorBox?.width || el.clientLeft !== mirrorBox?.left) {
      setMirrorBox({ width: el.clientWidth, left: el.clientLeft });
    }
    if (mirrorRef.current) {
      mirrorRef.current.style.transform =
        el.scrollTop !== 0 ? `translate3d(0, ${-el.scrollTop}px, 0)` : '';
    }
    onChange(el.value, { start, end });
  };

  const syncSelectionFromDom = useCallback(() => {
    const el = textareaRef.current;
    if (!el || document.activeElement !== el) return;
    // Skip stale DOM selection events firing before React commits a background cooking update.
    if (el.value !== latestTextRef.current) return;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    lastDomSelectionRef.current = { text: el.value, start, end };
    onSelectionChange({ start, end });
  }, [onSelectionChange, textareaRef]);

  useEffect(() => {
    document.addEventListener('selectionchange', syncSelectionFromDom);
    return () => {
      document.removeEventListener('selectionchange', syncSelectionFromDom);
    };
  }, [syncSelectionFromDom]);

  let caretPlaced = false;
  const claimCaretOffset = (runStart: number, runLength: number, isLast: boolean): number | null => {
    if (!isLive || !isCollapsedCaret || caretPlaced) return null;
    const pos = editor.selection.start;
    if (pos >= runStart && (pos < runStart + runLength || (pos === runStart + runLength && (isLast || runLength === 0)))) {
      caretPlaced = true;
      return pos - runStart;
    }
    if (isLast && pos >= runStart) {
      caretPlaced = true;
      return Math.min(runLength, pos - runStart);
    }
    return null;
  };

  return (
    <div
      ref={stageRef}
      className="relative w-full overflow-hidden"
      style={{ height: 40 }}
      data-testid="talk-composer-stage"
      data-pending={hasVisibleCooking ? 'true' : 'false'}
      data-cooking-count={String(editor.cooking.length)}
      data-live={isLive ? 'true' : 'false'}
    >
      {/* Pixel-locked visual ink layer: finalized text is plain theme ink
          (dark in light mode, white in dark mode), non-finalized cooking
          spans carry the RGB cycling color. */}
      <div
        ref={mirrorRef}
        aria-hidden="true"
        dir="auto"
        className="talk-composer-metrics pointer-events-none select-none absolute top-0 px-0 py-[10px] text-[14.5px] leading-[20px] font-[450] text-[#0f172a]"
        style={{
          left: mirrorBox !== null ? `${mirrorBox.left}px` : '0px',
          width: mirrorBox !== null ? `${mirrorBox.width}px` : '100%',
        }}
      >
        {runs.map((run, idx) => {
          const isLast = idx === runs.length - 1;
          if (run.kind === 'cooking') {
            const committedOffset = claimCaretOffset(
              run.start,
              run.committedText.length,
              isLast && run.interimText.length === 0
            );
            const interimOffset = claimCaretOffset(
              run.start + run.committedText.length,
              run.interimText.length,
              isLast
            );
            return (
              <span
                key={run.key}
                data-testid="pending-segment"
                data-cooking-id={String(run.id)}
                className="interim-token-fade"
              >
                {run.committedText &&
                  renderWithCaretMarker(run.committedText, committedOffset, caretMarkerRef)}
                {run.interimText &&
                  renderWithCaretMarker(run.interimText, interimOffset, caretMarkerRef)}
              </span>
            );
          }

          const offset = claimCaretOffset(run.start, run.text.length, isLast);
          if (run.kind === 'settled') {
            return (
              <span key={run.key} data-testid="settled-segment">
                {renderWithCaretMarker(run.text, offset, caretMarkerRef)}
              </span>
            );
          }

          return <span key={run.key}>{renderWithCaretMarker(run.text, offset, caretMarkerRef)}</span>;
        })}
        {'\u200b'}

        {/* Soft gliding beam hugging the live caret while holding Space */}
        {isLive && isCollapsedCaret && caretCoords && (
          <span
            data-testid="live-caret-beam"
            className="live-caret-beam pointer-events-none absolute top-0 left-0 w-[2px] rounded-full bg-[#2563EB] dark:bg-sky-400 will-change-transform"
            style={{
              height: `${caretCoords.height}px`,
              transform: `translate3d(${caretCoords.left}px, ${caretCoords.top}px, 0)`,
            }}
          />
        )}
      </div>

      {/* Real native editable textarea pinned to the stage so the whole area is selectable */}
      <textarea
        id="chat-composer-input"
        ref={textareaRef}
        aria-label="Ask your study tutor"
        dir="auto"
        value={editor.text}
        onFocus={onFocus}
        onBlur={onBlur}
        onChange={handleChange}
        onSelect={syncSelectionFromDom}
        onClick={syncSelectionFromDom}
        onKeyUp={syncSelectionFromDom}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop;
          if (mirrorRef.current) {
            mirrorRef.current.style.transform = top !== 0 ? `translate3d(0, ${-top}px, 0)` : '';
          }
        }}
        spellCheck
        placeholder={placeholder}
        className={`talk-composer-metrics talk-composer-textarea absolute inset-0 z-10 h-full w-full resize-none overflow-y-auto bg-transparent px-0 py-[10px] text-[14.5px] leading-[20px] font-[450] focus:outline-none ${
          isLive && isCollapsedCaret ? 'caret-transparent' : 'caret-[#0f172a]'
        }`}
      />

      {/* Exact custom scroller (same as textbook panels) shown only when the
          capped composer actually overflows; native bar is hidden in CSS. */}
      <PanelScrollbar scrollRef={textareaRef} />
    </div>
  );
}
