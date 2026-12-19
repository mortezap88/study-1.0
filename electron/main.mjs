import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const PORT = 3011;
const URL = `http://localhost:${PORT}`;

// Local-first: reuse a copy of the talk-desktop profile so its IndexedDB
// workspace — chats, notes, textbook — loads directly.
// This build runs on port 3011 and keeps its own profile so it can run next to
// the original app on port 3000 without sharing storage.
// Override with TALK_USER_DATA env var to use a different profile.
// Default: sibling "talk-userdata (solid bars)" dir next to the project.
const siblingUserData = path.resolve(root, '..', 'talk-userdata (solid bars)');
const userDataDir =
  process.env.TALK_USER_DATA ||
  (fs.existsSync(siblingUserData)
    ? siblingUserData
    : path.join(app.getPath('appData'), 'talk-desktop'));
app.setPath('userData', userDataDir);
console.log('[electron] userData:', userDataDir);

// The Electron binary on D: dies at startup with the Chromium sandbox
// enabled (sandbox subprocess spawn blocked); --no-sandbox runs fine.
app.commandLine.appendSwitch('no-sandbox');

// Single instance: a second launch focuses the existing window instead of
// opening a competing window on the same IndexedDB.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let serverProcess = null;
let mainWindow = null;

// Borderless window: the app's top bar hosts the minimize / maximize / close
// buttons, so the renderer talks to the main process for window actions.
ipcMain.on('window:minimize', (event) => {
  BrowserWindow.fromWebContents(event.sender)?.minimize();
});
ipcMain.on('window:toggle-maximize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on('window:close', (event) => {
  BrowserWindow.fromWebContents(event.sender)?.close();
});
ipcMain.handle('window:set-fullscreen', (event, flag) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return false;
  win.setFullScreen(Boolean(flag));
  return win.isFullScreen();
});
ipcMain.handle('window:is-maximized', (event) => {
  return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
});

// Workspace export: save through the main process instead of a renderer blob
// download. Chromium's download dialog fails on this machine when the target
// is a C:\Users folder (Controlled Folder Access blocks the D:-drive binary),
// so the dialog defaults to a writable exports folder next to the app and the
// file is written directly by the main process.
ipcMain.handle('workspace:save-export', async (event, payload) => {
  const rawName = typeof payload?.filename === 'string' ? payload.filename : 'talk-workspace.json';
  const filename = path.basename(rawName).replace(/[<>:"/\\|?*]/g, '') || 'talk-workspace.json';
  const content = typeof payload?.content === 'string' ? payload.content : '';
  const exportsDir = path.join(root, 'exports');
  try {
    fs.mkdirSync(exportsDir, { recursive: true });
  } catch {
    // dialog will surface any real problem
  }
  const win = BrowserWindow.fromWebContents(event.sender);
  const options = {
    title: 'Export Talk backup',
    defaultPath: path.join(exportsDir, filename),
    filters: [{ name: 'JSON backup', extensions: ['json'] }],
  };
  const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) {
    return { saved: false, canceled: true };
  }
  try {
    fs.writeFileSync(result.filePath, content, 'utf8');
  } catch (err) {
    return { saved: false, error: err?.message || String(err) };
  }
  return { saved: true, path: result.filePath };
});

async function isServerUp() {
  try {
    const res = await fetch(`${URL}/api/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForServer(timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isServerUp()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function startServer() {
  if (serverProcess) return serverProcess;
  // server.ts uses PORT=3011 and, outside production, serves Vite middleware.
  const tsxBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const command = fs.existsSync(tsxBin) ? tsxBin : 'tsx';
  // Windows: the project path contains spaces and parentheses, so the command
  // must be quoted for cmd.exe or it treats "(solid bars)" as syntax.
  const commandLine = process.platform === 'win32' ? `"${command}"` : command;
  console.log(`[electron] starting app server: ${command} server.ts (cwd=${root})`);
  serverProcess = spawn(commandLine, ['server.ts'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      NODE_ENV: process.env.NODE_ENV || 'development',
      // Textbook imports send multi-MB base64 page images per request (and
      // copies are made converting them for the model APIs); the default
      // ~2GB heap OOM-killed the server. Give it 8GB.
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --max-old-space-size=8192`.trim(),
    },
    windowsHide: true,
  });
  serverProcess.on('error', (err) => {
    console.error('[electron] failed to spawn app server:', err);
  });
  serverProcess.on('exit', (code, signal) => {
    console.log(`[electron] app server exited code=${code} signal=${signal}`);
    serverProcess = null;
  });
  return serverProcess;
}

