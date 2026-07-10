const { app, BrowserWindow, desktopCapturer, ipcMain, session, systemPreferences, shell, dialog, Tray, Menu, nativeImage, screen, globalShortcut } = require('electron');
const { spawn } = require('child_process');
const https = require('https');
const fs = require('fs');
const path = require('path');

// Prevent multiple instances from fighting over the audio session
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); }

// Prevent Chromium from throttling background/occluded windows (critical for wallpaper mode)
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// ── Performance tuning (Apple Silicon target) ─────────────
// NOTE: v1.6.0 added aggressive RAM-reduction flags (in-process-gpu, low-power GPU,
// software 2D canvas, --optimize-for-size, a tiny V8 heap). On an M-series Mac those
// trade a powerful GPU and plenty of RAM for stutter and GC pauses — exactly backwards.
// We keep the FREE wins (killing unused background services) and drop the ones that cost frames.
//
// GPU stays in its own process (Chromium default) so GPU submission runs in parallel
// with the main thread — this is the single biggest smoothness win vs in-process-gpu.
// The 2D overlay stays GPU-accelerated (no disable-accelerated-2d-canvas).

// Kill unused Chromium background services — pure RAM/startup wins, no frame cost
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('no-pings');
app.commandLine.appendSwitch('no-first-run');
// Zero disk/HTTP cache — this is a local-file-only app
app.commandLine.appendSwitch('disk-cache-size', '1');
app.commandLine.appendSwitch('disable-http-cache');
// Disable unused Chromium features that each consume RAM (no frame cost).
// AudioServiceOutOfProcess: merge the audio service into the browser process — saves a
// whole utility process (~50MB). Audio here is a light FFT, so in-process has no frame cost.
app.commandLine.appendSwitch('disable-features',
    'MediaRouter,OptimizationHints,TranslateUI,AutofillServerCommunication,' +
    'HardwareMediaKeyHandling,MediaSessionService,GlobalMediaControls,' +
    'BackgroundSync,NotificationTriggers,IdleDetection,' +
    'AudioServiceOutOfProcess');
// Bigger V8 young generation → far fewer scavenge GCs → no per-frame GC stutter.
// The render loop allocates short-lived objects each frame; a 16MB semi-space thrashed
// the collector. We do NOT use --optimize-for-size (it de-tunes the hot physics/draw loops)
// and we do NOT cap old-space (this app's live heap is small and self-limiting).
app.commandLine.appendSwitch('js-flags', '--max-semi-space-size=64');

let mainWindow;
let audioProcess = null;
let nowPlayingProcess = null;
let tray = null;
let wallpaperMode = false;
let wallpaperWindow = null; // separate desktop-level window
let mousePoller = null; // interval for polling cursor in wallpaper mode

// Wallpaper mode relies on type: 'desktop' + setSimpleFullScreen + setVisibleOnAllWorkspaces,
// which only fully work on macOS. Windows has no desktop-window type (WorkerW reparenting
// would need a native helper), and Linux/Wayland has no portable equivalent. Gate the UI
// so users on unsupported platforms don't get a broken / floating fullscreen window.
const WALLPAPER_SUPPORTED = process.platform === 'darwin';

// ── Update check (notify + open download page) ─────────────
// We ship ad-hoc-signed (no Apple Developer ID), so Squirrel.Mac in-place auto-update
// can't work — it requires a Developer ID signature. Instead we poll the GitHub Releases
// API, and if a newer version exists, notify the user and open the download page. No
// dependency, no signing required. (This replaces electron-updater, which silently no-op'd.)
const GITHUB_REPO = 'Keshav-Madhav/grid-visualizer';
const RELEASES_PAGE = `https://github.com/${GITHUB_REPO}/releases/latest`;

