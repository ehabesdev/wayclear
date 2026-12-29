'use strict';

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const zlib = require('node:zlib');
const { pipeline, Readable } = require('node:stream');

const tunnel = require('./tunnel');
const upstream = require('./upstream');
const rules = require('../rules/engine');
const log = require('../core/logger');

/**
 * Süzülen sayfaların hedefe giden istekleri.
 *
 * İstekler Chromium'un kendi ağ katmanından çıkar: HTTP/2, bağlantı havuzu ve
 * tarayıcınınkiyle aynı el sıkışma. Node'un el sıkışması farklı göründüğü için
 * bazı koruma hizmetleri onu robot sayıp sayfayı açmıyordu.
 *
 * Chromium hedefe doğrudan değil, içerideki tünelden bağlanır; engel aşma ve
 * yeniden deneme böylece burada da geçerlidir. Düz HTTP, WebSocket ve çok büyük
 * yüklemeler Node üzerinden gider.
 */

const HEADER_TIMEOUT_MS = 120_000;
/** Bu boyuta kadar istek gövdesi biriktirilir, üstü akış olarak gönderilir. */
const MAX_BUFFERED_BODY = 8 * 1024 * 1024;
const MARK = 'x-istek-no';

/** Tarayıcıya aktarılmayan ya da yeniden üretilen istek başlıkları. */
const DROP_REQUEST = new Set([
  'host', 'connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer',
  'upgrade', 'expect', 'content-length', 'accept-encoding', 'http2-settings',
  'available-dictionary', 'dictionary-id', 'proxy-authorization',
]);
const DROP_RESPONSE = new Set(['content-encoding', 'transfer-encoding', 'use-as-dictionary']);

const NET_ERRORS = [
  [/ERR_CERT|ERR_SSL_PINNED|ERR_BAD_SSL/, 'CERT'],
  [/ERR_SSL|ERR_HTTP2|ERR_INVALID|ERR_RESPONSE|ERR_CONTENT_DECODING|ERR_TOO_MANY/, 'EPROTO'],
  [/ERR_NAME|ERR_ADDRESS_INVALID/, 'ENOTFOUND'],
  [/ERR_CONNECTION_REFUSED/, 'ECONNREFUSED'],
  [/TIMED_OUT/, 'ETIMEDOUT'],
  [/ERR_ADDRESS_UNREACHABLE|ERR_INTERNET_DISCONNECTED/, 'EHOSTUNREACH'],
  [/ERR_CONNECTION|ERR_EMPTY_RESPONSE|ERR_SOCKET|ERR_NETWORK|ERR_TUNNEL/, 'ECONNRESET'],
  [/ERR_ABORTED/, 'ABORTED'],
];

/** ana makine → { code, detail, at }: tünelin gördüğü asıl neden */
const lastFailure = new Map();
let chromium = null;      // Promise<{ session }> | null
let inner = null;
let sequence = 0;
const waiting = new Map();   // işaret → onHeadersReceived bilgisi
const byRequest = new Map(); // Chromium istek kimliği → işaret

/**
 * @param {object}          options
 * @param {string}          options.method
 * @param {string}          options.url
 * @param {object}          options.headers  küçük harfli adlar
 * @param {Readable|Buffer|null} [options.body]
 * @param {number}          [options.timeoutMs]  yanıt başlığı için bekleme süresi
 * @param {AbortSignal}     [options.signal]
 * @returns {Promise<{ status: number, headers: object, body: Readable, protocol: string|null }>}
 *   `protocol` Chromium'dan öğrenilemez, orada null
 */
async function request({ method = 'GET', url, headers = {}, body = null, timeoutMs = HEADER_TIMEOUT_MS, signal }) {
  const target = new URL(url);
  const clean = cleanHeaders(headers);
  if (!clean['user-agent']) Object.assign(clean, ownIdentity(), clean);
  const { data, stream } = await readBody(body, headers);

  const engine = target.protocol === 'https:' && !stream ? await chromiumEngine() : null;
  if (!engine) return viaNode({ method, target, headers: clean, data, stream, timeoutMs, signal });

  try {
    return await viaChromium(engine, { method, url, headers: clean, data, timeoutMs, signal });
  } catch (err) {
    // Ağ değişince Chromium açık isteklerin tümünü düşürür; bunlar yenilenebilir.
    const renewable = err.netError === 'net::ERR_NETWORK_CHANGED' && (method === 'GET' || method === 'HEAD');
    if (!renewable || signal?.aborted) throw err;
    return viaChromium(engine, { method, url, headers: clean, data, timeoutMs, signal });
  }
}

