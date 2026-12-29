'use strict';

const net = require('node:net');

const proxyServer = require('./server');
const strategies = require('./strategies');
const dpistate = require('./dpistate');
const upstream = require('./upstream');
const rules = require('../rules/engine');
const netwatch = require('../net/netwatch');
const { probe } = require('../net/probe');
const store = require('../core/store');
const log = require('../core/logger');
const { say } = require('../core/language');

/**
 * Windows'un ara sunucu ayarına bakmayan programların girişi; "Bütün programlar"
 * seçiliyken çalışır.
 *
 * Discord'un güncelleyicisi gibi programlar hedefe doğrudan bağlanır. Onlara doğru
 * adresi vermek yetmez: hat, bağlantının ilk iletisinde adı görüp keser. Böyle bir
 * adres sorulunca DNS sunucumuz bu bilgisayarın `ADDRESS` adresiyle yanıt verir.
 * Bağlantı buraya gelir; hedefin adı ilk iletiden okunur, bağlantı açılmadan tünele
 * verilir. Program sitenin kendi sertifikasını görür.
 *
 * Yalnızca hattın gerçekten kestiği adreslerde araya girilir. Yanıtta gerçek adresler
 * yer almaz: Windows adresleri kendi sıralar, bilgisayarın kendi adresini sona koyar
 * ve program yine kesilen yola giderdi.
 */

const ADDRESS = '127.87.65.89';
const ports = { own: 443, target: 443 };
/** Program kısa sürede yeniden sorsun; kapatınca adresimiz bellekte kalmasın. */
const TTL_SECONDS = 10;
/** Bölünmemiş bağlantı bu sürede yanıt almazsa kesiliyor sayılır. */
const CHECK_MS = 1200;
const HELLO_MS = 10_000;
const MAX_HELLO_BYTES = 64 * 1024;

const waiting = new Set();    // ilk iletisi beklenen bağlantılar
const checking = new Map();   // ana makine → Promise<boolean>
let server = null;

async function start() {
  if (server) return { ok: true };
  const opening = net.createServer(onConnection);
  try {
    await new Promise((resolve, reject) => {
      opening.once('error', reject);
      opening.listen(ports.own, ADDRESS, resolve);
    });
  } catch (err) {
    log.warn('direct', `Programs that ignore the proxy setting cannot be led: ${err.message}`);
    return { ok: false, error: say(`port ${ports.own} is used by another program`, `${ports.own} numaralı bağlantı noktasını başka bir program kullanıyor`) };
  }
  opening.on('error', (err) => log.error('direct', err));
  server = opening;
  log.info('direct', `Listening on ${ADDRESS}:${opening.address().port}`);
  return { ok: true };
}

/** Yeni bağlantı alınmaz; tünele verilmiş olanlar sürer. */
function stop() {
  if (!server) return;
  server.close();
  server = null;
  for (const client of waiting) client.destroy();
  log.info('direct', 'Stopped');
}

/** Hedefin adı TLS'in ilk iletisindedir; tamamı gelince bağlantı tünele verilir. */
function onConnection(client) {
  let hello = Buffer.alloc(0);
  waiting.add(client);
  client.once('close', () => waiting.delete(client));
  client.on('error', () => client.destroy());
  client.setTimeout(HELLO_MS, () => client.destroy());

  const onData = (chunk) => {
    hello = Buffer.concat([hello, chunk]);
    if (strategies.helloLength(hello) > hello.length && hello.length < MAX_HELLO_BYTES) return;
    client.removeListener('data', onData);
    client.pause();
    client.setTimeout(0);
    waiting.delete(client);
    const host = strategies.serverName(hello);
    if (host) proxyServer.passThrough(client, host, ports.target, hello);
    else client.destroy();
  };
  client.on('data', onData);
}

/** Listedeki siteler; ayrıca bu ağda kesildiği öğrenilmiş olanlar, ayar buna izin veriyorsa. */
function covers(host) {
  if (!server || rules.isAllowlisted(host)) return false;
  const site = rules.siteFor(host);
  if (site) return site.access.mode !== 'off';
  return (store.get().proxy.tlsFragment || 'always') === 'always' && Boolean(dpistate.sitePick(host));
}

/** DNS sunucusunun sorusu: bu adı soran program bize yönlendirilsin mi? Kesildiği bilinen site yeniden yoklanmaz. */
async function leads(host) {
  if (!covers(host)) return false;
  return Boolean(upstream.upstreamForSite(rules.siteFor(host)) || dpistate.sitePick(host)) || isCut(host);
}

/** Hat, bu adrese olduğu gibi giden bağlantıyı kesiyor mu? */
function isCut(host) {
  const running = checking.get(host);
  if (running) return running;
  // Sonucu yoklama birkaç dakika saklar; ağ değişince yeniden bakılır.
  const task = probe(host, { split: false, port: ports.target, label: `direct ${netwatch.networkId()}`, timeoutMs: CHECK_MS })
    .then((seen) => (seen.ok ? !seen.identityOk : seen.stage === 'tls'), () => false)
    .finally(() => checking.delete(host));
  checking.set(host, task);
  return task;
}

/** DNS yanıtının yönlendirilmiş hâli. IPv6 yanıtı boş kalır, yoksa program oradan dolaşırdı. */
function lead({ name, type }, packet) {
  if (packet.rcode !== 'NOERROR') return packet;
  return { rcode: 'NOERROR', answers: type === 'A' ? [{ type, name, ttl: TTL_SECONDS, data: ADDRESS }] : [] };
}

module.exports = { ADDRESS, start, stop, leads, lead };
module.exports.__test = { ports };
