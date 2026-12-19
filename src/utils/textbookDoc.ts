import type {
  TextbookBoxVariant,
  TextbookConvertedBlock,
  TextbookFigureAlign,
} from '../types/talk';
import {
  classifyCalloutVariantFromText,
  isMarkdownTableSeparatorLine,
  isPipeTableRowCandidate,
  mapBoxVariantFromTag,
  normalizeMarkdownTables,
  parseMarkdownTableAlignments,
  splitMarkdownTableRow,
  unwrapSoftWrappedMarkdownLines,
} from './textbookLayout';
import {
  isDiagramCodeLanguage,
  matchUnfencedDiagramBlock,
} from './diagramLayout';

export type TextbookDocLineStyle =
  | 'normal'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'num'
  | 'alpha_en'
  | 'alpha_fa'
  | 'bullet'
  | 'quote';

export interface TextbookDocLineNode {
  kind: 'line';
  id: string;
  style: TextbookDocLineStyle;
  indent: number;
  marker?: string;
  text: string;
  boldRanges?: Array<[number, number]>;
  boxId?: string;
  boxVariant?: TextbookBoxVariant;
}

export interface TextbookDocFigureNode {
  kind: 'figure';
  id: string;
  pageNumber: number;
  figureId?: string;
  figureCode?: string;
  caption?: string;
  align?: TextbookFigureAlign;
  widthPct?: number;
  boxId?: string;
  boxVariant?: TextbookBoxVariant;
}

export type TextbookDocNode = TextbookDocLineNode | TextbookDocFigureNode;

export interface TextbookDocSelection {
  startLineIdx: number;
  startOffset: number;
  endLineIdx: number;
  endOffset: number;
}

export type TextbookDocFormatCommand =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'num'
  | 'alpha_en'
  | 'alpha_fa'
  | 'bullet'
  | 'quote'
  | 'normal'
  | 'indent'
  | 'outdent'
  | 'delete';

export interface HierarchyTierTheme {
  tierKey: string;
  label: string;
  /** Framed heading box classes (always exact 2px border, 12px radius) */
  boxClass: string;
  /** Mini marker badge classes for lists (always exact 2px border, 8px radius) */
  badgeClass: string;
  /** Exact 2px downward rail fill class matching border color */
  railClass: string;
  /** Exact 2px downward rail border class for DPR-consistent thickness */
  railBorderClass: string;
  /** Heading typography classes */
  headingTextClass: string;
  /** Small color dot/swatch for context menu */
  swatchClass: string;
}

const MAX_INDENT = 4;

/** Markdown horizontal rule line (`---`, `***`, `___`, optionally spaced). */
export const TEXTBOOK_RULE_LINE_RE = /^(?:-{3,}|\*{3,}|_{3,})$/;

/** A line that starts a new structural element (never joined to the previous line). */
const STRUCTURAL_LINE_START_RE =
  /^(?:#{1,6}\s+|>|```|~~~|\$\$|\\\[|\[\[|\||[-*•▪◦‣]\s+|[0-9۰-۹٠-٩]{1,3}[.)]\s+|[a-zA-Z][.)]\s+)/;

/** A line that begins a list item (its body may continue on the following block). */
const LIST_MARKER_LINE_RE =
  /^(?:[-*•▪◦‣]\s+|[0-9۰-۹٠-٩]{1,3}[.)]\s+|[a-zA-Z][.)]\s+|(?:الف|ب|پ|ت|ث|ج|چ|ح|خ|د|ذ|ر|ز|ژ|س|ش|ص|ض|ط|ظ|ع|غ|ف|ق|ک|گ|ل|م|ن|و|هـ|ه|ی)\s*[.)\-–]\s+)/;

/**
 * Section/major-heading line kept as plain prose by the source (e.g. `۲-۲. معماری میز کار`).
 * A list must not continue across one of these — every section restarts its numbering.
 */
export const SECTION_NUMBER_LINE_RE =
  /^(?:فصل|بخش|پیوست|ضمیمه)\s|^[0-9۰-۹٠-٩]{1,2}\s*[-–.]\s*[0-9۰-۹٠-٩]{1,2}\s*[.)–-]?\s+\S/;

/** A line that already ends a sentence/paragraph, so the next line starts fresh. */
const STRUCTURAL_LINE_END_RE = /(?:[.!?؟…۔:؛»)\]|]|[*_`])$/;

const CALLOUT_KEYWORD_LINE_LIKE_RE =
  /^(?:\[![A-Z]+\]|\*\*(?:نکته|توجه|مثال|تمرین|فعالیت|جمع‌بندی|هدف|واژه|تعریف)\b)/;

/**
 * Scanned pages / AI restructuring often emit each *visual* line as its own
 * text block. Line-level unwrapping can't touch those, which leaves prose
 * broken mid-sentence. This merges consecutive text blocks back together when
 * the first one clearly stops mid-sentence and the next one continues prose.
 * Only line joins happen — no word is added, removed or reordered.
 */
export function coalesceSoftSplitTextBlocks(
  blocks: TextbookConvertedBlock[]
): TextbookConvertedBlock[] {
  const out: TextbookConvertedBlock[] = [];
  for (const blk of blocks) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.type === 'text' &&
      blk.type === 'text' &&
      (prev.boxId ?? '') === (blk.boxId ?? '') &&
      (prev.boxVariant ?? '') === (blk.boxVariant ?? '')
    ) {
      const prevLines = (prev.content || '').replace(/\r/g, '').split('\n');
      const nextLines = (blk.content || '').replace(/\r/g, '').split('\n');
      let last = prevLines.length - 1;
      while (last >= 0 && !prevLines[last].trim()) last--;
      let first = 0;
      while (first < nextLines.length && !nextLines[first].trim()) first++;

      const lastLine = last >= 0 ? prevLines[last].trim() : '';
      const firstLine = first < nextLines.length ? nextLines[first].trim() : '';

      const isListItemLast = LIST_MARKER_LINE_RE.test(lastLine);
      const canJoin =
        Boolean(lastLine) &&
        Boolean(firstLine) &&
        lastLine.length >= 16 &&
        !TEXTBOOK_RULE_LINE_RE.test(lastLine) &&
        // A heading/quote/table/math line never continues into the next block…
        (!STRUCTURAL_LINE_START_RE.test(lastLine) || isListItemLast) &&
        // …but a list item that stops mid-sentence does: its body follows.
        !STRUCTURAL_LINE_END_RE.test(lastLine) &&
        // A colon-ended next line is a lead-in paragraph, not a continuation.
        !/[:：]$/.test(firstLine) &&
        !STRUCTURAL_LINE_START_RE.test(firstLine) &&
        !CALLOUT_KEYWORD_LINE_LIKE_RE.test(firstLine);

      if (canJoin) {
        out[out.length - 1] = {
          ...prev,
          content: `${prevLines.slice(0, last + 1).join('\n')}\n${nextLines
            .slice(first)
            .join('\n')}`.trim(),
        };
        continue;
      }
    }
    out.push(blk);
  }
  return out;
}

// Standard Persian alphabetical enumeration (Alefba / Abjad progression)
export const PERSIAN_LIST_LETTERS = [
  'الف',
  'ب',
  'پ',
  'ت',
  'ث',
  'ج',
  'چ',
  'ح',
  'خ',
  'د',
  'ذ',
  'ر',
  'ز',
  'ژ',
  'س',
  'ش',
  'ص',
  'ض',
  'ط',
  'ظ',
  'ع',
  'غ',
  'ف',
  'ق',
  'ک',
  'گ',
  'ل',
  'م',
  'ن',
  'و',
  'هـ',
  'ی',
] as const;

export const PERSIAN_ABJAD_LETTERS = [
  'الف',
  'ب',
  'ج',
  'د',
  'هـ',
  'و',
  'ز',
  'ح',
  'ط',
  'ی',
  'ک',
  'ل',
  'م',
  'ن',
] as const;

const PERSIAN_DIGIT_MAP: Record<string, string> = {
  '۰': '0',
  '۱': '1',
  '۲': '2',
  '۳': '3',
  '۴': '4',
  '۵': '5',
  '۶': '6',
  '۷': '7',
  '۸': '8',
  '۹': '9',
  '٠': '0',
  '١': '1',
  '٢': '2',
  '٣': '3',
  '٤': '4',
  '٥': '5',
  '٦': '6',
  '٧': '7',
  '٨': '8',
  '٩': '9',
};

export function toAsciiDigits(raw: string): string {
  return raw.replace(/[۰-۹٠-٩]/g, (d) => PERSIAN_DIGIT_MAP[d] ?? d);
}

export function normalizeOrderedSelection(
  sel: TextbookDocSelection
): TextbookDocSelection {
  if (
    sel.startLineIdx > sel.endLineIdx ||
    (sel.startLineIdx === sel.endLineIdx && sel.startOffset > sel.endOffset)
  ) {
    return {
      startLineIdx: sel.endLineIdx,
      startOffset: sel.endOffset,
      endLineIdx: sel.startLineIdx,
      endOffset: sel.startOffset,
    };
  }
  return sel;
}

export function isHeadingStyle(style: TextbookDocLineStyle): boolean {
  return style === 'h1' || style === 'h2' || style === 'h3' || style === 'h4';
}

export function getHeadingLevel(style: TextbookDocLineStyle): number {
  switch (style) {
    case 'h1':
      return 1;
    case 'h2':
      return 2;
    case 'h3':
      return 3;
    case 'h4':
      return 4;
    default:
      return 0;
  }
}

export function isListStyle(style: TextbookDocLineStyle): boolean {
  return (
    style === 'num' ||
    style === 'alpha_en' ||
    style === 'alpha_fa' ||
    style === 'bullet'
  );
}

/**
 * Returns unboxed monochrome/slate hierarchy themes.
 * Preserves clear typographic scale, subtle structural guide rails, and zero rainbow colors.
 */
export function getHierarchyTierTheme(
  style: TextbookDocLineStyle,
  depth = 0
): HierarchyTierTheme {
  if (style === 'h1') {
    return {
      tierKey: 'h1-neutral',
      label: 'Main Title',
      boxClass: 'border-b border-slate-200/90 dark:border-slate-800 pb-2',
      badgeClass: 'text-slate-950 dark:text-white font-bold',
      railClass: 'bg-slate-400/80 dark:bg-slate-600/80',
      railBorderClass: 'border-slate-400/80 dark:border-slate-600/80',
      headingTextClass:
        'font-display font-bold text-[22px] sm:text-[24px] leading-[1.35] tracking-tight text-slate-950 dark:text-white',
      swatchClass: 'bg-slate-900 dark:bg-slate-100',
    };
  }

  if (style === 'h2') {
    return {
      tierKey: 'h2-neutral',
      label: 'Subtitle',
      boxClass: '',
      badgeClass: 'text-slate-900 dark:text-slate-100 font-semibold',
      railClass: 'bg-slate-300/90 dark:bg-slate-700/80',
      railBorderClass: 'border-slate-300/90 dark:border-slate-700/80',
      headingTextClass:
        'font-display font-semibold text-[18px] sm:text-[19px] leading-[1.4] tracking-tight text-slate-900 dark:text-slate-100',
      swatchClass: 'bg-slate-700 dark:bg-slate-300',
    };
  }

  if (style === 'h3') {
    return {
      tierKey: 'h3-neutral',
      label: 'Section',
      boxClass: '',
      badgeClass: 'text-slate-800 dark:text-slate-200 font-semibold',
      railClass: 'bg-slate-300/75 dark:bg-slate-700/70',
      railBorderClass: 'border-slate-300/75 dark:border-slate-700/70',
      headingTextClass:
        'font-display font-semibold text-[15.5px] sm:text-[16px] leading-[1.45] text-slate-900 dark:text-slate-100',
      swatchClass: 'bg-slate-500 dark:bg-slate-400',
    };
  }

  if (style === 'h4') {
    return {
      tierKey: 'h4-neutral',
      label: 'Sub-section',
      boxClass: '',
      badgeClass: 'text-slate-700 dark:text-slate-300 font-semibold',
      railClass: 'bg-slate-200 dark:bg-slate-700/60',
      railBorderClass: 'border-slate-200 dark:border-slate-700/60',
      headingTextClass:
        'font-semibold text-[14.5px] sm:text-[15px] leading-[1.5] text-slate-800 dark:text-slate-200',
      swatchClass: 'bg-slate-400 dark:bg-slate-500',
    };
  }

  if (style === 'num') {
    if (depth === 0) {
      return {
        tierKey: 'num-neutral',
        label: 'Numbered',
        boxClass: '',
        badgeClass: 'text-slate-700 dark:text-slate-300 font-semibold',
        railClass: 'bg-slate-300/85 dark:bg-slate-700/75',
        railBorderClass: 'border-slate-300/85 dark:border-slate-700/75',
        headingTextClass: '',
        swatchClass: 'bg-slate-600 dark:bg-slate-300',
      };
    }
    if (depth === 1) {
      return {
        tierKey: 'num-sub-neutral',
        label: 'Sub-number',
        boxClass: '',
        badgeClass: 'text-slate-600 dark:text-slate-300 font-semibold',
        railClass: 'bg-slate-300/70 dark:bg-slate-700/65',
        railBorderClass: 'border-slate-300/70 dark:border-slate-700/65',
        headingTextClass: '',
        swatchClass: 'bg-slate-500 dark:bg-slate-400',
      };
    }
    return {
      tierKey: 'num-deep-neutral',
      label: 'Sub-number',
      boxClass: '',
      badgeClass: 'text-slate-500 dark:text-slate-400 font-semibold',
      railClass: 'bg-slate-200/90 dark:bg-slate-700/55',
      railBorderClass: 'border-slate-200/90 dark:border-slate-700/55',
      headingTextClass: '',
      swatchClass: 'bg-slate-400 dark:bg-slate-500',
    };
  }

  if (style === 'alpha_en' || style === 'alpha_fa') {
    if (depth <= 1) {
      return {
        tierKey: 'alpha-neutral',
        label: style === 'alpha_fa' ? 'الف، ب، پ' : 'a, b, c',
        boxClass: '',
        badgeClass: 'text-slate-700 dark:text-slate-300 font-semibold',
        railClass: 'bg-slate-300/75 dark:bg-slate-700/70',
        railBorderClass: 'border-slate-300/75 dark:border-slate-700/70',
        headingTextClass: '',
        swatchClass: 'bg-slate-500 dark:bg-slate-400',
      };
    }
    return {
      tierKey: 'alpha-sub-neutral',
      label: style === 'alpha_fa' ? 'الف، ب، پ' : 'a, b, c',
      boxClass: '',
      badgeClass: 'text-slate-600 dark:text-slate-400 font-semibold',
      railClass: 'bg-slate-200/90 dark:bg-slate-700/60',
      railBorderClass: 'border-slate-200/90 dark:border-slate-700/60',
      headingTextClass: '',
      swatchClass: 'bg-slate-400 dark:bg-slate-500',
    };
  }

  if (style === 'bullet') {
    if (depth === 0) {
      return {
        tierKey: 'bullet-neutral',
        label: 'Bullet',
        boxClass: '',
        badgeClass: 'text-slate-500 dark:text-slate-400 font-semibold',
        railClass: 'bg-slate-300/80 dark:bg-slate-700/70',
        railBorderClass: 'border-slate-300/80 dark:border-slate-700/70',
        headingTextClass: '',
        swatchClass: 'bg-slate-500 dark:bg-slate-400',
      };
    }
    if (depth === 1) {
      return {
        tierKey: 'bullet-sub-neutral',
        label: 'Sub-bullet',
        boxClass: '',
        badgeClass: 'text-slate-400 dark:text-slate-500 font-semibold',
        railClass: 'bg-slate-200/90 dark:bg-slate-700/60',
        railBorderClass: 'border-slate-200/90 dark:border-slate-700/60',
        headingTextClass: '',
        swatchClass: 'bg-slate-400 dark:bg-slate-500',
      };
    }
    return {
      tierKey: 'bullet-deep-neutral',
      label: 'Deep bullet',
      boxClass: '',
      badgeClass: 'text-slate-400 dark:text-slate-500 font-medium',
      railClass: 'bg-slate-200/80 dark:bg-slate-800/80',
      railBorderClass: 'border-slate-200/80 dark:border-slate-800/80',
      headingTextClass: '',
      swatchClass: 'bg-slate-400 dark:bg-slate-500',
    };
  }

  if (style === 'quote') {
    return {
      tierKey: 'quote-neutral',
      label: 'Note / Quote',
      boxClass: '',
      badgeClass: 'text-slate-600 dark:text-slate-400 font-medium',
      railClass: 'bg-slate-300/90 dark:bg-slate-700/80',
      railBorderClass: 'border-slate-300/90 dark:border-slate-700/80',
      headingTextClass: '',
      swatchClass: 'bg-slate-500',
    };
  }

  return {
    tierKey: 'normal',
    label: 'Normal text',
    boxClass: '',
    badgeClass: 'text-slate-600 dark:text-slate-400',
    railClass: 'bg-slate-300/80 dark:bg-slate-600/80',
    railBorderClass: 'border-slate-300/80 dark:border-slate-600/80',
    headingTextClass: '',
    swatchClass: 'bg-slate-400',
  };
}

export interface CalloutVariantTheme {
  variant: TextbookBoxVariant;
  boxClass: string;
  railClass: string;
  railBorderClass: string;
  textClass: string;
}

export function getCalloutTheme(variant?: TextbookBoxVariant): CalloutVariantTheme {
  const normalizedVariant: TextbookBoxVariant = variant || 'quote';
  return {
    variant: normalizedVariant,
    boxClass: '',
    railClass: 'bg-slate-300 dark:bg-slate-700',
    railBorderClass: 'border-slate-300 dark:border-slate-700',
    textClass: 'text-slate-800 dark:text-slate-200',
  };
}

export const DOC_CALLOUT_TAG_LINE_RE =
  /^\[!(KEY|NOTE|TIP|TRAP|WARNING|CAUTION|IMPORTANT|EXAMPLE|PROCESS|STEPS|FLOW|VOCAB|TERM|ETYMOLOGY|WORDS|COMPARE|VS|CONTRAST|GOAL|OBJECTIVE|OBJECTIVES|FOCUS|FORMULA|LAW|EQUATION|SUMMARY|TAKEAWAY|ACTIVITY|EXERCISE|DISCUSSION|EXPERIMENT)\](?:\s+(.*))?$/i;

export function normalizeBoldRanges(
  ranges: Array<[number, number]> | undefined,
  maxLen: number
): Array<[number, number]> | undefined {
  if (!ranges || ranges.length === 0 || maxLen <= 0) return undefined;
  const clipped = ranges
    .map(([s, e]): [number, number] => [
      Math.max(0, Math.min(maxLen, s)),
      Math.max(0, Math.min(maxLen, e)),
    ])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (clipped.length === 0) return undefined;

  const merged: Array<[number, number]> = [clipped[0]];
  for (let i = 1; i < clipped.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = clipped[i];
    if (cur[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

export function sliceBoldRanges(
  ranges: Array<[number, number]> | undefined,
  sliceStart: number,
  sliceEnd: number
): Array<[number, number]> | undefined {
  if (!ranges || ranges.length === 0 || sliceEnd <= sliceStart) return undefined;
  const out: Array<[number, number]> = [];
  for (const [s, e] of ranges) {
    const isectStart = Math.max(s, sliceStart);
    const isectEnd = Math.min(e, sliceEnd);
    if (isectEnd > isectStart) {
      out.push([isectStart - sliceStart, isectEnd - sliceStart]);
    }
  }
  return out.length > 0 ? out : undefined;
}

export function concatBoldRanges(
  rangesA: Array<[number, number]> | undefined,
  lenA: number,
  rangesB: Array<[number, number]> | undefined,
  lenB: number
): Array<[number, number]> | undefined {
  const combined: Array<[number, number]> = [];
  if (rangesA) combined.push(...rangesA);
  if (rangesB) {
    for (const [s, e] of rangesB) {
      combined.push([s + lenA, e + lenA]);
    }
  }
  return normalizeBoldRanges(combined, lenA + lenB);
}

const ESCAPABLE_MD_PUNCT_RE = /[!?.#*_+\->~]/;

function unescapeSafeMarkdownChars(rawText: string): string {
  if (!rawText || !rawText.includes('\\')) return rawText;
  let out = '';
  let i = 0;
  while (i < rawText.length) {
    if (rawText[i] === '`') {
      const closeTick = rawText.indexOf('`', i + 1);
      if (closeTick !== -1) {
        out += rawText.slice(i, closeTick + 1);
        i = closeTick + 1;
        continue;
      }
    }
    if (rawText[i] === '$') {
      const isDouble = rawText[i + 1] === '$';
      const delim = isDouble ? '$$' : '$';
      const closeMath = rawText.indexOf(delim, i + delim.length);
      if (closeMath !== -1) {
        out += rawText.slice(i, closeMath + delim.length);
        i = closeMath + delim.length;
        continue;
      }
    }
    if (
      rawText[i] === '\\' &&
      i + 1 < rawText.length &&
      ESCAPABLE_MD_PUNCT_RE.test(rawText[i + 1])
    ) {
      out += rawText[i + 1];
      i += 2;
      continue;
    }
    out += rawText[i];
    i++;
  }
  return out;
}

