import { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, screen, powerMonitor } from 'electron';
import path from 'node:path';
import { autoUpdater } from 'electron-updater';
import * as db from './db';
import { TimerEngine } from './timer';
import { AttentionMonitor } from './attentionMonitor';
import { CalendarMonitor } from './calendarMonitor';
import { listCountries, listStates } from './holidays';
import { logicalDayStr } from '../shared/logicalDay';
import type { DayReview } from '../shared/types';

// Wrap every IPC handler so a thrown error is logged in the main process (and still rejects the
// renderer promise) instead of failing silently and, e.g., leaving a screen blank.
function handle(channel: string, listener: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => any) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await listener(event, ...args);
    } catch (err) {
      console.error(`IPC "${channel}" failed:`, err);
      throw err;
    }
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

process.env.APP_ROOT = path.join(__dirname, '..');
export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL'];
const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist');
const ICON_PATH = path.join(process.env.APP_ROOT, 'resources', 'icon.png');

let mainWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let confettiWindow: BrowserWindow | null = null;
let confettiHideTimer: NodeJS.Timeout | undefined;
let tray: Tray | null = null;
let timer: TimerEngine;
let attention: AttentionMonitor;
let calendar: CalendarMonitor;

// True if the last project start/switch today is older than the configured suggest threshold —
// AttentionMonitor stays db-free, so it calls back into this closure to decide.
function shouldSuggestMeetingSwitch(): boolean {
  const settings = db.getSettings();
  if (!settings.calendarIcsUrl) return false;
  const last = db.getLastSessionStart(todayStr());
  if (!last) return true;
  const ageMinutes = (Date.now() - new Date(last).getTime()) / 60_000;
  return ageMinutes >= settings.meetingSwitchSuggestMinutes;
}
let overlaySaveTimeout: ReturnType<typeof setTimeout> | null = null;
// Main's own record of the overlay's intended size — passed explicitly on every setBounds call so
// a frameless non-resizable window can't drift in size from DPI rounding while being dragged.
let overlayExpectedSize = { width: 320, height: 220 };
let reviewOpen = false;
let pendingQuit = false;

function todayStr(): string {
  return logicalDayStr();
}

function loadWindow(win: BrowserWindow, htmlFile: string, extra?: string) {
  if (VITE_DEV_SERVER_URL) {
    win.loadURL(`${VITE_DEV_SERVER_URL}${htmlFile}${extra ?? ''}`);
  } else {
    win.loadFile(path.join(RENDERER_DIST, htmlFile), extra ? { search: extra.replace(/^\?/, '') } : undefined);
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    icon: ICON_PATH,
    backgroundColor: '#f8fafc',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  loadWindow(mainWindow, 'index.html');

  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('Main window renderer process gone:', details.reason);
    mainWindow?.webContents.reload();
  });

  // Close = quit (not hide-to-tray) — the tray icon still offers pause/resume/overlay while the
  // app is running, and "Quit Shelltime" there. requestQuit() may defer the actual quit to show a
  // day-review card first; isQuitting is what tells this handler to let a later, real close through.
  mainWindow.on('close', (e) => {
    if ((app as any).isQuitting) return;
    e.preventDefault();
    requestQuit();
  });
}

// Celebrate finishing the day. This needs its own window: an Electron window can't paint outside its
// own bounds, so a burst rendered inside the main window is invisible when the user finished from the
// popout, and one rendered inside the popout would be a 340px postage stamp. Transparent,
// click-through and unfocusable, so it's purely something to look at.
//
// Built hidden at startup and kept warm for the life of the app — creating and loading it on the
// click cost a couple of seconds of dead air before anything appeared.
function createConfettiWindow() {
  const { bounds } = screen.getPrimaryDisplay();
  confettiWindow = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    enableLargerThanScreen: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // The window sits hidden between bursts; without this Chromium throttles its timers and the
      // first frames after showInactive() stutter.
      backgroundThrottling: false,
    },
  });
  confettiWindow.setIgnoreMouseEvents(true);
  loadWindow(confettiWindow, 'confetti.html');
}

