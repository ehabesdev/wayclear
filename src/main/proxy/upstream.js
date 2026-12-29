'use strict';

const net = require('node:net');
const { SocksClient } = require('socks');

const resolve = require('../dns/resolve');
const store = require('../core/store');
const secrets = require('../core/secrets');
const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * Hedefe giden TCP bağlantısını kurar: doğrudan ya da sitenin harici vekili
 * (SOCKS5 / HTTP CONNECT) üzerinden.
 *
 * IP adresi kapatılmış siteler için tek yol harici vekildir; diğer engeller
 * şifreli DNS ve el sıkışmasını bölmekle aşılır.
 */

const CONNECT_TIMEOUT_MS = 12_000;

/**
 * @param {{host: string, port: number}} destination
 * @param {object|null} upstream  store.upstreams girdisi ya da null (doğrudan)
 * @returns {Promise<net.Socket>}
 */
async function connect(destination, upstream, timeoutMs = CONNECT_TIMEOUT_MS) {
  // Adı harici vekile çözdürüyoruz (SOCKS5h): yerel yanıt yanlış olabilir.
  if (upstream) {
    if (upstream.type === 'socks5') return connectSocks(destination, upstream, timeoutMs);
    if (upstream.type === 'http') return connectHttpProxy(destination, upstream, timeoutMs);
    throw new Error(`Unknown proxy type: ${upstream.type}`);
  }

  const { host, port } = destination;
  const addresses = await resolve.addressesFor(host);
  try {
    return await connectRacing(addresses, port, timeoutMs, host);
  } catch (err) {
    // Site bu arada başka sunucuya taşınmış olabilir.
    const fresh = await resolve.addressesFor(host, { refresh: true }).catch(() => addresses);
    const changed = fresh.filter((ip) => !addresses.includes(ip));
    if (!changed.length) throw err;
    return connectRacing(changed, port, timeoutMs, host);
  }
}

/**
 * Adresleri sırayla ama ÜST ÜSTE BİNEREK dener (Happy Eyeballs, RFC 8305).
 *
 * Neden yarıştırma: adresler tek tek denenirse, ulaşılamayan bir adres tam
 * zaman aşımı süresi kadar bekletiyor. IPv6 adresi çözülen ama IPv6 çıkışı
 * olmayan bir ağda bu, her bağlantıya saniyeler ekler.
 *
 * Algoritma: ilk adresle başla; 250 ms sonra bir sonrakini de başlat; ilk
 * bağlanan kazanır, kalanlar kapatılır. Bir deneme erken hata verirse
 * beklemeden sıradakine geçilir — hızlı düşen IPv6 hiçbir gecikme yaratmıyor.
 *
 * Tek adres varsa aynı adrese ikinci kez gidilir: kaybolan ilk paketi Windows
 * ancak üç saniye sonra yineler.
 */
const ATTEMPT_DELAY_MS = 250;

function connectRacing(found, port, timeoutMs, label) {
  const addresses = found.length === 1 ? [found[0], found[0]] : found;
  return new Promise((done, reject) => {
    if (!addresses.length) {
      reject(new Error(`No address for ${label}:${port}`));
      return;
    }

    const pending = new Set();
    let index = 0;
    let settled = false;
    let lastError = null;
    let stagger = null;

    const overall = setTimeout(() => {
      finish(null, Object.assign(new Error(say(`${label} did not answer.`, `${label} yanıt vermedi.`)), { code: 'ETIMEDOUT' }));
    }, timeoutMs);

    function finish(socket, error) {
      if (settled) { if (socket) socket.destroy(); return; }
      settled = true;
      clearTimeout(overall);
      if (stagger) clearTimeout(stagger);

      // Kaybeden denemeler kapatılmazsa yarı açık bağlantı olarak kalırlar.
      for (const other of pending) {
        if (other !== socket) other.destroy();
      }
      pending.clear();

      if (socket) done(socket);
      else reject(error || new Error(say(`${label} could not be reached.`, `${label} adresine ulaşılamadı.`)));
    }

    function scheduleNext(delay) {
      if (settled || index >= addresses.length) return;
      if (stagger) clearTimeout(stagger);
      stagger = setTimeout(startNext, delay);
      stagger.unref?.();
    }

    function startNext() {
      if (settled || index >= addresses.length) return;

      const address = addresses[index];
      index += 1;

      const begun = Date.now();
      let socket;
      try {
        socket = net.connect({ host: address, port });
      } catch (err) {
        // Örneğin IPv6 desteklenmiyorsa kurulum anında bile hata verebiliyor.
        lastError = err;
        if (index < addresses.length) startNext();
        else if (!pending.size) finish(null, lastError);
        return;
      }

      pending.add(socket);

      const onError = (err) => {
        pending.delete(socket);
        socket.destroy();
        lastError = err;
        if (settled) return;
        // Hata anında geldiyse sıradakini bekletmeden başlat.
        if (index < addresses.length) startNext();
        else if (!pending.size) finish(null, lastError);
      };

      socket.once('error', onError);
      socket.once('connect', () => {
        socket.removeListener('error', onError);
        pending.delete(socket);
        socket.connectMs = Date.now() - begun;
        finish(socket, null);
      });

      scheduleNext(ATTEMPT_DELAY_MS);
    }

    startNext();
  });
}

