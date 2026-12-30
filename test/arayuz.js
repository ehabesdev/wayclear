'use strict';

/**
 * Arayüz, gerçek ayar deposu ve gerçek köprüyle açılır; yalnızca Windows'a ve
 * ağa dokunan işler sahtedir. Pencere görünmez.
 *   npx electron test/arayuz.js
 *   npx electron test/arayuz.js --goster [--tr]  örnek verilerle görünür pencere açar
 *   npx electron test/arayuz.js --resim          docs/img görüntülerini yeniler
 *   GORUNTU=<klasör> TEMA=dark DIL=tr npx electron test/arayuz.js   görüntü de alır
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { app, BrowserWindow, clipboard, dialog, nativeTheme, shell } = require('electron');

const SHOW = process.argv.includes('--goster');
const PICTURES = process.argv.includes('--resim');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayclear-test-'));
app.setPath('userData', dataDir);
if (!SHOW) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('force-device-scale-factor', process.env.OLCEK || (PICTURES ? '1.4' : '1.25'));
}
app.on('window-all-closed', () => { if (SHOW) app.quit(); });
app.on('quit', () => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* Chromium klasörü hâlâ tutuyor */ } });

const load = (name) => require(path.join(__dirname, '..', 'src', 'main', name));
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const cases = [];
const test = (name, run) => { if (!process.env.YALNIZ || name.includes(process.env.YALNIZ)) cases.push({ name, run }); };

const DAY = 24 * 60 * 60_000;
const calls = [];          // Windows'a ve ağa dokunacak olan işler buraya yazılır
const answers = {};        // ana makine → denetimin vereceği sonuç
const fakes = { start: null, diagnose: null, file: null };
let win;
let store; let controller; let ca; let sitecheck; let health; let proxyServer; let history;

// ------------------------------------------------------------------- hazırlık

const site = (host, more = {}) => ({ host, ...more, adblock: { enabled: false, ...more.adblock } });
const outcome = (entry, state, more = {}) => ({ siteId: entry.id, host: entry.host, state, at: Date.now(), ms: 240, status: 200, finalHost: entry.host, movedTo: null, similar: false, code: null, ...more });

/**
 * Örnek veri. `.example` uzantısı örneklere ayrılmıştır, gerçek bir site olamaz.
 * Engelli hizmetler ülkeden ülkeye değiştiği için iki dilin örnekleri ayrıdır.
 */
const NAMES = {
  en: { packs: ['instagram', 'x-twitter'], hosts: ['www.instagram.com', 'static.cdninstagram.com'], news: 'news.example', film: 'video.example', old: 'old-forum.example', moved: 'forum.example', down: 'radio.example', ad: 'ads.example' },
  tr: { packs: ['discord', 'roblox'], hosts: ['discord.com', 'gateway.discord.gg'], news: 'haber.example', film: 'video.example', old: 'eski-forum.example', moved: 'forum.example', down: 'radyo.example', ad: 'reklam.example' },
};
const names = () => NAMES[store.get().ui.language];

function fill() {
  const { packs, news, film, old, moved, down } = names();
  const add = (host, more) => store.addSite(site(host, more));
  const answer = (entry, state, more) => { answers[entry.host] = [state, more]; sitecheck.remember(outcome(entry, state, more)); };
  const pack = (id) => {
    const all = load('rules/services').sitesForService(id);
    store.addSites(all);
    return store.get().sites.find((entry) => entry.host === all[0].host);
  };
  const rows = {
    first: pack(packs[0]), second: pack(packs[1]), news: add(news, { adblock: { enabled: true } }), wiki: pack('wikipedia'),
    film: add(film, { adblock: { enabled: true } }), old: add(old), down: add(down),
  };
  answer(rows.first, 'ok', { ms: 211 });
  answer(rows.second, 'ok', { ms: 341 });
  answer(rows.news, 'ok', { ms: 420 });
  answer(rows.wiki, 'ok', { ms: 180 });
  answer(rows.film, 'ok', { ms: 510 });
  answer(rows.old, 'moved', { finalHost: moved, movedTo: moved, similar: true });
  answer(rows.down, 'down', { status: 522 });
  for (const [entry, requests, removed] of [[rows.news, 640, 148], [rows.film, 310, 61], [rows.second, 420, 0], [rows.first, 1280, 0], [rows.old, 90, 0]]) {
    history.bumpSite(entry.id, { requests, requestsBlocked: removed });
  }
  history.bump({ proxyBlocked: 209, proxyRequests: 1650 });
  health.emit('changed');
  return rows;
}

