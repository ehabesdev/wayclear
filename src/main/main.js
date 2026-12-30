'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const electron = require('electron');

const { NAME, ID } = require('./core/product');

// Bu değişken başka bir Electron programının uçbiriminden miras kalabilir; o kipte pencere açılamaz.
if (typeof electron === 'string' || !electron.app) {
  process.stderr.write(`${NAME} cannot start while ELECTRON_RUN_AS_NODE is set.\n`);
  process.exit(1);
}

const { app, BrowserWindow, Menu, Tray, nativeImage, nativeTheme, powerMonitor, shell } = electron;

/**
 * Kurulum programının kullandığı komutlar:
 *   --quit       çalışan kopyayı düzgün kapatır ve kapanmasını bekler
 *   --uninstall  ayrıca Windows'ta değiştirilen her şeyi geri alır
 */
const command = ['--quit', '--uninstall'].find((name) => process.argv.includes(name));

// Veri klasörünün adı buradan gelir; geçiş, ayarlar okunmadan önce yapılır.
app.setName(ID);
if (!command) require('./core/migrate').run();

const store = require('./core/store');
const paths = require('./core/paths');
const log = require('./core/logger');
const language = require('./core/language');
const { say } = language;
const sidestore = require('./core/sidestore');
const controller = require('./controller');
const doh = require('./dns/doh');
const certwatch = require('./net/certwatch');
const health = require('./net/health');
const filterLists = require('./rules/filterlists');
const sysproxy = require('./system/sysproxy');
const windows = require('./system/windows');
const ipc = require('./ipc');

const ASSETS = path.join(__dirname, '..', '..', 'assets');
const PAGE = pathToFileURL(path.join(__dirname, '..', 'renderer', 'index.html')).href;
const isDev = process.argv.includes('--dev');

/** Kapanışta Windows ayarlarının geri alınması için tanınan süre; izin penceresi de buna sığar. */
const SHUTDOWN_MS = 40_000;
const COMMAND_MS = 50_000;
const CERT_SWEEP_MS = 6 * 60 * 60_000;

/** Arayüzün renkleri (style.css): `paper` ilk boyamadan önce görünür, `ink` pencere düğmelerinin rengidir. */
const COLORS = { light: { paper: '#F1F6F4', ink: '#243B43' }, dark: { paper: '#2C3C43', ink: '#D7E2E2' } };

let mainWindow = null;
let tray = null;
let trayState = '';
let quitting = false;

if (command) {
  runCommand(command).then((code) => app.exit(code), () => app.exit(1));
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, _argv, _cwd, data) => { if (data?.command) app.quit(); else showWindow(); });
  app.on('before-quit', (event) => { event.preventDefault(); quit(); });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(open);
}

async function runCommand(name) {
  const limit = Date.now() + COMMAND_MS;
  while (!app.requestSingleInstanceLock({ command: name })) {
    if (Date.now() > limit) return 1;
    await new Promise((resolve) => { setTimeout(resolve, 400); });
  }
  // Hiç açılmamış program Windows'ta bir şey değiştirmemiştir; ayar dosyası da oluşturulmaz.
  if (name === '--uninstall' && fs.existsSync(paths.configFile())) {
    await app.whenReady();
    store.load();
    await controller.removeTraces();
    await sysproxy.settled();
  }
  return 0;
}

// -------------------------------------------------------------------- açılış

async function open() {
  log.attachDisk(paths.logsDir());
  log.setLevel(isDev ? 'debug' : 'info');
  log.info('app', `${NAME} ${app.getVersion()} starting`, { electron: process.versions.electron });

  process.on('uncaughtException', (err) => log.error('app', err));
  process.on('unhandledRejection', (reason) => log.error('app', reason instanceof Error ? reason : String(reason)));

  store.load();
  applyTheme();
  store.on('changed', () => { applyTheme(); refreshTray(); });
  nativeTheme.on('updated', () => mainWindow?.setTitleBarOverlay(titleBar()));
  powerMonitor.on('resume', () => doh.reset());

  Menu.setApplicationMenu(null);
  ipc.register();
  createWindow();
  createTray();

  await Promise.all([controller.cleanStart(), filterLists.warmUp()]).catch((err) => log.error('app', err));
  filterLists.startAutoUpdate();
  health.start();
  const sweep = () => certwatch.sweep().catch((err) => log.debug('certificate', err.message));
  setTimeout(sweep, 60_000).unref();
  setInterval(sweep, CERT_SWEEP_MS).unref();
}