/**
 * Extracts inline **bold** segments into clean display text + exact bold character ranges
 * and cleans stray backslash punctuation escapes (`\!`, `\?`, `\.`, etc.) outside code/math,
 * so editable contentEditable lines show zero raw asterisks while preserving character offsets.
 */
export function parseInlineFormattingForDocNode(rawText: string): {
  text: string;
  boldRanges?: Array<[number, number]>;
} {
  if (!rawText || (!rawText.includes('**') && !rawText.includes('\\'))) {
    return { text: rawText };
  }

  let outText = '';
  const ranges: Array<[number, number]> = [];
  let i = 0;

  while (i < rawText.length) {
    // Preserve inline code spans verbatim
    if (rawText[i] === '`') {
      const closeTick = rawText.indexOf('`', i + 1);
      if (closeTick !== -1) {
        outText += rawText.slice(i, closeTick + 1);
        i = closeTick + 1;
        continue;
      }
    }

    // Preserve inline math spans verbatim
    if (rawText[i] === '$') {
      const isDouble = rawText[i + 1] === '$';
      const delim = isDouble ? '$$' : '$';
      const closeMath = rawText.indexOf(delim, i + delim.length);
      if (closeMath !== -1) {
        outText += rawText.slice(i, closeMath + delim.length);
        i = closeMath + delim.length;
        continue;
      }
    }

    if (
      rawText[i] === '\\' &&
      i + 1 < rawText.length &&
      ESCAPABLE_MD_PUNCT_RE.test(rawText[i + 1])
    ) {
      outText += rawText[i + 1];
      i += 2;
      continue;
    }

    if (rawText[i] === '*' && rawText[i + 1] === '*') {
      const closeBold = rawText.indexOf('**', i + 2);
      if (closeBold > i + 2) {
        const innerRaw = rawText.slice(i + 2, closeBold);
        if (!innerRaw.includes('\n')) {
          const inner = unescapeSafeMarkdownChars(innerRaw);
          const start = outText.length;
          outText += inner;
          const end = outText.length;
          if (end > start) {
            ranges.push([start, end]);
          }
          i = closeBold + 2;
          continue;
        }
      }
    }

    outText += rawText[i];
    i++;
  }

  return {
    text: outText,
    boldRanges: normalizeBoldRanges(ranges, outText.length),
  };
}

export function serializeBoldTextToMarkdown(
  text: string,
  boldRanges?: Array<[number, number]>
): string {
  const norm = normalizeBoldRanges(boldRanges, text.length);
  if (!norm || norm.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const [s, e] of norm) {
    if (s > cursor) out += text.slice(cursor, s);
    out += `**${text.slice(s, e)}**`;
    cursor = e;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

function normalizePersianLetterToken(raw: string): string {
  const cleaned = raw.trim().replace(/ـ/g, '');
  if (cleaned === 'ه') return 'هـ';
  return raw.trim();
}

export function incrementListMarker(
  style: 'num' | 'alpha_en' | 'alpha_fa' | 'bullet',
  currentMarker?: string
): string {
  if (style === 'bullet') return '•';
  if (style === 'num') {
    const digits = toAsciiDigits((currentMarker || '').replace(/[^\d۰-۹٠-٩]/g, ''));
    const parsed = parseInt(digits, 10);
    const nextNum = Number.isFinite(parsed) && parsed > 0 ? parsed + 1 : 1;
    return `${nextNum}.`;
  }
  if (style === 'alpha_en') {
    const ch = ((currentMarker || 'a').match(/[a-zA-Z]/)?.[0] || 'a').toLowerCase();
    const code = ch.charCodeAt(0);
    if (code >= 97 && code < 122) {
      return `${String.fromCharCode(code + 1)}.`;
    }
    return 'a.';
  }
  // alpha_fa
  const token = normalizePersianLetterToken((currentMarker || 'الف').replace(/[.)\-:\s]/g, ''));
  const abjadIdx = PERSIAN_ABJAD_LETTERS.findIndex(
    (item) => normalizePersianLetterToken(item) === token
  );
  if (abjadIdx !== -1 && abjadIdx + 1 < PERSIAN_ABJAD_LETTERS.length) {
    return `${PERSIAN_ABJAD_LETTERS[abjadIdx + 1]}.`;
  }
  const alefbaIdx = PERSIAN_LIST_LETTERS.findIndex(
    (item) => normalizePersianLetterToken(item) === token
  );
  if (alefbaIdx !== -1 && alefbaIdx + 1 < PERSIAN_LIST_LETTERS.length) {
    return `${PERSIAN_LIST_LETTERS[alefbaIdx + 1]}.`;
  }
  return 'الف.';
}

export function parseMarkerIndex(
  style: 'num' | 'alpha_en' | 'alpha_fa',
  marker?: string
): number {
  if (style === 'num') {
    const digits = toAsciiDigits((marker || '').replace(/[^\d۰-۹٠-٩]/g, ''));
    const n = parseInt(digits, 10);
    return Number.isFinite(n) && n >= 1 ? n : 1;
  }
  if (style === 'alpha_en') {
    const ch = ((marker || 'a').match(/[a-zA-Z]/)?.[0] || 'a').toLowerCase();
    return Math.max(1, ch.charCodeAt(0) - 96);
  }
  const token = normalizePersianLetterToken((marker || 'الف').replace(/[.)\-:\s]/g, ''));
  const idx = PERSIAN_LIST_LETTERS.findIndex(
    (item) => normalizePersianLetterToken(item) === token
  );
  return idx >= 0 ? idx + 1 : 1;
}

export function formatMarkerFromIndex(
  style: 'num' | 'alpha_en' | 'alpha_fa' | 'bullet',
  index1Based: number
): string {
  if (style === 'bullet') return '•';
  const safeIdx = Math.max(1, index1Based);
  if (style === 'num') return `${safeIdx}.`;
  if (style === 'alpha_en') {
    const letterCode = 97 + ((safeIdx - 1) % 26);
    return `${String.fromCharCode(letterCode)}.`;
  }
  const faIdx = (safeIdx - 1) % PERSIAN_ABJAD_LETTERS.length;
  return `${PERSIAN_ABJAD_LETTERS[faIdx]}.`;
}

/**
 * Parses a single raw Markdown/plain line into a structured TextbookDocLineNode.
 */