async function connectSocks({ host, port }, upstream, timeoutMs) {
  // Parola diskte şifreli duruyor; kullanım anında çözülüyor. Çözülemezse
  // `reveal` hata fırlatıyor — boş parolayla bağlanıp anlaşılmaz bir
  // "kimlik doğrulama başarısız" almaktansa nedeni söylemek doğru.
  const password = secrets.reveal(upstream.password);

  const { socket } = await SocksClient.createConnection({
    proxy: {
      host: upstream.host,
      port: upstream.port,
      type: 5,
      userId: upstream.username || undefined,
      password: password || undefined,
    },
    command: 'connect',
    // Alan adını proxy'ye çözdürüyoruz (SOCKS5h davranışı). Yerelde çözersek
    // engelli bir DNS yanıtı bizi yanlış IP'ye götürebilir.
    destination: { host, port },
    timeout: timeoutMs,
  });
  return socket;
}

function connectHttpProxy({ host, port }, upstream, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: upstream.host, port: upstream.port });
    let buffer = '';
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    socket.setTimeout(timeoutMs, () => fail(new Error(say(`The proxy ${upstream.host} did not answer.`, `${upstream.host} ara sunucusu yanıt vermedi.`))));
    socket.once('error', fail);

    socket.once('connect', () => {
      const lines = [
        `CONNECT ${host}:${port} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Proxy-Connection: Keep-Alive',
      ];
      if (upstream.username) {
        // Şifreli parola kullanım anında çözülüyor (bkz. core/secrets.js).
        let password;
        try {
          password = secrets.reveal(upstream.password);
        } catch (err) {
          fail(err);
          return;
        }
        const token = Buffer.from(`${upstream.username}:${password}`).toString('base64');
        lines.push(`Proxy-Authorization: Basic ${token}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });

    const onData = (chunk) => {
      buffer += chunk.toString('latin1');
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buffer.length > 16_384) fail(new Error('Proxy sent an oversized header'));
        return;
      }

      const statusLine = buffer.slice(0, buffer.indexOf('\r\n'));
      const status = Number(statusLine.split(' ')[1]);

      socket.removeListener('data', onData);
      socket.setTimeout(0);
      socket.removeListener('error', fail);

      if (status !== 200) {
        settled = true;
        socket.destroy();
        reject(new Error(say(`The proxy refused the connection: ${statusLine.trim()}`, `Ara sunucu bağlantıyı reddetti: ${statusLine.trim()}`)));
        return;
      }

      // Başlıktan sonra veri geldiyse geri koy, yoksa ilk baytlar kaybolur.
      const leftover = Buffer.from(buffer.slice(headerEnd + 4), 'latin1');
      if (leftover.length) socket.unshift(leftover);

      settled = true;
      resolve(socket);
    };

    socket.on('data', onData);
  });
}

/** Site kaydına atanmış proxy tanımını getirir. */
function upstreamForSite(site) {
  if (!site || site.access.mode !== 'upstream' || !site.access.upstreamId) return null;
  const found = store.get().upstreams.find((u) => u.id === site.access.upstreamId);
  if (!found) {
    log.warn('proxy', `${site.host} points to a proxy that no longer exists, connecting directly`);
    return null;
  }
  return found;
}

/** Ayarlar ekranındaki "Sına" düğmesi için. */
async function test(upstream, target = { host: 'example.com', port: 443 }) {
  const started = Date.now();
  try {
    const socket = await connect(target, upstream, 10_000);
    socket.destroy();
    return { ok: true, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, error: err.message, ms: Date.now() - started };
  }
}

module.exports = {
  connect,
  upstreamForSite,
  test,
};