function parseVersion(v) {
    return String(v || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
}
function isNewerVersion(remote, local) {
    const r = parseVersion(remote), l = parseVersion(local);
    for (let i = 0; i < Math.max(r.length, l.length); i++) {
        const a = r[i] || 0, b = l[i] || 0;
        if (a !== b) return a > b;
    }
    return false;
}
function fetchLatestRelease() {
    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname: 'api.github.com',
            path: `/repos/${GITHUB_REPO}/releases/latest`,
            headers: { 'User-Agent': 'Grid-Visualizer', 'Accept': 'application/vnd.github+json' },
            timeout: 10000
        }, (res) => {
            let body = '';
            res.on('data', (c) => body += c);
            res.on('end', () => {
                if (res.statusCode !== 200) { reject(new Error('HTTP ' + res.statusCode)); return; }
                try {
                    const j = JSON.parse(body);
                    resolve({ version: (j.tag_name || '').replace(/^v/, ''), url: j.html_url || RELEASES_PAGE });
                } catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.end();
    });
}
// notify=true shows a dialog when an update exists (used at startup + manual check).
// Returns { version } (newer version string or null), or { error }.
async function checkForUpdatesManual({ notify } = {}) {
    try {
        const latest = await fetchLatestRelease();
        const current = app.getVersion();
        if (latest.version && isNewerVersion(latest.version, current)) {
            const win = getActiveWindow();
            if (win) win.webContents.send('update-status', { status: 'available', version: latest.version, url: latest.url });
            if (notify) {
                const { response } = await dialog.showMessageBox(win || undefined, {
                    type: 'info',
                    title: 'Update Available',
                    message: `Grid Visualizer ${latest.version} is available.`,
                    detail: `You're on ${current}. Click Download to get it from GitHub, then drag the new app into Applications.`,
                    buttons: ['Download', 'Later'],
                    defaultId: 0,
                    cancelId: 1
                });
                if (response === 0) shell.openExternal(latest.url || RELEASES_PAGE);
            }
            return { version: latest.version, url: latest.url };
        }
        return { version: null };
    } catch (e) {
        console.log('update check failed:', e.message);
        return { error: e.message };
    }
}

// ── Crash Loop Guard ──────────────────────────────────────
// Default Electron behavior is to show a modal dialog for every uncaughtException.
// If the error is inside a setInterval, the dialog re-appears every tick — the user
// gets trapped clicking OK forever. This guard shows the dialog once, then force-quits
// if the same error keeps firing (i.e. we're stuck in a crash loop).
const _recentErrors = []; // timestamps of recent uncaught errors
process.on('uncaughtException', (err) => {
    const now = Date.now();
    _recentErrors.push(now);
    // Keep only errors from the last 5 seconds
    while (_recentErrors.length && now - _recentErrors[0] > 5000) _recentErrors.shift();

    console.error('[uncaughtException]', err);

    // 3+ errors in 5s = crash loop, exit immediately without dialog
    if (_recentErrors.length >= 3) {
        console.error('[crash-loop] exiting to break loop');
        app.exit(1);
        return;
    }

    // Show a single non-blocking dialog with a Quit option so the user can bail out.
    // dialog.showMessageBox returns a promise — clicking OK doesn't block the event loop.
    dialog.showMessageBox({
        type: 'error',
        title: 'Grid Visualizer — Error',
        message: 'An unexpected error occurred.',
        detail: String(err && err.stack || err),
        buttons: ['Quit', 'Continue'],
        defaultId: 0,
        cancelId: 0
    }).then(({ response }) => {
        if (response === 0) app.exit(1);
    }).catch(() => { app.exit(1); });
});

// In packaged app, extraResources land under process.resourcesPath
function getNativeBinaryPath() {
    const packaged = path.join(process.resourcesPath, 'native', 'capture-audio');
    const dev = path.join(__dirname, 'native', 'capture-audio');
    return app.isPackaged ? packaged : dev;
}

function killAudioProcess() {
    if (audioProcess) {
        audioProcess.kill();
    }
}

const appIconPath = path.join(__dirname, 'build',
    process.platform === 'win32' ? 'icon.ico' : 'icon.png');

function createWindow() {
    mainWindow = new BrowserWindow({
        title: 'Grid Visualizer',
        width: 1280,
        height: 800,
        backgroundColor: '#000',
        icon: appIconPath,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: false,
            enableWebSQL: false
        }
    });

    mainWindow.loadFile('index.html');
    // On Windows/Linux, hide the default menu bar (macOS menu bar is always global)
    if (process.platform !== 'darwin') mainWindow.setMenuBarVisibility(false);

    mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.key === 'F11') mainWindow.setFullScreen(!mainWindow.isFullScreen());
        if (input.key === 'F12') mainWindow.webContents.toggleDevTools();
    });

    // Pause the main window's render loop whenever it isn't visible — minimized, hidden,
    // or hidden behind the wallpaper window during wallpaper mode. It renders nothing the
    // user can see, so this reclaims its CPU/GPU. (The global anti-throttle switches keep
    // Chromium from auto-pausing it, so we drive it explicitly. The wallpaper window is a
    // separate window with backgroundThrottling:false and keeps running.)
    const setMainPaused = (paused) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('set-paused', paused);
    };
    mainWindow.on('hide', () => setMainPaused(true));
    mainWindow.on('minimize', () => setMainPaused(true));
    mainWindow.on('show', () => setMainPaused(false));
    mainWindow.on('restore', () => setMainPaused(false));
}