export function parseRawLineToDocNode(
  rawLine: string,
  id: string,
  extra?: { boxId?: string; boxVariant?: TextbookBoxVariant }
): TextbookDocLineNode {
  const expanded = rawLine.replace(/\r/g, '').replace(/\t/g, '    ');
  const leadingSpacesMatch = expanded.match(/^(\s*)/);
  const leadingSpaces = leadingSpacesMatch ? leadingSpacesMatch[1].length : 0;
  const indent = Math.min(
    MAX_INDENT,
    leadingSpaces >= 4 ? Math.floor(leadingSpaces / 4) : leadingSpaces >= 2 ? 1 : 0
  );
  const trimmed = expanded.trimStart();
  const baseProps = {
    kind: 'line' as const,
    id,
    ...(extra?.boxId ? { boxId: extra.boxId } : {}),
    ...(extra?.boxVariant ? { boxVariant: extra.boxVariant } : {}),
  };

  if (!trimmed) {
    return { ...baseProps, style: 'normal', indent: 0, text: '' };
  }

  const buildWithInline = (
    style: TextbookDocLineStyle,
    lineIndent: number,
    rawBody: string,
    marker?: string,
    variantOverride?: TextbookBoxVariant
  ): TextbookDocLineNode => {
    const parsedInline = parseInlineFormattingForDocNode(rawBody);
    return {
      ...baseProps,
      ...(variantOverride ? { boxVariant: variantOverride } : {}),
      style,
      indent: lineIndent,
      ...(marker ? { marker } : {}),
      text: parsedInline.text,
      ...(parsedInline.boldRanges ? { boldRanges: parsedInline.boldRanges } : {}),
    };
  };

  // Headings (# .. ######)
  const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
  if (headingMatch) {
    const level = headingMatch[1].length;
    const style: TextbookDocLineStyle =
      level === 1 ? 'h1' : level === 2 ? 'h2' : level === 3 ? 'h3' : 'h4';
    return buildWithInline(style, 0, headingMatch[2].trimEnd());
  }

  // Blockquote / Callout (including [!GOAL], [!TIP], [!TRAP], etc.)
  const quoteMatch = trimmed.match(/^>\s?(.*)$/);
  if (quoteMatch) {
    const innerRaw = quoteMatch[1];
    const tagMatch = innerRaw.trim().match(DOC_CALLOUT_TAG_LINE_RE);
    if (tagMatch) {
      const parsedVariant = mapBoxVariantFromTag(tagMatch[1]);
      const rest = (tagMatch[2] || '').trimStart();
      return buildWithInline('quote', indent, rest, undefined, parsedVariant);
    }
    return buildWithInline('quote', indent, innerRaw);
  }

  // Numbered list: 1. / 1) / 1- / (1) / ۱. / ۱) / ۱- / (۱)
  const numMatch =
    trimmed.match(/^([0-9۰-۹٠-٩]{1,3})(?:[.)]|[-–])\s+(.+)$/) ||
    trimmed.match(/^\(([0-9۰-۹٠-٩]{1,3})\)\s+(.+)$/);
  if (numMatch) {
    const ascii = toAsciiDigits(numMatch[1]);
    return buildWithInline('num', indent, numMatch[2], `${ascii}.`);
  }

  // Persian letter list: الف. / ب) / ج- / هـ.
  const faAlphaMatch = trimmed.match(
    /^(الف|ب|پ|ت|ث|ج|چ|ح|خ|د|ذ|ر|ز|ژ|س|ش|ص|ض|ط|ظ|ع|غ|ف|ق|ک|گ|ل|م|ن|و|هـ|ه|ی)\s*[.)\-–]\s+(.+)$/
  );
  if (faAlphaMatch) {
    return buildWithInline(
      'alpha_fa',
      indent,
      faAlphaMatch[2],
      `${normalizePersianLetterToken(faAlphaMatch[1])}.`
    );
  }

  // English single-letter list: a. / b)
  const enAlphaMatch = trimmed.match(/^([a-zA-Z])[.)]\s+(.+)$/);
  if (enAlphaMatch) {
    return buildWithInline(
      'alpha_en',
      indent,
      enAlphaMatch[2],
      `${enAlphaMatch[1].toLowerCase()}.`
    );
  }

  // Bullet list: - / * / •
  const bulletMatch = trimmed.match(/^[-*•▪◦‣]\s+(.+)$/);
  if (bulletMatch) {
    return buildWithInline('bullet', indent, bulletMatch[1], '•');
  }

  return buildWithInline('normal', indent, trimmed);
}

/**
 * Serializes a single doc line node into canonical Markdown / plain text line.
 */
export function serializeDocLineToMarkdown(line: TextbookDocLineNode): string {
  const pad = line.indent > 0 ? '    '.repeat(line.indent) : '';
  const body = serializeBoldTextToMarkdown(line.text, line.boldRanges);
  switch (line.style) {
    case 'h1':
      return `# ${body}`;
    case 'h2':
      return `## ${body}`;
    case 'h3':
      return `### ${body}`;
    case 'h4':
      return `#### ${body}`;
    case 'quote':
      return `${pad}> ${body}`;
    case 'num':
      return `${pad}${line.marker || '1.'} ${body}`;
    case 'alpha_en':
      return `${pad}${line.marker || 'a.'} ${body}`;
    case 'alpha_fa':
      return `${pad}${line.marker || 'الف.'} ${body}`;
    case 'bullet':
      return `${pad}- ${body}`;
    default:
      return `${pad}${body}`;
  }
}

/**
 * Recalculates sequential markers (`1., 2., 3.`, `a., b., c.`, `الف., ب., ج.` or `الف., ب., پ.`)
 * whenever consecutive sibling items of the same list style share the same indent scope.
 */
export function recomputeListMarkers(
  nodes: TextbookDocNode[]
): TextbookDocNode[] {
  // Active counters keyed by `${indent}:${style}`
  const activeCounters = new Map<string, number>();
  // Tracks whether an active `alpha_fa` indent scope uses Abjad (`الف، ب، ج`) or modern Alefba (`الف، ب، پ`)
  const alphaFaModes = new Map<string, 'abjad' | 'alefba'>();
  let lastDepth = 0;

  return nodes.map((node) => {
    if (node.kind === 'figure') {
      return node;
    }

    if (isHeadingStyle(node.style)) {
      activeCounters.clear();
      alphaFaModes.clear();
      lastDepth = 0;
      return node;
    }

    if (node.style === 'normal' || node.style === 'quote') {
      if (!node.text.trim()) {
        return node;
      }
      if (node.indent === 0 && SECTION_NUMBER_LINE_RE.test(node.text.trim())) {
        activeCounters.clear();
        alphaFaModes.clear();
        lastDepth = 0;
        return node;
      }
      // Explanatory prose between items does not restart the outer list — books
      // routinely put a paragraph under each numbered item. Only deeper scopes
      // close here; headings reset everything.
      for (const k of Array.from(activeCounters.keys())) {
        const kIndent = Number(k.split(':')[0]);
        if (kIndent > node.indent) {
          activeCounters.delete(k);
          alphaFaModes.delete(k);
        }
      }
      lastDepth = node.indent;
      return node;
    }

    if (node.style === 'bullet') {
      if (node.indent < lastDepth) {
        for (const k of Array.from(activeCounters.keys())) {
          const kIndent = Number(k.split(':')[0]);
          if (kIndent > node.indent) {
            activeCounters.delete(k);
            alphaFaModes.delete(k);
          }
        }
      }
      lastDepth = node.indent;
      return node.marker === '•' ? node : { ...node, marker: '•' };
    }

    // Ordered list styles: num, alpha_en, alpha_fa
    // Clear counters strictly deeper than current indent, AND counters at current indent with DIFFERENT style
    for (const k of Array.from(activeCounters.keys())) {
      const [kIndentStr, kStyle] = k.split(':');
      const kIndent = Number(kIndentStr);
      if (kIndent > node.indent || (kIndent === node.indent && kStyle !== node.style)) {
        activeCounters.delete(k);
        alphaFaModes.delete(k);
      }
    }

    const key = `${node.indent}:${node.style}`;
    const prevCount = activeCounters.get(key);
    let nextCount: number;
    if (prevCount === undefined) {
      nextCount =
        node.style === 'alpha_fa'
          ? 1
          : parseMarkerIndex(node.style as 'num' | 'alpha_en' | 'alpha_fa', node.marker);
      alphaFaModes.delete(key);
    } else {
      nextCount = prevCount + 1;
    }
    activeCounters.set(key, nextCount);
    lastDepth = node.indent;

    let formatted: string;
    if (node.style === 'alpha_fa') {
      const token = normalizePersianLetterToken((node.marker || 'الف').replace(/[.)\-:\s]/g, ''));
      let mode = alphaFaModes.get(key);
      if (!mode && nextCount >= 3) {
        const alefbaIdx =
          PERSIAN_LIST_LETTERS.findIndex((item) => normalizePersianLetterToken(item) === token) + 1;
        const abjadIdx =
          PERSIAN_ABJAD_LETTERS.findIndex((item) => normalizePersianLetterToken(item) === token) + 1;
        if (
          token === 'پ' ||
          token === 'ت' ||
          (alefbaIdx === nextCount && abjadIdx !== nextCount)
        ) {
          mode = 'alefba';
          alphaFaModes.set(key, 'alefba');
        } else if (nextCount === 3 && token === 'ج') {
          mode = 'abjad';
          alphaFaModes.set(key, 'abjad');
        }
      }
      formatted =
        mode === 'alefba'
          ? `${PERSIAN_LIST_LETTERS[(nextCount - 1) % PERSIAN_LIST_LETTERS.length]}.`
          : formatMarkerFromIndex('alpha_fa', nextCount);
    } else {
      formatted = formatMarkerFromIndex(node.style as 'num' | 'alpha_en', nextCount);
    }
    return node.marker === formatted ? node : { ...node, marker: formatted };
  });
}

function peekContinuingOuterNumAfterSubNum(
  nodes: TextbookDocNode[],
  subStartIdx: number,
  baseIndent: number,
  outerLastNumVal: number
): number {
  let subLast = 0;
  for (let k = subStartIdx; k < nodes.length; k++) {
    const cand = nodes[k];
    if (cand.kind === 'figure') return -1;
    if (isHeadingStyle(cand.style)) return -1;
    if (cand.style === 'quote' && cand.indent <= baseIndent) return -1;
    if (cand.indent < baseIndent) return -1;
    if (cand.style === 'num' && cand.indent === baseIndent) {
      const candNum = parseMarkerIndex('num', cand.marker);
      if (
        candNum === outerLastNumVal + 1 ||
        (candNum > outerLastNumVal && subLast >= 1 && candNum > subLast)
      ) {
        return k;
      }
      if (subLast === 0 || candNum === subLast + 1) {
        subLast = candNum;
        continue;
      }
      return -1;
    }
  }
  return -1;
}

