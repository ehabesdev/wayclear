'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const http2 = require('node:http2');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

const { load, listen, fakeNames, wait } = require('./ortam');
const certificateFor = require('./sertifika');

const store = load('core/store');
const ca = load('proxy/ca');
const outbound = load('proxy/outbound');
const proxy = load('proxy/server');
const blocker = load('rules/blocker');
const eventlog = load('proxy/eventlog');

const identity = certificateFor('sinamaci.test', '*.sinamaci.test', 'sinamaci2.test', 'reklam.test', 'banka.test', 'oynatici.test');
const original = new crypto.X509Certificate(identity.cert).fingerprint256;
const BIG = crypto.randomBytes(12 * 1024 * 1024);
const seen = [];
let origin;
let port;
let site;

const PAGE = `<!doctype html><html><head><title>Film</title>
<script src="https://reklam.test/yukle.js"></script><script src="/kendi.js"></script></head>
<body class="ana"><div class="reklam-kutusu">x</div><iframe src="https://oynatici.test/p/1"></iframe></body></html>`;

const ROUTES = {
  '/': (req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.setHeader('set-cookie', ['a=1; Path=/', 'b=2; HttpOnly']); res.end(PAGE); },
  '/p/1': (req, res) => { res.setHeader('content-type', 'text/html'); res.end('<html><head></head><body>oynatıcı</body></html>'); },
  '/buyuk.bin': (req, res) => { res.setHeader('content-type', 'application/octet-stream'); res.setHeader('content-length', BIG.length); res.end(BIG); },
  '/yanki': (req, res) => { const hash = crypto.createHash('sha256'); let size = 0; req.on('data', (c) => { hash.update(c); size += c.length; }); req.on('end', () => res.end(`${size} ${hash.digest('hex')}`)); },
  '/git': (req, res) => { res.writeHead(302, { location: '/yeni' }); res.end(); },
  '/tasindi': (req, res) => { res.writeHead(301, { location: `https://sinamaci2.test:${port}/` }); res.end(); },
  '/bos': (req, res) => { res.writeHead(204); res.end(); },
  '/ayni': (req, res) => { res.writeHead(req.headers['if-none-match'] ? 304 : 200, { etag: '"e"' }); res.end(); },
  '/dosya': (req, res) => { res.setHeader('content-disposition', Buffer.from('attachment; filename="ığüşöç.txt"', 'utf8').toString('latin1')); res.end('ok'); },
  '/bitmez': (req, res) => { const timer = setInterval(() => res.write('x'.repeat(1000)), 10); res.on('close', () => { clearInterval(timer); seen.push('bitmez kapandı'); }); },
  '/kop': (req, res) => { res.writeHead(200, { 'content-length': 1000 }); res.write('yarım'); setTimeout(() => res.destroy(), 30); },
};

/** Yönlendirmesi açık bir tarayıcının yaptığı gibi vekilden tünel ister. */
function tunnelTo(host, targetPort = port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: `${host}:${targetPort}`, agent: false });
    req.on('connect', (res, socket) => (res.statusCode === 200 ? resolve(socket) : reject(Object.assign(new Error(`CONNECT ${res.statusCode}`), { status: res.statusCode }))));
    req.on('error', reject);
    req.end();
  });
}

async function secureTo(host, { alpn = ['h2', 'http/1.1'] } = {}) {
  const socket = await tunnelTo(host);
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: host, ALPNProtocols: alpn, ca: [ca.certPem, identity.cert] }, () => resolve(secure));
    secure.on('error', reject);
  });
}