/** Önceki günler doğrudan dosyaya yazılır. */
function pastDays() {
  const blocked = [312, 96, 0, 188, 402, 274];
  const days = {};
  blocked.forEach((count, index) => {
    const at = new Date(Date.now() - (6 - index) * DAY);
    const key = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
    days[key] = { dnsQueries: 0, dnsBlocked: 0, proxyRequests: count * 7, proxyBlocked: count, uptimeMs: count ? 4.6 * 3_600_000 : 0, sites: {} };
  });
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state', 'history.json'), JSON.stringify({ days }));
  const at = Date.now() - 3 * 3_600_000;
  const counts = { 'ublock-filters': [31204, 9120], easylist: [28110, 20455], easyprivacy: [14021, 3], 'adguard-turkish': [1980, 9400], 'peter-lowe': [3421, 0], 'ublock-privacy': [402, 60], 'ublock-badware': [280, 3900], 'ublock-unbreak': [96, 210], 'ublock-quick-fixes': [10, 50] };
  const lists = Object.fromEntries(Object.entries(counts).map(([id, [network, cosmetic]]) => [id, { network, cosmetic, updatedAt: at, checkedAt: at }]));
  fs.writeFileSync(path.join(dataDir, 'state', 'lists.json'), JSON.stringify({ lists, resources: { updatedAt: at, checkedAt: at } }));
  fs.mkdirSync(path.join(dataDir, 'filters'), { recursive: true });
  for (const id of Object.keys(counts)) fs.writeFileSync(path.join(dataDir, 'filters', `${id}.txt`), '');
}