// Focus existing window if a second instance launches
app.on('second-instance', () => {
    if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    }
});

// Auto-grant media permissions (mic, screen capture)
app.whenReady().then(async () => {
    // Don't prompt for mic at startup — let the user trigger it via Space key.
    // The permission dialog will appear naturally when they first activate audio.

    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
        const allowed = ['media', 'display-capture', 'mediaKeySystem'].includes(permission);
        callback(allowed);
    });

    // Set macOS dock icon (needed in dev mode; packaged .app uses .icns from bundle)
    if (process.platform === 'darwin' && app.dock) {
        app.dock.setIcon(nativeImage.createFromPath(appIconPath));
    }

    createWindow();
    setupTray();
    setupAppMenu();

    // Global shortcut to toggle wallpaper mode from anywhere (macOS only — see WALLPAPER_SUPPORTED)
    if (WALLPAPER_SUPPORTED) {
        globalShortcut.register('CommandOrControl+Shift+W', () => {
            toggleWallpaperMode();
        });
    }

    // ── Update check (GitHub Releases) ─────────────────────
    // Notify only if a newer version exists; give the app a few seconds to settle first.
    setTimeout(() => { checkForUpdatesManual({ notify: true }); }, 4000);
});

// ── Manual update check from renderer ─────────────────────────
// Returns { version } (newer version or null) / { error }. No dialog — the renderer
// decides what to show. (Renderer currently doesn't call this, but the API is kept.)
ipcMain.handle('check-for-update', async () => {
    return checkForUpdatesManual({ notify: false });
});

ipcMain.handle('get-app-version', () => app.getVersion());

// ── Permission dialogs ─────────────────────────────────────

ipcMain.handle('check-permissions', () => {
    if (process.platform !== 'darwin') return { microphone: 'granted', screen: 'granted' };
    return {
        microphone: systemPreferences.getMediaAccessStatus('microphone'),
        screen: systemPreferences.getMediaAccessStatus('screen')
    };
});

ipcMain.handle('show-permission-dialog', async (event, type) => {
    const isMic = type === 'microphone';
    const result = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: isMic ? 'Microphone Access Required' : 'Screen Recording Required',
        message: isMic
            ? 'Grid Visualizer needs microphone access to visualize audio.'
            : 'Grid Visualizer needs Screen Recording permission to capture system audio.',
        detail: isMic
            ? 'Click "Open Settings" and enable Electron under Microphone.\nThen click "Try Again".'
            : 'Click "Open Settings" and enable Electron under Screen Recording.\nYou may need to restart the app after enabling.',
        buttons: ['Open Settings', 'Try Again', 'Cancel'],
        defaultId: 0
    });

    if (result.response === 0) {
        shell.openExternal(isMic
            ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
            : 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
        );
    }

    // 0 = opened settings, 1 = try again, 2 = cancel
    return result.response;
});

// ── Native system audio via ScreenCaptureKit ───────────────

ipcMain.handle('has-native-audio', () => {
    return process.platform === 'darwin' && fs.existsSync(getNativeBinaryPath());
});

