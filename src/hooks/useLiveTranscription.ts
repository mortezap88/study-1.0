import { useCallback, useEffect, useRef, useState } from "react";
import { computeRms, encodeMicFrameToBase64 } from "../lib/audioPcm";

export type LiveSessionStatus = "idle" | "connecting" | "listening" | "flushing" | "error";

interface ServerTranscriptMessage {
  type?: string;
  text?: string;
  message?: string;
}

interface UtteranceSocketSession {
  id: number;
  language: string;
  ws: WebSocket | null;
  bufferedFrames: string[];
  pendingStreamEnd: boolean;
  awaitingDone: boolean;
  capturedAnyAudio: boolean;
  reconnectCount: number;
  detached: boolean;
  finished: boolean;
  flushTimer: number | null;
}

interface UseLiveTranscriptionOptions {
  language: string;
  model?: string;
  onTranscript: (utteranceId: number, kind: "interim" | "final", text: string) => void;
  onUtteranceDone: (utteranceId: number) => void;
  onAudioLevel: (rms: number) => void;
  onSessionRotate?: (utteranceId: number) => void;
}

interface StopResult {
  utteranceId: number | null;
  isFlushing: boolean;
}

interface UseLiveTranscriptionResult {
  status: LiveSessionStatus;
  micJustAuthorized: boolean;
  errorMessage: string | null;
  start: (overrideLanguage?: string) => number;
  rotate: () => number;
  stop: (options?: { immediate?: boolean }) => StopResult;
  cancelUtterance: (utteranceId: number) => void;
  cancelAllFlushing: () => void;
  releaseMicrophone: () => void;
  clearError: () => void;
}

const MAX_BUFFERED_CLIENT_FRAMES = 240;
const RELEASE_AUDIO_TAIL_MS = 350;
const MAX_FLUSH_WAIT_MS = 15000;
const MAX_MID_HOLD_RECONNECTS = 12;
const HEALTHY_SOCKET_MS = 3000;
const WARM_MIC_IDLE_MS = 0;

function describeMicError(err: unknown): string {
  if (err instanceof DOMException) {
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      return "Microphone access was blocked. Allow permission in your browser, then hold Space to try again.";
    }
    if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
      return "No microphone was found on this device. Connect a mic and hold Space to try again.";
    }
    if (err.name === "NotReadableError" || err.name === "TrackStartError") {
      return "Your microphone is busy in another app. Close it there and hold Space to try again.";
    }
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return "Could not access the microphone.";
}

function hasLiveTrack(stream: MediaStream | null): boolean {
  if (!stream) return false;
  return stream.getAudioTracks().some((track) => track.readyState === "live");
}

function setTracksEnabled(stream: MediaStream | null, enabled: boolean): void {
  if (!stream) return;
  for (const track of stream.getAudioTracks()) {
    track.enabled = enabled;
  }
}

function teardownSessionSocket(session: UtteranceSocketSession): void {
  if (session.flushTimer !== null) {
    window.clearTimeout(session.flushTimer);
    session.flushTimer = null;
  }
  session.bufferedFrames.length = 0;
  session.pendingStreamEnd = false;

  const ws = session.ws;
  session.ws = null;
  if (ws) {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1000, "Stopped");
    }
  }
}

