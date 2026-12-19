import type { Content, Part } from '@google/genai';
import type { ThinkingLevel as TalkThinkingLevel, TokenUsageSnapshot } from '../src/types/talk.ts';

export const MUSE_EMBER_TALK_MODEL = 'muse-ember-1.1-free';
export const MUSE_EMBER_OPENROUTER_MODEL = 'meta/muse-ember-1.1:free';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const PROVIDER_SLUG = 'google-vertex/global';

export function isMuseEmberModel(model: unknown): boolean {
  return model === MUSE_EMBER_TALK_MODEL;
}

export function getOpenRouterApiKey(): string {
  return (process.env.OPENROUTER_API_KEY || '').trim();
}

function requireOpenRouterKey(): string {
  const key = getOpenRouterApiKey();
  if (!key) {
    throw new Error(
      'OPENROUTER_API_KEY is not configured. Add your OpenRouter key to .env to use Muse Ember.'
    );
  }
  return key;
}

// Talk thinking levels for Ember: Minimal (off) / Low / Medium / High /
// Xhigh / Max. The endpoint requires reasoning ("Reasoning is mandatory ...
// cannot be disabled"), so Minimal is the floor and maps to effort minimal.
export function reasoningForThinkingLevel(level: TalkThinkingLevel): {
  effort: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
} {
  if (level === 'max') return { effort: 'max' };
  if (level === 'xhigh') return { effort: 'xhigh' };
  if (level === 'high') return { effort: 'high' };
  if (level === 'medium') return { effort: 'medium' };
  if (level === 'minimal') return { effort: 'minimal' };
  return { effort: 'low' };
}

type OpenRouterTextPart = { type: 'text'; text: string };
type OpenRouterImagePart = { type: 'image_url'; image_url: { url: string } };
type OpenRouterPart = OpenRouterTextPart | OpenRouterImagePart;
type OpenRouterMessage = { role: string; content: string | OpenRouterPart[] };

