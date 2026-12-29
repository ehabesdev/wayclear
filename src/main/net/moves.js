'use strict';

const { domainToUnicode } = require('node:url');
const { getDomain, getHostname, parse } = require('tldts-experimental');

/**
 * Alan adları üzerine kararlar: iki adres aynı siteye mi ait, yeni ad eskisinin
 * devamı mı, hangi adreslerin şifreli bağlantısı hiç açılmaz. Ağa çıkmaz.
 */

const MAX_HOST_LENGTH = 255;

/** Ortak alanlar da uzantı sayılır: a.github.io ile b.github.io ayrı sitelerdir. */
const SUFFIXES = { allowPrivateDomains: true };

/**
 * Listedeki bir sayfanın içinde çerçeve ya da reklam sunucusu olarak görünse de
 * şifreli bağlantısı açılmayan adresler; alt alan adları dâhildir. Bunlardan
 * gelen reklam da engellenemez: Yandex, Yahoo ve Mail.ru gibi reklam sunucusu da
 * işleten markaların bu yüzden yalnızca giriş ve posta adresleri yazılıdır.
 */
const NEVER_FILTER = Object.freeze({
  // Araya girilirse insan denetimi hiç geçilemez.
  humanCheck: [
    'challenges.cloudflare.com', 'hcaptcha.com', 'recaptcha.net', 'google.com', 'google.com.tr', 'gstatic.com',
    'arkoselabs.com', 'funcaptcha.com', 'captcha-delivery.com', 'datadome.co', 'geetest.com', 'geevisit.com',
    'smartcaptcha.yandexcloud.net', 'smartcaptcha.cloud.yandex.ru', 'captcha-api.yandex.ru',
    'friendlycaptcha.com', 'friendlycaptcha.eu', 'mtcaptcha.com', 'awswaf.com', 'ddos-guard.net',
    'perimeterx.net', 'px-cdn.net', 'px-cloud.net',
  ],

  signIn: [
    'accounts.google.com', 'accounts.youtube.com', 'appleid.apple.com', 'idmsa.apple.com',
    'microsoftonline.com', 'login.microsoft.com', 'account.microsoft.com', 'live.com',
    'msauth.net', 'msftauth.net', 'b2clogin.com',
    'facebook.com', 'www.linkedin.com', 'github.com', 'gitlab.com', 'bitbucket.org', 'discord.com',
    'steamcommunity.com', 'steampowered.com', 'login.yahoo.com', 'login.aol.com',
    'passport.yandex.com', 'passport.yandex.com.tr', 'passport.yandex.ru',
    'id.vk.com', 'login.vk.com', 'oauth.vk.com',
    'auth0.com', 'okta.com', 'onelogin.com', 'duosecurity.com', 'amazoncognito.com',
    'hizligiris.com.tr', 'fastlogin.com.tr',
  ],

  payment: [
    // Türkiye
    'bkm.com.tr', 'bkmexpress.com.tr', 'troyodeme.com', 'masterpassturkiye.com',
    'iyzico.com', 'iyzipay.com', 'paytr.com', 'param.com.tr', 'papara.com', 'ininal.com', 'tosla.com', 'ozan.com',
    'paycell.com.tr', 'hepsipay.com', 'sipay.com.tr', 'moka.com', 'mokaunited.com', 'tami.com.tr', 'craftgate.io',
    'payu.com.tr', 'paynet.com.tr', 'paynkolay.com.tr', 'nkolayislem.com.tr', 'paratika.com.tr', 'payten.com',
    'asseco-see.com.tr', 'inter-vpos.com.tr', 'sanalakpos.com', 'ipara.com', 'mobilexpress.com.tr',
    'shopier.com', 'weepay.co', 'lidio.com', 'payguru.com', 'gpay.com.tr', 'birlesikodeme.com',
    'unitedpayment.com', 'esnekpos.com', 'vallet.com.tr', 'payfull.com',
    // Dünya
    'paypal.com', 'paypalobjects.com', 'venmo.com', 'braintreegateway.com', 'braintree-api.com',
    'stripe.com', 'stripe.network', 'link.com', 'adyen.com', 'checkout.com', 'worldpay.com',
    'klarna.com', 'klarnacdn.net', 'squareup.com', 'mollie.com', 'skrill.com', 'neteller.com',
    'paysafe.com', 'paysafecard.com', 'payoneer.com', 'wise.com', 'revolut.com', 'authorize.net',
    'cybersource.com', '2checkout.com', 'paddle.com', 'xsolla.com', 'razorpay.com', 'payu.com',
    'mercadopago.com', 'alipay.com', 'trustly.com', 'sofort.com', 'bluesnap.com', 'fastspring.com',
    'gocardless.com', 'datatrans.com', 'saferpay.com', 'ogone.com', 'yoomoney.ru', 'robokassa.ru',
    'pay.amazon.com', 'payments.amazon.com',
    // Kart onayı (3-D Secure)
    'cardinalcommerce.com', 'arcot.com', 'rsa3dsauth.com', 'touchtechpayments.com', 'wlp-acs.com',
    '3dsecure.io', 'modirum.com', 'netcetera.com', 'entersekt.com', 'gpayments.com',
    'visa.com', 'mastercard.com', 'americanexpress.com',
  ],

  // Türkiye'deki bankalar ve kart markaları.
  bank: [
    'akbank.com', 'axess.com.tr', 'wingscard.com.tr', 'aktifbank.com.tr', 'nkolay.com',
    'albaraka.com.tr', 'albarakaturk.com.tr', 'alternatifbank.com.tr', 'abank.com.tr', 'anadolubank.com.tr',
    'atbank.com.tr', 'bankpozitif.com.tr', 'burgan.com.tr', 'on.com.tr', 'citibank.com.tr', 'colendibank.com',
    'denizbank.com', 'dilerbank.com.tr', 'dunyakatilim.com.tr', 'emlakkatilim.com.tr', 'enpara.com',
    'fibabanka.com.tr', 'fonbank.com.tr', 'garantibbva.com.tr', 'garanti.com.tr', 'bonus.com.tr',
    'goldenglobalbank.com.tr', 'gsdbank.com.tr', 'halkbank.com.tr', 'paraf.com.tr', 'hayatfinans.com.tr',
    'hsbc.com.tr', 'icbc.com.tr', 'ing.com.tr', 'ingbank.com.tr', 'isbank.com.tr', 'maximum.com.tr',
    'maximiles.com.tr', 'kalkinma.com.tr', 'kuveytturk.com.tr', 'nurolbank.com.tr', 'odeabank.com.tr',
    'pashabank.com.tr', 'qnb.com.tr', 'qnbfinansbank.com', 'finansbank.com.tr', 'cardfinans.com.tr',
    'sekerbank.com.tr', 'takasbank.com.tr', 'tbank.com.tr', 'teb.com.tr', 'cepteteb.com.tr', 'tombank.com.tr',
    'tskb.com.tr', 'turkishbank.com', 'turkiyefinans.com.tr', 'vakifbank.com.tr', 'vakifkatilim.com.tr',
    'yapikredi.com.tr', 'ykb.com', 'worldcard.com.tr', 'ziraatbank.com.tr', 'ziraatkatilim.com.tr',
    'ziraatdinamik.com.tr', 'bankkart.com.tr',
  ],

  publicBody: ['gov.tr', 'edu.tr', 'k12.tr', 'mil.tr', 'tsk.tr', 'bel.tr', 'pol.tr'],

  // Gömülü oynatıcılarında başkasının reklam betiği çalışmaz.
  platform: [
    'youtube.com', 'youtube-nocookie.com', 'googlevideo.com', 'ytimg.com', 'vimeo.com', 'vimeocdn.com',
    'dailymotion.com', 'dmcdn.net', 'twitch.tv', 'ttvnw.net', 'jtvnw.net', 'spotify.com', 'scdn.co',
    'soundcloud.com', 'sndcdn.com', 'instagram.com', 'cdninstagram.com', 'x.com', 'twitter.com', 'twimg.com',
    'tiktok.com', 'tiktokcdn.com', 'telegram.org', 't.me', 'whatsapp.com', 'whatsapp.net',
  ],

  mail: [
    'gmail.com', 'outlook.com', 'hotmail.com', 'office.com', 'office365.com', 'icloud.com',
    'mail.yahoo.com', 'mail.aol.com', 'mail.yandex.com', 'mail.yandex.com.tr', 'mail.yandex.ru',
    'e.mail.ru', 'account.mail.ru', 'proton.me', 'protonmail.com', 'tuta.com', 'tutanota.com',
    'zoho.com', 'zoho.eu', 'gmx.com', 'gmx.net', 'web.de', 'mail.com', 'fastmail.com', 'kep.tr',
  ],

  password: [
    '1password.com', '1password.eu', '1password.ca', 'bitwarden.com', 'bitwarden.eu', 'lastpass.com',
    'dashlane.com', 'keepersecurity.com', 'keepersecurity.eu', 'nordpass.com', 'roboform.com', 'enpass.io', 'authy.com',
  ],
});