function peekNextContinuingNumSibling(
  nodes: TextbookDocNode[],
  fromIdx: number,
  baseIndent: number,
  lastNumVal: number
): number {
  let proseCount = 0;
  for (let k = fromIdx; k < nodes.length; k++) {
    const cand = nodes[k];
    if (cand.kind === 'figure') return -1;
    if (isHeadingStyle(cand.style)) return -1;
    if (cand.indent < baseIndent) return -1;
    if (cand.style === 'quote' && cand.indent <= baseIndent) return -1;
    if (cand.style === 'num' && cand.indent === baseIndent) {
      const candNum = parseMarkerIndex('num', cand.marker);
      if (candNum === lastNumVal + 1) return k;
      return -1;
    }
    if (cand.style === 'normal') {
      const t = cand.text.trim();
      if (!t) continue;
      if (
        isPipeTableRowCandidate(t) ||
        isMarkdownTableSeparatorLine(t) ||
        /^(?:```+|~~~+)/.test(t) ||
        CLOSING_OUTRO_PROSE_RE.test(t)
      ) {
        return -1;
      }
      if (cand.indent <= baseIndent) {
        proseCount++;
        if (proseCount > 2) return -1;
      }
    }
  }
  return -1;
}

const CLOSING_OUTRO_PROSE_RE =
  /^(?:مثل همیشه|جمع‌بندی|خلاصه(?: فصل| بخش| بحث)?|در پایان|نکته پایانی|در نتیجه|بنابراین[،,\s]+اگر)(?=$|\s|[،,.;:؟!])/;

function endsWithColonLeadIn(text: string): boolean {
  return /[:：](?:\*{1,2}|_{1,2})?$/.test(text.trim());
}

function findPrevNonBlankNode(
  nodes: TextbookDocNode[],
  beforeIdx: number
): TextbookDocNode | undefined {
  for (let k = beforeIdx - 1; k >= 0; k--) {
    const n = nodes[k];
    if (n.kind === 'line' && n.style === 'normal' && !n.text.trim()) continue;
    return n;
  }
  return undefined;
}

function findNextNonBlankNodeIndex(nodes: TextbookDocNode[], fromIdx: number): number {
  for (let k = fromIdx; k < nodes.length; k++) {
    const n = nodes[k];
    if (n.kind === 'line' && n.style === 'normal' && !n.text.trim()) continue;
    return k;
  }
  return -1;
}

/**
 * Auto-nests flat sub-bullets, lettered sub-items (`- ...`, `• ...`, `a. ...`, `الف. ...`),
 * numbered sub-notes beneath colon-ended main items (`• مأموریت...: \n 1. ... \n 2. ...`),
 * bridging colon lead-ins, and explanatory prose beneath numbered steps (`1.`, `2.`, ...) when source
 * formatting lacked 4-space indentation, so the parent item's 2px downward rail encloses its children.
 * Also keeps Persian `الف، ب، ج` scoped strictly inside numbered items during document ingestion.
 */
export function inferNestedListHierarchy(
  nodes: TextbookDocNode[]
): TextbookDocNode[] {
  const result = nodes.map((n) => (n.kind === 'line' ? { ...n } : n));

  const isNonNumListStyle = (s: TextbookDocLineStyle) =>
    s === 'bullet' || s === 'alpha_en' || s === 'alpha_fa';

  const peekNextSameStyleChildSibling = (
    fromIdx: number,
    baseIndent: number,
    childStyle: TextbookDocLineStyle,
    parentStyle: TextbookDocLineStyle
  ): number => {
    let proseCount = 0;
    for (let k = fromIdx; k < result.length; k++) {
      const cand = result[k];
      if (cand.kind === 'figure') return -1;
      if (isHeadingStyle(cand.style)) return -1;
      if (cand.indent < baseIndent) return -1;
      if (cand.style === 'quote' && cand.indent <= baseIndent) return -1;
      if (cand.indent === baseIndent && cand.style === parentStyle) return -1;
      if (cand.style === childStyle && cand.indent === baseIndent) return k;
      if (cand.style === 'normal') {
        const t = cand.text.trim();
        if (!t) continue;
        if (
          isPipeTableRowCandidate(t) ||
          isMarkdownTableSeparatorLine(t) ||
          /^(?:```+|~~~+)/.test(t)
        ) {
          return -1;
        }
        if (cand.indent <= baseIndent) {
          proseCount++;
          if (proseCount > 2) return -1;
        }
      }
    }
    return -1;
  };

  for (let baseIndent = 0; baseIndent < MAX_INDENT; baseIndent++) {
    // Pass A: Discover numbered parent sequences at `baseIndent` and enclose child bullets/letters/sub-nums/prose
    let i = 0;
    while (i < result.length) {
      const startNode = result[i];
      if (
        startNode.kind !== 'line' ||
        startNode.style !== 'num' ||
        startNode.indent !== baseIndent
      ) {
        i++;
        continue;
      }

      // If `1.` immediately follows a colon-ended bullet/alpha at the same indent, let Pass B nest it under that main item first.
      const prevNonBlank = findPrevNonBlankNode(result, i);
      if (
        parseMarkerIndex('num', startNode.marker) === 1 &&
        prevNonBlank &&
        prevNonBlank.kind === 'line' &&
        prevNonBlank.indent === baseIndent &&
        isNonNumListStyle(prevNonBlank.style) &&
        endsWithColonLeadIn(prevNonBlank.text)
      ) {
        i++;
        continue;
      }

      let endIdx = i;
      let lastNumVal = parseMarkerIndex('num', startNode.marker);
      let lastNonEmptyInside: TextbookDocLineNode = startNode;
      let hasAlphaFaFirstInCurrentNum = false;
      let inSubNum = false;
      let subNumLastVal = 0;
      const outerNumIndices = new Set<number>([i]);

      const canStartSubNumAt = (candNum: number, candIdx: number): boolean => {
        if (candNum !== 1 || lastNumVal < 1) return false;
        if (
          isNonNumListStyle(lastNonEmptyInside.style) &&
          endsWithColonLeadIn(lastNonEmptyInside.text)
        ) {
          return true;
        }
        if (
          lastNonEmptyInside.style === 'num' &&
          endsWithColonLeadIn(lastNonEmptyInside.text)
        ) {
          return true;
        }
        return (
          peekContinuingOuterNumAfterSubNum(
            result,
            candIdx + 1,
            baseIndent,
            lastNumVal
          ) !== -1
        );
      };

      // Collect contiguous sequence belonging to this `num` scope
      for (let j = i + 1; j < result.length; j++) {
        const cur = result[j];
        if (cur.kind === 'figure') break;
        if (isHeadingStyle(cur.style)) break;
        if (cur.style === 'quote' && cur.indent <= baseIndent) break;

        if (cur.style === 'normal') {
          const trimmed = cur.text.trim();
          if (!trimmed) {
            const k = findNextNonBlankNodeIndex(result, j + 1);
            const nextNonBlank = k >= 0 ? result[k] : undefined;
            if (!nextNonBlank || nextNonBlank.kind !== 'line') break;

            if (isListStyle(nextNonBlank.style) && nextNonBlank.indent >= baseIndent) {
              if (
                nextNonBlank.style === 'num' &&
                nextNonBlank.indent === baseIndent &&
                parseMarkerIndex('num', nextNonBlank.marker) === 1 &&
                lastNumVal >= 1 &&
                !inSubNum &&
                !canStartSubNumAt(1, k)
              ) {
                break;
              }
              endIdx = j;
              continue;
            }

            if (peekNextContinuingNumSibling(result, j + 1, baseIndent, lastNumVal) !== -1) {
              endIdx = j;
              continue;
            }

            if (nextNonBlank.style === 'normal' && nextNonBlank.indent <= baseIndent) {
              const nextT = nextNonBlank.text.trim();
              if (nextT && endsWithColonLeadIn(nextT)) {
                const afterColonIdx = findNextNonBlankNodeIndex(result, k + 1);
                const afterColon = afterColonIdx >= 0 ? result[afterColonIdx] : undefined;
                if (
                  afterColon &&
                  afterColon.kind === 'line' &&
                  afterColon.indent >= baseIndent &&
                  isNonNumListStyle(afterColon.style)
                ) {
                  endIdx = j;
                  continue;
                }
              }
              if (
                (lastNonEmptyInside.style === 'alpha_fa' ||
                  lastNonEmptyInside.style === 'alpha_en') &&
                nextT &&
                !CLOSING_OUTRO_PROSE_RE.test(nextT)
              ) {
                endIdx = j;
                continue;
              }
            }
            break;
          }

          if (
            isPipeTableRowCandidate(trimmed) ||
            isMarkdownTableSeparatorLine(trimmed) ||
            /^(?:```+|~~~+)/.test(trimmed)
          ) {
            break;
          }

          if (cur.indent <= baseIndent) {
            if (peekNextContinuingNumSibling(result, j + 1, baseIndent, lastNumVal) !== -1) {
              endIdx = j;
              lastNonEmptyInside = cur;
              continue;
            }
            // Final `num` step: colon-ending intro line immediately leading into child bullets/letters
            if (endsWithColonLeadIn(trimmed)) {
              const afterColonIdx = findNextNonBlankNodeIndex(result, j + 1);
              const afterColon = afterColonIdx >= 0 ? result[afterColonIdx] : undefined;
              if (
                afterColon &&
                afterColon.kind === 'line' &&
                afterColon.indent >= baseIndent &&
                isNonNumListStyle(afterColon.style)
              ) {
                endIdx = j;
                lastNonEmptyInside = cur;
                continue;
              }
            }
            // Explanatory prose immediately following an `alpha_fa` / `alpha_en` sub-item
            if (
              (lastNonEmptyInside.style === 'alpha_fa' ||
                lastNonEmptyInside.style === 'alpha_en') &&
              !CLOSING_OUTRO_PROSE_RE.test(trimmed)
            ) {
              endIdx = j;
              lastNonEmptyInside = cur;
              continue;
            }
            // Immediate colon-label explanation directly beneath the final numbered item (no blank gap)
            if (
              lastNonEmptyInside.style === 'num' &&
              result[j - 1] === lastNonEmptyInside &&
              endsWithColonLeadIn(lastNonEmptyInside.text) &&
              !CLOSING_OUTRO_PROSE_RE.test(trimmed)
            ) {
              endIdx = j;
              lastNonEmptyInside = cur;
              continue;
            }
            break;
          }

          endIdx = j;
          lastNonEmptyInside = cur;
          continue;
        }

        if (cur.indent < baseIndent) break;

        if (cur.style === 'num' && cur.indent === baseIndent) {
          const curNum = parseMarkerIndex('num', cur.marker);
          if (inSubNum) {
            if (
              curNum === lastNumVal + 1 ||
              (curNum > lastNumVal && curNum > subNumLastVal && curNum !== subNumLastVal + 1)
            ) {
              inSubNum = false;
              subNumLastVal = 0;
              lastNumVal = curNum;
              outerNumIndices.add(j);
              hasAlphaFaFirstInCurrentNum = false;
            } else if (
              curNum === subNumLastVal + 1 ||
              (curNum === 1 &&
                isNonNumListStyle(lastNonEmptyInside.style) &&
                endsWithColonLeadIn(lastNonEmptyInside.text))
            ) {
              subNumLastVal = curNum;
            } else {
              break;
            }
          } else if (curNum === 1 && lastNumVal >= 1) {
            if (canStartSubNumAt(curNum, j)) {
              inSubNum = true;
              subNumLastVal = curNum;
            } else {
              break;
            }
          } else {
            lastNumVal = curNum;
            outerNumIndices.add(j);
            hasAlphaFaFirstInCurrentNum = false;
          }
        } else {
          if (cur.indent === baseIndent) {
            inSubNum = false;
            subNumLastVal = 0;
          }
          if (cur.style === 'alpha_fa') {
            const alphaIdx = parseMarkerIndex('alpha_fa', cur.marker);
            if (alphaIdx === 1) {
              hasAlphaFaFirstInCurrentNum = true;
            } else if (
              cur.indent <= baseIndent &&
              !hasAlphaFaFirstInCurrentNum &&
              peekNextContinuingNumSibling(result, j + 1, baseIndent, lastNumVal) === -1
            ) {
              // Do not swallow an orphan `ب.`/`ج.` after a numbered sequence when no `الف.` opened a sub-list inside this item
              break;
            }
          }
        }
        endIdx = j;
        lastNonEmptyInside = cur;
      }

      const numCount = outerNumIndices.size;

      // Indent enclosed children (`bullet`, `alpha_en`, `alpha_fa`, nested `num`, AND intervening/bridging prose)
      let hasEnclosedSubContent = false;
      for (let j = i + 1; j <= endIdx; j++) {
        const cur = result[j];
        if (cur.kind !== 'line') continue;
        if (cur.indent > baseIndent) {
          hasEnclosedSubContent = true;
          break;
        }
        if (cur.style === 'num' && cur.indent === baseIndent && !outerNumIndices.has(j)) {
          hasEnclosedSubContent = true;
          break;
        }
        if (cur.indent === baseIndent && isNonNumListStyle(cur.style)) {
          const hasLaterNumSibling = Array.from(outerNumIndices).some((idx) => idx > j && idx <= endIdx);
          const isFirstFaAlpha =
            cur.style === 'alpha_fa' && parseMarkerIndex('alpha_fa', cur.marker) === 1;
          if (hasLaterNumSibling || isFirstFaAlpha || numCount >= 2) {
            hasEnclosedSubContent = true;
            break;
          }
          const prevLine = result[j - 1];
          if (
            prevLine &&
            prevLine.kind === 'line' &&
            (prevLine.style === 'num' || prevLine.style === 'normal') &&
            endsWithColonLeadIn(prevLine.text)
          ) {
            hasEnclosedSubContent = true;
            break;
          }
        }
        if (cur.style === 'normal' && cur.indent === baseIndent && cur.text.trim()) {
          if (numCount >= 2) {
            hasEnclosedSubContent = true;
            break;
          }
        }
      }

      if (hasEnclosedSubContent) {
        let seenNum = false;
        let lastChildSub: TextbookDocLineNode | null = null;
        for (let j = i; j <= endIdx; j++) {
          const cur = result[j];
          if (cur.kind !== 'line') continue;
          if (outerNumIndices.has(j)) {
            seenNum = true;
            lastChildSub = null;
            continue;
          }
          if (!seenNum) continue;

          if (cur.indent > baseIndent) {
            if (isNonNumListStyle(cur.style) || cur.style === 'num') {
              lastChildSub = cur;
            } else if (
              cur.style === 'normal' &&
              cur.text.trim() &&
              lastChildSub &&
              (lastChildSub.style === 'alpha_fa' || lastChildSub.style === 'alpha_en')
            ) {
              if (!/[.!?؟؛]$/.test(lastChildSub.text.trim())) {
                cur.indent = Math.min(MAX_INDENT, lastChildSub.indent + 1);
              }
              lastChildSub = null;
            }
            continue;
          }

          if (
            cur.indent === baseIndent &&
            (isNonNumListStyle(cur.style) || cur.style === 'num')
          ) {
            cur.indent = Math.min(MAX_INDENT, baseIndent + 1);
            lastChildSub = cur;
            continue;
          }

          if (cur.style === 'normal' && cur.indent === baseIndent && cur.text.trim()) {
            if (
              lastChildSub &&
              (lastChildSub.style === 'alpha_fa' || lastChildSub.style === 'alpha_en')
            ) {
              cur.indent = !/[.!?؟؛]$/.test(lastChildSub.text.trim())
                ? Math.min(MAX_INDENT, lastChildSub.indent + 1)
                : Math.min(MAX_INDENT, baseIndent + 1);
              lastChildSub = null;
              continue;
            }
            cur.indent = Math.min(MAX_INDENT, baseIndent + 1);
            lastChildSub = null;
          }
        }
      }

      i = endIdx + 1;
    }

    // Pass B: Colon-ended non-number main items (`bullet`, `alpha_en`, `alpha_fa` ending with `:`)
    // followed by numbered notes (`1.`, `2.`, ...) or other distinct sub-list styles at the same indent
    let m = 0;
    while (m < result.length) {
      const startNode = result[m];
      if (
        startNode.kind !== 'line' ||
        startNode.indent !== baseIndent ||
        !isNonNumListStyle(startNode.style) ||
        !endsWithColonLeadIn(startNode.text)
      ) {
        m++;
        continue;
      }

      const firstChildIdx = findNextNonBlankNodeIndex(result, m + 1);
      const firstChild = firstChildIdx >= 0 ? result[firstChildIdx] : undefined;
      if (
        !firstChild ||
        firstChild.kind !== 'line' ||
        firstChild.indent !== baseIndent ||
        firstChild.style === startNode.style ||
        !isListStyle(firstChild.style)
      ) {
        m++;
        continue;
      }

      const childStyle = firstChild.style;
      const startsCleanSubSequence =
        (childStyle === 'num' && parseMarkerIndex('num', firstChild.marker) === 1) ||
        (childStyle === 'alpha_en' && parseMarkerIndex('alpha_en', firstChild.marker) === 1) ||
        (childStyle === 'alpha_fa' && parseMarkerIndex('alpha_fa', firstChild.marker) === 1) ||
        (childStyle === 'bullet' && startNode.style !== 'bullet');

      if (!startsCleanSubSequence) {
        m++;
        continue;
      }

      let subEndIdx = firstChildIdx;
      let lastChildVal =
        childStyle === 'num' || childStyle === 'alpha_en' || childStyle === 'alpha_fa'
          ? parseMarkerIndex(childStyle, firstChild.marker)
          : 0;

      for (let j = firstChildIdx + 1; j < result.length; j++) {
        const cur = result[j];
        if (cur.kind === 'figure') break;
        if (isHeadingStyle(cur.style)) break;
        if (cur.indent < baseIndent) break;
        if (cur.style === 'quote' && cur.indent <= baseIndent) break;

        if (cur.style === 'normal') {
          const t = cur.text.trim();
          if (!t) {
            const k = findNextNonBlankNodeIndex(result, j + 1);
            const nextNB = k >= 0 ? result[k] : undefined;
            if (!nextNB || nextNB.kind !== 'line') break;
            if (nextNB.indent > baseIndent) {
              subEndIdx = j;
              continue;
            }
            if (nextNB.indent === baseIndent && nextNB.style === childStyle) {
              if (
                childStyle === 'num' &&
                parseMarkerIndex('num', nextNB.marker) === 1 &&
                lastChildVal >= 1
              ) {
                break;
              }
              subEndIdx = j;
              continue;
            }
            break;
          }
          if (
            isPipeTableRowCandidate(t) ||
            isMarkdownTableSeparatorLine(t) ||
            /^(?:```+|~~~+)/.test(t)
          ) {
            break;
          }
          if (cur.indent > baseIndent) {
            subEndIdx = j;
            continue;
          }
          if (
            !CLOSING_OUTRO_PROSE_RE.test(t) &&
            peekNextSameStyleChildSibling(j + 1, baseIndent, childStyle, startNode.style) !== -1
          ) {
            subEndIdx = j;
            continue;
          }
          break;
        }

        if (cur.indent === baseIndent) {
          if (cur.style === startNode.style) break;
          if (cur.style !== childStyle) {
            if (
              peekNextSameStyleChildSibling(j + 1, baseIndent, childStyle, startNode.style) !== -1
            ) {
              subEndIdx = j;
              continue;
            }
            break;
          }
          if (childStyle === 'num' || childStyle === 'alpha_en' || childStyle === 'alpha_fa') {
            const curVal = parseMarkerIndex(childStyle, cur.marker);
            if (curVal === 1 && lastChildVal >= 1) break;
            lastChildVal = curVal;
          }
        }

        subEndIdx = j;
      }

      for (let j = firstChildIdx; j <= subEndIdx; j++) {
        const cur = result[j];
        if (cur.kind !== 'line') continue;
        if (cur.style === 'normal' && !cur.text.trim()) continue;
        cur.indent = Math.min(MAX_INDENT, cur.indent + 1);
      }

      m = subEndIdx + 1;
    }
  }

  // Never render orphan `ب.`, `ج.`, ... without an active `الف.` starting that indent scope
  const activeAlphaFaScopes = new Set<number>();
  for (let idx = 0; idx < result.length; idx++) {
    const cur = result[idx];
    if (cur.kind !== 'line') continue;
    if (isHeadingStyle(cur.style)) {
      activeAlphaFaScopes.clear();
      continue;
    }
    if (cur.style === 'normal' || cur.style === 'quote') {
      if (!cur.text.trim()) continue;
      if (cur.indent === 0 && SECTION_NUMBER_LINE_RE.test(cur.text.trim())) {
        activeAlphaFaScopes.clear();
        continue;
      }
      // Body prose between lettered items (`الف…`, paragraph, `ب…`) does not end
      // the enumeration — books commonly explain each item in a paragraph.
      // Only deeper scopes close here; headings and figures close everything.
      for (const k of Array.from(activeAlphaFaScopes)) {
        if (k > cur.indent) activeAlphaFaScopes.delete(k);
      }
      continue;
    }
    if (cur.style === 'alpha_fa') {
      for (const k of Array.from(activeAlphaFaScopes)) {
        if (k > cur.indent) activeAlphaFaScopes.delete(k);
      }
      const alphaIdx = parseMarkerIndex('alpha_fa', cur.marker);
      if (alphaIdx === 1) {
        activeAlphaFaScopes.add(cur.indent);
      } else if (!activeAlphaFaScopes.has(cur.indent)) {
        cur.style = 'bullet';
        cur.marker = '•';
      }
      continue;
    }
    for (const k of Array.from(activeAlphaFaScopes)) {
      if (k > cur.indent) activeAlphaFaScopes.delete(k);
    }
  }

  // Persian letters (الف، ب، ج) belong strictly inside numbered items, never standalone at root level
  for (let idx = 0; idx < result.length; idx++) {
    const cur = result[idx];
    if (cur.kind === 'line' && cur.style === 'alpha_fa' && cur.indent === 0) {
      cur.style = 'num';
    }
  }

  return result;
}