// ------------------------------------------------------------------ Chromium

function electron() {
  try {
    const mod = require('electron');
    return mod && mod.session && mod.net ? mod : null;
  } catch { return null; }
}

function chromiumEngine() {
  if (chromium) return chromium;
  const mod = electron();
  if (!mod) return null;
  chromium = prepare(mod).catch((err) => {
    log.error('network', `Chromium network layer unavailable: ${err.message}`);
    chromium = null;
    return null;
  });
  return chromium;
}

async function prepare({ net, session }) {
  const port = await startInner();
  const ses = session.fromPartition('cikis', { cache: false });
  await ses.setProxy({ proxyRules: `127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' });

  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const { requestHeaders } = details;
    const mark = requestHeaders[MARK];
    const entry = waiting.get(mark);
    delete requestHeaders[MARK];
    if (entry) {
      byRequest.set(details.id, mark);
      // Başlıklar burada eklenir: istek oluşturulurken verilirse Electron
      // `sec-fetch-mode` gibi değerleri yorumlayıp CORS denetimi başlatıyor.
      for (const [name, value] of Object.entries(entry.send)) requestHeaders[name] = value;
    }
    callback({ requestHeaders });
  });
  ses.webRequest.onHeadersReceived((details, callback) => {
    const mark = byRequest.get(details.id);
    byRequest.delete(details.id);
    const entry = waiting.get(mark);
    if (!entry) { callback({}); return; }
    entry.status = details.statusCode;
    entry.headers = details.responseHeaders;
    // Yönlendirmeyi tarayıcı izleyecek; Chromium'un kendisinin izlememesi için
    // durum satırı değiştirilir, asıl durum yukarıda saklandı.
    const redirect = details.statusCode >= 300 && details.statusCode < 400 && details.statusCode !== 304;
    callback(redirect ? { responseHeaders: details.responseHeaders, statusLine: 'HTTP/1.1 200 OK' } : {});
  });
  ses.webRequest.onErrorOccurred((details) => byRequest.delete(details.id));

  return { net, session: ses };
}

/** Kendi isteklerimizin (liste indirme, site denetimi) tarayıcı kimliği. */
function ownIdentity() {
  const major = process.versions.chrome?.split('.')[0] || '150';
  return {
    'user-agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    'sec-ch-ua': `"Chromium";v="${major}", "Not=A?Brand";v="24"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
  };
}

function viaChromium(engine, { method, url, headers, data, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const mark = String(sequence += 1);
    const entry = { send: headers };
    waiting.set(mark, entry);

    const req = engine.net.request({
      method, url, session: engine.session, redirect: 'manual',
      useSessionCookies: false, referrerPolicy: 'unsafe-url',
    });
    let answered = false;
    let timer = null;

    const abort = () => { req.abort(); fail(Object.assign(new Error('Request aborted'), { code: 'ABORTED' })); };
    const settle = () => { clearTimeout(timer); waiting.delete(mark); signal?.removeEventListener('abort', abort); };
    const fail = (err) => { settle(); reject(err); };

    timer = setTimeout(() => {
      req.abort();
      fail(failure(url, 'ETIMEDOUT', 'no answer'));
    }, timeoutMs);
    if (signal) {
      if (signal.aborted) { abort(); return; }
      signal.addEventListener('abort', abort, { once: true });
    }

    req.setHeader(MARK, mark);

    req.on('response', (res) => {
      answered = true;
      clearTimeout(timer);
      waiting.delete(mark);
      const body = asReadable(res, () => req.abort());
      signal?.removeEventListener('abort', abort);
      if (signal) {
        const stop = () => body.destroy();
        signal.addEventListener('abort', stop, { once: true });
        body.once('close', () => signal.removeEventListener('abort', stop));
      }
      resolve({
        status: entry.status || res.statusCode,
        headers: answerHeaders(entry.headers || res.headers),
        body,
        protocol: null,
      });
    });
    req.on('error', (err) => {
      if (answered) return;
      fail(translate(url, err));
    });
    req.on('login', (_info, callback) => callback());

    if (data && data.length) req.write(data);
    req.end();
  });
}

/**
 * Electron yanıtını sıradan bir Readable'a çevirir. Bağlantı yarıda koparsa
 * hata olarak görünür; tarayıcı yarım dosyayı tamam sanmaz.
 */
