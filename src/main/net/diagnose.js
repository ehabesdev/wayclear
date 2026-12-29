'use strict';

const net = require('node:net');
const dns = require('node:dns');

const resolve = require('../dns/resolve');
const { probe } = require('./probe');
const netwatch = require('./netwatch');
const { NAME } = require('../core/product');
const { normalizeHost } = require('../core/store');
const { current, say } = require('../core/language');

/**
 * Bir adresin neden açılmadığını ölçer. Üç deneme karşılaştırılır:
 *
 *   1. Sağlayıcının verdiği adres sitenin gerçek sunucusu mu?  (DNS engeli)
 *   2. Doğru adrese sıradan bir bağlantı kuruluyor mu?         (ada bakan engel)
 *   3. Engel aşma yöntemleriyle kuruluyor mu?
 *
 * Her adımda sertifikaya bakılır: engel sayfası da bağlantıyı başarıyla kurar.
 */

const STEP_TIMEOUT_MS = 8000;

/** Sonuç → [başlık, açıklama]. */
const TEXTS = {
  en: {
    open: ['This address is not blocked', 'A direct connection to the site works. If it still does not open, the problem is with the site itself.'],
    dns: ['Your provider gives a wrong address', `Your internet provider points this name somewhere else. While ${NAME} is on, the correct address is used. There is nothing you need to do.`],
    name: ['The connection is cut when the site name is seen', `Your provider reads the site name in the first message of the connection and cuts it. ${NAME} gets past this block while it is on. There is nothing you need to do.`],
    unreachable: ['The server cannot be reached at all', 'The address of the site ({address}) does not answer. Either the site is down or your provider has closed the address completely. In that case only an external proxy server can open it.'],
    'not-passed': ['This block could not be passed', 'The connection was cut halfway with every method. Only an external proxy server can open this site. You can choose one in the settings of the site.'],
    'no-address': ['There is no such address', 'No site was found under this name. Check the spelling. The site may also have closed or moved.'],
    offline: ['No internet connection', 'Make sure your computer is connected to the internet first.'],
    intercepted: ['A program on this PC opens encrypted connections', 'The addresses could not be looked up because the certificates of all DNS providers were replaced. Security software with "HTTPS scanning" does this. Switch that option off for this program, or add an exception.'],
  },
  tr: {
    open: ['Bu adreste engel yok', 'Siteye doğrudan bağlanılabiliyor. Yine de açılmıyorsa sorun sitenin kendisindedir.'],
    dns: ['Sağlayıcınız yanlış adres veriyor', `İnternet sağlayıcınız bu adı başka bir yere yönlendiriyor. ${NAME} açıkken doğru adres kullanılır. Yapmanız gereken bir şey yok.`],
    name: ['Bağlantı, sitenin adı görülünce kesiliyor', `Sağlayıcınız bağlantının ilk iletisinde sitenin adını okuyup bağlantıyı kesiyor. ${NAME} açıkken bu engel aşılıyor. Yapmanız gereken bir şey yok.`],
    unreachable: ['Sunucuya hiç ulaşılamıyor', 'Sitenin adresi ({address}) yanıt vermiyor. Ya site kapalıdır ya da sağlayıcınız adresi tümüyle kapatmıştır. İkinci durumda siteyi ancak harici bir vekil sunucuyla açabilirsiniz.'],
    'not-passed': ['Bu engel aşılamadı', 'Bağlantı her yöntemde yarı yolda kesildi. Siteyi ancak harici bir vekil sunucuyla açabilirsiniz. Vekili sitenin ayarından seçersiniz.'],
    'no-address': ['Böyle bir adres yok', 'Bu adla bir site bulunamadı. Yazımını denetleyin. Site kapanmış ya da taşınmış da olabilir.'],
    offline: ['İnternet bağlantısı yok', 'Önce bilgisayarınızın internete bağlı olduğundan emin olun.'],
    intercepted: ['Bilgisayardaki bir program şifreli bağlantıları açıyor', 'Adresler sorulamadı, çünkü bütün DNS sağlayıcılarının sertifikası değiştirilmiş geldi. Bunu "HTTPS taraması" yapan güvenlik yazılımları yapar. O seçeneği bu program için kapatın ya da istisna ekleyin.'],
  },
};

/**
 * @param {string} input  alan adı ya da tam adres
 * @returns {Promise<{ host: string, verdict: string, title: string, detail: string,
 *   address: string|null, provider: string[], direct: object|null, bypass: object|null }>}
 */
async function diagnose(input) {
  const host = normalizeHost(input);
  if (!host) throw new Error(say('This is not a valid address.', 'Bu geçerli bir adres değil.'));

  const found = { host, address: null, provider: [], direct: null, bypass: null };
  const finish = (verdict) => {
    const [title, detail] = TEXTS[current()][verdict];
    return { ...found, verdict, title, detail: detail.replace('{address}', found.address || host) };
  };

  if (!netwatch.isOnline()) return finish('offline');

  let addresses;
  try {
    addresses = await resolve.addressesFor(host, { refresh: true });
  } catch (err) {
    if (err.code === 'ENOTFOUND') return finish('no-address');
    return finish(err.intercepted ? 'intercepted' : 'offline');
  }
  [found.address] = addresses;

  const [provider, direct] = await Promise.all([
    askProvider(host),
    probe(host, { split: false, label: 'direct', force: true, timeoutMs: STEP_TIMEOUT_MS }),
  ]);
  found.provider = provider;
  found.direct = brief(direct);

  if (genuine(direct)) return finish(await isMisled(host, provider, addresses) ? 'dns' : 'open');

  const bypass = await probe(host, { label: 'bypass', force: true, timeoutMs: STEP_TIMEOUT_MS });
  found.bypass = brief(bypass);
  if (genuine(bypass)) return finish('name');
  return finish(!direct.ok && direct.stage === 'tcp' ? 'unreachable' : 'not-passed');
}

/** Karşıdaki, adı sorulan sitenin kendisi mi? Süresi geçmiş belge engel sayılmaz. */
const genuine = (result) => result.ok && result.identityOk && (result.trusted || result.trustError === 'CERT_HAS_EXPIRED');

const brief = ({ ok, stage, error, ms, cert }) => ({ ok, stage, error: error || null, ms, issuer: cert?.issuer || null });

/** Windows'un kullandığı çözümleyiciye sorar; o biz isek karşılaştıracak bir şey yoktur. */
async function askProvider(host) {
  const servers = dns.getServers().filter((server) => net.isIP(server) && !resolve.isLoopback(server));
  if (!servers.length) return [];
  const resolver = new dns.promises.Resolver({ timeout: 2500, tries: 1 });
  resolver.setServers(servers);
  return resolver.resolve4(host).catch(() => []);
}

/**
 * Farklı yanıt tek başına engel değildir: dağıtım ağları her soruya başka bir
 * sunucu verir. Verilen adres siteye ait bir sertifika gösteremiyorsa engeldir.
 */
async function isMisled(host, provider, addresses) {
  if (!provider.length || provider.some((ip) => addresses.includes(ip))) return false;
  if (resolve.isLoopback(provider[0]) || provider[0] === '0.0.0.0') return true;
  const answer = await probe(host, {
    address: provider[0], split: false, label: 'provider', force: true, timeoutMs: STEP_TIMEOUT_MS,
  });
  return answer.ok ? !answer.identityOk : answer.stage === 'tcp';
}

module.exports = { diagnose };
