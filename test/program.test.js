'use strict';

/** Programın kendisi: açılış, geçiş, açma-kapama, çökme, kapatma ve kaldırma. */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ELECTRON = require('electron');
const KEY = 'HKCU\\Software\\GecitDeneme';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wayclear-test-'));
const data = path.join(root, 'wayclear');
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const running = new Set();
let door;

const reg = (...args) => { try { return execFileSync('reg.exe', args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString('latin1'); } catch { return ''; } };
const pac = () => /AutoConfigURL\s+REG_SZ\s+(\S+)/.exec(reg('query', KEY))?.[1] || null;
const works = () => { try { return fs.readFileSync(path.join(root, 'isler.txt'), 'utf8').trim().split('\n'); } catch { return []; } };
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function launch(args = [], env = {}) {
  const { ELECTRON_RUN_AS_NODE: _drop, ...clean } = process.env;
  const child = spawn(ELECTRON, [path.join(__dirname, 'program-ic.js'), ...args], { env: { ...clean, KOK: root, ANAHTAR: KEY, ...env }, stdio: 'ignore' });
  running.add(child);
  child.done = new Promise((resolve) => { child.once('exit', (code) => { running.delete(child); resolve(code); }); });
  return child;
}

/** Çalışan programın içinde kod çalıştırır. */
function ask(code) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: door, method: 'POST', agent: false }, async (res) => {
      let text = '';
      for await (const chunk of res) text += chunk;
      const { value, error } = JSON.parse(text);
      if (error) reject(new Error(error)); else resolve(value);
    });
    req.on('error', reject);
    req.end(code);
  });
}

async function start(env) {
  const child = launch([], { KAPI: String(door), ...env });
  for (let i = 0; ; i += 1) {
    const ready = await ask('return Boolean(BrowserWindow.getAllWindows().length) && await page("return Boolean(window.Wayclear?.state.ready && document.getElementById(\'state\').innerText)")').catch(() => false);
    if (ready) return child;
    if (i > 100) throw new Error('program açılmadı');
    await wait(150);
  }
}
const saved = () => { try { return Boolean(readJson(path.join(data, 'Local State')).os_crypt.encrypted_key); } catch { return false; } };
const errorsInLog = () => fs.readdirSync(path.join(data, 'logs')).flatMap((name) => fs.readFileSync(path.join(data, 'logs', name), 'utf8').split('\n').filter((line) => /\bERROR\b/i.test(line)));
const turnOn = () => ask('return page("return window.bridge.protection.start()")');

const freePort = () => new Promise((resolve) => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });

before(async () => {
  door = await freePort();
  reg('delete', KEY, '/f');
  reg('add', KEY, '/f');
  // 0.1 sürümünün ayarları
  fs.mkdirSync(path.join(root, 'gecit', 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, 'gecit', 'config.json'), JSON.stringify({
    version: 1,
    ui: { theme: 'dark', startMinimized: true, closeToTray: true },
    dns: { provider: 'google', fallbackProvider: 'quad9' },
    proxy: { listenPort: 8080, blockQuic: true },
    socks: { listenPort: await freePort() },   // 1080, kurulu Wayclear açıksa doludur
    network: { manageAdapterDns: true },
    stats: { proxyRequests: 5 },
    sites: [
      { id: 'a', host: 'eski.test', includeSubdomains: true, enabled: true, note: 'benim', stats: { requests: 3 }, access: { mode: 'doh', pinnedIp: '', upstreamId: null }, adblock: { enabled: true, presets: ['reklam-global'], blockPatterns: [], hideSelectors: [], blockPopups: true } },
    ],
  }));
});

after(async () => {
  for (const child of running) child.kill();
  await wait(300);
  reg('delete', KEY, '/f');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
});

test('kurulum komutları hiç açılmamış programda ayar bırakmaz', { timeout: 30_000 }, async () => {
  for (const command of ['--quit', '--uninstall']) assert.equal(await launch([command]).done, 0);
  assert.equal(fs.existsSync(path.join(data, 'config.json')), false);
  assert.deepEqual(works(), []);
});

