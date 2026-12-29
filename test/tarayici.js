'use strict';

/**
 * Süzülen sayfa gerçek Chromium içinde, gerçek fare tıklamalarıyla sınanır:
 *   npx electron test/tarayici.js
 *
 * Pencere görünmez; siteler bu bilgisayardaki sahte sunuculardır.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const assert = require('node:assert/strict');
const { app, session, BrowserWindow } = require('electron');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayclear-test-'));
app.setPath('userData', dataDir);
app.commandLine.appendSwitch('disable-gpu');
app.on('window-all-closed', () => {});

const load = (name) => require(path.join(__dirname, '..', 'src', 'main', name));
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const cases = [];
const test = (name, run) => { if (!process.env.YALNIZ || name.includes(process.env.YALNIZ)) cases.push({ name, run }); };

let port;
let proxy;
let win;
const opened = [];   // tarayıcının gerçekten açmak istediği pencereler
const served = [];   // sunucuya ulaşan istekler

const html = (body, head = '') => `<!doctype html><html><head><title>Sınama</title>${head}</head><body style="margin:0">${body}</body></html>`;
const PAGES = {
  'film.test/': () => html('<button id="oynat" style="position:absolute;left:100px;top:100px;width:200px;height:60px">Oynat</button>'
    + '<a id="gercek" href="https://dis.test/yazi" target="_blank" style="position:absolute;left:100px;top:200px">Dış bağlantı</a>'
    + '<div style="height:3000px"></div>'),
  'film.test/kutular': () => html('<div class="sabit-reklam">1</div><p id="metin">Sponsorlu içerik</p><p id="temiz">Haber</p>'),
  'film.test/oynatici': () => html('<iframe id="f" src="https://oynatici.test/p" width="600" height="300"></iframe>'),
  'film.test/kilitli': () => html('<div class="perde" style="position:fixed;inset:0;background:#000c"><div class="sabit-reklam" style="width:300px;height:200px">Üye olun</div></div><div style="height:4000px">uzun</div>', '<style>body{overflow:hidden}</style>'),
  'film.test/kendi-penceresi': () => html('<div role="dialog" style="position:fixed;inset:100px;background:#fff">Sepetiniz <button>Kapat</button></div><div style="height:4000px">uzun</div>', '<style>body{overflow:hidden}</style>'),
  'oynatici.test/p': () => html('<button id="oynat" style="position:absolute;left:20px;top:20px;width:200px;height:60px">Oynat</button>'),
};

// ------------------------------------------------------------------- yardımcı

const page = () => win.webContents.mainFrame;
const run = (code, frame = page()) => frame.executeJavaScript(`(async()=>{${code}})()`);
const site = (route) => `https://film.test:${port}${route}`;

async function open(route = '/') {
  opened.length = 0;
  served.length = 0;
  await win.loadURL(site(route));
  await wait(150);
}

async function mouse(type, x, y, button = 'left') {
  await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : button, clickCount: type === 'mouseMoved' ? 0 : 1 });
}
async function click(x, y) {
  await mouse('mouseMoved', x, y);
  await mouse('mousePressed', x, y);
  await wait(40);
  await mouse('mouseReleased', x, y);
  await wait(200);
}
const through = () => ({ proxyRules: `http=127.0.0.1:${proxy.port};https=127.0.0.1:${proxy.port}`, proxyBypassRules: '<-loopback>' });
const hosts = () => opened.map((url) => (url ? new URL(url).hostname || url : 'boş'));

// ------------------------------------------------------------------- sınamalar

test('betik iz bırakmaz, sayfa bozulmaz', async () => {
  await open();
  const result = await run(`
    const f = document.createElement('iframe'); f.src = 'about:blank'; document.body.append(f);
    const extra = Object.keys(window).filter((k) => !(k in f.contentWindow) && isNaN(k) && k !== 'oynat' && k !== 'gercek');
    return { extra, open: Function.prototype.toString.call(window.open), name: window.open.name, click: HTMLElement.prototype.click.toString(), title: document.title };`);
  assert.deepEqual(result.extra, []);
  assert.match(result.open, /\[native code\]/);
  assert.equal(result.name, 'open');
  assert.equal(result.title, 'Sınama');
});

test('açık sayfa bilinir, kapanınca unutulur', async () => {
  await open();
  assert.equal(proxy.pages.size, 1);
  await win.loadURL('about:blank');
  await wait(300);
  assert.equal(proxy.pages.size, 0);
});

test('sonradan eklenen reklam kutusu gizlenir', async () => {
  await open('/kutular');
  assert.equal(await run('return getComputedStyle(document.querySelector(".sabit-reklam")).display'), 'none');
  const display = await run(`
    const e = document.createElement('div'); e.className = 'gec-gelen-reklam'; e.textContent = 'reklam'; document.body.append(e);
    await new Promise((r) => setTimeout(r, 900));
    return getComputedStyle(e).display;`);
  assert.equal(display, 'none');
});

test('sayfa stil listesini değiştirse de gizleme sürer', async () => {
  await open('/kutular');
  const display = await run(`
    const e = document.createElement('div'); e.className = 'gec-gelen-reklam'; document.body.append(e);
    await new Promise((r) => setTimeout(r, 900));
    document.adoptedStyleSheets = [];
    document.body.append(document.createElement('i'));
    await new Promise((r) => setTimeout(r, 100));
    return getComputedStyle(e).display;`);
  assert.equal(display, 'none');
});

test('metne bakan kural uygulanır, sonradan gelene de', async () => {
  await open('/kutular');
  await wait(600);
  const result = await run(`
    const once = [getComputedStyle(metin).display, getComputedStyle(temiz).display];
    const p = document.createElement('p'); p.textContent = 'Sponsorlu haber'; document.body.append(p);
    await new Promise((r) => setTimeout(r, 1200));
    return [...once, getComputedStyle(p).display];`);
  assert.deepEqual(result, ['none', 'block', 'none']);
});

test('gerçek tıklamayla bile yabancı pencere açılmaz, bildirimdeki düğme açar', async () => {
  await open();
  await run('oynat.onclick = () => { window.__w = window.open("https://reklam-ag.test/x"); window.__calisti = 1; }');
  await click(200, 130);
  assert.deepEqual(hosts(), []);
  const result = await run('const w = window.__w; w.focus(); w.postMessage("a","*"); w.document.write("<b>x</b>"); return { var: !!w, kapali: w.closed, yer: String(w.location), calisti: window.__calisti }');
  assert.deepEqual(result, { var: true, kapali: false, yer: 'about:blank', calisti: 1 });

  if (process.env.GORUNTU) { await wait(500); fs.writeFileSync(path.join(process.env.GORUNTU, 'bildirim.png'), (await win.webContents.capturePage()).toPNG()); }
  const place = await run('const r = document.documentElement.lastElementChild.getBoundingClientRect(); return { x: r.right - 40, y: r.top + r.height / 2, w: r.width }');
  assert.ok(place.w > 200 && place.w <= 322, `bildirim genişliği ${place.w}`);
  await click(place.x, place.y);
  assert.deepEqual(hosts(), ['reklam-ag.test']);
});

test('sitenin kendi penceresi ve giriş penceresi açılır', async () => {
  await open();
  await run('oynat.onclick = () => { window.open("/yardim"); window.open("https://accounts.google.com/o/oauth2"); window.open("https://alt.film.test/x") }');
  await click(200, 130);
  assert.deepEqual(hosts(), ['film.test', 'accounts.google.com', 'alt.film.test']);
});

test('boş açılıp sonradan adres verilen pencere', async () => {
  await open();
  await run('oynat.onclick = () => { const w = window.open(""); w.location = "https://reklam-ag.test/"; const v = window.open("about:blank"); v.location.href = "https://reklam-ag.test/2"; const y = window.open(); y.document.location.replace("https://reklam-ag.test/3"); const k = window.open(""); k.location.assign("/kendi"); }');
  await click(200, 130);
  assert.deepEqual(hosts(), ['film.test']);
});

test('yazdırma penceresi çalışır', async () => {
  await open();
  await run('oynat.onclick = () => { const w = window.open("", "yazdir"); w.document.write("<h1>Fatura</h1>"); }');
  await click(200, 130);
  assert.equal(opened.length, 1);
});

test('görünen dış bağlantı engellenmez', async () => {
  await open();
  await click(140, 208);
  assert.deepEqual(hosts(), ['dis.test']);
});

test('sayfayı örten görünmez bağlantı engellenir, ikinci tıklama düğmeye ulaşır', async () => {
  await open();
  await run(`oynat.onclick = () => { window.__oynadi = 1; };
    const a = document.createElement('a'); a.href = 'https://reklam-ag.test/'; a.target = '_blank'; a.style.cssText = 'position:fixed;inset:0;z-index:9'; document.body.append(a);
    await new Promise((r) => setTimeout(r, 900));`);
  await click(200, 130);
  assert.deepEqual(hosts(), []);
  await click(200, 130);
  assert.deepEqual(hosts(), []);
  assert.equal(await run('return window.__oynadi'), 1);
});

test('saydam bağlantı engellenir', async () => {
  await open();
  await run(`const d = document.createElement('div'); d.style.cssText = 'position:absolute;left:90px;top:90px;width:220px;height:90px;opacity:.01;z-index:9';
    d.innerHTML = '<a href="https://reklam-ag.test/" target="_blank" style="display:block;height:90px">izle</a>'; document.body.append(d); await new Promise((r) => setTimeout(r, 900));`);
  await click(200, 130);
  assert.deepEqual(hosts(), []);
});

test('basıldığı anda araya giren ya da adresi değişen bağlantı engellenir', async () => {
  await open();
  await run(`addEventListener('mousedown', (e) => { if (window.__a) return; window.__a = 1; const a = document.createElement('a'); a.href = 'https://reklam-ag.test/'; a.target = '_blank'; a.textContent = 'x';
    a.style.cssText = 'position:fixed;left:' + (e.clientX - 40) + 'px;top:' + (e.clientY - 40) + 'px;width:80px;height:80px;z-index:9'; document.body.append(a); setTimeout(() => a.click(), 5); });`);
  await click(500, 400);
  assert.deepEqual(hosts(), []);

  await open();
  await run('gercek.addEventListener("mousedown", () => { gercek.href = "https://reklam-ag.test/"; })');
  await click(140, 208);
  assert.deepEqual(hosts(), []);
  assert.equal(await run('return gercek.getAttribute("href")'), 'https://dis.test/yazi');
});

test('betikle tıklanan bağlantı ve form engellenir', async () => {
  await open();
  await run(`oynat.onclick = () => {
    const a = document.createElement('a'); a.href = 'https://reklam-ag.test/1'; a.target = '_blank'; a.click();
    const b = document.createElement('a'); b.href = 'https://reklam-ag.test/2'; b.target = '_blank'; b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    const c = document.createElement('a'); c.href = 'https://reklam-ag.test/3'; c.target = '_blank'; c.style.display = 'none'; document.body.append(c); c.click();
    const f = document.createElement('form'); f.action = 'https://reklam-ag.test/4'; f.target = '_blank'; document.body.append(f); f.submit();
  }`);
  await click(200, 130);
  assert.deepEqual(hosts(), []);
});

test('kartın içindeki gerçek bağlantıyı betik açabilir', async () => {
  await open();
  await run(`const k = document.createElement('div'); k.style.cssText = 'position:absolute;left:100px;top:300px;width:300px;height:120px';
    k.innerHTML = '<h3>Haber başlığı</h3><a href="https://dis.test/haber" target="_blank">Devamı</a>'; k.onclick = (e) => { if (e.target.localName !== 'a') k.querySelector('a').click(); }; document.body.append(k);
    await new Promise((r) => setTimeout(r, 900));`);
  await click(200, 330);
  assert.deepEqual(hosts(), ['dis.test']);
});

test('boş çerçeveden alınan window.open da korunur', async () => {
  await open();
  await run(`oynat.onclick = () => { const f = document.createElement('iframe'); f.style.display = 'none'; document.body.append(f); f.contentWindow.open('https://reklam-ag.test/'); f.contentDocument.defaultView.open('https://reklam-ag.test/2'); }`);
  await click(200, 130);
  assert.deepEqual(hosts(), []);
});

test('sayfayı yeni pencerede açıp eskisini reklama gönderme durur', async () => {
  await open();
  await run('oynat.onclick = () => { window.open(location.href); location.href = "https://reklam-ag.test:" + location.port + "/"; }');
  await click(200, 130);
  await wait(400);
  assert.deepEqual(hosts(), []);
  assert.equal(new URL(win.webContents.getURL()).hostname, 'film.test');
});

test('sıradan yönlendirme ve bağlantı sayfayı değiştirir', async () => {
  await open();
  await run('setTimeout(() => { location.href = "/kutular" }, 0)');
  await wait(500);
  assert.equal(new URL(win.webContents.getURL()).pathname, '/kutular');
});

test('gizlenen pencerenin bıraktığı kaydırma kilidi açılır, sitenin kendi penceresine dokunulmaz', async () => {
  await open('/kilitli');
  await wait(900);
  assert.equal(await run('return getComputedStyle(document.documentElement).overflowY'), 'auto');
  assert.equal(await run('return getComputedStyle(document.querySelector(".perde")).display'), 'none');
  await open('/kendi-penceresi');
  await wait(900);
  assert.equal(await run('return getComputedStyle(document.body).overflowY'), 'hidden');
});

test('bildirim izni sorulmadan geri çevrilir', async () => {
  await open();
  const result = await run(`return [Notification.permission, await Notification.requestPermission(), (await navigator.permissions.query({ name: 'notifications' })).state]`);
  assert.deepEqual(result, ['denied', 'denied', 'denied']);
});

test('gömülü oynatıcının içindeki pencere de engellenir', async () => {
  await open('/oynatici');
  await wait(300);
  const frame = page().frames.find((f) => f.url.includes('oynatici.test'));
  await run('oynat.onclick = () => { window.__w = window.open("https://reklam-ag.test/"); }', frame);
  await click(100, 50);
  assert.equal(await run('return typeof window.__w', frame), 'object');
  assert.deepEqual(hosts(), []);
});

test('sonradan eklenen oynatıcı yeniden yüklenip süzülür', async () => {
  proxy.frames.clear();
  await open();
  await run('const f = document.createElement("iframe"); f.src = "https://oynatici.test:" + location.port + "/p"; f.width = 600; f.height = 300; f.style.cssText = "position:absolute;left:0;top:300px"; document.body.append(f);');
  await wait(1500);
  const frame = page().frames.find((f) => f.url.includes('oynatici.test'));
  assert.equal(served.filter((line) => line === 'oynatici.test/p').length, 2, 'ilki süzülmeden, ikincisi süzülerek');
  await run('oynat.onclick = () => { window.open("https://reklam-ag.test/"); }', frame);
  await click(100, 350);
  assert.deepEqual(hosts(), []);
});

test('sertifikayı tanımayan tarayıcı hata sayfasında kalmaz, siteyi olduğu gibi görür', async () => {
  const other = session.fromPartition('tanimayan', { cache: false });
  other.setUserAgent('Eski tarayıcı'.normalize('NFD').replace(/[^ -~]/g, ''));
  other.setCertificateVerifyProc(({ certificate }, callback) => callback(/Local Root CA/.test(certificate.issuerName) ? -202 : 0));
  await other.setProxy(through());
  const second = new BrowserWindow({ show: false, webPreferences: { session: other, sandbox: true } });
  try {
    await assert.rejects(second.loadURL(site('/kutular')), /ERR_CERT/);
    await second.loadURL(site('/kutular'));
    assert.equal(await second.webContents.executeJavaScript('getComputedStyle(document.querySelector(".sabit-reklam")).display'), 'block');
  } finally { second.destroy(); }
  await open('/kutular');
  assert.equal(await run('return getComputedStyle(document.querySelector(".sabit-reklam")).display'), 'none', 'kabul eden tarayıcıda süzme sürer');
});

test('50.000 öğeli sayfa takılmaz', async () => {
  const work = `
    let worst = 0; let last = performance.now(); let on = true;
    (function tick() { const n = performance.now(); worst = Math.max(worst, n - last); last = n; if (on) setTimeout(tick, 0); })();
    await new Promise((r) => setTimeout(r, 50)); worst = 0;
    const root = document.createElement('div'); let s = '';
    for (let i = 0; i < 50000; i++) s += '<p class="oge' + (i % 3000) + ' satir">m</p>';
    root.innerHTML = s; const t = performance.now(); document.body.append(root); const add = performance.now() - t;
    last = performance.now(); await new Promise((r) => setTimeout(r, 2500)); on = false;
    return { worst: Math.round(worst), add: Math.round(add) };`;
  await win.loadURL(`https://dis.test:${port}/`);
  await run(work);                       // ilk tur ısınma
  const plain = await run(work.replaceAll('oge', 'duz'));
  await open();
  const filtered = await run(work);
  console.log(`   en uzun duraklama: betiksiz ${plain.worst} ms, betikle ${filtered.worst} ms`);
  assert.ok(filtered.worst < plain.worst + 120);
});

// ------------------------------------------------------------------- başlatma

app.whenReady().then(async () => {
  load('core/logger').setLevel(process.env.GUNLUK || 'error');
  const store = load('core/store');
  store.load();
  load('dns/resolve').addressesFor = async (host) => {
    if (host.endsWith('.test')) return ['127.0.0.1'];
    throw Object.assign(new Error(`"${host}" adında bir adres yok`), { code: 'ENOTFOUND' });
  };

  const identity = require('./sertifika')('film.test', '*.film.test', 'oynatici.test', 'reklam-ag.test', 'dis.test');
  const origin = https.createServer(identity, (req, res) => {
    const name = `${req.headers.host.split(':')[0]}${req.url.split('?')[0]}`;
    served.push(name);
    res.setHeader('content-type', 'text/html; charset=utf-8');
    // Bağlantılar varsayılan kapıyı gösterir, sahte sunucu başka kapıdadır.
    res.end((PAGES[name]?.() || html(`başka sayfa ${name}`)).replace(/https:\/\/(oynatici\.test)\//g, `https://$1:${port}/`));
  });
  port = await new Promise((resolve) => { origin.listen(0, '127.0.0.1', () => resolve(origin.address().port)); });

  session.fromPartition('cikis', { cache: false }).setCertificateVerifyProc((_, callback) => callback(0));
  load('proxy/outbound').__test.trust([identity.cert]);
  proxy = load('proxy/server');
  const ca = load('proxy/ca');
  const blocker = load('rules/blocker');
  await blocker.rebuild({ lists: [{ id: 'sinama', text: '##.gec-gelen-reklam\n||reklam-ag.test^$third-party' }] });

  store.patch({ proxy: { listenPort: 0 }, useFilterLists: true });
  store.addSite({
    host: 'film.test',
    adblock: { enabled: true, blockPopups: true, presets: [], blockPatterns: [], hideSelectors: ['.sabit-reklam', 'p:has-text(Sponsorlu)'] },
  });
  const started = await proxy.start();
  assert.equal(started.ok, true, started.error);
  ca.trusted = true;
  ca.verifyInstalled = async () => true;

  const browser = session.fromPartition('tarayici', { cache: false });
  browser.setCertificateVerifyProc((_, callback) => callback(0));
  await browser.setProxy(through());
  // Electron bildirim iznini kendiliğinden verir; gerçek tarayıcı gibi davranmaz.
  browser.setPermissionCheckHandler(() => false);
  browser.setPermissionRequestHandler((_, name, callback) => callback(false));
  win = new BrowserWindow({ show: false, width: 1000, height: 700, webPreferences: { session: browser, sandbox: true, backgroundThrottling: false } });
  win.webContents.setWindowOpenHandler(({ url }) => { opened.push(url); return { action: 'deny' }; });
  win.webContents.debugger.attach('1.3');

  let failed = 0;
  for (const { name, run: body } of cases) {
    const started_ = Date.now();
    try {
      await Promise.race([body(), wait(20_000).then(() => { throw new Error('20 saniyede bitmedi'); })]);
      console.log(`✔ ${name} (${Date.now() - started_} ms)`);
    } catch (err) {
      failed += 1;
      console.log(`✖ ${name}\n   ${String(err.stack).split('\n').slice(0, 12).join('\n   ')}`);
    }
  }
  console.log(`${cases.length - failed}/${cases.length} geçti`);
  win.destroy();
  await proxy.stop();
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* açık dosya kalabilir */ }
  app.exit(failed ? 1 : 0);
}).catch((err) => { console.error(err); app.exit(2); });