function asReadable(res, abort) {
  let ended = false;
  const body = new Readable({
    read() { res.resume?.(); },
    destroy(err, callback) { if (!ended) abort(); callback(err); },
  });
  res.on('data', (chunk) => { if (!body.push(chunk)) res.pause?.(); });
  res.on('end', () => { ended = true; body.push(null); });
  const broken = (err) => {
    if (ended || body.destroyed) return;
    ended = true;
    body.destroy(Object.assign(new Error(err?.message || 'Response cut off'), { code: 'ECONNRESET' }));
  };
  res.on('aborted', broken);
  res.on('error', broken);
  body.on('error', () => {});
  return body;
}

function translate(url, err) {
  const text = String(err.message || err);
  const host = new URL(url).hostname;
  const [, code] = NET_ERRORS.find(([pattern]) => pattern.test(text)) || [null, 'UNKNOWN'];

  // Tünel kurulamadığında Chromium yalnızca "tünel" der; asıl neden bizde.
  const known = lastFailure.get(host);
  if (known && Date.now() - known.at < 30_000 && code === 'ECONNRESET') {
    return failure(url, known.code, known.detail, text);
  }
  return failure(url, code, text, text);
}

function failure(url, code, detail, netError) {
  return Object.assign(new Error(`${new URL(url).hostname}: ${detail}`), { code, detail, netError });
}

/** Chromium'un bağlandığı iç kapı: yalnızca CONNECT bilir, geri döngüde durur. */
async function startInner() {
  if (inner) return inner.address().port;
  const server = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  server.on('connect', (req, client, head) => {
    client.on('error', () => {});
    client.pause();
    const [host, portText] = splitAuthority(req.url);
    const port = Number(portText) || 443;
    const via = upstream.upstreamForSite(rules.siteFor(host));
    const note = (err) => remember(host, err);

    tunnel.open({ host, port, via, clientSocket: client }).then((serverSocket) => {
      client.write('HTTP/1.1 200 OK\r\n\r\n');
      tunnel.join({
        clientSocket: client, serverSocket, host, port, via, head, onFail: note,
        onServer: () => lastFailure.delete(host),
      });
    }, (err) => {
      note(err);
      client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
  });
  server.on('clientError', (_err, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  inner = server;
  return server.address().port;
}

function remember(host, err) {
  lastFailure.set(host, { code: plainCode(err.code), detail: err.message, at: Date.now() });
  if (lastFailure.size > 200) lastFailure.delete(lastFailure.keys().next().value);
}

// ---------------------------------------------------------------------- Node

/** Tarayıcının açtığı düz HTTP, büyük yüklemeler ve Electron dışı sınamalar. */
function viaNode({ method, target, headers, data, stream, timeoutMs, signal }) {
  const secure = target.protocol === 'https:';
  const options = {
    method,
    host: target.hostname,
    port: Number(target.port) || (secure ? 443 : 80),
    path: `${target.pathname}${target.search}`,
    headers: { host: target.host, ...headers, 'accept-encoding': 'gzip, deflate, br' },
    signal,
    // `agent` verilmez; verilirse Node bu işlevi yok sayar.
    createConnection: (_options, callback) => {
      openSocket(target, secure).then((socket) => callback(null, socket), callback);
    },
  };
  if (data) options.headers['content-length'] = data.length;

  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(options);
    const timer = setTimeout(() => req.destroy(failure(target.href, 'ETIMEDOUT', 'no answer')), timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      if (signal?.aborted) { reject(Object.assign(new Error('Request aborted'), { code: 'ABORTED' })); return; }
      reject(err.detail ? err : failure(target.href, plainCode(err.code), err.message));
    });
    req.on('response', (res) => {
      clearTimeout(timer);
      resolve({
        status: res.statusCode,
        headers: answerHeaders(pairs(res.rawHeaders)),
        body: decode(res, method),
        protocol: 'http/1.1',
      });
    });
    if (stream) pipeline(stream, req, () => {});
    else req.end(data || undefined);
  });
}

async function openSocket(target, secure, { alpn = ['http/1.1'] } = {}) {
  const host = target.hostname.replace(/^\[(.*)\]$/, '$1');
  const port = Number(target.port) || (secure ? 443 : 80);
  const via = upstream.upstreamForSite(rules.siteFor(host));
  if (!secure) return tunnel.open({ host, port, via });

  const socket = await tunnel.connectForTls({ host, port, via });
  return new Promise((resolve, reject) => {
    const secured = tls.connect({ socket, servername: host, ALPNProtocols: alpn, ca: trustedRoots() });
    secured.allowHalfOpen = false;
    socket.once('error', (err) => secured.destroy(err));
    secured.once('error', reject);
    secured.once('secureConnect', () => { secured.removeListener('error', reject); resolve(secured); });
  });
}

let roots;
/** Node'un kendi kökleri + Windows deposu (kurumsal ağ ve antivirüs kökleri). */
function trustedRoots() {
  if (roots !== undefined) return roots;
  try {
    roots = [...tls.rootCertificates, ...tls.getCACertificates('system')];
  } catch { roots = undefined; }
  return roots;
}

function decode(res, method) {
  const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
  const empty = method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;
  const make = {
    gzip: () => zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }),
    'x-gzip': () => zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH }),
    deflate: () => zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH }),
    br: () => zlib.createBrotliDecompress(),
    zstd: () => zlib.createZstdDecompress(),
  }[encoding];
  if (empty || !make) return res;
  const decoder = make();
  pipeline(res, decoder, () => {});
  return decoder;
}

