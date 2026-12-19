import { useEffect, useRef } from 'react';

interface OpalMicButtonProps {
  /** True while a dictation session is live (opal shimmer + halo on). */
  active: boolean;
  /** Hide when another control owns the corner. */
  visible?: boolean;
  /** Click toggles the session: start on first click, stop on second. */
  onPress: () => void;
}

/**
 * Separate mic island (prototype thin-film opal): a 42px white island with
 * an animated opal canvas + conic halo while recording. The button itself
 * never moves — only the opal shimmer animates inside it. Dictation runs
 * on Talk's live-transcription engine; this is the visual trigger layer.
 */
export function OpalMicButton({ active, visible = true, onPress }: OpalMicButtonProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offRef = useRef<HTMLCanvasElement | null>(null);
  const imgRef = useRef<ImageData | null>(null);

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    if (!offRef.current) {
      const off = document.createElement('canvas');
      off.width = 42;
      off.height = 42;
      offRef.current = off;
      imgRef.current = off.getContext('2d')!.createImageData(42, 42);
    }
    const offCtx = offRef.current.getContext('2d')!;
    const imgData = imgRef.current!;

    let raf = 0;
    const start = performance.now();
    const render = (now: number) => {
      const dpr = window.devicePixelRatio || 1;
      if (canvas.width !== 42 * dpr || canvas.height !== 42 * dpr) {
        canvas.width = 42 * dpr;
        canvas.height = 42 * dpr;
      }
      const t = (now - start) / 1000;
      const data = imgData.data;
      let idx = 0;
      for (let y = 0; y < 42; y++) {
        for (let x = 0; x < 42; x++) {
          const wave =
            x * 0.08 + y * 0.08 + Math.sin(x * 0.09 - t * 1.55) * 1.1 + t * 1.8;
          data[idx++] = Math.round(205 + 48 * Math.sin(wave));
          data[idx++] = Math.round(205 + 48 * Math.sin(wave + 2.094));
          data[idx++] = Math.round(215 + 40 * Math.sin(wave + 4.188));
          data[idx++] = 255;
        }
      }
      offCtx.putImageData(imgData, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, 42, 42);
      ctx.drawImage(offRef.current!, 0, 0, 42, 42);
      const sheen = ctx.createLinearGradient(0, 0, 42 * 0.85, 42 * 0.85);
      sheen.addColorStop(0, 'rgba(255, 255, 255, 0.64)');
      sheen.addColorStop(0.45, 'rgba(255, 255, 255, 0.12)');
      sheen.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = sheen;
      ctx.fillRect(0, 0, 42, 42);
      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [active]);

  return (
    <div
      className={`opal-mic-wrap ${active ? 'listening' : ''}`}
      style={{ opacity: visible ? 1 : 0, pointerEvents: visible ? 'auto' : 'none' }}
    >
      <div className="mic-halo" aria-hidden="true" />
      <button
        type="button"
        className={`opal-mic-btn ${active ? 'listening' : ''}`}
        aria-label={active ? 'Stop voice input' : 'Start voice input'}
        aria-pressed={active}
        title="Click to start/stop voice input — or hold Space to talk"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          onPress();
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <canvas ref={canvasRef} className="opal-canvas" aria-hidden="true" />
        <span className="mic-glyph">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
            <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
            <line x1="12" y1="19" x2="12" y2="23" />
          </svg>
        </span>
      </button>
    </div>
  );
}