export function useLiveTranscription({
  language,
  model,
  onTranscript,
  onUtteranceDone,
  onAudioLevel,
  onSessionRotate,
}: UseLiveTranscriptionOptions): UseLiveTranscriptionResult {
  const [status, setStatus] = useState<LiveSessionStatus>("idle");
  const [micJustAuthorized, setMicJustAuthorized] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const onTranscriptRef = useRef(onTranscript);
  const onUtteranceDoneRef = useRef(onUtteranceDone);
  const onAudioLevelRef = useRef(onAudioLevel);
  const onSessionRotateRef = useRef(onSessionRotate);
  const languageRef = useRef(language);
  const modelRef = useRef(model);
  const statusRef = useRef<LiveSessionStatus>("idle");

  const nextUtteranceIdRef = useRef(0);
  const wantRecordingRef = useRef(false);
  const capturingTailRef = useRef(false);
  const releaseTailTimerRef = useRef<number | null>(null);
  const recordingSessionRef = useRef<UtteranceSocketSession | null>(null);
  const flushingSessionsRef = useRef<Map<number, UtteranceSocketSession>>(new Map());

  const streamRef = useRef<MediaStream | null>(null);
  const micPromiseRef = useRef<Promise<MediaStream> | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const warmIdleTimerRef = useRef<number | null>(null);
  const authorizedHintTimerRef = useRef<number | null>(null);

  onTranscriptRef.current = onTranscript;
  onUtteranceDoneRef.current = onUtteranceDone;
  onAudioLevelRef.current = onAudioLevel;
  onSessionRotateRef.current = onSessionRotate;
  languageRef.current = language;
  modelRef.current = model;

  const updateStatus = useCallback((next: LiveSessionStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const syncIdleOrFlushingStatus = useCallback(() => {
    if (wantRecordingRef.current) return;
    if (capturingTailRef.current || flushingSessionsRef.current.size > 0) {
      if (statusRef.current !== "flushing") updateStatus("flushing");
    } else if (statusRef.current !== "idle" && statusRef.current !== "error") {
      updateStatus("idle");
    }
  }, [updateStatus]);

  const clearWarmIdleTimer = useCallback(() => {
    if (warmIdleTimerRef.current !== null) {
      window.clearTimeout(warmIdleTimerRef.current);
      warmIdleTimerRef.current = null;
    }
  }, []);

  const clearReleaseTailTimer = useCallback(() => {
    if (releaseTailTimerRef.current !== null) {
      window.clearTimeout(releaseTailTimerRef.current);
      releaseTailTimerRef.current = null;
    }
  }, []);

  const disconnectAudioGraph = useCallback(() => {
    const processor = processorRef.current;
    processorRef.current = null;
    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        // Ignore already disconnected node.
      }
    }

    const source = sourceRef.current;
    sourceRef.current = null;
    if (source) {
      try {
        source.disconnect();
      } catch {
        // Ignore already disconnected node.
      }
    }

    const gain = gainRef.current;
    gainRef.current = null;
    if (gain) {
      try {
        gain.disconnect();
      } catch {
        // Ignore already disconnected node.
      }
    }
  }, []);

  const releaseMicrophone = useCallback(() => {
    clearWarmIdleTimer();
    clearReleaseTailTimer();
    capturingTailRef.current = false;
    disconnectAudioGraph();

    const audioCtx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (audioCtx) {
      audioCtx.close().catch(() => {});
    }

    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
    }
    onAudioLevelRef.current(0);
  }, [clearReleaseTailTimer, clearWarmIdleTimer, disconnectAudioGraph]);

  const scheduleWarmMicRelease = useCallback(() => {
    clearWarmIdleTimer();
    warmIdleTimerRef.current = window.setTimeout(() => {
      warmIdleTimerRef.current = null;
      if (!wantRecordingRef.current && !capturingTailRef.current) {
        releaseMicrophone();
      }
    }, WARM_MIC_IDLE_MS);
  }, [clearWarmIdleTimer, releaseMicrophone]);

  const pauseCapture = useCallback(() => {
    clearReleaseTailTimer();
    capturingTailRef.current = false;
    disconnectAudioGraph();
    setTracksEnabled(streamRef.current, false);
    // Release = mic fully off now (no warm-idle lingering): suspend the
    // context and stop tracks via the zero-delay warm release below.
    // Already-captured audio still flushes/transcribes over the socket.
    const audioCtx = audioCtxRef.current;
    if (audioCtx && audioCtx.state === 'running') {
      void audioCtx.suspend().catch(() => {});
    }
    onAudioLevelRef.current(0);
    if (hasLiveTrack(streamRef.current)) {
      scheduleWarmMicRelease();
    }
  }, [clearReleaseTailTimer, disconnectAudioGraph, scheduleWarmMicRelease]);

  const completeDetachedSession = useCallback(
    (session: UtteranceSocketSession, notify: boolean = true) => {
      if (session.finished) return;
      session.finished = true;
      flushingSessionsRef.current.delete(session.id);
      if (recordingSessionRef.current === session) {
        recordingSessionRef.current = null;
        if (!wantRecordingRef.current) {
          pauseCapture();
        }
      }
      teardownSessionSocket(session);
      if (notify) {
        onUtteranceDoneRef.current(session.id);
      }
      syncIdleOrFlushingStatus();
    },
    [pauseCapture, syncIdleOrFlushingStatus],
  );

  const finalizeTailAndFlush = useCallback(
    (session: UtteranceSocketSession, keepMicAlive: boolean) => {
      if (session.finished) return;
      if (recordingSessionRef.current === session) {
        recordingSessionRef.current = null;
        clearReleaseTailTimer();
        capturingTailRef.current = false;
        if (!keepMicAlive) {
          pauseCapture();
        }
      }

      const ws = session.ws;
      const socketUsable =
        ws !== null && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING);
      if (!socketUsable || !session.awaitingDone) {
        completeDetachedSession(session, true);
        return;
      }

      flushingSessionsRef.current.set(session.id, session);
      if (ws.readyState === WebSocket.OPEN) {
        while (session.bufferedFrames.length > 0) {
          const frame = session.bufferedFrames.shift();
          if (frame) {
            try {
              ws.send(JSON.stringify({ type: "audio", data: frame }));
            } catch {
              break;
            }
          }
        }
        try {
          ws.send(JSON.stringify({ type: "audioStreamEnd" }));
        } catch {
          // Ignore send races during close.
        }
      } else {
        session.pendingStreamEnd = true;
      }

      if (session.flushTimer === null) {
        session.flushTimer = window.setTimeout(() => {
          session.flushTimer = null;
          completeDetachedSession(session, true);
        }, MAX_FLUSH_WAIT_MS);
      }
      syncIdleOrFlushingStatus();
    },
    [clearReleaseTailTimer, completeDetachedSession, pauseCapture, syncIdleOrFlushingStatus],
  );

  const openSessionSocket = useCallback(
    (session: UtteranceSocketSession) => {
      const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const params = new URLSearchParams();
      if (session.language && session.language !== "auto") {
        params.set("lang", session.language);
      }
      if (modelRef.current) {
        params.set("model", modelRef.current);
      }
      const qs = params.toString();
      const query = qs ? `?${qs}` : "";
      const ws = new WebSocket(`${wsProtocol}//${window.location.host}/api/live-transcribe${query}`);
      session.ws = ws;

      let receivedExplicitError = false;
      let socketOpened = false;
      let openedAt = 0;

      // Mid-hold failures retry transparently: rotate to a fresh socket and
      // keep capturing (frames buffer in the session while reconnecting).
      // Only when retries are exhausted do handlers fall through to teardown.
      const rotateSocketForRetry = (): boolean => {
        if (session.finished || session.ws !== ws) return false;
        const isCurrentHold =
          recordingSessionRef.current === session && wantRecordingRef.current && !session.detached;
        if (!isCurrentHold) return false;
        if (socketOpened && performance.now() - openedAt >= HEALTHY_SOCKET_MS) {
          session.reconnectCount = 0;
        }
        if (session.reconnectCount >= MAX_MID_HOLD_RECONNECTS) return false;
        session.reconnectCount += 1;
        session.awaitingDone = false;
        session.ws = null;
        try {
          ws.close(1000, "Stale session");
        } catch {
          // Ignore close races.
        }
        onSessionRotateRef.current?.(session.id);
        openSessionSocket(session);
        return true;
      };

      ws.onopen = () => {
        if (session.finished || session.ws !== ws) {
          ws.close(1000, "Stale session");
          return;
        }
        socketOpened = true;
        openedAt = performance.now();

        while (session.bufferedFrames.length > 0) {
          const frame = session.bufferedFrames.shift();
          if (frame) {
            ws.send(JSON.stringify({ type: "audio", data: frame }));
          }
        }

        if (session.pendingStreamEnd) {
          session.pendingStreamEnd = false;
          ws.send(JSON.stringify({ type: "audioStreamEnd" }));
        }
      };

      ws.onmessage = (event) => {
        if (session.finished || session.ws !== ws || typeof event.data !== "string") return;
        let payload: ServerTranscriptMessage;
        try {
          payload = JSON.parse(event.data) as ServerTranscriptMessage;
        } catch {
          return;
        }

        if (payload.type === "interim" && typeof payload.text === "string") {
          session.awaitingDone = true;
          onTranscriptRef.current(session.id, "interim", payload.text);
          return;
        }
        if (payload.type === "transcript" && typeof payload.text === "string") {
          onTranscriptRef.current(session.id, "final", payload.text);
          return;
        }
        if (payload.type === "done") {
          session.awaitingDone = false;
          const isInTail = recordingSessionRef.current === session && capturingTailRef.current;
          if (session.detached && !isInTail) {
            completeDetachedSession(session, true);
          }
          return;
        }
        if (payload.type === "error") {
          receivedExplicitError = true;
          if (rotateSocketForRetry()) return;
          const isCurrentHold = recordingSessionRef.current === session && wantRecordingRef.current;
          if (isCurrentHold) {
            wantRecordingRef.current = false;
            recordingSessionRef.current = null;
            session.finished = true;
            pauseCapture();
            teardownSessionSocket(session);
            setErrorMessage(payload.message || "Live transcription encountered an error.");
            updateStatus("error");
          } else {
            completeDetachedSession(session, true);
            if (!wantRecordingRef.current) {
              setErrorMessage(payload.message || "Live transcription encountered an error.");
            }
          }
        }
      };

      ws.onerror = () => {
        if (session.finished || session.ws !== ws || receivedExplicitError) return;
        receivedExplicitError = true;
        if (rotateSocketForRetry()) return;
        const message = socketOpened
          ? "Live transcription connection was interrupted. Hold Space to try again."
          : "Could not connect to the live transcription server.";
        const isCurrentHold = recordingSessionRef.current === session && wantRecordingRef.current;
        if (isCurrentHold) {
          wantRecordingRef.current = false;
          recordingSessionRef.current = null;
          session.finished = true;
          pauseCapture();
          teardownSessionSocket(session);
          setErrorMessage(message);
          updateStatus("error");
        } else {
          completeDetachedSession(session, true);
          if (!wantRecordingRef.current) {
            setErrorMessage(message);
          }
        }
      };

      ws.onclose = (event) => {
        if (session.finished || session.ws !== ws) return;
        if (receivedExplicitError) return;

        const isCurrentHold = recordingSessionRef.current === session && wantRecordingRef.current && !session.detached;
        const isCleanClose = event.code === 1000 || event.code === 1005;

        // Transparently rotate the socket on any mid-hold drop (clean session
        // rotation or transient failure); teardown only once retries run out.
        if (isCurrentHold && rotateSocketForRetry()) return;
        session.ws = null;

        if (isCurrentHold) {
          wantRecordingRef.current = false;
          recordingSessionRef.current = null;
          session.finished = true;
          pauseCapture();
          if (!isCleanClose) {
            setErrorMessage(event.reason || "Live transcription disconnected.");
            updateStatus("error");
          } else {
            syncIdleOrFlushingStatus();
          }
          return;
        }

        completeDetachedSession(session, true);
      };
    },
    [completeDetachedSession, pauseCapture, syncIdleOrFlushingStatus, updateStatus],
  );

  const ensureMicrophone = useCallback(async (): Promise<{ stream: MediaStream; wasCold: boolean }> => {
    clearWarmIdleTimer();
    if (hasLiveTrack(streamRef.current) && streamRef.current) {
      setTracksEnabled(streamRef.current, true);
      return { stream: streamRef.current, wasCold: false };
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Live microphone capture is not supported in this browser.");
    }

    if (!micPromiseRef.current) {
      micPromiseRef.current = navigator.mediaDevices
        .getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
        .finally(() => {
          micPromiseRef.current = null;
        });
    }

    const stream = await micPromiseRef.current;
    streamRef.current = stream;
    return { stream, wasCold: true };
  }, [clearWarmIdleTimer]);

  const ensureAudioContext = useCallback(async (): Promise<AudioContext> => {
    let ctx = audioCtxRef.current;
    if (!ctx || ctx.state === "closed") {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      ctx = new AudioCtxCtor();
      audioCtxRef.current = ctx;
    }
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    return ctx;
  }, []);

  const stop = useCallback(
    (options?: { immediate?: boolean }): StopResult => {
      wantRecordingRef.current = false;
      const session = recordingSessionRef.current;
      if (!session || session.finished) {
        pauseCapture();
        syncIdleOrFlushingStatus();
        return { utteranceId: null, isFlushing: false };
      }

      const ws = session.ws;
      const hasDataToFlush =
        !options?.immediate &&
        ws !== null &&
        (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) &&
        session.awaitingDone &&
        (session.capturedAnyAudio || session.bufferedFrames.length > 0);

      session.detached = true;
      if (!hasDataToFlush) {
        recordingSessionRef.current = null;
        session.finished = true;
        pauseCapture();
        teardownSessionSocket(session);
        syncIdleOrFlushingStatus();
        return { utteranceId: session.id, isFlushing: false };
      }

      // Release kills mic input instantly (finalizeTailAndFlush pauses
      // capture now), while audio already captured still flushes to the
      // server and transcribes in the background — no clipped endings.
      updateStatus("flushing");
      onAudioLevelRef.current(0);
      finalizeTailAndFlush(session, false);

      return { utteranceId: session.id, isFlushing: true };
    },
    [clearReleaseTailTimer, finalizeTailAndFlush, pauseCapture, syncIdleOrFlushingStatus, updateStatus],
  );

  const start = useCallback(
    (overrideLanguage?: string): number => {
      if (wantRecordingRef.current && recordingSessionRef.current) {
        return recordingSessionRef.current.id;
      }

      // If the previous hold is still in its short release tail, hand its WebSocket straight off
      // to background flushing so it finishes cooking untouched without mixing into the new hold.
      const previous = recordingSessionRef.current;
      if (previous && !previous.finished) {
        previous.detached = true;
        finalizeTailAndFlush(previous, true);
      }

      const id = ++nextUtteranceIdRef.current;
      const targetLang = overrideLanguage ?? languageRef.current;
      const session: UtteranceSocketSession = {
        id,
        language: targetLang,
        ws: null,
        bufferedFrames: [],
        pendingStreamEnd: false,
        awaitingDone: true,
        capturedAnyAudio: false,
        reconnectCount: 0,
        detached: false,
        finished: false,
        flushTimer: null,
      };
      recordingSessionRef.current = session;
      wantRecordingRef.current = true;
      capturingTailRef.current = false;
      clearReleaseTailTimer();
      setMicJustAuthorized(false);
      setErrorMessage(null);

      const alreadyWarm = hasLiveTrack(streamRef.current);
      updateStatus(alreadyWarm ? "listening" : "connecting");

      openSessionSocket(session);
      const audioCtxPromise = ensureAudioContext();

      void (async () => {
        let micResult: { stream: MediaStream; wasCold: boolean };
        try {
          micResult = await ensureMicrophone();
        } catch (err) {
          audioCtxPromise.catch(() => {});
          if (recordingSessionRef.current !== session || session.finished) return;
          wantRecordingRef.current = false;
          recordingSessionRef.current = null;
          session.finished = true;
          teardownSessionSocket(session);
          setErrorMessage(describeMicError(err));
          updateStatus("error");
          return;
        }

        if (!wantRecordingRef.current || recordingSessionRef.current !== session || session.finished) {
          audioCtxPromise.catch(() => {});
          if (!wantRecordingRef.current && !capturingTailRef.current) {
            setTracksEnabled(micResult.stream, false);
            scheduleWarmMicRelease();
          }
          if (micResult.wasCold && !session.capturedAnyAudio) {
            setMicJustAuthorized(true);
            if (authorizedHintTimerRef.current !== null) {
              window.clearTimeout(authorizedHintTimerRef.current);
            }
            authorizedHintTimerRef.current = window.setTimeout(() => {
              setMicJustAuthorized(false);
              authorizedHintTimerRef.current = null;
            }, 3200);
          }
          if (recordingSessionRef.current === session && !session.capturedAnyAudio) {
            completeDetachedSession(session, true);
          }
          return;
        }

        let audioCtx: AudioContext;
        try {
          audioCtx = await audioCtxPromise;
        } catch (err) {
          if (recordingSessionRef.current !== session || session.finished) return;
          wantRecordingRef.current = false;
          recordingSessionRef.current = null;
          session.finished = true;
          pauseCapture();
          teardownSessionSocket(session);
          setErrorMessage(describeMicError(err));
          updateStatus("error");
          return;
        }

        if (!wantRecordingRef.current || recordingSessionRef.current !== session || session.finished) {
          if (!wantRecordingRef.current && !capturingTailRef.current) {
            pauseCapture();
          }
          return;
        }

        disconnectAudioGraph();
        setTracksEnabled(micResult.stream, true);

        const source = audioCtx.createMediaStreamSource(micResult.stream);
        const processor = audioCtx.createScriptProcessor(2048, 1, 1);
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;

        processor.onaudioprocess = (event) => {
          if (recordingSessionRef.current !== session || session.finished) return;
          const isRecording = wantRecordingRef.current && !session.detached;
          const isTail = capturingTailRef.current && session.detached;
          if (!isRecording && !isTail) return;

          const channel = event.inputBuffer.getChannelData(0);
          const rms = computeRms(channel);
          if (isRecording) {
            onAudioLevelRef.current(rms);
          }
          if (rms >= 0.01) {
            session.awaitingDone = true;
          }

          const base64 = encodeMicFrameToBase64(channel, audioCtx.sampleRate);
          session.capturedAnyAudio = true;

          const activeSocket = session.ws;
          if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
            try {
              activeSocket.send(JSON.stringify({ type: "audio", data: base64 }));
            } catch {
              // Socket close/error handler will finalize this session cleanly.
            }
          } else if (activeSocket && activeSocket.readyState === WebSocket.CONNECTING) {
            if (session.bufferedFrames.length >= MAX_BUFFERED_CLIENT_FRAMES) {
              session.bufferedFrames.shift();
            }
            session.bufferedFrames.push(base64);
          }
        };

        source.connect(processor);
        processor.connect(silentGain);
        silentGain.connect(audioCtx.destination);

        sourceRef.current = source;
        processorRef.current = processor;
        gainRef.current = silentGain;
        updateStatus("listening");
      })();

      return id;
    },
    [
      clearReleaseTailTimer,
      completeDetachedSession,
      disconnectAudioGraph,
      ensureAudioContext,
      ensureMicrophone,
      finalizeTailAndFlush,
      openSessionSocket,
      pauseCapture,
      scheduleWarmMicRelease,
      updateStatus,
    ],
  );

  // Starts a fresh transcription utterance (new server session + new id) while
  // keeping the microphone and current recording run alive. The previous
  // utterance detaches and flushes in the background.
  const rotate = useCallback((): number => {
    const previous = recordingSessionRef.current;
    if (previous && !previous.finished) {
      previous.detached = true;
      finalizeTailAndFlush(previous, true);
    }
    return start();
  }, [finalizeTailAndFlush, start]);

  const cancelUtterance = useCallback(
    (utteranceId: number) => {
      const flushing = flushingSessionsRef.current.get(utteranceId);
      if (flushing) {
        completeDetachedSession(flushing, false);
        return;
      }
      const active = recordingSessionRef.current;
      if (active && active.id === utteranceId && active.detached) {
        completeDetachedSession(active, false);
      }
    },
    [completeDetachedSession],
  );

  const cancelAllFlushing = useCallback(() => {
    const detached = Array.from(flushingSessionsRef.current.values());
    for (const session of detached) {
      completeDetachedSession(session, false);
    }
    const active = recordingSessionRef.current;
    if (active && active.detached) {
      completeDetachedSession(active, false);
    }
  }, [completeDetachedSession]);

  const clearError = useCallback(() => {
    setErrorMessage(null);
    if (statusRef.current === "error") {
      updateStatus(flushingSessionsRef.current.size > 0 ? "flushing" : "idle");
    }
  }, [updateStatus]);

  useEffect(() => {
    return () => {
      if (authorizedHintTimerRef.current !== null) {
        window.clearTimeout(authorizedHintTimerRef.current);
      }
      wantRecordingRef.current = false;
      const active = recordingSessionRef.current;
      recordingSessionRef.current = null;
      if (active) {
        active.finished = true;
        teardownSessionSocket(active);
      }
      for (const session of flushingSessionsRef.current.values()) {
        session.finished = true;
        teardownSessionSocket(session);
      }
      flushingSessionsRef.current.clear();
      releaseMicrophone();
    };
  }, [releaseMicrophone]);

  return {
    status,
    micJustAuthorized,
    errorMessage,
    start,
    rotate,
    stop,
    cancelUtterance,
    cancelAllFlushing,
    releaseMicrophone,
    clearError,
  };
}