function showConfetti() {
  const win = confettiWindow;
  if (!win || win.isDestroyed()) return;

  clearTimeout(confettiHideTimer); // a second burst mid-flight must not be cut short by the first's timer
  win.setBounds(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds);
  win.setAlwaysOnTop(true, 'screen-saver'); // re-asserted per burst; other windows may have gone above
  win.showInactive();

  // The page returns how long its animation runs, so the duration lives in one place (Confetti.tsx).
  win.webContents
    .executeJavaScript('window.__fireConfetti()')
    .then((ms: number) => {
      confettiHideTimer = setTimeout(() => !win.isDestroyed() && win.hide(), ms);
    })
    .catch(() => win.hide()); // never leave a click-through window covering the screen
}

function createOverlayWindow() {
  const settings = db.getSettings();
  const pos = settings.overlayPosition;
  const size = settings.overlayCompact ? { width: 340, height: 44 } : { width: 320, height: 220 };
  overlayExpectedSize = size;

  overlayWindow = new BrowserWindow({
    ...size,
    x: pos?.x,
    y: pos?.y,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    opacity: settings.overlayOpacity,
    alwaysOnTop: settings.overlayAlwaysOnTop,
    skipTaskbar: true,
    hasShadow: false,
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  loadWindow(overlayWindow, 'overlay.html');
  if (settings.overlayAlwaysOnTop) overlayWindow.setAlwaysOnTop(true, 'screen-saver');

  // A transparent frameless window shows solid black if its renderer crashes (nothing repaints
  // it) — reload rather than leaving a dead black widget on screen.
  overlayWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('Overlay renderer process gone:', details.reason);
    overlayWindow?.webContents.reload();
  });

  overlayWindow.on('moved', () => {
    if (!overlayWindow) return;
    const [x, y] = overlayWindow.getPosition();
    if (overlaySaveTimeout) clearTimeout(overlaySaveTimeout);
    overlaySaveTimeout = setTimeout(() => db.updateSettings({ overlayPosition: { x, y } }), 400);
  });

  overlayWindow.on('close', (e) => {
    if (!(app as any).isQuitting) {
      e.preventDefault();
      overlayWindow?.hide();
    }
  });
}

function createTray() {
  tray = new Tray(ICON_PATH);
  const rebuildMenu = () => {
    const state = timer.getState();
    tray!.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open Shelltime', click: () => mainWindow?.show() },
        { label: 'Show overlay', click: () => overlayWindow?.show() },
        { type: 'separator' },
        {
          label: state.status === 'running' ? 'Pause timer' : 'Resume timer',
          enabled: state.activeProjectId !== null,
          click: () => {
            if (state.status === 'running') {
              timer.pause();
              attention.notifyManualPause();
            } else {
              timer.resume();
              attention.notifyManualResume();
            }
            broadcast('timer:update', timer.getState());
          },
        },
        { type: 'separator' },
        {
          label: 'Quit Shelltime',
          click: () => requestQuit(),
        },
      ])
    );
  };
  rebuildMenu();
  tray.on('click', () => mainWindow?.show());
  tray.setToolTip('Shelltime');
  return rebuildMenu;
}

function resizeOverlayWindow(width: number, height: number) {
  overlayExpectedSize = { width, height };
  if (!overlayWindow) return;
  // setSize can silently no-op on a non-resizable window on Windows; toggling resizable works around it.
  overlayWindow.setResizable(true);
  overlayWindow.setSize(width, height);
  overlayWindow.setResizable(false);
}

function broadcast(channel: string, ...args: unknown[]) {
  for (const win of [mainWindow, overlayWindow]) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
  }
}

