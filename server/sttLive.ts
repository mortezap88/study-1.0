import type http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  EndSensitivity,
  GoogleGenAI,
  LiveServerMessage,
  Modality,
} from '@google/genai';
import { getGeminiKeysFromEnv, parseGeminiKeyList } from './geminiKeyPool.ts';

export const LANGUAGE_CODE_MAP: Record<string, string[]> = {
  'en-fa': ['en', 'fa'],
  'en-US': ['en-US'],
  'fa-IR': ['fa'],
};

const ALLOWED_VOICES = new Set(['Zephyr', 'Kore', 'Puck', 'Charon', 'Fenrir']);

interface KeyEntry {
  key: string;
  index: number;
  cooldownUntil: number;
  failureCount: number;
}

function resolveAllSttKeys(env: Record<string, string | undefined> = process.env): string[] {
  const pool = [...getGeminiKeysFromEnv(env)];
  const seen = new Set(pool);
  for (let i = 1; i <= 10; i++) {
    for (const k of parseGeminiKeyList(env[`GEMINI_API_KEY_${i}`])) {
      if (!seen.has(k)) {
        seen.add(k);
        pool.push(k);
      }
    }
  }
  return pool;
}

class LiveApiKeyPool {
  private entries: KeyEntry[] = [];
  private cursor = 0;

  private syncFromEnv(): void {
    const latestKeys = resolveAllSttKeys();
    const existingByKey = new Map(this.entries.map((e) => [e.key, e]));
    this.entries = latestKeys.map((key, index) => {
      const prev = existingByKey.get(key);
      return prev
        ? { ...prev, index }
        : { key, index, cooldownUntil: 0, failureCount: 0 };
    });
    if (this.entries.length > 0) {
      this.cursor = this.cursor % this.entries.length;
    } else {
      this.cursor = 0;
    }
  }

  get size(): number {
    this.syncFromEnv();
    return this.entries.length;
  }

  getOrderedEntries(now = Date.now()): KeyEntry[] {
    this.syncFromEnv();
    if (this.entries.length === 0) return [];
    const rotated: KeyEntry[] = [];
    for (let i = 0; i < this.entries.length; i++) {
      rotated.push(this.entries[(this.cursor + i) % this.entries.length]);
    }
    const healthy = rotated.filter((e) => e.cooldownUntil <= now);
    const cooling = rotated
      .filter((e) => e.cooldownUntil > now)
      .sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    return [...healthy, ...cooling];
  }

  getCurrentKey(now = Date.now()): KeyEntry | null {
    return this.getOrderedEntries(now)[0] ?? null;
  }

  markSuccess(key: string): void {
    const entry = this.entries.find((e) => e.key === key);
    if (!entry) return;
    entry.cooldownUntil = 0;
    entry.failureCount = 0;
    this.cursor = entry.index;
  }

  markFailure(key: string, cooldownMs = 60_000, now = Date.now()): KeyEntry | null {
    const entry = this.entries.find((e) => e.key === key);
    if (entry) {
      entry.failureCount += 1;
      entry.cooldownUntil = now + cooldownMs;
      if (this.entries.length > 1) {
        this.cursor = (entry.index + 1) % this.entries.length;
      }
    }
    return this.getCurrentKey(now);
  }
}

export function getCooldownForError(err: unknown): number {
  const status =
    err && typeof err === 'object' && typeof (err as { status?: number }).status === 'number'
      ? (err as { status: number }).status
      : 500;
  const msg =
    err && typeof err === 'object' && typeof (err as { message?: string }).message === 'string'
      ? (err as { message: string }).message.toLowerCase()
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

export function extractErrorMessage(err: unknown): { status: number; message: string } {
  if (err && typeof err === 'object') {
    const anyErr = err as { status?: number; message?: string };
    const status = typeof anyErr.status === 'number' ? anyErr.status : 500;
    const message = anyErr.message || 'Upstream Gemini API error';
    return { status, message };
  }
  return { status: 500, message: 'Unexpected server error' };
}

export const liveKeyPool = new LiveApiKeyPool();
const v1betaClientCache = new Map<string, GoogleGenAI>();

export function getV1BetaClientForKey(apiKey: string): GoogleGenAI {
  const cached = v1betaClientCache.get(apiKey);
  if (cached) return cached;
  const client = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
  v1betaClientCache.set(apiKey, client);
  return client;
}

/**
 * Checks whether a base64 PCM16 frame contains audible speech energy above quiet room noise.
 */
function hasSpeechEnergy(base64Pcm: string): boolean {
  try {
    const buf = Buffer.from(base64Pcm, 'base64');
    const samples = Math.floor(buf.length / 2);
    if (samples === 0) return false;
    let sumSq = 0;
    let count = 0;
    for (let i = 0; i < samples; i += 4) {
      const s = buf.readInt16LE(i * 2) / 32768;
      sumSq += s * s;
      count += 1;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, count));
    return rms > 0.015;
  } catch {
    return false;
  }
}

