export interface WebImageSlotState {
  query: string;
  status: 'loading' | 'ready' | 'error';
  dataUrl?: string;
  caption?: string;
  sourceUrl?: string;
  sourceTitle?: string;
}

export interface ParsedWebImageMarker {
  complete: boolean;
  query: string;
}

const COMPLETE_WEB_IMAGE_GLOBAL_REGEX = /\[\[\s*WEB[-_\s]?IMAGE\s*:\s*([^\]]+?)\s*\]\]/gi;
const COMPLETE_WEB_IMAGE_LINE_REGEX = /^\[\[\s*WEB[-_\s]?IMAGE\s*:\s*([^\]]+?)\s*\]\]$/i;
const PARTIAL_WEB_IMAGE_LINE_REGEX = /^\[\[\s*WEB[-_\s]?IMAGE\s*:?\s*(.*)$/i;

export function normalizeWebImageKey(query: string): string {
  return query.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function parseWebImageMarkerLine(line: string): ParsedWebImageMarker | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[[')) return null;

  const completeMatch = trimmed.match(COMPLETE_WEB_IMAGE_LINE_REGEX);
  if (completeMatch) {
    const query = completeMatch[1].trim().replace(/\s+/g, ' ');
    return query ? { complete: true, query } : null;
  }

  if (!trimmed.includes(']]')) {
    const partialMatch = trimmed.match(PARTIAL_WEB_IMAGE_LINE_REGEX);
    if (partialMatch) {
      return {
        complete: false,
        query: (partialMatch[1] || '').trim().replace(/\s+/g, ' '),
      };
    }
  }

  return null;
}

/**
 * Ensures any `[[WEB_IMAGE: ...]]` markers appearing inside a markdown block sit on their own lines
 * so RichTextBlock always renders them as standalone figure boxes.
 */
export function isolateWebImageMarkerLines(content: string): string {
  if (!content || !/\[\[\s*WEB[-_\s]?IMAGE/i.test(content)) {
    return content;
  }
  return content.replace(COMPLETE_WEB_IMAGE_GLOBAL_REGEX, (_full, inner: string) => {
    const cleaned = String(inner || '').trim().replace(/\s+/g, ' ');
    return cleaned ? `\n[[WEB_IMAGE: ${cleaned}]]\n` : '';
  });
}

/**
 * Extracts unique complete `[[WEB_IMAGE: <query>]]` queries in order of appearance,
 * ignoring markers inside fenced code blocks.
 */
export function extractWebImageQueries(text: string): string[] {
  if (!text || !/\[\[\s*WEB[-_\s]?IMAGE/i.test(text)) return [];
  const withoutCode = text.replace(/```[\s\S]*?```/g, '');
  const seen = new Set<string>();
  const queries: string[] = [];

  for (const match of withoutCode.matchAll(COMPLETE_WEB_IMAGE_GLOBAL_REGEX)) {
    const query = (match[1] || '').trim().replace(/\s+/g, ' ');
    if (!query) continue;
    const key = normalizeWebImageKey(query);
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(query);
  }

  return queries;
}