// Filename-safe export prefix from settings, falling back to the app name.
function exportPrefix(): string {
  const raw = db.getSettings().exportPrefix?.trim() || 'Shelltime';
  return raw.replace(/[\\/:*?"<>|]/g, '').trim() || 'Shelltime';
}

function showOverlayForPrompt() {
  if (overlayWindow && !overlayWindow.isDestroyed()) overlayWindow.show();
}

function buildDayReview(quitting: boolean): DayReview {
  const date = todayStr();
  const status = db.getDailyTargetStatus(date);
  const byProject = db
    .getDailyEntries(date)
    .filter((e) => e.durationMinutes > 0)
    .map((e) => ({ code: e.project.code, name: e.project.name, color: e.project.color, minutes: e.durationMinutes }))
    .sort((a, b) => b.minutes - a.minutes);
  return {
    date,
    totalMinutes: status.trackedMinutes,
    targetMinutes: db.isWorkingDay(date) ? status.targetMinutes : 0,
    byProject,
    quitting,
  };
}

// Dismiss without resolving pendingQuit — used when the user resumes work while a card is open
// (starting a project again means they're clearly not quitting).
function closeReviewSilently() {
  if (!reviewOpen) return;
  reviewOpen = false;
  pendingQuit = false;
  broadcast('review:dismissed');
}

// ---- Auto-update ---------------------------------------------------------------------------
// electron-updater downloads in the background; NSIS installs silently on quit. We only *ask* to
// restart while the timer is idle so a restart never kills a running/paused session. If the user
// picks "Later" (or never idles), autoInstallOnAppQuit still applies the update on the next quit.
let updateReady = false;
let updatePrompted = false;
let restartForUpdate = false;

function setupAutoUpdate() {
  if (!app.isPackaged) return; // checkForUpdates throws in dev
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', (err) => console.error('Auto-update failed:', err));
  autoUpdater.on('update-downloaded', () => {
    updateReady = true;
    maybePromptRestart();
  });
  autoUpdater.checkForUpdates().catch(() => {}); // offline / rate-limited is fine
}

// Called on download and on every timer state change; prompts once per session, and only when idle.
function maybePromptRestart() {
  if (!updateReady || updatePrompted || timer.getState().status !== 'idle') return;
  updatePrompted = true;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  dialog
    .showMessageBox({
      type: 'info',
      title: 'Update ready',
      message: 'A new version of Shelltime is downloaded.',
      detail: 'Restart now to install it, or it will install the next time you quit.',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    .then(({ response }) => {
      if (response !== 0) return;
      restartForUpdate = true;
      requestQuit(); // goes through the day-review card like any other quit
    });
}

// The single exit point: quitAndInstall relaunches the app after the update; a plain quit lets
// autoInstallOnAppQuit apply a downloaded update silently without relaunching.
function doQuit() {
  (app as any).isQuitting = true;
  if (restartForUpdate) autoUpdater.quitAndInstall(true, true);
  else app.quit();
}

// Used by both the tray "Quit Shelltime" item and the main window's close (✕) handler.
function requestQuit() {
  const tracked = db.getDailyTotalMinutes(todayStr());
  if (tracked > 0 && !reviewOpen) {
    reviewOpen = true;
    pendingQuit = true;
    // Tray Quit can fire with the main window minimized and the overlay hidden — force the main
    // window visible so the card actually has somewhere to show (otherwise quitting looks like it
    // silently did nothing).
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
    }
    broadcast('review:show', buildDayReview(true));
    return;
  }
  // Nothing tracked today, or a card is already open (a second ✕/tray-quit while it's showing) — quit now.
  doQuit();
}

function registerIpc() {
  handle('projects:list', (_e, includeInactive: boolean) => db.listProjects(includeInactive));
  handle('projects:recentIds', () => db.listRecentProjectIds());
  handle('projects:create', (_e, input) => {
    const project = db.createProject(input);
    broadcast('projects:changed');
    return project;
  });
  handle('projects:update', (_e, id, patch) => {
    const project = db.updateProject(id, patch);
    broadcast('projects:changed');
    return project;
  });
  handle('projects:setActive', (_e, id, isActive) => {
    const project = db.setProjectActive(id, isActive);
    broadcast('projects:changed');
    return project;
  });
  handle('projects:delete', (_e, id) => {
    db.deleteProject(id);
    broadcast('projects:changed');
    if (timer.getState().activeProjectId === id) {
      timer.stopIfActiveProjectMissing();
      attention.notifyStop();
      broadcast('timer:update', timer.getState());
    }
  });

  handle('entries:getDaily', (_e, date) => db.getDailyEntries(date));
  handle('entries:getDailyTotal', (_e, date) => db.getDailyTotalMinutes(date));
  handle('entries:set', (_e, date, projectId, durationMinutes, source) => {
    const entry = db.setDailyEntry(date, projectId, durationMinutes, source);
    if (date === todayStr()) {
      timer.resyncProjectTotal(projectId);
      broadcast('timer:update', timer.getState());
    }
    return entry;
  });
  handle('entries:delete', (_e, date, projectId) => {
    db.deleteDailyEntry(date, projectId);
    if (date === todayStr()) {
      timer.resyncProjectTotal(projectId);
      broadcast('timer:update', timer.getState());
    }
  });
  handle('entries:applyDelta', (_e, date, projectIds, deltaMinutes) => {
    // Persist any in-flight timer seconds first so this relative delta lands on an up-to-date base.
    if (date === todayStr()) timer.flushActive();
    db.applyTimeDelta(date, projectIds, deltaMinutes);
    if (date === todayStr()) {
      for (const projectId of projectIds as number[]) timer.resyncProjectTotal(projectId);
      broadcast('timer:update', timer.getState());
    }
  });

  handle('holidays:countries', () => listCountries());
  handle('holidays:states', (_e, country: string) => listStates(country));

  handle('leave:summary', (_e, month: string) => db.getLeaveSummary(month));
  handle('leave:list', () => db.listLeave());
  handle('leave:add', (_e, type, start: string, end: string, half: boolean) => {
    const record = db.addLeave(type, start, end, half);
    broadcast('projects:changed'); // the leave project may have just been created
    if (todayStr() >= record.startDate && todayStr() <= record.endDate) broadcast('timer:update', timer.getState());
    return record;
  });
  handle('leave:delete', (_e, id: number) => {
    db.deleteLeave(id);
    broadcast('projects:changed');
    broadcast('timer:update', timer.getState());
  });

  handle('notes:list', (_e, date, projectId) => db.listNotes(date, projectId));
  handle('notes:add', (_e, date, projectId, text) => db.addNote(date, projectId, text));
  handle('notes:update', (_e, id, text) => db.updateNote(id, text));
  handle('notes:delete', (_e, id) => db.deleteNote(id));

  handle('settings:get', () => db.getSettings());
  handle('settings:update', (_e, patch) => {
    const updated = db.updateSettings(patch);
    if ('startWithWindows' in patch) {
      app.setLoginItemSettings({ openAtLogin: !!patch.startWithWindows });
    }
    if (overlayWindow) {
      if ('overlayAlwaysOnTop' in patch) overlayWindow.setAlwaysOnTop(!!patch.overlayAlwaysOnTop, 'screen-saver');
      if ('overlayCompact' in patch) {
        resizeOverlayWindow(patch.overlayCompact ? 340 : 320, patch.overlayCompact ? 44 : 220);
        broadcast('overlay:compactChanged', patch.overlayCompact);
      }
      if ('overlayOpacity' in patch) overlayWindow.setOpacity(updated.overlayOpacity);
    }
    if ('calendarIcsUrl' in patch) calendar.refresh();
    broadcast('settings:changed', updated);
    return updated;
  });

  handle('targets:getDailyStatus', (_e, date) => db.getDailyTargetStatus(date));
  handle('targets:setDailyOverride', (_e, date, minutes) => db.setDailyTargetOverride(date, minutes));
  handle('targets:getMonthly', (_e, month) => db.getMonthlyTargetMinutes(month));
  handle('targets:setMonthlyOverride', (_e, month, minutes) => db.setMonthlyTargetOverride(month, minutes));

  handle('day:getFirstStart', (_e, date) => db.getDayFirstStartedAt(date));
  handle('day:isWorkingDay', (_e, date: string) => db.isWorkingDay(date));

  handle('review:dismiss', () => {
    reviewOpen = false;
    broadcast('review:dismissed');
    if (pendingQuit) {
      pendingQuit = false;
      doQuit();
    }
  });

  handle('sessions:list', (_e, date: string) => db.listSessionsForDate(date));
  handle('sessions:reallocate', (_e, sessionId: number, startIso: string, endIso: string, toProjectId: number) => {
    const session = db.getSessionById(sessionId);
    const { activeProjectId, status } = timer.getState();
    const isToday = session?.date === todayStr();
    const touchesActiveToday = isToday && (session?.projectId === activeProjectId || toProjectId === activeProjectId);
    // The running timer keeps stretching its open session row to "now" on every flush, which would
    // grow a retagged/shrunk row back over the reassigned slice. If this session could be that row,
    // close it first (pause flushes and drops the open row) and open a fresh one afterwards.
    const reopenSession = isToday && status === 'running' && session?.projectId === activeProjectId;
    if (reopenSession) timer.pause();
    else if (touchesActiveToday) timer.flushActive();
    let applied: boolean;
    try {
      applied = db.reallocateSessionSlice(sessionId, startIso, endIso, toProjectId);
    } finally {
      if (reopenSession) timer.resume();
    }
    if (touchesActiveToday && activeProjectId !== null) {
      timer.resyncProjectTotal(activeProjectId);
      broadcast('timer:update', timer.getState());
    }
    return applied;
  });

  handle('timer:getState', () => timer.getState());
  handle('timer:start', (_e, projectId) => {
    closeReviewSilently(); // resuming while a card is open counts as dismissing it
    timer.start(projectId);
    attention.notifyManualStart();
    broadcast('timer:update', timer.getState());
  });
  handle('timer:pause', () => {
    timer.pause();
    attention.notifyManualPause();
    broadcast('timer:update', timer.getState());
  });
  handle('timer:resume', () => {
    timer.resume();
    attention.notifyManualResume();
    broadcast('timer:update', timer.getState());
  });
  handle('timer:stop', () => {
    timer.stop();
    attention.notifyStop();
    broadcast('timer:update', timer.getState());
    showConfetti();
    if (!reviewOpen) {
      reviewOpen = true;
      broadcast('review:show', buildDayReview(false));
    }
  });
  handle('timer:unfinish', () => {
    timer.unfinish();
    broadcast('timer:update', timer.getState());
  });
  handle('timer:switch', (_e, projectId) => {
    closeReviewSilently(); // resuming while a card is open counts as dismissing it
    const wasIdle = timer.getState().status === 'idle';
    timer.switchProject(projectId);
    attention.notifySwitch(wasIdle);
    broadcast('timer:update', timer.getState());
  });
  handle('timer:snoozeBreak', (_e, remindInMinutes?: number) => {
    attention.snoozeBreak(remindInMinutes);
  });
  handle('timer:resolveIdle', (_e, discard: boolean) => {
    attention.resolveIdle(discard);
  });
  handle('timer:resolveResume', (_e, discard: boolean) => {
    attention.resolveResume(discard);
  });
  handle('timer:resolveMeeting', () => {
    attention.resolveMeeting();
  });

  handle('dashboard:getMonthlySummary', (_e, month) => db.getMonthlySummary(month));
  handle('notes:listForMonth', (_e, month) => db.listNotesForMonth(month));
  handle('projects:history', (_e, projectId) => db.getProjectHistory(projectId));

  handle('export:pdf', async (_e, month) => {
    const { filePath, canceled } = await dialog.showSaveDialog(mainWindow!, {
      title: 'Export monthly report',
      defaultPath: `${exportPrefix()}_${month}.pdf`,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (canceled || !filePath) return { ok: false, error: 'Export cancelled' };
    try {
      const printWin = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, 'preload.js') } });
      loadWindow(printWin, 'index.html', `?print=${month}`);
      await new Promise((resolve) => printWin.webContents.once('did-finish-load', () => resolve(undefined)));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const pdfBuffer = await printWin.webContents.printToPDF({ printBackground: true, pageSize: 'A4', landscape: true });
      const fs = await import('node:fs/promises');
      await fs.writeFile(filePath, pdfBuffer);
      printWin.destroy();
      return { ok: true, filePath };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? 'PDF export failed' };
    }
  });

  handle('backup:database', async () => {
    const { filePath, canceled } = await dialog.showSaveDialog(mainWindow!, {
      title: 'Back up database',
      defaultPath: `shelltime-backup-${todayStr()}.db`,
      filters: [{ name: 'SQLite database', extensions: ['db'] }],
    });
    if (canceled || !filePath) return { ok: false, error: 'Backup cancelled' };
    await db.backupDatabase(filePath);
    return { ok: true, filePath };
  });

  handle('export:xlsx', async (_e, month: string) => {
    const { filePath, canceled } = await dialog.showSaveDialog(mainWindow!, {
      title: 'Export timesheet (Excel)',
      defaultPath: `${exportPrefix()}_${month}.xlsx`,
      filters: [{ name: 'Excel workbook', extensions: ['xlsx'] }],
    });
    if (canceled || !filePath) return { ok: false, error: 'Export cancelled' };
    const { buildTimesheetWorkbook } = await import('./timesheetXlsx');
    const settings = db.getSettings();
    const buffer = await buildTimesheetWorkbook(
      db.getMonthlySummary(month),
      settings.userName?.trim() || 'Shelltime',
      settings.exportTimeFormat,
    );
    const fs = await import('node:fs/promises');
    await fs.writeFile(filePath, buffer);
    return { ok: true, filePath };
  });

  handle('export:print', async (_e, month) => {
    const printWin = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, 'preload.js') } });
    loadWindow(printWin, 'index.html', `?print=${month}`);
    await new Promise((resolve) => printWin.webContents.once('did-finish-load', () => resolve(undefined)));
    await new Promise((resolve) => setTimeout(resolve, 300));
    printWin.webContents.print({ printBackground: true, landscape: true }, () => printWin.destroy());
  });

  handle('overlay:setCompact', (_e, compact) => {
    db.updateSettings({ overlayCompact: compact });
    resizeOverlayWindow(compact ? 340 : 320, compact ? 44 : 220);
    broadcast('overlay:compactChanged', compact);
  });
  // Temporarily grow/shrink the overlay height (e.g. to show the compact-mode switch dropdown) without changing compact state.
  handle('overlay:setHeight', (_e, height: number) => {
    if (!overlayWindow) return;
    const [w] = overlayWindow.getSize();
    resizeOverlayWindow(w, Math.round(height));
  });
  // Custom drag: the renderer distinguishes click vs drag, then repositions the frameless window here.
  handle('overlay:setPosition', (_e, x: number, y: number) => {
    if (!overlayWindow) return;
    // setBounds (not setPosition) pins the size explicitly on every move — setPosition alone lets
    // Windows DPI rounding drift inflate a frameless non-resizable window while it's being dragged.
    overlayWindow.setBounds({ x: Math.round(x), y: Math.round(y), ...overlayExpectedSize });
    if (overlaySaveTimeout) clearTimeout(overlaySaveTimeout);
    overlaySaveTimeout = setTimeout(() => db.updateSettings({ overlayPosition: { x: Math.round(x), y: Math.round(y) } }), 400);
  });
  handle('overlay:openMainWindow', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
  handle('overlay:show', () => {
    if (!overlayWindow) return;
    const alreadyVisible = overlayWindow.isVisible();
    overlayWindow.show();
    const settings = db.getSettings();
    const w = settings.overlayCompact ? 340 : 320;
    const h = settings.overlayCompact ? 44 : 220;
    resizeOverlayWindow(w, h);
    overlayWindow.setOpacity(settings.overlayOpacity);
    // Clicking "Pop out" when it's already showing means "I lost it" — recenter on the cursor's screen.
    if (alreadyVisible) {
      const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const x = Math.round(workArea.x + (workArea.width - w) / 2);
      const y = Math.round(workArea.y + (workArea.height - h) / 2);
      overlayWindow.setBounds({ x, y, ...overlayExpectedSize });
      overlayWindow.focus();
      db.updateSettings({ overlayPosition: { x, y } });
    }
  });
  handle('overlay:hide', () => overlayWindow?.hide());

  handle('app:getDataPath', () => app.getPath('userData'));
  handle('app:openDataFolder', () => shell.openPath(app.getPath('userData')));
  handle('app:getVersion', () => app.getVersion());
  handle('app:getLastSeenVersion', () => db.getLastSeenVersion());
  handle('app:setLastSeenVersion', (_e, version: string) => db.setLastSeenVersion(version));
}