// --------------------------------------------------------------------- ortak

async function readBody(body, headers) {
  if (!body) return { data: null, stream: null };
  if (Buffer.isBuffer(body) || typeof body === 'string') return { data: Buffer.from(body), stream: null };
  if (Number(headers['content-length']) > MAX_BUFFERED_BODY) return { data: null, stream: body };

  const chunks = [];
  let size = 0;
  for await (const chunk of body.iterator({ destroyOnReturn: false })) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_BUFFERED_BODY) {
      const rest = async function* rest() { yield* chunks; yield* body; };
      return { data: null, stream: Readable.from(rest(), { objectMode: false }) };
    }
  }
  return { data: size ? Buffer.concat(chunks) : null, stream: null };
}

function cleanHeaders(headers) {
  const hop = String(headers.connection || '').toLowerCase().split(',').map((name) => name.trim());
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (key.startsWith(':') || DROP_REQUEST.has(key) || hop.includes(key) || value === undefined) continue;
    out[key] = value;
  }
  return out;
}

/** Aynı adlı başlıkları birleştirir; `set-cookie` dizi olarak kalır. */
function answerHeaders(raw) {
  const out = {};
  let compressed = false;
  for (const [name, value] of Object.entries(raw || {})) {
    const key = name.toLowerCase();
    const list = Array.isArray(value) ? value : [value];
    if (key === 'content-encoding') compressed = list.some((item) => !/^\s*(identity)?\s*$/i.test(item));
    if (DROP_RESPONSE.has(key)) continue;
    if (key === 'set-cookie') out[key] = [...(out[key] || []), ...list];
    else out[key] = out[key] === undefined ? list.join(', ') : `${out[key]}, ${list.join(', ')}`;
  }
  // Gövde açılmış gelir; sıkıştırılmış hâlinin boyu artık yanlıştır.
  if (compressed) delete out['content-length'];
  else if (/,/.test(out['content-length'] || '')) [out['content-length']] = out['content-length'].split(',');
  return out;
}

function pairs(raw) {
  const out = {};
  for (let i = 0; i < raw.length; i += 2) {
    const key = raw[i].toLowerCase();
    (out[key] = out[key] || []).push(raw[i + 1]);
  }
  return out;
}

function plainCode(code) {
  if (['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ABORTED'].includes(code)) return code;
  if (code === 'EPIPE') return 'ECONNRESET';
  if (code === 'ENETUNREACH' || code === 'EDNS') return 'EHOSTUNREACH';
  if (/CERT|ALTNAME|SIGNED|ISSUER/.test(code || '')) return 'CERT';
  if (/SSL|TLS|HPE/.test(code || '')) return 'EPROTO';
  return 'UNKNOWN';
}

function splitAuthority(value) {
  const text = String(value || '');
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  if (v6) return [v6[1], v6[2]];
  const cut = text.lastIndexOf(':');
  return cut === -1 ? [text, ''] : [text.slice(0, cut), text.slice(cut + 1)];
}

/** Açık bağlantıları bırakır; ağ ya da vekil ayarı değişince çağrılır. */
async function reset() {
  lastFailure.clear();
  const engine = await chromium;
  if (engine) await engine.session.closeAllConnections().catch(() => {});
}

function close() {
  if (inner) { inner.close(); inner.closeAllConnections(); inner = null; }
  chromium = null;
}

module.exports = { request, openSocket, splitAuthority, reset, close };
module.exports.__test = { trust: (list) => { roots = list; } };