const BROWSER = { 'user-agent': 'sinama', 'accept-language': 'tr' };
const AS = {
  belge: { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none', accept: 'text/html' },
  cerceve: { 'sec-fetch-dest': 'iframe', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'cross-site', accept: 'text/html' },
  betik: { 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'no-cors' },
  resim: { 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' },
  istek: { 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors' },
};

/** Tek istek; `h2` kapalıysa HTTP/1.1. Yanıtın tamamını döndürür. */
async function ask(host, path, { as = 'belge', method = 'GET', headers = {}, body = null, h2 = true } = {}) {
  const socket = await secureTo(host, { alpn: h2 ? ['h2', 'http/1.1'] : ['http/1.1'] });
  const peer = new crypto.X509Certificate(socket.getPeerCertificate().raw);
  const intercepted = peer.fingerprint256 !== original;
  const all = { ...BROWSER, ...AS[as], ...headers };
  const done = (status, answer, chunks) => ({ status, headers: answer, body: Buffer.concat(chunks), text: Buffer.concat(chunks).toString('utf8'), intercepted });

  if (socket.alpnProtocol === 'h2') {
    const session = http2.connect(`https://${host}:${port}`, { createConnection: () => socket });
    try {
      return await new Promise((resolve, reject) => {
        const stream = session.request({ ':method': method, ':path': path, ...all });
        const chunks = [];
        let answer = {};
        stream.on('response', (h) => { answer = h; });
        stream.on('data', (c) => chunks.push(c));
        stream.on('end', () => resolve(done(answer[':status'], answer, chunks)));
        stream.on('error', reject);
        session.on('error', reject);
        stream.end(body || undefined);
      });
    } finally { session.close(); }
  }
  return new Promise((resolve, reject) => {
    const req = https.request({ createConnection: () => socket, agent: undefined, host, port, path, method, headers: { ...all, host: `${host}:${port}`, ...(body ? { 'content-length': body.length } : {}) } });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { socket.destroy(); resolve(done(res.statusCode, res.headers, chunks)); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body || undefined);
  });
}

const optionsIn = (text) => {
  const found = /\}\)\((\{"token":.*\}),(?:function\(\)|null)/.exec(text);
  return found ? JSON.parse(found[1]) : null;
};

before(async () => {
  fakeNames(['sinamaci.test', 'cdn.sinamaci.test', 'sinamaci2.test', 'reklam.test', 'banka.test', 'oynatici.test', 'kapali.test']);
  outbound.__test.trust([identity.cert]);
  origin = https.createServer(identity, (req, res) => {
    seen.push(`${req.method} ${req.headers.host.split(':')[0]}${req.url}`);
    const route = ROUTES[req.url.split('?')[0]];
    if (route) route(req, res); else res.end(`içerik ${req.url}`);
  });
  origin.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('error', () => {});
  });
  port = await listen(origin);

  store.patch({ proxy: { listenPort: 0 }, useFilterLists: true });
  site = store.addSite({
    host: 'sinamaci.test',
    adblock: { enabled: true, presets: [], blockPatterns: ['reklam.test', '*/pub/*'], hideSelectors: ['.reklam-kutusu'] },
  });
  const started = await proxy.start();
  assert.equal(started.ok, true, started.error);
  ca.trusted = true;
});

after(async () => {
  await proxy.stop();
  outbound.close();
  origin.close();
  origin.closeAllConnections();
});

test('listede olmayan site sitenin kendi sertifikasıyla, dokunulmadan geçer', async () => {
  const result = await ask('banka.test', '/', { h2: false });
  assert.equal(result.intercepted, false);
  assert.equal(result.text, PAGE);
});