app.whenReady().then(() => {
  const userDataDir = app.getPath('userData');
  db.initDb(userDataDir);

  const settings = db.getSettings();
  app.setLoginItemSettings({ openAtLogin: settings.startWithWindows });

  timer = new TimerEngine({
    onUpdate: (state) => {
      broadcast('timer:update', state);
      maybePromptRestart();
    },
  });

  calendar = new CalendarMonitor(() => db.getSettings().calendarIcsUrl);
  calendar.start();

  attention = new AttentionMonitor(
    timer,
    {
      onIdlePrompt: (payload) => {
        showOverlayForPrompt();
        broadcast('idle:prompt', payload);
      },
      onIdleResolved: () => broadcast('idle:resolved'),
      onResumePrompt: (payload) => {
        showOverlayForPrompt();
        broadcast('resume:prompt', payload);
      },
      onResumeResolved: () => broadcast('resume:resolved'),
      onBreakPrompt: (minutesWorked) => {
        showOverlayForPrompt(); // the break panel only renders in the overlay
        broadcast('break:prompt', minutesWorked);
      },
      onBreakDismissed: () => broadcast('break:dismissed'),
      onMeetingPrompt: (payload) => {
        showOverlayForPrompt();
        broadcast('meeting:prompt', payload);
      },
      onMeetingDismissed: () => broadcast('meeting:dismissed'),
      onStateChange: () => broadcast('timer:update', timer.getState()),
    },
    {
      getSettings: () => db.getSettings(),
      powerMonitor,
      calendar: { isBusy: (at) => calendar.isBusy(at), currentBusyBlock: (at) => calendar.currentBusyBlock(at) },
      shouldSuggestMeetingSwitch,
    }
  );

  registerIpc();
  createMainWindow();
  createOverlayWindow();
  createConfettiWindow();
  const rebuildTrayMenu = createTray();
  setInterval(rebuildTrayMenu, 5000);
  setupAutoUpdate();

  // Sleep/resume can leave the compositor showing a stale (black) transparent surface — nudge it
  // to repaint if the overlay is visible.
  powerMonitor.on('resume', () => {
    if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
      overlayWindow.setOpacity(db.getSettings().overlayOpacity);
      overlayWindow.webContents.invalidate();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    else mainWindow?.show();
  });
});

app.on('before-quit', () => {
  (app as any).isQuitting = true;
  // Persist any in-flight timer seconds so quitting mid-session doesn't lose them.
  timer?.flushActive();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
