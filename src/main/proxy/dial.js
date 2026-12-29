'use strict';

const upstream = require('./upstream');
const strategies = require('./strategies');
const dpistate = require('./dpistate');
const store = require('../core/store');
const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * TLS el sıkışmasının ilk iletisini hedefe ulaştırır.
 *
 * Bağlantı hedeften tek bayt gelmeden kesilirse ya da sessiz kalırsa aynı ileti
 * yeni bir bağlantıda sıradaki yöntemle gönderilir. İstemci bunu fark etmez:
 * ona henüz hiçbir bayt iletilmemiştir. Böylece hangi yöntemin çalıştığını
 * önceden bilmek gerekmez; çalışan yöntem öğrenilir ve bir dahakine önce denenir.
 */

/**
 * Bu süre içinde yanıt gelmezse sıradaki yöntem de başlatılır; öncekiler açık kalır.
 * Süzgeçlerin çoğu bağlantıyı kesmez, iletiyi sessizce yutar: çalışan bağlantı bir
 * iki gidiş dönüşte yanıt verir, yutulan hiç vermez. Uzak sunucuda süre uzar.
 */
const SILENCE_MS = 400;
/** Yeni bağlantı bu sürede kurulamazsa sıradaki yöntem beklemez. */
const CONNECT_MS = 2000;
/** Bölünmemiş ileti, başka yöntem kazandıktan sonra bu süre daha dinlenir. */
const LATE_MS = 15_000;
const TOTAL_MS = 15_000;
const TLS_ALERT = 0x15;

/** Hiçbir yöntemin geçmediği hedefler kısa süre tam turla yorulmaz. */
const HOPELESS_MS = 30_000;
const hopeless = new Map();

/** El sıkışmadan bu kadar kısa süre sonra kesilen bağlantının yöntemi sona alınır. */
const EARLY_MS = 2000;
const DOUBT_MS = 10 * 60_000;
const doubtful = new Map();   // ana makine → { methods, until }

/** Aynı site için günlüğe en çok bu sıklıkta yazılır. */
const REPORT_MS = 10 * 60_000;
const reported = new Map();

/**
 * Bu ana makine için denenecek yöntemler, sırasıyla.
 *
 * Listedeki siteye doğrudan bölerek gidilir. Ötekilere önce olduğu gibi; yalnızca
 * bağlantı kesilirse ya da bekletilirse bölünür. Bu bir ağda sık oluyorsa orada
 * ötekilere de bölerek başlanır, ardından yine "olduğu gibi" denenir.
 */
function methodsFor(host) {
  const site = require('../rules/engine').siteFor(host);
  const mode = store.get().proxy.tlsFragment || 'always';
  const listed = Boolean(site) && site.access.mode !== 'off';

  let split = mode === 'listed' ? listed : mode !== 'off';
  if (typeof site?.access?.fragmentTls === 'boolean') split = site.access.fragmentTls;
  if (!split) return ['none'];

  const fixed = site?.access?.dpiStrategy;
  if (fixed && strategies.get(fixed)) return [fixed];

  const own = dpistate.pick(host);
  const usual = dpistate.networkPick() || strategies.DEFAULT_ORDER[0];
  const first = own ? [own] : [dpistate.sitePick(host) || (dpistate.holds() ? usual : null), listed ? null : 'none'];
  const weak = doubted(host);
  const all = [...new Set([...first, usual, ...strategies.DEFAULT_ORDER])].filter(Boolean);
  const order = [...all.filter((id) => !weak.has(id)), ...all.filter((id) => weak.has(id))];
  return (hopeless.get(host) || 0) > Date.now() ? order.slice(0, 2) : order;
}

/**
 * @param {object}     options
 * @param {string}     options.host
 * @param {number}     options.port
 * @param {Buffer}     options.hello  tam ClientHello (ardından gelen baytlar olabilir)
 * @param {net.Socket} [options.socket]  ilk deneme için hazır bağlantı
 * @param {string[]}   [options.methods]  ayarlardaki sıra yerine denenecek yöntemler
 * @returns {Promise<{ socket: net.Socket, method: string, attempts: number }>}
 *   yanıt vermiş, duraklatılmış bağlantı; ilk baytlar akışın başına geri konmuştur
 */
