const PLACEHOLDER_KEYS = new Set(['MY_GEMINI_API_KEY', 'YOUR_GEMINI_API_KEY', '']);

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError';
}

/**
 * Parses a delimited string of API keys (comma, newline, semicolon, or whitespace-separated,
 * optionally prefixed with list indices like "1- ..."), trims quotes, and deduplicates
 * while preserving original priority order.
 */
export function parseGeminiKeyList(raw: string | undefined): string[] {
  if (!raw || typeof raw !== 'string') return [];

  const seen = new Set<string>();
  const keys: string[] = [];

  const tokens = raw
    .split(/[\n,;]+|\s+/)
    .map((part) => part.replace(/^["'`]+|["'`]+$/g, '').trim())
    .filter(Boolean);

  for (const token of tokens) {
    // Skip list ordinal markers such as "1-" or "2." if someone pasted a numbered list
    if (/^\d+[-.):]$/.test(token)) continue;
    const cleaned = token.replace(/^\d+[-.):]\s*/, '').trim();
    if (!cleaned || PLACEHOLDER_KEYS.has(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    keys.push(cleaned);
  }

  return keys;
}

/**
 * Resolves the ordered, deduplicated Gemini API key pool from environment variables.
 * Prioritizes `GEMINI_API_KEYS` in declared order, then appends `GEMINI_API_KEY` as a backup
 * if it is set, non-placeholder, and not already in the pool.
 */
export function getGeminiKeysFromEnv(
  env: Record<string, string | undefined> = process.env
): string[] {
  const seen = new Set<string>();
  const pool: string[] = [];

  for (const key of parseGeminiKeyList(env.GEMINI_API_KEYS)) {
    if (!seen.has(key)) {
      seen.add(key);
      pool.push(key);
    }
  }

  for (const key of parseGeminiKeyList(env.GEMINI_API_KEY)) {
    if (!seen.has(key)) {
      seen.add(key);
      pool.push(key);
    }
  }

  return pool;
}

export interface KeyFailoverAttemptContext {
  keyIndex: number;
  attemptInSweep: number;
  keyCount: number;
}

export interface KeyFailoverOptions {
  signal?: AbortSignal;
  /**
   * Optional gate for mid-stream failures where chunks were already emitted to the caller;
   * defaults to true so any pre-commit / non-abort error fails over to the next key.
   */
  shouldFailoverError?: (err: unknown) => boolean;
  /**
   * Optional backoff delays (ms) for extra full-pool retry sweeps when ALL keys fail
   * with a retryable error matched by `isSweepRetryableError`.
   */
  sweepRetryDelaysMs?: number[];
  isSweepRetryableError?: (err: unknown) => boolean;
  waitFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

async function defaultWaitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface KeyCooldownState {
  cooldownUntil: number;
  failureCount: number;
}

/** Cooldown tiers mirroring the live-STT pool: auth-dead keys park longest. */
function cooldownMsForError(err: unknown): number {
  const status =
    err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number'
      ? ((err as { status: number }).status as number)
      : 500;
  const msg =
    err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
      ? ((err as { message: string }).message as string).toLowerCase()
      : '';
  if (
    status === 401 ||
    status === 403 ||
    msg.includes('api_key_invalid') ||
    msg.includes('permission_denied')
  ) {
    return 5 * 60_000;
  }
  if (
    status === 429 ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('rate')
  ) {
    return 60_000;
  }
  return 15_000;
}

export class GeminiKeyPool {
  private readonly getKeysFn: () => string[];
  private activeIndex = 0;
  private readonly cooldowns = new Map<string, KeyCooldownState>();

  constructor(getKeysFn: () => string[] = () => getGeminiKeysFromEnv()) {
    this.getKeysFn = getKeysFn;
  }

  getKeys(): string[] {
    return this.getKeysFn();
  }

  private stateFor(key: string): KeyCooldownState {
    let state = this.cooldowns.get(key);
    if (!state) {
      state = { cooldownUntil: 0, failureCount: 0 };
      this.cooldowns.set(key, state);
    }
    return state;
  }

  /**
   * Rotation order for selection: healthy keys first (starting at the pinned
   * cursor), then cooling keys soonest-expiry first. Expiry is evaluated
   * lazily against the clock — a parked key rejoins automatically once its
   * countdown passes. If every key is cooling, the soonest to expire leads.
   */
  private orderedKeys(now = Date.now()): string[] {
    const keys = this.getKeys();
    if (keys.length === 0) return [];
    const start = ((this.activeIndex % keys.length) + keys.length) % keys.length;
    const rotated = keys.map((_, i) => keys[(start + i) % keys.length]);
    const healthy = rotated.filter((k) => (this.cooldowns.get(k)?.cooldownUntil ?? 0) <= now);
    const cooling = rotated
      .filter((k) => (this.cooldowns.get(k)?.cooldownUntil ?? 0) > now)
      .sort(
        (a, b) =>
          (this.cooldowns.get(a)?.cooldownUntil ?? 0) - (this.cooldowns.get(b)?.cooldownUntil ?? 0)
      );
    return [...healthy, ...cooling];
  }

  getActiveKey(): string {
    return this.orderedKeys()[0] ?? '';
  }

  resetCursor(): void {
    this.activeIndex = 0;
  }

  private markSuccess(key: string): void {
    const state = this.stateFor(key);
    state.cooldownUntil = 0;
    state.failureCount = 0;
  }

  private markFailure(key: string, err: unknown): void {
    const state = this.stateFor(key);
    state.failureCount += 1;
    state.cooldownUntil = Date.now() + cooldownMsForError(err);
  }

  /**
   * Executes `operation` against the current active key and, if it fails for any non-abort
   * reason (rate limits, invalid/revoked key, quota, network, server errors, etc.), advances
   * sequentially through every remaining key in the pool before failing. Failed keys are
   * parked on a cooldown countdown (auth 5min / quota 60s / other 15s) and skipped while
   * any healthy key remains; success pins the cursor to the working key.
   */
  async execute<T>(
    operation: (apiKey: string, ctx: KeyFailoverAttemptContext) => Promise<T>,
    options: KeyFailoverOptions = {}
  ): Promise<T> {
    const keys = this.getKeys();
    if (keys.length === 0) {
      throw new Error('GEMINI_API_KEY is not configured. Check Settings > Secrets.');
    }
    const keyIndexOf = new Map(keys.map((k, i) => [k, i]));

    const sweepDelays = Array.isArray(options.sweepRetryDelaysMs)
      ? options.sweepRetryDelaysMs
      : [];
    const waitFn = options.waitFn || defaultWaitWithAbort;
    let lastError: unknown;

    for (let sweep = 0; sweep <= sweepDelays.length; sweep++) {
      const now = Date.now();
      // Healthy keys first (cursor-rotated), then cooling keys by soonest
      // expiry — every key still gets its chance within the sweep, but
      // parked keys are only reached when healthy ones have failed.
      const candidates = this.orderedKeys(now);
      let allSweepRetryable = candidates.length > 0;

      for (let attempt = 0; attempt < candidates.length; attempt++) {
        if (options.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        const apiKey = candidates[attempt];
        const keyIndex = keyIndexOf.get(apiKey) ?? 0;

        try {
          const result = await operation(apiKey, {
            keyIndex,
            attemptInSweep: attempt + 1,
            keyCount: keys.length,
          });
          // Pin the active cursor to the key that succeeded so subsequent calls start healthy
          this.activeIndex = keyIndex;
          this.markSuccess(apiKey);
          return result;
        } catch (err) {
          lastError = err;

          if (isAbortLikeError(err, options.signal)) {
            throw err;
          }

          if (options.shouldFailoverError && !options.shouldFailoverError(err)) {
            throw err;
          }

          // Park this key on its cooldown countdown and advance past it.
          this.markFailure(apiKey, err);
          this.activeIndex = (keyIndex + 1) % keys.length;

          if (!options.isSweepRetryableError || !options.isSweepRetryableError(err)) {
            allSweepRetryable = false;
          }
        }
      }

      if (sweep < sweepDelays.length && allSweepRetryable) {
        await waitFn(sweepDelays[sweep], options.signal);
        continue;
      }

      break;
    }

    throw lastError;
  }
}