function partToOpenRouterPart(part: Part): OpenRouterPart | null {
  if (typeof part.text === 'string' && part.text.length > 0) {
    return { type: 'text', text: part.text };
  }
  const inline = (part as { inlineData?: { mimeType?: string; data?: string } }).inlineData;
  if (inline?.data) {
    const mime = inline.mimeType || 'image/png';
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${inline.data}` } };
  }
  return null;
}

export function convertContentsToOpenRouterMessages(
  contents: Content[],
  systemPrompt?: string
): OpenRouterMessage[] {
  const messages: OpenRouterMessage[] = [];
  if (systemPrompt && systemPrompt.trim()) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  for (const content of contents) {
    const role =
      content.role === 'model' ? 'assistant' : content.role === 'system' ? 'system' : 'user';
    const parts: OpenRouterPart[] = [];
    for (const part of content.parts ?? []) {
      const converted = partToOpenRouterPart(part);
      if (converted) parts.push(converted);
    }
    if (parts.length === 0) continue;
    const allText = parts.every((p) => p.type === 'text');
    messages.push({
      role,
      content: allText ? parts.map((p) => (p as OpenRouterTextPart).text).join('') : parts,
    });
  }
  if (messages.length === 0) {
    messages.push({ role: 'user', content: 'Hello' });
  }
  return messages;
}

export function estimateTokensFromContents(contents: Content[]): number {
  let tokens = 0;
  for (const content of contents) {
    for (const part of content.parts ?? []) {
      if (typeof part.text === 'string') {
        tokens += Math.ceil(part.text.length / 4);
      }
      const inline = (part as { inlineData?: { data?: string } }).inlineData;
      if (inline?.data) {
        tokens += 1024;
      }
    }
  }
  return tokens;
}

async function openRouterError(res: Response): Promise<Error> {
  let detail = `${res.status} ${res.statusText}`;
  try {
    const parsed = (await res.json()) as { error?: { message?: string } };
    if (parsed?.error?.message) detail = String(parsed.error.message);
  } catch {
    // keep status-line detail
  }
  return new Error(`OpenRouter HTTP ${res.status}: ${detail}`);
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

export async function streamOpenRouterChat(params: {
  contents: Content[];
  systemPrompt: string;
  thinkingLevel: TalkThinkingLevel;
  signal: AbortSignal;
  onChunk: (delta: string) => void;
}): Promise<{ fullText: string; usage?: TokenUsageSnapshot }> {
  const apiKey = requireOpenRouterKey();
  assertNotAborted(params.signal);
  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    signal: params.signal,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'Talk Study Tutor',
    },
    body: JSON.stringify({
      model: MUSE_EMBER_OPENROUTER_MODEL,
      messages: convertContentsToOpenRouterMessages(params.contents, params.systemPrompt),
      stream: true,
      stream_options: { include_usage: true },
      provider: { only: [PROVIDER_SLUG], allow_fallbacks: false },
      reasoning: reasoningForThinkingLevel(params.thinkingLevel),
    }),
  });
  if (!res.ok || !res.body) {
    throw await openRouterError(res);
  }

  let fullText = '';
  let usage: TokenUsageSnapshot | undefined;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const handleData = (data: string) => {
    if (data === '[DONE]') return;
    let parsed: {
      choices?: Array<{ delta?: { content?: unknown } }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        completion_tokens_details?: { reasoning_tokens?: number };
      };
      error?: { message?: string };
    };
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (parsed.error?.message) {
      throw new Error(`OpenRouter stream error: ${parsed.error.message}`);
    }
    const delta = parsed.choices?.[0]?.delta?.content;
    let text = '';
    if (typeof delta === 'string') {
      text = delta;
    } else if (Array.isArray(delta)) {
      text = delta
        .map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : ''))
        .join('');
    }
    if (text) {
      fullText += text;
      params.onChunk(text);
    }
    if (parsed.usage) {
      usage = {
        promptTokens: parsed.usage.prompt_tokens ?? 0,
        outputTokens: parsed.usage.completion_tokens ?? 0,
        thinkingTokens: parsed.usage.completion_tokens_details?.reasoning_tokens ?? 0,
        totalTokens: parsed.usage.total_tokens ?? 0,
      };
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    assertNotAborted(params.signal);
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      handleData(line.slice(5).trim());
    }
  }
  if (buffer.trim().startsWith('data:')) {
    handleData(buffer.trim().slice(5).trim());
  }
  return { fullText, usage };
}

async function generateOpenRouterMessages(params: {
  messages: OpenRouterMessage[];
  thinkingLevel?: TalkThinkingLevel;
  jsonMode?: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  const apiKey = requireOpenRouterKey();
  assertNotAborted(params.signal);
  const res = await fetch(OPENROUTER_URL, {
    method: 'POST',
    signal: params.signal,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'Talk Study Tutor',
    },
    body: JSON.stringify({
      model: MUSE_EMBER_OPENROUTER_MODEL,
      messages: params.messages,
      stream: false,
      provider: { only: [PROVIDER_SLUG], allow_fallbacks: false },
      reasoning: reasoningForThinkingLevel(params.thinkingLevel ?? 'high'),
      ...(params.jsonMode ? { response_format: { type: 'json_object' } } : {}),
    }),
  });
  if (!res.ok) {
    throw await openRouterError(res);
  }
  const parsed = (await res.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = parsed.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text?: unknown }).text ?? '') : ''))
      .join('');
  }
  return '';
}

export async function generateOpenRouterText(params: {
  contentsText: string;
  systemPrompt: string;
  thinkingLevel?: TalkThinkingLevel;
  jsonMode?: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  return generateOpenRouterMessages({
    messages: [
      ...(params.systemPrompt.trim() ? [{ role: 'system', content: params.systemPrompt }] : []),
      { role: 'user', content: params.contentsText },
    ],
    thinkingLevel: params.thinkingLevel,
    jsonMode: params.jsonMode,
    signal: params.signal,
  });
}

export async function generateOpenRouterContents(params: {
  contents: Content[];
  systemPrompt: string;
  thinkingLevel?: TalkThinkingLevel;
  jsonMode?: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  return generateOpenRouterMessages({
    messages: convertContentsToOpenRouterMessages(params.contents, params.systemPrompt),
    thinkingLevel: params.thinkingLevel,
    jsonMode: params.jsonMode,
    signal: params.signal,
  });
}

