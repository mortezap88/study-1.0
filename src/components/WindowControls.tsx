import { useEffect, useState } from 'react';

declare global {
  interface Window {
    desktopWindow?: {
      minimize: () => void;
      toggleMaximize: () => void;
      close: () => void;
      setFullscreen?: (flag: boolean) => Promise<boolean>;
      isMaximized: () => Promise<boolean>;
      saveExportFile: (
        filename: string,
        content: string
      ) => Promise<{ saved: boolean; canceled?: boolean; path?: string; error?: string }>;
      onMaximizeChange: (callback: (maximized: boolean) => void) => () => void;
    };
  }
}

/**
 * Borderless-window controls drawn at the right end of the app's top bar so
 * the app buttons and the OS window buttons share a single row.
 * Rendered in-flow inside the top-bar header (a drag region); the buttons
 * themselves opt out of the drag region via .talk-win-btn.
 */
export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  const api = window.desktopWindow;

  useEffect(() => {
    if (!api) return;
    let alive = true;
    api
      .isMaximized()
      .then((value) => {
        if (alive) setMaximized(value);
      })
      .catch(() => {
        // ignore
      });
    const unsubscribe = api.onMaximizeChange((value) => {
      if (alive) setMaximized(value);
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [api]);

  // In the desktop app these drive the real frameless window via preload.
  // In a plain browser there is no preload bridge; the buttons still render
  // (matching the top-bar design) but only close can do anything.
  const minimize = () => api?.minimize();
  const toggleMaximize = () => api?.toggleMaximize();
  const close = () => {
    if (api) api.close();
    else window.close();
  };

  return (
    <div className="ml-2.5 flex items-center gap-px select-none">
      <button
        type="button"
        onClick={minimize}
        aria-label="Minimize window"
        title="Minimize"
        className="talk-win-btn"
      >
        <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
          <line x1="2" y1="6" x2="10" y2="6" stroke="currentColor" strokeWidth="1.3" />
        </svg>
      </button>

      <button
        type="button"
        onClick={toggleMaximize}
        aria-label={maximized ? 'Restore window' : 'Maximize window'}
        title={maximized ? 'Restore' : 'Maximize'}
        className="talk-win-btn"
      >
        {maximized ? (
          <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <rect x="3" y="1.8" width="7" height="7" stroke="currentColor" strokeWidth="1.2" />
            <path d="M1.8 3v7h7" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <rect x="2" y="2" width="8" height="8" rx="1" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        )}
      </button>

      <button
        type="button"
        onClick={close}
        aria-label="Close window"
        title="Close"
        className="talk-win-btn close"
      >
        <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