function stopServer() {
  if (!serverProcess) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(serverProcess.pid), '/t', '/f'], { stdio: 'ignore' });
    } else {
      serverProcess.kill('SIGTERM');
    }
  } catch {
    // ignore
  }
  serverProcess = null;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Talk — Study Tutor',
    icon: path.join(root, 'build', 'icon.ico'),
    autoHideMenuBar: true,
    frame: false,
    backgroundColor: '#0b0b0f',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', false);
  });

  // Allow mic/camera for voice features; deny everything else by default.
  mainWindow.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(['media', 'microphone', 'camera', 'audioCapture', 'videoCapture'].includes(permission));
  });
  mainWindow.webContents.session.setPermissionCheckHandler((_wc, permission) => {
    return ['media', 'microphone', 'camera', 'audioCapture', 'videoCapture'].includes(permission);
  });

  const decideWindowOpen = ({ url }) => {
    if (url.startsWith(URL)) {
      console.log('[electron] window.open ALLOW (app):', url.slice(0, 120));
      return { action: 'allow' };
    }
    // Firebase Google sign-in popup (signInWithPopup) must open as a child
    // window so it can post credentials back via window.opener. Opening it
    // in the system browser would break the flow.
    let host = '';
    try {
      host = new URL(url).host;
    } catch {
      // ignore malformed url
    }
    const isAuthPopup =
      host.endsWith('firebaseapp.com') ||
      host.endsWith('googleapis.com') ||
      host === 'accounts.google.com';
    if (isAuthPopup) {
      console.log('[electron] window.open ALLOW (auth popup):', url.slice(0, 160));
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 540,
          height: 680,
          autoHideMenuBar: true,
          title: 'Sign in — Talk',
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
          },
        },
      };
    }
    console.log('[electron] window.open EXTERNAL:', url.slice(0, 160));
    shell.openExternal(url);
    return { action: 'deny' };
  };
  mainWindow.webContents.setWindowOpenHandler(decideWindowOpen);
  // Popups create their own webContents; give them the same handler and a
  // plain Chrome UA (Google blocks sign-in in Electron-UA webviews).
  app.on('web-contents-created', (_event, wc) => {
    wc.setWindowOpenHandler(decideWindowOpen);
    wc.on('did-start-navigation', (_e, _url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      wc.setUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
      );
    });
  });

  mainWindow.loadURL(URL);

  // Vite's first dev boot re-optimizes dependencies after the page has already
  // loaded, which can leave the renderer on a blank frame. Detect an empty
  // React root once and reload a single time.
  let bootReloadTried = false;
  mainWindow.webContents.on('did-finish-load', () => {
    if (bootReloadTried) return;
    setTimeout(async () => {
      if (!mainWindow) return;
      try {
        const rootEmpty = await mainWindow.webContents.executeJavaScript(
          "!document.getElementById('root') || document.getElementById('root').childElementCount === 0"
        );
        if (rootEmpty) {
          bootReloadTried = true;
          console.log('[electron] empty renderer after load — reloading once');
          mainWindow.webContents.reloadIgnoringCache();
        }
      } catch {
        // ignore
      }
    }, 1800);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  if (!(await isServerUp())) {
    startServer();
  } else {
    console.log('[electron] reusing already-running server on :3011');
  }

  const up = await waitForServer();
  if (!up) {
    console.error('[electron] app server did not come up on http://localhost:3011 within 60s');
    app.quit();
    return;
  }

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  stopServer();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', stopServer);