function handshake({ host, port, hello, socket: ready, methods }) {
  let queue = methods?.length ? preferKnown(host, methods) : methodsFor(host);

  return new Promise((resolve, reject) => {
    const live = new Map();   // bağlantı → yöntem
    let attempts = 0;
    let connecting = 0;
    let settled = false;
    let lastError = null;
    const tried = [];         // yöntemlerin sonucu, günlük için
    let silence = null;
    const total = setTimeout(() => finish(timeoutError(host)), TOTAL_MS);

    function finish(err, result) {
      if (settled) return;
      settled = true;
      clearTimeout(silence);
      clearTimeout(total);
      for (const [socket, method] of live) {
        if (socket === result?.socket) continue;
        if (result && method === 'none') setTimeout(() => socket.destroy(), LATE_MS).unref();
        else socket.destroy();
      }
      if (err) {
        report(host, [...tried, ...[...live.values()].map((method) => `${method}: no answer`)]);
        remember(hopeless, host, Date.now() + HOPELESS_MS);
        reject(err);
        return;
      }
      hopeless.delete(host);
      resolve(result);
    }

    function patience(ms) {
      clearTimeout(silence);
      silence = setTimeout(advance, ms);
    }

    function advance() {
      if (settled) return;
      clearTimeout(silence);
      if (queue.length) { start(); return; }
      if (!live.size && !connecting) finish(lastError || resetError(host));
    }

    function start(existing) {
      const [method, ...rest] = queue;
      queue = rest;
      attempts += 1;
      const turn = attempts;

      if (existing) { attempt(existing, method, turn); return; }
      patience(CONNECT_MS);
      connecting += 1;
      upstream.connect({ host, port }, null).then(
        (socket) => { connecting -= 1; attempt(socket, method, turn); },
        (err) => {
          connecting -= 1;
          lastError = lastError || err;
          tried.push(`${method}: not connected, ${err.code || err.message}`);
          advance();
        },
      );
    }

    function attempt(socket, method, turn) {
      if (settled) { socket.destroy(); return; }
      live.set(socket, method);
      patience(Math.max(SILENCE_MS, 4 * (socket.connectMs || 0)));

      const detach = () => {
        socket.removeListener('data', onData);
        socket.removeListener('error', onFail);
        socket.removeListener('end', onFail);
        socket.removeListener('close', onFail);
      };
      const onData = (chunk) => {
        if (settled) {
          // Bölünmeden de yanıt geldi: adres engelli değil, yalnızca bekletilmiş.
          dpistate.noteLate(host);
          socket.destroy();
          return;
        }
        if (refused(chunk, method)) { onFail(alertError(host)); return; }
        detach();
        socket.pause();
        socket.unshift(chunk);
        // İlk yöntem, geç de olsa, yanıt aldıysa kayıt tutulmaz;
        // gezilen adreslerin listesi diske çıkmaz.
        if (turn > 1 || doubted(host).size) dpistate.remember(host, method);
        watch(socket, host, method);
        finish(null, { socket, method, attempts });
      };
      const onFail = (err) => {
        detach();
        live.delete(socket);
        socket.on('error', () => {});
        socket.destroy();
        if (settled) return;
        lastError = err instanceof Error ? err : resetError(host);
        dpistate.noteFailure(host, method);
        tried.push(`${method}: ${lastError.code || lastError.message}`);
        advance();
      };

      socket.on('data', onData);
      socket.on('error', onFail);
      socket.on('end', onFail);
      socket.on('close', onFail);

      const { parts, delayMs } = strategies.apply(method, hello);
      write(socket, parts, delayMs);
    }

    /** Sunucu bölünmüş kaydı anlamadıysa kayda dokunmayan yöntemlere geçilir. */
    function refused(chunk, method) {
      if (chunk[0] !== TLS_ALERT || !strategies.get(method).records) return false;
      const rest = queue.filter((id) => !strategies.get(id).records);
      if (!rest.length) return false;
      queue = rest;
      return true;
    }

    start(ready);
  });
}

/**
 * Hiçbir yöntem geçmediyse sonuçlar günlüğe yazılır: başka bir hattaki süzgeci
 * uzaktan anlamanın tek yolu budur. Listede olmayan adresin adı yazılmaz.
 */
function report(host, tried) {
  if ((reported.get(host) || 0) > Date.now() || !require('../rules/engine').siteFor(host)) return;
  remember(reported, host, Date.now() + REPORT_MS);
  log.warn('connection', `${host}: no way past the block worked`, { tried });
}

/** Bazı süzgeçler sunucunun ilk yanıtını geçirir, bağlantıyı hemen ardından keser. */
function watch(socket, host, method) {
  const onCut = () => {
    clearTimeout(timer);
    remember(doubtful, host, { methods: new Set([...doubted(host), method]), until: Date.now() + DOUBT_MS });
    log.debug('connection', `${host}: cut right after "${method}"`);
  };
  const timer = setTimeout(() => socket.removeListener('error', onCut), EARLY_MS);
  timer.unref();
  socket.once('error', onCut);
}

/** Bu adreste el sıkışmadan hemen sonra kesilmiş yöntemler. */
function doubted(host) {
  const entry = doubtful.get(host);
  return entry && entry.until > Date.now() ? entry.methods : new Set();
}

/** Verilen yöntemlerden bu adreste işe yaradığı bilinen öne alınır. */
function preferKnown(host, methods) {
  const known = dpistate.pick(host);
  return known && methods.includes(known) ? [known, ...methods.filter((id) => id !== known)] : methods;
}

/** Parçaları aralıklı yazar; `setNoDelay` olmadan ikinci parça ilkinin onayını beklerdi. */
function write(socket, parts, delayMs) {
  socket.setNoDelay?.(true);
  let index = 0;
  const step = () => {
    if (socket.destroyed) return;
    socket.write(parts[index]);
    index += 1;
    if (index < parts.length) setTimeout(step, delayMs);
  };
  step();
}

function resetError(host) {
  return Object.assign(new Error(say(`The connection to ${host} was cut.`, `${host} bağlantısı kesildi.`)), { code: 'ECONNRESET' });
}

function alertError(host) {
  return Object.assign(new Error(say(`${host} refused the connection.`, `${host} bağlantıyı reddetti.`)), { code: 'EPROTO' });
}

function timeoutError(host) {
  return Object.assign(new Error(say(`${host} did not answer.`, `${host} yanıt vermedi.`)), { code: 'ETIMEDOUT' });
}

function remember(map, key, value) {
  map.set(key, value);
  if (map.size > 500) map.delete(map.keys().next().value);
}

module.exports = { handshake, methodsFor, SILENCE_MS };
module.exports.__test = { hopeless, doubtful, reported };