/** Ağ ayarları geri alınmadan süreç bitmez; ikinci bir çıkış isteği de bunu kesemez. */
async function quit() {
  if (quitting) return;
  quitting = true;
  log.info('app', 'Quitting');
  try {
    const late = Symbol('late');
    const outcome = await Promise.race([
      controller.shutdown(),
      new Promise((resolve) => { setTimeout(() => resolve(late), SHUTDOWN_MS); }),
    ]);
    if (outcome === late) log.error('app', 'Windows settings were not restored in time; trying again at the next start');
  } catch (err) {
    log.error('app', err);
  }
  store.saveNow();
  sidestore.flushAll();
  tray?.destroy();
  await sysproxy.settled();
  app.exit(0);
}

// -------------------------------------------------------------------- pencere

function applyTheme() {
  const { theme } = store.get().ui;
  const source = theme === 'light' || theme === 'dark' ? theme : 'system';
  if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
}

const colors = () => (nativeTheme.shouldUseDarkColors ? COLORS.dark : COLORS.light);
/** Düğmelerin arkası saydamdır; arayüzün şeridi altlarından görünür. */
const titleBar = () => ({ color: '#00000000', symbolColor: colors().ink, height: 40 });

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 860,
    minHeight: 600,
    show: false,
    title: NAME,
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBar(),
    backgroundColor: colors().paper,
    icon: path.join(ASSETS, 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  const { webContents } = mainWindow;

  // Boyanmadan gösterilirse boş bir kare parlar.
  mainWindow.once('ready-to-show', () => { if (!store.get().ui.startMinimized) mainWindow.show(); });
  mainWindow.on('close', (event) => {
    if (quitting || !store.get().ui.closeToTray) return;
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  // Windows oturumu kapanıyor: yalnızca birkaç saniye var. Yetişmeyen DNS'i geri alma görevi düzeltir.
  mainWindow.on('session-end', () => { windows.stopAsking(); quit(); });

  webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  webContents.on('will-navigate', (event) => event.preventDefault());
  webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));

  webContents.on('console-message', ({ level, message, sourceId, lineNumber }) => {
    if (level === 'error') log.error('ui', message, { source: `${path.basename(sourceId || '')}:${lineNumber}` });
  });
  webContents.on('preload-error', (_event, _file, err) => log.error('ui', err));
  webContents.on('render-process-gone', (_event, details) => {
    log.error('ui', `Window process ended: ${details.reason}`);
    if (!quitting && details.reason !== 'clean-exit') webContents.reload();
  });

  mainWindow.loadURL(PAGE);
  if (isDev) webContents.openDevTools({ mode: 'detach' });
}

function showWindow() {
  if (!mainWindow) { createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// --------------------------------------------------------------------- tepsi

function createTray() {
  tray = new Tray(trayImage(false));
  tray.on('click', showWindow);
  controller.on('state', refreshTray);
  refreshTray();
}

function trayImage(active) {
  return nativeImage.createFromPath(path.join(ASSETS, active ? 'tray-on.ico' : 'tray-off.ico'));
}

function refreshTray() {
  if (!tray || quitting) return;
  const { active, busy, pausedUntil } = controller;
  const state = `${language.current()}|${active}|${busy}|${pausedUntil}`;
  if (state === trayState) return;
  trayState = state;

  const time = pausedUntil && new Date(pausedUntil).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const text = active ? say(`${NAME} is on`, `${NAME} açık`)
    : time ? say(`${NAME} is paused until ${time}`, `${NAME} duraklatıldı, ${time} olunca açılır`)
      : say(`${NAME} is off`, `${NAME} kapalı`);
  tray.setImage(trayImage(active));
  tray.setToolTip(text);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: text, enabled: false },
    { type: 'separator' },
    { label: active ? say('Turn off', 'Kapat') : say('Turn on', 'Aç'), enabled: !busy, click: () => controller.toggle() },
    ...(active ? [{ label: say('Pause for 5 minutes', '5 dakika duraklat'), enabled: !busy, click: () => controller.pause() }] : []),
    ...(time ? [{ label: say('Stay off', 'Kapalı kalsın'), enabled: !busy, click: () => controller.stop() }] : []),
    { label: say('Open window', 'Pencereyi aç'), click: showWindow },
    { type: 'separator' },
    { label: say('Quit', 'Çıkış'), click: () => app.quit() },
  ]));
}