test('eski sürümün ayarları taşınır, program sorunsuz açılır', { timeout: 60_000 }, async () => {
  const child = await start();
  const config = await ask('return load("core/store").get()');
  assert.equal(config.version, 2);
  assert.equal(config.ui.language, 'en', 'dil seçilmedikçe İngilizce');
  assert.deepEqual(config.sites.map(({ host, note, aliases }) => [host, note, aliases]), [['eski.test', 'benim', []]]);
  assert.equal(config.proxy.listenPort, 18180);
  assert.deepEqual([config.network.manageAdapterDns, config.proxy.blockQuic], [false, false]);
  assert.deepEqual([config.dns.provider, config.dns.fallbackProvider], ['google', 'cloudflare']);
  assert.equal(await ask('return page("return document.getElementById(\'state\').innerText.replace(/\\\\s+/g,\' \')")'), await ask('return page("const t=Wayclear.t.gate; return t.off+\' \'+t.offText+\' \'+t.turnOn")'));
  assert.equal(works().some((line) => /pencere: show/.test(line)), false, 'gizli başlama ayarına uyulur');
  assert.equal(pac(), null, 'kendiliğinden hiçbir ayar değişmez');
  assert.ok(fs.existsSync(path.join(root, 'gecit', 'config.json')), 'eski klasöre dokunulmaz');
  await wait(1500);
  assert.deepEqual(errorsInLog(), []);
  assert.equal(child.exitCode, null);
});

test('açma ve kapama bir saniyeden kısa sürer, Windows ayarı geri gelir', { timeout: 60_000 }, async () => {
  const on = await turnOn();
  assert.equal(on.ok, true, on.error);
  assert.ok(on.ms < 1000, `açma ${on.ms} ms`);
  assert.match(pac(), /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/wayclear\.pac\?v=\d+$/);
  const script = await new Promise((resolve, reject) => { http.get(pac(), { agent: false }, async (res) => { let text = ''; for await (const chunk of res) text += chunk; resolve(text); }).on('error', reject); });
  assert.match(script, /FindProxyForURL/);

  const off = await ask('return page("return window.bridge.protection.stop()")');
  assert.equal(off.ok, true);
  assert.ok(off.ms < 1000, `kapama ${off.ms} ms`);
  assert.equal(pac(), null);
});

test('duraklatılınca kendiliğinden açılır; elle açılır ya da kapatılırsa süre düşer', { timeout: 60_000 }, async () => {
  const pause = (ms) => ask(`const c = load('controller'); const r = await c.pause(${ms}); return { ok: r.ok, active: c.active, until: c.status().pausedUntil }`);
  const now = () => ask("const c = load('controller'); return { active: c.active, until: c.pausedUntil }");
  assert.equal((await pause(400)).ok, false, 'kapalıyken duraklatılacak bir şey yok');
  assert.deepEqual(await now(), { active: false, until: null });

  await turnOn();
  const paused = await pause(700);
  assert.deepEqual([paused.ok, paused.active, paused.until > 0], [true, false, true]);
  assert.equal(pac(), null, 'Windows ayarı duraklatılınca geri gelir');
  await wait(1700);
  assert.deepEqual(await now(), { active: true, until: null });
  assert.ok(pac(), 'süre dolunca ayar yeniden yazılır');

  // Üst üste gelen istekte son söz kapamanındır.
  await ask("const c = load('controller'); c.pause(500); await c.stop();");
  await wait(1200);
  assert.deepEqual(await now(), { active: false, until: null });
  assert.equal(pac(), null);

  // Elle açılınca eski süre sonradan bir şey yapmaz.
  await turnOn();
  await pause(900);
  await turnOn();
  await ask("await load('controller').stop();");
  await wait(1400);
  assert.deepEqual(await now(), { active: false, until: null });

  // Düğmenin süresi beş dakikadır; program kapanırken süre de biter.
  await turnOn();
  const left = await ask("await page('return window.bridge.protection.pause()'); return load('controller').pausedUntil - Date.now()");
  assert.ok(left > 295_000 && left <= 300_000, String(left));
  await ask("await load('controller').stop();");
});

