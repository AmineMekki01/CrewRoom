import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { openDb } from '../core/db';
import { Store } from '../core/store';
import { SessionManager } from '../core/sessionManager';
import { loadCharacters, ensureDefaultCharacter } from '../core/characters';
import { charactersDir, dbPath } from '../core/paths';
import { claudeAccount } from '../core/account';
import { spawnPty, writePty, resizePty, killPty, killAllPty } from './pty';

let win: BrowserWindow | null = null;

function createWindow(): void {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'Crewroom',
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.mjs'),
      contextIsolation: true,
      sandbox: false,
    },
  });
  win.on('closed', () => (win = null));
  // Only our own page may ever load in this window: it has access to the terminal and agents.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(path.join(import.meta.dirname, '../renderer/index.html'));
  // Smoke check: print what the window shows, then quit (used by scripts/verification only).
  if (process.env.CREWROOM_SMOKE) {
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      console.log('SMOKE:', await win!.webContents.executeJavaScript(process.env.CREWROOM_SMOKE!));
      if (process.env.CREWROOM_SMOKE_SHOT) {
        await new Promise((r) => setTimeout(r, 800));
        writeFileSync(process.env.CREWROOM_SMOKE_SHOT, (await win!.webContents.capturePage()).toPNG());
      }
      app.quit();
    });
  }
}

function setup(): SessionManager {
  const store = new Store(openDb(dbPath()));
  const dir = charactersDir();
  ensureDefaultCharacter(dir);
  const mgr = new SessionManager(store, { charactersDir: dir });
  mgr.recoverOnStartup();

  const toWindow = (channel: string, payload: unknown) => {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  };
  const send = (channel: string) => (payload: unknown) => toWindow(channel, payload);
  mgr.on('event', send('swarm:event'));
  mgr.on('session', send('swarm:session'));
  mgr.on('permission', send('swarm:permission'));
  mgr.on('permissionResolved', send('swarm:permissionResolved'));

  const handlers: Record<string, (...a: any[]) => unknown> = {
    listProjects: () => store.listProjects(),
    pickAndAddProject: async () => {
      const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory'] });
      return r.canceled ? null : store.addProject(r.filePaths[0]);
    },
    removeProject: async (projectId: number) => {
      const p = store.getProject(projectId);
      if (!p) return false;
      const r = await dialog.showMessageBox(win!, {
        type: 'warning',
        buttons: ['Remove', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
        message: `Remove "${p.name}" from Crewroom?`,
        detail: 'Its sessions and their history are deleted from Crewroom. The project folder and your files are not touched.',
      });
      if (r.response !== 0) return false;
      mgr.removeProject(projectId);
      return true;
    },
    claudeAccount: () => claudeAccount(),
    listCharacters: () => loadCharacters(dir),
    openCharactersFolder: () => shell.openPath(dir),
    listSessions: (projectId: number) => store.listSessions(projectId),
    listEvents: (sessionId: number) => store.listEvents(sessionId),
    pendingPermissions: () => mgr.pendingPermissions(),
    startSession: (i) => mgr.start(i),
    send: (sessionId: number, text: string) => mgr.send(sessionId, text),
    stop: (sessionId: number) => mgr.stop(sessionId),
    resolvePermission: (requestId: string, d: 'allow' | 'deny') => mgr.resolvePermission(requestId, d),
    ptySpawn: (cwd: string) =>
      spawnPty(cwd, (id, data) => toWindow('swarm:ptyData', { id, data }), (id, code) => toWindow('swarm:ptyExit', { id, code })),
    ptyWrite: writePty,
    ptyResize: resizePty,
    ptyKill: killPty,
  };
  for (const [name, fn] of Object.entries(handlers)) ipcMain.handle(`swarm:${name}`, (_e, ...args) => fn(...args));
  return mgr;
}

app.whenReady().then(() => {
  const mgr = setup();
  app.on('before-quit', () => {
    killAllPty();
    try {
      mgr.closeAll();
    } catch (e) {
      console.error('closing sessions failed', e);
    }
  });
  createWindow();
});
app.on('window-all-closed', () => app.quit());