ipcMain.handle('start-system-audio', () => {
    if (audioProcess) return { ok: true };

    audioProcess = spawn(getNativeBinaryPath());

    audioProcess.on('error', (err) => {
        console.error('capture-audio spawn error:', err.message);
        audioProcess = null;
        const win = getActiveWindow();
        if (win) win.webContents.send('system-audio-error', err.message);
    });

    audioProcess.stdout.on('data', (chunk) => {
        const win = getActiveWindow();
        if (win) win.webContents.send('system-audio-data', chunk);
    });

    audioProcess.stderr.on('data', (data) => {
        const msg = data.toString().trim();
        console.log('capture-audio:', msg);
        if (msg.includes('declined TCCs') || msg.includes('-3801')) {
            const win = getActiveWindow();
            if (win) win.webContents.send('system-audio-permission-denied');
        }
    });

    audioProcess.on('exit', () => {
        audioProcess = null;
        const win = getActiveWindow();
        if (win) win.webContents.send('system-audio-stopped');
    });

    return { ok: true };
});

ipcMain.handle('stop-system-audio', () => {
    killAudioProcess();
    return { ok: true };
});

// ── Fullscreen toggle ────────────────────────────────────────

ipcMain.handle('toggle-fullscreen', () => {
    if (wallpaperMode) return false; // no fullscreen in wallpaper mode
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
    return mainWindow.isFullScreen();
});

// ── Window transparency ──────────────────────────────────────

ipcMain.handle('set-transparency', (event, enabled) => {
    if (wallpaperMode) return; // ignore in wallpaper mode
    mainWindow.setOpacity(enabled ? 0.65 : 1.0);
    mainWindow.setAlwaysOnTop(enabled, 'floating');
});

// ── Now Playing (MediaRemote private framework) ─────────────

function getNowPlayingBinaryPath() {
    const packaged = path.join(process.resourcesPath, 'native', 'now-playing');
    const dev = path.join(__dirname, 'native', 'now-playing');
    return app.isPackaged ? packaged : dev;
}

function killNowPlayingProcess() {
    if (nowPlayingProcess) {
        nowPlayingProcess.kill();
        nowPlayingProcess = null;
    }
}

ipcMain.handle('has-now-playing', () => {
    return process.platform === 'darwin' && fs.existsSync(getNowPlayingBinaryPath());
});

ipcMain.handle('start-now-playing', () => {
    if (nowPlayingProcess) return { ok: true };

    const binPath = getNowPlayingBinaryPath();
    if (!fs.existsSync(binPath)) return { ok: false };

    nowPlayingProcess = spawn(binPath);

    let buffer = '';
    nowPlayingProcess.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
            const win = getActiveWindow();
            if (line.trim() && win) {
                try {
                    const data = JSON.parse(line);
                    win.webContents.send('now-playing-data', data);
                } catch (e) { /* malformed JSON line */ }
            }
        }
    });

    nowPlayingProcess.on('error', () => { nowPlayingProcess = null; });
    nowPlayingProcess.on('exit', () => { nowPlayingProcess = null; });

    return { ok: true };
});

ipcMain.handle('stop-now-playing', () => {
    killNowPlayingProcess();
    return { ok: true };
});

// ── Desktop capturer fallback (Windows/Linux) ──────────────

ipcMain.handle('get-desktop-sources', async () => {
    const sources = await desktopCapturer.getSources({ types: ['screen'] });
    return sources.map(s => ({ id: s.id, name: s.name }));
});

// ── Wallpaper Mode ─────────────────────────────────────────