for (const h2 of [true, false]) {
  test(`listedeki sitenin sayfası süzülür (${h2 ? 'HTTP/2' : 'HTTP/1.1'})`, async () => {
    const result = await ask('sinamaci.test', '/', { h2 });
    assert.equal(result.intercepted, true);
    assert.equal(result.status, 200);
    assert.deepEqual(result.headers['set-cookie'], ['a=1; Path=/', 'b=2; HttpOnly']);
    assert.match(result.text, /<head><script nonce=[^>]*>[\s\S]*?<\/script><style nonce=[^>]*>[^<]*reklam-kutusu/, 'eklenenler head etiketinin hemen başında');
    assert.equal(/ src="https:\/\/reklam\.test/.test(result.text), false, 'reklam betiği etkisiz bırakılır');
    assert.match(result.text, /<script src="\/kendi\.js">/);
    assert.match(result.text, /<div class="reklam-kutusu">x<\/div>/);
    assert.equal(result.headers['cache-control'], 'private, no-cache');
  });
}

test('reklam istekleri türüne uygun yanıtla geri çevrilir, sunucuya hiç gitmez', async () => {
  const referer = `https://sinamaci.test:${port}/`;
  seen.length = 0;
  const script = await ask('sinamaci.test', '/pub/a.js', { as: 'betik', headers: { referer } });
  assert.equal(script.status, 403);
  const image = await ask('sinamaci.test', '/pub/a.gif', { as: 'resim', headers: { referer } });
  assert.equal(image.status, 200);
  assert.equal(image.headers['content-type'], 'image/gif');
  const frame = await ask('sinamaci.test', '/pub/a.html', { as: 'cerceve', headers: { referer } });
  assert.equal(frame.status, 200);
  assert.equal(frame.text.includes('içerik'), false);
  assert.deepEqual(seen, []);
  assert.equal(load('core/history').summary(1).sites[site.id].requestsBlocked >= 3, true);
});

test('sayfa açıkken reklam sunucusu da kapsanır, listesiz site kapsanmaz', async () => {
  await ask('sinamaci.test', '/');
  const referer = `https://sinamaci.test:${port}/`;
  seen.length = 0;
  const ad = await ask('reklam.test', '/yukle.js', { as: 'betik', headers: { referer } });
  assert.equal(ad.intercepted, true);
  assert.equal(ad.status, 403);
  assert.deepEqual(seen, []);
  assert.equal((await ask('banka.test', '/', { h2: false })).intercepted, false);
});

test('gömülü oynatıcının sayfası da süzülür', async () => {
  await ask('sinamaci.test', '/');
  const result = await ask('oynatici.test', '/p/1', { as: 'cerceve', headers: { referer: `https://sinamaci.test:${port}/` } });
  assert.equal(result.intercepted, true);
  assert.match(result.text, /<script nonce=/);
});

test('reklam adresine geçiş durdurulur, "yine de aç" ile açılır', async () => {
  await ask('sinamaci.test', '/');
  const referer = `https://sinamaci.test:${port}/`;
  const headers = { referer, 'sec-fetch-site': 'cross-site' };
  const stopped = await ask('reklam.test', '/kampanya', { headers });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.text.includes('içerik'), false);
  const link = /href="([^"]*\/ac\?u=[^"]*)"/.exec(stopped.text)?.[1].replace(/&amp;/g, '&');
  assert.ok(link, 'sayfada "yine de aç" bağlantısı var');

  const passed = await ask('reklam.test', new URL(link).pathname + new URL(link).search, { headers: { referer: `https://reklam.test:${port}/kampanya`, 'sec-fetch-site': 'same-origin' } });
  assert.equal(passed.status, 302);
  const opened = await ask('reklam.test', '/kampanya', { headers });
  assert.equal(opened.text, 'içerik /kampanya');
});

test('büyük indirme ve yükleme bayt bayt aynıdır', async () => {
  for (const h2 of [true, false]) {
    const down = await ask('sinamaci.test', '/buyuk.bin', { as: 'istek', h2 });
    assert.equal(down.body.equals(BIG), true, `indirme h2=${h2}`);
    const up = await ask('sinamaci.test', '/yanki', { as: 'istek', method: 'POST', body: BIG, h2 });
    assert.equal(up.text, `${BIG.length} ${crypto.createHash('sha256').update(BIG).digest('hex')}`, `yükleme h2=${h2}`);
  }
});

test('yönlendirme, boş yanıt, değişmedi yanıtı ve dosya adı olduğu gibi iletilir', async () => {
  const redirect = await ask('sinamaci.test', '/git');
  assert.deepEqual([redirect.status, redirect.headers.location], [302, '/yeni']);
  assert.equal((await ask('sinamaci.test', '/bos', { as: 'istek' })).status, 204);
  assert.equal((await ask('sinamaci.test', '/ayni', { as: 'istek', headers: { 'if-none-match': '"e"' } })).status, 304);
  const file = await ask('sinamaci.test', '/dosya', { as: 'istek' });
  assert.equal(Buffer.from(file.headers['content-disposition'], 'latin1').toString('utf8'), 'attachment; filename="ığüşöç.txt"');
  const head = await ask('sinamaci.test', '/buyuk.bin', { as: 'istek', method: 'HEAD' });
  assert.deepEqual([head.status, head.body.length], [200, 0]);
});