const neverFilterHosts = new Set(Object.values(NEVER_FILTER).flat());

/** Tabloda olmayan bankaları adından tanır. */
const BANK_NAME = /bankasi|\.bank$|(?:bank|katilim)\.com\.tr$/;

/** Süresi dolan alan adlarının yönlendirildiği ilan ve kayıt siteleri. */
const PARKING_HOSTS = new Set([
  'sedo.com', 'sedoparking.com', 'dan.com', 'afternic.com', 'hugedomains.com', 'undeveloped.com', 'uniregistry.com',
  'buydomains.com', 'domainmarket.com', 'brandbucket.com', 'squadhelp.com', 'atom.com', 'efty.com', 'domainnamesales.com',
  'bodis.com', 'parkingcrew.net', 'parkingcrew.com', 'parklogic.com', 'above.com', 'skenzo.com', 'smartname.com',
  'fastpark.net', 'domainsponsor.com', 'godaddy.com', 'namecheap.com', 'namebright.com', 'dynadot.com', 'porkbun.com',
  'spaceship.com', 'sav.com', 'epik.com', 'natro.com', 'isimtescil.net', 'turkticaret.net',
]);

/** Site taşınırken ada en sık eklenen ya da addan düşen parçalar. */
const AFFIXES = ['www', 'tv', 'hd', 'izle', 'yeni', 'new', 'official', 'resmi', 'app'];