function enterWallpaperMode() {
    if (wallpaperMode) return;
    wallpaperMode = true;

    const display = screen.getPrimaryDisplay();
    const { bounds } = display;

    // Create a desktop-level window (type: 'desktop' places it behind icons)
    wallpaperWindow = new BrowserWindow({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        type: 'desktop',
        frame: false,
        titleBarStyle: 'hidden',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        skipTaskbar: true,
        enableLargerThanScreen: true,
        backgroundColor: '#000',
        hasShadow: false,
        roundedCorners: false,
        webPreferences: {
            backgroundThrottling: false,
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: false,
            enableWebSQL: false
        }
    });

    wallpaperWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });

    // Use simpleFullScreen to cover the entire display including menu bar area
    wallpaperWindow.setSimpleFullScreen(true);

    wallpaperWindow.loadFile('index.html');

    wallpaperWindow.webContents.on('did-finish-load', () => {
        wallpaperWindow.webContents.send('wallpaper-mode-changed', true);
    });

    wallpaperWindow.on('closed', () => {
        wallpaperWindow = null;
    });

    // Hide the main window (don't destroy — we restore it later)
    mainWindow.hide();

    // Poll mouse position since desktop windows don't receive mouse events
    // 32ms (~30fps) is plenty for cursor tracking in wallpaper mode — saves IPC overhead
    mousePoller = setInterval(() => {
        if (wallpaperWindow && !wallpaperWindow.isDestroyed()) {
            const point = screen.getCursorScreenPoint();
            wallpaperWindow.webContents.send('mouse-position', point.x, point.y);
        }
    }, 32);

    updateAudioTarget();
    updateTrayMenu();
}

function exitWallpaperMode() {
    if (!wallpaperMode) return;
    wallpaperMode = false;

    // Stop mouse polling
    if (mousePoller) {
        clearInterval(mousePoller);
        mousePoller = null;
    }

    // Destroy the desktop-level window
    if (wallpaperWindow && !wallpaperWindow.isDestroyed()) {
        wallpaperWindow.close();
        wallpaperWindow = null;
    }

    // Show the main window again
    mainWindow.show();
    mainWindow.focus();

    updateAudioTarget();
    mainWindow.webContents.send('wallpaper-mode-changed', false);
    updateTrayMenu();
}

// Route IPC data to whichever window is currently active
function getActiveWindow() {
    if (wallpaperMode && wallpaperWindow && !wallpaperWindow.isDestroyed()) {
        return wallpaperWindow;
    }
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
}

function updateAudioTarget() {
    // Audio and now-playing data handlers already use getActiveWindow() via send helpers
    // No re-wiring needed — the send calls in stdout handlers check getActiveWindow()
}

function toggleWallpaperMode() {
    if (!WALLPAPER_SUPPORTED) {
        dialog.showMessageBox({
            type: 'info',
            title: 'Wallpaper Mode',
            message: 'Wallpaper mode is macOS only in this release.',
            detail: 'Windows (WorkerW reparenting) and Linux (X11 / Wayland) support is planned for a future release.',
            buttons: ['OK'],
            defaultId: 0
        });
        return;
    }
    if (wallpaperMode) exitWallpaperMode();
    else enterWallpaperMode();
}

ipcMain.handle('toggle-wallpaper', () => {
    toggleWallpaperMode();
    return wallpaperMode;
});

ipcMain.handle('get-wallpaper-state', () => wallpaperMode);

// ── Tray Icon ──────────────────────────────────────────────

function createTrayIcon() {
    // macOS auto-selects @2x for Retina. "Template" suffix tells macOS to tint for dark/light.
    const iconPath = path.join(__dirname, 'build', 'trayTemplate.png');
    const img = nativeImage.createFromPath(iconPath);
    img.setTemplateImage(true);
    return img;
}

function sendTrayAction(action, value) {
    const w = getActiveWindow();
    if (w) w.webContents.send('tray-action', action, value);
}

// ── Resource Usage Tracking ─────────────────────────────────
let _lastCpuUsage = process.cpuUsage();
let _lastCpuTime = Date.now();
let _cpuPercent = 0;
let _totalMemMB = 0;

function getResourceStats() {
    const now = Date.now();
    const elapsed = (now - _lastCpuTime) * 1000; // to microseconds
    if (elapsed > 0) {
        const cpu = process.cpuUsage(_lastCpuUsage);
        _cpuPercent = Math.round(((cpu.user + cpu.system) / elapsed) * 100);
        _lastCpuUsage = process.cpuUsage();
        _lastCpuTime = now;
    }
    try {
        const metrics = app.getAppMetrics();
        let totalKB = 0;
        for (const m of metrics) totalKB += m.memory.workingSetSize || 0;
        _totalMemMB = Math.round(totalKB / 1024);
    } catch (e) { /* not available */ }
}

