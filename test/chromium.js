'use strict';

/**
 * Chromium ağ katmanı yalnızca Electron içinde sınanabilir:
 *   npx electron test/chromium.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const http2 = require('node:http2');
const https = require('node:https');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { app, session } = require('electron');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wayclear-test-'));
app.setPath('userData', dataDir);
app.commandLine.appendSwitch('disable-gpu');

const load = (name) => require(path.join(__dirname, '..', 'src', 'main', name));
const cases = [];
const test = (name, run) => cases.push({ name, run });

const HOST = 'yasakli.test';
const OTHER = 'diger.test';
let origin;
let h2;
let outbound;
let certificate;

const listen = (server) => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const text = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};

function answer(req, res) {
  const url = new URL(req.url, `https://${HOST}`);
  const body = [];
  req.on('data', (chunk) => body.push(chunk));
  req.on('end', () => {
    const size = Buffer.concat(body).length;
    const packed = { '/gzip': ['gzip', zlib.gzipSync], '/br': ['br', zlib.brotliCompressSync], '/zstd': ['zstd', zlib.zstdCompressSync] }[url.pathname];
    if (packed) {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': packed[0] });
      res.end(packed[1](Buffer.from('açılmış metin'.repeat(500))));
    } else if (url.pathname === '/yon') {
      res.writeHead(302, { location: '/hedef?a=1', 'set-cookie': ['a=1; Path=/', 'b=2; HttpOnly'], 'content-type': 'text/html' });
      res.end('taşındı');
    } else if (url.pathname === '/304') {
      res.writeHead(304, { etag: '"x"' });
      res.end();
    } else if (url.pathname === '/204') {
      res.writeHead(204);
      res.end();
    } else if (url.pathname === '/401') {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="gizli"', 'content-type': 'text/plain' });
      res.end('giriş gerekli');
    } else if (url.pathname === '/yarim') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100000' });
      res.write('x'.repeat(5000));
      setTimeout(() => (res.stream ? res.stream.close(2) : res.destroy()), 100);
    } else if (url.pathname === '/akis') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let n = 0;
      const timer = setInterval(() => { n += 1; res.write(`data: ${n}\n\n`); }, 100);
      const stop = () => { clearInterval(timer); origin.streamsClosed = (origin.streamsClosed || 0) + 1; };
      res.on('close', stop);
    } else {
      res.writeHead(200, { 'content-type': 'application/json', 'x-iki': ['1', '2'] });
      res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, size, version: req.httpVersion }));
    }
  });
}

test('istek Chromium ağ katmanından, engel aşılarak çıkar', async () => {
  const { startBlocker } = require('./engelleyici');
  const wall = await startBlocker({ kind: 'birlestiren', name: HOST, target: origin.port });
  const res = await outbound.request({ url: `https://${HOST}:${wall.port}/selam`, headers: { 'user-agent': 'Sinama/1.0' } });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(await text(res.body)).url, '/selam');
  assert.deepEqual(wall.seen, ['kes', 'kes', 'gecir']);
  wall.close();
});

test('tarayıcının başlıkları olduğu gibi gider, işaretimiz gitmez', async () => {
  const sent = {
    'user-agent': 'Sinama/1.0', cookie: 'a=1; b=2', referer: `https://${OTHER}/uzun/yol?x=1`, origin: `https://${OTHER}`,
    'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'cross-site', 'x-ozel': 'değer'.normalize('NFD').replace(/[^\x20-\x7e]/g, ''),
    range: 'bytes=0-10', 'accept-language': 'tr-TR,tr;q=0.9', dnt: '1', accept: 'text/plain',
    connection: 'keep-alive', 'accept-encoding': 'gzip, dcb',
  };
  const res = await outbound.request({ url: `https://${HOST}:${origin.port}/`, headers: sent });
  const { headers } = JSON.parse(await text(res.body));
  for (const name of ['user-agent', 'cookie', 'referer', 'origin', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'range', 'accept-language', 'dnt', 'accept']) {
    assert.equal(headers[name], sent[name], name);
  }
  assert.equal(headers['x-istek-no'], undefined);
  assert.ok(!headers['accept-encoding'].includes('dcb'));
  assert.equal(res.headers['x-iki'], '1, 2');
});

test('yönlendirme ve çerezler tarayıcıya aynen aktarılır', async () => {
  const res = await outbound.request({ url: `https://${HOST}:${origin.port}/yon`, headers: {} });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/hedef?a=1');
  assert.deepEqual(res.headers['set-cookie'], ['a=1; Path=/', 'b=2; HttpOnly']);
  assert.equal(await text(res.body), 'taşındı');
});

for (const kind of ['gzip', 'br', 'zstd']) {
  test(`${kind} gövde açılır, başlığı düşer`, async () => {
    const res = await outbound.request({ url: `https://${HOST}:${origin.port}/${kind}`, headers: {} });
    assert.equal(res.headers['content-encoding'], undefined);
    assert.equal(await text(res.body), 'açılmış metin'.repeat(500));
  });
}

test('gövdesiz durumlar ve HEAD', async () => {
  for (const [route, status] of [['304', 304], ['204', 204]]) {
    const res = await outbound.request({ url: `https://${HOST}:${origin.port}/${route}`, headers: { 'if-none-match': '"x"' } });
    assert.equal(res.status, status);
    assert.equal(await text(res.body), '');
  }
  const head = await outbound.request({ method: 'HEAD', url: `https://${HOST}:${origin.port}/`, headers: {} });
  assert.equal(head.status, 200);
  assert.equal(await text(head.body), '');
});

test('parola isteyen sayfa 401 olarak geçer', async () => {
  const res = await outbound.request({ url: `https://${HOST}:${origin.port}/401`, headers: {} });
  assert.equal(res.status, 401);
  assert.equal(res.headers['www-authenticate'], 'Basic realm="gizli"');
  assert.equal(await text(res.body), 'giriş gerekli');
});

test('gövdeli istekler: küçük, akış ve 12 MB', async () => {
  const small = await outbound.request({ method: 'POST', url: `https://${HOST}:${origin.port}/`, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"a":1}') });
  const first = JSON.parse(await text(small.body));
  assert.equal(first.size, 7);
  assert.equal(first.method, 'POST');
  assert.equal(first.headers['content-type'], 'application/json');
  const streamed = await outbound.request({ method: 'PUT', url: `https://${HOST}:${origin.port}/`, headers: {}, body: Readable.from([Buffer.alloc(300_000), Buffer.alloc(300_000)], { objectMode: false }) });
  assert.equal(JSON.parse(await text(streamed.body)).size, 600_000);
  const big = await outbound.request({ method: 'POST', url: `https://${HOST}:${origin.port}/`, headers: { 'content-length': String(12 * 1048576) }, body: Readable.from(Array.from({ length: 12 }, () => Buffer.alloc(1048576)), { objectMode: false }) });
  assert.equal(JSON.parse(await text(big.body)).size, 12 * 1048576);
});

test('hatalar anlaşılır koda çevrilir', async () => {
  const code = (url) => outbound.request({ url, headers: {} }).then((r) => { r.body.destroy(); return r.status; }, (err) => err.code);
  assert.equal(await code('https://olmayan.test/'), 'ENOTFOUND');
  const { startBlocker } = require('./engelleyici');
  const wall = await startBlocker({ kind: 'sayan', name: HOST, target: origin.port });
  assert.equal(await code(`https://${HOST}:${wall.port}/`), 'ECONNRESET');
  wall.close();
  const dead = https.createServer();
  const port = await listen(dead);
  dead.close();
  assert.equal(await code(`https://${HOST}:${port}/`), 'ECONNREFUSED');
  assert.equal(await code(`https://guvensiz.test:${origin.port}/`), 'CERT');
});

test('yarıda kopan yanıt tamam sayılmaz', async () => {
  const res = await outbound.request({ url: `https://${HOST}:${origin.port}/yarim`, headers: {} });
  await assert.rejects(text(res.body));
});

test('istemci vazgeçince hedefteki akış da biter', async () => {
  const controller = new AbortController();
  const res = await outbound.request({ url: `https://${HOST}:${origin.port}/akis`, headers: {}, signal: controller.signal });
  await new Promise((resolve) => { res.body.once('data', resolve); });
  const before = origin.streamsClosed || 0;
  controller.abort();
  await wait(500);
  assert.equal(origin.streamsClosed, before + 1);
});

test('HTTP/2 kullanılır; 300 istek tek bağlantıdan geçer', async () => {
  const get = () => outbound.request({ url: `https://${HOST}:${h2.port}/`, headers: {} }).then(async (r) => JSON.parse(await text(r.body)).version);
  assert.equal(await get(), '2.0');
  const before = h2.connections;
  const started = Date.now();
  const all = await Promise.all(Array.from({ length: 300 }, get));
  const ms = Date.now() - started;
  assert.ok(all.every((version) => version === '2.0'));
  assert.equal(h2.connections, before);
  console.log(`   300 eşzamanlı istek: ${ms} ms`);
});

test('metin indirme yönlendirmeyi izler, 404 hata verir', async () => {
  const { fetchText } = load('net/fetch');
  const ok = await fetchText(`https://${HOST}:${origin.port}/yon`);
  assert.equal(ok.finalUrl, `https://${HOST}:${origin.port}/hedef?a=1`);
  assert.equal(JSON.parse(ok.text).url, '/hedef?a=1');
  assert.match(JSON.parse(ok.text).headers['user-agent'], /^Mozilla\/5\.0 .* Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/);
  await assert.rejects(fetchText(`https://${HOST}:${origin.port}/401`), (err) => err.status === 401);
});

app.whenReady().then(async () => {
  load('core/logger').setLevel(process.env.GUNLUK || 'error');
  load('core/store').load();
  const resolver = load('dns/resolve');
  resolver.addressesFor = async (host) => {
    if (host.endsWith('.test') && host !== 'olmayan.test') return ['127.0.0.1'];
    throw Object.assign(new Error(`"${host}" adında bir adres yok`), { code: 'ENOTFOUND' });
  };
  certificate = require('./sertifika')(HOST);
  origin = https.createServer(certificate, answer);
  origin.port = await listen(origin);
  h2 = http2.createSecureServer({ ...certificate, allowHTTP1: true }, answer);
  h2.connections = 0;
  h2.on('secureConnection', () => { h2.connections += 1; });
  h2.port = await listen(h2);

  session.fromPartition('cikis', { cache: false })
    .setCertificateVerifyProc(({ hostname }, callback) => callback(hostname === HOST ? 0 : -3));
  outbound = load('proxy/outbound');
  outbound.__test.trust([certificate.cert]);

  let failed = 0;
  for (const { name, run } of cases) {
    const started = Date.now();
    try {
      await Promise.race([run(), wait(30_000).then(() => { throw new Error('30 saniyede bitmedi'); })]);
      console.log(`✔ ${name} (${Date.now() - started} ms)`);
    } catch (err) {
      failed += 1;
      console.log(`✖ ${name}\n   ${String(err.stack).split('\n').slice(0, 14).join('\n   ')}`);
    }
  }
  console.log(`${cases.length - failed}/${cases.length} geçti`);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* açık dosya kalabilir */ }
  app.exit(failed ? 1 : 0);
});