/** Yan yana da gelseler belli bir siteyi göstermeyen sözcükler. */
const COMMON_WORDS = [
  ...AFFIXES,
  'film', 'filmi', 'filmler', 'filmleri', 'dizi', 'dizisi', 'diziler', 'dizileri', 'sinema', 'sinemalar', 'belgesel',
  'haber', 'haberler', 'haberleri', 'gazete', 'gundem', 'sondakika', 'spor', 'mac', 'maclar', 'canli', 'yayin',
  'kanal', 'radyo', 'muzik', 'sarki', 'oyun', 'oyunlar', 'anime', 'manga', 'indir', 'bedava', 'ucretsiz',
  'forum', 'sohbet', 'kitap', 'resim', 'turkiye',
  'video', 'videos', 'videolar', 'movie', 'movies', 'series', 'show', 'cinema', 'cartoon', 'comics', 'channel',
  'news', 'online', 'watch', 'stream', 'streams', 'streaming', 'live', 'full', 'free', 'best',
  'sport', 'sports', 'football', 'soccer', 'game', 'games', 'play', 'player', 'music', 'radio',
  'download', 'torrent', 'torrents', 'web', 'site', 'blog', 'chat', 'book', 'books', 'media', 'world', 'shop', 'store',
];

/** Hangi uzantıyla olursa olsun başka bir sitenin yeni adresi sayılmayan adlar. */
const RESERVED_NAMES = new Set([
  // arama
  'bing', 'duckduckgo', 'ecosia', 'startpage', 'baidu', 'qwant',
  // sosyal
  'reddit', 'pinterest', 'snapchat', 'threads', 'tumblr', 'quora',
  // barındırma
  'blogger', 'blogspot', 'wordpress', 'medium', 'substack', 'weebly', 'wixsite', 'squarespace', 'webnode', 'jimdo',
  'netlify', 'vercel', 'notion', 'linktree', 'linktr', 'carrd',
  // bağlantı kısaltma
  'bitly', 'tinyurl', 'cutt', 'cuttly', 'rebrand', 'rebrandly', 'shorturl', 'shorte', 'linkvertise', 'aylink',
  ...[...neverFilterHosts, ...PARKING_HOSTS].map(coreName),
]);