test('"Bütün programlar" yalnızca açılırken izin ister; kapanırken geri alma görevi yeter', { timeout: 60_000 }, async () => {
  // Windows'un yerine geçen küçük bir model: izin verilirse DNS, kural ve görev değişir.
  const seen = await ask(`
    const windows = load('system/windows'), firewall = load('system/firewall'), dns = load('dns/server'), direct = load('proxy/direct'), controller = load('controller');
    const network = load('net/netwatch');
    const real = { windows: { ...windows }, dns: { start: dns.start, stop: dns.stop, isAsked: dns.isAsked }, direct: { ...direct }, online: network.isOnline };
    let asked = 0, rule = false, redirected = false, task = false, allow = true, entry = false, vpn = false, moved = false;
    const elevate = (change) => {
      asked += 1;
      if (!allow) return { ok: false, cancelled: true, error: 'izin yok' };
      change();
      return { ok: true };
    };
    const clean = () => { redirected = false; rule = false; task = false; };
    Object.assign(windows, {
      redirectDns: async (_name, also) => elevate(() => { task = true; redirected = true; moved = false; rule ||= also.includes('New-NetFirewallRule'); }),
      hasUncovered: async () => moved,
      restoreDns: async () => (redirected ? elevate(clean) : { ok: true }),
      runUndo: async () => { const had = task; if (had) clean(); return had; },
      runElevated: async (script) => elevate(() => { rule = script.includes('New-NetFirewallRule'); }),
      isDnsRedirected: async () => redirected,
      readBackup: () => (redirected ? { a: {} } : {}),
      reg: async () => (rule ? 'Name=' + firewall.RULE_NAME + '|' : ''),
    });
    firewall.status = async () => ({ exists: rule });
    Object.assign(dns, { start: async () => ({ ok: true }), stop: async () => {}, isAsked: async () => redirected && !vpn });
    network.isOnline = () => true;
    Object.assign(direct, { start: async () => { entry = true; return { ok: true }; }, stop: () => { entry = false; } });
    const seen = {};
    const step = async (name, work, permission = true) => {
      allow = permission; asked = 0;
      const { ok } = await work();
      seen[name] = { ok, asked, dns: redirected, rule, entry, note: controller.notes().some(({ id }) => id === 'leftovers') };
    };
    const uncovered = () => controller.notes().filter(({ id }) => id === 'uncovered').map(({ detail }) => detail || 'ağ');
    const change = async () => { network.emit('changed', {}); await new Promise((done) => { setTimeout(done, 2700); }); return uncovered(); };
    try {
      await controller.start();
      await step('aç', () => controller.setAllPrograms(true));
      await step('kapat', () => controller.setAllPrograms(false));
      await step('açma reddi', () => controller.setAllPrograms(true), false);
      await step('yeniden aç', () => controller.setAllPrograms(true));
      // Başka ağa geçilir, yeniden kapsanır; sonra bir VPN Windows'un sorularını kendine çeker ve kapanır.
      moved = true;
      seen.ag = [await change()];
      await step('yeni ağ', () => controller.setAllPrograms(true));
      seen.ag.push(uncovered());
      vpn = true;
      seen.ag.push(await change());
      await controller.setAllPrograms(true);
      seen.ag.push(uncovered());
      vpn = false;
      seen.ag.push(await change());
      await step('programı kapatma', () => controller.stop());
      seen.steps = Object.values(controller.steps).some(Boolean);
      redirected = rule = task = true;
      await step('çökmeden sonra açılış', async () => { await controller.cleanStart(); return { ok: true }; });
      await controller.setAllPrograms(true);
      await controller.start();
      await controller.pending;
      task = false;
      await step('görev silinmiş, izin yok', () => controller.stop(), false);
      await step('düğme reddi', () => controller.cleanLeftovers(), false);
      await step('düğme', () => controller.cleanLeftovers());
    } finally {
      allow = true;
      await controller.stop();
      load('core/store').patch({ network: { manageAdapterDns: false }, proxy: { blockQuic: false } }, 'settings');
      Object.assign(windows, real.windows); Object.assign(dns, real.dns); Object.assign(direct, real.direct); network.isOnline = real.online;
      firewall.status = async () => ({ exists: false });
    }
    return seen;
  `);
  // Geri alınamayan DNS yerinde kalsa da program kapalıyken kimse bize yönlendirilmez.
  const on = { dns: true, rule: true, entry: true }; const off = { dns: false, rule: false, entry: false };
  assert.deepEqual(seen, {
    'aç': { ok: true, asked: 1, ...on, note: false },
    'kapat': { ok: true, asked: 0, ...off, note: false },
    'açma reddi': { ok: false, asked: 1, ...off, note: false },
    'yeniden aç': { ok: true, asked: 1, ...on, note: false },
    'yeni ağ': { ok: true, asked: 1, ...on, note: false },
    ag: [['ağ'], [], ['ağ'], ['Windows still asks another DNS server. A VPN, or a DNS address set by hand for this network, may be the reason.'], []],
    'programı kapatma': { ok: true, asked: 0, ...off, note: false },
    steps: false,
    'çökmeden sonra açılış': { ok: true, asked: 0, ...off, note: false },
    'görev silinmiş, izin yok': { ok: true, asked: 1, ...on, entry: false, note: true },
    'düğme reddi': { ok: false, asked: 1, ...on, entry: false, note: true },
    'düğme': { ok: true, asked: 1, ...off, note: false },
  });
});