function updateTrayMenu() {
    if (!tray) return;
    getResourceStats();
    const contextMenu = Menu.buildFromTemplate([
        { label: `CPU: ${_cpuPercent}%  ·  RAM: ${_totalMemMB} MB`, enabled: false },
        { type: 'separator' },
        {
            label: WALLPAPER_SUPPORTED
                ? (wallpaperMode ? '✓ Wallpaper Mode' : 'Wallpaper Mode')
                : 'Wallpaper Mode (macOS only)',
            enabled: WALLPAPER_SUPPORTED,
            click: () => toggleWallpaperMode()
        },
        { type: 'separator' },
        {
            label: 'Wave Mode',
            submenu: [
                { label: 'Ripple',       click: () => sendTrayAction('mode', 1) },
                { label: 'Spiral',       click: () => sendTrayAction('mode', 2) },
                { label: 'Vortex',       click: () => sendTrayAction('mode', 3) },
                { label: 'Interference', click: () => sendTrayAction('mode', 4) },
                { label: 'Dipole',       click: () => sendTrayAction('mode', 5) },
                { label: 'Drift',        click: () => sendTrayAction('mode', 6) },
                { label: 'Gravity',      click: () => sendTrayAction('mode', 7) },
                { label: 'Rain',         click: () => sendTrayAction('mode', 8) },
                { label: 'Noise Field',  click: () => sendTrayAction('mode', 9) },
            ]
        },
        {
            label: 'Color Theme',
            submenu: [
                { label: 'Aurora',  click: () => sendTrayAction('theme', 0) },
                { label: 'Ocean',   click: () => sendTrayAction('theme', 1) },
                { label: 'Fire',    click: () => sendTrayAction('theme', 2) },
                { label: 'Neon',    click: () => sendTrayAction('theme', 3) },
                { label: 'Mono',    click: () => sendTrayAction('theme', 4) },
                { label: 'Pastel',  click: () => sendTrayAction('theme', 5) },
                { label: 'Sunset',  click: () => sendTrayAction('theme', 6) },
                { label: 'Matrix',  click: () => sendTrayAction('theme', 7) },
            ]
        },
        {
            label: 'Audio',
            submenu: [
                { label: 'Cycle Source (Off → Mic → System)', click: () => sendTrayAction('audio-cycle') },
                { label: 'Now Playing',  click: () => sendTrayAction('now-playing') },
            ]
        },
        {
            label: 'Effects',
            submenu: [
                { label: 'Color FX',        click: () => sendTrayAction('toggle', 'color') },
                { label: 'Size FX',         click: () => sendTrayAction('toggle', 'size') },
                { label: 'Color Band',      click: () => sendTrayAction('toggle', 'colorband') },
                { label: 'Freq Band Mode',  click: () => sendTrayAction('toggle', 'freqband') },
                { type: 'separator' },
                { label: 'Pause Physics',   click: () => sendTrayAction('toggle', 'physics') },
                { label: 'Clock Mode',      click: () => sendTrayAction('toggle', 'clock') },
            ]
        },
        { type: 'separator' },
        {
            label: 'Show Window',
            click: () => {
                if (wallpaperMode) exitWallpaperMode();
                mainWindow.show();
                mainWindow.focus();
            }
        },
        { label: 'Quit', click: () => app.quit() }
    ]);
    tray.setContextMenu(contextMenu);
}

function setupTray() {
    tray = new Tray(createTrayIcon());
    tray.setToolTip('Grid Visualizer');
    updateTrayMenu();
    // Rebuild menu on every click so CPU/RAM stats are fresh
    tray.on('mouse-enter', updateTrayMenu);
    tray.on('right-click', updateTrayMenu);
    tray.on('click', updateTrayMenu);
}

// ── macOS Application Menu ────────────────────────────────────

