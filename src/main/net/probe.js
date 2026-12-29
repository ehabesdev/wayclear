'use strict';

const tls = require('node:tls');

const upstream = require('../proxy/upstream');
const tunnel = require('../proxy/tunnel');

/**
 * Tarayıcıdan bağımsız TLS yoklaması: bir adrese bağlanır, el sıkışmayı
 * tamamlar ve sunulan sertifikayı raporlar. Tanılama ve sertifika gözlemi
 * aynı yoklamayı kullanır.
 */

const DEFAULT_TIMEOUT_MS = 8000;

/** Aynı hedef ve yöntem için iki yoklama arasındaki en kısa süre. */
const COOLDOWN_MS = 5 * 60 * 1000;

/** Önbellekteki en fazla kayıt sayısı. */
const MAX_ENTRIES = 500;

/** hedef|yöntem → sonuç */
const cache = new Map();

/**
 * @param {string}  hostname
 * @param {object}  [options]
 * @param {boolean} [options.split=true]  false: engel aşma yöntemi uygulanmaz
 * @param {string}  [options.address]  yalnızca `split: false` ile: bu IP adresine bağlanılır
 * @param {string}  [options.label]  önbellek anahtarında yoklamayı ayırt eder
 * @param {boolean} [options.force]  önbelleği yok sayar
 * @returns {Promise<object>} yoklama sonucu
 */
async function probe(hostname, options = {}) {
  const host = normalizeHost(hostname);
  if (!host) return failure('invalid-name', { host: hostname });

  const label = options.label || 'plain';
  const key = `${host}|${label}`;

  const cached = cache.get(key);
  if (cached && !options.force && Date.now() - cached.at < COOLDOWN_MS) {
    return { ...cached, cached: true };
  }

  const result = await run(host, label, options);

  // Yeniden ekleme, kaydı LRU sırasının sonuna taşır.
  cache.delete(key);
  cache.set(key, result);
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);

  return result;
}

async function run(host, label, options) {
  const port = Number(options.port) || 443;
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const started = Date.now();
  const outcome = (result) => ({ ...result, host, label, ms: Date.now() - started, at: Date.now() });

  let raw;
  try {
    raw = options.split === false
      ? await upstream.connect({ host: options.address || host, port }, null, timeoutMs)
      : await tunnel.connectForTls({ host, port, via: null });
  } catch (err) {
    return outcome({ ok: false, stage: 'tcp', error: err.code || err.message });
  }

  const address = raw.remoteAddress || '?';
  const result = await handshake(raw, host, timeoutMs);
  raw.destroy();
  return outcome({ ...result, address });
}

function handshake(raw, host, timeoutMs) {
  return new Promise((resolve) => {
    const fail = (error) => resolve({ ok: false, stage: 'tls', error });

    // Doğrulama bağlantıyı kesmez, yalnızca raporlanır: amaç hangi sunucuya
    // denk gelindiğini görmek.
    const secure = tls.connect({ socket: raw, servername: host, rejectUnauthorized: false });
    const timer = setTimeout(() => { fail('timeout'); secure.destroy(); }, timeoutMs);
    raw.once('error', (err) => fail(err.code || err.message));
    secure.on('error', (err) => fail(err.code || err.message));
    secure.once('close', () => { clearTimeout(timer); fail('closed'); });

    secure.once('secureConnect', () => {
      clearTimeout(timer);
      const peer = secure.getPeerCertificate(true);
      if (!peer || !peer.subject) { fail('no certificate'); secure.destroy(); return; }

      const identityError = tls.checkServerIdentity(host, peer);
      resolve({
        ok: true,
        stage: 'tls',
        trusted: secure.authorized === true,
        trustError: secure.authorizationError ? String(secure.authorizationError) : null,
        identityOk: !identityError,
        mismatch: identityError ? identityError.message : null,
        protocol: secure.getProtocol(),
        cert: describeCert(peer),
      });
      secure.destroy();
    });
  });
}

/**
 * Sertifikadan izlenmeye değer alanları çıkarır.
 *
 * Yaprak sertifikanın parmak izi meşru nedenlerle sık değişir (yenileme, farklı
 * dağıtım sunucusu). Kalıcı olan ve değiştiğinde anlam taşıyan bilgi zincirin
 * ucundaki makamdır; bu yüzden çıpa ayrıca kaydedilir.
 */
function describeCert(peer) {
  const chain = [];
  let node = peer;
  const seen = new Set();

  // Kök sertifika kendini işaret eder; döngüyü kırmak için parmak izi izlenir.
  while (node && node.fingerprint256 && !seen.has(node.fingerprint256)) {
    seen.add(node.fingerprint256);
    chain.push(node);
    node = node.issuerCertificate;
  }

  const anchor = chain[chain.length - 1] || peer;

  return {
    subject: peer.subject?.CN || Object.values(peer.subject || {}).join(' ') || '?',
    issuer: peer.issuer?.O || peer.issuer?.CN || '?',
    fingerprint: peer.fingerprint256 || null,
    validFrom: peer.valid_from || null,
    validTo: peer.valid_to || null,
    chainLength: chain.length,
    // Güven çıpası: zincirin en üstündeki makam.
    anchor: anchor.subject?.O || anchor.subject?.CN || '?',
    anchorFingerprint: anchor.fingerprint256 || null,
    altNames: peer.subjectaltname || null,
  };
}

function normalizeHost(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9+.-]+:\/\//, '')
    .split('/')[0]
    .split(':')[0];
}

function failure(error, extra) {
  return { ok: false, stage: 'input', error, at: Date.now(), ...extra };
}

/** Bir hedefin son yoklama sonucu; yoksa null. */
function last(hostname, label = 'plain') {
  return cache.get(`${normalizeHost(hostname)}|${label}`) || null;
}

function clear() {
  cache.clear();
}

module.exports = { probe, last, clear, MAX_ENTRIES };
module.exports.__test = { describeCert, normalizeHost, cache };