/** Windows'a ve ağa dokunan her iş kayda çevrilir. */
function disarm() {
  const note = (name, answer = { ok: true }) => async () => { calls.push(name); return answer; };
  const power = (on) => async () => {
    calls.push(on ? 'start' : 'stop');
    await wait(30);
    if (on && fakes.start) { controller.lastError = fakes.start; controller._emitState(); return { ok: false, error: fakes.start }; }
    controller.lastError = null;
    Object.assign(controller, { active: on, pausedUntil: null });
    controller._emitState();
    return { ok: true, ms: 30, warnings: [] };
  };
  Object.assign(controller, {
    start: power(true),
    stop: power(false),
    pause: async () => { calls.push('pause'); await wait(30); Object.assign(controller, { active: false, pausedUntil: Date.now() + 5 * 60_000 }); controller._emitState(); return { ok: true }; },
    setAllPrograms: async (on) => { calls.push(`all:${on}`); controller.uncovered = null; store.patch({ network: { manageAdapterDns: on } }, 'settings'); return { ok: true }; },
    applyServerSettings: note('restart'),
    reclaim: async () => { calls.push('reclaim'); controller.displaced = false; controller._emitState(); return { ok: true }; },
    cleanLeftovers: async () => { calls.push('leftovers'); controller.leftovers = null; controller._emitState(); return { ok: true }; },
    checkOld: async () => { calls.push('old-check'); controller.old = { running: false, certificate: 'AA' }; controller._emitState(); },
    removeOldCertificate: async () => { calls.push('old-certificate'); controller.old = null; controller._emitState(); return { ok: true }; },
  });
  ca.verifyInstalled = async () => ca.trusted;
  ca.installToStore = async () => { calls.push('certificate'); ca.ensure(); ca.trusted = true; ca.emit('trust', true); return { ok: true }; };
  ca.removeFromStore = async () => { calls.push('certificate-remove'); ca.trusted = false; ca.emit('trust', false); return { ok: true }; };

  load('net/netwatch').isOnline = () => false;   // listeler indirilmez
  load('dns/doh').measureLatency = async (id) => { calls.push(`dns:${id}`); return id === 'mullvad' ? { ok: false } : { ok: true, ms: 24 }; };
  load('proxy/upstream').test = async ({ host }) => { calls.push(`proxy:${host}`); return { ok: true, ms: 90 }; };
  load('net/diagnose').diagnose = async (host) => { calls.push(`diagnose:${host}`); await wait(60); return fakes.diagnose; };

  shell.openPath = async () => { calls.push('folder'); return ''; };
  shell.showItemInFolder = () => { calls.push('folder'); };
  shell.openExternal = async (url) => {
    calls.push(`open:${url}`);
    if (SHOW) dialog.showMessageBox(win, { message: store.get().ui.language === 'tr' ? 'Önizlemede tarayıcı açılmaz.' : 'The browser is not opened in the preview.' });
  };
  if (!SHOW) {
    clipboard.writeText = (text) => { calls.push(`copy:${text}`); };
    dialog.showOpenDialog = async () => ({ canceled: !fakes.file, filePaths: [fakes.file] });
    dialog.showSaveDialog = async () => ({ canceled: !fakes.file, filePath: fakes.file });
  }

  health.check = async (id) => {
    const entry = store.findSite(id);
    if (!entry || health.running.has(id)) return null;
    calls.push(`check:${entry.host}`);
    health.running.set(id, true); health.emit('changed', id);
    await wait(120);
    health.running.delete(id);
    if (store.findSite(id)) sitecheck.remember(outcome(entry, ...(answers[entry.host] || ['ok', { ms: 260 }])));
    health.emit('changed', id);
    return sitecheck.last(id);
  };
  store.on('changed', health._onChange);
}

// ------------------------------------------------------------------- yardımcı

const run = (code) => win.webContents.executeJavaScript(`(async()=>{${code}})()`);
const text = (selector) => run(`return document.querySelector(${JSON.stringify(selector)})?.innerText.replace(/\\s+/g,' ').trim() ?? null`);
const count = (selector) => run(`return document.querySelectorAll(${JSON.stringify(selector)}).length`);
/** Gerçek fare tıklaması; üstü örtülü bir düğme böylece fark edilir. */
async function click(selector, label) {
  const at = await run(`
    const all=[...document.querySelectorAll(${JSON.stringify(selector)})];
    const el=${label ? `all.find((e)=>(e.innerText||e.getAttribute('aria-label')||'').trim().startsWith(${JSON.stringify(label)}))` : 'all[0]'};
    if(!el) return null; el.scrollIntoView({block:'nearest'});
    let b; for(let i=0,last;i<30;i+=1){ await new Promise((r)=>setTimeout(r,60)); b=el.getBoundingClientRect(); const now=b.left+'|'+b.top; if(now===last) break; last=now; }
    const x=b.left+b.width/2, y=b.top+b.height/2; const hit=document.elementFromPoint(x,y);
    return {x,y,over:hit&&hit.tagName+' '+hit.id+' '+hit.className,hit:hit&&(hit===el||el.contains(hit)||hit.contains(el)&&hit.closest('button,label')===el)};`);
  assert.ok(at, `bulunamadı: ${selector} ${label || ''}`);
  assert.ok(at.hit, `üstü örtülü: ${selector} ${label || ''} (${at.x},${at.y}: ${at.over})`);
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x: Math.round(at.x), y: Math.round(at.y), button: 'left', clickCount: 1 });
  await wait(200);
}
/** Gerçek tuş basışı. @param {string} key  "Enter", "Down", "2"… */
async function press(key, modifiers = []) {
  for (const type of ['keyDown', ...((key.length === 1 || key === 'Return') && !modifiers.length ? ['char'] : []), 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: key, modifiers });
  await wait(120);
}
async function type(selector, value) {
  await run(`const el=document.querySelector(${JSON.stringify(selector)}); el.focus(); el.value=${JSON.stringify(value)}; el.dispatchEvent(new Event('input',{bubbles:true}));`);
  await wait(80);
}