test('ikinci kez açılınca yeni kopya başlamaz, pencere öne gelir', { timeout: 30_000 }, async () => {
  // Chromium şifreleme anahtarını ilk açılıştan on saniye sonra diske yazar; ikinci kopya ondan önce açılırsa kendininkini yazar.
  for (let i = 0; !saved() && i < 150; i += 1) await wait(100);
  assert.equal(await launch().done, 0);
  await wait(200);
  assert.ok(works().includes('pencere: show'));
});

test('öldürülen programın bıraktığı adres sonraki açılışta temizlenir', { timeout: 60_000 }, async () => {
  assert.equal((await turnOn()).ok, true);
  const [child] = running;
  execFileSync('taskkill.exe', ['/f', '/t', '/pid', String(child.pid)], { stdio: 'ignore' });
  await child.done;
  assert.notEqual(pac(), null, 'adres geride kaldı');
  await start();
  for (let i = 0; pac() && i < 40; i += 1) await wait(100);
  assert.equal(pac(), null);
});

test('"--quit" çalışan programı düzgün kapatır', { timeout: 60_000 }, async () => {
  assert.equal((await turnOn()).ok, true);
  await ask('return page("return window.bridge.settings.patch({ui:{theme:\'light\'}})")');
  const [child] = running;
  assert.equal(await launch(['--quit']).done, 0);
  assert.equal(await child.done, 0);
  assert.equal(pac(), null);
  assert.equal(readJson(path.join(data, 'config.json')).ui.theme, 'light');
});

test('"--quit" program açık değilken de başarılı sayılır', { timeout: 30_000 }, async () => {
  assert.equal(await launch(['--quit']).done, 0);
});

test('kurulumda seçilen dil geçerli olur, sonra ayarlardaki seçim korunur', { timeout: 90_000 }, async () => {
  const opened = async (installer, change) => {
    if (installer) fs.writeFileSync(path.join(root, 'language'), installer);
    const child = await start();
    const shown = await ask('return page("return Wayclear.language")');
    if (change) await ask(`return page("return window.bridge.settings.patch({ui:{language:'${change}'}})")`);
    assert.equal(await launch(['--quit']).done, 0);
    await child.done;
    return shown;
  };
  assert.equal(await opened('tr'), 'tr', 'ayarlar dururken Türkçe kuruldu');
  assert.equal(await opened(null, 'en'), 'tr');
  assert.equal(await opened('tr'), 'en', 'aynı dille güncelleme ayara dokunmaz');
  assert.equal(await opened('en', 'tr'), 'en');
  assert.equal(await opened('en'), 'tr');
});

test('"--uninstall" her şeyi geri alır ve özel anahtarı siler', { timeout: 60_000 }, async () => {
  const child = await start({ KURULU: '1' });
  assert.equal((await turnOn()).ok, true);
  const key = path.join(data, 'ca', 'wayclear-root-ca.key');
  assert.ok(fs.existsSync(key));
  assert.equal(await launch(['--uninstall'], { KURULU: '1' }).done, 0);
  assert.equal(await child.done, 0);
  assert.equal(pac(), null);
  assert.equal(fs.existsSync(key), false);
  assert.ok(works().includes('sertifika sil'));
});

test('bütün bunlar olurken yönetici izni istenmedi, günlükte hata yok', () => {
  assert.deepEqual(works().filter((line) => line.startsWith('izin:')), []);
  assert.deepEqual(errorsInLog(), []);
});