export async function generateSpeechTtsStream(params: {
  text: string;
  voiceName?: string;
}): Promise<AsyncIterable<{ candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }> }>> {
  const ordered = liveKeyPool.getOrderedEntries();
  if (ordered.length === 0) {
    throw Object.assign(new Error('GEMINI_API_KEY is not configured on the server.'), {
      status: 500,
    });
  }

  const selectedVoice =
    params.voiceName && ALLOWED_VOICES.has(params.voiceName) ? params.voiceName : 'Zephyr';

  let lastErr: unknown;
  for (const entry of ordered) {
    try {
      const v1betaAi = getV1BetaClientForKey(entry.key);
      const stream = await v1betaAi.models.generateContentStream({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: params.text.trim(),
                // speechMetadata is supported by Gemini TTS models
                speechMetadata: {
                  style: 'Warm, natural, articulate spoken conversation',
                },
              } as Record<string, unknown>,
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: selectedVoice },
            },
          },
        },
      });
      liveKeyPool.markSuccess(entry.key);
      return stream;
    } catch (err) {
      lastErr = err;
      liveKeyPool.markFailure(entry.key, getCooldownForError(err));
    }
  }
  throw lastErr;
}

export function attachLiveSttWebSocket(httpServer: http.Server): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (request, socket, head) => {
    const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (reqUrl.pathname === '/ws/stt') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else if (reqUrl.pathname !== '/api/live-transcribe') {
      socket.destroy();
    }
  });

  wss.on('connection', (clientWs: WebSocket, request: http.IncomingMessage) => {
    if (liveKeyPool.size === 0) {
      clientWs.send(
        JSON.stringify({ type: 'error', message: 'GEMINI_API_KEY is not configured.' })
      );
      clientWs.close();
      return;
    }

    const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const langKey = reqUrl.searchParams.get('lang') || 'en-fa';
    const languageCodes = LANGUAGE_CODE_MAP[langKey] ?? LANGUAGE_CODE_MAP['en-fa'];
    const modelParam = reqUrl.searchParams.get('model');
    const liveModel =
      modelParam === 'gemini-transcribe-live-1' || modelParam === 'gemini-3.5-transcribe-live'
        ? modelParam
        : 'gemini-transcribe-live-1';

    type LiveSession = Awaited<ReturnType<GoogleGenAI['live']['connect']>>;

    let liveSession: LiveSession | null = null;
    let activeKey: string | null = null;
    let connecting = false;
    let clientClosed = false;
    let reconnectAttempts = 0;
    let sessionGeneration = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let lastUpstreamActivityAt = Date.now();
    let activeSpeechFramesSinceMsg = 0;
    const pendingAudioFrames: string[] = [];
    let sentBuffer: Array<{ idx: number; data: string; ts: number }> = [];
    let nextIdx = 0;
    let lastConsumedIdx = -1;
    let disconnectAt = 0;
    let resumeHandle: string | null = null;
    let resumeKey: string | null = null;

    const safeSend = (payload: Record<string, unknown>) => {
      if (clientClosed || clientWs.readyState !== WebSocket.OPEN) return;
      try {
        clientWs.send(JSON.stringify(payload));
      } catch {
        // Ignore send errors on closing socket
      }
    };

    const closeUpstream = (session: LiveSession | null) => {
      if (!session) return;
      try {
        session.close();
      } catch {
        // Ignore close errors
      }
    };

    const sendTracked = (session: LiveSession, frame: string) => {
      session.sendRealtimeInput({
        audio: { data: frame, mimeType: 'audio/pcm;rate=16000' },
      });
      const now = Date.now();
      sentBuffer.push({ idx: nextIdx, data: frame, ts: now });
      nextIdx += 1;
      while (sentBuffer.length > 0 && sentBuffer[0].ts < now - 60_000) {
        sentBuffer.shift();
      }
      if (sentBuffer.length > 3000) {
        sentBuffer.splice(0, sentBuffer.length - 3000);
      }
    };

    const scheduleReconnect = (delayMs?: number) => {
      if (clientClosed || reconnectTimer) return;
      const backoff = delayMs ?? Math.min(3000, 200 * Math.pow(2, reconnectAttempts));
      reconnectAttempts += 1;
      safeSend({ type: 'reconnecting' });
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void openUpstreamSession(resumeHandle ? resumeKey : null);
      }, backoff);
    };

    const rotateKeyAndReconnect = (failedKey: string | null, err?: unknown) => {
      if (clientClosed) return;
      disconnectAt = Date.now();
      if (failedKey) {
        const cooldown = err ? getCooldownForError(err) : 20_000;
        liveKeyPool.markFailure(failedKey, cooldown);
        if (cooldown >= 60_000) {
          // Auth/quota failure: this key's resume handle is unusable.
          resumeHandle = null;
          resumeKey = null;
        }
      }
      scheduleReconnect(100);
    };

    const openUpstreamSession = async (preferredKey?: string | null) => {
      if (clientClosed || connecting) return;
      let selectedKey: string;
      if (resumeHandle && preferredKey) {
        selectedKey = preferredKey;
      } else {
        const keyEntry = liveKeyPool.getCurrentKey();
        if (!keyEntry) {
          safeSend({ type: 'error', message: 'No Gemini API keys available.' });
          return;
        }
        selectedKey = keyEntry.key;
      }

      connecting = true;
      const myGeneration = ++sessionGeneration;
      const v1betaAi = getV1BetaClientForKey(selectedKey);

      let resolvedSession: LiveSession | null = null;
      let closedBeforeResolve = false;

      try {
        const session = await v1betaAi.live.connect({
          model: liveModel,
          config: {
            responseModalities: [Modality.TEXT],
            inputAudioTranscription: {
              languageCodes,
            },
            sessionResumption: {
              handle: resumeHandle ?? undefined,
            },
            realtimeInputConfig: {
              automaticActivityDetection: {
                endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW,
                silenceDurationMs: 2000,
              },
            },
          },
          callbacks: {
            onopen: () => {
              if (clientClosed || myGeneration !== sessionGeneration) return;
              reconnectAttempts = 0;
              lastUpstreamActivityAt = Date.now();
              activeSpeechFramesSinceMsg = 0;
              liveKeyPool.markSuccess(selectedKey);
              safeSend({ type: 'ready' });
            },
            onmessage: (message: LiveServerMessage) => {
              if (clientClosed || myGeneration !== sessionGeneration) return;
              lastUpstreamActivityAt = Date.now();
              activeSpeechFramesSinceMsg = 0;
              liveKeyPool.markSuccess(selectedKey);
              const resume = message.sessionResumptionUpdate;
              if (resume) {
                if (resume.resumable && resume.newHandle) {
                  resumeHandle = resume.newHandle;
                  resumeKey = activeKey ?? selectedKey;
                } else if (resume.resumable === false) {
                  resumeHandle = null;
                  resumeKey = null;
                }
                if (resume.lastConsumedClientMessageIndex !== undefined) {
                  const consumed = Number(resume.lastConsumedClientMessageIndex);
                  if (Number.isFinite(consumed)) {
                    lastConsumedIdx = consumed;
                    sentBuffer = sentBuffer.filter((entry) => entry.idx > lastConsumedIdx);
                  }
                }
              }
              const content = message.serverContent as
                | {
                    interimInputTranscription?: { text?: string };
                    inputTranscription?: { text?: string };
                  }
                | undefined;
              if (content?.interimInputTranscription?.text) {
                safeSend({
                  type: 'interim',
                  text: content.interimInputTranscription.text,
                });
              }
              if (content?.inputTranscription?.text) {
                safeSend({
                  type: 'final',
                  text: content.inputTranscription.text,
                });
              }
              if (message.goAway && !clientClosed) {
                disconnectAt = Date.now();
                resumeKey = activeKey ?? resumeKey;
                const current = liveSession;
                liveSession = null;
                activeKey = null;
                closeUpstream(current);
                scheduleReconnect(50);
              }
            },
            onerror: (err: unknown) => {
              if (clientClosed || myGeneration !== sessionGeneration) return;
              const { message } = extractErrorMessage(err);
              if (reconnectAttempts >= Math.max(3, liveKeyPool.size * 2)) {
                safeSend({ type: 'error', message });
              }
              closedBeforeResolve = true;
              if (liveSession === resolvedSession) {
                liveSession = null;
                activeKey = null;
              }
              rotateKeyAndReconnect(selectedKey, err);
            },
            onclose: () => {
              if (clientClosed || myGeneration !== sessionGeneration) return;
              closedBeforeResolve = true;
              if (liveSession === resolvedSession) {
                liveSession = null;
                activeKey = null;
              }
              rotateKeyAndReconnect(selectedKey);
            },
          },
        });

        resolvedSession = session;

        if (clientClosed || myGeneration !== sessionGeneration || closedBeforeResolve) {
          closeUpstream(session);
          return;
        }

        if (liveSession && liveSession !== session) {
          closeUpstream(liveSession);
        }

        liveSession = session;
        activeKey = selectedKey;
        reconnectAttempts = 0;
        lastUpstreamActivityAt = Date.now();

        const replayCutoff = disconnectAt > 0 ? disconnectAt - 8_000 : 0;
        const replay = sentBuffer
          .filter((entry) => entry.idx > lastConsumedIdx && entry.ts >= replayCutoff)
          .map((entry) => entry.data);
        sentBuffer = [];
        nextIdx = 0;
        lastConsumedIdx = -1;
        const toSend = [...replay, ...pendingAudioFrames.splice(0)];
        for (const frame of toSend) {
          if (liveSession !== session || clientClosed) break;
          try {
            sendTracked(session, frame);
          } catch (sendErr) {
            pendingAudioFrames.unshift(frame);
            liveSession = null;
            activeKey = null;
            closeUpstream(session);
            rotateKeyAndReconnect(selectedKey, sendErr);
            break;
          }
        }
      } catch (err) {
        const { message } = extractErrorMessage(err);
        if (reconnectAttempts >= Math.max(3, liveKeyPool.size * 2)) {
          safeSend({ type: 'error', message });
        }
        if (!clientClosed && myGeneration === sessionGeneration) {
          rotateKeyAndReconnect(selectedKey, err);
        }
      } finally {
        connecting = false;
      }
    };

    void openUpstreamSession();

    const heartbeat = setInterval(() => {
      if (clientClosed) return;
      if (clientWs.readyState === WebSocket.OPEN) {
        try {
          clientWs.ping();
        } catch {
          // Ignore ping failure
        }
      }

      if (
        liveSession &&
        !connecting &&
        activeSpeechFramesSinceMsg >= 45 &&
        Date.now() - lastUpstreamActivityAt > 12_000
      ) {
        const stalledSession = liveSession;
        const stalledKey = activeKey;
        liveSession = null;
        activeKey = null;
        activeSpeechFramesSinceMsg = 0;
        closeUpstream(stalledSession);
        rotateKeyAndReconnect(stalledKey, new Error('Live transcription stream stalled'));
      }
    }, 10_000);

    clientWs.on('message', (raw) => {
      if (clientClosed) return;
      try {
        const msg = JSON.parse(raw.toString()) as { type?: string; data?: string };
        if (msg.type === 'audio' && typeof msg.data === 'string') {
          if (hasSpeechEnergy(msg.data)) {
            activeSpeechFramesSinceMsg += 1;
          }
          if (liveSession) {
            try {
              sendTracked(liveSession, msg.data);
            } catch (sendErr) {
              const broken = liveSession;
              const brokenKey = activeKey;
              liveSession = null;
              activeKey = null;
              closeUpstream(broken);
              if (pendingAudioFrames.length < 600) {
                pendingAudioFrames.push(msg.data);
              }
              rotateKeyAndReconnect(brokenKey, sendErr);
            }
          } else {
            if (pendingAudioFrames.length < 600) {
              pendingAudioFrames.push(msg.data);
            }
            if (!connecting && !reconnectTimer) {
              scheduleReconnect(50);
            }
          }
        }
      } catch {
        // Ignore malformed frames
      }
    });

    clientWs.on('close', () => {
      clientClosed = true;
      sessionGeneration += 1;
      clearInterval(heartbeat);
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const current = liveSession;
      liveSession = null;
      activeKey = null;
      closeUpstream(current);
    });
  });

  return wss;
}