test('tarayıcı vazgeçince sunucudaki indirme de durur', async () => {
  seen.length = 0;
  const socket = await secureTo('sinamaci.test');
  const session = http2.connect(`https://sinamaci.test:${port}`, { createConnection: () => socket });
  session.on('error', () => {});
  const stream = session.request({ ':path': '/bitmez', ...BROWSER, ...AS.istek });
  await new Promise((resolve) => { stream.once('data', resolve); });
  stream.close(http2.constants.NGHTTP2_CANCEL);
  for (let i = 0; i < 40 && !seen.includes('bitmez kapandı'); i += 1) await wait(50);
  assert.equal(seen.includes('bitmez kapandı'), true);
  session.close();
});

test('yarım kalan yanıt tamammış gibi gösterilmez', async () => {
  await assert.rejects(ask('sinamaci.test', '/kop', { as: 'istek', h2: false }));
  await assert.rejects(ask('sinamaci.test', '/kop', { as: 'istek', h2: true }));
  assert.equal((await ask('sinamaci.test', '/bos', { as: 'istek' })).status, 204, 'sonraki istekler etkilenmez');
});

test('WebSocket süzülen siteden de çalışır, reklam olanı kesilir', async () => {
  const open = async (path) => {
    const socket = await secureTo('sinamaci.test', { alpn: ['http/1.1'] });
    socket.write(`GET ${path} HTTP/1.1\r\nHost: sinamaci.test:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: https://sinamaci.test\r\n\r\n`);
    return new Promise((resolve) => {
      let text = '';
      socket.on('data', (chunk) => {
        text += chunk.toString('latin1');
        if (text.endsWith('\r\n\r\n') && text.includes(' 101 ')) socket.write('selam');
        if (text.endsWith('selam') || !text.includes(' 101 ')) { socket.destroy(); resolve(text); }
      });
      socket.on('close', () => resolve(text));
    });
  };
  assert.match(await open('/sohbet'), /101 Switching Protocols[\s\S]*selam$/);
  assert.match(await open('/pub/sohbet'), /^HTTP\/1\.1 403/);
});

test('sayfanın sonradan eklenen kutuları için kurallar sorulabilir', async () => {
  const page = await ask('sinamaci.test', '/');
  const options = optionsIn(page.text);
  assert.ok(options, 'betiğin seçenekleri okunabilmeli');
  const message = (name, body) => ask('sinamaci.test', `/${options.token}/${name}`, {
    as: 'istek', method: 'POST', body: Buffer.from(JSON.stringify({ p: options.pageId, ...body })),
    headers: { 'sec-fetch-site': 'same-origin', origin: 'https://sinamaci.test' },
  });
  const css = await message('css', { c: ['reklam-kutusu', 'ana'], i: [], h: [] });
  assert.equal(css.status, 200);
  assert.deepEqual(Object.keys(JSON.parse(css.text)).sort(), ['css', 'ext']);
  const frames = JSON.parse((await message('frames', { f: [{ h: 'yeni-oynatici.test', w: 640, y: 360 }, { h: 'kucuk.test', w: 1, y: 1 }] })).text);
  assert.deepEqual(frames.reload, ['yeni-oynatici.test']);
  assert.equal((await message('alive', { s: 'beat' })).status, 204);
  assert.equal((await message('popup', { h: 'pencere.test' })).status, 204);
  assert.deepEqual(eventlog.forSite(site.id).find(({ host }) => host === 'pencere.test'), { host: 'pencere.test', requests: 1, blocked: 1 });
  assert.equal((await message('olmayan', {})).status, 404);
});

