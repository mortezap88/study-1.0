import type http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { Modality, type LiveServerMessage } from '@google/genai';
import {
  LANGUAGE_CODE_MAP,
  extractErrorMessage,
  getCooldownForError,
  getV1BetaClientForKey,
  liveKeyPool,
} from './sttLive.ts';

const LIVE_TRANSCRIBE_PATH = '/api/live-transcribe';
const LIVE_TRANSCRIBE_MODEL = 'gemini-transcribe-live-1';
const MAX_AUDIO_BASE64_BYTES = 256 * 1024;
const MAX_PENDING_CHUNKS = 600;
const MAX_SENT_BUFFER = 3000;
const MAX_RECONNECT_ATTEMPTS = 8;
const RECONNECT_BASE_DELAY_MS = 250;
const RECONNECT_MAX_DELAY_MS = 5_000;
const CLIENT_PING_INTERVAL_MS = 15_000;
const TRAILING_SILENCE_CHUNK_B64 = Buffer.alloc(1600 * 2).toString('base64'); // 100ms @ 16kHz 16-bit mono

interface TranscriptServerContent {
  interimInputTranscription?: { text?: string };
  inputTranscription?: { text?: string };
  turnComplete?: boolean;
  generationComplete?: boolean;
  modelTurn?: { parts?: Array<{ text?: string }> };
}

interface ClientAudioPayload {
  type?: string;
  data?: unknown;
}