const LOGIN_PART = /^(?:login|signin|auth|oauth|sso|accounts?|giris)\b/;

/** Kapı numarası, köşeli ayraç ve sondaki nokta olmadan küçük harfli ad. */
function normalize(host) {
  const text = String(host ?? '').slice(0, MAX_HOST_LENGTH).trim().toLowerCase();
  return getHostname(text) || text;
}

/** Kayıtlı alan adı; IP, tek sözcük ve tanınmayan girdi olduğu gibi döner. */
function registrable(host) {
  const name = normalize(host);
  return getDomain(name, SUFFIXES) || name;
}

function sameSite(a, b) {
  const name = registrable(a);
  return name !== '' && name === registrable(b);
}

/** Kayıtlı alan adının ilk parçası; rakamlar ve tek tireler atılmıştır. */
function coreName(host) {
  const label = registrable(host).split('.')[0];
  return (label.startsWith('xn--') ? domainToUnicode(label) : label).replace(/\d|(?<!-)-(?!-)/g, '');
}

/**
 * `b`, büyük olasılıkla `a` sitesinin yeni adresi mi? Kuşkuda false: yanlış bir
 * true yabancı bir siteyi süzmeye sokar. Aynı site için de false, taşınma yoktur.
 */
function similarName(a, b) {
  if (sameSite(a, b) || !canMove(a) || !canMove(b)) return false;

  const [core, longer] = [coreName(a), coreName(b)].sort((x, y) => x.length - y.length);
  const at = longer.indexOf(core);
  return at !== -1
    && /^\p{L}{4,}$/u.test(core)
    && madeOf(longer.slice(0, at), AFFIXES)
    && madeOf(longer.slice(at + core.length), AFFIXES)
    && !madeOf(core, COMMON_WORDS)
    && !RESERVED_NAMES.has(core);
}

/** IP, ortak barındırma alanı, giriş sayfası ve korunan adres taşınmış bir site sayılmaz. */
function canMove(host) {
  const { domain, isPrivate, subdomain } = parse(normalize(host), SUFFIXES);
  return Boolean(domain) && !isPrivate && !LOGIN_PART.test(subdomain || '') && !neverFilter(host);
}

/** Metin baştan sona verilen sözcüklerden mi oluşuyor? Boş metin için true. */
function madeOf(text, words) {
  const reached = [true];
  for (let i = 0; i < text.length; i += 1) {
    if (!reached[i]) continue;
    for (const word of words) if (text.startsWith(word, i)) reached[i + word.length] = true;
  }
  return Boolean(reached[text.length]);
}

function neverFilter(host) {
  const name = normalize(host);
  return BANK_NAME.test(name) || isUnder(name, neverFilterHosts);
}

/** İlan ya da kayıt sitesi mi? Buraya yönlenen alan adı sahipsiz kalmıştır. */
function isParking(host) {
  return isUnder(normalize(host), PARKING_HOSTS);
}

/** Adın kendisi ya da üst alanlarından biri kümede mi? */
function isUnder(name, hosts) {
  for (let rest = name; rest;) {
    if (hosts.has(rest)) return true;
    const dot = rest.indexOf('.');
    rest = dot === -1 ? '' : rest.slice(dot + 1);
  }
  return false;
}

module.exports = { registrable, sameSite, similarName, neverFilter, isParking, NEVER_FILTER };