/**
 * Nests a numbered run (`1.`, `2.`, …) one level deeper when it is introduced by
 * a colon lead-in that itself sits inside an existing list context — e.g. a
 * bullet whose body says "… دو نوع فاجعه رخ می‌دهد:" followed by 1./2. Without
 * this, such sub-lists render at the parent level and read as a list that
 * restarted at 1 instead of continuing.
 */
export function nestNumberedRunsUnderLeadIn(nodes: TextbookDocNode[]): TextbookDocNode[] {
  const result = nodes.map((n) => (n.kind === 'line' ? { ...n } : n));

  for (let i = 0; i < result.length; i++) {
    const node = result[i];
    if (node.kind !== 'line' || node.style !== 'num') continue;
    if (parseMarkerIndex('num', node.marker) !== 1) continue;
    if (node.indent >= MAX_INDENT) continue;

    let pIdx = i - 1;
    while (pIdx >= 0) {
      const p = result[pIdx];
      if (p.kind !== 'line' || p.text.trim()) break;
      pIdx--;
    }
    const prev = pIdx >= 0 ? result[pIdx] : undefined;
    if (!prev || prev.kind !== 'line') continue;
    if (prev.indent !== node.indent) continue;
    if (
      prev.style !== 'normal' &&
      prev.style !== 'bullet' &&
      prev.style !== 'alpha_en' &&
      prev.style !== 'alpha_fa' &&
      prev.style !== 'quote'
    ) {
      continue;
    }
    if (!endsWithColonLeadIn(prev.text)) continue;

    // Only nest when we are already inside a list context: some nearby list item
    // sits deeper than this run. A plain "سه ستون:" + 1./2./3. at document level
    // must stay at its own level.
    let insideListContext = false;
    for (let k = pIdx - 1, seen = 0; k >= 0 && seen < 8; k--) {
      const c = result[k];
      if (c.kind === 'figure') break;
      if (c.kind !== 'line') continue;
      if (isHeadingStyle(c.style)) break;
      if (c.style === 'normal' && c.indent === 0 && SECTION_NUMBER_LINE_RE.test(c.text.trim())) break;
      if (!c.text.trim()) continue;
      seen++;
      if (isListStyle(c.style) && c.indent >= node.indent) {
        insideListContext = true;
        break;
      }
      if (c.indent <= node.indent && c.style === 'normal' && !endsWithColonLeadIn(c.text)) {
        break;
      }
    }
    if (!insideListContext) continue;

    // Find the run: consecutive numbered items at this indent, starting at 1,
    // must reach a `2.` before any new structural block.
    const baseIndent = node.indent;
    let runEnd = i;
    let sawSecond = false;
    for (let j = i + 1; j < result.length; j++) {
      const c = result[j];
      if (c.kind !== 'line') break;
      if (!c.text.trim()) continue;
      if (isHeadingStyle(c.style)) break;
      if (c.style === 'normal' && c.indent === 0 && SECTION_NUMBER_LINE_RE.test(c.text.trim())) break;
      if (c.indent > baseIndent) {
        // Deeper content belongs to one of the run's items; a numbered item
        // after it that sits back at the parent level is NOT part of this run.
        break;
      }
      if (c.indent < baseIndent) break;
      // At the run's own level only further numbered items may continue it;
      // prose or another list style ends it (and belongs to the parent scope).
      if (c.style !== 'num') break;
      const m = parseMarkerIndex('num', c.marker);
      if (m === 1 && sawSecond) break;
      if (m > 2 && !sawSecond) break;
      if (m === 2) sawSecond = true;
      runEnd = j;
    }
    if (!sawSecond) continue;

    for (let j = i; j <= runEnd; j++) {
      const c = result[j];
      if (c.kind !== 'line') continue;
      if (c.indent !== baseIndent) continue;
      if (c.style === 'num') {
        c.indent = Math.min(MAX_INDENT, baseIndent + 1);
      }
    }
    // The colon lead-in belongs to the sub-list visually.
    if (prev.style === 'normal') {
      prev.indent = Math.min(MAX_INDENT, baseIndent + 1);
    }
  }

  return result;
}

/**
 * Converts persisted TextbookConvertedBlock[] into the unified always-editable node list.
 * Keeps adjacent text seamlessly connected without artificial multi-card boundaries.
 */
export function blocksToDocNodes(
  blocks: TextbookConvertedBlock[],
  makeId: () => string
): TextbookDocNode[] {
  const out: TextbookDocNode[] = [];
  const coalescedBlocks = coalesceSoftSplitTextBlocks(blocks);

  for (let i = 0; i < coalescedBlocks.length; i++) {
    const blk = coalescedBlocks[i];
    if (blk.type === 'figure') {
      out.push({
        kind: 'figure',
        id: blk.id || makeId(),
        pageNumber: blk.pageNumber ?? 0,
        ...(blk.figureId ? { figureId: blk.figureId } : {}),
        ...(blk.figureCode ? { figureCode: blk.figureCode } : {}),
        ...(blk.caption !== undefined ? { caption: blk.caption } : {}),
        ...(blk.align ? { align: blk.align } : {}),
        ...(blk.widthPct !== undefined ? { widthPct: blk.widthPct } : {}),
        ...(blk.boxId ? { boxId: blk.boxId } : {}),
        ...(blk.boxVariant ? { boxVariant: blk.boxVariant } : {}),
      });
      continue;
    }

    const rawContent = normalizeMarkdownTables(
      unwrapSoftWrappedMarkdownLines((blk.content || '').replace(/\r\n/g, '\n'))
    );
    if (!rawContent.trim() && rawContent.length === 0) continue;

    const rawLines = rawContent.split('\n');
    let start = 0;
    let end = rawLines.length - 1;
    while (start <= end && !rawLines[start].trim()) start++;
    while (end >= start && !rawLines[end].trim()) end--;
    if (start > end) continue;

    let prevWasEmpty = false;
    let activeQuoteVariant: TextbookBoxVariant | undefined = blk.boxVariant;

    for (let li = start; li <= end; li++) {
      const lineStr = rawLines[li];
      const isEmpty = !lineStr.trim();
      if (isEmpty) {
        activeQuoteVariant = blk.boxVariant;
        if (prevWasEmpty) continue;
        prevWasEmpty = true;
      } else {
        prevWasEmpty = false;
      }

      const parsed = parseRawLineToDocNode(
        lineStr,
        li === start && out.every((n) => n.id !== blk.id) ? blk.id : makeId(),
        blk.boxId || blk.boxVariant
          ? {
              ...(blk.boxId ? { boxId: blk.boxId } : {}),
              boxVariant:
                blk.boxVariant ||
                activeQuoteVariant ||
                classifyCalloutVariantFromText(rawContent),
            }
          : undefined
      );

      // Horizontal rules (`---`, `***`, `___`) are pure layout, never content:
      // they used to render as a literal dashes line. Drop them.
      if (parsed.style === 'normal' && TEXTBOOK_RULE_LINE_RE.test(parsed.text.trim())) {
        continue;
      }

      if (parsed.style === 'quote') {
        if (parsed.boxVariant && parsed.boxVariant !== 'quote') {
          activeQuoteVariant = parsed.boxVariant;
        } else if (activeQuoteVariant) {
          parsed.boxVariant = activeQuoteVariant;
        } else {
          const inferred = classifyCalloutVariantFromText(parsed.text);
          if (inferred !== 'quote') {
            activeQuoteVariant = inferred;
            parsed.boxVariant = inferred;
          }
        }
        // Drop bare `[!GOAL]` header line that had no inline body text (variant propagates to following lines)
        if (!parsed.text.trim() && parsed.boxVariant && parsed.boxVariant !== 'quote') {
          continue;
        }
      } else {
        activeQuoteVariant = blk.boxVariant;
      }

      out.push(parsed);
    }
  }

  return recomputeListMarkers(nestNumberedRunsUnderLeadIn(inferNestedListHierarchy(out)));
}

/**
 * Converts the unified always-editable node list back into canonical TextbookConvertedBlock[]
 * for persistence (local storage / Firestore) and Chat AI context memory.
 * Coalesces contiguous text lines between figures into a single text block to minimize block count.
 */
export function docNodesToBlocks(
  nodes: TextbookDocNode[],
  makeId: () => string
): TextbookConvertedBlock[] {
  const blocks: TextbookConvertedBlock[] = [];
  let pendingLines: TextbookDocLineNode[] = [];
  let pendingBoxKey = '';

  const flushLines = () => {
    if (pendingLines.length === 0) return;
    let start = 0;
    let end = pendingLines.length - 1;
    while (start <= end && pendingLines[start].style === 'normal' && !pendingLines[start].text.trim()) {
      start++;
    }
    while (end >= start && pendingLines[end].style === 'normal' && !pendingLines[end].text.trim()) {
      end--;
    }
    if (start <= end) {
      const slice = pendingLines.slice(start, end + 1);
      const mdLines = slice.map((line, idx) => {
        const md = serializeDocLineToMarkdown(line);
        const prev = idx > 0 ? slice[idx - 1] : null;
        const startsVariantCallout =
          line.style === 'quote' &&
          line.boxVariant &&
          line.boxVariant !== 'quote' &&
          (!prev || prev.style !== 'quote' || prev.boxVariant !== line.boxVariant);
        if (startsVariantCallout && md.trimStart().startsWith('>')) {
          return md.replace(
            /^(\s*>\s?)/,
            `$1[!${line.boxVariant!.toUpperCase()}] `
          );
        }
        return md;
      });
      const joined = mdLines.join('\n');
      const boxId = slice[0].boxId;
      const boxVariant = slice[0].boxVariant;
      blocks.push({
        id: slice[0].id || makeId(),
        type: 'text',
        pageNumber: 0,
        content: joined,
        ...(boxId ? { boxId } : {}),
        ...(boxVariant ? { boxVariant } : {}),
      });
    }
    pendingLines = [];
    pendingBoxKey = '';
  };

  for (const node of nodes) {
    if (node.kind === 'figure') {
      flushLines();
      blocks.push({
        id: node.id || makeId(),
        type: 'figure',
        pageNumber: node.pageNumber ?? 0,
        ...(node.figureId ? { figureId: node.figureId } : {}),
        ...(node.figureCode ? { figureCode: node.figureCode } : {}),
        ...(node.caption !== undefined ? { caption: node.caption } : {}),
        ...(node.align ? { align: node.align } : {}),
        ...(node.widthPct !== undefined ? { widthPct: node.widthPct } : {}),
        ...(node.boxId ? { boxId: node.boxId } : {}),
        ...(node.boxVariant ? { boxVariant: node.boxVariant } : {}),
      });
      continue;
    }

    const nodeBoxKey = node.boxId || '';
    if (pendingLines.length > 0 && pendingBoxKey !== nodeBoxKey) {
      flushLines();
    }
    pendingBoxKey = nodeBoxKey;
    pendingLines.push(node);
  }

  flushLines();
  return blocks;
}

/**
 * Ensures there is at least one editable line node in an empty document.
 */
export function ensureEditableDocNodes(
  nodes: TextbookDocNode[],
  makeId: () => string
): TextbookDocNode[] {
  if (nodes.some((n) => n.kind === 'line')) {
    return nodes;
  }
  return [
    ...nodes,
    {
      kind: 'line',
      id: makeId(),
      style: 'normal',
      indent: 0,
      text: '',
    },
  ];
}

/**
 * Helper to find previous / next line index in `nodes`.
 */
export function findAdjacentLineIndex(
  nodes: TextbookDocNode[],
  fromIdx: number,
  direction: -1 | 1
): number {
  for (let i = fromIdx + direction; i >= 0 && i < nodes.length; i += direction) {
    if (nodes[i].kind === 'line') return i;
  }
  return -1;
}

/**
 * Serializes either the selected range (if non-collapsed) or the whole selection
 * to clean connected plain text (preserving headings & list prefixes for Ctrl+C).
 */
export function serializeDocRangeToPlainText(
  nodes: TextbookDocNode[],
  sel?: TextbookDocSelection
): string {
  if (!sel) {
    return nodes
      .map((n) =>
        n.kind === 'line'
          ? serializeDocPlainCopyLine(n)
          : n.caption
            ? `[Image: ${n.caption}]`
            : ''
      )
      .filter((line, idx, arr) => {
        if (line !== '') return true;
        return idx > 0 && idx < arr.length - 1;
      })
      .join('\n');
  }

  const ordered = normalizeOrderedSelection(sel);
  const parts: string[] = [];

  for (let i = ordered.startLineIdx; i <= ordered.endLineIdx && i < nodes.length; i++) {
    const node = nodes[i];
    if (node.kind !== 'line') continue;

    const fullText = node.text;
    const sliceStart = i === ordered.startLineIdx ? Math.min(ordered.startOffset, fullText.length) : 0;
    const sliceEnd = i === ordered.endLineIdx ? Math.min(ordered.endOffset, fullText.length) : fullText.length;

    if (ordered.startLineIdx === ordered.endLineIdx) {
      parts.push(fullText.slice(sliceStart, sliceEnd));
    } else if (i === ordered.startLineIdx && sliceStart > 0) {
      parts.push(fullText.slice(sliceStart, sliceEnd));
    } else {
      const slicedLine: TextbookDocLineNode = {
        ...node,
        text: fullText.slice(sliceStart, sliceEnd),
      };
      parts.push(serializeDocPlainCopyLine(slicedLine));
    }
  }

  return parts.join('\n');
}