interface LiveSessionHandle {
  sendRealtimeInput: (input: {
    audio?: { data: string; mimeType: string };
    audioStreamEnd?: boolean;
  }) => void;
  close: () => void;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function formatGeminiError(raw: unknown): string {
  const message = extractErrorMessage(raw).message;
  return message.length > 220 ? `${message.slice(0, 217)}...` : message;
}

function parseLanguageCodes(requestUrl: string | undefined): string[] {
  try {
    const lang = new URL(requestUrl ?? '', 'http://localhost').searchParams.get('lang') || 'en-fa';
    return LANGUAGE_CODE_MAP[lang] ?? LANGUAGE_CODE_MAP['en-fa'];
  } catch {
    return LANGUAGE_CODE_MAP['en-fa'];
  }
}

const LIVE_MODEL_WHITELIST = new Set(['gemini-transcribe-live-1', 'gemini-3.5-transcribe-live']);

function parseLiveModel(requestUrl: string | undefined): string {
  try {
    const model = new URL(requestUrl ?? '', 'http://localhost').searchParams.get('model');
    return model && LIVE_MODEL_WHITELIST.has(model) ? model : LIVE_TRANSCRIBE_MODEL;
  } catch {
    return LIVE_TRANSCRIBE_MODEL;
  }
}

function parseGoAwaySeconds(timeLeft: string | undefined): number {
  if (!timeLeft) return 30;
  const match = timeLeft.match(/([\d.]+)\s*s/);
  const seconds = match ? Number(match[1]) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 30;
}

/**
 * mic-test live transcription bridge (ported): per-connection Gemini Live
 * session streaming interim/transcript/done messages, sharing Talk's STT
 * key pool with /ws/stt.
 *
 * Robustness: upstream sessions are transparently resumed. The bridge
 * enables session resumption, tracks the latest handle and which client
 * audio the server has consumed, and on `goAway`/unexpected close it
 * reconnects (resuming when possible, rotating keys on errors) while
 * buffering live audio — the browser socket never drops mid-hold unless
 * every reconnect attempt fails.
 */
export function attachLiveTranscribeBridge(server: http.Server): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_AUDIO_BASE64_BYTES * 2 });

  server.on('upgrade', (request, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(request.url ?? '', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== LIVE_TRANSCRIBE_PATH) {
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', (clientWs, request) => {
    const languageCodes = parseLanguageCodes(request.url);
    const liveModel = parseLiveModel(request.url);
    const queuedAudio: string[] = [];
    let sentBuffer: Array<{ idx: number; data: string; ts: number }> = [];
    let nextIdx = 0;
    let lastConsumedIdx = -1;
    let disconnectAt = 0;
    let resumeHandle: string | null = null;
    let pendingStreamEnd = false;
    let sawNativeTranscription = false;
    let clientClosed = false;
    let sessionRef: LiveSessionHandle | null = null;
    let sessionKey: string | null = null;
    let connecting = false;
    let sessionOpen = false;
    let generation = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempts = 0;
    let readySent = false;
    let fatalSent = false;
    let clientAlive = true;

    const clearReconnectTimer = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const closeUpstreamSession = () => {
      const active = sessionRef;
      sessionRef = null;
      sessionOpen = false;
      if (!active) return;
      try {
        active.close();
      } catch {
        // Ignore close races during teardown.
      }
    };

    const sendTrackedAudio = (session: LiveSessionHandle, base64Pcm: string) => {
      session.sendRealtimeInput({
        audio: { data: base64Pcm, mimeType: 'audio/pcm;rate=16000' },
      });
      const now = Date.now();
      sentBuffer.push({ idx: nextIdx, data: base64Pcm, ts: now });
      nextIdx += 1;
      while (sentBuffer.length > 0 && sentBuffer[0].ts < now - 60_000) {
        sentBuffer.shift();
      }
      if (sentBuffer.length > MAX_SENT_BUFFER) {
        sentBuffer.splice(0, sentBuffer.length - MAX_SENT_BUFFER);
      }
    };

    const sendStreamEnd = (session: LiveSessionHandle) => {
      try {
        for (let i = 0; i < 8; i++) {
          sendTrackedAudio(session, TRAILING_SILENCE_CHUNK_B64);
        }
        session.sendRealtimeInput({ audioStreamEnd: true });
      } catch {
        // Ignore flush failures if upstream already closed.
      }
    };

    const flushReplayAndQueue = (session: LiveSessionHandle) => {
      // Without transparent consumed-index updates the server never tells us
      // where its resume snapshot ended, so replay only the last few seconds
      // sent before the disconnect — enough to cover snapshot lag without
      // duplicating minutes of already-consumed audio.
      const cutoff = disconnectAt > 0 ? disconnectAt - 8_000 : 0;
      const replay = sentBuffer
        .filter((entry) => entry.idx > lastConsumedIdx && entry.ts >= cutoff)
        .map((e) => e.data);
      sentBuffer = [];
      nextIdx = 0;
      lastConsumedIdx = -1;
      const toSend = [...replay, ...queuedAudio];
      queuedAudio.length = 0;
      for (const chunk of toSend) {
        sendTrackedAudio(session, chunk);
      }
    };

    const failFatal = (message: string) => {
      if (fatalSent) return;
      fatalSent = true;
      sendJson(clientWs, { type: 'error', message });
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.close(1011, 'Live transcription failed');
      }
    };

    const scheduleReconnect = (delayMs: number) => {
      if (clientClosed || reconnectTimer) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectUpstream();
      }, delayMs);
    };

    const handleUpstreamFailure = (err?: unknown) => {
      if (clientClosed) return;
      disconnectAt = Date.now();
      connecting = false;
      sessionOpen = false;
      closeUpstreamSession();
      reconnectAttempts += 1;
      if (reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
        failFatal(err ? formatGeminiError(err) : 'Live transcription disconnected.');
        return;
      }
      // Auth/quota failures mean this key (and its resume handle) is unusable:
      // drop the handle so the next attempt rotates to a healthy key.
      if (err && sessionKey) {
        const cooldown = getCooldownForError(err);
        liveKeyPool.markFailure(sessionKey, cooldown);
        if (cooldown >= 60_000) {
          resumeHandle = null;
          sessionKey = null;
        }
      }
      const delay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** (reconnectAttempts - 1));
      console.log(
        `[live-transcribe] upstream lost, reconnect attempt ${reconnectAttempts} in ${delay}ms (resume=${resumeHandle ? 'yes' : 'no'})${err ? ` err=${formatGeminiError(err)}` : ''}`
      );
      scheduleReconnect(delay);
    };

    const connectUpstream = () => {
      if (clientClosed || connecting) return;

      let selectedKey: string;
      if (resumeHandle && sessionKey) {
        selectedKey = sessionKey;
      } else {
        const keyEntry = liveKeyPool.getCurrentKey();
        if (!keyEntry) {
          failFatal('No Gemini API keys available.');
          return;
        }
        selectedKey = keyEntry.key;
        sessionKey = selectedKey;
      }

      connecting = true;
      sessionOpen = false;
      const myGeneration = ++generation;
      const isCurrent = () => !clientClosed && myGeneration === generation;
      let resolvedSession: LiveSessionHandle | null = null;
      let closedBeforeResolve = false;

      const connectTimeout = setTimeout(() => {
        if (isCurrent() && connecting) {
          handleUpstreamFailure(new Error('Live transcription connect timed out.'));
        }
      }, 15_000);

      const v1betaAi = getV1BetaClientForKey(selectedKey);
      v1betaAi.live
        .connect({
          model: liveModel,
          config: {
            responseModalities: [Modality.TEXT],
            inputAudioTranscription: { languageCodes },
            sessionResumption: {
              handle: resumeHandle ?? undefined,
            },
          },
          callbacks: {
            onopen: () => {
              if (!isCurrent()) return;
              clearTimeout(connectTimeout);
              connecting = false;
              sessionOpen = true;
              reconnectAttempts = 0;
              liveKeyPool.markSuccess(selectedKey);
              if (!readySent) {
                readySent = true;
                console.log(`[live-transcribe] session model=${liveModel} lang=${languageCodes.join(',')}`);
                sendJson(clientWs, { type: 'ready' });
              }
              if (resolvedSession) {
                try {
                  flushReplayAndQueue(resolvedSession);
                } catch (err) {
                  handleUpstreamFailure(err);
                  return;
                }
                if (pendingStreamEnd) {
                  pendingStreamEnd = false;
                  sendStreamEnd(resolvedSession);
                }
              }
            },
            onmessage: (message: LiveServerMessage) => {
              if (!isCurrent()) return;
              liveKeyPool.markSuccess(selectedKey);

              const resume = message.sessionResumptionUpdate;
              if (resume) {
                if (resume.resumable && resume.newHandle) {
                  resumeHandle = resume.newHandle;
                } else if (resume.resumable === false) {
                  resumeHandle = null;
                }
                if (resume.lastConsumedClientMessageIndex !== undefined) {
                  const consumed = Number(resume.lastConsumedClientMessageIndex);
                  if (Number.isFinite(consumed)) {
                    lastConsumedIdx = consumed;
                    sentBuffer = sentBuffer.filter((entry) => entry.idx > lastConsumedIdx);
                  }
                }
              }

              if (message.goAway) {
                disconnectAt = Date.now();
                const seconds = parseGoAwaySeconds(message.goAway.timeLeft);
                const delay = Math.max(0, Math.min(60_000, seconds * 1000 - 5_000));
                console.log(`[live-transcribe] goAway received (timeLeft=${seconds}s), rotating session in ${delay}ms`);
                sessionRef = null;
                sessionOpen = false;
                generation += 1; // invalidate this session's callbacks
                const stale = resolvedSession;
                setTimeout(() => {
                  try {
                    stale?.close();
                  } catch {
                    // Ignore close races.
                  }
                }, Math.min(delay, 250));
                scheduleReconnect(delay);
                return;
              }

              const content = message.serverContent as TranscriptServerContent | undefined;
              if (!content) return;

              const interimText = content.interimInputTranscription?.text;
              const finalText = content.inputTranscription?.text;

              if (typeof interimText === 'string' && interimText.length > 0) {
                sawNativeTranscription = true;
                sendJson(clientWs, { type: 'interim', text: interimText });
              }

              if (typeof finalText === 'string' && finalText.length > 0) {
                sawNativeTranscription = true;
                sendJson(clientWs, { type: 'transcript', text: finalText });
              } else if (!interimText && !sawNativeTranscription && Array.isArray(content.modelTurn?.parts)) {
                const fallbackText = content.modelTurn.parts
                  .map((part) => (typeof part.text === 'string' ? part.text : ''))
                  .join('');
                if (fallbackText.length > 0) {
                  sendJson(clientWs, { type: 'transcript', text: fallbackText });
                }
              }

              if (content.generationComplete || content.turnComplete) {
                sendJson(clientWs, { type: 'done' });
              }
            },
            onerror: (event: unknown) => {
              if (!isCurrent()) return;
              clearTimeout(connectTimeout);
              closedBeforeResolve = true;
              const detail =
                typeof event === 'object' && event !== null && 'message' in event
                  ? (event as { message?: unknown }).message
                  : event;
              handleUpstreamFailure(detail);
            },
            onclose: (event: unknown) => {
              if (!isCurrent()) return;
              clearTimeout(connectTimeout);
              closedBeforeResolve = true;
              const closeInfo =
                typeof event === 'object' && event !== null
                  ? (event as { code?: number; reason?: string })
                  : {};
              // Clean session-limit closes resume silently; abnormal closes
              // go through the same backoff/rotation path as errors.
              if (closeInfo.code && closeInfo.code !== 1000 && closeInfo.code !== 1005) {
                handleUpstreamFailure(new Error(closeInfo.reason || `Live transcription closed (code ${closeInfo.code}).`));
              } else {
                handleUpstreamFailure();
              }
            },
          },
        })
        .then((session: LiveSessionHandle) => {
          resolvedSession = session;
          if (!isCurrent() || closedBeforeResolve) {
            try {
              session.close();
            } catch {
              // Ignore close errors.
            }
            return;
          }
          sessionRef = session;
          if (sessionOpen) {
            // onopen fired before the promise resolved: flush now.
            try {
              flushReplayAndQueue(session);
            } catch (err) {
              handleUpstreamFailure(err);
              return;
            }
            if (pendingStreamEnd) {
              pendingStreamEnd = false;
              sendStreamEnd(session);
            }
          }
        })
        .catch((err: unknown) => {
          if (!isCurrent()) return;
          clearTimeout(connectTimeout);
          handleUpstreamFailure(err);
        });
    };

    const forwardChunk = (base64Pcm: string) => {
      if (sessionRef && sessionOpen) {
        try {
          sendTrackedAudio(sessionRef, base64Pcm);
        } catch (err) {
          queuedAudio.unshift(base64Pcm);
          handleUpstreamFailure(err);
        }
      } else {
        if (queuedAudio.length >= MAX_PENDING_CHUNKS) {
          queuedAudio.shift();
        }
        queuedAudio.push(base64Pcm);
      }
    };

    const heartbeat = setInterval(() => {
      if (clientClosed) return;
      if (!clientAlive) {
        try {
          clientWs.terminate();
        } catch {
          // Ignore terminate races.
        }
        return;
      }
      clientAlive = false;
      try {
        clientWs.ping();
      } catch {
        // Ignore ping failures; the pong check above terminates zombies.
      }
    }, CLIENT_PING_INTERVAL_MS);

    clientWs.on('pong', () => {
      clientAlive = true;
    });

    clientWs.on('message', (raw) => {
      let parsed: ClientAudioPayload;
      try {
        parsed = JSON.parse(raw.toString()) as ClientAudioPayload;
      } catch {
        return;
      }

      if (parsed.type === 'audio' && typeof parsed.data === 'string') {
        if (parsed.data.length === 0 || parsed.data.length > MAX_AUDIO_BASE64_BYTES) {
          return;
        }
        forwardChunk(parsed.data);
        return;
      }

      if (parsed.type === 'audioStreamEnd') {
        if (sessionRef && sessionOpen) {
          sendStreamEnd(sessionRef);
        } else {
          pendingStreamEnd = true;
        }
      }
    });

    const teardown = () => {
      if (clientClosed) return;
      clientClosed = true;
      generation += 1;
      clearInterval(heartbeat);
      clearReconnectTimer();
      queuedAudio.length = 0;
      sentBuffer = [];
      closeUpstreamSession();
    };

    clientWs.on('close', teardown);
    clientWs.on('error', teardown);

    connectUpstream();
  });
}