/** Pencere düğmelerini Windows çizer; görüntüde yerleri belli olsun diye eklenir. */
async function capture() {
  await run(`if(!document.getElementById('dugmeler')){const d=document.createElement('div');d.id='dugmeler';d.style.cssText='position:fixed;right:0;top:0;height:40px;display:flex;z-index:9';
    for(const p of ['M0 5.5H10','M.5.5H9.5V9.5H.5Z','M.5.5L9.5 9.5M9.5.5L.5 9.5']){const s=document.createElementNS('http://www.w3.org/2000/svg','svg');s.setAttribute('viewBox','0 0 10 10');s.style.cssText='width:10px;height:10px;margin:15px 18px;fill:none;stroke:var(--ink)';const q=document.createElementNS('http://www.w3.org/2000/svg','path');q.setAttribute('d',p);s.append(q);d.append(s)}document.body.append(d)}`);
  await wait(500);
  return win.webContents.capturePage();
}

async function shot(name) {
  if (!process.env.GORUNTU) return;
  const image = await capture();
  fs.mkdirSync(process.env.GORUNTU, { recursive: true });
  fs.writeFileSync(path.join(process.env.GORUNTU, `${name}.png`), image.toPNG());
}

const PAGE = path.join(__dirname, '..', 'src', 'renderer', 'index.html');
const buttons = () => ({ color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#D7E2E2' : '#243B43', height: 40 });

async function openWindow() {
  win = new BrowserWindow({
    width: Number(process.env.EN) || 1120, height: Number(process.env.BOY) || 740, show: false,
    ...(SHOW ? { minWidth: 860, minHeight: 600, title: 'Wayclear', icon: path.join(__dirname, '..', 'assets', 'icon.ico'), titleBarStyle: 'hidden', titleBarOverlay: buttons(), backgroundColor: '#2C3C43' } : { frame: false, enableLargerThanScreen: true }),
    webPreferences: { preload: path.join(__dirname, '..', 'src', 'main', 'preload.js'), contextIsolation: true, sandbox: true, offscreen: !SHOW, backgroundThrottling: SHOW },
  });
  if (!SHOW) win.webContents.focus();
  win.webContents.on('console-message', ({ level, message, sourceId, lineNumber }) => { if (level === 'error' || level === 'warning') errors.push(`${message} (${path.basename(sourceId || '')}:${lineNumber})`); });
  await win.loadFile(PAGE);
  if (process.env.CSS) await win.webContents.insertCSS(process.env.CSS);
  await wait(500);
}
const errors = [];

/** Boş ayarlar ve yeni açılmış sayfa; dil verilmezse program kendi dilinde başlar. */
async function fresh({ language, sites = [], on = false, trusted = false, keepDays = false } = {}) {
  Object.assign(fakes, { start: null, diagnose: null, file: null });
  for (const host of Object.keys(answers)) delete answers[host];
  Object.assign(controller, { active: on, pausedUntil: null, lastError: null, leftovers: null, old: null, displaced: false, uncovered: null, warnings: [] });
  ca.ensure();
  ca.trusted = trusted;
  const next = store.defaults();
  if (language) next.ui.language = language;
  store.set(next, 'reset');
  if (!keepDays) history.clear();
  const { added, skipped } = store.addSites(sites.map(({ host, ...more }) => site(host, more)));
  assert.deepEqual(skipped, []);
  await wait(200);
  await win.loadFile(PAGE);
  await wait(250);
  calls.length = 0;
  return added;
}

module.exports = {
  test, cases, run, text, count, click, type, press, shot, wait, calls, answers, fakes, errors, fill, traffic, fresh, site, load, dataDir,
  get store() { return store; }, get controller() { return controller; }, get ca() { return ca; }, get proxyServer() { return proxyServer; },
  get sitecheck() { return sitecheck; }, get health() { return health; }, get history() { return history; }, get win() { return win; },
};

/** Örnek etkinlikler. */
function traffic() {
  const at = Date.now();
  const { hosts, film, down, ad } = names();
  for (const [action, host, code] of [...hosts.map((name) => ['tunnel', name]), ['filtered', film], ['blocked', ad], ['blocked', ad], ['popup', `popup.${ad}`], ['error', down, 'ETIMEDOUT']]) proxyServer.emit('request', { action, host, url: `https://${host}/`, at, code });
}

/** Tıklanabilen önizleme. */
async function show() {
  fill();
  ca.ensure(); ca.trusted = true;
  controller.active = true;
  const paint = () => { const { theme } = store.get().ui; nativeTheme.themeSource = theme === 'auto' ? 'system' : theme; win?.setTitleBarOverlay(buttons()); };
  store.on('changed', paint);
  await openWindow();
  nativeTheme.on('updated', paint);
  paint();
  if (process.env.UZAK) { win.setPosition(-4000, 100); win.showInactive(); } else win.show();
  setInterval(traffic, 9000);
  traffic();
}

/** README ile tanıtım sayfasının görüntüleri: köşeleri yuvarlak, çevresi saydam pencere. */
async function pictures() {
  const folder = path.join(__dirname, '..', 'docs', 'img');
  fs.mkdirSync(folder, { recursive: true });
  const [width, height] = win.getSize();
  const frame = new BrowserWindow({ width: width + 2, height: height + 2, show: false, frame: false, transparent: true, enableLargerThanScreen: true, webPreferences: { offscreen: true } });
  for (const [language, ending] of [['en', ''], ['tr', '.tr']]) {
    for (const theme of ['light', 'dark']) {
      nativeTheme.themeSource = theme;
      await fresh({ language, on: true, trusted: true });
      fill();
      traffic();
      await wait(3200);   // günün sayaçları etkinlikten 2,5 saniye sonra okunur
      const image = await capture();
      await frame.loadURL(`data:text/html,${encodeURIComponent(`<!doctype html><body style="margin:1px;overflow:hidden"><img width="${width}" height="${height}" style="display:block;border-radius:12px;box-shadow:0 0 0 1px ${theme === 'light' ? '#9AB0AE' : '#3E555C'}" src="${image.toDataURL()}">`)}`);
      await wait(300);
      fs.writeFileSync(path.join(folder, `sites-${theme}${ending}.png`), (await frame.webContents.capturePage()).toPNG());
    }
  }
  app.exit(0);
}

// ------------------------------------------------------------------- sınamalar

require('./arayuz-sinamalar');

app.whenReady().then(async () => {
  pastDays();
  store = load('core/store');
  store.load();
  const language = process.env.DIL || (process.argv.includes('--tr') && 'tr');
  if (language) store.patch({ ui: { language } });
  nativeTheme.themeSource = process.env.TEMA || 'light';
  history = load('core/history');
  sitecheck = load('net/sitecheck');
  health = load('net/health');
  proxyServer = load('proxy/server');
  ca = load('proxy/ca');
  controller = load('controller');
  disarm();
  load('ipc').register();
  if (SHOW) { show(); return; }
  await openWindow();
  if (PICTURES) { await pictures(); return; }

  let failed = 0;
  for (const { name, run: body } of cases) {
    try { await body(module.exports); console.log(`  tamam  ${name}`); } catch (err) { failed += 1; console.log(`  HATA   ${name}\n         ${err.message.split('\n').slice(0, 6).join('\n         ')}`); }
  }
  if (errors.length) { failed += 1; console.log(`  HATA   konsol\n         ${[...new Set(errors)].slice(0, 8).join('\n         ')}`); }
  console.log(`${cases.length - Math.min(failed, cases.length)}/${cases.length} geçti`);
  win.destroy();
  app.exit(failed ? 1 : 0);
}).catch((err) => { console.error(err); app.exit(1); });