function serializeDocPlainCopyLine(line: TextbookDocLineNode): string {
  const pad = line.indent > 0 ? '    '.repeat(line.indent) : '';
  if (line.style === 'normal' && isMarkdownTableSeparatorLine(line.text)) {
    return '';
  }
  if (line.style === 'normal' && isPipeTableRowCandidate(line.text)) {
    return `${pad}${splitMarkdownTableRow(line.text).join('\t')}`;
  }
  switch (line.style) {
    case 'num':
      return `${pad}${line.marker || '1.'} ${line.text}`;
    case 'alpha_en':
      return `${pad}${line.marker || 'a.'} ${line.text}`;
    case 'alpha_fa':
      return `${pad}${line.marker || 'الف.'} ${line.text}`;
    case 'bullet':
      return `${pad}- ${line.text}`;
    default:
      return `${pad}${line.text}`;
  }
}

export interface DocEditResult {
  nodes: TextbookDocNode[];
  selection: TextbookDocSelection;
}

/**
 * Deletes whatever range is selected between (startLineIdx, startOffset) and (endLineIdx, endOffset),
 * merging the first and last line cleanly while preserving any inline figures outside the text merge.
 */
export function deleteDocSelection(
  nodes: TextbookDocNode[],
  sel: TextbookDocSelection,
  makeId: () => string
): DocEditResult {
  const ordered = normalizeOrderedSelection(sel);
  const startNode = nodes[ordered.startLineIdx];
  const endNode = nodes[ordered.endLineIdx];

  if (!startNode || startNode.kind !== 'line' || !endNode || endNode.kind !== 'line') {
    return { nodes, selection: ordered };
  }

  const safeStartOffset = Math.max(0, Math.min(startNode.text.length, ordered.startOffset));
  const safeEndOffset = Math.max(0, Math.min(endNode.text.length, ordered.endOffset));

  if (ordered.startLineIdx === ordered.endLineIdx && safeStartOffset === safeEndOffset) {
    return {
      nodes,
      selection: {
        startLineIdx: ordered.startLineIdx,
        startOffset: safeStartOffset,
        endLineIdx: ordered.startLineIdx,
        endOffset: safeStartOffset,
      },
    };
  }

  const before = startNode.text.slice(0, safeStartOffset);
  const after = endNode.text.slice(safeEndOffset);
  const beforeBold = sliceBoldRanges(startNode.boldRanges, 0, safeStartOffset);
  const afterBold = sliceBoldRanges(endNode.boldRanges, safeEndOffset, endNode.text.length);
  const mergedBold = concatBoldRanges(beforeBold, before.length, afterBold, after.length);

  const wipingToEmpty =
    before === '' && after === '' && ordered.startLineIdx !== ordered.endLineIdx;
  const mergedLine: TextbookDocLineNode = {
    ...startNode,
    style: wipingToEmpty
      ? 'normal'
      : safeStartOffset === 0 &&
          ordered.startLineIdx !== ordered.endLineIdx &&
          before === '' &&
          after !== ''
        ? endNode.style
        : startNode.style,
    indent: wipingToEmpty ? 0 : startNode.indent,
    marker: wipingToEmpty ? undefined : startNode.marker,
    text: `${before}${after}`,
    boldRanges: mergedBold,
  };

  // Preserve any figure nodes strictly between startLineIdx and endLineIdx?
  // When user Ctrl+A -> Delete or drags across a range including figures, remove only lines OR clear text?
  // Actually if startLineIdx..endLineIdx spans across figures via Ctrl+A, user wants text cleared cleanly;
  // keep standalone figures intact ONLY if selection didn't intend to wipe everything? Wait: if they dragged/Ctrl+A + Delete, removing text lines cleanly and ensuring >=1 empty line is clean. Wait: preserve figures unless whole doc empty? Better: keep figures untouched outside selected text, and even inside range, wait - if user selects text around a figure and hits Delete, keeping the figure untouched unless they explicitly delete the figure avoids accidental loss of scanned textbook diagrams!
  const preservedFiguresBetween = nodes
    .slice(ordered.startLineIdx + 1, ordered.endLineIdx)
    .filter((n): n is TextbookDocFigureNode => n.kind === 'figure');

  const nextNodesRaw = [
    ...nodes.slice(0, ordered.startLineIdx),
    mergedLine,
    ...preservedFiguresBetween,
    ...nodes.slice(ordered.endLineIdx + 1),
  ];

  const finalNodes = recomputeListMarkers(ensureEditableDocNodes(nextNodesRaw, makeId));
  const lineIdx = Math.max(
    0,
    finalNodes.findIndex((n) => n.id === mergedLine.id)
  );
  return {
    nodes: finalNodes,
    selection: {
      startLineIdx: lineIdx,
      startOffset: before.length,
      endLineIdx: lineIdx,
      endOffset: before.length,
    },
  };
}

/**
 * Handles Enter inside the unified document:
 * - Deletes any non-collapsed selection first
 * - On an empty list item (`1.`, `a.`, `الف.`, `-`): exits/unindents cleanly (double-Enter behavior)
 * - On a populated list item: creates the next auto-incremented sibling item (`2.`, `b.`, `ب.`, `•`)
 * - On a heading (`h1`..`h4`): inserts a `normal` line below with the trailing text
 * - On normal/quote text: splits cleanly to the next connected line
 */
export function applyDocEnter(
  nodes: TextbookDocNode[],
  sel: TextbookDocSelection,
  makeId: () => string,
  shiftKey = false
): DocEditResult {
  const cleared = deleteDocSelection(nodes, sel, makeId);
  const curNodes = [...cleared.nodes];
  const lineIdx = cleared.selection.startLineIdx;
  const offset = cleared.selection.startOffset;
  const line = curNodes[lineIdx];

  if (!line || line.kind !== 'line') {
    return cleared;
  }

  const before = line.text.slice(0, offset);
  const after = line.text.slice(offset);

  // Double-Enter exit on empty list or empty quote line
  if ((isListStyle(line.style) || line.style === 'quote') && line.text.trim() === '' && !shiftKey) {
    if (line.indent > 0) {
      curNodes[lineIdx] = { ...line, indent: line.indent - 1 };
    } else {
      curNodes[lineIdx] = {
        ...line,
        style: 'normal',
        indent: 0,
        marker: undefined,
      };
    }
    const recomputed = recomputeListMarkers(curNodes);
    return {
      nodes: recomputed,
      selection: {
        startLineIdx: lineIdx,
        startOffset: 0,
        endLineIdx: lineIdx,
        endOffset: 0,
      },
    };
  }

  const updatedCurrent: TextbookDocLineNode = {
    ...line,
    text: before,
    boldRanges: sliceBoldRanges(line.boldRanges, 0, offset),
  };

  let nextStyle: TextbookDocLineStyle = 'normal';
  let nextIndent = line.indent;
  let nextMarker: string | undefined = undefined;

  if (!shiftKey) {
    if (isListStyle(line.style)) {
      nextStyle = line.style;
      nextMarker = incrementListMarker(
        line.style as 'num' | 'alpha_en' | 'alpha_fa' | 'bullet',
        line.marker
      );
    } else if (line.style === 'quote') {
      nextStyle = 'quote';
    } else if (isHeadingStyle(line.style)) {
      nextStyle = 'normal';
      nextIndent = 0;
    }
  } else if (isHeadingStyle(line.style)) {
    nextStyle = 'normal';
    nextIndent = 0;
  }

  const afterBold = sliceBoldRanges(line.boldRanges, offset, line.text.length);
  const newLine: TextbookDocLineNode = {
    kind: 'line',
    id: makeId(),
    style: nextStyle,
    indent: nextIndent,
    ...(nextMarker ? { marker: nextMarker } : {}),
    text: after,
    ...(afterBold ? { boldRanges: afterBold } : {}),
    ...(line.boxId ? { boxId: line.boxId } : {}),
    ...(nextStyle === 'quote' && line.boxVariant ? { boxVariant: line.boxVariant } : {}),
  };

  curNodes.splice(lineIdx, 1, updatedCurrent, newLine);
  const recomputed = recomputeListMarkers(curNodes);
  const newIdx = recomputed.findIndex((n) => n.id === newLine.id);

  return {
    nodes: recomputed,
    selection: {
      startLineIdx: newIdx,
      startOffset: 0,
      endLineIdx: newIdx,
      endOffset: 0,
    },
  };
}

/**
 * Handles Backspace when selection is multi-line OR caret is at offset 0 of a line.
 * Returns `null` if caret is mid-line and should fall back to native character deletion.
 */
export function applyDocBackspace(
  nodes: TextbookDocNode[],
  sel: TextbookDocSelection,
  makeId: () => string
): DocEditResult | null {
  const ordered = normalizeOrderedSelection(sel);
  const isCollapsed =
    ordered.startLineIdx === ordered.endLineIdx &&
    ordered.startOffset === ordered.endOffset;

  if (!isCollapsed) {
    if (ordered.startLineIdx === ordered.endLineIdx) {
      return null; // Let native single-line range backspace handle it smoothly
    }
    return deleteDocSelection(nodes, ordered, makeId);
  }

  const lineIdx = ordered.startLineIdx;
  if (ordered.startOffset > 0) {
    return null; // Mid-line: let native browser delete character
  }

  const line = nodes[lineIdx];
  if (!line || line.kind !== 'line') return null;

  // At offset 0 of a formatted/indented line: first unformat/outdent cleanly!
  if (isListStyle(line.style) || isHeadingStyle(line.style) || line.style === 'quote') {
    const nextNodes = [...nodes];
    nextNodes[lineIdx] = {
      ...line,
      style: 'normal',
      marker: undefined,
    };
    const recomputed = recomputeListMarkers(nextNodes);
    return {
      nodes: recomputed,
      selection: {
        startLineIdx: lineIdx,
        startOffset: 0,
        endLineIdx: lineIdx,
        endOffset: 0,
      },
    };
  }

  if (line.indent > 0) {
    const nextNodes = [...nodes];
    nextNodes[lineIdx] = {
      ...line,
      indent: line.indent - 1,
    };
    const recomputed = recomputeListMarkers(nextNodes);
    return {
      nodes: recomputed,
      selection: {
        startLineIdx: lineIdx,
        startOffset: 0,
        endLineIdx: lineIdx,
        endOffset: 0,
      },
    };
  }

  // Merge with previous line node
  const prevLineIdx = findAdjacentLineIndex(nodes, lineIdx, -1);
  if (prevLineIdx === -1) {
    return {
      nodes,
      selection: ordered,
    };
  }

  const prevLine = nodes[prevLineIdx] as TextbookDocLineNode;
  const joinOffset = prevLine.text.length;
  const mergedLine: TextbookDocLineNode = {
    ...prevLine,
    text: `${prevLine.text}${line.text}`,
    boldRanges: concatBoldRanges(
      prevLine.boldRanges,
      prevLine.text.length,
      line.boldRanges,
      line.text.length
    ),
  };

  const nextNodesRaw = [
    ...nodes.slice(0, prevLineIdx),
    mergedLine,
    ...nodes.slice(prevLineIdx + 1, lineIdx),
    ...nodes.slice(lineIdx + 1),
  ];
  const recomputed = recomputeListMarkers(nextNodesRaw);
  const mergedIdx = Math.max(0, recomputed.findIndex((n) => n.id === mergedLine.id));

  return {
    nodes: recomputed,
    selection: {
      startLineIdx: mergedIdx,
      startOffset: joinOffset,
      endLineIdx: mergedIdx,
      endOffset: joinOffset,
    },
  };
}

/**
 * Handles Delete key when range spans multiple lines or caret is at the end of a line.
 * Returns `null` when inside a single line so native Delete runs without React jitter.
 */
export function applyDocForwardDelete(
  nodes: TextbookDocNode[],
  sel: TextbookDocSelection,
  makeId: () => string
): DocEditResult | null {
  const ordered = normalizeOrderedSelection(sel);
  const isCollapsed =
    ordered.startLineIdx === ordered.endLineIdx &&
    ordered.startOffset === ordered.endOffset;

  if (!isCollapsed) {
    if (ordered.startLineIdx === ordered.endLineIdx) return null;
    return deleteDocSelection(nodes, ordered, makeId);
  }

  const line = nodes[ordered.startLineIdx];
  if (!line || line.kind !== 'line') return null;
  if (ordered.startOffset < line.text.length) return null;

  const nextLineIdx = findAdjacentLineIndex(nodes, ordered.startLineIdx, 1);
  if (nextLineIdx === -1) return { nodes, selection: ordered };

  const nextLine = nodes[nextLineIdx] as TextbookDocLineNode;
  const mergedLine: TextbookDocLineNode = {
    ...line,
    text: `${line.text}${nextLine.text}`,
    boldRanges: concatBoldRanges(
      line.boldRanges,
      line.text.length,
      nextLine.boldRanges,
      nextLine.text.length
    ),
  };
  const nextNodesRaw = [
    ...nodes.slice(0, ordered.startLineIdx),
    mergedLine,
    ...nodes.slice(ordered.startLineIdx + 1, nextLineIdx),
    ...nodes.slice(nextLineIdx + 1),
  ];
  const recomputed = recomputeListMarkers(nextNodesRaw);
  const mergedIdx = Math.max(0, recomputed.findIndex((n) => n.id === mergedLine.id));

  return {
    nodes: recomputed,
    selection: {
      startLineIdx: mergedIdx,
      startOffset: ordered.startOffset,
      endLineIdx: mergedIdx,
      endOffset: ordered.startOffset,
    },
  };
}

/**
 * Handles Tab / Shift+Tab indentation across one or more selected lines.
 */
export function applyDocTab(
  nodes: TextbookDocNode[],
  sel: TextbookDocSelection,
  shiftKey: boolean
): DocEditResult {
  const ordered = normalizeOrderedSelection(sel);
  const nextNodes = nodes.map((node, idx) => {
    if (node.kind !== 'line') return node;
    if (idx < ordered.startLineIdx || idx > ordered.endLineIdx) return node;
    if (isHeadingStyle(node.style)) return node;
    const nextIndent = shiftKey
      ? Math.max(0, node.indent - 1)
      : Math.min(MAX_INDENT, node.indent + 1);
    return nextIndent === node.indent ? node : { ...node, indent: nextIndent };
  });

  return {
    nodes: recomputeListMarkers(nextNodes),
    selection: ordered,
  };
}