function setupAppMenu() {
    const isMac = process.platform === 'darwin';
    if (!isMac) return; // Windows/Linux use tray only

    const template = [
        {
            label: app.name,
            submenu: [
                { role: 'about' },
                { type: 'separator' },
                { role: 'hide' },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit' }
            ]
        },
        {
            label: 'View',
            submenu: [
                {
                    label: WALLPAPER_SUPPORTED ? 'Wallpaper Mode' : 'Wallpaper Mode (macOS only)',
                    accelerator: WALLPAPER_SUPPORTED ? 'CmdOrCtrl+Shift+W' : undefined,
                    enabled: WALLPAPER_SUPPORTED,
                    click: () => toggleWallpaperMode()
                },
                { type: 'separator' },
                {
                    label: 'Fullscreen',
                    accelerator: 'F',
                    click: () => { if (mainWindow) mainWindow.setFullScreen(!mainWindow.isFullScreen()); }
                },
                { type: 'separator' },
                { role: 'toggleDevTools' }
            ]
        },
        {
            label: 'Wave Mode',
            submenu: [
                { label: 'Ripple',       accelerator: '1', click: () => sendTrayAction('mode', 1) },
                { label: 'Spiral',       accelerator: '2', click: () => sendTrayAction('mode', 2) },
                { label: 'Vortex',       accelerator: '3', click: () => sendTrayAction('mode', 3) },
                { label: 'Interference', accelerator: '4', click: () => sendTrayAction('mode', 4) },
                { label: 'Dipole',       accelerator: '5', click: () => sendTrayAction('mode', 5) },
                { label: 'Drift',        accelerator: '6', click: () => sendTrayAction('mode', 6) },
                { label: 'Gravity',      accelerator: '7', click: () => sendTrayAction('mode', 7) },
                { label: 'Rain',         accelerator: '8', click: () => sendTrayAction('mode', 8) },
                { label: 'Noise Field',  accelerator: '9', click: () => sendTrayAction('mode', 9) },
            ]
        },
        {
            label: 'Theme',
            submenu: [
                { label: 'Aurora',  click: () => sendTrayAction('theme', 0) },
                { label: 'Ocean',   click: () => sendTrayAction('theme', 1) },
                { label: 'Fire',    click: () => sendTrayAction('theme', 2) },
                { label: 'Neon',    click: () => sendTrayAction('theme', 3) },
                { label: 'Mono',    click: () => sendTrayAction('theme', 4) },
                { label: 'Pastel',  click: () => sendTrayAction('theme', 5) },
                { label: 'Sunset',  click: () => sendTrayAction('theme', 6) },
                { label: 'Matrix',  click: () => sendTrayAction('theme', 7) },
            ]
        },
        {
            label: 'Audio',
            submenu: [
                { label: 'Cycle Source (Off → Mic → System)', accelerator: 'Space', click: () => sendTrayAction('audio-cycle') },
                { label: 'Now Playing', accelerator: 'N', click: () => sendTrayAction('now-playing') },
            ]
        },
        {
            label: 'Effects',
            submenu: [
                { label: 'Color FX',       click: () => sendTrayAction('toggle', 'color') },
                { label: 'Size FX',        click: () => sendTrayAction('toggle', 'size') },
                { label: 'Color Band',     click: () => sendTrayAction('toggle', 'colorband') },
                { label: 'Freq Band Mode', click: () => sendTrayAction('toggle', 'freqband') },
                { type: 'separator' },
                { label: 'Pause Physics', accelerator: 'P', click: () => sendTrayAction('toggle', 'physics') },
                { label: 'Clock Mode',   accelerator: 'K', click: () => sendTrayAction('toggle', 'clock') },
            ]
        },
        {
            label: 'Window',
            submenu: [
                { role: 'minimize' },
                { role: 'zoom' },
                { type: 'separator' },
                { role: 'front' }
            ]
        }
    ];

    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── Lifecycle ──────────────────────────────────────────────

app.on('before-quit', () => {
    killAudioProcess();
    killNowPlayingProcess();
    globalShortcut.unregisterAll();
    if (tray) { tray.destroy(); tray = null; }
});
process.on('exit', () => { killAudioProcess(); killNowPlayingProcess(); });

app.on('window-all-closed', () => {
    if (!wallpaperMode) app.quit();
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