test('site yeni adrese taşınırsa o adres de listeye alınır', async () => {
  const moved = new Promise((resolve) => { proxy.once('moved', resolve); });
  await ask('sinamaci.test', '/tasindi');
  const event = await moved;
  assert.deepEqual([event.movedTo, event.similar], ['sinamaci2.test', true]);
  assert.deepEqual(store.findSite(site.id).aliases, ['sinamaci2.test']);
  const result = await ask('sinamaci2.test', '/');
  assert.equal(result.intercepted, true);
});

test('denetimde taşındığı görülen site yeni adresinden de denetlenir, sorunlu görünmez', async () => {
  const health = load('net/health');
  const sitecheck = load('net/sitecheck');
  const real = sitecheck.check;
  const asked = [];
  sitecheck.check = async ({ id, host, aliases }) => {
    asked.push([host, ...aliases].join(' '));
    const state = aliases.includes('tasinan8.test') ? 'ok' : 'moved';
    return { siteId: id, host, state, at: Date.now(), ms: 1, status: 200, finalHost: 'tasinan8.test', movedTo: null, similar: false, code: null };
  };
  const { id } = store.addSite({ host: 'tasinan7.test' });
  try {
    assert.equal((await health.check(id)).state, 'ok');
    assert.deepEqual(asked, ['tasinan7.test', 'tasinan7.test tasinan8.test']);
    assert.equal(health.results()[id].state, 'ok');
  } finally {
    sitecheck.check = real;
    store.removeSite(id);
    sitecheck.forget(id);
  }
});

test('açılmayan site, nedenini söyleyen bir sayfa gösterir', async () => {
  const reserved = net.createServer();
  const closed = await listen(reserved);
  await new Promise((resolve) => { reserved.close(resolve); });
  const socket = await tunnelTo('sinamaci.test', closed);
  const secure = tls.connect({ socket, servername: 'sinamaci.test', ALPNProtocols: ['http/1.1'], ca: ca.certPem });
  await new Promise((resolve, reject) => { secure.on('secureConnect', resolve); secure.on('error', reject); });
  secure.write('GET / HTTP/1.1\r\nHost: sinamaci.test:1\r\nSec-Fetch-Dest: document\r\nConnection: close\r\n\r\n');
  let text = '';
  for await (const chunk of secure) text += chunk;
  assert.match(text, /^HTTP\/1\.1 502/);
  assert.match(text, /<h1/);
});

test('sertifika kurulu değilken hiçbir siteye araya girilmez', async () => {
  ca.trusted = false;
  try {
    const result = await ask('sinamaci.test', '/', { h2: false });
    assert.equal(result.intercepted, false);
    assert.equal(result.text, PAGE);
  } finally { ca.trusted = true; }
});

test('izin listesindeki adrese dokunulmaz', async () => {
  store.patch({ allowlist: ['sinamaci.test'] }, 'allowlist');
  try {
    assert.equal((await ask('sinamaci.test', '/', { h2: false })).intercepted, false);
  } finally { store.patch({ allowlist: [] }, 'allowlist'); }
});

test('tarayıcı betiği yalnızca gizli adresinden verilir', async () => {
  const get = (path) => new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: proxy.port, path, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
  });
  const url = new URL(proxy.pacUrl());
  const script = await get(url.pathname + url.search);
  assert.equal(script.status, 200);
  assert.match(script.text, /FindProxyForURL/);
  assert.equal((await get('/baska/gecit.pac')).status, 404);
});

test('şifresiz sayfa da süzülür', async () => {
  const plain = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
  const plainPort = await listen(plain);
  const text = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: proxy.port, path: `http://sinamaci.test:${plainPort}/`, headers: { host: `sinamaci.test:${plainPort}`, 'upgrade-insecure-requests': '1', accept: 'text/html' }, agent: false }, (res) => {
      let all = '';
      res.on('data', (c) => { all += c; });
      res.on('end', () => resolve(all));
    });
    req.on('error', reject);
  });
  assert.match(text, /<style nonce=[^>]*>[^<]*reklam-kutusu/);
  assert.equal(/ src="https:\/\/reklam\.test/.test(text), false);
  plain.close();
});