/**
 * Inserts pasted multi-line text cleanly as connected normal lines (not fragmented boxes),
 * splitting at \n and recognizing Markdown prefixes cleanly without breaking prose lines.
 */
export function insertPastedTextIntoDoc(
  nodes: TextbookDocNode[],
  sel: TextbookDocSelection,
  rawPlainText: string,
  makeId: () => string
): DocEditResult {
  const normalized = normalizeMarkdownTables(
    unwrapSoftWrappedMarkdownLines(
      rawPlainText.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    )
  );
  const cleared = deleteDocSelection(nodes, sel, makeId);
  const curNodes = [...cleared.nodes];
  const lineIdx = cleared.selection.startLineIdx;
  const offset = cleared.selection.startOffset;
  const targetLine = curNodes[lineIdx];

  if (!targetLine || targetLine.kind !== 'line') {
    return cleared;
  }

  const rawLines = normalized.split('\n');
  if (rawLines.length === 1) {
    const pastedStr = rawLines[0];
    const before = targetLine.text.slice(0, offset);
    const after = targetLine.text.slice(offset);
    const beforeBold = sliceBoldRanges(targetLine.boldRanges, 0, offset);
    const afterBold = sliceBoldRanges(targetLine.boldRanges, offset, targetLine.text.length);
    const parsedSingle = parseInlineFormattingForDocNode(pastedStr);
    // If pasting onto an empty normal line (or empty auto-continued list item with an explicit markdown prefix), parse it cleanly
    const canParseSingleOntoEmptyLine =
      targetLine.text === '' &&
      pastedStr.trim() &&
      (targetLine.style === 'normal' ||
        (isListStyle(targetLine.style) &&
          /^(?:[-*•▪◦‣]\s+|(?:[0-9۰-۹٠-٩]{1,3}(?:[.)]|[-–])|\([0-9۰-۹٠-٩]{1,3}\))\s+|[a-zA-Z][.)]\s+|(?:الف|ب|پ|ت|ث|ج|چ|ح|خ|د|ذ|ر|ز|ژ|س|ش|ص|ض|ط|ظ|ع|غ|ف|ق|ک|گ|ل|م|ن|و|هـ|ه|ی)\s*[.)\-–]\s+|#{1,6}\s+|>\s?)/.test(
            pastedStr.trimStart()
          )));
    if (canParseSingleOntoEmptyLine) {
      const parsed = parseRawLineToDocNode(pastedStr, targetLine.id, {
        boxId: targetLine.boxId,
        boxVariant: targetLine.boxVariant,
      });
      if (isListStyle(targetLine.style) && parsed.indent === 0 && targetLine.indent > 0) {
        parsed.indent = targetLine.indent;
      }
      curNodes[lineIdx] = parsed;
      const recomputed = recomputeListMarkers(inferNestedListHierarchy(curNodes));
      return {
        nodes: recomputed,
        selection: {
          startLineIdx: lineIdx,
          startOffset: parsed.text.length,
          endLineIdx: lineIdx,
          endOffset: parsed.text.length,
        },
      };
    }
    const mergedFirstBold = concatBoldRanges(
      beforeBold,
      before.length,
      parsedSingle.boldRanges,
      parsedSingle.text.length
    );
    const fullBold = concatBoldRanges(
      mergedFirstBold,
      before.length + parsedSingle.text.length,
      afterBold,
      after.length
    );
    curNodes[lineIdx] = {
      ...targetLine,
      text: `${before}${parsedSingle.text}${after}`,
      boldRanges: fullBold,
    };
    const nextOffset = before.length + parsedSingle.text.length;
    return {
      nodes: curNodes,
      selection: {
        startLineIdx: lineIdx,
        startOffset: nextOffset,
        endLineIdx: lineIdx,
        endOffset: nextOffset,
      },
    };
  }

  const before = targetLine.text.slice(0, offset);
  const after = targetLine.text.slice(offset);
  const beforeBold = sliceBoldRanges(targetLine.boldRanges, 0, offset);
  const afterBold = sliceBoldRanges(targetLine.boldRanges, offset, targetLine.text.length);

  // Filter excessive runs of multiple blank lines down to at most one blank line
  const cleanedRawLines: string[] = [];
  let prevBlank = false;
  for (let i = 0; i < rawLines.length; i++) {
    const isBlank = !rawLines[i].trim();
    if (isBlank) {
      if (i === 0 || i === rawLines.length - 1 || prevBlank) continue;
      prevBlank = true;
      cleanedRawLines.push('');
    } else {
      prevBlank = false;
      cleanedRawLines.push(rawLines[i]);
    }
  }

  if (cleanedRawLines.length === 0) {
    return cleared;
  }

  const pasteBaseIndent =
    before === '' &&
    targetLine.text === '' &&
    targetLine.indent > 0 &&
    (targetLine.style === 'normal' || isListStyle(targetLine.style))
      ? targetLine.indent
      : 0;

  const applyPasteBaseIndent = (node: TextbookDocLineNode): TextbookDocLineNode => {
    if (pasteBaseIndent <= 0) return node;
    if (isHeadingStyle(node.style)) return node;
    if (node.style === 'normal' && !node.text.trim()) return node;
    return {
      ...node,
      indent: Math.min(MAX_INDENT, node.indent + pasteBaseIndent),
    };
  };

  const insertedNodes: TextbookDocLineNode[] = [];
  for (let i = 0; i < cleanedRawLines.length; i++) {
    const rawLineStr = cleanedRawLines[i];
    if (i === 0) {
      const canParseFirstLine =
        before === '' &&
        (targetLine.style === 'normal' ||
          (isListStyle(targetLine.style) &&
            targetLine.text === '' &&
            /^(?:[-*•▪◦‣]\s+|(?:[0-9۰-۹٠-٩]{1,3}(?:[.)]|[-–])|\([0-9۰-۹٠-٩]{1,3}\))\s+|[a-zA-Z][.)]\s+|(?:الف|ب|پ|ت|ث|ج|چ|ح|خ|د|ذ|ر|ز|ژ|س|ش|ص|ض|ط|ظ|ع|غ|ف|ق|ک|گ|ل|م|ن|و|هـ|ه|ی)\s*[.)\-–]\s+|#{1,6}\s+|>\s?)/.test(
              rawLineStr.trimStart()
            )));
      if (canParseFirstLine) {
        const parsedFirst = applyPasteBaseIndent(
          parseRawLineToDocNode(rawLineStr, targetLine.id, {
            boxId: targetLine.boxId,
            boxVariant: targetLine.boxVariant,
          })
        );
        insertedNodes.push(parsedFirst);
      } else {
        const parsedInlineFirst = parseInlineFormattingForDocNode(rawLineStr);
        insertedNodes.push({
          ...targetLine,
          text: `${before}${parsedInlineFirst.text}`,
          boldRanges: concatBoldRanges(
            beforeBold,
            before.length,
            parsedInlineFirst.boldRanges,
            parsedInlineFirst.text.length
          ),
        });
      }
    } else if (i === cleanedRawLines.length - 1) {
      const parsedLast = applyPasteBaseIndent(
        parseRawLineToDocNode(rawLineStr, makeId(), {
          boxId: targetLine.boxId,
          boxVariant: targetLine.boxVariant,
        })
      );
      insertedNodes.push({
        ...parsedLast,
        text: `${parsedLast.text}${after}`,
        boldRanges: concatBoldRanges(
          parsedLast.boldRanges,
          parsedLast.text.length,
          afterBold,
          after.length
        ),
      });
    } else {
      insertedNodes.push(
        applyPasteBaseIndent(
          parseRawLineToDocNode(rawLineStr, makeId(), {
            boxId: targetLine.boxId,
            boxVariant: targetLine.boxVariant,
          })
        )
      );
    }
  }

  const lastInserted = insertedNodes[insertedNodes.length - 1];
  const caretEndOffset = Math.max(0, lastInserted.text.length - after.length);

  curNodes.splice(lineIdx, 1, ...insertedNodes);
  const recomputed = recomputeListMarkers(inferNestedListHierarchy(curNodes));
  const finalLastIdx = Math.max(0, recomputed.findIndex((n) => n.id === lastInserted.id));

  return {
    nodes: recomputed,
    selection: {
      startLineIdx: finalLastIdx,
      startOffset: caretEndOffset,
      endLineIdx: finalLastIdx,
      endOffset: caretEndOffset,
    },
  };
}

/**
 * Applies a right-click context menu formatting, unformatting, indentation, or deletion action.
 * Supports:
 * - Multi-line selection (applies formatting across all selected lines + auto-sequences lists)
 * - Partial phrase selection inside a long normal line (splits out that phrase cleanly into its own formatted line!)
 * - Toggling/clearing back to 'normal' ("Normal text") cleanly
 * - Deleting a selected range or single line
 */
export function applyDocFormatCommand(
  nodes: TextbookDocNode[],
  sel: TextbookDocSelection,
  command: TextbookDocFormatCommand,
  makeId: () => string
): DocEditResult {
  const ordered = normalizeOrderedSelection(sel);

  if (command === 'delete') {
    const isCollapsed =
      ordered.startLineIdx === ordered.endLineIdx &&
      ordered.startOffset === ordered.endOffset;
    if (!isCollapsed) {
      return deleteDocSelection(nodes, ordered, makeId);
    }
    const target = nodes[ordered.startLineIdx];
    if (!target || target.kind !== 'line') return { nodes, selection: ordered };
    const remaining = [
      ...nodes.slice(0, ordered.startLineIdx),
      ...nodes.slice(ordered.startLineIdx + 1),
    ];
    const finalNodes = recomputeListMarkers(ensureEditableDocNodes(remaining, makeId));
    const nextIdx = Math.min(
      Math.max(0, ordered.startLineIdx),
      Math.max(0, finalNodes.length - 1)
    );
    return {
      nodes: finalNodes,
      selection: {
        startLineIdx: nextIdx,
        startOffset: 0,
        endLineIdx: nextIdx,
        endOffset: 0,
      },
    };
  }

  if (command === 'indent') {
    return applyDocTab(nodes, ordered, false);
  }
  if (command === 'outdent') {
    return applyDocTab(nodes, ordered, true);
  }

  // Partial substring selection within a single normal prose line -> split selected slice out cleanly!
  if (
    command !== 'normal' &&
    ordered.startLineIdx === ordered.endLineIdx &&
    ordered.startOffset < ordered.endOffset
  ) {
    const line = nodes[ordered.startLineIdx];
    if (line && line.kind === 'line' && line.style === 'normal') {
      const trimmedEnd = line.text.trimEnd().length;
      const isPartialSlice =
        ordered.startOffset > 0 || ordered.endOffset < trimmedEnd;
      if (isPartialSlice) {
        const beforeRaw = line.text.slice(0, ordered.startOffset);
        const beforeText = beforeRaw.trimEnd();
        const selRaw = line.text.slice(ordered.startOffset, ordered.endOffset);
        const selLeadTrim = selRaw.length - selRaw.trimStart().length;
        const selTrailTrim = selRaw.length - selRaw.trimEnd().length;
        const selectedText = selRaw.trim();
        const afterRaw = line.text.slice(ordered.endOffset);
        const afterLeadTrim = afterRaw.length - afterRaw.trimStart().length;
        const afterText = afterRaw.trimStart();

        if (selectedText) {
          const replacement: TextbookDocLineNode[] = [];
          if (beforeText) {
            const beforeBold = sliceBoldRanges(line.boldRanges, 0, beforeText.length);
            replacement.push({
              ...line,
              text: beforeText,
              boldRanges: beforeBold,
            });
          }
          const formattedId = beforeText ? makeId() : line.id;
          const formattedBold = sliceBoldRanges(
            line.boldRanges,
            ordered.startOffset + selLeadTrim,
            ordered.endOffset - selTrailTrim
          );
          const formattedNode: TextbookDocLineNode = {
            kind: 'line',
            id: formattedId,
            style: command,
            indent: isHeadingStyle(command) ? 0 : line.indent,
            ...(isListStyle(command)
              ? {
                  marker: formatMarkerFromIndex(
                    command as 'num' | 'alpha_en' | 'alpha_fa' | 'bullet',
                    1
                  ),
                }
              : {}),
            text: selectedText,
            ...(formattedBold ? { boldRanges: formattedBold } : {}),
            ...(line.boxId ? { boxId: line.boxId } : {}),
            ...(line.boxVariant ? { boxVariant: line.boxVariant } : {}),
          };
          replacement.push(formattedNode);
          if (afterText) {
            const afterBold = sliceBoldRanges(
              line.boldRanges,
              ordered.endOffset + afterLeadTrim,
              line.text.length
            );
            replacement.push({
              kind: 'line',
              id: makeId(),
              style: 'normal',
              indent: line.indent,
              text: afterText,
              ...(afterBold ? { boldRanges: afterBold } : {}),
              ...(line.boxId ? { boxId: line.boxId } : {}),
              ...(line.boxVariant ? { boxVariant: line.boxVariant } : {}),
            });
          }

          const nextRaw = [
            ...nodes.slice(0, ordered.startLineIdx),
            ...replacement,
            ...nodes.slice(ordered.startLineIdx + 1),
          ];
          const recomputed = recomputeListMarkers(nextRaw);
          const formattedIdx = Math.max(
            0,
            recomputed.findIndex((n) => n.id === formattedId)
          );
          return {
            nodes: recomputed,
            selection: {
              startLineIdx: formattedIdx,
              startOffset: 0,
              endLineIdx: formattedIdx,
              endOffset: formattedNode.text.length,
            },
          };
        }
      }
    }
  }

  // Whole-line(s) formatting
  // If converting line(s) into a distinct sub-list directly beneath a colon-ended list parent (`• مأموریت:...:` -> `1. ...`),
  // auto-nest them inside that parent (`prevLine.indent + 1`) so its hierarchy rail connects immediately.
  let colonParentMinIndent: number | null = null;
  if (isListStyle(command)) {
    const prevNonBlank = findPrevNonBlankNode(nodes, ordered.startLineIdx);
    if (
      prevNonBlank &&
      prevNonBlank.kind === 'line' &&
      isListStyle(prevNonBlank.style) &&
      prevNonBlank.style !== command &&
      endsWithColonLeadIn(prevNonBlank.text)
    ) {
      colonParentMinIndent = Math.min(MAX_INDENT, prevNonBlank.indent + 1);
    }
  }

  let seqIndex = 1;
  const nextNodes = nodes.map((node, idx) => {
    if (node.kind !== 'line') return node;
    if (idx < ordered.startLineIdx || idx > ordered.endLineIdx) return node;

    if (command === 'normal') {
      return {
        ...node,
        style: 'normal' as const,
        indent: 0,
        marker: undefined,
        boxVariant: undefined,
        boxId: undefined,
      };
    }

    if (isHeadingStyle(command)) {
      return {
        ...node,
        style: command,
        indent: 0,
        marker: undefined,
      };
    }

    if (command === 'quote') {
      return {
        ...node,
        style: 'quote' as const,
        marker: undefined,
      };
    }

    // List styles: assign sequential marker starting from seqIndex (recomputeListMarkers refines against siblings)
    const marker = formatMarkerFromIndex(
      command as 'num' | 'alpha_en' | 'alpha_fa' | 'bullet',
      seqIndex++
    );
    const nextIndent =
      colonParentMinIndent !== null ? Math.max(node.indent, colonParentMinIndent) : node.indent;
    return {
      ...node,
      style: command,
      indent: nextIndent,
      marker,
    };
  });

  const recomputed = recomputeListMarkers(nextNodes);
  return {
    nodes: recomputed,
    selection: ordered,
  };
}

export interface DocTableCell {
  text: string;
  boldRanges?: Array<[number, number]>;
}

export function extractDocTableRowCells(node: TextbookDocLineNode): DocTableCell[] {
  const rawMd = serializeBoldTextToMarkdown(node.text, node.boldRanges);
  return splitMarkdownTableRow(rawMd).map((cellMd) => {
    const parsed = parseInlineFormattingForDocNode(cellMd);
    return {
      text: parsed.text,
      ...(parsed.boldRanges ? { boldRanges: parsed.boldRanges } : {}),
    };
  });
}

export function serializeTableRowCellsToLineFields(
  cells: DocTableCell[]
): { text: string; boldRanges?: Array<[number, number]> } {
  const mdCells = cells.map((c) =>
    serializeBoldTextToMarkdown(c.text.replace(/\|/g, '\\|'), c.boldRanges)
  );
  const rawLine = `| ${mdCells.join(' | ')} |`;
  const parsed = parseInlineFormattingForDocNode(rawLine);
  return {
    text: parsed.text,
    ...(parsed.boldRanges ? { boldRanges: parsed.boldRanges } : {}),
  };
}

/**
 * Recursive visual hierarchy tree builder for the unified document:
 * - Headings nest all subsequent lower headings, lists, and prose under their curved-box downward rail
 * - Lists / lines with deeper indentation (`indent > parentIndent`) nest underneath their parent item
 *   so parent number `1.` grows its own matching 2px downward rail enclosing nested sub-categories (`a.`, `b.`, `الف.`, `-`).
 * - Markdown tables (`| Header | ... |`, separator, rows) group into interactive formatted tables.
 * - Fenced or ASCII/Unicode diagrams group into monospace diagram cards.
 */
export type DocVisualTreeNode =
  | {
      kind: 'group';
      parent: TextbookDocLineNode;
      parentIndex: number;
      depth: number;
      tier: HierarchyTierTheme;
      children: DocVisualTreeNode[];
    }
  | {
      kind: 'callout';
      id: string;
      depth: number;
      boxVariant: TextbookBoxVariant;
      lines: Array<{
        node: TextbookDocLineNode;
        nodeIndex: number;
        tier: HierarchyTierTheme;
      }>;
    }
  | {
      kind: 'table';
      id: string;
      depth: number;
      tier: HierarchyTierTheme;
      headers: DocTableCell[];
      alignments: Array<'start' | 'center' | 'right'>;
      rows: Array<{
        node: TextbookDocLineNode;
        nodeIndex: number;
        cells: DocTableCell[];
      }>;
      headerNode: TextbookDocLineNode;
      headerNodeIndex: number;
      separatorNode: TextbookDocLineNode;
      separatorNodeIndex: number;
    }
  | {
      kind: 'diagram';
      id: string;
      depth: number;
      label: string;
      content: string;
      sourceNodes: Array<{
        node: TextbookDocLineNode;
        nodeIndex: number;
      }>;
    }
  | {
      kind: 'leaf';
      node: TextbookDocNode;
      nodeIndex: number;
      depth: number;
      tier: HierarchyTierTheme;
    };

function getStructuralRank(node: TextbookDocNode): number {
  if (node.kind === 'figure') return 999;
  const hLevel = getHeadingLevel(node.style);
  if (hLevel > 0) return hLevel; // 1..4
  return 10 + node.indent; // 10..14
}

export function buildDocVisualTree(nodes: TextbookDocNode[]): DocVisualTreeNode[] {
  let cursor = 0;

  const parseChildren = (parentRank: number, listDepth: number): DocVisualTreeNode[] => {
    const out: DocVisualTreeNode[] = [];

    while (cursor < nodes.length) {
      const node = nodes[cursor];
      if (
        parentRank >= 10 &&
        node.kind === 'line' &&
        node.style === 'normal' &&
        !node.text.trim()
      ) {
        const nextNonBlankIdx = findNextNonBlankNodeIndex(nodes, cursor + 1);
        if (
          nextNonBlankIdx !== -1 &&
          getStructuralRank(nodes[nextNonBlankIdx]) > parentRank
        ) {
          cursor++;
          continue;
        }
        break;
      }
      const rank = getStructuralRank(node);

      if (rank <= parentRank) {
        break;
      }

      const nodeIdx = cursor;
      cursor++;

      if (node.kind === 'figure') {
        out.push({
          kind: 'leaf',
          node,
          nodeIndex: nodeIdx,
          depth: listDepth,
          tier: getHierarchyTierTheme('normal', 0),
        });
        continue;
      }

      const isHeading = isHeadingStyle(node.style);
      if (isHeading) {
        const tier = getHierarchyTierTheme(node.style, 0);
        const children = parseChildren(rank, 0);
        if (children.length > 0) {
          out.push({
            kind: 'group',
            parent: node,
            parentIndex: nodeIdx,
            depth: 0,
            tier,
            children,
          });
        } else {
          out.push({
            kind: 'leaf',
            node,
            nodeIndex: nodeIdx,
            depth: 0,
            tier,
          });
        }
        continue;
      }

      const effectiveDepth = node.indent;
      const tier = getHierarchyTierTheme(node.style, effectiveDepth);

      // Group fenced diagram blocks (```diagram, ```mermaid, ```flowchart, etc.)
      if (node.style === 'normal') {
        const fenceOpen = node.text.trim().match(/^```([a-zA-Z0-9_-]+)\s*$/);
        if (fenceOpen && isDiagramCodeLanguage(fenceOpen[1])) {
          let closeIdx = -1;
          for (let j = cursor; j < nodes.length; j++) {
            const cand = nodes[j];
            if (cand.kind !== 'line' || cand.style !== 'normal') break;
            if (getStructuralRank(cand) <= parentRank) break;
            if (/^```\s*$/.test(cand.text.trim())) {
              closeIdx = j;
              break;
            }
          }
          if (closeIdx > cursor) {
            const sourceNodes: Array<{ node: TextbookDocLineNode; nodeIndex: number }> = [
              { node, nodeIndex: nodeIdx },
            ];
            const innerLines: string[] = [];
            for (let j = cursor; j < closeIdx; j++) {
              const cand = nodes[j] as TextbookDocLineNode;
              sourceNodes.push({ node: cand, nodeIndex: j });
              innerLines.push(cand.text);
            }
            sourceNodes.push({
              node: nodes[closeIdx] as TextbookDocLineNode,
              nodeIndex: closeIdx,
            });
            cursor = closeIdx + 1;
            out.push({
              kind: 'diagram',
              id: node.id,
              depth: effectiveDepth,
              label: fenceOpen[1],
              content: innerLines.join('\n'),
              sourceNodes,
            });
            continue;
          }
        }
      }

      // Group unfenced ASCII/Unicode box diagrams (`┌─┐`, `├──`, `+---+`)
      if (node.style === 'normal') {
        const contiguousStrings: string[] = [node.text];
        let maxRun = cursor;
        while (maxRun < nodes.length) {
          const cand = nodes[maxRun];
          if (cand.kind !== 'line' || cand.style !== 'normal') break;
          if (getStructuralRank(cand) <= parentRank) break;
          if (!cand.text.trim()) break;
          contiguousStrings.push(cand.text);
          maxRun++;
        }
        const diagRelEnd = matchUnfencedDiagramBlock(contiguousStrings, 0);
        if (diagRelEnd > 0) {
          const sourceNodes: Array<{ node: TextbookDocLineNode; nodeIndex: number }> = [
            { node, nodeIndex: nodeIdx },
          ];
          for (let offset = 1; offset < diagRelEnd; offset++) {
            const targetIdx = nodeIdx + offset;
            sourceNodes.push({
              node: nodes[targetIdx] as TextbookDocLineNode,
              nodeIndex: targetIdx,
            });
          }
          cursor = nodeIdx + diagRelEnd;
          out.push({
            kind: 'diagram',
            id: node.id,
            depth: effectiveDepth,
            label: 'Diagram',
            content: contiguousStrings.slice(0, diagRelEnd).join('\n'),
            sourceNodes,
          });
          continue;
        }
      }

      // Group Markdown pipe tables (`| Header | ... |` + separator `| :--- |` + body rows)
      if (node.style === 'normal' && isPipeTableRowCandidate(node.text)) {
        let sepProbe = cursor;
        while (
          sepProbe < nodes.length &&
          nodes[sepProbe].kind === 'line' &&
          (nodes[sepProbe] as TextbookDocLineNode).style === 'normal' &&
          !(nodes[sepProbe] as TextbookDocLineNode).text.trim()
        ) {
          sepProbe++;
        }
        const sepCand = nodes[sepProbe];
        if (
          sepCand &&
          sepCand.kind === 'line' &&
          sepCand.style === 'normal' &&
          getStructuralRank(sepCand) > parentRank &&
          isMarkdownTableSeparatorLine(sepCand.text)
        ) {
          const headers = extractDocTableRowCells(node);
          const alignments = parseMarkdownTableAlignments(sepCand.text);
          const rows: Array<{
            node: TextbookDocLineNode;
            nodeIndex: number;
            cells: DocTableCell[];
          }> = [];
          let j = sepProbe + 1;
          while (j < nodes.length) {
            const rowCand = nodes[j];
            if (rowCand.kind !== 'line' || rowCand.style !== 'normal') break;
            if (getStructuralRank(rowCand) <= parentRank) break;
            if (!rowCand.text.trim()) {
              let nextNonBlank = j + 1;
              while (
                nextNonBlank < nodes.length &&
                nodes[nextNonBlank].kind === 'line' &&
                (nodes[nextNonBlank] as TextbookDocLineNode).style === 'normal' &&
                !(nodes[nextNonBlank] as TextbookDocLineNode).text.trim()
              ) {
                nextNonBlank++;
              }
              const nextNode = nodes[nextNonBlank];
              if (
                !nextNode ||
                nextNode.kind !== 'line' ||
                nextNode.style !== 'normal' ||
                !isPipeTableRowCandidate(nextNode.text)
              ) {
                break;
              }
              let afterNext = nextNonBlank + 1;
              while (
                afterNext < nodes.length &&
                nodes[afterNext].kind === 'line' &&
                (nodes[afterNext] as TextbookDocLineNode).style === 'normal' &&
                !(nodes[afterNext] as TextbookDocLineNode).text.trim()
              ) {
                afterNext++;
              }
              const afterNode = nodes[afterNext];
              if (
                afterNode &&
                afterNode.kind === 'line' &&
                afterNode.style === 'normal' &&
                isMarkdownTableSeparatorLine(afterNode.text)
              ) {
                break;
              }
              j = nextNonBlank;
              continue;
            }
            if (!isPipeTableRowCandidate(rowCand.text)) break;
            rows.push({
              node: rowCand,
              nodeIndex: j,
              cells: extractDocTableRowCells(rowCand),
            });
            j++;
          }

          cursor = j;
          out.push({
            kind: 'table',
            id: node.id,
            depth: effectiveDepth,
            tier,
            headers,
            alignments,
            rows,
            headerNode: node,
            headerNodeIndex: nodeIdx,
            separatorNode: sepCand,
            separatorNodeIndex: sepProbe,
          });
          continue;
        }
      }

      // Look ahead (skipping empty blank lines): does this list/quote line have indented child lines?
      const nextNonBlankChildIdx = findNextNonBlankNodeIndex(nodes, cursor);
      const nextNode = nextNonBlankChildIdx !== -1 ? nodes[nextNonBlankChildIdx] : undefined;
      const nextIsDeeper =
        nextNode &&
        nextNode.kind === 'line' &&
        !isHeadingStyle(nextNode.style) &&
        nextNode.indent > node.indent &&
        (nextNode.text.trim().length > 0 || isListStyle(nextNode.style));

      if (nextIsDeeper && (isListStyle(node.style) || node.style === 'quote')) {
        const children = parseChildren(rank, listDepth + 1);
        if (children.length > 0) {
          out.push({
            kind: 'group',
            parent: node,
            parentIndex: nodeIdx,
            depth: effectiveDepth,
            tier,
            children,
          });
          continue;
        }
      }

      // Group contiguous `quote` callout lines sharing indent & variant into one cohesive 2px curved box
      if (node.style === 'quote') {
        const variant: TextbookBoxVariant = node.boxVariant || 'quote';
        const lines: Array<{
          node: TextbookDocLineNode;
          nodeIndex: number;
          tier: HierarchyTierTheme;
        }> = [{ node, nodeIndex: nodeIdx, tier }];

        while (cursor < nodes.length) {
          const cand = nodes[cursor];
          if (cand.kind !== 'line' || cand.style !== 'quote') break;
          if (cand.indent !== node.indent) break;
          if ((cand.boxVariant || 'quote') !== variant) break;
          if ((cand.boxId || '') !== (node.boxId || '')) break;
          const afterCandIdx = findNextNonBlankNodeIndex(nodes, cursor + 1);
          const afterCand = afterCandIdx !== -1 ? nodes[afterCandIdx] : undefined;
          if (
            afterCand &&
            afterCand.kind === 'line' &&
            !isHeadingStyle(afterCand.style) &&
            afterCand.indent > cand.indent &&
            (afterCand.text.trim().length > 0 || isListStyle(afterCand.style))
          ) {
            break;
          }
          lines.push({
            node: cand,
            nodeIndex: cursor,
            tier: getHierarchyTierTheme('quote', effectiveDepth),
          });
          cursor++;
        }

        out.push({
          kind: 'callout',
          id: node.id,
          depth: effectiveDepth,
          boxVariant: variant,
          lines,
        });
        continue;
      }

      out.push({
        kind: 'leaf',
        node,
        nodeIndex: nodeIdx,
        depth: effectiveDepth,
        tier,
      });
    }

    return out;
  };

  return parseChildren(0, 0);
}

